"use client";

import { useEffect, useState } from "react";
import { useBlock, useReadContracts } from "wagmi";
import { hookAbi } from "@/generated/hookAbi";
import { addresses, erc20Abi, formatAdjustment, fromUnits, priceFromSqrt, stateViewAbi, type Market } from "./dex";
import { pollInterval } from "@/lib/relay";

export type MarketState = {
  loading: boolean;
  error: boolean;
  model?: number;
  band?: { minFee: number; maxFee: number; baseFee: number; extraZeroForOne: number; extraOneForZero: number };
  feeBuy?: number;
  feeSell?: number;
  tick?: number;
  price?: number;
  depth?: number;
  session?: number;
  /** Pips the keeper is adding to (or, if negative, taking off) the model's fee right now. */
  overrideAdjustment?: number;
  overrideExpiry?: number;
  hours?: { extendedFee: number; closedFee: number; utcOffset: number; preOpen: number; regularOpen: number; regularClose: number; postClose: number };
  vol?: { feePerTick: number; decayPeriod: number; maxAccumulator: number };
  peg?: { pegTick: number; deadband: number; feePerTick: number };
  hardCap?: number;
  now: number;
};

/**
 * The chain's clock, advancing every 15 seconds. Sessions and override expiries run on chain time,
 * which on a local network can be far from the wall clock, so the gap is measured once from a block.
 * It is 0 until the component has mounted and that block has arrived. `failed` is true when the
 * block could not be read at all: the network cannot be reached from here.
 */
function useNow(): { now: number; failed: boolean } {
  const [wall, setWall] = useState(0);
  useEffect(() => {
    const tick = () => setWall(Math.floor(Date.now() / 15_000) * 15);
    tick();
    const timer = setInterval(tick, 15_000);
    return () => clearInterval(timer);
  }, []);
  const block = useBlock({ query: { staleTime: Infinity } });
  if (wall === 0 || !block.data) return { now: 0, failed: block.isError };
  const offset = Number(block.data.timestamp) - Math.floor(block.dataUpdatedAt / 1000);
  // A few seconds of drift is just block time; only a real gap is applied.
  return { now: Math.abs(offset) > 60 ? wall + Math.floor(offset / 15) * 15 : wall, failed: false };
}

export function useMarketState(market: Market): MarketState {
  const { now, failed } = useNow();
  const hook = { address: addresses.hook, abi: hookAbi } as const;
  const view = { address: addresses.stateView, abi: stateViewAbi } as const;
  // Buying the base token means swapping the quote token for it.
  const buyZeroForOne = !market.baseIsCurrency0;

  const { data, isLoading, isError } = useReadContracts({
    allowFailure: true,
    contracts: [
      { ...hook, functionName: "modelOf", args: [market.id] },
      { ...hook, functionName: "bandOf", args: [market.id] },
      { ...hook, functionName: "quoteFee", args: [market.key, buyZeroForOne] },
      { ...hook, functionName: "quoteFee", args: [market.key, !buyZeroForOne] },
      { ...view, functionName: "getSlot0", args: [market.id] },
      { address: market.baseToken, abi: erc20Abi, functionName: "balanceOf", args: [addresses.poolManager] },
      { ...hook, functionName: "overrideOf", args: [market.id] },
      { ...hook, functionName: "sessionAt", args: [market.id, BigInt(now)] },
      { ...hook, functionName: "hoursOf", args: [market.id] },
      { ...hook, functionName: "volParamsOf", args: [market.id] },
      { ...hook, functionName: "pegOf", args: [market.id] },
      { ...hook, functionName: "HARD_CAP" },
    ],
    query: { enabled: now > 0, refetchInterval: pollInterval },
  });

  // Without a block there is no clock and nothing is read: say so instead of loading for ever.
  if (!data) return { loading: !failed && !isError && (isLoading || now === 0), error: isError || failed, now };

  const ok = <T,>(i: number) => (data[i]?.status === "success" ? (data[i].result as T) : undefined);
  const band = ok<readonly [number, number, number, number, number]>(1);
  const slot0 = ok<readonly [bigint, number, number, number]>(4);
  const depth = ok<bigint>(5);
  const override = ok<readonly [number, number]>(6);
  const hours = ok<readonly [number, number, number, number, number, number, number]>(8);
  const vol = ok<readonly [number, number, number]>(9);
  const peg = ok<readonly [number, number, number]>(10);
  const overrideActive = override && override[1] > now;

  return {
    loading: false,
    error: data.every((d) => d.status === "failure"),
    model: ok<number>(0),
    band: band && {
      minFee: band[0],
      maxFee: band[1],
      baseFee: band[2],
      extraZeroForOne: band[3],
      extraOneForZero: band[4],
    },
    feeBuy: ok<number>(2),
    feeSell: ok<number>(3),
    tick: slot0?.[1],
    price: slot0 && priceFromSqrt(slot0[0], market),
    depth: depth === undefined ? undefined : fromUnits(depth, market.baseDecimals),
    session: ok<number>(7),
    overrideAdjustment: overrideActive ? override[0] : undefined,
    overrideExpiry: overrideActive ? override[1] : undefined,
    hours: hours && {
      extendedFee: hours[0],
      closedFee: hours[1],
      utcOffset: hours[2],
      preOpen: hours[3],
      regularOpen: hours[4],
      regularClose: hours[5],
      postClose: hours[6],
    },
    vol: vol && { feePerTick: vol[0], decayPeriod: vol[1], maxAccumulator: vol[2] },
    peg: peg && { pegTick: peg[0], deadband: peg[1], feePerTick: peg[2] },
    hardCap: ok<number>(11),
    now,
  };
}

/** A one-line summary of what is currently driving the fee. */
export function statusOf(market: Market, s: MarketState): { label: string; tone: "calm" | "warn" | "hot" } {
  if (s.error) return { label: "Unavailable", tone: "hot" };
  if (s.overrideAdjustment !== undefined) return { label: `Keeper ${formatAdjustment(s.overrideAdjustment)}`, tone: "hot" };
  if (s.model === 1) {
    if (s.session === 2) return { label: "Regular session", tone: "calm" };
    if (s.session === 1) return { label: "Pre / post market", tone: "warn" };
    return { label: "Market closed", tone: "hot" };
  }
  if (s.model === 2) {
    const base = s.band?.baseFee ?? 0;
    return (s.feeBuy ?? 0) > base ? { label: "Volatility elevated", tone: "warn" } : { label: "Calm", tone: "calm" };
  }
  if (s.model === 3 && s.peg && s.tick !== undefined) {
    const distance = Math.abs(s.tick - s.peg.pegTick);
    return distance <= s.peg.deadband
      ? { label: "At peg", tone: "calm" }
      : { label: `Off peg (${distance} ticks)`, tone: "warn" };
  }
  return { label: "–", tone: "calm" };
}
