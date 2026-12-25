"use client";

import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useConnection, useSignMessage } from "wagmi";
import { DEFAULT_PROFILE, sanitizeProfile, type Profile } from "./profile";
import { useMounted } from "./useMounted";

/**
 * Where the profile lives right now.
 * - none: no wallet connected.
 * - loading: asking the server.
 * - account: signed in; the server holds the profile.
 * - signed-out: the server holds a profile, but this browser has not proved it owns the wallet yet.
 * - device: the server keeps no profiles, so this one is saved in the browser.
 * - unreachable: the server could not be reached; the last copy seen on this device is shown.
 */
export type ProfileMode = "none" | "loading" | "account" | "signed-out" | "device" | "unreachable";

type Loaded = { mode: Exclude<ProfileMode, "none" | "loading">; profile: Profile };

const storageKey = (address: string) => `dex-profile:${address.toLowerCase()}`;
const queryKey = (address?: string) => ["profile", address?.toLowerCase()] as const;

function readLocal(address: string): Profile {
  try {
    const raw = localStorage.getItem(storageKey(address));
    return raw ? sanitizeProfile(JSON.parse(raw)) : DEFAULT_PROFILE;
  } catch {
    return DEFAULT_PROFILE;
  }
}

function writeLocal(address: string, profile: Profile) {
  try {
    localStorage.setItem(storageKey(address), JSON.stringify(profile));
  } catch {
    // Storage can be full or switched off; the profile then only lasts for this visit.
  }
}

async function load(address: string): Promise<Loaded> {
  const local = readLocal(address);
  try {
    const response = await fetch(`/api/profile?address=${address}`, { cache: "no-store" });
    if (response.ok) {
      const profile = sanitizeProfile((await response.json()).profile);
      writeLocal(address, profile);
      return { mode: "account", profile };
    }
    if (response.status === 401) return { mode: "signed-out", profile: local };
    if (response.status === 503) return { mode: "device", profile: local };
  } catch {
    // Fall through.
  }
  return { mode: "unreachable", profile: local };
}

const post = (url: string, body?: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });

function readable(error: unknown): string {
  const text = error instanceof Error ? error.message.split("\n")[0] : "";
  if (/reject|denied|declin/i.test(text)) return "The signature request was declined.";
  return text || "Something went wrong. Try again.";
}

/** The connected wallet's profile, and the ways to change it. Every component that uses it sees the same copy. */
export function useProfile() {
  const mounted = useMounted();
  const connection = useConnection();
  const address = mounted && connection.isConnected ? connection.address : undefined;
  const queryClient = useQueryClient();
  const { signMessageAsync } = useSignMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const query = useQuery({
    queryKey: queryKey(address),
    queryFn: () => load(address!),
    enabled: !!address,
    staleTime: 60_000,
    retry: false,
  });

  const mode: ProfileMode = !address ? "none" : (query.data?.mode ?? "loading");
  const profile = address ? (query.data?.profile ?? DEFAULT_PROFILE) : DEFAULT_PROFILE;

  const prove = useCallback(
    async (wallet: string) => {
      const challenge = await post("/api/auth/challenge", { address: wallet });
      if (!challenge.ok) throw new Error("The sign-in message could not be prepared. Try again.");
      const { message } = (await challenge.json()) as { message: string };
      const signature = await signMessageAsync({ message });
      const verified = await post("/api/auth/verify", { signature });
      if (!verified.ok) throw new Error("The signature could not be verified. Try again.");
    },
    [signMessageAsync],
  );

  const guard = useCallback(async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await work();
    } catch (problem) {
      setError(readable(problem));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);

  /** Asks the wallet for a signature and loads the profile from the server. */
  const signIn = useCallback(
    () =>
      guard(async () => {
        if (!address) return;
        await prove(address);
        await queryClient.fetchQuery({ queryKey: queryKey(address), queryFn: () => load(address), staleTime: 0 });
      }),
    [address, guard, prove, queryClient],
  );

  const signOut = useCallback(
    () =>
      guard(async () => {
        await post("/api/auth/logout");
        await queryClient.invalidateQueries({ queryKey: ["profile"] });
      }),
    [guard, queryClient],
  );

  /**
   * Changes the profile. The change is applied to the newest copy, so a signed-out browser signs
   * in and reads the server's copy first rather than overwriting it with an old one.
   * @returns true when the change was saved.
   */
  const update = useCallback(
    (change: (current: Profile) => Profile) =>
      guard(async () => {
        if (!address) throw new Error("Connect a wallet first.");
        const key = queryKey(address);
        let state = queryClient.getQueryData<Loaded>(key) ?? (await load(address));
        if (state.mode === "signed-out") {
          await prove(address);
          state = await queryClient.fetchQuery({ queryKey: key, queryFn: () => load(address), staleTime: 0 });
        }
        const next = sanitizeProfile(change(state.profile));
        if (state.mode === "device") {
          writeLocal(address, next);
          queryClient.setQueryData<Loaded>(key, { mode: "device", profile: next });
          return true;
        }
        if (state.mode !== "account") throw new Error("Your profile could not be reached. Try again in a moment.");

        const response = await fetch("/api/profile", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ address, profile: next }),
        });
        if (response.status === 401) {
          queryClient.setQueryData<Loaded>(key, { mode: "signed-out", profile: state.profile });
          throw new Error("Your sign-in expired. Sign in again to save.");
        }
        if (!response.ok) throw new Error("The profile could not be saved. Try again in a moment.");
        const saved = sanitizeProfile((await response.json()).profile);
        writeLocal(address, saved);
        queryClient.setQueryData<Loaded>(key, { mode: "account", profile: saved });
        return true;
      }).then((saved) => saved === true),
    [address, guard, prove, queryClient],
  );

  return { address, mode, profile, busy, error, signIn, signOut, update };
}
