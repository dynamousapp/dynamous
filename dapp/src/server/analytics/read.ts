import "server-only";
import { ADDRESS_PATTERN, amountsForLiquidity, catalogue, findMarket, fromUnits, priceFromSqrt, type Market } from "@/lib/dex";
import { CHAIN, communityMarkets, marketOfPool, sync, type SyncStatus } from "./indexer";
import { SPANS, analyticsStore, type Candle } from "./store";

const DAY = 86_400;
/** How many candles a chart request returns at most. */
const CANDLES = 240;
/** Days of history on the analytics page. */
const DAYS = 30;

/** How many community markets the overview lists. */
const COMMUNITY_SHOWN = 50;

export type ChartCandle = { t: number; o: number; h: number; l: number; c: number; v: number };
export type Sync = { block: number; behind: number; time: number; origin: string; locating: boolean } | null;

const progress = (status: SyncStatus | null): Sync => status && { block: status.block, behind: Math.max(status.latest - status.block, 0), time: status.time, origin: status.origin, locating: status.locating };
/** "Now" is the indexed chain's clock, which on a test network can be far from the wall clock. */
const now = (status: SyncStatus | null) => (status?.time ? status.time : Math.floor(Date.now() / 1000));

export const isSpan = (value: number): value is (typeof SPANS)[number] => (SPANS as readonly number[]).includes(value);

/** Candles of one market, oldest first. null when the server keeps no analytics. */
export async function marketCandles(market: Market, span: number): Promise<{ candles: ChartCandle[]; sync: Sync; now: number } | null> {
  const store = analyticsStore();
  if (!store) return null;
  const status = await sync();
  const end = now(status);
  const rows = await store.candles(CHAIN, span, Math.floor(end / span) * span - span * (CANDLES - 1), market.id.toLowerCase());
  return { candles: rows.map((r) => ({ t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.volume })), sync: progress(status), now: end };
}

export type MarketStats = {
  base: string;
  name: string;
  category: string;
  price?: number;
  /** Price change over the last 24 hours, as a fraction. Absent without a trade in that time. */
  change24h?: number;
  volume24h: number;
  fees24h: number;
  swaps24h: number;
  /** Value of the pool's liquidity in the quote token. */
  tvl: number;
};

/** A community market's figures. Nobody checked the token, so its own side of the pool is given no value. */
export type CommunityStats = Omit<MarketStats, "category" | "tvl"> & {
  token: string;
  /** Quote tokens in the pool. */
  quoteLiquidity: number;
};

export type Overview = {
  quote: string;
  totals: { tvl: number; volume24h: number; fees24h: number; swaps24h: number; volume30d: number; fees30d: number };
  /** One entry per day, oldest first, with no gaps. */
  daily: { t: number; volume: number; fees: number }[];
  markets: MarketStats[];
  /** Community markets with a pool the index has seen, busiest first. Not part of the totals. */
  community: CommunityStats[];
  sync: Sync;
  now: number;
};

