import "server-only";
import { neon } from "@neondatabase/serverless";
import type { PointRow } from "@/lib/points";

/** The candle widths that are kept, in seconds: five minutes, an hour, a day. */
export const SPANS = [300, 3600, 86400] as const;
export type Span = (typeof SPANS)[number];

/** Trading in one pool over one stretch of time. Prices are whole quote tokens per whole base token. */
export type Candle = {
  pool: string;
  span: number;
  /** Start of the stretch, in seconds. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Quote-token volume. */
  volume: number;
  /** Swap fees paid, valued in the quote token. */
  fees: number;
  swaps: number;
};

/** A pool's latest price. */
export type PoolPrice = { pool: string; sqrtPrice: string; tick: number };
/** Liquidity added to (or, if negative, taken from) one price range of a pool. */
export type RangeChange = { pool: string; lower: number; upper: number; delta: string };
export type Range = { pool: string; lower: number; upper: number; liquidity: string };
/** `points` holds at most one entry per wallet and kind: what they earned in the batch. */
export type Batch = { candles: Candle[]; pools: PoolPrice[]; ranges: RangeChange[]; points: PointRow[] };
export type Cursor = { block: number; time: number };
/** Where indexing began and how that block was chosen, with the version of the indexer that chose it. */
export type Origin = { version: number; origin: string };
/** A search for the first pool, going back from `top`. It can stop and be picked up again. */
export type Scan = { top: number; high: number; earliest: number | null };

/** One SQL statement and its parameters. */
export type Statement = { text: string; params: unknown[] };
/** Whatever runs the SQL: Neon in production, a stand-in in the tests. */
export type Runner = {
  query(statement: Statement): Promise<Record<string, unknown>[]>;
  /** Runs the statements in one transaction and returns each one's rows. */
  transaction(statements: Statement[]): Promise<Record<string, unknown>[][]>;
};

export interface AnalyticsStore {
  readonly kind: "postgres" | "memory";
  /** The last block that has been indexed, and that block's time. */
  cursor(chain: number): Promise<(Cursor & Origin) | null>;
  /** Empties the chain's index and sets the cursor to `block`, so indexing starts over from the next one. */
  restart(chain: number, block: number, origin: Origin): Promise<void>;
  scan(chain: number): Promise<Scan | null>;
  saveScan(chain: number, scan: Scan): Promise<void>;
  /**
   * Adds a batch and moves the cursor from `from` to `to`, all or nothing.
   * @returns false when the cursor was no longer at `from`: another process got there first.
   */
  commit(chain: number, from: number, to: Cursor, batch: Batch): Promise<boolean>;
  candles(chain: number, span: number, since: number, pool?: string): Promise<Candle[]>;
  pools(chain: number): Promise<PoolPrice[]>;
  ranges(chain: number): Promise<Range[]>;
  /** Every wallet's points so far. */
  points(chain: number): Promise<PointRow[]>;
}

export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS ax_sync (
     chain      integer PRIMARY KEY,
     block      bigint NOT NULL,
     block_time bigint NOT NULL DEFAULT 0,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `ALTER TABLE ax_sync ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 0`,
  `ALTER TABLE ax_sync ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT ''`,
  `CREATE TABLE IF NOT EXISTS ax_scan (
     chain    integer PRIMARY KEY,
     top      bigint NOT NULL,
     high     bigint NOT NULL,
     earliest bigint
   )`,
  `CREATE TABLE IF NOT EXISTS ax_candles (
     chain  integer NOT NULL,
     pool   text NOT NULL,
     span   integer NOT NULL,
     t      bigint NOT NULL,
     o      double precision NOT NULL,
     h      double precision NOT NULL,
     l      double precision NOT NULL,
     c      double precision NOT NULL,
     volume double precision NOT NULL,
     fees   double precision NOT NULL,
     swaps  integer NOT NULL,
     PRIMARY KEY (chain, pool, span, t)
   )`,
  `CREATE INDEX IF NOT EXISTS ax_candles_by_time ON ax_candles (chain, span, t)`,
  `CREATE TABLE IF NOT EXISTS ax_pools (
     chain      integer NOT NULL,
     pool       text NOT NULL,
     sqrt_price numeric NOT NULL,
     tick       integer NOT NULL,
     PRIMARY KEY (chain, pool)
   )`,
  `CREATE TABLE IF NOT EXISTS ax_ranges (
     chain     integer NOT NULL,
     pool      text NOT NULL,
     lower     integer NOT NULL,
     upper     integer NOT NULL,
     liquidity numeric NOT NULL,
     PRIMARY KEY (chain, pool, lower, upper)
   )`,
  `CREATE TABLE IF NOT EXISTS ax_points (
     chain   integer NOT NULL,
     address text NOT NULL,
     kind    text NOT NULL,
     points  double precision NOT NULL,
     PRIMARY KEY (chain, address, kind)
   )`,
];

