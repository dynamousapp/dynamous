"use client";

import Link from "next/link";
import { useState } from "react";
import { useConnection } from "wagmi";
import { NETWORK_NAME, catalogue } from "@/lib/dex";
import {
  ACCENTS,
  AUTO_SLIPPAGE_MAX,
  AUTO_SLIPPAGE_MIN,
  BIO_MAX,
  NAME_MAX,
  formatSlippage,
  sanitizeProfile,
  shortAddress,
  type Profile,
} from "@/lib/profile";
import { useProfile, type ProfileMode } from "@/lib/useProfile";
import { Avatar } from "./Avatar";
import { ConnectButtons } from "./Header";
import { SlippagePicker } from "./SlippagePicker";

const SAVED_IN: Partial<Record<ProfileMode, string>> = {
  account: "Your account",
  device: "This browser only",
  unreachable: "Not reachable right now",
};

function Gate({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="card gate">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Editor({
  address,
  mode,
  profile,
  busy,
  error,
  update,
  signOut,
}: {
  address: string;
  mode: ProfileMode;
  profile: Profile;
  busy: boolean;
  error: string | null;
  update: (change: (current: Profile) => Profile) => Promise<boolean>;
  signOut: () => Promise<unknown>;
}) {
  const [draft, setDraft] = useState(profile);
  const [saved, setSaved] = useState(false);
  const connector = useConnection().connector;

  const clean = sanitizeProfile(draft);
  const dirty = JSON.stringify(clean) !== JSON.stringify(profile);
  const set = (patch: Partial<Profile>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setSaved(false);
  };

  const save = async () => {
    // Only what this form edits is sent, on top of the newest copy.
    const ok = await update((current) => ({ ...current, ...clean }));
    setSaved(ok);
    if (ok) setDraft(clean);
  };

  return (
    <div className="grid">
      <div className="stack">
        <section className="card">
          <div className="card-head">
            <h2>Identity</h2>
            <span className="muted small">Shown in the app instead of your address</span>
          </div>
          <div className="form">
            <label className="field text">
              <span className="field-top">
                <span>Display name</span>
                <span>
                  {draft.name.length}/{NAME_MAX}
                </span>
              </span>
              <input value={draft.name} maxLength={NAME_MAX} placeholder={shortAddress(address)} onChange={(e) => set({ name: e.target.value })} />
            </label>
            <label className="field text">
              <span className="field-top">
                <span>About</span>
                <span>
                  {draft.bio.length}/{BIO_MAX}
                </span>
              </span>
              <textarea value={draft.bio} maxLength={BIO_MAX} rows={3} placeholder="A line about you. Optional." onChange={(e) => set({ bio: e.target.value })} />
            </label>
            <div>
              <span className="muted small">Avatar colour</span>
              <div className="swatches" role="radiogroup" aria-label="Avatar colour">
                {ACCENTS.map((accent) => (
                  <button
                    key={accent.id}
                    type="button"
                    role="radio"
                    aria-checked={draft.accent === accent.id}
                    aria-label={accent.label}
                    title={accent.label}
                    className={draft.accent === accent.id ? "swatch active" : "swatch"}
                    style={{ background: accent.color }}
                    onClick={() => set({ accent: accent.id })}
                  />
                ))}
              </div>
            </div>
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Trading</h2>
            <span className="muted small">Used as the starting value on every swap</span>
          </div>
          <span className="muted small">Default slippage tolerance</span>
          <SlippagePicker mode={draft.slippageMode} value={draft.slippage} onChange={(slippageMode, slippage) => set({ slippageMode, slippage })} />
          <p className="muted small note">
            {draft.slippageMode === "auto"
              ? `Auto starts at ${formatSlippage(AUTO_SLIPPAGE_MIN)} and widens while a market's fee is above its base fee, up to ${formatSlippage(AUTO_SLIPPAGE_MAX)}.`
              : `Every swap starts at ${formatSlippage(draft.slippage)}, whatever the market is doing.`}
          </p>
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Favourite markets</h2>
            <Link href="/markets" className="muted small">
              Add from Markets →
            </Link>
          </div>
          {draft.favourites.length === 0 ? (
            <p className="muted">No favourites yet. Star a market on the Markets page and it shows up here.</p>
          ) : (
            <div className="chips">
              {draft.favourites.map((base) => {
                const market = catalogue.find((m) => m.base.toUpperCase() === base);
                return (
                  <span key={base} className="chip-button favourite">
                    {market?.opened ? <Link href={`/markets/${base.toLowerCase()}`}>{market.base}</Link> : (market?.base ?? base)}
                    <button
                      type="button"
                      className="text-button"
                      aria-label={`Remove ${base}`}
                      onClick={() => set({ favourites: draft.favourites.filter((f) => f !== base) })}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <aside className="stack">
        <section className="card profile-card">
          <Avatar address={address} name={clean.name} accent={clean.accent} size={72} />
          <strong>{clean.name || shortAddress(address)}</strong>
          <span className="muted small address">{shortAddress(address)}</span>
          {clean.bio && <p className="muted">{clean.bio}</p>}
          <button className="button wide" disabled={!dirty || busy} onClick={save}>
            {busy ? "Saving…" : dirty ? "Save changes" : "No changes to save"}
          </button>
          {error && <p className="notice bad">{error}</p>}
          {saved && !dirty && !error && <p className="notice ok">Profile saved.</p>}
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Account</h2>
          </div>
          <dl className="rows">
            <div>
              <dt>Wallet</dt>
              <dd className="address">{shortAddress(address)}</dd>
            </div>
            <div>
              <dt>Connected with</dt>
              <dd>{connector?.type === "mock" ? "Local test account" : (connector?.name ?? "–")}</dd>
            </div>
            <div>
              <dt>Network</dt>
              <dd>{NETWORK_NAME}</dd>
            </div>
            <div>
              <dt>Profile saved in</dt>
              <dd>{SAVED_IN[mode] ?? "–"}</dd>
            </div>
          </dl>
          {mode === "device" && (
            <p className="muted small note">
              This site is not keeping profiles on a server yet, so yours stays in this browser and will not follow you to another device.
            </p>
          )}
          {mode === "unreachable" && (
            <p className="muted small note">The server could not be reached. This is the last copy seen on this device; changes cannot be saved now.</p>
          )}
          {mode === "account" && (
            <button className="button ghost wide" disabled={busy} onClick={() => signOut()}>
              Sign out of this browser
            </button>
          )}
        </section>
      </aside>
    </div>
  );
}

/** Profile settings for the connected wallet. Nothing here works without one. */
export function ProfileSettings() {
  const { address, mode, profile, busy, error, signIn, signOut, update } = useProfile();

  if (mode === "none" || !address)
    return (
      <Gate title="Connect a wallet">
        <p className="muted">Your profile belongs to your wallet address. Connect one to set a name, your trading defaults and your favourite markets.</p>
        <div className="gate-actions">
          <ConnectButtons />
        </div>
      </Gate>
    );

  if (mode === "loading")
    return (
      <Gate title="Loading your profile…">
        <p className="muted">One moment.</p>
      </Gate>
    );

  if (mode === "signed-out")
    return (
      <Gate title="Sign in with your wallet">
        <p className="muted">
          Sign a short message to prove {shortAddress(address)} is yours. It costs nothing, sends no transaction, and keeps you signed in on this
          browser for seven days.
        </p>
        <div className="gate-actions">
          <button className="button" disabled={busy} onClick={() => signIn()}>
            {busy ? "Waiting for your wallet…" : "Sign in"}
          </button>
        </div>
        {error && <p className="notice bad">{error}</p>}
      </Gate>
    );

  // A new wallet, or a profile that arrives from a different place, starts the form afresh.
  return <Editor key={`${address}:${mode}`} address={address} mode={mode} profile={profile} busy={busy} error={error} update={update} signOut={signOut} />;
}
