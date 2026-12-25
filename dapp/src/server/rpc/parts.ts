// Sends a large batch to a node as several small ones, one after another. A node that counts a
// batch against its limit turns a large one away whole; turned away in parts, most of the page
// still gets its figures and the rest arrive on the next refresh. No imports, so it can be tested alone.

export type Asked = { answers: { id?: unknown }[] } | { status?: number };
export type Post<Sent> = (url: string, sent: Sent[], again: boolean) => Promise<Asked>;

/** Calls in one request to the node. */
export const PART = 40;
/** A pause between requests, and a longer one after the node has turned one away. */
export const GAP_MS = 120;
export const AFTER_REFUSAL_MS = 700;
/** Two parts refused in a row: the node means it, and asking for the rest would only add to it. */
const GIVE_UP_AFTER = 2;

export function inParts<Sent>(post: Post<Sent>, options: { sleep?: (ms: number) => Promise<unknown>; size?: number } = {}): Post<Sent> {
  const { sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)), size = PART } = options;
  return async (url, sent, again) => {
    if (sent.length <= size) return post(url, sent, again);
    const answers: { id?: unknown }[] = [];
    let status: number | undefined;
    let refusedInARow = 0;
    for (let from = 0; from < sent.length; from += size) {
      if (from > 0) await sleep(refusedInARow ? AFTER_REFUSAL_MS : GAP_MS);
      const part = await post(url, sent.slice(from, from + size), again);
      if ("answers" in part) {
        answers.push(...part.answers);
        refusedInARow = 0;
      } else {
        status = part.status;
        if (++refusedInARow >= GIVE_UP_AFTER) break;
      }
    }
    return answers.length ? { answers } : { status };
  };
}
