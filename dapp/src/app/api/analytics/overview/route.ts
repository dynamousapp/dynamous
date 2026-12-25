import { connection } from "next/server";
import { overview } from "@/server/analytics/read";

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": status === 200 ? "public, s-maxage=30, stale-while-revalidate=120" : "no-store" } });

/** Totals, daily volume and per-market figures for the analytics page. */
export async function GET() {
  await connection();
  try {
    const result = await overview();
    return result ? reply(result) : reply({ error: "no-backend" }, 503);
  } catch (error) {
    console.error("overview failed", error);
    return reply({ error: "storage" }, 502);
  }
}
