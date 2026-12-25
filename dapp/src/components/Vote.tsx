"use client";

import { useMemo, useState } from "react";
import { parseUnits, type Abi, type Address, type Hex } from "viem";
import { useBlock, useConnection, useReadContract, useReadContracts } from "wagmi";
import { hookAbi } from "@/generated/hookAbi";
import { veAbi } from "@/generated/veAbi";
import { voterAbi } from "@/generated/voterAbi";
import {
  CATEGORIES,
  GOV_SYMBOL,
  READ_ERROR,
  addresses,
  decimalsOf,
  erc20Abi,
  formatAmount,
  fromUnits,
  markets,
  symbolOf,
  type Market,
} from "@/lib/dex";
import { useMounted } from "@/lib/useMounted";
import { useTx, type Call } from "@/lib/useTx";
import { Particles } from "./Particles";
import { EmissionsCard, RebaseCard } from "./Emissions";
import { TokenIcon } from "@/components/TokenIcon";
import { pollInterval } from "@/lib/relay";

const voter = { address: addresses.voter, abi: voterAbi } as const;
const ve = { address: addresses.votingEscrow, abi: veAbi } as const;
const voterCall = (functionName: string, args: readonly unknown[]): Call => ({
  address: addresses.voter,
  abi: voterAbi as Abi,
  functionName,
  args,
});
const veCall = (functionName: string, args: readonly unknown[]): Call => ({
  address: addresses.votingEscrow,
  abi: veAbi as Abi,
  functionName,
  args,
});

const WEEK = 604_800;
const EPOCH_OFFSET = 432_000;
const MAX_WEEKS = 104;
const DURATIONS = [
  { label: "1 week", weeks: 1 },
  { label: "6 months", weeks: 26 },
  { label: "1 year", weeks: 52 },
  { label: "2 years", weeks: 104 },
];
/** How many finished epochs the page looks back through for unclaimed rewards. */
const LOOKBACK = 6;

type Lock = { id: bigint; amount: bigint; end: bigint; power: bigint };
/** The unlock time the contract gives a permanent lock: never. */
const PERMANENT = 2n ** 64n - 1n;
const isPermanent = (lock: Lock) => lock.end === PERMANENT;

/**
 * Whether the deployed vote escrow has permanent locks, merging and splitting, and the voter
 * its claim-several-epochs call. A deployment made before those were written does not.
 */
function useExtendedLocks(): boolean {
  const { data } = useReadContract({ ...ve, functionName: "PERMANENT", query: { staleTime: Infinity, retry: false } });
  return data !== undefined;
}
type Reward = { token: Address; amount: bigint };

/**
 * The markets that may be voted for and given incentives. The admin allows them one by one; a
 * voter deployed before that rule existed allows every market, and so does this until it has loaded.
 */
function useVotableMarkets(): Market[] {
  const { data } = useReadContracts({
    contracts: markets.map((m) => ({ ...voter, functionName: "isVotable", args: [m.id] }) as const),
    query: { staleTime: 60_000, retry: false },
  });
  return useMemo(() => {
    // An early voter has no such question to answer: every read fails.
    if (!data || data.every((entry) => entry.status === "failure")) return markets;
    return markets.filter((_, i) => data[i]?.result === true);
  }, [data]);
}

