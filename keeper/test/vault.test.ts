import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_VAULT_RULES, planMove, shouldRebalance, type PoolState, type VaultState } from "../src/vault.ts";
import { balancingSwap, liquidityFor, sqrtAtTick, tickAtSqrt, toUnits, unitAmounts } from "../src/vaultMath.ts";

const Q96 = 2 ** 96;
const x96 = (tick: number) => BigInt(Math.floor(sqrtAtTick(tick) * Q96));
const base = { poolLiquidity: 1e24, feeZeroForOne: 3000, feeOneForZero: 3000 };

/** Value in token1 of what the plan leaves undeployed, as a share of everything. */
function leftover(input: Parameters<typeof balancingSwap>[0], plan: ReturnType<typeof balancingSwap>) {
  const net = plan.swapAmount * (1 - 3000 / 1e6);
  const L = input.poolLiquidity;
  let a0 = input.amount0;
  let a1 = input.amount1;
  if (plan.zeroForOne) {
    a0 -= plan.swapAmount;
    a1 += L * (input.sqrt - plan.sqrtAfter);
    assert.ok(Math.abs(plan.sqrtAfter - (L * input.sqrt) / (L + net * input.sqrt)) < 1e-12);
  } else {
    a1 -= plan.swapAmount;
    a0 += L * (1 / input.sqrt - 1 / plan.sqrtAfter);
  }
  const unit = unitAmounts(plan.sqrtAfter, plan.tickLower, plan.tickUpper);
  const liquidity = liquidityFor(plan.sqrtAfter, plan.tickLower, plan.tickUpper, a0, a1);
  const price = plan.sqrtAfter ** 2;
  const idle = (a0 - liquidity * unit.amount0) * price + (a1 - liquidity * unit.amount1);
  return idle / (a0 * price + a1);
}

test("the dApp's copy of the arithmetic is the keeper's", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.equal(read("../../dapp/src/lib/vaultMath.ts"), read("../src/vaultMath.ts"));
});

test("one token is split to fit a range around the price", () => {
  const input = { ...base, sqrt: 1, amount0: 100e18, amount1: 0, tickLower: -600, tickUpper: 600 };
  const plan = balancingSwap(input);
  assert.equal(plan.zeroForOne, true);
  // About half: the fee asks for a little more, the price the sale moves for a little less.
  assert.ok(plan.swapAmount > 49.9e18 && plan.swapAmount < 50.2e18, String(plan.swapAmount));
  assert.ok(Math.abs(leftover(input, plan)) < 1e-9);

  const other = balancingSwap({ ...input, amount0: 0, amount1: 100e18 });
  assert.equal(other.zeroForOne, false);
  assert.ok(Math.abs(leftover({ ...input, amount0: 0, amount1: 100e18 }, other)) < 1e-9);
});

test("amounts that already fit are not swapped", () => {
  const unit = unitAmounts(1, -600, 600);
  const plan = balancingSwap({ ...base, sqrt: 1, amount0: unit.amount0 * 1e20, amount1: unit.amount1 * 1e20, tickLower: -600, tickUpper: 600 });
  assert.ok(plan.swapAmount < 1e8, String(plan.swapAmount));
  assert.ok(Math.abs(plan.liquidity - 1e20) / 1e20 < 1e-9);
});

test("a range the price sits off-centre in takes an uneven split", () => {
  const input = { ...base, sqrt: sqrtAtTick(500), amount0: 0, amount1: 100e18, tickLower: -600, tickUpper: 600 };
  const plan = balancingSwap(input);
  // Near the top of the range most of the value stays in token1.
  assert.ok(plan.swapAmount < 15e18, String(plan.swapAmount));
  assert.ok(Math.abs(leftover(input, plan)) < 1e-9);
});

test("a range the price is outside needs one token only", () => {
  const above = balancingSwap({ ...base, sqrt: sqrtAtTick(900), amount0: 10e18, amount1: 10e18, tickLower: -600, tickUpper: 600 });
  assert.equal(above.zeroForOne, true);
  assert.ok(Math.abs(above.swapAmount - 10e18) < 1e6);
});

test("price impact is counted in a shallow pool", () => {
  const input = { ...base, poolLiquidity: 2e21, sqrt: 1, amount0: 100e18, amount1: 0, tickLower: -600, tickUpper: 600 };
  const plan = balancingSwap(input);
  assert.ok(plan.tickAfter < -200 && plan.tickAfter > -600, String(plan.tickAfter));
  // Selling moves the price down the range, where less needs selling: well under half.
  assert.ok(plan.swapAmount < 40e18, String(plan.swapAmount));
  assert.ok(Math.abs(leftover(input, plan)) < 1e-9);
});

test("a depositor's part of the undeployed tokens is set aside", () => {
  const input = { ...base, sqrt: 1, amount0: 100e18, amount1: 0, tickLower: -600, tickUpper: 600 };
  const plain = balancingSwap(input);
  const withIdle = balancingSwap({ ...input, extra1: unitAmounts(1, -600, 600).amount1 * 0.01 });
  // More token1 is needed per unit of liquidity, so more is sold and less liquidity is formed.
  assert.ok(withIdle.swapAmount > plain.swapAmount);
  assert.ok(withIdle.liquidity < plain.liquidity);
});

