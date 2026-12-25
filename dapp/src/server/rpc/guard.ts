// What the site's own RPC relay will pass on. The relay exists so that pages still load for a
// visitor whose connection cannot reach the chain's endpoint; it is not a general-purpose node.
// It reads only, and only what this app reads: its own contracts, its markets' tokens and feeds.
import deployment from "@/generated/deployment.json";

/** Calls in one request. The markets table alone asks for a dozen reads per market. */
export const MAX_BATCH = 1200;
export const MAX_BODY_BYTES = 1_500_000;
/** The widest block range one log query may span. */
export const MAX_LOG_BLOCKS = 60_000;

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const isAddress = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);

/** Every address the app itself calls. */
export const KNOWN: ReadonlySet<string> = new Set(
  [
    MULTICALL3,
    ...Object.values(deployment).filter(isAddress),
    ...deployment.markets.flatMap((m) => [m.baseToken, m.quoteToken, (m as { feed?: string }).feed]).filter(isAddress),
  ].map((address) => address.toLowerCase()),
);

/** Methods that only describe the chain or one account, and cost the node little. */
const PLAIN = new Set([
  "eth_chainId",
  "net_version",
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getBalance",
  "eth_getCode",
  "eth_getTransactionCount",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
]);

export type Call = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

const blockNumber = (tag: unknown): number | undefined => (typeof tag === "string" && /^0x[0-9a-fA-F]+$/.test(tag) ? Number(BigInt(tag)) : undefined);

/** Why a call is refused, or undefined when it may be passed on. */
export function refusal(call: Call): string | undefined {
  if (typeof call !== "object" || call === null || typeof call.method !== "string") return "not a JSON-RPC call";
  const params = Array.isArray(call.params) ? call.params : [];
  if (PLAIN.has(call.method)) return undefined;

  if (call.method === "eth_call" || call.method === "eth_estimateGas") {
    const to = (params[0] as { to?: unknown } | undefined)?.to;
    // The third parameter overrides contract state for the call: never needed here.
    if (params.length > 2) return "state overrides are not relayed";
    return isAddress(to) && KNOWN.has(to.toLowerCase()) ? undefined : "this relay only calls the app's own contracts";
  }

  if (call.method === "eth_getLogs") {
    const filter = params[0] as { address?: unknown; fromBlock?: unknown; toBlock?: unknown; blockHash?: unknown } | undefined;
    if (!filter || !isAddress(filter.address) || !KNOWN.has(filter.address.toLowerCase())) return "this relay only reads the app's own contracts";
    if (filter.blockHash !== undefined) return undefined;
    const from = blockNumber(filter.fromBlock);
    const to = blockNumber(filter.toBlock);
    if (from === undefined || to === undefined || to < from || to - from > MAX_LOG_BLOCKS) return "the block range is too wide or open-ended";
    return undefined;
  }
  return "this relay does not pass that method on";
}
