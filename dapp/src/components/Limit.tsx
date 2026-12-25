"use client";

import { useState } from "react";
import { parseUnits, type Abi } from "viem";
import { useConnection, useReadContract, useReadContracts } from "wagmi";
import { erc20Abi, findMarketByKey, formatAmount, fromUnits, priceAtTick, type Market } from "@/lib/dex";
import { limitOrdersAbi, limitOrdersAddress, orderRange, type OrderView, type Side } from "@/lib/limit";
import type { MarketState } from "@/lib/useMarketState";
import { useMounted } from "@/lib/useMounted";
import { useTx, type Call } from "@/lib/useTx";
import { SwapPanel } from "./SwapPanel";
import { TokenIcon } from "./TokenIcon";
import { pollInterval } from "@/lib/relay";

type Owner = `0x${string}`;

const ordersCall = (functionName: string, args: readonly unknown[]): Call => ({
  address: limitOrdersAddress!,
  abi: limitOrdersAbi as Abi,
  functionName,
  args,
});

/** Offsets from the current price offered as shortcuts, in percent. */
const SHORTCUTS = [1, 2, 5, 10];
const trim = (value: number) => String(Number(value.toPrecision(6)));

function useOwner(): Owner | undefined {
  const mounted = useMounted();
  const connection = useConnection();
  return mounted && connection.isConnected ? connection.address : undefined;
}

/** A wallet's open limit orders, refreshed every few seconds. */
function useOrders(owner: Owner | undefined): OrderView[] | undefined {
  const { data } = useReadContract({
    address: limitOrdersAddress!,
    abi: limitOrdersAbi,
    functionName: "ordersOf",
    args: [owner!],
    query: { enabled: !!owner && !!limitOrdersAddress, refetchInterval: pollInterval },
  });
  return data as OrderView[] | undefined;
}

/** Swapping now or placing a limit order, on one panel. Just the swap where there is no limit-order contract. */
export function TradePanel({ market, state }: { market: Market; state: MarketState }) {
  const [mode, setMode] = useState<"swap" | "limit">("swap");
  if (!limitOrdersAddress) return <SwapPanel market={market} state={state} />;
  return (
    <div className="stack trade">
      <div className="tabs trade-mode" role="tablist" aria-label="Order type">
        <button role="tab" aria-selected={mode === "swap"} className={mode === "swap" ? "tab active" : "tab"} onClick={() => setMode("swap")}>
          Swap
        </button>
        <button role="tab" aria-selected={mode === "limit"} className={mode === "limit" ? "tab active" : "tab"} onClick={() => setMode("limit")}>
          Limit
        </button>
      </div>
      {mode === "swap" ? <SwapPanel market={market} state={state} /> : <LimitPanel market={market} state={state} />}
      <OpenOrders market={market} />
    </div>
  );
}

