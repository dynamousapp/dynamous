import { parseAbi, type Address } from "viem";
import deployment from "@/generated/deployment.json";
import { priceAtTick, type Market } from "./dex";

/** The limit-order contract, where this deployment has one. */
export const limitOrdersAddress = (deployment as { limitOrders?: string }).limitOrders as Address | undefined;

export const limitOrdersAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct OrderView { uint256 id; PoolKey key; int24 tickLower; int24 tickUpper; bool zeroForOne; uint128 liquidity; uint256 amount0; uint256 amount1; uint256 fees0; uint256 fees1; bool fillable; }",
  "function place(PoolKey key, int24 tickLower, bool zeroForOne, uint256 amountIn, uint256 deadline) returns (uint256 id, uint256 used)",
  "function cancel(uint256 id, address to) returns (uint256 amount0, uint256 amount1)",
  "function fill(uint256[] ids, uint256 minFilled) returns (uint256 filled)",
  "function ordersOf(address owner) view returns (OrderView[])",
  "error WrongHook()",
  "error PoolNotOpen()",
  "error BadTick()",
  "error PriceAlreadyThere()",
  "error ZeroAmount()",
  "error NotOwner()",
  "error TooFewFilled(uint256 filled)",
  "error Paused()",
  "error Expired()",
]);

export type OrderView = {
  id: bigint;
  key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
  tickLower: number;
  tickUpper: number;
  zeroForOne: boolean;
  liquidity: bigint;
  amount0: bigint;
  amount1: bigint;
  fees0: bigint;
  fees1: bigint;
  fillable: boolean;
};

export type Side = "buy" | "sell";
type Priced = Pick<Market, "baseIsCurrency0" | "baseDecimals" | "quoteDecimals">;

/** The tick (not rounded) at which the base token costs `price` quote tokens. */
export function tickAtPrice(price: number, market: Priced): number {
  const raw = price * 10 ** (market.quoteDecimals - market.baseDecimals);
  const tick = Math.log(raw) / Math.log(1.0001);
  return market.baseIsCurrency0 ? tick : -tick;
}

export type OrderRange = {
  tickLower: number;
  tickUpper: number;
  zeroForOne: boolean;
  /** The price at which the order starts to trade, and the one at which it is done. */
  startPrice: number;
  endPrice: number;
  averagePrice: number;
  /** False when the price is already at or past where the order would start. */
  placeable: boolean;
};

/**
 * The range an order at `price` goes into: the one whose first-traded edge is the nearest tick
 * that is no worse than the price asked. A sell never starts below it, a buy never above it.
 */
export function orderRange(side: Side, price: number, market: Priced, tickSpacing: number, currentTick: number): OrderRange | undefined {
  if (!(price > 0) || !Number.isFinite(price)) return undefined;
  // Selling the base token sells currency0 exactly when the base token is currency0.
  const zeroForOne = (side === "sell") === market.baseIsCurrency0;
  const exact = tickAtPrice(price, market);
  // An order selling currency0 trades upwards from its lower tick; one selling currency1, downwards from its upper tick.
  const tickLower = zeroForOne ? Math.ceil(exact / tickSpacing - 1e-9) * tickSpacing : Math.floor(exact / tickSpacing + 1e-9) * tickSpacing - tickSpacing;
  const tickUpper = tickLower + tickSpacing;
  if (Math.abs(tickLower) > 887_000) return undefined;
  const startPrice = priceAtTick(zeroForOne ? tickLower : tickUpper, market);
  const endPrice = priceAtTick(zeroForOne ? tickUpper : tickLower, market);
  return {
    tickLower,
    tickUpper,
    zeroForOne,
    startPrice,
    endPrice,
    averagePrice: Math.sqrt(startPrice * endPrice),
    placeable: zeroForOne ? currentTick < tickLower : currentTick >= tickUpper,
  };
}
