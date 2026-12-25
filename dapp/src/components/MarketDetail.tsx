"use client";

import Link from "next/link";
import { MODEL_LABEL, READ_ERROR, SESSION_LABEL, addresses, formatAdjustment, findMarket, formatAmount, formatFee } from "@/lib/dex";
import { statusOf, useMarketState, type MarketState } from "@/lib/useMarketState";
import { Particles } from "./Particles";
import { PriceChart } from "./PriceChart";
import { TradePanel } from "./Limit";
import { TokenIcon } from "@/components/TokenIcon";

const clock = (seconds: number) =>
  `${String(Math.floor(seconds / 3600)).padStart(2, "0")}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}`;

/** The pool's fee band: where the buy and sell fees sit between the floor and the cap. */
function FeeBand({ state }: { state: MarketState }) {
  const band = state.band;
  if (!band) return null;
  const span = Math.max(band.maxFee - band.minFee, 1);
  const at = (fee?: number) => `${Math.min(Math.max((((fee ?? band.minFee) - band.minFee) / span) * 100, 0), 100)}%`;
  return (
    <div className="band">
      <div className="band-track">
        <span className="band-mark buy" style={{ left: at(state.feeBuy) }} title="Buy fee" />
        <span className="band-mark sell" style={{ left: at(state.feeSell) }} title="Sell fee" />
      </div>
      <div className="band-ends">
        <span>Floor {formatFee(band.minFee)}</span>
        <span>Cap {formatFee(band.maxFee)}</span>
      </div>
    </div>
  );
}

function ModelRows({ state }: { state: MarketState }) {
  const rows: [string, string][] = [];
  if (state.band) rows.push(["Base fee", formatFee(state.band.baseFee)]);
  if (state.model === 1 && state.hours) {
    const h = state.hours;
    const offset = h.utcOffset / 3600;
    rows.push(
      ["Current session", state.session === undefined ? "–" : SESSION_LABEL[state.session]],
      ["Regular session", `${clock(h.regularOpen)}–${clock(h.regularClose)} (UTC${offset >= 0 ? "+" : ""}${offset})`],
      ["Pre / post market", `${clock(h.preOpen)}–${clock(h.postClose)}, fee ${formatFee(h.extendedFee)}`],
      ["Closed, weekends, holidays", formatFee(h.closedFee)],
    );
  }
  if (state.model === 2 && state.vol) {
    rows.push(
      ["Surcharge per tick moved", formatFee(state.vol.feePerTick)],
      ["Decay back to base fee", `${Math.round(state.vol.decayPeriod / 60)} min`],
    );
  }
  if (state.model === 3 && state.peg) {
    rows.push(
      ["Current tick / peg", `${state.tick ?? "–"} / ${state.peg.pegTick}`],
      ["No-surcharge zone", `±${state.peg.deadband} ticks`],
      ["Surcharge per tick away from peg", formatFee(state.peg.feePerTick)],
    );
  }
  if (state.band && (state.band.extraZeroForOne || state.band.extraOneForZero)) {
    rows.push(["Directional surcharge", `${formatFee(state.band.extraZeroForOne)} / ${formatFee(state.band.extraOneForZero)}`]);
  }
  if (state.overrideAdjustment !== undefined && state.overrideExpiry) {
    const minutes = Math.max(Math.ceil((state.overrideExpiry - state.now) / 60), 0);
    const left = minutes > 90 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
    rows.push(["Keeper adjustment", `${formatAdjustment(state.overrideAdjustment)} on top of the model, within the band · expires in ${left}`]);
  }
  rows.push(["Hook hard cap", formatFee(state.hardCap)]);

  return (
    <dl className="rows">
      {rows.map(([term, value]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function MarketDetail({ base }: { base: string }) {
  const market = findMarket(base)!;
  const state = useMarketState(market);
  const status = statusOf(market, state);
  // How far up its band the fee sits: this is what makes the particles restless.
  const band = state.band;
  const energy =
    band && state.feeBuy !== undefined ? (state.feeBuy - band.minFee) / Math.max(band.maxFee - band.minFee, 1) : 0;

  return (
    <>
      <Link href="/markets" className="back">
        ← All markets
      </Link>
      <div className="title-row">
        <div>
          <h1 className="with-icon">
            <TokenIcon symbol={market.base} size={40} />
            {market.base}/{market.quote}
          </h1>
          <p className="muted">
            {market.kind} · model {state.model === undefined ? "–" : MODEL_LABEL[state.model].toLowerCase()}
          </p>
        </div>
        <div className="price">
          <span className="muted">Price</span>
          <strong>
            {formatAmount(state.price)} {market.quote}
          </strong>
        </div>
      </div>

      {state.error && (
        <p className="notice bad">
          {READ_ERROR}
        </p>
      )}

      <div className="grid">
        <div className="stack">
          <PriceChart market={market} price={state.price} />
          <section className="card hero">
            <div className="card-head">
              <h2>Swap fee right now</h2>
              <span className={`status ${status.tone}`}>{state.loading ? "Loading…" : status.label}</span>
            </div>
            <Particles
              className={`hero-canvas tone-${status.tone}`}
              count={2600}
              energy={energy}
              shape={
                state.feeBuy === undefined ? { kind: "mark" } : { kind: "text", text: formatFee(state.feeBuy), fit: "fill" }
              }
            />
            <div className="fees">
              <div>
                <span className="muted">Buy {market.base}</span>
                <strong className="fee big">{formatFee(state.feeBuy)}</strong>
              </div>
              <div>
                <span className="muted">Sell {market.base}</span>
                <strong className="fee big">{formatFee(state.feeSell)}</strong>
              </div>
            </div>
            <FeeBand state={state} />
          </section>

          <section className="card">
            <div className="card-head">
              <h2>Pool fee rules</h2>
            </div>
            <ModelRows state={state} />
          </section>

          <section className="card">
            <div className="card-head">
              <h2>Contracts</h2>
            </div>
            <dl className="rows mono">
              <div>
                <dt>Hook</dt>
                <dd>{addresses.hook}</dd>
              </div>
              <div>
                <dt>Pool ID</dt>
                <dd>
                  {market.id.slice(0, 18)}…{market.id.slice(-8)}
                </dd>
              </div>
              <div>
                <dt>Depth</dt>
                <dd>
                  {formatAmount(state.depth, 0)} {market.base}
                </dd>
              </div>
            </dl>
          </section>
        </div>

        <TradePanel market={market} state={state} />
      </div>
    </>
  );
}
