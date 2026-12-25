"use client";

import { useQuery } from "@tanstack/react-query";
import { parseAbiItem } from "viem";
import { usePublicClient } from "wagmi";
import { addresses, fromUnits, markets, priceFromSqrt, type Market } from "./dex";

/** How far back swaps are counted. Blocks, because that is what a node can be asked for. */
export const TRENDING_BLOCKS = 5_000n;
/** How many markets the list shows. */
export const TRENDING_SHOWN = 4;

const swapEvent = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);

export type Trend = {
  market: Market;
  swaps: number;
  /** Quote-token volume over the window. */
  volume: number;
  /** Price change from the first swap in the window to the last, as a fraction. */
  change: number;
  /** Fee the latest swap paid, in pips. */
  lastFee: number;
};

const abs = (value: bigint) => (value < 0n ? -value : value);

/**
 * The markets with the most swap volume over the recent blocks, read straight from the pool
 * manager's Swap events. There is no indexer behind this: it is as fresh as the node.
 */
export function useTrending() {
  const client = usePublicClient();
  return useQuery({
    queryKey: ["trending", client?.chain.id],
    enabled: !!client,
    refetchInterval: 60_000,
    retry: false,
    queryFn: async (): Promise<{ trends: Trend[]; blocks: number }> => {
      const latest = await client!.getBlockNumber();
      const fromBlock = latest > TRENDING_BLOCKS ? latest - TRENDING_BLOCKS : 0n;
      const logs = await client!.getLogs({ address: addresses.poolManager, event: swapEvent, fromBlock, toBlock: latest });

      const byId = new Map(markets.map((m) => [m.id.toLowerCase(), m]));
      const found = new Map<string, Trend & { first: number }>();
      for (const log of logs) {
        const market = log.args.id && byId.get(log.args.id.toLowerCase());
        if (!market || log.args.amount0 === undefined || log.args.amount1 === undefined || !log.args.sqrtPriceX96) continue;
        const quoteAmount = market.baseIsCurrency0 ? log.args.amount1 : log.args.amount0;
        const price = priceFromSqrt(log.args.sqrtPriceX96, market);
        const entry = found.get(market.id) ?? { market, swaps: 0, volume: 0, change: 0, lastFee: 0, first: price };
        entry.swaps += 1;
        entry.volume += fromUnits(abs(quoteAmount), market.quoteDecimals);
        entry.change = entry.first > 0 ? price / entry.first - 1 : 0;
        entry.lastFee = log.args.fee ?? 0;
        found.set(market.id, entry);
      }
      const trends = [...found.values()].sort((a, b) => b.volume - a.volume || b.swaps - a.swaps).slice(0, TRENDING_SHOWN);
      return { trends, blocks: Number(latest - fromBlock) };
    },
  });
}
