import { getAddress, isAddress } from "viem";
import { referralProblem } from "@/lib/points";
import { referralStore } from "@/server/points/referrals";
import { NO_BACKEND, json, sameOrigin, sessionAddress, sessionSecret } from "@/server/session";

/**
 * Records who invited the signed-in wallet. Only that wallet can say so, by signing in, and only
 * once: otherwise anyone could claim other people's wallets as their own invitations.
 */
export async function POST(request: Request) {
  const store = referralStore();
  const secret = sessionSecret();
  if (!store || !secret) return json(NO_BACKEND, 503);
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);

  const body = (await request.json().catch(() => null)) as { address?: unknown; inviter?: unknown } | null;
  if (typeof body?.address !== "string" || !isAddress(body.address, { strict: false })) return json({ error: "bad-address" }, 400);
  if (typeof body.inviter !== "string" || !isAddress(body.inviter, { strict: false })) return json({ error: "bad-inviter" }, 400);
  const signedIn = await sessionAddress(secret);
  if (!signedIn || signedIn !== getAddress(body.address)) return json({ error: "signed-out" }, 401);

  const referral = { referee: signedIn.toLowerCase(), referrer: body.inviter.toLowerCase() };
  try {
    const problem = referralProblem(referral.referee, referral.referrer, await store.all());
    if (problem) return json({ error: problem }, 409);
    if (!(await store.add(referral))) return json({ error: "already" }, 409);
    return json({ inviter: referral.referrer });
  } catch (error) {
    console.error("referral write failed", error);
    return json({ error: "storage" }, 502);
  }
}
