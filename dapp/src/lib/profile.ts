/** A wallet's profile. The same shape is used in the browser, over the API and in the database. */
export type Profile = {
  /** Display name. Empty means "show the address". */
  name: string;
  bio: string;
  /** One of ACCENTS. Tints the avatar. */
  accent: string;
  /** "auto" follows each market's conditions; "fixed" always uses `slippage`. */
  slippageMode: SlippageMode;
  /** Fixed slippage tolerance, in hundredths of a percent. */
  slippage: number;
  /** Base tickers of the markets the wallet starred. */
  favourites: string[];
};

export const ACCENTS = [
  { id: "mint", label: "Mint", color: "#5fd4b1" },
  { id: "sky", label: "Sky", color: "#6cb6f0" },
  { id: "violet", label: "Violet", color: "#a48cf0" },
  { id: "rose", label: "Rose", color: "#f08cab" },
  { id: "amber", label: "Amber", color: "#f0b860" },
  { id: "slate", label: "Slate", color: "#8a94a3" },
] as const;

export type SlippageMode = "auto" | "fixed";

/** Slippage shortcuts, in hundredths of a percent. Any whole value between the limits can be typed in. */
export const SLIPPAGE_CHOICES = [10, 50, 100];
export const SLIPPAGE_MIN = 1;
export const SLIPPAGE_MAX = 500;
/** The range automatic slippage moves in. */
export const AUTO_SLIPPAGE_MIN = 10;
export const AUTO_SLIPPAGE_MAX = 300;

/**
 * Automatic slippage for a market, in hundredths of a percent. A fee above the pool's base fee
 * means the market is moving, off its peg, or outside regular hours, so the price is likelier to
 * shift before the swap lands: the tolerance starts at 0.1% and widens by that surcharge, up to 3%.
 * @param fee The current swap fee in pips (millionths).
 * @param baseFee The pool's base fee in pips.
 */
export function autoSlippage(fee: number | undefined, baseFee: number | undefined): number {
  const surcharge = Math.max((fee ?? 0) - (baseFee ?? fee ?? 0), 0) / 100;
  const raw = AUTO_SLIPPAGE_MIN + Math.ceil(surcharge / 5) * 5;
  return Math.min(Math.max(raw, AUTO_SLIPPAGE_MIN), AUTO_SLIPPAGE_MAX);
}

export const formatSlippage = (value: number) => `${(value / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

export const NAME_MAX = 32;
export const BIO_MAX = 160;
export const FAVOURITES_MAX = 60;

export const DEFAULT_PROFILE: Profile = { name: "", bio: "", accent: "mint", slippageMode: "auto", slippage: 50, favourites: [] };

// Control characters and the invisible direction marks that can make a name render as something else.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function text(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(UNSAFE, "").replace(/\s+/g, " ").trim().slice(0, max);
}

const validSlippage = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= SLIPPAGE_MIN && value <= SLIPPAGE_MAX;

/** Turns anything into a valid profile. Unknown fields are dropped and bad values fall back to the default. */
export function sanitizeProfile(input: unknown): Profile {
  const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const favourites = Array.isArray(raw.favourites)
    ? [...new Set(raw.favourites.filter((f): f is string => typeof f === "string").map((f) => f.toUpperCase()))]
        .filter((f) => /^[A-Z0-9.]{1,12}$/.test(f))
        .slice(0, FAVOURITES_MAX)
    : [];
  return {
    name: text(raw.name, NAME_MAX),
    bio: text(raw.bio, BIO_MAX),
    accent: ACCENTS.some((a) => a.id === raw.accent) ? (raw.accent as string) : DEFAULT_PROFILE.accent,
    // A profile saved before the automatic mode existed chose a fixed value, and keeps it.
    slippageMode: raw.slippageMode === "auto" || raw.slippageMode === "fixed" ? raw.slippageMode : validSlippage(raw.slippage) ? "fixed" : "auto",
    slippage: validSlippage(raw.slippage) ? raw.slippage : DEFAULT_PROFILE.slippage,
    favourites,
  };
}

export const accentColor = (id: string) => (ACCENTS.find((a) => a.id === id) ?? ACCENTS[0]).color;

export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