const fromWei = (value: bigint) => Number(value) / 1e18;
const toWei = (text: string, decimals = 18) => {
  try {
    return text ? parseUnits(text.replace(",", "."), decimals) : 0n;
  } catch {
    return 0n;
  }
};
const listRewards = (rewards: readonly Reward[]) => {
  const parts = rewards.filter((r) => r.amount > 0n).map((r) => `${formatAmount(fromUnits(r.amount, decimalsOf(r.token)))} ${symbolOf(r.token)}`);
  return parts.length ? parts.join(" + ") : "–";
};
const countdown = (seconds: number) => {
  const s = Math.max(seconds, 0);
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  return days > 0 ? `${days}d ${hours}h` : `${hours}h ${Math.floor((s % 3600) / 60)}m`;
};
const day = (timestamp: bigint) =>
  new Date(Number(timestamp) * 1000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

// ------------------------------------------------------------------
// Voting
// ------------------------------------------------------------------

/** Rows per page. Each row reads its own rewards, so the page stays small. */
const PAGE = 8;
/** The contract takes at most this many markets in one vote. */
const MAX_MARKETS_PER_VOTE = 10;
/** How often vote totals are read across every market, to rank them. */
const SCAN_INTERVAL = 20_000;

function Markets({ epoch, lock }: { epoch: bigint; lock?: Lock }) {
  const votable = useVotableMarkets();
  const [weights, setWeights] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [page, setPage] = useState(0);
  const { busy, message, run } = useTx();
  const tokenId = lock?.id ?? 0n;

  const { data: totals } = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...voter, functionName: "totalVotes", args: [epoch] },
      { ...voter, functionName: "usedPower", args: [epoch, tokenId] },
      { ...voter, functionName: "votedPools", args: [epoch, tokenId] },
    ],
    query: { refetchInterval: pollInterval },
  });
  const total = totals?.[0] ?? 0n;
  const used = totals?.[1] ?? 0n;
  const voted = useMemo(() => new Set((totals?.[2] ?? []).map((id) => id.toLowerCase())), [totals]);

  // Votes per market, read across all of them at a slow pace and used only to rank the list.
  const { data: ranking } = useReadContracts({
    allowFailure: false,
    contracts: markets.map((m) => ({ ...voter, functionName: "poolVotes", args: [epoch, m.id] }) as const),
    query: { refetchInterval: SCAN_INTERVAL },
  });

  const text = query.trim().toLowerCase();
  const found = useMemo(() => {
    const votes = (m: Market) => (ranking?.[markets.indexOf(m)] as bigint | undefined) ?? 0n;
    const rank = (m: Market) => (voted.has(m.id.toLowerCase()) ? 2 : votes(m) > 0n ? 1 : 0);
    return votable
      .filter((m) => category === "all" || m.category === category)
      .filter((m) => !text || m.base.toLowerCase().includes(text) || m.name.toLowerCase().includes(text))
      // Markets this veNFT voted for first, then the ones with the most votes.
      .sort((a, b) => rank(b) - rank(a) || (votes(b) > votes(a) ? 1 : votes(b) < votes(a) ? -1 : 0));
  }, [category, text, ranking, voted, votable]);
  const pages = Math.max(Math.ceil(found.length / PAGE), 1);
  const current = Math.min(page, pages - 1);
  const shown = found.slice(current * PAGE, current * PAGE + PAGE);

  // Details only for the rows on screen.
  const { data } = useReadContracts({
    allowFailure: false,
    contracts: shown.flatMap(
      (m) =>
        [
          { ...voter, functionName: "poolVotes", args: [epoch, m.id] },
          { ...voter, functionName: "rewardsOf", args: [epoch, m.id] },
          { address: addresses.hook, abi: hookAbi, functionName: "voterFees", args: [m.id] },
          { ...voter, functionName: "votesOf", args: [epoch, tokenId, m.id] },
        ] as const,
    ),
    query: { enabled: shown.length > 0, refetchInterval: pollInterval },
  });
  const row = (index: number) => {
    const at = index * 4;
    return {
      votes: (data?.[at] as bigint | undefined) ?? 0n,
      rewards: (data?.[at + 1] as readonly Reward[] | undefined) ?? [],
      pending: (data?.[at + 2] as readonly [bigint, bigint] | undefined) ?? [0n, 0n],
      mine: (data?.[at + 3] as bigint | undefined) ?? 0n,
    };
  };

  // Weights are kept for every market, on screen or not.
  const chosen = markets
    .map((m) => ({ id: m.id, base: m.base, weight: Math.floor(Number(weights[m.id] ?? 0)) }))
    .filter((c) => Number.isFinite(c.weight) && c.weight > 0);
  const tooMany = chosen.length > MAX_MARKETS_PER_VOTE;
  const canVote = !!lock && lock.power > 0n && chosen.length > 0 && !tooMany && !busy;
  const categories = CATEGORIES.filter((c) => markets.some((m) => m.category === c.id));

  const castVote = () =>
    run(
      "Voting…",
      voterCall("vote", [lock!.id, chosen.map((c) => c.id), chosen.map((c) => BigInt(c.weight))]),
      "Vote recorded for this epoch.",
    );

  return (
    <section className="card">
      <div className="card-head">
        <h2>Markets this epoch</h2>
        <span className="muted small">{formatAmount(fromWei(total), 2)} votes cast</span>
      </div>

      {markets.length > PAGE && (
        <div className="filters tight">
          <label className="select-field inline">
            <span className="sr-only">Asset category</span>
            <select
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setPage(0);
              }}
            >
              <option value="all">All categories</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <input
            className="search"
            type="search"
            placeholder="Search by ticker or name"
            aria-label="Search markets to vote for"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
            }}
          />
        </div>
      )}

      {shown.map((market: Market, index) => {
        const r = row(index);
        const share = total > 0n ? Number((r.votes * 10_000n) / total) / 100 : 0;
        const pending: Reward[] = [
          { token: market.key.currency0, amount: r.pending[0] },
          { token: market.key.currency1, amount: r.pending[1] },
        ];
        const hasPending = r.pending[0] > 0n || r.pending[1] > 0n;
        return (
          <div className="vote-row" key={market.id}>
            <div className="pair">
              <strong className="with-icon">
                <TokenIcon symbol={market.base} size={24} />
                {market.base}/{market.quote}
              </strong>
              <span className="muted">{market.kind}</span>
            </div>
            <div className="vote-cell">
              <span className="muted">Share of votes</span>
              <strong>{share.toLocaleString("en-US", { maximumFractionDigits: 1 })}%</strong>
              <span className="meter fill">
                <i style={{ width: `${share}%` }} />
              </span>
            </div>
            <div className="vote-cell">
              <span className="muted">Rewards for voters</span>
              <span className="fee">{listRewards(r.rewards)}</span>
              <span className="muted">
                Uncollected fees: {listRewards(pending)}{" "}
                {hasPending && (
                  <button
                    className="text-button"
                    disabled={!!busy}
                    onClick={() => run("Collecting…", voterCall("collectFees", [market.key]), "Fees added to this epoch's rewards.")}
                  >
                    Collect →
                  </button>
                )}
              </span>
              {r.mine > 0n && <span>Your votes: {formatAmount(fromWei(r.mine), 2)}</span>}
            </div>
            <label className="weight">
              Your weight
              <input
                inputMode="numeric"
                placeholder="0"
                value={weights[market.id] ?? ""}
                onChange={(e) => setWeights({ ...weights, [market.id]: e.target.value.replace(/[^0-9]/g, "").slice(0, 4) })}
                aria-label={`Vote weight for ${market.base}/${market.quote}`}
              />
            </label>
          </div>
        );
      })}
      {shown.length === 0 && <p className="muted">{votable.length === 0 ? "No market is open for voting yet." : "No market matches that search."}</p>}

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

      <div className="vote-bar">
        <span className="muted">
          {lock
            ? `Voting with veNFT #${lock.id} · power ${formatAmount(fromWei(lock.power), 2)}${used > 0n ? " · already voted, voting again replaces it" : ""}`
            : "Lock tokens to get a veNFT before voting."}
          {chosen.length > 0 && (
            <>
              <br />
              <span className={tooMany ? "bad-text" : undefined}>
                Your vote: {chosen.map((c) => `${c.base} ${c.weight}`).join(" · ")}
                {tooMany ? `. A vote can cover at most ${MAX_MARKETS_PER_VOTE} markets.` : ""}
              </span>{" "}
              <button className="text-button" onClick={() => setWeights({})}>
                Clear
              </button>
            </>
          )}
        </span>
        <div className="actions">
          {used > 0n && (
            <button
              className="button ghost"
              disabled={!!busy}
              onClick={() => run("Resetting…", voterCall("reset", [lock!.id]), "Vote withdrawn.")}
            >
              Reset
            </button>
          )}
          <button className="button" disabled={!canVote} onClick={castVote}>
            {busy ?? "Cast vote"}
          </button>
        </div>
      </div>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
      <p className="muted small">
        Weights are relative: 3 and 1 split your power 75% / 25%. Votes last for the current epoch only.
      </p>
    </section>
  );
}

