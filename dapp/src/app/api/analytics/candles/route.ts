import { connection } from "next/server";
import { chartMarket, isSpan, marketCandles } from "@/server/analytics/read";

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": status === 200 ? "public, s-maxage=30, stale-while-revalidate=120" : "no-store" } });

/** Price candles of one market: `?base=NVDA&span=3600`, or `?base=0x<token>` for a community market. */
export async function GET(request: Request) {
  await connection();
  const query = new URL(request.url).searchParams;
  const span = Number(query.get("span") ?? 3600);
  if (!isSpan(span)) return reply({ error: "bad-request" }, 400);
  try {
    const market = await chartMarket(query.get("base") ?? "");
    if (!market) return reply({ error: "bad-request" }, 400);
    const result = await marketCandles(market, span);
    return result ? reply(result) : reply({ error: "no-backend" }, 503);
  } catch (error) {
    console.error("candles failed", error);
    return reply({ error: "storage" }, 502);
  }
}
