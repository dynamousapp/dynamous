"use client";

import { useState, type ReactNode } from "react";
import { parseUnits, type Abi } from "viem";
import { useConnection, useReadContract, useReadContracts } from "wagmi";
import { hookAbi } from "@/generated/hookAbi";
import {
  addresses,
  amountsForLiquidity,
  fromUnits,
  erc20Abi,
  findMarketByKey,
  formatAmount,
  liquidityForQuote,
  markets,
  priceAtTick,
  rangeAround,
  stateViewAbi,
  type Market,
  type PoolKey,
} from "@/lib/dex";
import { useMounted } from "@/lib/useMounted";
import { useTx, type Call } from "@/lib/useTx";
import { GOV_SYMBOL } from "@/lib/dex";
import { StakeRewards } from "./Emissions";
import { TokenIcon } from "@/components/TokenIcon";
import { OpenOrders } from "./Limit";
import { VaultCard, VaultDeposit, useVaultAccounts, useVaults, type VaultMarket } from "./Vaults";
import { pollInterval } from "@/lib/relay";
import { useCommunity } from "@/lib/community";

const hook = { address: addresses.hook, abi: hookAbi } as const;
const hookCall = (functionName: string, args: readonly unknown[]): Call => ({
  address: addresses.hook,
  abi: hookAbi as Abi,
  functionName,
  args,
});
const toWei = (value: number) => BigInt(Math.max(Math.floor(value), 0));

type Slot0 = readonly [bigint, number, number, number];

/** Price and tick of one market, refreshed every 4 seconds. Cards for the same market share the read. */
function useSlot0(market: Market): Slot0 | undefined {
  const { data } = useReadContract({
    address: addresses.stateView,
    abi: stateViewAbi,
    functionName: "getSlot0",
    args: [market.id],
    query: { refetchInterval: pollInterval },
  });
  return data as Slot0 | undefined;
}

type PositionView = {
  key: PoolKey;
  tickLower: number;
  tickUpper: number;
  shares: bigint;
  staked: bigint;
  claimable0: bigint;
  claimable1: bigint;
};