// Every write in a batch carries this condition, so a batch whose starting point has already
// been passed changes nothing.
const AT = `EXISTS (SELECT 1 FROM ax_sync WHERE chain = $1 AND block = $2)`;

/** Analytics in Postgres. */
export function postgresStore(run: Runner): AnalyticsStore {
  let ready: Promise<unknown> | undefined;
  const ensure = () =>
    (ready ??= (async () => {
      for (const text of SCHEMA) await run.query({ text, params: [] });
    })().catch((error) => {
      ready = undefined;
      throw error;
    }));

  return {
    kind: "postgres",
    async cursor(chain) {
      await ensure();
      const rows = await run.query({ text: `SELECT block, block_time, version, origin FROM ax_sync WHERE chain = $1`, params: [chain] });
      if (!rows.length) return null;
      return { block: Number(rows[0].block), time: Number(rows[0].block_time), version: Number(rows[0].version), origin: String(rows[0].origin) };
    },
    async restart(chain, block, origin) {
      await ensure();
      await run.transaction([
        { text: `SELECT pg_advisory_xact_lock(727001, $1)`, params: [chain] },
        // Everything here is derived from the chain's events and is read again from `block` on.
        { text: `DELETE FROM ax_candles WHERE chain = $1`, params: [chain] },
        { text: `DELETE FROM ax_pools WHERE chain = $1`, params: [chain] },
        { text: `DELETE FROM ax_ranges WHERE chain = $1`, params: [chain] },
        { text: `DELETE FROM ax_points WHERE chain = $1`, params: [chain] },
        { text: `DELETE FROM ax_scan WHERE chain = $1`, params: [chain] },
        {
          text: `INSERT INTO ax_sync (chain, block, block_time, version, origin) VALUES ($1, $2, 0, $3, $4)
                 ON CONFLICT (chain) DO UPDATE SET block = EXCLUDED.block, block_time = 0, version = EXCLUDED.version, origin = EXCLUDED.origin, updated_at = now()`,
          params: [chain, block, origin.version, origin.origin],
        },
      ]);
    },
    async scan(chain) {
      await ensure();
      const rows = await run.query({ text: `SELECT top, high, earliest FROM ax_scan WHERE chain = $1`, params: [chain] });
      if (!rows.length) return null;
      return { top: Number(rows[0].top), high: Number(rows[0].high), earliest: rows[0].earliest === null ? null : Number(rows[0].earliest) };
    },
    async saveScan(chain, scan) {
      await ensure();
      await run.query({
        text: `INSERT INTO ax_scan (chain, top, high, earliest) VALUES ($1, $2, $3, $4)
               ON CONFLICT (chain) DO UPDATE SET top = EXCLUDED.top, high = EXCLUDED.high, earliest = EXCLUDED.earliest`,
        params: [chain, scan.top, scan.high, scan.earliest],
      });
    },
    async commit(chain, from, to, batch) {
      await ensure();
      const results = await run.transaction([
        // One indexer at a time per chain. Each statement below then sees the cursor as the last one left it.
        { text: `SELECT pg_advisory_xact_lock(727001, $1)`, params: [chain] },
        {
          text: `INSERT INTO ax_candles (chain, pool, span, t, o, h, l, c, volume, fees, swaps)
                 SELECT $1, x.pool, x.span, x.t, x.o, x.h, x.l, x.c, x.volume, x.fees, x.swaps
                 FROM jsonb_to_recordset($3::jsonb)
                   AS x(pool text, span integer, t bigint, o float8, h float8, l float8, c float8, volume float8, fees float8, swaps integer)
                 WHERE ${AT}
                 ON CONFLICT (chain, pool, span, t) DO UPDATE SET
                   h = GREATEST(ax_candles.h, EXCLUDED.h),
                   l = LEAST(ax_candles.l, EXCLUDED.l),
                   c = EXCLUDED.c,
                   volume = ax_candles.volume + EXCLUDED.volume,
                   fees = ax_candles.fees + EXCLUDED.fees,
                   swaps = ax_candles.swaps + EXCLUDED.swaps`,
          params: [chain, from, JSON.stringify(batch.candles)],
        },
        {
          text: `INSERT INTO ax_pools (chain, pool, sqrt_price, tick)
                 SELECT $1, x.pool, x."sqrtPrice"::numeric, x.tick
                 FROM jsonb_to_recordset($3::jsonb) AS x(pool text, "sqrtPrice" text, tick integer)
                 WHERE ${AT}
                 ON CONFLICT (chain, pool) DO UPDATE SET sqrt_price = EXCLUDED.sqrt_price, tick = EXCLUDED.tick`,
          params: [chain, from, JSON.stringify(batch.pools)],
        },
        {
          text: `INSERT INTO ax_ranges (chain, pool, lower, upper, liquidity)
                 SELECT $1, x.pool, x.lower, x.upper, x.delta::numeric
                 FROM jsonb_to_recordset($3::jsonb) AS x(pool text, lower integer, upper integer, delta text)
                 WHERE ${AT}
                 ON CONFLICT (chain, pool, lower, upper) DO UPDATE SET liquidity = ax_ranges.liquidity + EXCLUDED.liquidity`,
          params: [chain, from, JSON.stringify(batch.ranges)],
        },
        {
          text: `INSERT INTO ax_points (chain, address, kind, points)
                 SELECT $1, x.address, x.kind, x.points
                 FROM jsonb_to_recordset($3::jsonb) AS x(address text, kind text, points float8)
                 WHERE ${AT}
                 ON CONFLICT (chain, address, kind) DO UPDATE SET points = ax_points.points + EXCLUDED.points`,
          params: [chain, from, JSON.stringify(batch.points)],
        },
        {
          text: `UPDATE ax_sync SET block = $3, block_time = $4, updated_at = now() WHERE chain = $1 AND block = $2 RETURNING block`,
          params: [chain, from, to.block, to.time],
        },
      ]);
      return results[results.length - 1].length === 1;
    },
    async candles(chain, span, since, pool) {
      await ensure();
      const rows = await run.query(
        pool
          ? { text: `SELECT * FROM ax_candles WHERE chain = $1 AND span = $2 AND t >= $3 AND pool = $4 ORDER BY t`, params: [chain, span, since, pool] }
          : { text: `SELECT * FROM ax_candles WHERE chain = $1 AND span = $2 AND t >= $3 ORDER BY t`, params: [chain, span, since] },
      );
      return rows.map((r) => ({
        pool: String(r.pool),
        span: Number(r.span),
        t: Number(r.t),
        o: Number(r.o),
        h: Number(r.h),
        l: Number(r.l),
        c: Number(r.c),
        volume: Number(r.volume),
        fees: Number(r.fees),
        swaps: Number(r.swaps),
      }));
    },
    async pools(chain) {
      await ensure();
      const rows = await run.query({ text: `SELECT pool, sqrt_price::text AS sqrt_price, tick FROM ax_pools WHERE chain = $1`, params: [chain] });
      return rows.map((r) => ({ pool: String(r.pool), sqrtPrice: String(r.sqrt_price), tick: Number(r.tick) }));
    },
    async ranges(chain) {
      await ensure();
      const rows = await run.query({
        text: `SELECT pool, lower, upper, liquidity::text AS liquidity FROM ax_ranges WHERE chain = $1 AND liquidity > 0`,
        params: [chain],
      });
      return rows.map((r) => ({ pool: String(r.pool), lower: Number(r.lower), upper: Number(r.upper), liquidity: String(r.liquidity) }));
    },
    async points(chain) {
      await ensure();
      const rows = await run.query({ text: `SELECT address, kind, points FROM ax_points WHERE chain = $1`, params: [chain] });
      return rows.map((r) => ({ address: String(r.address), kind: r.kind === "liquidity" ? "liquidity" : "trade", points: Number(r.points) }));
    },
  };
}

