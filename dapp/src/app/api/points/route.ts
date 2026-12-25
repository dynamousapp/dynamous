import { connection } from "next/server";
import { isAddress } from "viem";
import { points } from "@/server/points/read";

// The bare leaderboard may be shared for a few seconds. One wallet's standing is never kept: it has to change the moment an invitation is confirmed.
const reply = (body: unknown, status = 200, shared = false) =>
  Response.json(body, { status, headers: { "cache-control": status === 200 && shared ? "public, s-maxage=30, stale-while-revalidate=120" : "no-store" } });

/** The points leaderboard. `?address=` adds that wallet's own standing. Everything here is derived from public chain data. */
export async function GET(request: Request) {
  await connection();
  const asked = new URL(request.url).searchParams.get("address");
  if (asked !== null && !isAddress(asked, { strict: false })) return reply({ error: "bad-address" }, 400);
  try {
    const result = await points(asked ?? undefined);
    return result ? reply(result, 200, asked === null) : reply({ error: "no-backend" }, 503);
  } catch (error) {
    console.error("points failed", error);
    return reply({ error: "storage" }, 502);
  }
}