function PositionCard({
  position,
  market,
  claimFeeBps,
  owner,
}: {
  position: PositionView;
  market: Market;
  claimFeeBps: number;
  owner: `0x${string}`;
}) {
  const { busy, message, run } = useTx();
  const slot0 = useSlot0(market);
  const { key, tickLower, tickUpper, shares, staked } = position;
  const range = [key, tickLower, tickUpper] as const;

  const low = priceAtTick(market.baseIsCurrency0 ? tickLower : tickUpper, market);
  const high = priceAtTick(market.baseIsCurrency0 ? tickUpper : tickLower, market);
  const inBase = (value: bigint | number) => fromUnits(value, market.baseDecimals);
  const inQuote = (value: bigint | number) => fromUnits(value, market.quoteDecimals);
  const inRange = slot0 ? slot0[1] >= tickLower && slot0[1] < tickUpper : undefined;
  const amounts = slot0 ? amountsForLiquidity(slot0[0], tickLower, tickUpper, Number(shares)) : undefined;
  const baseAmount = amounts && inBase(market.baseIsCurrency0 ? amounts.amount0 : amounts.amount1);
  const quoteAmount = amounts && inQuote(market.baseIsCurrency0 ? amounts.amount1 : amounts.amount0);
  const feeBase = inBase(market.baseIsCurrency0 ? position.claimable0 : position.claimable1);
  const feeQuote = inQuote(market.baseIsCurrency0 ? position.claimable1 : position.claimable0);
  const allStaked = shares > 0n && staked === shares;
  const hasFees = position.claimable0 > 0n || position.claimable1 > 0n;

  const withdrawAll = () =>
    run(
      "Withdrawing…",
      (deadline) =>
        hookCall("withdraw", [
          ...range,
          shares,
          owner,
          // Accept no less than 99% of the amounts shown.
          toWei((amounts?.amount0 ?? 0) * 0.99),
          toWei((amounts?.amount1 ?? 0) * 0.99),
          deadline,
        ]),
      "Liquidity withdrawn to your wallet.",
    );

  return (
    <section className="card position">
      <div className="card-head">
        <div>
          <h2 className="with-icon">
            <TokenIcon symbol={market.base} size={24} />
            {market.base}/{market.quote}
          </h2>
          <span className="muted small">
            Range {formatAmount(low)} – {formatAmount(high)} {market.quote}
          </span>
        </div>
        <div className="badges">
          {shares > 0n && (
            <span className={`status ${inRange ? "calm" : "hot"}`}>{inRange ? "In range" : "Out of range"}</span>
          )}
          {staked > 0n && <span className="status warn">{allStaked ? "Staked" : "Partly staked"}</span>}
          {shares === 0n && <span className="status">Withdrawn</span>}
        </div>
      </div>

      <dl className="rows">
        <div>
          <dt>Position holds</dt>
          <dd>
            {formatAmount(baseAmount)} {market.base} + {formatAmount(quoteAmount)} {market.quote}
          </dd>
        </div>
        <div>
          <dt>Claimable fees</dt>
          <dd className="fee">
            {formatAmount(feeBase, 6)} {market.base} + {formatAmount(feeQuote, 6)} {market.quote}
          </dd>
        </div>
        <div>
          <dt>This position&apos;s swap fees</dt>
          <dd>
            {allStaked
              ? `All go to voters; you earn ${GOV_SYMBOL} ${inRange === false ? "only while in range" : "emissions"}`
              : `Yours, minus a ${claimFeeBps / 100}% claim fee${staked > 0n ? " (staked share goes to voters)" : ""}`}
          </dd>
        </div>
      </dl>

      <div className="actions">
        {shares > staked && (
          <button
            className="button ghost"
            disabled={!!busy}
            onClick={() => run("Staking…", hookCall("stake", [...range, shares - staked]), "Position staked.")}
          >
            Stake
          </button>
        )}
        {staked > 0n && (
          <button
            className="button ghost"
            disabled={!!busy}
            onClick={() => run("Unstaking…", hookCall("unstake", [...range, staked]), "Position unstaked.")}
          >
            Unstake
          </button>
        )}
        <button
          className="button ghost"
          disabled={!!busy || !hasFees}
          onClick={() => run("Claiming…", hookCall("claimFees", [...range, owner, claimFeeBps]), "Fees sent to your wallet.")}
        >
          Claim fees
        </button>
        {shares > 0n && (
          <button className="button" disabled={!!busy} onClick={withdrawAll}>
            {busy ?? "Withdraw all"}
          </button>
        )}
      </div>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

function AddLiquidity({ owner, head }: { owner: `0x${string}`; head?: ReactNode }) {
  // The market is remembered by its token's address, so a community market named in the page's
  // address (?add=0x…) is picked as soon as the list of those has loaded.
  const [chosen, setChosen] = useState(() => new URLSearchParams(window.location.search).get("add")?.toLowerCase() ?? "");
  const [widthIndex, setWidthIndex] = useState(1);
  const community = useCommunity();
  const options = [...markets, ...(community.data?.map((entry) => entry.market) ?? [])];
  const [amount, setAmount] = useState("");
  const [stake, setStake] = useState(false);
  const { busy, message, run } = useTx();

  const market = options.find((m) => m.baseToken.toLowerCase() === chosen) ?? options[0];
  const widths = market.key.tickSpacing === 1 ? [0.001, 0.005, 0.01] : [0.05, 0.1, 0.25];
  const width = widths[widthIndex];
  const slot0 = useSlot0(market);
  const quoteIsCurrency0 = !market.baseIsCurrency0;

  let quoteWei = 0n;
  try {
    quoteWei = amount ? parseUnits(amount.replace(",", "."), market.quoteDecimals) : 0n;
  } catch {}

  const range = slot0 ? rangeAround(slot0[1], width, market.key.tickSpacing) : undefined;
  const liquidity =
    slot0 && range ? liquidityForQuote(slot0[0], range.tickLower, range.tickUpper, Number(quoteWei), quoteIsCurrency0) : 0;
  const needed = slot0 && range ? amountsForLiquidity(slot0[0], range.tickLower, range.tickUpper, liquidity) : undefined;
  const base = needed ? (market.baseIsCurrency0 ? needed.amount0 : needed.amount1) : 0;
  // Cap at 1% above the estimate, to allow for rounding and small price moves.
  const max0 = toWei((needed?.amount0 ?? 0) * 1.01) + 1n;
  const max1 = toWei((needed?.amount1 ?? 0) * 1.01) + 1n;
  const maxBase = market.baseIsCurrency0 ? max0 : max1;
  const maxQuote = market.baseIsCurrency0 ? max1 : max0;

  const { data: wallet } = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: market.baseToken, abi: erc20Abi, functionName: "balanceOf", args: [owner] },
      { address: market.quoteToken, abi: erc20Abi, functionName: "balanceOf", args: [owner] },
      { address: market.baseToken, abi: erc20Abi, functionName: "allowance", args: [owner, addresses.hook] },
      { address: market.quoteToken, abi: erc20Abi, functionName: "allowance", args: [owner, addresses.hook] },
    ],
    query: { refetchInterval: pollInterval },
  });

  const approve = (token: `0x${string}`, symbol: string, value: bigint) =>
    run(
      "Approving…",
      { address: token, abi: erc20Abi as Abi, functionName: "approve", args: [addresses.hook, value] },
      `${symbol} approved for the hook.`,
    );

  let action: { label: string; onClick?: () => void; disabled: boolean };
  if (busy) action = { label: busy, disabled: true };
  else if (!wallet || !range || liquidity <= 0) action = { label: "Enter an amount", disabled: true };
  else if (wallet[0] < maxBase) action = { label: `Not enough ${market.base}`, disabled: true };
  else if (wallet[1] < maxQuote) action = { label: `Not enough ${market.quote}`, disabled: true };
  else if (wallet[2] < maxBase)
    action = { label: `Approve ${market.base}`, onClick: () => approve(market.baseToken, market.base, maxBase), disabled: false };
  else if (wallet[3] < maxQuote)
    action = { label: `Approve ${market.quote}`, onClick: () => approve(market.quoteToken, market.quote, maxQuote), disabled: false };
  else
    action = {
      label: "Deposit liquidity",
      disabled: false,
      onClick: async () => {
        const ok = await run(
          "Depositing…",
          (deadline) =>
            hookCall("deposit", [market.key, range.tickLower, range.tickUpper, toWei(liquidity), max0, max1, deadline, stake]),
          "Liquidity deposited.",
        );
        if (ok) setAmount("");
      },
    };

  return (
    <section className="card swap">
      <h2>Add liquidity</h2>
      {head}
      <label className="select-field">
        <span className="muted small">Market</span>
        <select
          value={market.baseToken.toLowerCase()}
          onChange={(e) => {
            setChosen(e.target.value);
            setWidthIndex(1);
          }}
        >
          {options.map((m) => (
            <option key={m.id} value={m.baseToken.toLowerCase()}>
              {m.base}/{m.quote} · {m.name}
              {m.community ? ` · community, ${m.baseToken.slice(0, 6)}…${m.baseToken.slice(-4)}` : ""}
            </option>
          ))}
        </select>
      </label>

      <div>
        <span className="muted small">Range width around the current price</span>
        <div className="tabs three" role="tablist">
          {widths.map((w, i) => (
            <button key={w} role="tab" aria-selected={i === widthIndex} className={i === widthIndex ? "tab active" : "tab"} onClick={() => setWidthIndex(i)}>
              ±{(w * 100).toLocaleString("en-US")}%
            </button>
          ))}
        </div>
      </div>

      <label className="field">
        <span className="field-top">
          <span>{market.quote} amount</span>
          <span className="muted">Balance: {wallet ? formatAmount(fromUnits(wallet[1], market.quoteDecimals)) : "–"}</span>
        </span>
        <span className="field-input">
          <input
            inputMode="decimal"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))}
            aria-label={`${market.quote} amount`}
          />
          <span className="token">{market.quote}</span>
        </span>
      </label>

      <dl className="rows">
        <div>
          <dt>Plus {market.base}</dt>
          <dd>
            {liquidity > 0 ? formatAmount(fromUnits(base, market.baseDecimals), 6) : "–"} {market.base}
          </dd>
        </div>
        <div>
          <dt>Price range</dt>
          <dd>
            {range
              ? `${formatAmount(priceAtTick(market.baseIsCurrency0 ? range.tickLower : range.tickUpper, market))} – ${formatAmount(priceAtTick(market.baseIsCurrency0 ? range.tickUpper : range.tickLower, market))}`
              : "–"}
          </dd>
        </div>
      </dl>

      <label className="check">
        <input type="checkbox" checked={stake} onChange={(e) => setStake(e.target.checked)} />
        <span>
          Stake position <span className="muted">(earns {GOV_SYMBOL} while in range; swap fees go to voters)</span>
        </span>
      </label>

      <button className="button wide" disabled={action.disabled} onClick={action.onClick}>
        {action.label}
      </button>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