function LimitPanel({ market, state }: { market: Market; state: MarketState }) {
  const owner = useOwner();
  const [side, setSide] = useState<Side>("buy");
  const [priceText, setPriceText] = useState("");
  const [amount, setAmount] = useState("");
  const { busy, message, run } = useTx();

  const buying = side === "buy";
  // A buy pays the quote token; a sell pays the base token.
  const tokenIn = buying ? market.quoteToken : market.baseToken;
  const symbolIn = buying ? market.quote : market.base;
  const symbolOut = buying ? market.base : market.quote;
  const decimalsIn = buying ? market.quoteDecimals : market.baseDecimals;

  const { data: wallet } = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [owner!] },
      { address: tokenIn, abi: erc20Abi, functionName: "allowance", args: [owner!, limitOrdersAddress!] },
    ],
    query: { enabled: !!owner, refetchInterval: pollInterval },
  });

  const price = Number(priceText.replace(",", "."));
  const range = state.tick === undefined ? undefined : orderRange(side, price, market, market.key.tickSpacing, state.tick);
  let wei = 0n;
  try {
    wei = amount ? parseUnits(amount.replace(",", "."), decimalsIn) : 0n;
  } catch {}
  const paying = fromUnits(wei, decimalsIn);
  const receive = range && wei > 0n ? (buying ? paying / range.averagePrice : paying * range.averagePrice) : undefined;
  const away = range && state.price ? (range.averagePrice / state.price - 1) * 100 : undefined;

  const place = async () => {
    if (!range) return;
    const ok = await run(
      "Placing the order…",
      (deadline) => ordersCall("place", [market.key, range.tickLower, range.zeroForOne, wei, deadline]),
      "Order placed. It is filled once the price has moved all the way through its range.",
    );
    if (ok) setAmount("");
  };

  let action: { label: string; onClick?: () => void; disabled: boolean };
  if (!owner) action = { label: "Connect a wallet", disabled: true };
  else if (busy) action = { label: busy, disabled: true };
  else if (!range) action = { label: "Enter a price", disabled: true };
  else if (!range.placeable) action = { label: buying ? "Price is at or above the market: swap instead" : "Price is at or below the market: swap instead", disabled: true };
  else if (wei === 0n || !wallet) action = { label: "Enter an amount", disabled: true };
  else if (wallet[0] < wei) action = { label: `Not enough ${symbolIn}`, disabled: true };
  else if (wallet[1] < wei)
    action = {
      label: `Approve ${symbolIn}`,
      disabled: false,
      onClick: () => run("Approving…", { address: tokenIn, abi: erc20Abi as Abi, functionName: "approve", args: [limitOrdersAddress!, wei] }, `${symbolIn} approved for limit orders.`),
    };
  else action = { label: buying ? `Place buy order` : `Place sell order`, disabled: false, onClick: place };

  return (
    <section className="card swap">
      <div className="tabs" role="tablist">
        {(["buy", "sell"] as const).map((s) => (
          <button
            key={s}
            role="tab"
            aria-selected={side === s}
            className={side === s ? "tab active" : "tab"}
            onClick={() => {
              setSide(s);
              setPriceText("");
              setAmount("");
            }}
          >
            {s === "buy" ? "Buy" : "Sell"} {market.base}
          </button>
        ))}
      </div>

      <div className="field">
        <span className="field-top">
          <span>{buying ? "Buy when the price falls to" : "Sell when the price rises to"}</span>
          <span className="muted">Now: {formatAmount(state.price)}</span>
        </span>
        <span className="field-input">
          <input inputMode="decimal" placeholder="0" value={priceText} onChange={(e) => setPriceText(e.target.value.replace(/[^0-9.,]/g, ""))} aria-label={`Limit price in ${market.quote}`} />
          <span className="token">{market.quote}</span>
        </span>
      </div>
      <div className="tabs four" role="group" aria-label="Price shortcuts">
        {SHORTCUTS.map((percent) => (
          <button key={percent} className="tab" disabled={!state.price} onClick={() => state.price && setPriceText(trim(state.price * (1 + (buying ? -percent : percent) / 100)))}>
            {buying ? "−" : "+"}
            {percent}%
          </button>
        ))}
      </div>

      <div className="field">
        <span className="field-top">
          <span>You pay</span>
          <span className="muted">
            Balance: {wallet ? formatAmount(fromUnits(wallet[0], decimalsIn)) : "–"} {symbolIn}
          </span>
        </span>
        <span className="field-input">
          <input inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))} aria-label={`${symbolIn} amount`} />
          <span className="token">{symbolIn}</span>
        </span>
      </div>

      <dl className="rows">
        <div>
          <dt>Trades between</dt>
          <dd>{range ? `${formatAmount(range.startPrice)} – ${formatAmount(range.endPrice)} ${market.quote}` : "–"}</dd>
        </div>
        <div>
          <dt>Average price</dt>
          <dd>
            {range ? `${formatAmount(range.averagePrice)} ${market.quote}` : "–"}
            {range && away !== undefined ? ` · ${away >= 0 ? "+" : "−"}${Math.abs(away).toLocaleString("en-US", { maximumFractionDigits: 2 })}% from now` : ""}
          </dd>
        </div>
        <div>
          <dt>You receive about</dt>
          <dd>{receive === undefined ? "–" : `${formatAmount(receive, 6)} ${symbolOut} + swap fees earned`}</dd>
        </div>
      </dl>

      <button className="button wide" disabled={action.disabled} onClick={action.onClick}>
        {action.label}
      </button>
      <p className="muted small note">
        A limit order is liquidity in one narrow price range. It trades as the price moves through that range and is paid out once the price is all the way through. If the price turns
        back first, the order turns back too. No fill is guaranteed; you can cancel at any time.
      </p>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

