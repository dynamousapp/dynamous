"use client";

import type { Abi, Address, Hex } from "viem";
import { useBlock, useReadContract, useReadContracts } from "wagmi";
import { gaugeAbi } from "@/generated/gaugeAbi";
import { minterAbi } from "@/generated/minterAbi";
import { rebaseAbi } from "@/generated/rebaseAbi";
import { voterAbi } from "@/generated/voterAbi";
import { GOV_SYMBOL, addresses, formatAmount, markets, type Market } from "@/lib/dex";
import { useTx } from "@/lib/useTx";
import { pollInterval } from "@/lib/relay";

const gauge = { address: addresses.gauge, abi: gaugeAbi } as const;
const minter = { address: addresses.minter, abi: minterAbi } as const;
const voter = { address: addresses.voter, abi: voterAbi } as const;
const fromWei = (value: bigint) => Number(value) / 1e18;

/** How often the page looks across every market. Everything else is read only for the markets that matter. */
const SCAN_INTERVAL = 20_000;
/** Markets shown in a list before the rest are summed up in one line. */
const LIST_LIMIT = 6;
/** Markets per transaction, to keep it well inside a block. */
const BATCH = 50;

/**
 * The markets that emissions concern right now: those voted for last epoch, plus any with emissions
 * still waiting to start. Found by a slow look across every market.
 */
function useEmissionMarkets() {
  const epoch = useReadContract({ ...voter, functionName: "currentEpoch", query: { refetchInterval: SCAN_INTERVAL } }).data as
    | bigint
    | undefined;
  const previous = epoch !== undefined && epoch > 0n ? epoch - 1n : undefined;
  const scan = useReadContracts({
    allowFailure: false,
    contracts: markets.flatMap(
      (m) =>
        [
          { ...voter, functionName: "poolVotes", args: [previous ?? 0n, m.id] },
          { ...gauge, functionName: "pending", args: [m.id] },
        ] as const,
    ),
    query: { enabled: epoch !== undefined, refetchInterval: SCAN_INTERVAL },
  });
  const rows = markets.map((market, i) => ({
    market,
    voted: previous === undefined ? 0n : ((scan.data?.[i * 2] as bigint | undefined) ?? 0n),
    waiting: (scan.data?.[i * 2 + 1] as readonly [bigint, bigint] | undefined)?.[0] ?? 0n,
  }));
  return {
    loaded: scan.data !== undefined,
    list: rows.filter((r) => r.voted > 0n || r.waiting > 0n).map((r) => r.market),
    waiting: rows.reduce((sum, r) => sum + r.waiting, 0n),
  };
}

/** Per market in `list`: the emissions still to stream this week and the staked shares in range. */
function useStreams(list: readonly Market[]) {
  // Streams follow chain time, which on a local network can differ from the wall clock.
  const block = useBlock({ query: { refetchInterval: pollInterval } });
  const { data } = useReadContracts({
    allowFailure: false,
    contracts: list.flatMap(
      (m) =>
        [
          { ...gauge, functionName: "rewardRate", args: [m.id] },
          { ...gauge, functionName: "pools", args: [m.id] },
          { ...gauge, functionName: "activeStaked", args: [m.id] },
        ] as const,
    ),
    query: { enabled: list.length > 0, refetchInterval: pollInterval },
  });
  const now = block.data?.timestamp;
  return (index: number) => {
    const rate = data?.[index * 3] as bigint | undefined;
    const state = data?.[index * 3 + 1] as readonly unknown[] | undefined;
    const finish = state ? BigInt(state[4] as bigint | number) : undefined;
    return {
      left: rate !== undefined && finish !== undefined && now !== undefined ? (finish > now ? rate * (finish - now) : 0n) : undefined,
      active: (data?.[index * 3 + 2] as bigint | undefined) ?? 0n,
    };
  };
}