function Claims({ epoch, lock }: { epoch: bigint; lock: Lock }) {
  const { busy, message, run } = useTx();
  const extended = useExtendedLocks();
  const past = Array.from({ length: LOOKBACK }, (_, i) => epoch - BigInt(i + 1)).filter((e) => e >= 0n);

  // Only the markets this veNFT voted for in each epoch can hold rewards for it.
  const { data: votedIn } = useReadContracts({
    allowFailure: false,
    contracts: past.map((e) => ({ ...voter, functionName: "votedPools", args: [e, lock.id] }) as const),
    query: { refetchInterval: pollInterval },
  });
  const pairs = past.flatMap((e, i) =>
    ((votedIn?.[i] ?? []) as readonly Hex[]).flatMap((id) => {
      const market = markets.find((m) => m.id.toLowerCase() === id.toLowerCase());
      return market ? [{ epoch: e, market }] : [];
    }),
  );
  const { data } = useReadContracts({
    allowFailure: false,
    contracts: pairs.map((p) => ({ ...voter, functionName: "claimable", args: [lock.id, p.epoch, p.market.id] }) as const),
    query: { enabled: pairs.length > 0, refetchInterval: pollInterval },
  });

  const rows = past
    .map((e) => ({
      epoch: e,
      perMarket: pairs
        .map((p, i) => ({
          ...p,
          rewards: ((data?.[i] as readonly Reward[] | undefined) ?? []).filter((r) => r.amount > 0n),
        }))
        .filter((p) => p.epoch === e && p.rewards.length > 0),
    }))
    .filter((r) => r.perMarket.length > 0);

  return (
    <section className="card">
      <div className="card-head">
        <h2>Rewards to claim</h2>
        {extended && rows.length > 1 ? (
          <button
            className="button small"
            disabled={!!busy}
            onClick={() =>
              run(
                "Claiming…",
                voterCall("claimMany", [lock.id, rows.map((r) => r.epoch), rows.map((r) => r.perMarket.map((p) => p.market.id))]),
                `Rewards of ${rows.length} epochs sent to your wallet.`,
              )
            }
          >
            Claim all
          </button>
        ) : (
          <span className="muted small">veNFT #{String(lock.id)}</span>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="muted">
          Nothing yet. Rewards from an epoch you voted in become claimable when that epoch ends.
        </p>
      ) : (
        <dl className="rows">
          {rows.map((r) => (
            <div key={String(r.epoch)}>
              <dt>
                Epoch {String(r.epoch)}
                <br />
                <span className="fee">
                  {r.perMarket.map((p) => `${p.market.base}: ${listRewards(p.rewards)}`).join(" · ")}
                </span>
              </dt>
              <dd>
                <button
                  className="button small"
                  disabled={!!busy}
                  onClick={() =>
                    run("Claiming…", voterCall("claim", [lock.id, r.epoch, r.perMarket.map((p) => p.market.id)]), "Rewards sent to your wallet.")
                  }
                >
                  Claim
                </button>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

// ------------------------------------------------------------------
// Locks
// ------------------------------------------------------------------

function LockPanel({ owner }: { owner: Address }) {
  const [amount, setAmount] = useState("");
  const [choice, setChoice] = useState(2);
  const { busy, message, run } = useTx();
  const weeks = DURATIONS[choice].weeks;
  const wei = toWei(amount);

  const { data } = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: addresses.govToken, abi: erc20Abi, functionName: "balanceOf", args: [owner] },
      { address: addresses.govToken, abi: erc20Abi, functionName: "allowance", args: [owner, addresses.votingEscrow] },
    ],
    query: { refetchInterval: pollInterval },
  });
  const balance = data?.[0];
  const allowance = data?.[1];

  let action: { label: string; onClick?: () => void; disabled: boolean };
  if (busy) action = { label: busy, disabled: true };
  else if (wei === 0n || balance === undefined) action = { label: "Enter an amount", disabled: true };
  else if (balance < wei) action = { label: `Not enough ${GOV_SYMBOL}`, disabled: true };
  else if ((allowance ?? 0n) < wei)
    action = {
      label: `Approve ${GOV_SYMBOL}`,
      disabled: false,
      onClick: () =>
        run(
          "Approving…",
          { address: addresses.govToken, abi: erc20Abi as Abi, functionName: "approve", args: [addresses.votingEscrow, wei] },
          `${GOV_SYMBOL} approved for locking.`,
        ),
    };
  else
    action = {
      label: `Lock for ${DURATIONS[choice].label}`,
      disabled: false,
      onClick: async () => {
        if (await run("Locking…", veCall("createLock", [wei, BigInt(weeks * WEEK)]), "Lock created. Your veNFT is below.")) setAmount("");
      },
    };

  return (
    <section className="card panel">
      <h2>Lock {GOV_SYMBOL}</h2>
      <label className="field">
        <span className="field-top">
          <span>Amount</span>
          <span className="muted">Balance: {balance === undefined ? "–" : formatAmount(fromWei(balance), 2)}</span>
        </span>
        <span className="field-input">
          <input
            inputMode="decimal"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))}
            aria-label={`${GOV_SYMBOL} amount to lock`}
          />
          <span className="token with-icon">
            <TokenIcon symbol={GOV_SYMBOL} size={20} />
            {GOV_SYMBOL}
          </span>
        </span>
      </label>
      <div>
        <span className="muted small">Lock duration</span>
        <div className="tabs four" role="tablist">
          {DURATIONS.map((d, i) => (
            <button key={d.weeks} role="tab" aria-selected={i === choice} className={i === choice ? "tab active" : "tab"} onClick={() => setChoice(i)}>
              {d.label}
            </button>
          ))}
        </div>
      </div>
      <dl className="rows">
        <div>
          <dt>Voting power at start</dt>
          <dd>≈ {formatAmount((fromWei(wei) * weeks) / MAX_WEEKS, 2)}</dd>
        </div>
      </dl>
      <button className="button wide" disabled={action.disabled} onClick={action.onClick}>
        {action.label}
      </button>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
      <p className="muted small">
        Power is the amount times the time left, out of two years, and falls to zero at unlock. The unlock date is
        rounded down to a Tuesday, and tokens cannot be withdrawn before it.
      </p>
    </section>
  );
}

