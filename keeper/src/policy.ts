// The keeper's rules, as pure functions: given what was read from the chain, what adjustment
// should a market have, and is it worth a transaction?

/** All fees and adjustments are in pips: 1,000,000 = 100%, 3000 = 0.30%. */
export type Rules = {
  /** The pool price may sit this far from the reference price before the fee is raised. */
  deviationThresholdPips: number;
  /** Fee added per pip of deviation beyond the threshold. 1 = the fee grows as fast as the gap. */
  deviationSlope: number;
  /** The most this keeper ever adds, whatever the band allows. */
  maxAdjustmentPips: number;
  /** A reference price older than this is not trusted. */
  staleAfterSeconds: number;
  /** Added when a market-hours pool is in its regular session but its reference price has stopped. */
  haltAdjustmentPips: number;
};

export type Policy = {
  /** How long each override lives. Short, so a stopped keeper hands the pool back to its model soon. */
  ttlSeconds: number;
  /** A live override with less time left than this is written again. */
  refreshBelowSeconds: number;
  /** A live override is replaced early only if the wanted adjustment differs by at least this. */
  hysteresisPips: number;
  maxWritesPerCycle: number;
  /** Multiply the reference price by the token's uiMultiplier (shares per token), when it has one. */
  useUiMultiplier: boolean;
  /** Bring the rewards gauge up to date for pools it has fallen far behind on. Default true. */
  pokeGauge?: boolean;
  /** The most rounds of following one cycle spends on a single pool. Default 8. */
  maxPokeRoundsPerPool?: number;
  /** The most rounds one cycle sends in all, which bounds the transaction's gas. Default 24. */
  maxPokeRoundsPerCycle?: number;
  /** Managed liquidity: `false` leaves the vaults alone; otherwise overrides of the default rules. */
  vaults?: false | Partial<import("./vault.ts").VaultRules>;
  /** Limit orders: `false` leaves them to others; otherwise overrides of the default rules. */
  orders?: false | Partial<import("./orders.ts").OrderRules>;
  default: Rules;
  categories: Record<string, Partial<Rules>>;
};

export const MODEL = { None: 0, MarketHours: 1, Volatility: 2, PegAware: 3 } as const;
export const SESSION = { Closed: 0, Extended: 1, Regular: 2 } as const;

export type Observation = {
  model: number;
  /** Only meaningful for market-hours pools. */
  session: number;
  bandMinFee: number;
  bandMaxFee: number;
  /** Quote tokens per base token in the pool, or undefined if the pool has no price. */
  poolPrice?: number;
  /** The same from the reference feed, or undefined if the feed gave no usable answer. */
  referencePrice?: number;
  /** Seconds since the reference price last changed. */
  referenceAge?: number;
  /** In-range liquidity. With none, no swap can happen and the fee does not matter. */
  liquidity: bigint;
};

export type Wanted = { adjustment: number; reason: string };

export function rulesFor(policy: Policy, category: string): Rules {
  return { ...policy.default, ...(policy.categories[category] ?? {}) };
}

/**
 * The adjustment a market should have right now. 0 means "leave it to the model".
 * The keeper only ever raises fees: a wrong reference price can then cost traders a higher fee
 * for a few minutes, but can never hand out cheap trades against the liquidity providers.
 */
