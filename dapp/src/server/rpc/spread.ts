// Spreads the relay's calls over two endpoints: the site's own one, which answers quickly but
// only about the newest blocks and only so many calls at a time, and the chain's public one,
// which answers everything but turns a busy server away. No imports, so it can be tested alone.

export type Asked = { answers: { id?: unknown }[] } | { status?: number };
export type Sent = { id?: unknown; method?: unknown };
type Answer = { id?: unknown; error?: { code?: unknown; message?: unknown } };

/** Events are read over ranges of blocks, which an endpoint that keeps only recent blocks refuses. */
const wantsHistory = (call: Sent) => call.method === "eth_getLogs";

/**
 * Whether an answer is the endpoint declining the call (its plan keeps no old blocks, or allows no
 * more calls this second) rather than the chain's answer. A call that reverted is the chain's answer.
 */
export function declined(answer: Answer | undefined): boolean {
  if (!answer) return true;
  const error = answer.error;
  if (!error) return false;
  if (error.code === -32002 || error.code === -32005) return true;
  return typeof error.message === "string" && /\bplan\b|rate.?limit|rps limit|too many requests|archive/i.test(error.message);
}

export function makeAsk(options: {
  /** The site's own endpoint, when it has one. */
  own?: string;
  /** The chain's public endpoint. */
  common: string;
  post: (url: string, sent: Sent[], again: boolean) => Promise<Asked>;
}) {
  const { own, common, post } = options;

  return async function ask(sent: Sent[]): Promise<Asked> {
    if (!own || own === common) return post(common, sent, true);

    const recent = sent.filter((call) => !wantsHistory(call));
    const history = sent.filter(wantsHistory);
    const none: Asked = { answers: [] };
    // The own endpoint is not asked twice: what it does not answer goes to the public one instead.
    const [first, old] = await Promise.all([recent.length ? post(own, recent, false) : none, history.length ? post(common, history, true) : none]);

    const answers = new Map<unknown, Answer>();
    let status: number | undefined;

    const firstAnswers = "answers" in first ? new Map(first.answers.map((entry) => [entry?.id, entry as Answer])) : undefined;
    if (!firstAnswers) status = (first as { status?: number }).status;
    const left = recent.filter((call) => declined(firstAnswers?.get(call.id)));
    for (const call of recent) if (!left.includes(call)) answers.set(call.id, firstAnswers!.get(call.id)!);
    if (left.length) {
      const second = await post(common, left, true);
      if ("answers" in second) for (const entry of second.answers) answers.set(entry?.id, entry as Answer);
      else {
        status = second.status;
        // Better the first endpoint's own words than nothing.
        for (const call of left) if (firstAnswers?.has(call.id)) answers.set(call.id, firstAnswers.get(call.id)!);
      }
    }

    if ("answers" in old) for (const entry of old.answers) answers.set(entry?.id, entry as Answer);
    else if (history.length) {
      status = old.status;
      // A range within the newest blocks is something the own endpoint can still answer.
      const last = await post(own, history, false);
      if ("answers" in last) for (const entry of last.answers) answers.set(entry?.id, entry as Answer);
    }

    return answers.size ? { answers: [...answers.values()] } : { status };
  };
}
