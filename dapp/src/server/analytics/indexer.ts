import "server-only";
import { createPublicClient, decodeEventLog, encodeEventTopics, fallback, http, numberToHex, parseAbi, type Hex, type PublicClient } from "viem";
import deployment from "@/generated/deployment.json";
import { addresses, catalogue, fromUnits, priceFromSqrt, type Market } from "@/lib/dex";
import { listingsAddress, listingsAbi, loadCommunity } from "@/lib/listings";
import { POINTS_PER_FEE_EARNED, POINTS_PER_FEE_PAID, type PointRow } from "@/lib/points";
import { COMMON_RPC, ownRpc } from "@/server/rpc/endpoints";
import { SPANS, analyticsStore, mergeCandle, type AnalyticsStore, type Batch, type Candle, type Cursor, type Scan } from "./store";

export const CHAIN = deployment.chainId;
const LOCAL = CHAIN === 31337;

const events = parseAbi([
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
  "event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
  "event FeesClaimed(address indexed owner, bytes32 indexed id, address to, uint256 amount0, uint256 amount1)",
]);
const SIGNATURES = (["Initialize", "ModifyLiquidity", "Swap"] as const).map((eventName) => encodeEventTopics({ abi: events, eventName })[0]);
const SWAP = SIGNATURES[2];
const FEES_CLAIMED = encodeEventTopics({ abi: events, eventName: "FeesClaimed" })[0];
/**
 * The app's own contracts that hold liquidity for other people. The fees they collect are passed
 * on to those people, so they earn no points themselves.
 */
const POOLED = new Set(
  (["vault", "limitOrders"] as const).map((name) => (deployment as Record<string, unknown>)[name]).filter((a): a is string => typeof a === "string").map((a) => a.toLowerCase()),
);

/**
 * Blocks asked for in one request, to begin with. The listed pools' events are rare next to the
 * chain's blocks, so the range doubles after every request that worked, up to `MAX_CHUNK`, and is
 * halved, down to `MIN_CHUNK`, when a node refuses it. A long history is then read in tens of
 * requests rather than thousands.
 */
const CHUNK = 2_000;
const MIN_CHUNK = 20;
const MAX_CHUNK = 500_000;
/** A node that is turning requests away says nothing about the range: asking for less would not help. */
const turnedAway = (error: unknown) => /\b429\b|rate.?limit|too many requests/i.test(error instanceof Error ? `${error.message} ${(error as { details?: string }).details ?? ""}` : String(error));
/** Blocks left unread behind the newest one, so a block the chain may still replace is not counted. */
const CONFIRMATIONS = LOCAL ? 0 : 2;
/** How far back indexing starts when neither the hook's creation nor any pool can be found. */
const FALLBACK_BLOCKS = 50_000;
/** Raise this to make every deployment read its history again from the start. */
const INDEX_VERSION = 3;
/**
 * A deployment that gains community listings reads its history again too: its index was built
 * without the community pools, and their earlier swaps would otherwise stay missing.
 */
const VERSION = INDEX_VERSION + (listingsAddress ? 1000 : 0);
/** Blocks asked for at once while looking for the first pool. Only a handful of events can match. */
const SCAN_CHUNK = 500_000;
/** The search for the first pool ends once this many blocks below the earliest one found hold none. */
const SCAN_QUIET = 3_000_000;
/** At most one catch-up per this many milliseconds in one server process. */
const THROTTLE_MS = 4_000;

export type SyncStatus = {
  block: number;
  latest: number;
  time: number;
  /** How the starting block was chosen. */
  origin: string;
  /** true while the starting block is still being looked for: nothing has been indexed yet. */
  locating: boolean;
};

type RawLog = { blockNumber: Hex; logIndex: Hex; transactionHash: Hex; topics: [Hex, ...Hex[]]; data: Hex; blockTimestamp?: Hex };
/** A log, its block's time and, for a swap, the wallet that sent the transaction. */
export type Entry = { log: RawLog; time: number; from?: string };

/**
 * Events are read from the chain's public endpoint: an endpoint of the site's own may keep only
 * the newest blocks. Everything else asks the own endpoint first and the public one when that fails.
 */
const historyClient = () => createPublicClient({ transport: http(COMMON_RPC, { batch: true, timeout: 8_000 }) }) as PublicClient;
function newClient(): PublicClient {
  const own = ownRpc();
  const common = http(COMMON_RPC, { batch: true, timeout: 8_000 });
  // A batch is kept small enough for a plan that counts every call in it against a per-second limit.
  return createPublicClient({ transport: own ? fallback([http(own, { batch: { batchSize: 20 }, timeout: 8_000, retryCount: 0 }), common]) : common }) as PublicClient;
}

