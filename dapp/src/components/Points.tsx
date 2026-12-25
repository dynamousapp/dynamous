"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isAddress } from "viem";
import { formatPoints, type Standing } from "@/lib/points";
import { shortAddress } from "@/lib/profile";
import { useProfile } from "@/lib/useProfile";

type Points = {
  quote: string;
  rules: { perFeePaid: number; perFeeEarned: number; referralShare: number };
  wallets: number;
  leaderboard: Standing[];
  me?: Standing & { inviter: string | null };
  invitations: boolean;
  sync: { behind: number; locating: boolean } | null;
};

/** Where an invitation link's address waits until the visitor connects a wallet and confirms it. */
const INVITE_KEY = "dex-invite";

function storedInvite(): string {
  try {
    return localStorage.getItem(INVITE_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Remembers the wallet named by `?ref=` in the address the visitor arrived at. The first invitation seen is the one kept. */
export function InviteCapture() {
  useEffect(() => {
    const invite = new URLSearchParams(window.location.search).get("ref");
    if (!invite || !isAddress(invite, { strict: false })) return;
    try {
      if (!localStorage.getItem(INVITE_KEY)) localStorage.setItem(INVITE_KEY, invite.toLowerCase());
    } catch {
      // Storage is switched off; the invitation can still be typed in on the Points page.
    }
  }, []);
  return null;
}

const REFUSALS: Record<string, string> = {
  self: "A wallet cannot invite itself.",
  already: "This wallet already has an inviter. It cannot be changed.",
  circular: "That wallet was invited by this one, so it cannot be its inviter too.",
  "bad-inviter": "That is not a wallet address.",
  "no-backend": "Invitations cannot be recorded right now.",
};

function Invite({ address, me, share, onChange }: { address: string; me: NonNullable<Points["me"]>; share: number; onChange: () => void }) {
  const { signIn } = useProfile();
  const [inviter, setInviter] = useState(storedInvite);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const link = `${window.location.origin}/?ref=${address.toLowerCase()}`;
  const percent = `${(share * 100).toLocaleString("en-US")}%`;

  const send = () => fetch("/api/points/referral", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address, inviter: inviter.trim() }) });

  async function confirm() {
    setBusy(true);
    setProblem(null);
    try {
      let response = await send();
      if (response.status === 401) {
        // Only the wallet itself may say who invited it, so it signs in first.
        await signIn();
        response = await send();
      }
      if (response.ok) {
        try {
          localStorage.removeItem(INVITE_KEY);
        } catch {
          // Nothing to clear.
        }
        onChange();
      } else if (response.status === 401) setProblem("Sign the message in your wallet to confirm the invitation.");
      else setProblem(REFUSALS[((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? ""] ?? "The invitation could not be recorded. Try again in a moment.");
    } catch {
      setProblem("The invitation could not be recorded. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setProblem("The link could not be copied. Select it and copy it by hand.");
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>Invite</h2>
        <span className="muted small">
          {me.invited.toLocaleString("en-US")} invited · {formatPoints(me.referral)} points from them
        </span>
      </div>
      <p className="muted">
        Share your link. When a wallet that opened it confirms the invitation, you are given {percent} of the points it earns, on top of your own. It
        keeps all of its points.
      </p>
      <div className="invite-link">
        <code>{link}</code>
        <button className="button small" onClick={copy}>
          {copied ? "Copied" : "Copy link"}
        </button>
      </div>

      <h3 className="invite-sub">Who invited you</h3>
      {me.inviter ? (
        <p>
          <span className="address">{shortAddress(me.inviter)}</span> <span className="muted">invited this wallet. This cannot be changed.</span>
        </p>
      ) : (
        <>
          <p className="muted">Optional, and set once. Confirming asks your wallet for a signature; it costs nothing and sends no transaction.</p>
          <div className="invite-link">
            <label className="field text">
              <span className="field-top">
                <span>Inviter&apos;s wallet address</span>
              </span>
              <input value={inviter} placeholder="0x…" spellCheck={false} onChange={(e) => setInviter(e.target.value)} />
            </label>
            <button className="button small" disabled={busy || !isAddress(inviter.trim(), { strict: false })} onClick={confirm}>
              {busy ? "Waiting for your wallet…" : "Confirm invitation"}
            </button>
          </div>
        </>
      )}
      {problem && <p className="notice bad">{problem}</p>}
    </section>
  );
}

export function Points() {
  const { address } = useProfile();
  const queryClient = useQueryClient();
  const key = ["points", address?.toLowerCase() ?? ""];
  const { data, isLoading, isError } = useQuery({
    queryKey: key,
    // Never from the browser's cache: after an invitation is confirmed the page must show it at once.
    queryFn: async () => {
      const response = await fetch(address ? `/api/points?address=${address}` : "/api/points", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      return (await response.json()) as Points;
    },
    refetchInterval: 60_000,
  });

  if (isLoading) return <p className="muted">Loading…</p>;
  if (isError || !data) return <p className="notice bad">Points are not available right now. Trading is not affected.</p>;

  const me = address ? data.me : undefined;
  const percent = `${(data.rules.referralShare * 100).toLocaleString("en-US")}%`;
  const tiles = [
    { label: "Your points", value: me ? formatPoints(me.total) : "–" },
    { label: "Your rank", value: me && me.rank > 0 ? `#${me.rank.toLocaleString("en-US")}` : "–", unit: data.wallets ? `of ${data.wallets.toLocaleString("en-US")}` : undefined },
    { label: "From trading", value: me ? formatPoints(me.trade) : "–" },
    { label: "From liquidity", value: me ? formatPoints(me.liquidity) : "–" },
  ];

  return (
    <div className="stack points">
      {data.sync?.locating ? (
        <p className="notice">Looking for the block these markets started at. Points appear once it is found; reload in a moment.</p>
      ) : (
        data.sync && data.sync.behind > 20 && <p className="notice">Still reading {data.sync.behind.toLocaleString("en-US")} blocks of history. Points grow until that is done.</p>
      )}
      {!address && <p className="notice">Connect a wallet to see your own points and your invitation link.</p>}

      <div className="tiles">
        {tiles.map((tile) => (
          <div key={tile.label} className="card tile">
            <span className="muted small">{tile.label}</span>
            <strong>
              {tile.value} {tile.unit && <span className="muted">{tile.unit}</span>}
            </strong>
          </div>
        ))}
      </div>

      <section className="card">
        <div className="card-head">
          <h2>How points are counted</h2>
        </div>
        <dl className="rows">
          <div>
            <dt>Trading</dt>
            <dd>
              {data.rules.perFeePaid} points for each 1 {data.quote} of swap fees you pay
            </dd>
          </div>
          <div>
            <dt>Liquidity</dt>
            <dd>
              {data.rules.perFeeEarned} points for each 1 {data.quote} of fees you collect
            </dd>
          </div>
          <div>
            <dt>Invitations</dt>
            <dd>{percent} of the points earned by wallets you invited</dd>
          </div>
        </dl>
        <p className="muted small points-note">
          Points are counted from the chain&apos;s own records and are a score only: they are not a token, cannot be transferred, and carry no promise of
          any reward. Fees collected through a vault or a limit order are not counted yet.
        </p>
      </section>

      {address && me && data.invitations && <Invite address={address} me={me} share={data.rules.referralShare} onChange={() => queryClient.refetchQueries({ queryKey: ["points"] })} />}

      <section className="card board">
        <div className="card-head">
          <h2>Leaderboard</h2>
          <span className="muted small">Top {data.leaderboard.length || ""} wallets by points</span>
        </div>
        <table className="board-table">
          <thead>
            <tr>
              <th>Rank</th>
              <th>Wallet</th>
              <th className="num wide-only">Trading</th>
              <th className="num wide-only">Liquidity</th>
              <th className="num wide-only">Invitations</th>
              <th className="num">Points</th>
            </tr>
          </thead>
          <tbody>
            {data.leaderboard.map((s) => (
              <tr key={s.address} className={me && s.address === me.address ? "mine" : undefined}>
                <td>#{s.rank}</td>
                <td className="address">
                  {shortAddress(s.address)}
                  {me && s.address === me.address && <span className="muted"> · you</span>}
                </td>
                <td className="num wide-only">{formatPoints(s.trade)}</td>
                <td className="num wide-only">{formatPoints(s.liquidity)}</td>
                <td className="num wide-only">{formatPoints(s.referral)}</td>
                <td className="num">
                  <strong>{formatPoints(s.total)}</strong>
                </td>
              </tr>
            ))}
            {data.leaderboard.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  No wallet has points yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}
