import { cookies } from "next/headers";
import { getAddress, isAddress } from "viem";
import { createSiweMessage, generateSiweNonce } from "viem/siwe";
import deployment from "@/generated/deployment.json";
import { CHALLENGE_COOKIE, CHALLENGE_SECONDS, NO_BACKEND, backend, cookieOptions, json, sameOrigin, seal } from "@/server/session";

/** Hands out the message a wallet signs to prove it owns its address. */
export async function POST(request: Request) {
  const server = backend();
  if (!server) return json(NO_BACKEND, 503);
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);

  const body = (await request.json().catch(() => null)) as { address?: unknown } | null;
  if (typeof body?.address !== "string" || !isAddress(body.address, { strict: false })) return json({ error: "bad-address" }, 400);

  const origin = new URL(request.headers.get("origin")!);
  const now = new Date();
  const message = createSiweMessage({
    address: getAddress(body.address),
    chainId: deployment.chainId,
    domain: origin.host,
    uri: origin.origin,
    version: "1",
    nonce: generateSiweNonce(),
    statement: "Sign in to Dynamous to load and save your profile. This costs nothing and sends no transaction.",
    issuedAt: now,
    expirationTime: new Date(now.getTime() + CHALLENGE_SECONDS * 1000),
  });

  // The message itself is kept in a sealed cookie, so the answer can only come from this browser
  // and the server never has to trust a message the client sends back.
  (await cookies()).set(CHALLENGE_COOKIE, seal(server.secret, "challenge", message, CHALLENGE_SECONDS), cookieOptions(CHALLENGE_SECONDS));
  return json({ message });
}
