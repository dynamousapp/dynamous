"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { formatAmount } from "@/lib/dex";
import { compact, dayLabel, getJson, ticks, useWidth, type SyncInfo } from "@/lib/chart";
import { TokenIcon } from "@/components/TokenIcon";

type MarketStats = { base: string; name: string; category: string; price?: number; change24h?: number; volume24h: number; fees24h: number; swaps24h: number; tvl: number };
type CommunityStats = Omit<MarketStats, "category" | "tvl"> & { token: string; quoteLiquidity: number };
type Overview = {
  quote: string;
  totals: { tvl: number; volume24h: number; fees24h: number; swaps24h: number; volume30d: number; fees30d: number };
  daily: { t: number; volume: number; fees: number }[];
  markets: MarketStats[];
  community?: CommunityStats[];
  sync: SyncInfo;
  now: number;
};

const MEASURES = [
  { id: "volume", label: "Volume" },
  { id: "fees", label: "Fees" },
] as const;
type Measure = (typeof MEASURES)[number]["id"];

const HEIGHT = 200;
const TOP = 10;
const AXIS = 56;
const FOOT = 22;

const signed = (fraction: number) => `${fraction >= 0 ? "+" : "−"}${Math.abs(fraction * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

/** A bar with a rounded top that stands on the baseline. */
function bar(x: number, yTop: number, width: number, base: number): string {
  const r = Math.min(4, width / 2, (base - yTop) / 2);
  return `M${x},${base}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + width - r}Q${x + width},${yTop} ${x + width},${yTop + r}V${base}Z`;
}

function DailyBars({ daily, measure, quote }: { daily: Overview["daily"]; measure: Measure; quote: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const plot = Math.max(width - AXIS, 0);
  const step = plot / daily.length;
  const thick = Math.max(step - 2, 1);
  const max = Math.max(...daily.map((d) => d[measure]), 0);
  const base = TOP + HEIGHT;
  const y = (value: number) => (max > 0 ? base - (value / max) * HEIGHT : base);
  const at = hover === null ? null : daily[hover];

  return (
    <div ref={ref} className="chart" onPointerLeave={() => setHover(null)}>
      {width > 0 && (
        <svg width={width} height={TOP + HEIGHT + FOOT} role="img" aria-label={`Daily swap ${measure} in ${quote} over the last ${daily.length} days`}>
          {(max > 0 ? ticks(0, max, 3) : [0]).map((value, i) => (
            <g key={i}>
              <line className={i === 0 ? "chart-base" : "chart-grid"} x1={0} x2={plot} y1={y(value)} y2={y(value)} />
              <text className="chart-axis" x={plot + 8} y={y(value) + 4}>
                {compact(value)}
              </text>
            </g>
          ))}
          {daily.map((d, i) => (
            <g key={d.t} tabIndex={0} className={hover === i ? "day on" : "day"} onPointerEnter={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} aria-label={`${dayLabel(d.t)}: ${formatAmount(d[measure], 2)} ${quote}`}>
              {/* The whole column answers the pointer, not only the painted bar. */}
              <rect x={i * step} y={TOP} width={step} height={HEIGHT} fill="transparent" />
              {d[measure] > 0 && <path d={bar(i * step + (step - thick) / 2, Math.min(y(d[measure]), base - 1), thick, base)} />}
            </g>
          ))}
          {[0, 7, 14, 21, daily.length - 1].map((i) => (
            <text key={i} className="chart-axis" x={(i + 0.5) * step} y={TOP + HEIGHT + FOOT - 5} textAnchor={i === 0 ? "start" : i === daily.length - 1 ? "end" : "middle"}>
              {dayLabel(daily[i].t)}
            </text>
          ))}
        </svg>
      )}
      {at && (
        <div className="chart-tip" style={{ left: Math.min(Math.max((hover! + 0.5) * step, 80), Math.max(plot - 80, 80)) }} role="status">
          <span className="muted">{dayLabel(at.t)}</span>
          <strong>
            {formatAmount(at[measure], 2)} {quote}
          </strong>
        </div>
      )}
    </div>
  );
}

export function Analytics() {
  const [measure, setMeasure] = useState<Measure>("volume");
  const { data, isError, isLoading } = useQuery({
    queryKey: ["analytics-overview"],
    queryFn: () => getJson<Overview>("/api/analytics/overview"),
    refetchInterval: 60_000,
    retry: false,
  });

  if (isLoading) return <p className="muted">Loading…</p>;
  if (isError || !data) return <p className="notice bad">Analytics are not available right now. Trading is not affected.</p>;

  const { totals, quote } = data;
  const tiles = [
    { label: "Liquidity in the pools", value: compact(totals.tvl), unit: quote },
    { label: "Swap volume, 24 hours", value: compact(totals.volume24h), unit: quote },
    { label: "Swap fees, 24 hours", value: compact(totals.fees24h), unit: quote },
    { label: "Swaps, 24 hours", value: totals.swaps24h.toLocaleString("en-US"), unit: "" },
  ];
  const total = measure === "volume" ? totals.volume30d : totals.fees30d;

  return (
    <div className="stack analytics">
      {data.sync?.locating ? (
        <p className="notice">Looking for the block these markets started at. The figures appear once it is found; reload in a moment.</p>
      ) : (
        data.sync &&
        data.sync.behind > 20 && <p className="notice">Still reading {data.sync.behind.toLocaleString("en-US")} blocks of history. The figures below grow until that is done.</p>
      )}

      <div className="tiles">
        {tiles.map((tile) => (
          <div key={tile.label} className="card tile">
            <span className="muted small">{tile.label}</span>
            <strong>
              {tile.value} {tile.unit && <span className="muted">{tile.unit}</span>}
            </strong>
          </div>
        ))}
      </div>

      <section className="card chart-card">
        <div className="card-head">
          <h2>Daily swap {measure}</h2>
          <div className="chips" role="tablist" aria-label="What the bars show">
            {MEASURES.map((m) => (
              <button key={m.id} role="tab" aria-selected={m.id === measure} className={m.id === measure ? "chip-button active" : "chip-button"} onClick={() => setMeasure(m.id)}>
                {m.label}
              </button>
            ))}
          </div>
        </div>
        <p className="chart-summary">
          <strong>
            {formatAmount(total, 2)} {quote}
          </strong>
          <span className="muted">over the last {data.daily.length} days · days are counted in UTC</span>
        </p>
        <DailyBars daily={data.daily} measure={measure} quote={quote} />
      </section>

      <div className="card table-card">
        <table className="table">
          <thead>
            <tr>
              <th>Market</th>
              <th className="num">Price</th>
              <th className="num">24 h change</th>
              <th className="num">Volume, 24 h</th>
              <th className="num">Fees, 24 h</th>
              <th className="num">Swaps, 24 h</th>
              <th className="num">Liquidity</th>
            </tr>
          </thead>
          <tbody>
            {data.markets.map((m) => (
              <tr key={m.base}>
                <td>
                  <Link href={`/markets/${m.base.toLowerCase()}`} className="pair-row">
                    <TokenIcon symbol={m.base} size={28} />
                    <span className="pair">
                      <strong>
                        {m.base}/{quote}
                      </strong>
                      <span className="muted small">{m.name}</span>
                    </span>
                  </Link>
                </td>
                <td className="num">{formatAmount(m.price)}</td>
                <td className="num">
                  <span className={m.change24h === undefined ? "trend-change" : m.change24h > 0 ? "trend-change up" : m.change24h < 0 ? "trend-change down" : "trend-change"}>
                    {m.change24h === undefined ? "–" : signed(m.change24h)}
                  </span>
                </td>
                <td className="num">{formatAmount(m.volume24h, 2)}</td>
                <td className="num">{formatAmount(m.fees24h, 2)}</td>
                <td className="num">{m.swaps24h.toLocaleString("en-US")}</td>
                <td className="num">{compact(m.tvl)}</td>
              </tr>
            ))}
            {data.markets.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  No market is open yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data.community && data.community.length > 0 && (
        <>
          <div className="card table-card">
            <div className="card-head">
              <h2>Community tokens</h2>
              <Link href="/community" className="muted small">
                All listed tokens →
              </Link>
            </div>
            <table className="table">
              <thead>
                <tr>
                  {/* Narrow screens hide the second and fourth columns, so price and volume come last. */}
                  <th>Market</th>
                  <th className="num">Swaps, 24 h</th>
                  <th className="num">24 h change</th>
                  <th className="num">{quote} in pool</th>
                  <th className="num">Price</th>
                  <th className="num">Volume, 24 h</th>
                </tr>
              </thead>
              <tbody>
                {data.community.map((m) => (
                  <tr key={m.token}>
                    <td>
                      <Link href={`/markets/${m.token}`} className="pair-row">
                        <span className="pair">
                          <strong>
                            {m.base}/{quote}
                          </strong>
                          <span className="muted small">
                            {m.name} · {m.token.slice(0, 6)}…{m.token.slice(-4)}
                          </span>
                        </span>
                      </Link>
                    </td>
                    <td className="num">{m.swaps24h.toLocaleString("en-US")}</td>
                    <td className="num">
                      <span className={m.change24h === undefined ? "trend-change" : m.change24h > 0 ? "trend-change up" : m.change24h < 0 ? "trend-change down" : "trend-change"}>
                        {m.change24h === undefined ? "–" : signed(m.change24h)}
                      </span>
                    </td>
                    <td className="num">{compact(m.quoteLiquidity)}</td>
                    <td className="num">{formatAmount(m.price)}</td>
                    <td className="num">{formatAmount(m.volume24h, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            Nobody checked these tokens. Anyone can list one and trade it with themselves, so their figures are not part of the totals above, and only the {quote} in
            each pool is counted as liquidity.
          </p>
        </>
      )}
      <p className="muted small">
        Figures in {quote}, from this site&rsquo;s own index of the chain&rsquo;s swap and liquidity events. Liquidity is valued at each pool&rsquo;s current price.
      </p>
    </div>
  );
}