/** Every pool the index follows: the catalogue's, and community pools as they are found. */
const byId = new Map<string, Market>(catalogue.map((m) => [m.id.toLowerCase(), m]));
export const marketOfPool = (pool: string) => byId.get(pool);

/** How long the list of community markets is trusted before the chain is asked again. */
const LISTINGS_FRESH_MS = 30_000;
const listings = globalThis as { __dexListings?: Record<number, { at: number; count: number; markets: Market[] }> };

/**
 * The community markets, newest last; none when the deployment has no listings contract.
 * @param fresh Ask the chain how many there are even if the list was read a moment ago. The
 *   indexer does, so that it never reads a block a pool it has not heard of traded in.
 */
export async function communityMarkets(fresh = false, client: PublicClient = newClient()): Promise<Market[]> {
  if (!listingsAddress) return [];
  const known = ((listings.__dexListings ??= {})[CHAIN] ??= { at: 0, count: -1, markets: [] });
  if (!fresh && Date.now() - known.at < LISTINGS_FRESH_MS) return known.markets;
  const count = Number(await client.readContract({ address: listingsAddress, abi: listingsAbi, functionName: "count" }));
  if (count !== known.count) {
    known.markets = (await loadCommunity(client)).map((entry) => entry.market).reverse();
    known.count = count;
  }
  for (const market of known.markets) byId.set(market.id.toLowerCase(), market);
  known.at = Date.now();
  return known.markets;
}

const abs = (value: bigint) => (value < 0n ? -value : value);

const logsBetween = (client: PublicClient, from: number, to: number, signatures: Hex[]) =>
  historyClient().request({
    method: "eth_getLogs",
    params: [{ address: addresses.poolManager, fromBlock: numberToHex(from), toBlock: numberToHex(to), topics: [signatures, [...byId.keys()] as Hex[]] }],
  }) as unknown as Promise<RawLog[]>;

/**
 * The block indexing should start at, or null while that is still being worked out.
 *
 * The hook's creation block is the exact answer, but only a node that keeps old state can give it.
 * Otherwise the listed pools' own `Initialize` events are looked for, going back from the newest
 * block; that search is saved as it goes, so it can take several requests.
 */
async function firstBlock(client: PublicClient, store: AnalyticsStore, latest: number, deadline: number): Promise<{ block: number; origin: string } | null> {
  const configured = (deployment as { startBlock?: number }).startBlock;
  if (typeof configured === "number") return { block: configured, origin: "configured" };

  let scan: Scan | null = await store.scan(CHAIN);
  if (!scan) {
    try {
      let low = 0;
      let high = latest;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const code = await client.getCode({ address: addresses.hook, blockNumber: BigInt(middle) });
        if (code && code !== "0x") high = middle;
        else low = middle + 1;
      }
      return { block: low, origin: "hook-creation" };
    } catch {
      scan = { top: latest, high: latest, earliest: null };
    }
  }

  let chunk = SCAN_CHUNK;
  while (scan.high >= 0 && (scan.earliest ?? scan.top) - scan.high <= SCAN_QUIET) {
    if (Date.now() >= deadline) {
      await store.saveScan(CHAIN, scan);
      return null;
    }
    const low = Math.max(scan.high - chunk + 1, 0);
    let logs;
    try {
      logs = await logsBetween(client, low, scan.high, [SIGNATURES[0]]);
    } catch (error) {
      if (chunk <= MIN_CHUNK) throw error;
      chunk = Math.max(Math.floor(chunk / 4), MIN_CHUNK);
      continue;
    }
    let earliest: number | null = scan.earliest;
    for (const log of logs) earliest = Math.min(earliest ?? Infinity, Number(BigInt(log.blockNumber)));
    scan = { top: scan.top, high: low - 1, earliest };
  }
  return scan.earliest === null ? { block: Math.max(scan.top - FALLBACK_BLOCKS, 0), origin: "recent-blocks" } : { block: scan.earliest, origin: "first-pool" };
}

/**
 * Turns the logs of a run of blocks into what the store keeps. Logs must be in chain order.
 * @param prices Each pool's price before these logs, as the square-root price the pool reports. Collected fees are valued with it.
 */
