import { createTransport, http, type EIP1193RequestFn, type Transport } from "viem";

const REMEMBER = "dynamous-rpc-relay";
/** How long the chain's own endpoint gets before the site's relay is tried instead. */
const DIRECT_TIMEOUT = 4_000;

/** How often a page asks the chain again while it reads the chain directly, in milliseconds. */
const DIRECT_POLL = 4_000;
/**
 * And through the relay. Every request there is a run of this site's server, which is counted and
 * paid for, and the node behind it limits how often one server may ask, so the page asks far less often.
 */
const RELAY_POLL = 20_000;

let relaying = false;
/** true once this browser reads the chain through the site's relay. */
export const usingRelay = () => relaying;
/** How long to wait before reading the chain again. Give it to a query as its `refetchInterval`. */
export const pollInterval = () => (relaying ? RELAY_POLL : DIRECT_POLL);

/** Failures of the connection itself, as opposed to an answer from the node that says no. */
function unreachable(error: unknown): boolean {
  for (let e = error as { name?: string; status?: number; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.name === "TimeoutError") return true;
    // A request that got no HTTP answer at all has no status.
    if (e.name === "HttpRequestError") return e.status === undefined || e.status >= 500 || e.status === 403 || e.status === 451;
  }
  return false;
}

/**
 * Reads the chain at its own endpoint and, where the visitor's connection cannot reach it, through
 * this site's relay (/api/rpc) from then on. Some networks block the chain's public endpoint;
 * the pages should still load there. The choice is remembered for the browser session, so only
 * the first read pays for finding out.
 */
export function withRelay(url: string | undefined): Transport {
  return (params) => {
    const direct = http(url, { batch: true, retryCount: 0, timeout: DIRECT_TIMEOUT })(params);
    if (typeof window === "undefined") return direct;
    // Reads asked for within a tenth of a second travel as one request, and a refused one is tried
    // once more, not three times: each attempt is another run of the server.
    const relay = http(`${window.location.origin}/api/rpc`, { batch: { wait: 100, batchSize: 1000 }, retryCount: 1 })(params);

    let relayed = false;
    try {
      relayed = sessionStorage.getItem(REMEMBER) === "1";
    } catch {}
    relaying = relayed;

    const request = (async (args: Parameters<typeof direct.request>[0]) => {
      if (!relayed) {
        try {
          return await direct.request(args);
        } catch (error) {
          if (!unreachable(error)) throw error;
          relayed = relaying = true;
          try {
            sessionStorage.setItem(REMEMBER, "1");
          } catch {}
        }
      }
      return relay.request(args);
    }) as EIP1193RequestFn;
    // The relay's own transport already retries; this wrapper adds none on top.
    return createTransport({ key: "http", name: "HTTP with relay", type: "http", retryCount: 0, timeout: params.timeout, request });
  };
}
