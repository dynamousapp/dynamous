import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MODEL, SESSION, checkPolicy, pokeRounds, rulesFor, shouldWrite, wantedAdjustment, type Observation, type Policy } from "../src/policy.ts";

const policy: Policy = JSON.parse(readFileSync(new URL("../policy.json", import.meta.url), "utf8"));
const rules = rulesFor(policy, "stock");
const base: Observation = {
  model: MODEL.MarketHours,
  session: SESSION.Regular,
  bandMinFee: 3000,
  bandMaxFee: 30_000,
  poolPrice: 100,
  referencePrice: 100,
  referenceAge: 30,
  liquidity: 1n,
};

test("the shipped policy is valid", () => checkPolicy(policy));

test("a pool at the reference price is left to its model", () => {
  assert.equal(wantedAdjustment(base, rules).adjustment, 0);
  assert.equal(wantedAdjustment({ ...base, poolPrice: 100.4 }, rules).adjustment, 0);
});

test("the fee rises with the gap beyond the threshold, in either direction", () => {
  // 2% away, 0.5% tolerated: +1.5%.
  assert.equal(wantedAdjustment({ ...base, poolPrice: 102 }, rules).adjustment, 15_000);
  assert.equal(wantedAdjustment({ ...base, poolPrice: 98 }, rules).adjustment, 15_000);
});

test("the adjustment never exceeds the policy cap or the band's width", () => {
  assert.equal(wantedAdjustment({ ...base, poolPrice: 150 }, rules).adjustment, 20_000);
  assert.equal(wantedAdjustment({ ...base, poolPrice: 150, bandMaxFee: 8000 }, rules).adjustment, 5000);
  assert.equal(wantedAdjustment({ ...base, poolPrice: 150, bandMaxFee: 3000 }, rules).adjustment, 0);
});

test("it never lowers a fee", () => {
  for (const poolPrice of [1, 50, 99, 100, 101, 200, 1e9]) {
    assert.ok(wantedAdjustment({ ...base, poolPrice }, rules).adjustment >= 0);
  }
});

test("a stopped reference price in the regular session means a halt", () => {
  const halted = { ...base, referenceAge: 7200 };
  assert.equal(wantedAdjustment(halted, rules).adjustment, 10_000);
  // Outside the regular session the calendar already charges more, so nothing is added.
  assert.equal(wantedAdjustment({ ...halted, session: SESSION.Closed }, rules).adjustment, 0);
  assert.equal(wantedAdjustment({ ...halted, session: SESSION.Extended }, rules).adjustment, 0);
  // A crypto pool has no session; a stale price there is just not acted on.
  assert.equal(wantedAdjustment({ ...halted, model: MODEL.Volatility }, rulesFor(policy, "crypto")).adjustment, 0);
});

test("bad or missing data is never acted on", () => {
  assert.equal(wantedAdjustment({ ...base, poolPrice: 150, liquidity: 0n }, rules).adjustment, 0);
  assert.equal(wantedAdjustment({ ...base, poolPrice: 150, model: MODEL.None }, rules).adjustment, 0);
  assert.equal(wantedAdjustment({ ...base, poolPrice: undefined }, rules).adjustment, 0);
  assert.equal(wantedAdjustment({ ...base, poolPrice: 150, referencePrice: 0 }, rules).adjustment, 0);
  assert.equal(wantedAdjustment({ ...base, poolPrice: Number.NaN }, rules).adjustment, 0);
});

test("categories override the defaults", () => {
  assert.equal(rulesFor(policy, "crypto").deviationThresholdPips, 3000);
  assert.equal(rulesFor(policy, "crypto").staleAfterSeconds, policy.default.staleAfterSeconds);
  assert.deepEqual(rulesFor(policy, "unknown"), policy.default);
});

test("writes happen only when they change something", () => {
  assert.equal(shouldWrite(0, undefined, policy).write, false);
  assert.equal(shouldWrite(0, { adjustment: 9000, secondsLeft: 500 }, policy).write, false);
  assert.equal(shouldWrite(9000, undefined, policy).write, true);
  assert.equal(shouldWrite(9000, { adjustment: 9000, secondsLeft: 500 }, policy).write, false);
  assert.equal(shouldWrite(9300, { adjustment: 9000, secondsLeft: 500 }, policy).write, false);
  assert.equal(shouldWrite(9500, { adjustment: 9000, secondsLeft: 500 }, policy).write, true);
  assert.equal(shouldWrite(9000, { adjustment: 9000, secondsLeft: 100 }, policy).write, true);
});

test("the gauge is poked only when one round would not catch it up", () => {
  assert.equal(pokeRounds(0, 16, 8), 0);
  assert.equal(pokeRounds(16, 16, 8), 0);
  assert.equal(pokeRounds(17, 16, 8), 2);
  assert.equal(pokeRounds(48, 16, 8), 3);
  assert.equal(pokeRounds(1000, 16, 8), 8);
  assert.equal(pokeRounds(1000, 0, 8), 0);
});

test("a broken policy is rejected", () => {
  assert.throws(() => checkPolicy({ ...policy, maxPokeRoundsPerPool: 0 }));
  assert.throws(() => checkPolicy({ ...policy, ttlSeconds: 90_000 }));
  assert.throws(() => checkPolicy({ ...policy, refreshBelowSeconds: 600 }));
  assert.throws(() => checkPolicy({ ...policy, default: { ...policy.default, deviationSlope: -1 } }));
});