function Locks({ locks, active, now, onSelect }: { locks: readonly Lock[]; active?: Lock; now: number; onSelect: (id: bigint) => void }) {
  const { busy, message, run } = useTx();
  const extended = useExtendedLocks();
  // The latest unlock the contract would accept right now: two years out, rounded down to an epoch start.
  const maxEnd = Math.floor((now + MAX_WEEKS * WEEK - EPOCH_OFFSET) / WEEK) * WEEK + EPOCH_OFFSET;

  return (
    <section className="card panel">
      <h2>Your veNFTs</h2>
      {locks.length === 0 && <p className="muted">No locks yet.</p>}
      {locks.map((lock) => {
        const permanent = isPermanent(lock);
        const expired = !permanent && Number(lock.end) <= now;
        return (
          <div
            key={String(lock.id)}
            className={lock.id === active?.id ? "lock-item active" : "lock-item"}
            onClick={() => onSelect(lock.id)}
          >
            <header>
              <strong>
                #{String(lock.id)} · {formatAmount(fromWei(lock.amount), 2)} {GOV_SYMBOL}
              </strong>
              <span className={`status ${expired ? "warn" : "calm"}`}>{lock.amount === 0n ? "Empty" : permanent ? "Permanent" : expired ? "Unlocked" : `Until ${day(lock.end)}`}</span>
            </header>
            <span className="muted">Voting power {formatAmount(fromWei(lock.power), 2)}</span>
            <div className="actions">
              <button
                className="button ghost small"
                aria-pressed={lock.id === active?.id}
                onClick={() => onSelect(lock.id)}
              >
                {lock.id === active?.id ? "Selected" : "Use to vote"}
              </button>
              {lock.amount > 0n && !permanent && Number(lock.end) < maxEnd && (
                <button
                  className="button ghost small"
                  disabled={!!busy}
                  onClick={() => run("Extending…", veCall("extendLock", [lock.id, BigInt(MAX_WEEKS * WEEK)]), "Lock extended to two years.")}
                >
                  Extend to 2 years
                </button>
              )}
              {extended && lock.amount > 0n && !permanent && (
                <button
                  className="button ghost small"
                  disabled={!!busy}
                  title="Keeps full voting power and never unlocks, until you end it"
                  onClick={() => run("Locking…", veCall("lockPermanent", [lock.id]), "Lock made permanent: it keeps its full voting power.")}
                >
                  Make permanent
                </button>
              )}
              {extended && permanent && (
                <button
                  className="button ghost small"
                  disabled={!!busy}
                  title="Turns it into a lock that unlocks in two years"
                  onClick={() => run("Unlocking…", veCall("unlockPermanent", [lock.id]), "The lock now unlocks in two years.")}
                >
                  End permanent lock
                </button>
              )}
              {expired && lock.amount > 0n && (
                <button
                  className="button small"
                  disabled={!!busy}
                  onClick={() => run("Withdrawing…", veCall("withdraw", [lock.id]), "Tokens returned to your wallet.")}
                >
                  Withdraw
                </button>
              )}
            </div>
          </div>
        );
      })}
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

/** Merging the selected veNFT into another one, or splitting part of it off. */
function LockTools({ locks, lock, epoch, now, onSelect }: { locks: readonly Lock[]; lock: Lock; epoch: bigint; now: number; onSelect: (id: bigint) => void }) {
  const { busy, message, run } = useTx();
  const [target, setTarget] = useState("");
  const [amount, setAmount] = useState("");
  const live = (l: Lock) => l.amount > 0n && (isPermanent(l) || Number(l.end) > now);
  const targets = locks.filter((l) => l.id !== lock.id && live(l));
  const into = targets.find((l) => String(l.id) === target) ?? targets[0];
  const { data: used } = useReadContract({ ...voter, functionName: "usedPower", args: [epoch, lock.id], query: { refetchInterval: pollInterval } });
  const voted = ((used as bigint | undefined) ?? 0n) > 0n;
  const wei = toWei(amount);
  const canSplit = live(lock) && wei > 0n && wei < lock.amount;
  if (lock.amount === 0n) return null;

  return (
    <section className="card panel">
      <div className="card-head">
        <h2>Merge or split</h2>
        <span className="muted small">veNFT #{String(lock.id)}</span>
      </div>
      {voted && (
        <p className="notice bad">
          This veNFT has voted in the running epoch. Withdraw its vote first, or wait for the next epoch: its tokens would otherwise vote twice.
        </p>
      )}
      <div className="field">
        <span className="field-top">
          <span>Merge all of it into</span>
          <span className="muted">The later unlock date is kept</span>
        </span>
        {targets.length === 0 ? (
          <p className="muted small">You have no other veNFT with tokens still locked.</p>
        ) : (
          <span className="field-input">
            <select value={into ? String(into.id) : ""} onChange={(e) => setTarget(e.target.value)} aria-label="veNFT to merge into">
              {targets.map((l) => (
                <option key={String(l.id)} value={String(l.id)}>
                  #{String(l.id)} · {formatAmount(fromWei(l.amount), 2)} {GOV_SYMBOL} · {isPermanent(l) ? "permanent" : `until ${day(l.end)}`}
                </option>
              ))}
            </select>
          </span>
        )}
      </div>
      {into && (
        <button
          className="button ghost wide"
          disabled={!!busy || voted}
          onClick={async () => {
            // The emptied veNFT has nothing left to manage: carry on with the one that received it.
            if (await run("Merging…", veCall("merge", [lock.id, into.id]), `Merged into veNFT #${String(into.id)}.`)) onSelect(into.id);
          }}
        >
          {busy ?? `Merge #${String(lock.id)} into #${String(into.id)}`}
        </button>
      )}
      <div className="field">
        <span className="field-top">
          <span>Split off into a new veNFT</span>
          <span className="muted">
            Of {formatAmount(fromWei(lock.amount), 2)} {GOV_SYMBOL}
          </span>
        </span>
        <span className="field-input">
          <input inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))} aria-label={`${GOV_SYMBOL} to split off`} />
          <span className="token">{GOV_SYMBOL}</span>
        </span>
      </div>
      <button
        className="button ghost wide"
        disabled={!!busy || voted || !canSplit}
        onClick={async () => {
          if (await run("Splitting…", veCall("split", [lock.id, wei]), "Split. The new veNFT is in your list, with the same unlock date.")) setAmount("");
        }}
      >
        {busy ?? (wei >= lock.amount && wei > 0n ? "Less than the whole lock" : !live(lock) ? "Lock has expired" : "Split")}
      </button>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

function Incentive({ owner }: { owner: Address }) {
  const tokens = [
    { symbol: markets[0].quote, address: markets[0].quoteToken, decimals: markets[0].quoteDecimals },
    { symbol: GOV_SYMBOL, address: addresses.govToken, decimals: 18 },
  ];
  const votable = useVotableMarkets();
  const [marketIndex, setMarketIndex] = useState(0);
  const [tokenIndex, setTokenIndex] = useState(0);
  const [amount, setAmount] = useState("");
  const { busy, message, run } = useTx();
  // The list can shrink when it loads; fall back so there is always a market to show.
  const market = votable[marketIndex] ?? votable[0] ?? markets[0];
  const token = tokens[tokenIndex];
  const wei = toWei(amount, token.decimals);

  const { data } = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [owner] },
      { address: token.address, abi: erc20Abi, functionName: "allowance", args: [owner, addresses.voter] },
    ],
    query: { refetchInterval: pollInterval },
  });

  let action: { label: string; onClick?: () => void; disabled: boolean };
  if (busy) action = { label: busy, disabled: true };
  else if (wei === 0n || !data) action = { label: "Enter an amount", disabled: true };
  else if (data[0] < wei) action = { label: `Not enough ${token.symbol}`, disabled: true };
  else if (data[1] < wei)
    action = {
      label: `Approve ${token.symbol}`,
      disabled: false,
      onClick: () =>
        run(
          "Approving…",
          { address: token.address, abi: erc20Abi as Abi, functionName: "approve", args: [addresses.voter, wei] },
          `${token.symbol} approved.`,
        ),
    };
  else
    action = {
      label: "Post incentive",
      disabled: false,
      onClick: async () => {
        if (await run("Posting…", voterCall("addIncentive", [market.id, token.address, wei]), "Incentive added to this epoch.")) setAmount("");
      },
    };

  return (
    <section className="card panel">
      <h2>Add an incentive</h2>
      <label className="select-field">
        <span className="muted small">Market</span>
        <select value={marketIndex} onChange={(e) => setMarketIndex(Number(e.target.value))}>
          {votable.map((m, i) => (
            <option key={m.id} value={i}>
              {m.base}/{m.quote} · {m.name}
            </option>
          ))}
        </select>
      </label>
      <div className="tabs" role="tablist">
        {tokens.map((t, i) => (
          <button key={t.symbol} role="tab" aria-selected={i === tokenIndex} className={i === tokenIndex ? "tab active" : "tab"} onClick={() => setTokenIndex(i)}>
            {t.symbol}
          </button>
        ))}
      </div>
      <label className="field">
        <span className="field-top">
          <span>Amount</span>
          <span className="muted">Balance: {data ? formatAmount(fromUnits(data[0], token.decimals), 2) : "–"}</span>
        </span>
        <span className="field-input">
          <input
            inputMode="decimal"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))}
            aria-label={`${token.symbol} incentive amount`}
          />
          <span className="token">{token.symbol}</span>
        </span>
      </label>
      <button className="button wide" disabled={action.disabled} onClick={action.onClick}>
        {action.label}
      </button>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
      <p className="muted small">Paid to everyone who votes for this market in the current epoch. It cannot be taken back.</p>
    </section>
  );
}