/** Analytics in this process's memory. For a developer's machine only: it starts empty with every restart. */
export function memoryStore(): AnalyticsStore {
  const cursors = new Map<number, Cursor & Origin>();
  const scans = new Map<number, Scan>();
  const candles = new Map<string, Candle & { chain: number }>();
  const pools = new Map<string, PoolPrice & { chain: number }>();
  const ranges = new Map<string, { chain: number; pool: string; lower: number; upper: number; liquidity: bigint }>();
  const points = new Map<string, PointRow & { chain: number }>();
  return {
    kind: "memory",
    cursor: async (chain) => cursors.get(chain) ?? null,
    async restart(chain, block, origin) {
      for (const map of [candles, pools, ranges, points]) for (const [key, row] of map) if (row.chain === chain) map.delete(key);
      scans.delete(chain);
      cursors.set(chain, { block, time: 0, ...origin });
    },
    scan: async (chain) => scans.get(chain) ?? null,
    saveScan: async (chain, scan) => void scans.set(chain, scan),
    async commit(chain, from, to, batch) {
      const cursor = cursors.get(chain);
      if (cursor?.block !== from) return false;
      for (const candle of batch.candles) {
        const key = `${chain}:${candle.pool}:${candle.span}:${candle.t}`;
        const old = candles.get(key);
        candles.set(key, old ? { ...mergeCandle(old, candle), chain } : { ...candle, chain });
      }
      for (const pool of batch.pools) pools.set(`${chain}:${pool.pool}`, { ...pool, chain });
      for (const change of batch.ranges) {
        const key = `${chain}:${change.pool}:${change.lower}:${change.upper}`;
        const old = ranges.get(key)?.liquidity ?? 0n;
        ranges.set(key, { chain, pool: change.pool, lower: change.lower, upper: change.upper, liquidity: old + BigInt(change.delta) });
      }
      for (const row of batch.points) {
        const key = `${chain}:${row.address}:${row.kind}`;
        points.set(key, { ...row, chain, points: (points.get(key)?.points ?? 0) + row.points });
      }
      cursors.set(chain, { ...cursor, ...to });
      return true;
    },
    candles: async (chain, span, since, pool) =>
      [...candles.values()]
        .filter((c) => c.chain === chain && c.span === span && c.t >= since && (!pool || c.pool === pool))
        .sort((a, b) => a.t - b.t),
    pools: async (chain) => [...pools.values()].filter((p) => p.chain === chain),
    ranges: async (chain) =>
      [...ranges.values()].filter((r) => r.chain === chain && r.liquidity > 0n).map((r) => ({ ...r, liquidity: r.liquidity.toString() })),
    points: async (chain) => [...points.values()].filter((p) => p.chain === chain).map(({ address, kind, points }) => ({ address, kind, points })),
  };
}

