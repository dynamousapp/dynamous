// Managed liquidity: reading the vaults and deciding when, and how, to move one's range.
import { parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { Deployment, OpenMarket } from "./chain.ts";
import { balancingSwap, sqrtFromX96, toUnits, unitAmounts, type SwapPlan } from "./vaultMath.ts";

export const vaultAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Vault { PoolKey key; int24 tickLower; int24 tickUpper; int24 halfWidth; int24 maxMove; uint24 maxFee; bool depositsPaused; uint64 lastRebalance; uint128 liquidity; uint256 totalShares; uint256 idle0; uint256 idle1; uint256 acc; }",
  "function REBALANCE_INTERVAL() view returns (uint256)",
  "function vaultOf(bytes32 id) view returns (Vault)",
  "function rebalance(PoolKey key, int24 tickLower, bool zeroForOne, uint256 swapAmount, int24 minTick, int24 maxTick, uint128 minLiquidity)",
  "error TooSoon()",
  "error FeeTooHigh(uint24 fee)",
  "error PriceMovedTooFar(int24 from, int24 to)",
  "error PriceOutOfBounds(int24 tick)",
  "error TooLittleLiquidity(uint128 liquidity)",
  "error TooMuchIdle()",
  "error BadRange()",
  "error SwapTooLarge()",
  "error AccessManagedUnauthorized(address caller)",
]);
const quoteAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function quoteFee(PoolKey key, bool zeroForOne) view returns (uint24)",
]);
const stateViewAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
]);

export type VaultRules = {
  /** Move a range once the price has been outside it for this many cycles in a row. */
  confirmCycles: number;
  /** While waiting, the price may wander this many ticks between cycles and still count as settled. */
  settleTicks: number;
  /** Where a market has a reference price, the pool's price must be within this of it. In pips. */
  maxDeviationPips: number;
  /** The pool's tick may end up this far from where the keeper expects it. */
  toleranceTicks: number;
  /** The rebalance must deploy at least this share of the liquidity the keeper expects. In pips. */
  minLiquidityPips: number;
  maxPerCycle: number;
};

export const DEFAULT_VAULT_RULES: VaultRules = {
  confirmCycles: 3,
  settleTicks: 30,
  maxDeviationPips: 10_000,
  toleranceTicks: 30,
  minLiquidityPips: 990_000,
  maxPerCycle: 4,
};

export function checkVaultRules(rules: VaultRules): void {
  const fail = (message: string): never => {
    throw new Error(`policy: vaults.${message}`);
  };
  if (!(Number.isInteger(rules.confirmCycles) && rules.confirmCycles >= 1)) fail("confirmCycles must be a whole number of at least 1");
  if (!(rules.settleTicks >= 0)) fail("settleTicks must not be negative");
  if (!(rules.maxDeviationPips > 0)) fail("maxDeviationPips must be above zero");
  if (!(rules.toleranceTicks >= 1)) fail("toleranceTicks must be at least 1");
  if (!(rules.minLiquidityPips > 0 && rules.minLiquidityPips <= 1_000_000)) fail("minLiquidityPips must be between 1 and 1000000");
  if (!(rules.maxPerCycle >= 1)) fail("maxPerCycle must be at least 1");
}

export type VaultState = {
  tickLower: number;
  tickUpper: number;
  halfWidth: number;
  maxMove: number;
  maxFee: number;
  lastRebalance: number;
  liquidity: bigint;
  totalShares: bigint;
  idle0: bigint;
  idle1: bigint;
};
export type PoolState = { sqrtPriceX96: bigint; tick: number; liquidity: bigint; feeZeroForOne: number; feeOneForZero: number };

/** What the keeper remembers about a vault between cycles. */
export type Watch = { outsideCycles: number; lastTick: number };

export type Verdict = { act: boolean; why: string; watch: Watch | undefined };

/**
 * Whether a vault's range should be moved now. A range is only moved once the price has left it
 * and stayed put for a few cycles: moving costs a swap fee, and a price that someone pushed for
 * one block should not be followed.
 */
export function shouldRebalance(
  vault: VaultState,
  pool: PoolState,
  watch: Watch | undefined,
  rules: VaultRules,
  now: number,
  interval: number,
  /** Pool price over reference price, where the market has a fresh reference. */
  priceRatio: number | undefined,
): Verdict {
  if (vault.halfWidth === 0) return { act: false, why: "no vault", watch: undefined };
  if (vault.totalShares === 0n) return { act: false, why: "empty", watch: undefined };
  if (pool.sqrtPriceX96 === 0n) return { act: false, why: "no price", watch: undefined };
  const inRange = vault.tickLower <= pool.tick && pool.tick < vault.tickUpper;
  // Liquidity that is all undeployed (a withdrawal emptied the range) is put back to work too.
  if (inRange && vault.liquidity > 0n) return { act: false, why: "in range", watch: undefined };

  const settled = watch !== undefined && Math.abs(pool.tick - watch.lastTick) <= rules.settleTicks;
  const next: Watch = { outsideCycles: settled ? watch.outsideCycles + 1 : 1, lastTick: pool.tick };
  if (next.outsideCycles < rules.confirmCycles) return { act: false, why: `settling ${next.outsideCycles}/${rules.confirmCycles}`, watch: next };
  if (now < vault.lastRebalance + interval) return { act: false, why: "too soon after the last move", watch: next };
  if (priceRatio !== undefined && Math.abs(priceRatio - 1) * 1e6 > rules.maxDeviationPips) {
    return { act: false, why: "pool price is away from the reference price", watch: next };
  }
  return { act: true, why: inRange ? "undeployed" : "out of range", watch: next };
}

