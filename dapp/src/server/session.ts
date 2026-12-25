import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { getAddress, type Address } from "viem";
import { profileStore, type ProfileStore } from "./store";

export const SESSION_COOKIE = "dex-session";
export const CHALLENGE_COOKIE = "dex-challenge";
/** How long a sign-in lasts. */
export const SESSION_SECONDS = 7 * 24 * 3600;
/** How long a visitor has to sign the sign-in message. */
export const CHALLENGE_SECONDS = 300;

function secret(): string | null {
  const configured = process.env.SESSION_SECRET;
  if (configured && configured.length >= 32) return configured;
  if (process.env.NODE_ENV === "production") return null;
  // On a developer's machine a secret that lives as long as the process is enough.
  const holder = globalThis as { __dexSecret?: string };
  return (holder.__dexSecret ??= randomBytes(32).toString("hex"));
}

/** The secret sign-ins are sealed with, or null when the server has none. */
export const sessionSecret = secret;

/** The store and signing secret, or null when the server is not set up to keep profiles. */
export function backend(): { store: ProfileStore; secret: string } | null {
  const store = profileStore();
  const key = secret();
  return store && key ? { store, secret: key } : null;
}

const mac = (key: string, body: string) => createHmac("sha256", key).update(body).digest("base64url");

/** Packs a value and an expiry into a string that cannot be altered without the secret. */
export function seal(key: string, purpose: string, value: unknown, seconds: number): string {
  const body = Buffer.from(JSON.stringify({ p: purpose, v: value, e: Math.floor(Date.now() / 1000) + seconds })).toString("base64url");
  return `${body}.${mac(key, body)}`;
}

export function unseal<T>(key: string, purpose: string, token: string | undefined): T | null {
  if (!token) return null;
  const [body, tag] = token.split(".");
  if (!body || !tag) return null;
  const expected = Buffer.from(mac(key, body));
  const given = Buffer.from(tag);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString()) as { p: string; v: T; e: number };
    return parsed.p === purpose && parsed.e > Date.now() / 1000 ? parsed.v : null;
  } catch {
    return null;
  }
}

export const cookieOptions = (maxAge: number) =>
  ({ httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge }) as const;

/** The wallet this browser signed in with, if any. */
export async function sessionAddress(key: string): Promise<Address | null> {
  const address = unseal<string>(key, "session", (await cookies()).get(SESSION_COOKIE)?.value);
  return address ? getAddress(address) : null;
}

/** True when a state-changing request comes from this site's own pages. */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

export const NO_BACKEND = { error: "no-backend" } as const;
