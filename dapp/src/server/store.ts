import "server-only";
import { neon } from "@neondatabase/serverless";
import { sanitizeProfile, type Profile } from "@/lib/profile";

export interface ProfileStore {
  readonly kind: "neon" | "memory";
  get(address: string): Promise<Profile | null>;
  put(address: string, profile: Profile): Promise<void>;
}

/** Profiles in a Neon Postgres database: one row per wallet, the profile as JSON. */
function neonStore(url: string): ProfileStore {
  const sql = neon(url);
  let ready: Promise<unknown> | undefined;
  const ensure = () =>
    (ready ??= sql`
      CREATE TABLE IF NOT EXISTS profiles (
        address    text PRIMARY KEY,
        data       jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`.catch((error) => {
      ready = undefined;
      throw error;
    }));
  return {
    kind: "neon",
    async get(address) {
      await ensure();
      const rows = await sql`SELECT data FROM profiles WHERE address = ${address}`;
      return rows.length ? sanitizeProfile(rows[0].data) : null;
    },
    async put(address, profile) {
      await ensure();
      await sql`
        INSERT INTO profiles (address, data) VALUES (${address}, ${JSON.stringify(profile)}::jsonb)
        ON CONFLICT (address) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    },
  };
}

/** Profiles in this process's memory. For trying the sign-in flow on a developer's machine only. */
function memoryStore(): ProfileStore {
  const holder = globalThis as { __dexProfiles?: Map<string, Profile> };
  const map = (holder.__dexProfiles ??= new Map());
  return {
    kind: "memory",
    get: async (address) => map.get(address) ?? null,
    put: async (address, profile) => void map.set(address, profile),
  };
}

let cached: ProfileStore | null | undefined;

/** The profile store, or null when none is configured. Then profiles stay in the visitor's browser. */
export function profileStore(): ProfileStore | null {
  if (cached !== undefined) return cached;
  const url = process.env.DATABASE_URL;
  if (url) cached = neonStore(url);
  else if (process.env.PROFILE_STORE === "memory" && process.env.NODE_ENV !== "production") cached = memoryStore();
  else cached = null;
  return cached;
}
