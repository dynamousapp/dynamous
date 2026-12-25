// The arithmetic behind a vault deposit or rebalance: how much of which token to sell in the pool
// so that what is left fits a price range. Pure functions on plain numbers, shared by the keeper
// and the dApp (dapp/src/lib/vaultMath.ts is a copy; a keeper test keeps the two identical).
//
// Everything here is an estimate. The contract works out the real figures; these only have to be
// close enough that little is left over, and the caller's tick bounds and minimums catch the rest.

/** sqrt(token1 per token0) at a tick, as a plain number. */
export const sqrtAtTick = (tick: number) => Math.pow(1.0001, tick / 2);
export const tickAtSqrt = (sqrt: number) => Math.floor((2 * Math.log(sqrt)) / Math.log(1.0001));
export const sqrtFromX96 = (sqrtPriceX96: bigint) => Number(sqrtPriceX96) / 2 ** 96;

/** The tokens one unit of liquidity holds in a range, at a price. */
export function unitAmounts(sqrt: number, tickLower: number, tickUpper: number) {
  const a = sqrtAtTick(tickLower);
  const b = sqrtAtTick(tickUpper);
  const p = Math.min(Math.max(sqrt, a), b);
  return { amount0: 1 / p - 1 / b, amount1: p - a };
}

/** The most liquidity two amounts can form in a range, at a price. */
export function liquidityFor(sqrt: number, tickLower: number, tickUpper: number, amount0: number, amount1: number): number {
  const unit = unitAmounts(sqrt, tickLower, tickUpper);
  if (unit.amount0 <= 0) return unit.amount1 > 0 ? amount1 / unit.amount1 : 0;
  if (unit.amount1 <= 0) return amount0 / unit.amount0;
  return Math.min(amount0 / unit.amount0, amount1 / unit.amount1);
}

export type SwapInput = {
  /** The pool's sqrt price (token1 per token0), as a plain number. */
  sqrt: number;
  /** The pool's in-range liquidity. Zero means the price impact is not estimated. */
  poolLiquidity: number;
  /** The pool's swap fee for each direction, in pips. */
  feeZeroForOne: number;
  feeOneForZero: number;
  /** What there is to deploy, in raw token units. */
  amount0: number;
  amount1: number;
  /** The range to fit. For `centred`, any range; it only fixes the width. */
  tickLower: number;
  tickUpper: number;
  /**
   * Tokens per unit of liquidity that must also be set aside, on top of what the range takes:
   * a depositor's part of what the vault holds undeployed. Zero for a rebalance.
   */
  extra0?: number;
  extra1?: number;
  /** Re-centre the range on the price the swap leaves behind (a rebalance) instead of fitting a fixed one. */
  centred?: { tickSpacing: number };
};

export type SwapPlan = {
  zeroForOne: boolean;
  /** Raw units of the token sold. Zero when no swap is needed. */
  swapAmount: number;
  /** The price the swap is expected to leave, and the range and liquidity that follow from it. */
  sqrtAfter: number;
  tickAfter: number;
  tickLower: number;
  tickUpper: number;
  liquidity: number;
};

type After = { sqrt: number; amount0: number; amount1: number };

/** Holdings and price after selling `x` of one token, assuming the pool's liquidity stays as it is. */
function afterSwap(input: SwapInput, zeroForOne: boolean, x: number): After {
  const { sqrt, poolLiquidity: L, amount0, amount1 } = input;
  const net = x * (1 - (zeroForOne ? input.feeZeroForOne : input.feeOneForZero) / 1e6);
  if (zeroForOne) {
    const next = L > 0 ? (L * sqrt) / (L + net * sqrt) : sqrt;
    const out = L > 0 ? L * (sqrt - next) : net * sqrt * sqrt;
    return { sqrt: next, amount0: amount0 - x, amount1: amount1 + out };
  }
  const next = L > 0 ? sqrt + net / L : sqrt;
  const out = L > 0 ? L * (1 / sqrt - 1 / next) : net / (sqrt * sqrt);
  return { sqrt: next, amount0: amount0 + out, amount1: amount1 - x };
}

function rangeAt(input: SwapInput, sqrt: number) {
  if (!input.centred) return { tickLower: input.tickLower, tickUpper: input.tickUpper };
  const spacing = input.centred.tickSpacing;
  const half = (input.tickUpper - input.tickLower) / 2;
  const centre = Math.floor(tickAtSqrt(sqrt) / spacing) * spacing;
  return { tickLower: centre - half, tickUpper: centre + half };
}

/** Above zero when there is more token0 than the range can pair with the token1 there is. */
function surplus0(input: SwapInput, state: After): number {
  const { tickLower, tickUpper } = rangeAt(input, state.sqrt);
  const unit = unitAmounts(state.sqrt, tickLower, tickUpper);
  const need0 = unit.amount0 + (input.extra0 ?? 0);
  const need1 = unit.amount1 + (input.extra1 ?? 0);
  return state.amount0 * need1 - state.amount1 * need0;
}

/** How much of which token to sell so that the rest fits the range. */
export function balancingSwap(input: SwapInput): SwapPlan {
  if (!input.centred) return solve(input);
  // Where the range lands depends on the price the swap leaves, which depends on the swap. A
  // first pass finds roughly where; the second fits that range exactly.
  const rough = solve(input);
  return solve({ ...input, tickLower: rough.tickLower, tickUpper: rough.tickUpper, centred: undefined });
}

function solve(input: SwapInput): SwapPlan {
  const start: After = { sqrt: input.sqrt, amount0: input.amount0, amount1: input.amount1 };
  const first = surplus0(input, start);
  const zeroForOne = first > 0;
  const available = zeroForOne ? input.amount0 : input.amount1;

  let swapAmount = 0;
  if (first !== 0 && available > 0) {
    // The surplus shrinks steadily as more is sold, so halving the interval finds where it ends.
    let low = 0;
    let high = available;
    for (let i = 0; i < 80; i++) {
      const mid = (low + high) / 2;
      const still = surplus0(input, afterSwap(input, zeroForOne, mid));
      if (zeroForOne ? still > 0 : still < 0) low = mid;
      else high = mid;
    }
    swapAmount = low;
  }

  const end = afterSwap(input, zeroForOne, swapAmount);
  const { tickLower, tickUpper } = rangeAt(input, end.sqrt);
  const unit = unitAmounts(end.sqrt, tickLower, tickUpper);
  const need0 = unit.amount0 + (input.extra0 ?? 0);
  const need1 = unit.amount1 + (input.extra1 ?? 0);
  const liquidity = Math.min(need0 > 0 ? end.amount0 / need0 : Infinity, need1 > 0 ? end.amount1 / need1 : Infinity);
  return {
    zeroForOne,
    swapAmount,
    sqrtAfter: end.sqrt,
    tickAfter: tickAtSqrt(end.sqrt),
    tickLower,
    tickUpper,
    liquidity: Number.isFinite(liquidity) ? Math.max(liquidity, 0) : 0,
  };
}

/** A plain number of raw units as an integer, shaved a little so rounding never asks for more than there is. */
export function toUnits(value: number, shavePartsPerMillion = 1): bigint {
  if (!(value > 0)) return 0n;
  const shaved = value * (1 - shavePartsPerMillion / 1e6);
  return BigInt(Math.floor(shaved).toLocaleString("fullwide", { useGrouping: false }));
}