/** The weekly emission: what is minted next, and how this week's is split between markets. */
export function EmissionsCard({ connected }: { connected: boolean }) {
  const { busy, message, run } = useTx();
  const { loaded, list, waiting } = useEmissionMarkets();
  const stream = useStreams(list);
  const { data } = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...minter, functionName: "weekly" },
      { ...minter, functionName: "mintable" },
      { ...minter, functionName: "totalMinted" },
      { ...minter, functionName: "totalRebased" },
    ],
    query: { refetchInterval: pollInterval },
  });
  const mintable = data?.[1] ?? 0n;
  const ready = loaded && (mintable > 0n || waiting > 0n);
  const streams = list
    .map((market, i) => ({ market, left: stream(i).left }))
    .filter((s) => s.left === undefined || s.left > 0n)
    .sort((a, b) => Number((b.left ?? 0n) - (a.left ?? 0n)));
  const ids: Hex[] = list.slice(0, BATCH).map((m) => m.id);

  return (
    <section className="card panel">
      <div className="card-head">
        <h2>Emissions</h2>
        <span className={`status ${ready ? "warn" : "calm"}`}>{!loaded ? "Loading…" : ready ? "Ready to start" : "Streaming"}</span>
      </div>
      <dl className="rows">
        <div>
          <dt>Next weekly emission</dt>
          <dd>{data ? `${formatAmount(fromWei(data[0]), 0)} ${GOV_SYMBOL}` : "–"}</dd>
        </div>
        <div>
          <dt>Minted so far</dt>
          <dd>{data ? `${formatAmount(fromWei(data[2]), 0)} ${GOV_SYMBOL}` : "–"}</dd>
        </div>
        <div>
          <dt>Rebased to veNFTs so far</dt>
          <dd>{data ? `${formatAmount(fromWei(data[3]), 2)} ${GOV_SYMBOL}` : "–"}</dd>
        </div>
        {streams.slice(0, LIST_LIMIT).map(({ market, left }) => (
          <div key={market.id}>
            <dt>
              {market.base}/{market.quote}, left this week
            </dt>
            <dd className="fee">{left !== undefined ? `${formatAmount(fromWei(left), 0)} ${GOV_SYMBOL}` : "–"}</dd>
          </div>
        ))}
        {streams.length > LIST_LIMIT && (
          <div>
            <dt>{streams.length - LIST_LIMIT} more markets, left this week</dt>
            <dd className="fee">
              {formatAmount(fromWei(streams.slice(LIST_LIMIT).reduce((sum, s) => sum + (s.left ?? 0n), 0n)), 0)} {GOV_SYMBOL}
            </dd>
          </div>
        )}
        {loaded && streams.length === 0 && (
          <div>
            <dt>Streaming this week</dt>
            <dd className="muted">No market yet</dd>
          </div>
        )}
      </dl>
      <button
        className="button wide"
        disabled={!connected || !ready || !!busy}
        onClick={() =>
          run(
            "Starting…",
            { address: addresses.minter, abi: minterAbi as Abi, functionName: "distribute", args: [ids] },
            list.length > BATCH
              ? `Started for ${BATCH} markets. Press again for the rest.`
              : "This week's emissions are streaming to staked liquidity that is in range.",
          )
        }
      >
        {busy ?? (ready ? "Start this week's emissions" : "Emissions started for this week")}
      </button>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
      <p className="muted small">
        Each week&apos;s emission is split between markets by last week&apos;s votes and paid to staked liquidity while it is in range. It shrinks 1% a
        week. A week nobody voted in mints nothing. Each emission also mints a rebase for veNFTs that voted, sized by the
        share of supply that is locked.
      </p>
    </section>
  );
}

/**
 * What the connected wallet has earned from emissions.
 * @param held Markets the wallet has staked in. A slow look across every market also finds
 * rewards left behind in markets it has since unstaked from.
 */
