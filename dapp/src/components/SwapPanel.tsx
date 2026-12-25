"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { formatUnits, parseUnits } from "viem";
import { useConfig, useConnection, usePublicClient, useReadContract, useReadContracts, useSimulateContract, useWriteContract } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";
import { IS_LOCAL, addresses, erc20Abi, formatAmount, formatFee, markets, swapRouterAbi, type Market } from "@/lib/dex";
import { useMarketState, type MarketState } from "@/lib/useMarketState";
import { chainNow } from "@/lib/chainTime";
import { useMounted } from "@/lib/useMounted";
import { autoSlippage, type SlippageMode } from "@/lib/profile";
import { SlippagePicker } from "./SlippagePicker";
import { useProfile } from "@/lib/useProfile";
import { TokenIcon } from "@/components/TokenIcon";
import { pollInterval } from "@/lib/relay";

/** How long a signed swap stays valid. */
const DEADLINE_SECONDS = 600;

function toBigInt(value: string, decimals: number): bigint {
  try {
    return value ? parseUnits(value.replace(",", "."), decimals) : 0n;
  } catch {
    return 0n;
  }
}

/** One pool on a swap's route: sell `tokenIn` in `market`'s pool. */
const hop = (market: Market, tokenIn: string) => ({
  key: market.key,
  zeroForOne: tokenIn.toLowerCase() === market.key.currency0.toLowerCase(),
});

const sum = (a?: number, b?: number) => (a === undefined || b === undefined ? undefined : a + b);

/** The token beside an amount. With `options` it is a menu for choosing another token. */
function TokenChip({
  symbol,
  options,
  onPick,
  label,
}: {
  symbol: string;
  options?: string[];
  onPick?: (symbol: string) => void;
  label?: string;
}) {
  if (!options || options.length < 2) {
    return (
      <span className="token with-icon">
        <TokenIcon symbol={symbol} size={20} />
        {symbol}
      </span>
    );
  }
  return (
    <span className="token with-icon token-pick">
      <TokenIcon symbol={symbol} size={20} />
      <select value={symbol} onChange={(e) => onPick?.(e.target.value)} aria-label={label}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </span>
  );
}

