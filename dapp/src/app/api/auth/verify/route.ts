import { cookies } from "next/headers";
import { getAddress, isHex, verifyMessage } from "viem";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import {
  CHALLENGE_COOKIE,
  NO_BACKEND,
  SESSION_COOKIE,
  SESSION_SECONDS,
  backend,
  cookieOptions,
  json,
  sameOrigin,
  seal,
  unseal,
} from "@/server/session";

/** Checks the signed sign-in message and starts a session for the wallet that signed it. */
export async function POST(request: Request) {
  const server = backend();
  if (!server) return json(NO_BACKEND, 503);
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);

  const jar = await cookies();
  const message = unseal<string>(server.secret, "challenge", jar.get(CHALLENGE_COOKIE)?.value);
  // This browser gets one attempt per challenge. The challenge itself stays valid until it expires
  // (five minutes); it is useless to anyone without both the cookie and the wallet's signature.
  jar.delete(CHALLENGE_COOKIE);
  if (!message) return json({ error: "challenge-expired" }, 401);

  const body = (await request.json().catch(() => null)) as { signature?: unknown } | null;
  if (typeof body?.signature !== "string" || !isHex(body.signature)) return json({ error: "bad-signature" }, 400);

  const fields = parseSiweMessage(message);
  const host = new URL(request.headers.get("origin")!).host;
  if (!fields.address || !validateSiweMessage({ message: fields, domain: host })) return json({ error: "challenge-expired" }, 401);

  const valid = await verifyMessage({ address: fields.address, message, signature: body.signature }).catch(() => false);
  if (!valid) return json({ error: "bad-signature" }, 401);

  const address = getAddress(fields.address);
  jar.set(SESSION_COOKIE, seal(server.secret, "session", address, SESSION_SECONDS), cookieOptions(SESSION_SECONDS));
  return json({ address });
}
