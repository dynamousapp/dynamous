import "server-only";
import { POINTS_PER_FEE_EARNED, POINTS_PER_FEE_PAID, REFERRAL_SHARE, standings, type Standing } from "@/lib/points";
import { catalogue } from "@/lib/dex";
import { CHAIN, sync } from "@/server/analytics/indexer";
import { analyticsStore } from "@/server/analytics/store";
import { referralStore } from "./referrals";

/** How many wallets the leaderboard shows. */
const TOP = 50;

export type Points = {
  quote: string;
  rules: { perFeePaid: number; perFeeEarned: number; referralShare: number };
  /** Wallets with any points. */
  wallets: number;
  leaderboard: Standing[];
  /** The wallet that was asked about. Present even when it has no points yet. */
  me?: Standing & { inviter: string | null };
  /** false when the server cannot record invitations. */
  invitations: boolean;
  sync: { behind: number; locating: boolean } | null;
};

/** The leaderboard, and one wallet's own standing. null when the server keeps no index of the chain. */
export async function points(address?: string): Promise<Points | null> {
  const store = analyticsStore();
  if (!store) return null;
  const status = await sync();
  const invitations = referralStore();
  const [rows, referrals] = await Promise.all([store.points(CHAIN), invitations ? invitations.all() : []]);
  const list = standings(rows, referrals);

  let me: Points["me"];
  if (address) {
    const wallet = address.toLowerCase();
    const found = list.find((s) => s.address === wallet);
    me = {
      ...(found ?? { address: wallet, trade: 0, liquidity: 0, referral: 0, total: 0, rank: 0, invited: 0 }),
      inviter: referrals.find((r) => r.referee === wallet)?.referrer ?? null,
    };
  }
  return {
    quote: catalogue[0]?.quote ?? "",
    rules: { perFeePaid: POINTS_PER_FEE_PAID, perFeeEarned: POINTS_PER_FEE_EARNED, referralShare: REFERRAL_SHARE },
    wallets: list.filter((s) => s.total > 0).length,
    leaderboard: list.filter((s) => s.total > 0).slice(0, TOP),
    me,
    invitations: !!invitations,
    sync: status && { behind: Math.max(status.latest - status.block, 0), locating: status.locating },
  };
}
