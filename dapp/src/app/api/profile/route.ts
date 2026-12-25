import { getAddress, isAddress } from "viem";
import { DEFAULT_PROFILE, sanitizeProfile } from "@/lib/profile";
import { NO_BACKEND, backend, json, sameOrigin, sessionAddress } from "@/server/session";

/** A profile is stored under the lower-case address. */
const key = (address: string) => address.toLowerCase();

/** The signed-in wallet's profile. `?address=` says which wallet the page is showing. */
export async function GET(request: Request) {
  const server = backend();
  if (!server) return json(NO_BACKEND, 503);

  const asked = new URL(request.url).searchParams.get("address");
  if (!asked || !isAddress(asked, { strict: false })) return json({ error: "bad-address" }, 400);
  const signedIn = await sessionAddress(server.secret);
  if (!signedIn || signedIn !== getAddress(asked)) return json({ error: "signed-out" }, 401);

  try {
    return json({ profile: (await server.store.get(key(signedIn))) ?? DEFAULT_PROFILE });
  } catch (error) {
    console.error("profile read failed", error);
    return json({ error: "storage" }, 502);
  }
}

export async function PUT(request: Request) {
  const server = backend();
  if (!server) return json(NO_BACKEND, 503);
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);

  const signedIn = await sessionAddress(server.secret);
  const body = (await request.json().catch(() => null)) as { address?: unknown; profile?: unknown } | null;
  if (typeof body?.address !== "string" || !isAddress(body.address, { strict: false })) return json({ error: "bad-address" }, 400);
  // The page names the wallet it is editing, so a session left over from another wallet cannot be written to by mistake.
  if (!signedIn || signedIn !== getAddress(body.address)) return json({ error: "signed-out" }, 401);

  const profile = sanitizeProfile(body.profile);
  try {
    await server.store.put(key(signedIn), profile);
    return json({ profile });
  } catch (error) {
    console.error("profile write failed", error);
    return json({ error: "storage" }, 502);
  }
}
