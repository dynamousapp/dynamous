import { cookies } from "next/headers";
import { CHALLENGE_COOKIE, SESSION_COOKIE, json, sameOrigin } from "@/server/session";

export async function POST(request: Request) {
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  jar.delete(CHALLENGE_COOKIE);
  return json({ ok: true });
}
