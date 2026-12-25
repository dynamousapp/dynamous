"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { CATEGORIES, MODEL_LABEL, catalogue, formatAmount, formatFee, type Market } from "@/lib/dex";
import { statusOf, useMarketState } from "@/lib/useMarketState";
import { useProfile } from "@/lib/useProfile";
import { TokenIcon } from "@/components/TokenIcon";

/** Rows per page. Each open market reads its own state, so the page stays small. */
const PAGE = 12;

function Name({ market, href }: { market: Market; href?: string }) {
  const body = (
    <>
      <strong>
        {market.base}/{market.quote}
      </strong>
      <span className="muted">
        {market.name} · {market.kind}
      </span>
    </>
  );
  return (
    <span className="pair-row">
      <TokenIcon symbol={market.base} size={34} />
      {href ? (
        <Link href={href} className="pair">
          {body}
        </Link>
      ) : (
        <span className="pair">{body}</span>
      )}
    </span>
  );
}

type Star = { on: boolean; disabled: boolean; toggle: () => void };

function StarButton({ market, star }: { market: Market; star: Star }) {
  return (
    <button
      type="button"
      className={star.on ? "star on" : "star"}
      aria-pressed={star.on}
      aria-label={star.on ? `Remove ${market.base} from favourites` : `Add ${market.base} to favourites`}
      title={star.disabled ? "Connect a wallet to keep favourites" : star.on ? "Remove from favourites" : "Add to favourites"}
      disabled={star.disabled}
      onClick={star.toggle}
    >
      {star.on ? "★" : "☆"}
    </button>
  );
}

function Row({ market, star }: { market: Market; star: Star }) {
  const s = useMarketState(market);
  const status = statusOf(market, s);
  const href = `/markets/${market.base.toLowerCase()}`;
  const band = s.band;
  const position =
    band && s.feeBuy !== undefined
      ? Math.min(Math.max((s.feeBuy - band.minFee) / Math.max(band.maxFee - band.minFee, 1), 0), 1)
      : 0;

  return (
    <tr>
      <td>
        <span className="starred">
          <StarButton market={market} star={star} />
          <Name market={market} href={href} />
        </span>
      </td>
      <td>{s.model === undefined ? "–" : MODEL_LABEL[s.model]}</td>
      <td className="num">{formatAmount(s.price)}</td>
      <td className="num">
        {formatAmount(s.depth, 0)} <span className="muted">{market.base}</span>
      </td>
      <td className="num fee">{formatFee(s.feeBuy)}</td>
      <td className="num fee">{formatFee(s.feeSell)}</td>
      <td>
        <span className="meter" title={band ? `Buy fee within ${formatFee(band.minFee)}–${formatFee(band.maxFee)}` : undefined}>
          <i style={{ left: `${position * 100}%` }} />
        </span>
      </td>
      <td>
        <span className={`status ${status.tone}`}>{s.loading ? "Loading…" : status.label}</span>
      </td>
      <td className="num">
        <Link href={href} className="button small">
          Open
        </Link>
      </td>
    </tr>
  );
}

/** A catalogue asset whose pool has not been opened yet. Nothing to read on-chain. */
function ClosedRow({ market, star }: { market: Market; star: Star }) {
  return (
    <tr className="dim">
      <td>
        <span className="starred">
          <StarButton market={market} star={star} />
          <Name market={market} />
        </span>
      </td>
      <td colSpan={6} className="muted">
        Fee model set. The pool opens once a starting price is known.
      </td>
      <td>
        <span className="status">Not open yet</span>
      </td>
      <td />
    </tr>
  );
}

export function MarketsTable() {
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const { mode, profile, busy, error, update } = useProfile();
  const favourites = profile.favourites;
  const connected = mode !== "none";

  const starFor = (market: Market): Star => {
    const base = market.base.toUpperCase();
    return {
      on: favourites.includes(base),
      disabled: !connected || busy,
      toggle: () =>
        void update((current) => ({
          ...current,
          favourites: current.favourites.includes(base) ? current.favourites.filter((f) => f !== base) : [...current.favourites, base],
        })),
    };
  };

  const tabs = useMemo(
    () => [
      { id: "all", label: "All", count: catalogue.length },
      ...(connected ? [{ id: "favourites", label: "★ Favourites", count: favourites.length }] : []),
      ...CATEGORIES.map((c) => ({ id: c.id, label: c.label, count: catalogue.filter((m) => m.category === c.id).length })).filter(
        (c) => c.count > 0,
      ),
    ],
    [connected, favourites.length],
  );

  const text = query.trim().toLowerCase();
  const found = useMemo(
    () =>
      catalogue
        .filter((m) => category === "all" || (category === "favourites" ? favourites.includes(m.base.toUpperCase()) : m.category === category))
        .filter((m) => !text || m.base.toLowerCase().includes(text) || m.name.toLowerCase().includes(text))
        // Open markets first; a ticker that starts with the search text before one that merely contains it.
        .sort(
          (a, b) =>
            Number(b.opened) - Number(a.opened) ||
            (text ? Number(b.base.toLowerCase().startsWith(text)) - Number(a.base.toLowerCase().startsWith(text)) : 0),
        ),
    [category, text, favourites],
  );
  const pages = Math.max(Math.ceil(found.length / PAGE), 1);
  const current = Math.min(page, pages - 1);
  const shown = found.slice(current * PAGE, current * PAGE + PAGE);

  return (
    <>
      <div className="filters">
        <div className="chips" role="tablist" aria-label="Asset category">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={tab.id === category}
              className={tab.id === category ? "chip-button active" : "chip-button"}
              onClick={() => {
                setCategory(tab.id);
                setPage(0);
              }}
            >
              {tab.label} <span className="muted">{tab.count}</span>
            </button>
          ))}
        </div>
        <input
          className="search"
          type="search"
          placeholder="Search by ticker or name"
          aria-label="Search markets"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
      </div>

      {error && <p className="notice bad filters-note">{error}</p>}

      <div className="card table-card">
        <table className="table">
          <thead>
            <tr>
              <th>Market</th>
              <th>Fee model</th>
              <th className="num">Price</th>
              <th className="num">Pool depth</th>
              <th className="num">Buy fee</th>
              <th className="num">Sell fee</th>
              <th>Fee band</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((market) => (market.opened ? <Row key={market.id} market={market} star={starFor(market)} /> : <ClosedRow key={market.id} market={market} star={starFor(market)} />))}
            {shown.length === 0 && (
              <tr>
                <td colSpan={9} className="muted">
                  {category === "favourites" && !text ? "No favourites yet. Star a market to keep it here." : "No market matches that search."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {pages > 1 && (
        <div className="pager">
          <button className="button ghost small" disabled={current === 0} onClick={() => setPage(current - 1)}>
            Previous
          </button>
          <span className="muted small">
            Page {current + 1} of {pages} · {found.length} markets
          </span>
          <button className="button ghost small" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
            Next
          </button>
        </div>
      )}
    </>
  );
}