export function SwapPanel({ market, state }: { market: Market; state: MarketState }) {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  // The profile sets the starting tolerance; a choice made here holds for this visit to the page.
  const { profile } = useProfile();
  const [picked, setPicked] = useState<{ mode: SlippageMode; value: number } | null>(null);
  const slippageMode = picked?.mode ?? profile.slippageMode;
  const fixedSlippage = picked?.value ?? profile.slippage;
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const mounted = useMounted();
  const connection = useConnection();
  const address = mounted ? connection.address : undefined;
  const isConnected = mounted && connection.isConnected;
  const config = useConfig();
  const queryClient = useQueryClient();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  // The other side of the swap is the quote token unless another asset is chosen. That asset is
  // reached through its own pool against the same quote token, so the swap crosses two pools.
  const [via, setVia] = useState("");
  // Only routers that can chain pools have this constant; the first router did not.
  const { data: maxHops } = useReadContract({
    address: addresses.swapRouter,
    abi: swapRouterAbi,
    functionName: "MAX_HOPS",
    query: { staleTime: Infinity, retry: false },
  });
  const others =
    maxHops !== undefined && maxHops >= 2n
      ? markets.filter((m) => m.base !== market.base && m.quoteToken.toLowerCase() === market.quoteToken.toLowerCase())
      : [];
  const other = others.find((m) => m.base === via);
  const otherState = useMarketState(other ?? market);
  const choices = [market.quote, ...others.map((m) => m.base).sort((a, b) => a.localeCompare(b))];

  const buying = side === "buy";
  const base = { token: market.baseToken, symbol: market.base, decimals: market.baseDecimals };
  const far = other
    ? { token: other.baseToken, symbol: other.base, decimals: other.baseDecimals }
    : { token: market.quoteToken, symbol: market.quote, decimals: market.quoteDecimals };
  const { token: tokenIn, symbol: symbolIn, decimals: decimalsIn } = buying ? far : base;
  const { token: tokenOut, symbol: symbolOut, decimals: decimalsOut } = buying ? base : far;
  const zeroForOne = tokenIn.toLowerCase() === market.key.currency0.toLowerCase();
  const path = !other
    ? [hop(market, tokenIn)]
    : buying
      ? [hop(other, other.baseToken), hop(market, market.quoteToken)]
      : [hop(market, market.baseToken), hop(other, market.quoteToken)];
  const amountIn = toBigInt(amount, decimalsIn);
  const feeHere = buying ? state.feeBuy : state.feeSell;
  // In the other asset's pool the swap goes the opposite way: it is sold to buy, bought to sell.
  const feeThere = other ? (buying ? otherState.feeSell : otherState.feeBuy) : undefined;
  const fee = other ? sum(feeHere, feeThere) : feeHere;
  const auto = autoSlippage(fee, other ? sum(state.band?.baseFee, otherState.band?.baseFee) : state.band?.baseFee);
  // Price of the base asset in the token on the other side.
  const spot = !other ? state.price : state.price && otherState.price ? state.price / otherState.price : undefined;
  const slippage = slippageMode === "auto" ? auto : fixedSlippage;

  const { data: wallet } = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [address!] },
      { address: tokenOut, abi: erc20Abi, functionName: "balanceOf", args: [address!] },
      { address: tokenIn, abi: erc20Abi, functionName: "allowance", args: [address!, addresses.swapRouter] },
    ],
    query: { enabled: !!address, refetchInterval: pollInterval },
  });
  const balanceIn = wallet?.[0];
  const balanceOut = wallet?.[1];
  const allowance = wallet?.[2];

  const enough = balanceIn !== undefined && amountIn > 0n && balanceIn >= amountIn;
  const approved = allowance !== undefined && allowance >= amountIn;

  // One pool goes through the call every router has; two pools need the chained call.
  const swapCall = (amountOutMin: bigint, deadline: bigint) => {
    const single = {
      address: addresses.swapRouter,
      abi: swapRouterAbi,
      functionName: "exactInputSingle",
      args: [{ key: market.key, zeroForOne, amountIn, amountOutMin, recipient: address!, deadline }],
    } as const;
    if (!other) return single;
    const chained = {
      address: addresses.swapRouter,
      abi: swapRouterAbi,
      functionName: "exactInput",
      args: [{ path, amountIn, amountOutMin, recipient: address!, deadline }],
    } as const;
    // Both calls return the same pair of amounts, so callers can treat them as one type.
    return chained as unknown as typeof single;
  };

  // The simulation gives the exact output, including the dynamic fee and price impact. It runs
  // without a minimum or a deadline; the real swap gets both.
  const simulation = useSimulateContract({
    ...swapCall(0n, 2n ** 64n),
    account: address,
    query: { enabled: isConnected && enough && approved },
  });
  const amountOut = simulation.data?.result[1];
  const amountOutMin = amountOut === undefined ? undefined : (amountOut * BigInt(10_000 - slippage)) / 10_000n;
  const outNumber = amountOut === undefined ? undefined : Number(formatUnits(amountOut, decimalsOut));
  const inNumber = Number(formatUnits(amountIn, decimalsIn));
  const executionPrice =
    outNumber && inNumber ? (side === "buy" ? inNumber / outNumber : outNumber / inNumber) : undefined;
  const impact =
    executionPrice && spot ? Math.abs(executionPrice / spot - 1) * 100 - (fee ?? 0) / 10_000 : undefined;

  async function run(label: string, send: () => Promise<`0x${string}`>, done: string) {
    setBusy(label);
    setMessage(null);
    try {
      const hash = await send();
      const receipt = await waitForTransactionReceipt(config, { hash });
      await queryClient.invalidateQueries();
      if (receipt.status !== "success") throw new Error("The transaction was mined but reverted.");
      setMessage({ ok: true, text: done });
    } catch (error) {
      const text = error instanceof Error ? error.message.split("\n")[0] : "Transaction failed";
      setMessage({ ok: false, text });
    } finally {
      setBusy(null);
    }
  }

  const feeText = other ? `${formatFee(buying ? feeThere : feeHere)} + ${formatFee(buying ? feeHere : feeThere)}` : formatFee(fee);

  const approve = () =>
    run(
      "Approving…",
      () =>
        writeContractAsync({
          address: tokenIn,
          abi: erc20Abi,
          functionName: "approve",
          args: [addresses.swapRouter, amountIn],
        }),
      `${symbolIn} approved for the router.`,
    );

  const swap = () =>
    run(
      "Swapping…",
      async () => {
        // The deadline follows chain time, which on a local network can differ from the wall clock.
        const now = await chainNow(publicClient!);
        const call = swapCall(amountOutMin!, now + BigInt(DEADLINE_SECONDS));
        // The hook's gas use depends on block time, so the estimate gets a 30% margin to avoid running out.
        const estimate = await publicClient!.estimateContractGas({ ...call, account: address });
        return writeContractAsync({ ...call, gas: (estimate * 13n) / 10n });
      },
      other ? `Swap completed through ${market.quote}, at ${feeText} in fees.` : `Swap completed at a ${formatFee(fee)} fee.`,
    ).then(() => setAmount(""));

  const faucet = () =>
    run(
      "Minting…",
      () => writeContractAsync({ address: tokenIn, abi: erc20Abi, functionName: "mint", args: [address!, parseUnits("10000", decimalsIn)] }),
      `10,000 test ${symbolIn} added to your wallet.`,
    );

  const pick = (symbol: string) => {
    setVia(symbol === market.quote ? "" : symbol);
    setAmount("");
  };

  let action: { label: string; onClick?: () => void; disabled: boolean };
  if (!isConnected) action = { label: "Connect a wallet first", disabled: true };
  else if (busy) action = { label: busy, disabled: true };
  else if (amountIn === 0n) action = { label: "Enter an amount", disabled: true };
  else if (!enough) action = { label: `Not enough ${symbolIn}`, disabled: true };
  else if (!approved) action = { label: `Approve ${symbolIn}`, onClick: approve, disabled: false };
  else if (simulation.isError) action = { label: "Swap cannot be simulated", disabled: true };
  else action = { label: side === "buy" ? `Buy ${market.base}` : `Sell ${market.base}`, onClick: swap, disabled: !amountOut };

  return (
    <section className="card swap">
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={side === "buy"} className={side === "buy" ? "tab active" : "tab"} onClick={() => setSide("buy")}>
          Buy {market.base}
        </button>
        <button role="tab" aria-selected={side === "sell"} className={side === "sell" ? "tab active" : "tab"} onClick={() => setSide("sell")}>
          Sell {market.base}
        </button>
      </div>

      <div className="field">
        <span className="field-top">
          <span>You pay</span>
          <span className="muted">
            Balance: {balanceIn === undefined ? "–" : formatAmount(Number(formatUnits(balanceIn, decimalsIn)))} {symbolIn}
          </span>
        </span>
        <span className="field-input">
          <input
            inputMode="decimal"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))}
            aria-label={`${symbolIn} amount`}
          />
          <TokenChip symbol={symbolIn} options={buying ? choices : undefined} onPick={pick} label="Token to pay with" />
        </span>
      </div>

      <div className="field readonly">
        <span className="field-top">
          <span>You receive</span>
          <span className="muted">
            Balance: {balanceOut === undefined ? "–" : formatAmount(Number(formatUnits(balanceOut, decimalsOut)))} {symbolOut}
          </span>
        </span>
        <span className="field-input">
          <output>{simulation.isFetching ? "…" : formatAmount(outNumber, 6)}</output>
          <TokenChip symbol={symbolOut} options={buying ? undefined : choices} onPick={pick} label="Token to receive" />
        </span>
      </div>

      <dl className="rows">
        {other && (
          <div>
            <dt>Route</dt>
            <dd>
              {symbolIn} → {market.quote} → {symbolOut}
            </dd>
          </div>
        )}
        <div>
          <dt>{other ? "Current swap fees" : "Current swap fee"}</dt>
          <dd className="fee">{feeText}</dd>
        </div>
        <div>
          <dt>Execution price</dt>
          <dd>{executionPrice ? `${formatAmount(executionPrice)} ${far.symbol}` : "–"}</dd>
        </div>
        <div>
          <dt>Price impact</dt>
          <dd>{impact === undefined ? "–" : `${Math.max(impact, 0).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`}</dd>
        </div>
        <div>
          <dt>Minimum received</dt>
          <dd>
            {amountOutMin === undefined ? "–" : `${formatAmount(Number(formatUnits(amountOutMin, decimalsOut)), 6)} ${symbolOut}`}
          </dd>
        </div>
      </dl>

      <div>
        <span className="muted small">Slippage tolerance</span>
        <SlippagePicker mode={slippageMode} value={fixedSlippage} auto={auto} onChange={(mode, value) => setPicked({ mode, value })} />
      </div>

      <button className="button wide" disabled={action.disabled} onClick={action.onClick}>
        {action.label}
      </button>
      {isConnected && IS_LOCAL && (
        <button className="button ghost wide" disabled={!!busy} onClick={faucet}>
          Get 10,000 test {symbolIn}
        </button>
      )}
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
      <p className="muted small">
        The swap reverts if it would pay out less than the minimum shown, or if it is not mined within 10 minutes.
      </p>
    </section>
  );
}