// ------------------------------------------------------------------
// Page
// ------------------------------------------------------------------

export function Vote() {
  const mounted = useMounted();
  const connection = useConnection();
  const owner = mounted && connection.isConnected ? connection.address : undefined;
  const [selected, setSelected] = useState<bigint | null>(null);

  // Epochs follow chain time, which on a local network can differ from the wall clock.
  const block = useBlock({ query: { refetchInterval: pollInterval } });
  const now = block.data ? Number(block.data.timestamp) : undefined;

  const { data: epochData, isError } = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...voter, functionName: "currentEpoch" },
      { ...voter, functionName: "epochEnd" },
    ],
    query: { refetchInterval: pollInterval },
  });
  const epoch = epochData?.[0];
  const end = epochData?.[1];

  const locksQuery = useReadContract({
    ...ve,
    functionName: "locksOf",
    args: [owner!],
    query: { enabled: !!owner, refetchInterval: pollInterval },
  });
  const locks = (locksQuery.data ?? []) as readonly Lock[];
  const extended = useExtendedLocks();
  const active = locks.find((l) => l.id === selected) ?? locks[0];

  if (isError) {
    return (
      <p className="notice bad">
        {READ_ERROR}
      </p>
    );
  }

  const left = end !== undefined && now !== undefined ? countdown(Number(end) - now) : undefined;

  return (
    <div className="grid">
      <div className="stack">
        <section className="card hero">
          <div className="card-head">
            <h2>{epoch === undefined ? "Epoch" : `Epoch ${String(epoch)} ends in`}</h2>
            <span className="status calm">{end === undefined ? "Loading…" : `${day(end)}, 00:00 UTC`}</span>
          </div>
          <Particles
            className="hero-canvas tone-calm"
            count={2600}
            shape={left ? { kind: "text", text: left, fit: "fill" } : { kind: "mark" }}
          />
          <p className="sr-only">{left ? `The epoch ends in ${left}.` : ""}</p>
        </section>

        {epoch !== undefined && <Markets epoch={epoch} lock={active} />}
        {epoch !== undefined && active && <Claims epoch={epoch} lock={active} />}
        {epoch !== undefined && active && now !== undefined && (
          <RebaseCard epoch={epoch} tokenId={active.id} expired={!isPermanent(active) && Number(active.end) <= now} />
        )}
      </div>

      <div className="stack">
        <EmissionsCard connected={!!owner} />
        {owner && now !== undefined ? (
          <>
            <LockPanel owner={owner} />
            <Locks locks={locks} active={active} now={now} onSelect={setSelected} />
            {extended && active && epoch !== undefined && <LockTools key={String(active.id)} locks={locks} lock={active} epoch={epoch} now={now} onSelect={setSelected} />}
            <Incentive owner={owner} />
          </>
        ) : (
          <section className="card empty">
            <p>Connect a wallet to lock tokens, vote and claim rewards.</p>
          </section>
        )}
      </div>
    </div>
  );
}
