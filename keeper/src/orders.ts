// Limit orders: finding the ones the price has gone all the way through, and filling them.
// Filling is open to anyone and pays only the order's owner, so the keeper needs no role for it.
import { parseAbi, type Address, type Hex, type PublicClient } from "viem";

export const ordersAbi = parseAbi([
  "function openCount(bytes32 pool) view returns (uint256)",
  "function fillable(bytes32 pool, uint256 start, uint256 count) view returns (uint256[] ids)",
  "function fill(uint256[] ids, uint256 minFilled) returns (uint256 filled)",
]);

export type OrderRules = {
  /** Orders filled by one transaction. Each costs about as much gas as a withdrawal. */
  maxPerTransaction: number;
  maxTransactionsPerCycle: number;
  /** Open orders looked at per read while searching a pool. */
  scanSize: number;
};

export const DEFAULT_ORDER_RULES: OrderRules = { maxPerTransaction: 8, maxTransactionsPerCycle: 3, scanSize: 200 };

export function checkOrderRules(rules: OrderRules): void {
  for (const key of ["maxPerTransaction", "maxTransactionsPerCycle", "scanSize"] as const) {
    if (!(Number.isInteger(rules[key]) && rules[key] >= 1)) throw new Error(`policy: orders.${key} must be a whole number of at least 1`);
  }
}

/** Splits the orders to fill into transactions; what does not fit this cycle waits for the next. */
export function batches<T>(ids: T[], rules: OrderRules): { send: T[][]; deferred: number } {
  const send: T[][] = [];
  for (let i = 0; i < ids.length && send.length < rules.maxTransactionsPerCycle; i += rules.maxPerTransaction) {
    send.push(ids.slice(i, i + rules.maxPerTransaction));
  }
  return { send, deferred: ids.length - send.reduce((sum, batch) => sum + batch.length, 0) };
}

/** Every order of a pool that can be filled right now. */
export async function fillableOrders(client: PublicClient, orders: Address, pool: Hex, rules: OrderRules): Promise<bigint[]> {
  const contract = { address: orders, abi: ordersAbi } as const;
  const open = Number(await client.readContract({ ...contract, functionName: "openCount", args: [pool] }));
  const found: bigint[] = [];
  for (let start = 0; start < open; start += rules.scanSize) {
    found.push(...(await client.readContract({ ...contract, functionName: "fillable", args: [pool, BigInt(start), BigInt(rules.scanSize)] })));
  }
  return found;
}
