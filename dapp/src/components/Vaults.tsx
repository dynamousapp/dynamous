"use client";

import { useState } from "react";
import { parseUnits, type Abi } from "viem";
import { useReadContract, useReadContracts } from "wagmi";
import { hookAbi } from "@/generated/hookAbi";
import {
  GOV_SYMBOL,
  addresses,
  amountsForLiquidity,
  erc20Abi,
  formatAmount,
  formatFee,
  fromUnits,
  markets,
  priceAtTick,
  stateViewAbi,
  type Market,
} from "@/lib/dex";
import { useTx, type Call } from "@/lib/useTx";
import { DEPOSIT_TOLERANCE_TICKS, vaultAbi, vaultAddress, type VaultInfo } from "@/lib/vault";
import { balancingSwap, sqrtFromX96, toUnits } from "@/lib/vaultMath";
import { TokenIcon } from "@/components/TokenIcon";
import { pollInterval } from "@/lib/relay";

type Owner = `0x${string}`;
type Slot0 = readonly [bigint, number, number, number];
export type VaultMarket = { market: Market; info: VaultInfo };
export type VaultAccount = VaultMarket & { shares: bigint; claimable: bigint };

const vaultCall = (functionName: string, args: readonly unknown[]): Call => ({
  address: vaultAddress!,
  abi: vaultAbi as Abi,
  functionName,
  args,
});
const toWei = (value: number) => BigInt(Math.max(Math.floor(value), 0));

/** The markets that have a managed vault, with each vault's range and size. Empty where there is no vault contract. */
export function useVaults(): VaultMarket[] {
  const { data } = useReadContracts({
    allowFailure: true,
    contracts: markets.map((m) => ({ address: vaultAddress!, abi: vaultAbi, functionName: "vaultOf", args: [m.id] }) as const),
    query: { enabled: !!vaultAddress, refetchInterval: pollInterval },
  });
  if (!data) return [];
  return markets.flatMap((market, i) => {
    const info = data[i]?.status === "success" ? (data[i].result as unknown as VaultInfo) : undefined;
    return info && info.halfWidth > 0 ? [{ market, info }] : [];
  });
}

/** What a wallet holds in each vault, and the rewards it can claim there. */
export function useVaultAccounts(owner: Owner | undefined, vaults: VaultMarket[]): VaultAccount[] {
  const { data } = useReadContracts({
    allowFailure: true,
    contracts: vaults.map(({ market }) => ({ address: vaultAddress!, abi: vaultAbi, functionName: "accountOf", args: [market.id, owner!] }) as const),
    query: { enabled: !!owner && vaults.length > 0, refetchInterval: pollInterval },
  });
  if (!data) return [];
  return vaults.flatMap((vault, i) => {
    const result = data[i]?.status === "success" ? (data[i].result as readonly [bigint, bigint]) : undefined;
    return result && (result[0] > 0n || result[1] > 0n) ? [{ ...vault, shares: result[0], claimable: result[1] }] : [];
  });
}

const rangeText = (market: Market, info: VaultInfo) => {
  const low = priceAtTick(market.baseIsCurrency0 ? info.tickLower : info.tickUpper, market);
  const high = priceAtTick(market.baseIsCurrency0 ? info.tickUpper : info.tickLower, market);
  return `${formatAmount(low)} – ${formatAmount(high)} ${market.quote}`;
};