export type Move = {
  tickLower: number;
  zeroForOne: boolean;
  swapAmount: bigint;
  minTick: number;
  maxTick: number;
  minLiquidity: bigint;
  plan: SwapPlan;
};

/** The rebalance to send: the new range, the swap that fits the vault's tokens to it, and its guards. */
export function planMove(vault: VaultState, pool: PoolState, tickSpacing: number, rules: VaultRules): Move | { skip: string } {
  const sqrt = sqrtFromX96(pool.sqrtPriceX96);
  const unit = unitAmounts(sqrt, vault.tickLower, vault.tickUpper);
  const liquidity = Number(vault.liquidity);
  const plan = balancingSwap({
    sqrt,
    // The vault's own liquidity is withdrawn before it swaps.
    poolLiquidity: Math.max(Number(pool.liquidity) - (vault.tickLower <= pool.tick && pool.tick < vault.tickUpper ? liquidity : 0), 0),
    feeZeroForOne: pool.feeZeroForOne,
    feeOneForZero: pool.feeOneForZero,
    amount0: unit.amount0 * liquidity + Number(vault.idle0),
    amount1: unit.amount1 * liquidity + Number(vault.idle1),
    tickLower: -vault.halfWidth,
    tickUpper: vault.halfWidth,
    centred: { tickSpacing },
  });
  const fee = plan.zeroForOne ? pool.feeZeroForOne : pool.feeOneForZero;
  if (plan.swapAmount > 0 && fee > vault.maxFee) return { skip: `the swap fee (${fee}) is above the vault's limit (${vault.maxFee})` };
  if (Math.abs(plan.tickAfter - pool.tick) > vault.maxMove) return { skip: "the swap would move the price further than the vault allows" };
  if (!(plan.liquidity > 0)) return { skip: "nothing to deploy" };
  return {
    tickLower: plan.tickLower,
    zeroForOne: plan.zeroForOne,
    swapAmount: toUnits(plan.swapAmount),
    minTick: Math.max(plan.tickAfter - rules.toleranceTicks, plan.tickLower),
    maxTick: Math.min(plan.tickAfter + rules.toleranceTicks, plan.tickUpper - 1),
    minLiquidity: toUnits((plan.liquidity * rules.minLiquidityPips) / 1e6),
    plan,
  };
}

export async function readVault(client: PublicClient, deployment: Deployment & { vault: Address }, market: OpenMarket): Promise<{ vault: VaultState; pool: PoolState; key: PoolKey }> {
  const view = { address: deployment.stateView, abi: stateViewAbi } as const;
  const v = await client.readContract({ address: deployment.vault, abi: vaultAbi, functionName: "vaultOf", args: [market.id] });
  const key: PoolKey = { currency0: market.currency0, currency1: market.currency1, fee: 0x800000, tickSpacing: market.tickSpacing, hooks: deployment.hook };
  const vault: VaultState = {
    tickLower: v.tickLower,
    tickUpper: v.tickUpper,
    halfWidth: v.halfWidth,
    maxMove: v.maxMove,
    maxFee: v.maxFee,
    lastRebalance: Number(v.lastRebalance),
    liquidity: v.liquidity,
    totalShares: v.totalShares,
    idle0: v.idle0,
    idle1: v.idle1,
  };
  if (vault.halfWidth === 0 || vault.totalShares === 0n) {
    return { vault, key, pool: { sqrtPriceX96: 0n, tick: 0, liquidity: 0n, feeZeroForOne: 0, feeOneForZero: 0 } };
  }
  const quote = { address: deployment.hook, abi: quoteAbi, functionName: "quoteFee" } as const;
  const [slot0, liquidity, feeZeroForOne, feeOneForZero] = await Promise.all([
    client.readContract({ ...view, functionName: "getSlot0", args: [market.id] }),
    client.readContract({ ...view, functionName: "getLiquidity", args: [market.id] }),
    client.readContract({ ...quote, args: [key, true] }),
    client.readContract({ ...quote, args: [key, false] }),
  ]);
  return { vault, key, pool: { sqrtPriceX96: slot0[0], tick: slot0[1], liquidity, feeZeroForOne, feeOneForZero } };
}

export type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
export type { Hex };