export function digest(logs: Entry[], prices: Map<string, bigint> = new Map()): Batch {
  const latest = new Map(prices);
  const points = new Map<string, PointRow>();
  const award = (address: string, kind: PointRow["kind"], amount: number) => {
    if (!(amount > 0)) return;
    const key = `${address}:${kind}`;
    points.set(key, { address, kind, points: (points.get(key)?.points ?? 0) + amount });
  };
  const candles = new Map<string, Candle>();
  const pools = new Map<string, { pool: string; sqrtPrice: string; tick: number }>();
  const ranges = new Map<string, { pool: string; lower: number; upper: number; delta: bigint }>();

  for (const { log, time, from } of logs) {
    const event = decodeEventLog({ abi: events, topics: log.topics, data: log.data });
    const pool = event.args.id.toLowerCase();
    const market = byId.get(pool);
    if (!market) continue;

    if (event.eventName === "FeesClaimed") {
      const owner = event.args.owner.toLowerCase();
      // Anyone can list a token and trade it with themselves, so community pools earn no points.
      if (POOLED.has(owner) || market.community) continue;
      const [base, quote] = market.baseIsCurrency0 ? [event.args.amount0, event.args.amount1] : [event.args.amount1, event.args.amount0];
      // Without a price yet, only the quote-token part can be valued.
      const sqrt = latest.get(pool);
      const value = fromUnits(quote, market.quoteDecimals) + (sqrt ? fromUnits(base, market.baseDecimals) * priceFromSqrt(sqrt, market) : 0);
      award(owner, "liquidity", value * POINTS_PER_FEE_EARNED);
      continue;
    }

    if (event.eventName === "ModifyLiquidity") {
      const { tickLower, tickUpper, liquidityDelta } = event.args;
      const key = `${pool}:${tickLower}:${tickUpper}`;
      const old = ranges.get(key)?.delta ?? 0n;
      ranges.set(key, { pool, lower: tickLower, upper: tickUpper, delta: old + liquidityDelta });
      continue;
    }

    pools.set(pool, { pool, sqrtPrice: event.args.sqrtPriceX96.toString(), tick: event.args.tick });
    latest.set(pool, event.args.sqrtPriceX96);
    if (event.eventName !== "Swap") continue;

    const price = priceFromSqrt(event.args.sqrtPriceX96, market);
    const quoteAmount = market.baseIsCurrency0 ? event.args.amount1 : event.args.amount0;
    const volume = fromUnits(abs(quoteAmount), market.quoteDecimals);
    const swap = { o: price, h: price, l: price, c: price, volume, fees: (volume * event.args.fee) / 1_000_000, swaps: 1 };
    if (from && !market.community) award(from.toLowerCase(), "trade", swap.fees * POINTS_PER_FEE_PAID);
    for (const span of SPANS) {
      const t = Math.floor(time / span) * span;
      const key = `${pool}:${span}:${t}`;
      const old = candles.get(key);
      candles.set(key, old ? mergeCandle(old, { pool, span, t, ...swap }) : { pool, span, t, ...swap });
    }
  }
  return {
    candles: [...candles.values()],
    pools: [...pools.values()],
    ranges: [...ranges.values()].filter((r) => r.delta !== 0n).map((r) => ({ ...r, delta: r.delta.toString() })),
    points: [...points.values()],
  };
}

async function readLogs(client: PublicClient, from: number, to: number): Promise<Entry[]> {
  const [traded, claimed] = await Promise.all([
    logsBetween(client, from, to, SIGNATURES),
    historyClient().request({
      method: "eth_getLogs",
      params: [{ address: addresses.hook, fromBlock: numberToHex(from), toBlock: numberToHex(to), topics: [[FEES_CLAIMED], null, [...byId.keys()] as Hex[]] }],
    }) as unknown as Promise<RawLog[]>,
  ]);
  const logs = [...traded, ...claimed];

  // A swap's event names the router, not the trader, so the wallet is read from the transaction.
  const senders = new Map<Hex, string>();
  await Promise.all(
    [...new Set(traded.filter((log) => log.topics[0] === SWAP).map((log) => log.transactionHash))].map(async (hash) => {
      senders.set(hash, (await client.getTransaction({ hash })).from);
    }),
  );

  // Newer nodes put the block's time on each log; for the others it is read once per block.
  const times = new Map<Hex, number>();
  const missing = [...new Set(logs.filter((log) => !log.blockTimestamp).map((log) => log.blockNumber))];
  await Promise.all(
    missing.map(async (blockNumber) => {
      const block = await client.getBlock({ blockNumber: BigInt(blockNumber) });
      times.set(blockNumber, Number(block.timestamp));
    }),
  );
  return logs
    .map((log) => ({ log, time: log.blockTimestamp ? Number(BigInt(log.blockTimestamp)) : times.get(log.blockNumber)!, from: log.topics[0] === SWAP ? senders.get(log.transactionHash) : undefined }))
    .sort((a, b) => Number(BigInt(a.log.blockNumber) - BigInt(b.log.blockNumber)) || Number(BigInt(a.log.logIndex) - BigInt(b.log.logIndex)));
}

