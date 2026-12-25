"use client";

import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatAmount, type Market } from "@/lib/dex";
import { LivePulse } from "./LivePulse";
import { dayLabel, getJson, ticks, timeLabel, useWidth, compact, type SyncInfo } from "@/lib/chart";

type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };
type Reply = { candles: Candle[]; sync: SyncInfo; now: number };

/** The "Live" tab: not candles, but the price as it moves while the page is open. */
const LIVE = 0;

const SPANS = [
  { span: LIVE, label: "Live", name: "live" },
  { span: 300, label: "5m", name: "5-minute" },
  { span: 3600, label: "1h", name: "hourly" },
  { span: 86400, label: "1d", name: "daily" },
] as const;
/** Candles on screen. */
const SHOWN = 72;

const PRICE_HEIGHT = 220;
const VOLUME_HEIGHT = 44;
const GAP = 16;
const TOP = 10;
const AXIS = 68;
const FOOT = 22;
const HEIGHT = TOP + PRICE_HEIGHT + GAP + VOLUME_HEIGHT + FOOT;

/**
 * One slot per stretch of time up to now. A stretch without swaps repeats the last price as a
 * flat candle, because that is what the price was; before the first known swap it is null.
 */
function slots(candles: Candle[], span: number, now: number): (Candle | null)[] {
  const end = Math.floor(now / span) * span;
  const start = end - span * (SHOWN - 1);
  const byTime = new Map(candles.map((c) => [c.t, c]));
  let last: number | undefined;
  for (const candle of candles) if (candle.t < start) last = candle.c;
  const out: (Candle | null)[] = [];
  for (let t = start; t <= end; t += span) {
    const candle = byTime.get(t);
    if (!candle) out.push(last === undefined ? null : { t, o: last, h: last, l: last, c: last, v: 0 });
    // The index records the price after each swap, so a candle opens where the one before it closed.
    else out.push(last === undefined ? candle : { ...candle, o: last, h: Math.max(candle.h, last), l: Math.min(candle.l, last) });
    if (candle) last = candle.c;
  }
  return out;
}

