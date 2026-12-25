"use client";

import Link from "next/link";
import { formatAmount, formatFee } from "@/lib/dex";
import { useTrending } from "@/lib/useTrending";
import { TokenIcon } from "@/components/TokenIcon";

const signed = (fraction: number) => `${fraction >= 0 ? "+" : "−"}${Math.abs(fraction * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

/** The busiest markets right now, by swap volume over the recent blocks. Hidden when the chain cannot be read. */
export function Trending() {
  const { data, isError, isLoading } = useTrending();
  if (isError) return null;

  return (
    <section className="trending" aria-label="Trending markets">
      <div className="trending-head">
        <h2>Trending</h2>
        <span className="muted small">
          {data ? `By swap volume over the last ${data.blocks.toLocaleString("en-US")} blocks · updates every 15 s` : "Reading recent swaps…"}
        </span>
      </div>
      {data && data.trends.length === 0 && <p className="muted">No swaps in that window yet. The first trade puts its market here.</p>}
      {isLoading && <p className="muted">Loading…</p>}
      {data && data.trends.length > 0 && (
        <ol className="trending-list">
          {data.trends.map((trend, index) => (
            <li key={trend.market.id}>
              <Link href={`/markets/${trend.market.base.toLowerCase()}`} className="card trend">
                <span className="trend-top">
                  <span className="muted small">#{index + 1}</span>
                  <span className={trend.change > 0 ? "trend-change up" : trend.change < 0 ? "trend-change down" : "trend-change"}>
                    {trend.swaps > 1 ? signed(trend.change) : "–"}
                  </span>
                </span>
                <strong className="with-icon">
                  <TokenIcon symbol={trend.market.base} size={24} />
                  {trend.market.base}/{trend.market.quote}
                </strong>
                <span className="trend-volume">
                  {formatAmount(trend.volume, 0)} <span className="muted">{trend.market.quote}</span>
                </span>
                <span className="muted small">
                  {trend.swaps} {trend.swaps === 1 ? "swap" : "swaps"} · last fee {formatFee(trend.lastFee)}
                </span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