export async function overview(): Promise<Overview | null> {
  const store = analyticsStore();
  if (!store) return null;
  const status = await sync();
  const end = now(status);
  const firstDay = Math.floor(end / DAY) * DAY - DAY * (DAYS - 1);
  const [hours, days, pools, ranges] = await Promise.all([
    store.candles(CHAIN, 3600, Math.floor((end - DAY) / 3600) * 3600),
    store.candles(CHAIN, DAY, firstDay),
    store.pools(CHAIN),
    store.ranges(CHAIN),
  ]);

  const stats = new Map<string, MarketStats>();
  for (const market of catalogue) {
    if (!market.opened) continue;
    stats.set(market.id.toLowerCase(), { base: market.base, name: market.name, category: market.category, volume24h: 0, fees24h: 0, swaps24h: 0, tvl: 0 });
  }
  // Community markets are counted the same way but kept apart: anyone can list a token, trade it
  // with themselves and price it as they like, so none of it may reach the totals.
  const communityIds = new Set<string>();
  for (const market of await communityMarkets().catch(() => [])) {
    const id = market.id.toLowerCase();
    communityIds.add(id);
    stats.set(id, { base: market.base, name: market.name, category: market.category, volume24h: 0, fees24h: 0, swaps24h: 0, tvl: 0 });
  }
  const byId = { get: marketOfPool };

  const sqrt = new Map<string, bigint>();
  for (const pool of pools) {
    const market = byId.get(pool.pool);
    const entry = stats.get(pool.pool);
    if (!market || !entry) continue;
    sqrt.set(pool.pool, BigInt(pool.sqrtPrice));
    entry.price = priceFromSqrt(BigInt(pool.sqrtPrice), market);
  }

  const first = new Map<string, Candle>();
  for (const candle of hours) {
    const entry = stats.get(candle.pool);
    if (!entry) continue;
    if (!first.has(candle.pool)) first.set(candle.pool, candle);
    entry.volume24h += candle.volume;
    entry.fees24h += candle.fees;
    entry.swaps24h += candle.swaps;
  }
  for (const [pool, candle] of first) {
    const entry = stats.get(pool)!;
    if (entry.price && candle.o > 0) entry.change24h = entry.price / candle.o - 1;
  }

  for (const range of ranges) {
    const market = byId.get(range.pool);
    const entry = stats.get(range.pool);
    const price = sqrt.get(range.pool);
    if (!market || !entry || !price || entry.price === undefined) continue;
    const { amount0, amount1 } = amountsForLiquidity(price, range.lower, range.upper, Number(range.liquidity));
    const [base, quote] = market.baseIsCurrency0 ? [amount0, amount1] : [amount1, amount0];
    entry.tvl += (market.community ? 0 : fromUnits(base, market.baseDecimals) * entry.price) + fromUnits(quote, market.quoteDecimals);
  }

  const daily = Array.from({ length: DAYS }, (_, i) => ({ t: firstDay + i * DAY, volume: 0, fees: 0 }));
  for (const candle of days) {
    const slot = daily[(candle.t - firstDay) / DAY];
    if (!slot || !stats.has(candle.pool) || communityIds.has(candle.pool)) continue;
    slot.volume += candle.volume;
    slot.fees += candle.fees;
  }

  const busiest = (a: MarketStats, b: MarketStats) => b.volume24h - a.volume24h || b.tvl - a.tvl || a.base.localeCompare(b.base);
  const markets = [...stats].filter(([id]) => !communityIds.has(id)).map(([, entry]) => entry).sort(busiest);
  const community = [...stats]
    .filter(([id, entry]) => communityIds.has(id) && entry.price !== undefined)
    .sort((a, b) => busiest(a[1], b[1]))
    .slice(0, COMMUNITY_SHOWN)
    .map(([id, entry]): CommunityStats => ({
      token: marketOfPool(id)!.baseToken.toLowerCase(),
      base: entry.base,
      name: entry.name,
      price: entry.price,
      change24h: entry.change24h,
      volume24h: entry.volume24h,
      fees24h: entry.fees24h,
      swaps24h: entry.swaps24h,
      quoteLiquidity: entry.tvl,
    }));
  const total = (pick: (m: MarketStats) => number) => markets.reduce((sum, m) => sum + pick(m), 0);
  return {
    quote: catalogue[0]?.quote ?? "",
    totals: {
      tvl: total((m) => m.tvl),
      volume24h: total((m) => m.volume24h),
      fees24h: total((m) => m.fees24h),
      swaps24h: total((m) => m.swaps24h),
      volume30d: daily.reduce((sum, d) => sum + d.volume, 0),
      fees30d: daily.reduce((sum, d) => sum + d.fees, 0),
    },
    daily,
    markets,
    community,
    sync: progress(status),
    now: end,
  };
}

/**
 * The market a chart is asked for: a catalogue market by its symbol, or a community market by its
 * token's address.
 */
export async function chartMarket(ref: string): Promise<Market | undefined> {
  if (!ADDRESS_PATTERN.test(ref)) return findMarket(ref);
  return (await communityMarkets()).find((market) => market.baseToken.toLowerCase() === ref.toLowerCase());
}