const signed = (fraction: number) => `${fraction >= 0 ? "+" : "−"}${Math.abs(fraction * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

/** Price candles and swap volume of one market, from the site's own index of the chain's swaps. */
export function PriceChart({ market, price }: { market: Market; price: number | undefined }) {
  const [span, setSpan] = useState<number>(LIVE);
  const live = span === LIVE;
  const [hover, setHover] = useState<number | null>(null);
  const [ref, width] = useWidth<HTMLDivElement>();

  const { data, isError, isLoading, isPlaceholderData } = useQuery({
    // A community market goes by its token's address: anyone can pick its symbol.
    queryKey: ["candles", market.community ? market.baseToken : market.base, span],
    queryFn: () => getJson<Reply>(`/api/analytics/candles?base=${encodeURIComponent(market.community ? market.baseToken.toLowerCase() : market.base)}&span=${span}`),
    refetchInterval: 60_000,
    retry: false,
    enabled: !live,
    // While another width loads, the previous chart stays on screen.
    placeholderData: (previous) => previous,
  });
  const tabs = (
    <div className="chips" role="tablist" aria-label="Chart">
      {SPANS.map((s) => (
        <button key={s.span} role="tab" aria-selected={s.span === span} className={s.span === span ? "chip-button active" : "chip-button"} onClick={() => { setSpan(s.span); setHover(null); }}>
          {s.span === LIVE && <span className="live-mark" aria-hidden />}
          {s.label}
        </button>
      ))}
    </div>
  );

  if (live || (isError && !data)) {
    return (
      <section className="card chart-card">
        <div className="card-head">
          <h2>Price</h2>
          {tabs}
        </div>
        {live ? (
          <>
            <p className="chart-summary">
              <strong>{price === undefined ? "–" : `${formatAmount(price)} ${market.quote}`}</strong>
              <span className="muted">the pool&rsquo;s price, live · the last 3 minutes on this page</span>
            </p>
            <LivePulse price={price} quote={market.quote} label={`${market.base} price`} />
          </>
        ) : (
          <p className="muted">Price history is not available right now. The live price still is.</p>
        )}
      </section>
    );
  }

  const label = SPANS.find((s) => s.span === span)!;
  const moment = (t: number) => (span === 86400 ? dayLabel(t) : timeLabel(t));
  const row = data ? slots(data.candles, span, data.now) : [];
  const known = row.filter((c): c is Candle => c !== null);
  const first = known[0];
  const latest = known[known.length - 1];
  const change = first && latest && first.o > 0 ? latest.c / first.o - 1 : undefined;

  const plot = Math.max(width - AXIS, 0);
  const step = plot / SHOWN;
  const body = Math.min(Math.max(step - 2, 1), 11);
  const centre = (i: number) => (i + 0.5) * step;

  let low = Math.min(...known.map((c) => c.l));
  let high = Math.max(...known.map((c) => c.h));
  const margin = high > low ? (high - low) * 0.08 : Math.abs(high) * 0.01 || 1;
  low -= margin;
  high += margin;
  const y = (price: number) => TOP + ((high - price) / (high - low)) * PRICE_HEIGHT;
  const volumeTop = TOP + PRICE_HEIGHT + GAP;
  const volumeMax = Math.max(...known.map((c) => c.v), 0);
  const volumeBar = (v: number) => (volumeMax > 0 ? (v / volumeMax) * VOLUME_HEIGHT : 0);

  const at = hover !== null ? row[hover] : null;
  const point = (event: PointerEvent<SVGSVGElement>) => {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    setHover(step > 0 ? Math.min(Math.max(Math.floor(x / step), 0), SHOWN - 1) : null);
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const from = hover ?? SHOWN - 1;
    setHover(Math.min(Math.max(from + (event.key === "ArrowLeft" ? -1 : 1), 0), SHOWN - 1));
  };

  return (
    <section className="card chart-card">
      <div className="card-head">
        <h2>Price</h2>
        {tabs}
      </div>

      <p className="chart-summary">
        {latest ? (
          <>
            <strong>
              {formatAmount(latest.c)} {market.quote}
            </strong>
            {change !== undefined && (
              <span className={change > 0 ? "trend-change up" : change < 0 ? "trend-change down" : "trend-change"}>
                {signed(change)} over these {known.length} {label.name} candles
              </span>
            )}
          </>
        ) : (
          <span className="muted">{isLoading ? "Loading trades…" : "No trades in this window yet. The chart starts with the market's next swap."}</span>
        )}
      </p>

      <div
        ref={ref}
        className={isPlaceholderData ? "chart stale" : "chart"}
        tabIndex={0}
        role="group"
        aria-label={`${market.base} price in ${market.quote}, ${label.name} candles. Use the arrow keys to read each one.`}
        onKeyDown={keys}
        onFocus={() => setHover((current) => current ?? SHOWN - 1)}
        onBlur={() => setHover(null)}
      >
        {width > 0 && known.length > 0 && (
          <svg width={width} height={HEIGHT} onPointerMove={point} onPointerLeave={() => setHover(null)} aria-hidden>
            {ticks(low + margin, high - margin, 4).map((price, i) => (
              <g key={i}>
                <line className="chart-grid" x1={0} x2={plot} y1={y(price)} y2={y(price)} />
                <text className="chart-axis" x={plot + 8} y={y(price) + 4}>
                  {formatAmount(price)}
                </text>
              </g>
            ))}
            <line className="chart-base" x1={0} x2={plot} y1={volumeTop + VOLUME_HEIGHT} y2={volumeTop + VOLUME_HEIGHT} />
            <text className="chart-axis" x={plot + 8} y={volumeTop + 10}>
              {volumeMax > 0 ? compact(volumeMax) : "0"}
            </text>
            <text className="chart-axis" x={plot + 8} y={volumeTop + VOLUME_HEIGHT}>
              Volume
            </text>
            {[0, Math.floor(SHOWN / 3), Math.floor((2 * SHOWN) / 3), SHOWN - 1].map((i) => {
              const t = Math.floor((data!.now) / span) * span - span * (SHOWN - 1 - i);
              return (
                <text key={i} className="chart-axis" x={centre(i)} y={HEIGHT - 5} textAnchor={i === 0 ? "start" : i === SHOWN - 1 ? "end" : "middle"}>
                  {moment(t)}
                </text>
              );
            })}

            {hover !== null && <line className="chart-cross" x1={centre(hover)} x2={centre(hover)} y1={TOP} y2={volumeTop + VOLUME_HEIGHT} />}

            {row.map((c, i) => {
              if (!c) return null;
              const up = c.c >= c.o;
              const top = y(Math.max(c.o, c.c));
              const tall = Math.max(y(Math.min(c.o, c.c)) - top, 1);
              return (
                <g key={c.t} className={`candle ${up ? "up" : "down"}${hover === i ? " on" : ""}`}>
                  <line x1={centre(i)} x2={centre(i)} y1={y(c.h)} y2={y(c.l)} />
                  <rect x={centre(i) - body / 2} y={top} width={body} height={tall} />
                  {c.v > 0 && <rect className="volume" x={centre(i) - body / 2} y={volumeTop + VOLUME_HEIGHT - Math.max(volumeBar(c.v), 1)} width={body} height={Math.max(volumeBar(c.v), 1)} />}
                </g>
              );
            })}
          </svg>
        )}
        {width > 0 && known.length === 0 && <div className="chart-empty" style={{ height: HEIGHT }} />}

        {hover !== null && known.length > 0 && (
          <div className="chart-tip" style={{ left: Math.min(Math.max(centre(hover), 96), Math.max(plot - 96, 96)) }} role="status">
            <span className="muted">{moment(Math.floor(data!.now / span) * span - span * (SHOWN - 1 - hover))}</span>
            {at ? (
              <dl>
                <div><dt>Open</dt><dd>{formatAmount(at.o)}</dd></div>
                <div><dt>High</dt><dd>{formatAmount(at.h)}</dd></div>
                <div><dt>Low</dt><dd>{formatAmount(at.l)}</dd></div>
                <div><dt>Close</dt><dd>{formatAmount(at.c)}</dd></div>
                <div><dt>Volume</dt><dd>{at.v > 0 ? `${formatAmount(at.v, 2)} ${market.quote}` : "No swaps"}</dd></div>
              </dl>
            ) : (
              <span>No trades yet</span>
            )}
          </div>
        )}
      </div>

      <p className="chart-legend muted small">
        <span className="key up" aria-hidden /> Closed higher (hollow)
        <span className="key down" aria-hidden /> Closed lower (filled)
        {data?.sync?.locating && <span> · still looking for where this market&rsquo;s history starts</span>}
        {data?.sync && !data.sync.locating && data.sync.behind > 20 && <span> · still reading {data.sync.behind.toLocaleString("en-US")} blocks of history</span>}
      </p>

      {known.some((c) => c.v > 0) && (
        <details className="chart-table">
          <summary className="muted small">Show these candles as a table</summary>
          <table className="table">
            <thead>
              <tr>
                <th>Time</th>
                <th className="num">Open</th>
                <th className="num">High</th>
                <th className="num">Low</th>
                <th className="num">Close</th>
                <th className="num">Volume ({market.quote})</th>
              </tr>
            </thead>
            <tbody>
              {known.filter((c) => c.v > 0).reverse().map((c) => (
                <tr key={c.t}>
                  <td>{moment(c.t)}</td>
                  <td className="num">{formatAmount(c.o)}</td>
                  <td className="num">{formatAmount(c.h)}</td>
                  <td className="num">{formatAmount(c.l)}</td>
                  <td className="num">{formatAmount(c.c)}</td>
                  <td className="num">{formatAmount(c.v, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}