test("a rebalance centres the new range on the price the swap leaves", () => {
  const input = { ...base, sqrt: sqrtAtTick(905), amount0: 0, amount1: 200e18, tickLower: -600, tickUpper: 600, centred: { tickSpacing: 60 } };
  const plan = balancingSwap(input);
  assert.equal(plan.zeroForOne, false);
  assert.equal(plan.tickLower % 60, 0);
  assert.equal(plan.tickUpper - plan.tickLower, 1200);
  assert.ok(plan.tickLower <= plan.tickAfter && plan.tickAfter < plan.tickUpper);
  assert.ok(Math.abs(leftover(input, plan)) < 1e-9);
});

test("ticks and units convert as the chain's do", () => {
  assert.equal(tickAtSqrt(sqrtAtTick(-61) * 1.000001), -61);
  assert.equal(toUnits(0), 0n);
  assert.equal(toUnits(-5), 0n);
  assert.equal(toUnits(1e24, 0), 10n ** 24n);
  assert.ok(toUnits(1e24) < 10n ** 24n && toUnits(1e24) > 999_998n * 10n ** 18n);
});

const vault: VaultState = { tickLower: -600, tickUpper: 600, halfWidth: 600, maxMove: 300, maxFee: 5000, lastRebalance: 0, liquidity: 10n ** 21n, totalShares: 10n ** 21n, idle0: 0n, idle1: 0n };
const pool = (tick: number, extra: Partial<PoolState> = {}): PoolState => ({ sqrtPriceX96: x96(tick), tick, liquidity: 10n ** 24n, feeZeroForOne: 3000, feeOneForZero: 3000, ...extra });
const rules = DEFAULT_VAULT_RULES;

test("a vault in range, empty or absent is left alone", () => {
  assert.equal(shouldRebalance(vault, pool(100), undefined, rules, 1000, 600, undefined).why, "in range");
  assert.equal(shouldRebalance({ ...vault, totalShares: 0n }, pool(900), undefined, rules, 1000, 600, undefined).why, "empty");
  assert.equal(shouldRebalance({ ...vault, halfWidth: 0 }, pool(900), undefined, rules, 1000, 600, undefined).why, "no vault");
  // Coming back into range forgets what was being counted.
  assert.equal(shouldRebalance(vault, pool(100), { outsideCycles: 2, lastTick: 900 }, rules, 1000, 600, undefined).watch, undefined);
});

test("a range is moved only after the price has settled outside it", () => {
  let verdict = shouldRebalance(vault, pool(900), undefined, rules, 1000, 600, undefined);
  assert.deepEqual([verdict.act, verdict.watch], [false, { outsideCycles: 1, lastTick: 900 }]);
  verdict = shouldRebalance(vault, pool(910), verdict.watch, rules, 1030, 600, undefined);
  assert.equal(verdict.watch?.outsideCycles, 2);
  // A jump starts the count again.
  const jumped = shouldRebalance(vault, pool(1400), verdict.watch, rules, 1060, 600, undefined);
  assert.deepEqual([jumped.act, jumped.watch?.outsideCycles], [false, 1]);
  verdict = shouldRebalance(vault, pool(905), verdict.watch, rules, 1060, 600, undefined);
  assert.deepEqual([verdict.act, verdict.why], [true, "out of range"]);
});

test("a settled price still waits for the interval and the reference price", () => {
  const settled = { outsideCycles: 5, lastTick: 900 };
  assert.equal(shouldRebalance({ ...vault, lastRebalance: 900 }, pool(900), settled, rules, 1000, 600, undefined).why, "too soon after the last move");
  assert.equal(shouldRebalance(vault, pool(900), settled, rules, 1000, 600, 1.05).act, false);
  assert.equal(shouldRebalance(vault, pool(900), settled, rules, 1000, 600, 1.005).act, true);
  // In range but with nothing deployed: put it back to work.
  assert.equal(shouldRebalance({ ...vault, liquidity: 0n, idle1: 10n ** 18n }, pool(0), { outsideCycles: 5, lastTick: 0 }, rules, 1000, 600, undefined).why, "undeployed");
});

test("the planned move fits the contract's rules", () => {
  // Above the range the vault holds token1 only.
  const move = planMove(vault, pool(900), 60, rules);
  assert.ok(!("skip" in move));
  if ("skip" in move) return;
  assert.equal(move.zeroForOne, false);
  assert.equal(move.tickLower % 60, 0);
  assert.ok(move.tickLower <= move.minTick && move.maxTick < move.tickLower + 1200);
  assert.ok(move.minTick <= move.plan.tickAfter && move.plan.tickAfter <= move.maxTick);
  const held = unitAmounts(sqrtAtTick(900), -600, 600).amount1 * 1e21;
  assert.ok(move.swapAmount > 0n && Number(move.swapAmount) < held * 0.52 && Number(move.swapAmount) > held * 0.45);
  assert.ok(move.minLiquidity > 0n);
});

test("a move the vault would refuse is not sent", () => {
  const dear = planMove(vault, pool(900, { feeOneForZero: 9000 }), 60, rules);
  assert.ok("skip" in dear && dear.skip.includes("fee"));
  // The vault is nearly all of this pool: its own swap would push the price too far.
  const shallow = planMove(vault, pool(900, { liquidity: 10n ** 20n }), 60, rules);
  assert.ok("skip" in shallow && shallow.skip.includes("price"));
});
