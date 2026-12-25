import type { PublicClient } from "viem";

/**
 * The chain's current time in seconds: the timestamp the next block would get. The last block's
 * own timestamp is not enough, because on a quiet network it can be hours old, and a deadline
 * counted from it would already have passed. Falls back to the last block where the node cannot
 * describe the pending one.
 */
export async function chainNow(client: PublicClient): Promise<bigint> {
  const latest = await client.getBlock();
  try {
    const pending = await client.getBlock({ blockTag: "pending" });
    return pending.timestamp > latest.timestamp ? pending.timestamp : latest.timestamp;
  } catch {
    return latest.timestamp;
  }
}
