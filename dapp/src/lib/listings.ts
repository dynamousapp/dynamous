import { parseAbi, type Address, type PublicClient } from "viem";
import deployment from "@/generated/deployment.json";
import { communityMarket, registerCommunity, type Market } from "./dex";

/** The listings contract, when the deployment has one. */
export const listingsAddress = (deployment as { listings?: string }).listings as Address | undefined;

export const listingsAbi = parseAbi([
  "struct Listing { address token; address lister; uint40 listedAt; }",
  "function list(address token, uint160 sqrtPriceX96) returns (bytes32 id)",
  "function count() view returns (uint256)",
  "function indexOf(address token) view returns (uint256)",
  "function page(uint256 start, uint256 size) view returns (Listing[])",
]);

const metadataAbi = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)"]);

/** How many listings the app reads. The newest come last; anything beyond this is reachable by its address only. */
export const MAX_LISTINGS = 300;

export type CommunityListing = { market: Market; lister: Address; listedAt: number };
export type TokenFacts = { symbol: string; name: string; decimals: number };

/**
 * What a token says about itself. Each answer is optional: a token may leave one out, answer in
 * an old format, or fail on purpose, and none of that may stop the rest from loading.
 */
export async function tokenFacts(client: PublicClient, token: Address): Promise<TokenFacts> {
  const read = <T,>(functionName: "symbol" | "name" | "decimals", fallback: T) =>
    (client.readContract({ address: token, abi: metadataAbi, functionName }) as Promise<T>).catch(() => fallback);
  const [symbol, name, decimals] = await Promise.all([read("symbol", ""), read("name", ""), read("decimals", 18)]);
  return { symbol: String(symbol), name: String(name), decimals: Number(decimals) };
}

/** Reads the listed tokens and makes them known to the rest of the app. Newest first. */
export async function loadCommunity(client: PublicClient): Promise<CommunityListing[]> {
  if (!listingsAddress) return [];
  const count = Number(await client.readContract({ address: listingsAddress, abi: listingsAbi, functionName: "count" }));
  const start = Math.max(count - MAX_LISTINGS, 0);
  const rows = count === 0 ? [] : await client.readContract({ address: listingsAddress, abi: listingsAbi, functionName: "page", args: [BigInt(start), BigInt(MAX_LISTINGS)] });
  const facts = await Promise.all(rows.map((row) => tokenFacts(client, row.token)));
  const list: CommunityListing[] = [];
  rows.forEach((row, i) => {
    // More decimals than a number can carry exactly would show wrong amounts, so such a token is left out.
    if (facts[i].decimals > 30) return;
    const market = communityMarket(row.token, facts[i].symbol, facts[i].name, facts[i].decimals);
    if (market) list.push({ market, lister: row.lister, listedAt: Number(row.listedAt) });
  });
  registerCommunity(list.map((entry) => entry.market));
  return list.reverse();
}
