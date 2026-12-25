import { connection } from "next/server";
import { makeAnswerer, type Asked } from "@/server/rpc/answer";
import { COMMON_RPC, ownRpc } from "@/server/rpc/endpoints";
import { MAX_BATCH, MAX_BODY_BYTES, refusal, type Call } from "@/server/rpc/guard";
import { inParts } from "@/server/rpc/parts";
import { makeAsk } from "@/server/rpc/spread";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** One more attempt when the node is busy or says "too many requests". More would only add to what it is refusing. */
const RETRY_AFTER_MS = [400];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends calls to one endpoint. `again` allows the one more attempt. */
async function post(url: string, sent: unknown[], again: boolean): Promise<Asked> {
  let status: number | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sent),
        signal: AbortSignal.timeout(12_000),
        cache: "no-store",
      });
      if (response.ok) {
        const parsed: unknown = await response.json();
        return { answers: Array.isArray(parsed) ? parsed : [parsed as { id?: unknown }] };
      }
      status = response.status;
      // Anything but "busy" will not get better by asking again.
      if (status !== 429 && status < 500) return { status };
    } catch (error) {
      status = undefined;
      console.error("rpc relay failed", (error as Error).message);
    }
    if (!again || attempt >= RETRY_AFTER_MS.length) return { status };
    await sleep(RETRY_AFTER_MS[attempt]);
  }
}

const ask = (sent: unknown[]) => makeAsk({ own: ownRpc(), common: COMMON_RPC, post: inParts(post) })(sent as { id?: unknown; method?: unknown }[]);
const answer = makeAnswerer({ refusal: (call) => refusal(call as Call), ask });

/**
 * Relays the app's own chain reads, for visitors whose connection cannot reach the chain's
 * endpoint. Nothing about the visitor is passed on: the node sees only this server.
 */
export async function POST(request: Request) {
  await connection();
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: "too-large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "bad-json" }, 400);
  }
  const batch = Array.isArray(body);
  const calls = (batch ? body : [body]) as Call[];
  if (calls.length === 0 || calls.length > MAX_BATCH) return json({ error: "bad-batch" }, 400);

  const outcome = await answer(calls);
  if ("failed" in outcome) return json({ error: "upstream", status: outcome.failed }, 502);
  return json(batch ? outcome.replies : outcome.replies[0]);
}
