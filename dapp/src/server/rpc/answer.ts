// Answers a batch of chain reads for the relay: refuses what the relay does not pass on, reuses
// what was answered a moment ago, asks the node for the rest, and falls back to recent answers
// when the node refuses. No imports, so it can be run and tested on its own.

export type RelayCall = { id?: unknown; method?: unknown; params?: unknown };
export type Asked = { answers: { id?: unknown }[] } | { status?: number };

/**
 * Every visitor behind the relay asks the same few questions every few seconds, and the node
 * limits how often one server may ask. An answer is therefore kept for a moment and given to
 * whoever asks the same thing next. Receipts and transactions are never kept: a pending one
 * answers "not yet", and that must not be repeated to someone waiting for it.
 */
export const KEEP_MS = 2000;
/** When the node refuses, an answer this old is still better than none: the page keeps its figures. */
export const STALE_MS = 30_000;
const MAX_KEPT = 4000;
const KEPT_METHODS = new Set(["eth_call", "eth_blockNumber", "eth_getBlockByNumber", "eth_chainId", "eth_getLogs", "eth_getBalance", "eth_getCode", "eth_gasPrice"]);

const keyOf = (call: RelayCall) =>
  typeof call.method === "string" && KEPT_METHODS.has(call.method) ? `${call.method}:${JSON.stringify(call.params ?? [])}` : undefined;

export function makeAnswerer(options: {
  /** Why a call is not passed on, or nothing when it is. */
  refusal: (call: RelayCall) => string | undefined;
  /** Sends calls to the node. */
  ask: (sent: unknown[]) => Promise<Asked>;
  now?: () => number;
}) {
  const { refusal, ask, now = Date.now } = options;
  const kept = new Map<string, { at: number; result: unknown }>();
  const reply = (call: RelayCall, result: unknown) => ({ jsonrpc: "2.0", id: call.id ?? null, result });

  /** One reply per call, in order; or the node's status when it refused and nothing recent could stand in. */
  return async function answer(calls: RelayCall[]): Promise<{ replies: unknown[] } | { failed: number | undefined }> {
    const replies = new Array<unknown>(calls.length);
    const passed: { call: RelayCall; at: number; key?: string }[] = [];
    const start = now();
    calls.forEach((call, at) => {
      const why = refusal(call);
      if (why) {
        replies[at] = { jsonrpc: "2.0", id: call?.id ?? null, error: { code: -32601, message: why } };
        return;
      }
      const key = keyOf(call);
      const hit = key ? kept.get(key) : undefined;
      if (hit && start - hit.at < KEEP_MS) replies[at] = reply(call, hit.result);
      else passed.push({ call, at, key });
    });
    if (passed.length === 0) return { replies };

    // Ids are renumbered on the way out, so a reply cannot be matched to the wrong call.
    const outcome = await ask(passed.map(({ call }, i) => ({ jsonrpc: "2.0", id: i, method: call.method, params: call.params ?? [] })));
    const end = now();
    if (!("answers" in outcome)) {
      const old = passed.map(({ key }) => (key ? kept.get(key) : undefined));
      if (!old.every((entry) => entry && end - entry.at < STALE_MS)) return { failed: outcome.status };
      passed.forEach(({ call, at }, i) => {
        replies[at] = reply(call, old[i]!.result);
      });
      return { replies };
    }

    const byId = new Map(outcome.answers.map((entry) => [entry?.id, entry]));
    if (kept.size > MAX_KEPT) {
      for (const [key, entry] of kept) if (end - entry.at > STALE_MS) kept.delete(key);
      if (kept.size > MAX_KEPT) kept.clear();
    }
    passed.forEach(({ call, at, key }, i) => {
      const entry = byId.get(i) as { result?: unknown; error?: unknown } | undefined;
      // The node answered part of the batch: a recent answer stands in for a missing one, as it does when the node answers nothing.
      const old = entry || !key ? undefined : kept.get(key);
      if (entry) replies[at] = { ...entry, id: call.id ?? null };
      else if (old && end - old.at < STALE_MS) replies[at] = reply(call, old.result);
      else replies[at] = { jsonrpc: "2.0", id: call.id ?? null, error: { code: -32603, message: "no answer from the node" } };
      if (key && entry && entry.error === undefined && entry.result !== undefined) kept.set(key, { at: end, result: entry.result });
    });
    return { replies };
  };
}