export function StakeRewards({ owner, held }: { owner: Address; held: readonly Hex[] }) {
  const { busy, message, run } = useTx();
  const scan = useReadContracts({
    allowFailure: false,
    contracts: markets.map((m) => ({ ...gauge, functionName: "earned", args: [m.id, owner] }) as const),
    query: { refetchInterval: SCAN_INTERVAL * 3 },
  });
  const list = markets.filter((m, i) => held.includes(m.id) || ((scan.data?.[i] as bigint | undefined) ?? 0n) > 0n);
  const stream = useStreams(list);
  const { data } = useReadContracts({
    allowFailure: false,
    contracts: list.flatMap(
      (m) =>
        [
          { ...gauge, functionName: "earned", args: [m.id, owner] },
          { ...gauge, functionName: "stakeOf", args: [m.id, owner] },
        ] as const,
    ),
    query: { enabled: list.length > 0, refetchInterval: pollInterval },
  });
  const rows = list.map((market, i) => {
    const [mine, mineInRange] = (data?.[i * 2 + 1] as readonly [bigint, bigint] | undefined) ?? [0n, 0n];
    return { market, earned: data?.[i * 2] as bigint | undefined, mine, mineInRange, ...stream(i) };
  });
  const total = rows.reduce((sum, r) => sum + (r.earned ?? 0n), 0n);
  const due = rows.filter((r) => (r.earned ?? 0n) > 0n).map((r) => r.market.id);

  return (
    <section className="card panel">
      <div className="card-head">
        <h2>Staking rewards</h2>
        <span className="status calm">
          {formatAmount(fromWei(total), 2)} {GOV_SYMBOL}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="muted">Nothing yet. Stake a position to earn {GOV_SYMBOL} while it is in range.</p>
      ) : (
        <dl className="rows">
          {rows.map(({ market: m, earned, mine, mineInRange, active, left }) => {
            const share = active > 0n ? Number((mineInRange * 10_000n) / active) / 100 : 0;
            const state =
              mine === 0n ? "not staked" : mineInRange === 0n ? "out of range, not earning" : `${formatAmount(share, 2)}% of in-range stake`;
            return (
              <div key={m.id}>
                <dt>
                  {m.base}/{m.quote}
                  <span className="muted small">
                    {" "}
                    · {state}
                    {left !== undefined && left > 0n ? ` · ${formatAmount(fromWei(left), 0)} left this week` : ""}
                  </span>
                </dt>
                <dd className="fee">
                  {earned !== undefined ? formatAmount(fromWei(earned), 2) : "–"} {GOV_SYMBOL}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      <button
        className="button wide"
        disabled={total === 0n || !!busy}
        onClick={() =>
          run(
            "Claiming…",
            { address: addresses.gauge, abi: gaugeAbi as Abi, functionName: "claim", args: [due.slice(0, BATCH), owner] },
            `${GOV_SYMBOL} sent to your wallet.`,
          )
        }
      >
        {busy ?? `Claim ${GOV_SYMBOL}`}
      </button>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
      <p className="muted small">
        Staked positions earn {GOV_SYMBOL} every second the price is inside their range, by their share of the staked liquidity
        in range. Their swap fees go to
        voters instead.
      </p>
    </section>
  );
}

/** How many epochs the page looks back through for an unclaimed rebase. */
const REBASE_LOOKBACK = 8;

/** The rebase a veNFT can claim. It is added to the lock, or paid out if the lock has expired. */
export function RebaseCard({ epoch, tokenId, expired }: { epoch: bigint; tokenId: bigint; expired: boolean }) {
  const { busy, message, run } = useTx();
  const epochs = Array.from({ length: REBASE_LOOKBACK }, (_, i) => epoch - BigInt(i)).filter((e) => e > 0n);
  const { data } = useReadContracts({
    allowFailure: false,
    contracts: epochs.map(
      (e) =>
        ({ address: addresses.rebaseDistributor, abi: rebaseAbi, functionName: "claimable", args: [tokenId, e] }) as const,
    ),
    query: { refetchInterval: pollInterval },
  });
  const amounts = (data ?? []) as readonly bigint[];
  const total = amounts.reduce((sum, a) => sum + a, 0n);
  const due = epochs.filter((_, i) => (amounts[i] ?? 0n) > 0n);

  return (
    <section className="card">
      <div className="card-head">
        <h2>Rebase</h2>
        <span className="muted small">veNFT #{String(tokenId)}</span>
      </div>
      <dl className="rows">
        <div>
          <dt>
            To claim
            <br />
            <span className="fee">
              {formatAmount(fromWei(total), 4)} {GOV_SYMBOL}
            </span>
          </dt>
          <dd>
            <button
              className="button small"
              disabled={total === 0n || !!busy}
              onClick={() =>
                run(
                  "Claiming…",
                  { address: addresses.rebaseDistributor, abi: rebaseAbi as Abi, functionName: "claim", args: [tokenId, due] },
                  expired ? `${GOV_SYMBOL} sent to your wallet.` : "Rebase added to your lock.",
                )
              }
            >
              {busy ?? (expired ? "Claim" : "Add to lock")}
            </button>
          </dd>
        </div>
      </dl>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
      <p className="muted small">
        Each week&apos;s rebase is shared between the veNFTs that voted the week before, by the voting power they used.
      </p>
    </section>
  );
}