export function VaultCard({ account, owner }: { account: VaultAccount; owner: Owner }) {
  const { market, info, shares, claimable } = account;
  const { busy, message, run } = useTx();
  const { data } = useReadContract({
    address: addresses.stateView,
    abi: stateViewAbi,
    functionName: "getSlot0",
    args: [market.id],
    query: { refetchInterval: pollInterval },
  });
  const slot0 = data as Slot0 | undefined;

  const part = info.totalShares > 0n ? Number(shares) / Number(info.totalShares) : 0;
  const deployed = slot0 ? amountsForLiquidity(slot0[0], info.tickLower, info.tickUpper, Number(info.liquidity) * part) : undefined;
  const amount0 = deployed && deployed.amount0 + Number(info.idle0) * part;
  const amount1 = deployed && deployed.amount1 + Number(info.idle1) * part;
  const base = amount0 !== undefined && amount1 !== undefined ? fromUnits(market.baseIsCurrency0 ? amount0 : amount1, market.baseDecimals) : undefined;
  const quote = amount0 !== undefined && amount1 !== undefined ? fromUnits(market.baseIsCurrency0 ? amount1 : amount0, market.quoteDecimals) : undefined;
  const inRange = slot0 ? slot0[1] >= info.tickLower && slot0[1] < info.tickUpper : undefined;

  return (
    <section className="card position">
      <div className="card-head">
        <div>
          <h2 className="with-icon">
            <TokenIcon symbol={market.base} size={24} />
            {market.base}/{market.quote}
          </h2>
          <span className="muted small">Managed · range {rangeText(market, info)}</span>
        </div>
        <div className="badges">
          {shares > 0n && inRange !== undefined && <span className={`status ${inRange ? "calm" : "hot"}`}>{inRange ? "In range" : "Waiting to be re-centred"}</span>}
          {shares === 0n && <span className="status">Withdrawn</span>}
        </div>
      </div>

      <dl className="rows">
        <div>
          <dt>Your share holds</dt>
          <dd>
            {formatAmount(base)} {market.base} + {formatAmount(quote)} {market.quote}
          </dd>
        </div>
        <div>
          <dt>Share of the vault</dt>
          <dd>{(part * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%</dd>
        </div>
        <div>
          <dt>Claimable rewards</dt>
          <dd className="fee">
            {formatAmount(fromUnits(claimable, 18), 4)} {GOV_SYMBOL}
          </dd>
        </div>
        <div>
          <dt>This vault&apos;s swap fees</dt>
          <dd>All go to voters; you earn {GOV_SYMBOL} while the range holds the price</dd>
        </div>
      </dl>

      <div className="actions">
        <button className="button ghost" disabled={!!busy || claimable === 0n} onClick={() => run("Claiming…", vaultCall("claim", [market.key, owner]), `${GOV_SYMBOL} sent to your wallet.`)}>
          Claim {GOV_SYMBOL}
        </button>
        {shares > 0n && (
          <button
            className="button"
            disabled={!!busy}
            onClick={() =>
              run(
                "Withdrawing…",
                // Accept no less than 99% of the amounts shown.
                (deadline) => vaultCall("withdraw", [market.key, shares, owner, toWei((amount0 ?? 0) * 0.99), toWei((amount1 ?? 0) * 0.99), deadline]),
                "Liquidity withdrawn to your wallet.",
              )
            }
          >
            {busy ?? "Withdraw all"}
          </button>
        )}
      </div>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

export function VaultDeposit({ owner, vaults }: { owner: Owner; vaults: VaultMarket[] }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [payWith, setPayWith] = useState<"quote" | "base">("quote");
  const [amount, setAmount] = useState("");
  const { busy, message, run } = useTx();

  const { market, info } = vaults.find((v) => v.market.id === chosen) ?? vaults[0];
  const token = payWith === "quote" ? market.quoteToken : market.baseToken;
  const symbol = payWith === "quote" ? market.quote : market.base;
  const decimals = payWith === "quote" ? market.quoteDecimals : market.baseDecimals;
  // Paying with the base token means paying currency0 exactly when the base token is currency0.
  const payIsCurrency0 = (payWith === "base") === market.baseIsCurrency0;

  const { data } = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: addresses.stateView, abi: stateViewAbi, functionName: "getSlot0", args: [market.id] },
      { address: addresses.stateView, abi: stateViewAbi, functionName: "getLiquidity", args: [market.id] },
      { address: addresses.hook, abi: hookAbi, functionName: "quoteFee", args: [market.key, true] },
      { address: addresses.hook, abi: hookAbi, functionName: "quoteFee", args: [market.key, false] },
      { address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] },
      { address: token, abi: erc20Abi, functionName: "allowance", args: [owner, vaultAddress!] },
    ],
    query: { refetchInterval: pollInterval },
  });
  const slot0 = data?.[0] as Slot0 | undefined;
  const balance = data?.[4] as bigint | undefined;
  const allowance = data?.[5] as bigint | undefined;

  let wei = 0n;
  try {
    wei = amount ? parseUnits(amount.replace(",", "."), decimals) : 0n;
  } catch {}

  const vaultLiquidity = Number(info.liquidity);
  const plan =
    data && slot0 && slot0[0] > 0n && wei > 0n
      ? balancingSwap({
          sqrt: sqrtFromX96(slot0[0]),
          poolLiquidity: Number(data[1]),
          feeZeroForOne: Number(data[2]),
          feeOneForZero: Number(data[3]),
          amount0: payIsCurrency0 ? Number(wei) : 0,
          amount1: payIsCurrency0 ? 0 : Number(wei),
          tickLower: info.tickLower,
          tickUpper: info.tickUpper,
          // A depositor also pays their part of what the vault holds undeployed.
          extra0: vaultLiquidity > 0 ? Number(info.idle0) / vaultLiquidity : 0,
          extra1: vaultLiquidity > 0 ? Number(info.idle1) / vaultLiquidity : 0,
        })
      : undefined;

  const selling = plan && plan.swapAmount > 0;
  // The vault sells part of what was brought; it never needs to sell the other token.
  const sellsWhatWasPaid = plan ? plan.zeroForOne === payIsCurrency0 : true;
  const swapWei = plan && selling && sellsWhatWasPaid ? (toUnits(plan.swapAmount) > wei ? wei : toUnits(plan.swapAmount)) : 0n;
  const sqrt = slot0 ? sqrtFromX96(slot0[0]) : 0;
  const impact = plan && sqrt > 0 ? Math.abs((plan.sqrtAfter / sqrt) ** 2 - 1) : 0;
  const fee = data ? Number(payIsCurrency0 ? data[2] : data[3]) : undefined;
  const expectedShares = plan ? (info.totalShares > 0n && vaultLiquidity > 0 ? (plan.liquidity * Number(info.totalShares)) / vaultLiquidity : plan.liquidity) : 0;
  const inRange = slot0 ? slot0[1] >= info.tickLower && slot0[1] < info.tickUpper : true;
  const stuck = info.totalShares > 0n && info.liquidity === 0n;

  const deposit = async () => {
    if (!plan) return;
    const ok = await run(
      "Depositing…",
      (deadline) =>
        vaultCall("deposit", [
          market.key,
          payIsCurrency0 ? wei : 0n,
          payIsCurrency0 ? 0n : wei,
          plan.zeroForOne,
          swapWei,
          plan.tickAfter - DEPOSIT_TOLERANCE_TICKS,
          plan.tickAfter + DEPOSIT_TOLERANCE_TICKS,
          // No fewer than 98% of the shares shown.
          toUnits(expectedShares * 0.98),
          deadline,
        ]),
      "Deposited into the vault. Anything that did not fit was returned to your wallet.",
    );
    if (ok) setAmount("");
  };

  let action: { label: string; onClick?: () => void; disabled: boolean };
  if (busy) action = { label: busy, disabled: true };
  else if (info.depositsPaused) action = { label: "Deposits are paused", disabled: true };
  else if (stuck) action = { label: "Waiting for a rebalance", disabled: true };
  else if (!plan || balance === undefined || allowance === undefined) action = { label: "Enter an amount", disabled: true };
  else if (!(expectedShares > 0)) action = { label: "Amount too small", disabled: true };
  else if (balance < wei) action = { label: `Not enough ${symbol}`, disabled: true };
  else if (allowance < wei)
    action = {
      label: `Approve ${symbol}`,
      disabled: false,
      onClick: () => run("Approving…", { address: token, abi: erc20Abi as Abi, functionName: "approve", args: [vaultAddress!, wei] }, `${symbol} approved for the vault.`),
    };
  else action = { label: "Deposit into the vault", disabled: false, onClick: deposit };

  const other = payWith === "quote" ? market.base : market.quote;
  return (
    <>
      <label className="select-field">
        <span className="muted small">Market</span>
        <select value={market.id} onChange={(e) => setChosen(e.target.value)}>
          {vaults.map(({ market: m }) => (
            <option key={m.id} value={m.id}>
              {m.base}/{m.quote} · {m.name}
            </option>
          ))}
        </select>
      </label>

      <div>
        <span className="muted small">Deposit with one token</span>
        <div className="tabs" role="tablist">
          {(["quote", "base"] as const).map((side) => (
            <button
              key={side}
              role="tab"
              aria-selected={payWith === side}
              className={payWith === side ? "tab active" : "tab"}
              onClick={() => {
                setPayWith(side);
                setAmount("");
              }}
            >
              {side === "quote" ? market.quote : market.base}
            </button>
          ))}
        </div>
      </div>

      <label className="field">
        <span className="field-top">
          <span>{symbol} amount</span>
          <span className="muted">Balance: {balance === undefined ? "–" : formatAmount(fromUnits(balance, decimals))}</span>
        </span>
        <span className="field-input">
          <input inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))} aria-label={`${symbol} amount`} />
          <span className="token">{symbol}</span>
        </span>
      </label>

      <dl className="rows">
        <div>
          <dt>Swapped to {other} first</dt>
          <dd>
            {plan ? `${formatAmount(fromUnits(swapWei, decimals), 4)} ${symbol}` : "–"}
            {plan && swapWei > 0n && fee !== undefined ? ` · fee ${formatFee(fee)}` : ""}
          </dd>
        </div>
        <div>
          <dt>Price impact of that swap</dt>
          <dd>{plan ? `${(impact * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%` : "–"}</dd>
        </div>
        <div>
          <dt>Vault&apos;s price range</dt>
          <dd>{rangeText(market, info)}</dd>
        </div>
        <div>
          <dt>You earn</dt>
          <dd>{GOV_SYMBOL} emissions; swap fees go to voters</dd>
        </div>
      </dl>

      {!inRange && !stuck && <p className="notice">The price is outside this vault&apos;s range right now. It earns nothing until the range has been moved back over the price.</p>}
      {impact > 0.01 && <p className="notice bad">This deposit is large for the pool: its own swap moves the price by more than 1%. A smaller amount loses less.</p>}

      <button className="button wide" disabled={action.disabled} onClick={action.onClick}>
        {action.label}
      </button>
      <p className="muted small note">
        The vault keeps one staked price range per market and moves it when the price leaves it. Moving costs a swap fee, paid by the vault. You can withdraw at any time.
      </p>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </>
  );
}