function OrderRow({ order, market, owner, showMarket }: { order: OrderView; market: Market; owner: Owner; showMarket: boolean }) {
  const { busy, message, run } = useTx();
  // Selling currency0 is selling the base token exactly when the base token is currency0.
  const selling = order.zeroForOne === market.baseIsCurrency0;
  const start = priceAtTick(order.zeroForOne ? order.tickLower : order.tickUpper, market);
  const end = priceAtTick(order.zeroForOne ? order.tickUpper : order.tickLower, market);
  const base = fromUnits(market.baseIsCurrency0 ? order.amount0 : order.amount1, market.baseDecimals);
  const quote = fromUnits(market.baseIsCurrency0 ? order.amount1 : order.amount0, market.quoteDecimals);
  // What the order started as is what it is selling.
  const untouched = selling ? quote === 0 : base === 0;
  const status = order.fillable ? { label: "Ready to pay out", tone: "calm" } : untouched ? { label: "Waiting", tone: "warn" } : { label: "Trading", tone: "calm" };

  return (
    <li className="order">
      <div className="order-head">
        <span className="with-icon">
          {showMarket && <TokenIcon symbol={market.base} size={20} />}
          <strong>
            {selling ? "Sell" : "Buy"} {market.base}
          </strong>
          <span className="muted">
            {formatAmount(start)} – {formatAmount(end)} {market.quote}
          </span>
        </span>
        <span className={`status ${status.tone}`}>{status.label}</span>
      </div>
      <div className="order-foot">
        <span className="muted small">
          Holds {formatAmount(base, 6)} {market.base} + {formatAmount(quote)} {market.quote}
        </span>
        <span className="actions">
          {order.fillable && (
            <button className="button small" disabled={!!busy} onClick={() => run("Collecting…", ordersCall("fill", [[order.id], 1n]), "Order filled and paid to your wallet.")}>
              Collect
            </button>
          )}
          <button className="button ghost small" disabled={!!busy} onClick={() => run("Cancelling…", ordersCall("cancel", [order.id, owner]), "Order cancelled; what it held is back in your wallet.")}>
            {busy ?? "Cancel"}
          </button>
        </span>
      </div>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </li>
  );
}

/** The connected wallet's open limit orders: for one market, or for all of them. Renders nothing when there are none. */
export function OpenOrders({ market }: { market?: Market }) {
  const owner = useOwner();
  const orders = useOrders(owner);
  if (!owner || !orders) return null;
  const rows = orders
    .map((order) => ({ order, market: findMarketByKey(order.key) }))
    .filter((row): row is { order: OrderView; market: Market } => !!row.market && (!market || row.market.id === market.id));
  if (rows.length === 0) return null;
  return (
    <section className="card panel">
      <div className="card-head">
        <h2>Open limit orders</h2>
        <span className="muted small">{rows.length}</span>
      </div>
      <ul className="orders">
        {rows.map((row) => (
          <OrderRow key={String(row.order.id)} order={row.order} market={row.market} owner={owner} showMarket={!market} />
        ))}
      </ul>
    </section>
  );
}