/** `next` continues `old`: same stretch of time, later swaps. */
export function mergeCandle(old: Candle, next: Candle): Candle {
  return {
    ...old,
    h: Math.max(old.h, next.h),
    l: Math.min(old.l, next.l),
    c: next.c,
    volume: old.volume + next.volume,
    fees: old.fees + next.fees,
    swaps: old.swaps + next.swaps,
  };
}

let cached: AnalyticsStore | null | undefined;

/** The analytics store, or null when the server has no database. Then the site shows no charts. */
export function analyticsStore(): AnalyticsStore | null {
  if (cached !== undefined) return cached;
  const url = process.env.DATABASE_URL;
  if (url) {
    const sql = neon(url);
    cached = postgresStore({
      query: (s) => sql.query(s.text, s.params) as Promise<Record<string, unknown>[]>,
      transaction: (list) => sql.transaction(list.map((s) => sql.query(s.text, s.params))) as Promise<Record<string, unknown>[][]>,
    });
  } else if (process.env.NODE_ENV !== "production") {
    // The name changes with the store's shape, so a reloaded dev server never keeps an older one.
    const holder = globalThis as { __dexAnalytics3?: AnalyticsStore };
    cached = holder.__dexAnalytics3 ??= memoryStore();
  } else cached = null;
  return cached;
}
