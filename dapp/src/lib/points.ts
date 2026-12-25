// How points are counted. No imports, so the same rules run on the server, in the page and in tests.

/** Points for each whole quote token of swap fees a wallet pays. */
export const POINTS_PER_FEE_PAID = 100;
/** Points for each whole quote token of fees a wallet collects from liquidity it provided. */
export const POINTS_PER_FEE_EARNED = 100;
/** The share of an invited wallet's own points that its inviter is given on top. The invited wallet keeps all of its own. */
export const REFERRAL_SHARE = 0.1;

export type PointKind = "trade" | "liquidity";
/** Points one wallet earned in one way. Addresses are lower-case. */
export type PointRow = { address: string; kind: PointKind; points: number };
/** Who invited whom. Addresses are lower-case. */
export type Referral = { referee: string; referrer: string };

export type Standing = {
  address: string;
  trade: number;
  liquidity: number;
  /** Points from the wallets this one invited. */
  referral: number;
  total: number;
  /** 1 is the most points. Wallets with equal points share a rank. */
  rank: number;
  /** How many wallets this one invited. */
  invited: number;
};

/** Every wallet with points or an invited wallet, highest total first. */
export function standings(rows: PointRow[], referrals: Referral[]): Standing[] {
  const table = new Map<string, Standing>();
  const entry = (address: string) => {
    let found = table.get(address);
    if (!found) table.set(address, (found = { address, trade: 0, liquidity: 0, referral: 0, total: 0, rank: 0, invited: 0 }));
    return found;
  };
  for (const row of rows) if (row.points > 0) entry(row.address)[row.kind] += row.points;
  // Own points are final before any are shared: an inviter's share is not shared on again.
  const own = new Map([...table.values()].map((s) => [s.address, s.trade + s.liquidity]));
  for (const { referee, referrer } of referrals) {
    if (referee === referrer) continue;
    const inviter = entry(referrer);
    inviter.invited += 1;
    inviter.referral += (own.get(referee) ?? 0) * REFERRAL_SHARE;
  }
  const list = [...table.values()];
  for (const s of list) s.total = s.trade + s.liquidity + s.referral;
  list.sort((a, b) => b.total - a.total || a.address.localeCompare(b.address));
  list.forEach((s, i) => {
    s.rank = i > 0 && list[i - 1].total === s.total ? list[i - 1].rank : i + 1;
  });
  return list;
}

/** Why `referee` cannot name `referrer` as its inviter, or nothing when it can. */
export function referralProblem(referee: string, referrer: string, existing: Referral[]): "self" | "already" | "circular" | undefined {
  if (referee === referrer) return "self";
  if (existing.some((r) => r.referee === referee)) return "already";
  // Following the chain of inviters up from `referrer` must not arrive back at `referee`.
  const inviterOf = new Map(existing.map((r) => [r.referee, r.referrer]));
  for (let at: string | undefined = referrer, steps = 0; at && steps < 1000; at = inviterOf.get(at), steps++) if (at === referee) return "circular";
  return undefined;
}

export const formatPoints = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: value < 100 ? 2 : 0 });
