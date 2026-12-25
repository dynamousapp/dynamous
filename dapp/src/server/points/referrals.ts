import "server-only";
import { neon } from "@neondatabase/serverless";
import type { Referral } from "@/lib/points";

export interface ReferralStore {
  readonly kind: "neon" | "memory";
  all(): Promise<Referral[]>;
  /**
   * Records that `referrer` invited `referee`. A wallet's inviter is set once and never changes.
   * @returns false when `referee` already had an inviter.
   */
  add(referral: Referral): Promise<boolean>;
}

function neonStore(url: string): ReferralStore {
  const sql = neon(url);
  let ready: Promise<unknown> | undefined;
  const ensure = () =>
    (ready ??= sql`
      CREATE TABLE IF NOT EXISTS pt_referrals (
        referee    text PRIMARY KEY,
        referrer   text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`.catch((error) => {
      ready = undefined;
      throw error;
    }));
  return {
    kind: "neon",
    async all() {
      await ensure();
      const rows = await sql`SELECT referee, referrer FROM pt_referrals`;
      return rows.map((r) => ({ referee: String(r.referee), referrer: String(r.referrer) }));
    },
    async add({ referee, referrer }) {
      await ensure();
      const rows = await sql`INSERT INTO pt_referrals (referee, referrer) VALUES (${referee}, ${referrer}) ON CONFLICT (referee) DO NOTHING RETURNING referee`;
      return rows.length === 1;
    },
  };
}

/** For a developer's machine only: it starts empty with every restart. */
function memoryStore(): ReferralStore {
  const holder = globalThis as { __dexInvitations?: Map<string, string> };
  const map = (holder.__dexInvitations ??= new Map());
  return {
    kind: "memory",
    all: async () => [...map].map(([referee, referrer]) => ({ referee, referrer })),
    async add({ referee, referrer }) {
      if (map.has(referee)) return false;
      map.set(referee, referrer);
      return true;
    },
  };
}

let cached: ReferralStore | null | undefined;

/** Where invitations are kept, or null when the server has no database. */
export function referralStore(): ReferralStore | null {
  if (cached !== undefined) return cached;
  const url = process.env.DATABASE_URL;
  if (url) cached = neonStore(url);
  else if (process.env.NODE_ENV !== "production") cached = memoryStore();
  else cached = null;
  return cached;
}