async function catchUp(store: AnalyticsStore, budgetMs: number, pace: { chunk?: number }): Promise<SyncStatus> {
  const deadline = Date.now() + budgetMs;
  const client = newClient();
  const head = await client.getBlock();
  const latest = Math.max(Number(head.number) - CONFIRMATIONS, 0);
  // Asked after the newest block is known: every pool listed up to that block is followed from here on.
  await communityMarkets(true, client);

  let cursor = await store.cursor(CHAIN);
  if (!cursor || cursor.version !== VERSION) {
    const first = await firstBlock(client, store, latest, deadline);
    if (!first) return { block: 0, latest, time: Number(head.timestamp), origin: "", locating: true };
    await store.restart(CHAIN, first.block - 1, { version: VERSION, origin: first.origin });
    cursor = (await store.cursor(CHAIN))!;
  }
  const origin = cursor.origin;

  const prices = new Map((await store.pools(CHAIN)).map((pool) => [pool.pool, BigInt(pool.sqrtPrice)]));
  // The range that worked last time is where this run starts, so the pace survives between runs.
  let chunk = pace.chunk ?? CHUNK;
  while (cursor.block < latest && Date.now() < deadline) {
    const from = cursor.block + 1;
    const to = Math.min(latest, from + chunk - 1);
    let logs;
    try {
      logs = await readLogs(client, from, to);
    } catch (error) {
      if (turnedAway(error) || chunk <= MIN_CHUNK) throw error;
      chunk = pace.chunk = Math.max(Math.floor(chunk / 2), MIN_CHUNK);
      continue;
    }
    // Only a full range that worked is a reason to ask for more next time.
    if (to - from + 1 === chunk) pace.chunk = Math.min(chunk * 2, MAX_CHUNK);
    // The time kept with the cursor is a note of how recent the index is, nothing is computed from
    // it. So it is taken from what is already known rather than from one more request per range.
    const time = to === Number(head.number) ? Number(head.timestamp) : (logs.at(-1)?.time ?? cursor.time);
    const next: Cursor = { block: to, time };
    // Someone else indexed these blocks in the meantime: pick up from wherever they got to.
    const batch = digest(logs, prices);
    if (await store.commit(CHAIN, cursor.block, next, batch)) {
      cursor = { ...cursor, ...next };
      chunk = pace.chunk ?? chunk;
      for (const pool of batch.pools) prices.set(pool.pool, BigInt(pool.sqrtPrice));
    } else {
      cursor = (await store.cursor(CHAIN))!;
      prices.clear();
      for (const pool of await store.pools(CHAIN)) prices.set(pool.pool, BigInt(pool.sqrtPrice));
    }
  }
  // Until the index reaches the chain, "now" is the chain's own newest block, not the last one read.
  return { block: cursor.block, latest, time: Number(head.timestamp), origin, locating: false };
}

type SyncState = { at: number; running?: Promise<SyncStatus | null>; last: SyncStatus | null; chunk?: number };
// Kept per chain, so a dev server switched to another deployment does not report the old one's progress.
const state = globalThis as { __dexSync3?: Record<number, SyncState> };

/**
 * Brings the index up to the chain, for at most `budgetMs`. There is no background job: every
 * request for analytics calls this, and it does real work only when the last run is a few seconds old.
 * @returns How far the index has got, or null when there is no store or the chain cannot be read.
 */
export async function sync(budgetMs = 6_000): Promise<SyncStatus | null> {
  const store = analyticsStore();
  if (!store) return null;
  const s = ((state.__dexSync3 ??= {})[CHAIN] ??= { at: 0, last: null });
  if (s.running) return s.running;
  if (Date.now() - s.at < THROTTLE_MS) return s.last;
  s.running = catchUp(store, budgetMs, s)
    .then((status) => (s.last = status))
    .catch((error) => {
      console.error("analytics sync failed", error instanceof Error ? error.message : error);
      return s.last;
    })
    .finally(() => {
      s.at = Date.now();
      s.running = undefined;
    });
  return s.running;
}
