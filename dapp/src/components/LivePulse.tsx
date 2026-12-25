"use client";

import { useEffect, useRef, useState } from "react";
import { formatAmount } from "@/lib/dex";
import { ticks, useWidth } from "@/lib/chart";

/** How much time the line covers, in milliseconds. */
const WINDOW = 180_000;
/** Time between the labels under the line. */
const LABEL_EVERY = 30_000;
const HEIGHT = 240;
const TOP = 14;
const FOOT = 22;
const AXIS = 84;
/** Room right of the newest point, for its halo. */
const HEAD = 10;

type Sample = { t: number; price: number };
type Frame = { now: number; samples: Sample[]; low: number; high: number };

const pad = (value: number) => String(value).padStart(2, "0");
const clock = (ms: number) => {
  const date = new Date(ms);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

/** The price range that frames the samples: a little air around them, and never thinner than 0.2% of the price. */
function range(samples: Sample[]): [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (const s of samples) {
    low = Math.min(low, s.price);
    high = Math.max(high, s.price);
  }
  const middle = (low + high) / 2;
  const half = Math.max((high - low) * 0.65, Math.abs(middle) * 0.001);
  return [middle - half, middle + half];
}

/**
 * The pool's price as a line that keeps moving: time flows to the left, the newest point sits at
 * the right edge and pulses. It shows what this page has seen since it opened; nothing is stored.
 */
export function LivePulse({ price, quote, label }: { price: number | undefined; quote: string; label: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [frame, setFrame] = useState<Frame | null>(null);
  const latest = useRef(price);
  useEffect(() => {
    latest.current = price;
  }, [price]);

  useEffect(() => {
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let handle = 0;
    let last = 0;
    const step = (time: number) => {
      handle = requestAnimationFrame(step);
      // People who asked for less motion get one quiet update a second.
      if (calm && time - last < 1000) return;
      const elapsed = last ? Math.min(time - last, 250) : 16;
      last = time;
      const now = Date.now();
      const value = latest.current;
      setFrame((old) => {
        let samples = old?.samples ?? [];
        if (value !== undefined && value > 0 && samples[samples.length - 1]?.price !== value) samples = [...samples, { t: now, price: value }];
        // The sample that was current when the window began stays, so the line reaches the left edge.
        const firstInside = samples.findIndex((s) => s.t >= now - WINDOW);
        if (firstInside > 1) samples = samples.slice(firstInside - 1);
        if (samples.length === 0) return old;
        const [low, high] = range(samples);
        if (!old || calm) return { now, samples, low, high };
        // The scale eases to its new range instead of jumping.
        const ease = 1 - Math.exp(-elapsed / 180);
        return { now, samples, low: old.low + (low - old.low) * ease, high: old.high + (high - old.high) * ease };
      });
    };
    handle = requestAnimationFrame(step);
    return () => cancelAnimationFrame(handle);
  }, []);

  const plot = Math.max(width - AXIS, 0);
  const right = Math.max(plot - HEAD, 0);
  const bottom = TOP + HEIGHT;

  let body = null;
  if (frame && width > 0) {
    const { now, samples, low, high } = frame;
    const x = (t: number) => right - ((now - t) / WINDOW) * right;
    const y = (value: number) => TOP + ((high - value) / (high - low)) * HEIGHT;
    const head = samples[samples.length - 1];
    const start = Math.max(x(samples[0].t), 0);

    // A step line: the price holds until the next change.
    let line = `M${start},${y(samples[0].price)}`;
    for (let i = 1; i < samples.length; i++) {
      const at = Math.max(x(samples[i].t), 0);
      line += `H${at}V${y(samples[i].price)}`;
    }
    line += `H${right}`;
    const headY = y(head.price);
    const firstLabel = Math.ceil((now - WINDOW) / LABEL_EVERY) * LABEL_EVERY;
    const labels: number[] = [];
    for (let t = firstLabel; t <= now; t += LABEL_EVERY) labels.push(t);

    body = (
      <svg width={width} height={bottom + FOOT} aria-hidden>
        <defs>
          <linearGradient id="pulse-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" className="pulse-fill-top" />
            <stop offset="1" className="pulse-fill-bottom" />
          </linearGradient>
          <clipPath id="pulse-clip">
            <rect x={0} y={0} width={plot} height={bottom} />
          </clipPath>
        </defs>
        {ticks(low + (high - low) * 0.12, high - (high - low) * 0.12, 3).map((value, i) => (
          <g key={i}>
            <line className="chart-grid" x1={0} x2={plot} y1={y(value)} y2={y(value)} />
            <text className="chart-axis" x={plot + 8} y={y(value) + 4}>
              {formatAmount(value)}
            </text>
          </g>
        ))}
        <line className="chart-base" x1={0} x2={plot} y1={bottom} y2={bottom} />
        {labels.map((t) => (
          <text key={t} className="chart-axis" x={x(t)} y={bottom + FOOT - 5} textAnchor="middle" opacity={Math.min(x(t) / 40, (right - x(t)) / 40 + 0.4, 1)}>
            {clock(t)}
          </text>
        ))}
        <g clipPath="url(#pulse-clip)">
          <path className="pulse-area" d={`${line}V${bottom}H${start}Z`} fill="url(#pulse-fill)" />
          <path className="pulse-line" d={line} />
        </g>
        <line className="pulse-lead" x1={right} x2={plot + 4} y1={headY} y2={headY} />
        <circle className="pulse-ring" cx={right} cy={headY} r={5} />
        <circle className="pulse-dot" cx={right} cy={headY} r={4} />
        <g transform={`translate(${plot + 4}, ${headY - 11})`}>
          <rect className="pulse-tag" width={AXIS - 6} height={22} rx={11} />
          <text className="pulse-tag-text" x={(AXIS - 6) / 2} y={15} textAnchor="middle">
            {formatAmount(head.price)}
          </text>
        </g>
      </svg>
    );
  }

  return (
    <div ref={ref} className="chart" role="img" aria-label={price === undefined ? `${label}: waiting for the price` : `${label}: ${formatAmount(price)} ${quote}, live`}>
      {body ?? <div className="chart-empty" style={{ height: bottom + FOOT }} />}
    </div>
  );
}