/** Adding liquidity: through the managed vault where there is one, or by hand into a range of one's own. */
function LiquidityPanel({ owner, vaults }: { owner: `0x${string}`; vaults: VaultMarket[] }) {
  const [mode, setMode] = useState<"managed" | "manual">("managed");
  if (vaults.length === 0) return <AddLiquidity owner={owner} />;
  const tabs = (
    <div className="tabs" role="tablist">
      {(["managed", "manual"] as const).map((m) => (
        <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? "tab active" : "tab"} onClick={() => setMode(m)}>
          {m === "managed" ? "Managed" : "Manual range"}
        </button>
      ))}
    </div>
  );
  if (mode === "manual") return <AddLiquidity owner={owner} head={tabs} />;
  return (
    <section className="card swap">
      <h2>Add liquidity</h2>
      {tabs}
      <VaultDeposit owner={owner} vaults={vaults} />
    </section>
  );
}

/** Position cards shown at first, and added by each "Show more". Each card reads its own pool price. */
const POSITIONS_STEP = 10;

export function Portfolio() {
  const [limit, setLimit] = useState(POSITIONS_STEP);
  const mounted = useMounted();
  const connection = useConnection();
  const owner = mounted && connection.isConnected ? connection.address : undefined;

  const positions = useReadContract({
    ...hook,
    functionName: "positionsOf",
    args: [owner!],
    query: { enabled: !!owner, refetchInterval: pollInterval },
  });
  const claimFee = useReadContract({ ...hook, functionName: "claimFeeBps" });
  const vaults = useVaults();
  const managed = useVaultAccounts(owner, vaults);

  if (!owner) {
    return (
      <section className="card empty">
        <p>Connect a wallet to see your positions and add liquidity.</p>
      </section>
    );
  }

  const list = ((positions.data ?? []) as readonly PositionView[]).filter(
    (p) => p.shares > 0n || p.claimable0 > 0n || p.claimable1 > 0n,
  );

  // Markets the wallet has staked in. Rewards are read for these, not for every market.
  const held = [
    ...new Set(
      list
        .filter((p) => p.staked > 0n)
        .map((p) => findMarketByKey(p.key)?.id)
        .filter((id) => id !== undefined),
    ),
  ];

  return (
    <div className="grid">
      <div className="stack">
        {positions.isError && <p className="notice bad">Could not read positions from the hook.</p>}
        {managed.map((account) => (
          <VaultCard key={`vault-${account.market.id}`} account={account} owner={owner} />
        ))}
        {positions.isSuccess && list.length === 0 && managed.length === 0 && (
          <section className="card empty">
            <p>No positions yet. Add liquidity from the panel on the right.</p>
          </section>
        )}
        {list.slice(0, limit).map((position) => {
          const market = findMarketByKey(position.key);
          if (!market) return null;
          return (
            <PositionCard
              key={`${market.id}-${position.tickLower}-${position.tickUpper}`}
              position={position}
              market={market}
              claimFeeBps={Number(claimFee.data ?? 1000)}
              owner={owner}
            />
          );
        })}
        {list.length > limit && (
          <div className="pager">
            <button className="button ghost small" onClick={() => setLimit(limit + POSITIONS_STEP)}>
              Show more
            </button>
            <span className="muted small">
              Showing {limit} of {list.length} positions
            </span>
          </div>
        )}
      </div>
      <div className="stack">
        <LiquidityPanel owner={owner} vaults={vaults} />
        <OpenOrders />
        <StakeRewards owner={owner} held={held} />
      </div>
    </div>
  );
}