export function wantedAdjustment(o: Observation, rules: Rules): Wanted {
  if (o.model === MODEL.None) return { adjustment: 0, reason: "pool has no fee model" };
  if (o.liquidity === 0n) return { adjustment: 0, reason: "no liquidity in range" };

  const width = o.bandMaxFee - o.bandMinFee;
  const cap = Math.min(rules.maxAdjustmentPips, width);
  if (cap <= 0) return { adjustment: 0, reason: "band leaves no room" };

  const stale = o.referencePrice === undefined || o.referenceAge === undefined || o.referenceAge > rules.staleAfterSeconds;
  if (stale) {
    // A stock that should be trading but whose price has stopped moving: an unscheduled halt or
    // closure that the on-chain calendar does not know about.
    if (o.model === MODEL.MarketHours && o.session === SESSION.Regular && rules.haltAdjustmentPips > 0) {
      return { adjustment: Math.min(rules.haltAdjustmentPips, cap), reason: "reference price stopped during the regular session" };
    }
    return { adjustment: 0, reason: "no fresh reference price" };
  }
  if (o.poolPrice === undefined || !(o.poolPrice > 0) || !(o.referencePrice! > 0)) {
    return { adjustment: 0, reason: "no usable price" };
  }

  const deviationPips = Math.abs(o.poolPrice / o.referencePrice! - 1) * 1_000_000;
  if (deviationPips <= rules.deviationThresholdPips) return { adjustment: 0, reason: "pool price is near the reference" };
  const raw = Math.round((deviationPips - rules.deviationThresholdPips) * rules.deviationSlope);
  const adjustment = Math.max(Math.min(raw, cap), 0);
  return {
    adjustment,
    reason: `pool price is ${(deviationPips / 10_000).toFixed(2)}% from the reference`,
  };
}

export type Live = { adjustment: number; secondsLeft: number };

/** Whether to send a transaction, given the override that is live now (if any). */
export function shouldWrite(wanted: number, live: Live | undefined, policy: Policy): { write: boolean; why: string } {
  // The keeper cannot clear an override (that is the emergency role's job) and the hook rejects
  // a zero adjustment, so an override that is no longer wanted is simply left to expire.
  if (wanted === 0) return { write: false, why: live ? "letting the live override expire" : "nothing to do" };
  if (!live) return { write: true, why: "no live override" };
  if (Math.abs(wanted - live.adjustment) >= policy.hysteresisPips) return { write: true, why: "wanted adjustment moved" };
  if (live.secondsLeft < policy.refreshBelowSeconds) return { write: true, why: "live override is about to expire" };
  return { write: false, why: "live override is close enough" };
}

/**
 * Rounds of `poke` a pool needs. A pool no more than one round behind is left alone: the next
 * swap or stake change brings it up to date by itself, and nothing is held back meanwhile.
 */
export function pokeRounds(stepsBehind: number, stepsPerRound: number, maxRounds: number): number {
  if (!(stepsPerRound > 0) || stepsBehind <= stepsPerRound) return 0;
  return Math.min(Math.ceil(stepsBehind / stepsPerRound), Math.max(maxRounds, 0));
}

export function checkPolicy(policy: Policy): void {
  const fail = (message: string): never => {
    throw new Error(`policy: ${message}`);
  };
  if (!(policy.ttlSeconds > 0 && policy.ttlSeconds <= 86_400)) fail("ttlSeconds must be between 1 and 86400 (the hook's limit)");
  if (!(policy.refreshBelowSeconds >= 0 && policy.refreshBelowSeconds < policy.ttlSeconds)) fail("refreshBelowSeconds must be below ttlSeconds");
  if (!(policy.hysteresisPips >= 0)) fail("hysteresisPips must not be negative");
  if (!(policy.maxWritesPerCycle >= 1)) fail("maxWritesPerCycle must be at least 1");
  for (const key of ["maxPokeRoundsPerPool", "maxPokeRoundsPerCycle"] as const) {
    const value = policy[key];
    if (value !== undefined && !(Number.isInteger(value) && value >= 1 && value <= 100)) fail(`${key} must be a whole number from 1 to 100`);
  }
  for (const [name, rules] of [["default", policy.default] as const, ...Object.keys(policy.categories).map((c) => [c, rulesFor(policy, c)] as const)]) {
    if (!(rules.deviationThresholdPips >= 0)) fail(`${name}: deviationThresholdPips must not be negative`);
    if (!(rules.deviationSlope >= 0)) fail(`${name}: deviationSlope must not be negative`);
    if (!(rules.maxAdjustmentPips >= 0 && rules.maxAdjustmentPips <= 8_388_607)) fail(`${name}: maxAdjustmentPips out of range`);
    if (!(rules.staleAfterSeconds > 0)) fail(`${name}: staleAfterSeconds must be positive`);
    if (!(rules.haltAdjustmentPips >= 0)) fail(`${name}: haltAdjustmentPips must not be negative`);
  }
}
