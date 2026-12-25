// The fee keeper. Each cycle it compares every watched pool's price with its reference price and,
// where the rules in policy.json call for it, writes a temporary fee adjustment to the hook.
// It also brings the rewards gauge up to date for pools whose price has jumped further than the
// gauge follows by itself, so that their rewards are not held back. Where a liquidity vault is
// deployed, it moves a vault's price range back over the price once the price has left it, and
// where limit orders are deployed it fills the ones the price has gone through.
//
//   node src/index.ts            watch and report only (nothing is sent)
//   node src/index.ts --send     also send the transactions
//   node src/index.ts --once     run a single cycle and exit
//
// Environment:
//   RPC_URL                        the chain's RPC endpoint (required)
//   KEEPER_DEPLOYMENT              deployment file (default ../dapp/src/generated/deployment.json)
//   KEEPER_POLICY                  rules file (default ./policy.json)
//   KEEPER_INTERVAL_SECONDS        pause between cycles (default 30)
//   KEEPER_KEYSTORE                encrypted keystore of the keeper account   } needed with --send
//   KEEPER_KEYSTORE_PASSWORD_FILE  file holding the keystore's password       }
//   KEEPER_UNLOCKED_ACCOUNT        instead of a keystore, on the local test network only
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { KEEPER_ROLE, authorityAbi, gaugeAbi, hookAbi, openMarkets, readMarket, watchable, type Deployment, type Market } from "./chain.ts";
import { checkPolicy, pokeRounds, rulesFor, shouldWrite, wantedAdjustment, type Policy } from "./policy.ts";
import { DEFAULT_ORDER_RULES, batches, checkOrderRules, fillableOrders, ordersAbi, type OrderRules } from "./orders.ts";
import { loadSigner } from "./signer.ts";
import { DEFAULT_VAULT_RULES, checkVaultRules, planMove, readVault, shouldRebalance, vaultAbi, type VaultRules, type Watch } from "./vault.ts";

const args = new Set(process.argv.slice(2));
const unknown = [...args].filter((a) => !["--send", "--once"].includes(a));
if (unknown.length) fatal(`unknown option ${unknown.join(" ")}`);
const SEND = args.has("--send");
const ONCE = args.has("--once");

function log(event: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}
function fatal(message: string): never {
  console.error(`keeper: ${message}`);
  process.exit(1);
}
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const readJson = <T,>(path: string): T => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    return fatal(`cannot read ${path}: ${(error as Error).message}`);
  }
};

const rpcUrl = process.env.RPC_URL ?? fatal("RPC_URL is not set");
const deployment = readJson<Deployment>(process.env.KEEPER_DEPLOYMENT ?? here("../../dapp/src/generated/deployment.json"));
const policy = readJson<Policy>(process.env.KEEPER_POLICY ?? here("../policy.json"));
try {
  checkPolicy(policy);
} catch (error) {
  fatal((error as Error).message);
}
const interval = Number(process.env.KEEPER_INTERVAL_SECONDS ?? 30);
if (!(interval >= 1)) fatal("KEEPER_INTERVAL_SECONDS must be at least 1");

const chain = defineChain({
  id: deployment.chainId,
  name: `chain ${deployment.chainId}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
});
const transport = http(rpcUrl, { batch: true });
const client = createPublicClient({ chain, transport });
const markets = watchable(deployment);
const open = openMarkets(deployment);
const gauge = policy.pokeGauge === false ? undefined : deployment.gauge;
const vault = policy.vaults === false ? undefined : deployment.vault;
const vaultRules: VaultRules = { ...DEFAULT_VAULT_RULES, ...(policy.vaults || {}) };
const limitOrders = policy.orders === false ? undefined : deployment.limitOrders;
const orderRules: OrderRules = { ...DEFAULT_ORDER_RULES, ...(policy.orders || {}) };
try {
  checkVaultRules(vaultRules);
  checkOrderRules(orderRules);
} catch (error) {
  fatal((error as Error).message);
}

const chainId = await client.getChainId().catch((error) => fatal(`cannot reach the RPC: ${(error as Error).message.split("\n")[0]}`));
if (chainId !== deployment.chainId) fatal(`the RPC is chain ${chainId}, the deployment is for chain ${deployment.chainId}`);

const signer = SEND ? safely(() => loadSigner(process.env, chainId)) : undefined;
const wallet = signer ? createWalletClient({ chain, transport, account: signer.account }) : undefined;
function safely<T>(load: () => T): T {
  try {
    return load();
  } catch (error) {
    return fatal((error as Error).message);
  }
}

// Poking the gauge is open to anyone; fee overrides and vault rebalances need the keeper role.
if (signer && deployment.authority && (markets.length > 0 || vault)) {
  const [isKeeper] = await client.readContract({
    address: deployment.authority,
    abi: authorityAbi,
    functionName: "hasRole",
    args: [KEEPER_ROLE, signer.address],
  });
  if (!isKeeper) fatal(`${signer.address} does not hold the keeper role; ask the admin to grant it`);
}

log("started", {
  chainId,
  mode: SEND ? "send" : "report only",
  account: signer?.address,
  signer: signer?.kind,
  watching: markets.length,
  gaugePools: gauge ? open.length : 0,
  vaultPools: vault ? open.length : 0,
  orderPools: limitOrders ? open.length : 0,
  skippedWithoutFeed: deployment.markets.filter((m) => m.opened).length - markets.length,
  intervalSeconds: interval,
});
if (markets.length === 0 && !((gauge || vault || limitOrders) && open.length > 0)) fatal("no open market has a reference price feed; nothing to watch");

// What a call costs depends on the block it lands in (how much time has passed, what a swap
// just changed), so an exact estimate can run out. Unused gas is not charged.
const withMargin = (estimate: bigint) => (estimate * 3n) / 2n + 50_000n;

const stepsPerRound = gauge
  ? Number(await client.readContract({ address: gauge, abi: gaugeAbi, functionName: "MAX_STEPS" }).catch(() => fatal("cannot read the gauge")))
  : 0;
const maxRoundsPerPool = policy.maxPokeRoundsPerPool ?? 8;
const maxRoundsPerCycle = policy.maxPokeRoundsPerCycle ?? 24;

/** Follows the price for pools the gauge is more than one round behind on. Returns rounds sent. */
async function pokeGauge(): Promise<number> {
  if (!gauge) return 0;
  const limit = BigInt(stepsPerRound * maxRoundsPerPool);
  const behind = await Promise.all(
    open.map((market) =>
      client
        .readContract({ address: gauge, abi: gaugeAbi, functionName: "stepsBehind", args: [market.id, limit] })
        .then(Number)
        .catch(() => 0),
    ),
  );
  const ids: Hex[] = [];
  const pools: Record<string, number> = {};
  // The pools furthest behind go first.
  const order = open.map((market, i) => ({ market, steps: behind[i] })).sort((a, b) => b.steps - a.steps);
  for (const { market, steps } of order) {
    const rounds = Math.min(pokeRounds(steps, stepsPerRound, maxRoundsPerPool), maxRoundsPerCycle - ids.length);
    if (rounds <= 0) continue;
    pools[market.base] = steps;
    for (let i = 0; i < rounds; i++) ids.push(market.id);
  }
  if (ids.length === 0) return 0;
  const call = { address: gauge, abi: gaugeAbi, functionName: "poke", args: [ids] } as const;
  try {
    if (!wallet || !signer) {
      log("would poke", { stepsBehind: pools, rounds: ids.length });
      return 0;
    }
    const { request } = await client.simulateContract({ ...call, account: signer.account });
    const hash: Hex = await wallet.writeContract({ ...request, gas: withMargin(await client.estimateContractGas({ ...call, account: signer.account })) });
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error("the transaction reverted");
    log("poked", { stepsBehind: pools, rounds: ids.length, hash });
    return ids.length;
  } catch (error) {
    log("poke failed", { stepsBehind: pools, error: (error as Error).message.split("\n")[0] });
    return 0;
  }
}

const rebalanceInterval = vault
  ? Number(await client.readContract({ address: vault, abi: vaultAbi, functionName: "REBALANCE_INTERVAL" }).catch(() => fatal("cannot read the vault")))
  : 0;
const watches = new Map<Hex, Watch>();

/** Moves the ranges of vaults whose price has left them and settled. Returns how many were moved. */
async function rebalanceVaults(now: bigint, ratios: Map<Hex, number>): Promise<number> {
  if (!vault) return 0;
  const target = { ...deployment, vault };
  let moved = 0;
  for (const market of open) {
    if (moved >= vaultRules.maxPerCycle) break;
    try {
      const state = await readVault(client, target, market);
      const verdict = shouldRebalance(state.vault, state.pool, watches.get(market.id), vaultRules, Number(now), rebalanceInterval, ratios.get(market.id));
      if (verdict.watch) watches.set(market.id, verdict.watch);
      else watches.delete(market.id);
      if (verdict.watch) log("vault", { market: market.base, tick: state.pool.tick, range: [state.vault.tickLower, state.vault.tickUpper], action: verdict.act ? "move" : "wait", why: verdict.why });
      if (!verdict.act) continue;

      const move = planMove(state.vault, state.pool, market.tickSpacing, vaultRules);
      if ("skip" in move) {
        log("vault skipped", { market: market.base, why: move.skip });
        continue;
      }
      const summary = { market: market.base, range: [move.tickLower, move.tickLower + 2 * state.vault.halfWidth], sell: move.zeroForOne ? "currency0" : "currency1", swapAmount: move.swapAmount.toString(), expectedTick: move.plan.tickAfter };
      const call = {
        address: vault,
        abi: vaultAbi,
        functionName: "rebalance",
        args: [state.key, move.tickLower, move.zeroForOne, move.swapAmount, move.minTick, move.maxTick, move.minLiquidity],
      } as const;
      if (!wallet || !signer) {
        log("would rebalance", summary);
        continue;
      }
      const { request } = await client.simulateContract({ ...call, account: signer.account });
      const hash: Hex = await wallet.writeContract({ ...request, gas: withMargin(await client.estimateContractGas({ ...call, account: signer.account })) });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new Error("the transaction reverted");
      moved++;
      watches.delete(market.id);
      log("rebalanced", { ...summary, hash });
    } catch (error) {
      log("vault failed", { market: market.base, error: (error as Error).message.split("\n")[0] });
    }
  }
  return moved;
}

/** Fills the limit orders the price has gone all the way through. Returns how many were filled. */
async function fillOrders(): Promise<number> {
  if (!limitOrders) return 0;
  const ready: bigint[] = [];
  const pools: Record<string, number> = {};
  for (const market of open) {
    try {
      const ids = await fillableOrders(client, limitOrders, market.id, orderRules);
      if (ids.length > 0) pools[market.base] = ids.length;
      ready.push(...ids);
    } catch (error) {
      log("orders read failed", { market: market.base, error: (error as Error).message.split("\n")[0] });
    }
  }
  if (ready.length === 0) return 0;
  const { send, deferred } = batches(ready, orderRules);
  if (!wallet || !signer) {
    log("would fill", { orders: pools, deferred });
    return 0;
  }
  let filled = 0;
  for (const ids of send) {
    const contract = { address: limitOrders, abi: ordersAbi, functionName: "fill" } as const;
    try {
      const { result } = await client.simulateContract({ ...contract, args: [ids, 0n], account: signer.account });
      // Someone else got there first, or the price moved back: nothing to pay gas for.
      if (result === 0n) continue;
      // Asking for that many makes the gas estimate one that really fills them: a fill that runs
      // out of gas is otherwise skipped like an order that is not ready.
      const call = { ...contract, args: [ids, result] } as const;
      const { request } = await client.simulateContract({ ...call, account: signer.account });
      const hash: Hex = await wallet.writeContract({ ...request, gas: withMargin(await client.estimateContractGas({ ...call, account: signer.account })) });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new Error("the transaction reverted");
      filled += Number(result);
      log("filled", { orders: ids.map(String), filled: Number(result), hash });
    } catch (error) {
      log("fill failed", { orders: ids.map(String), error: (error as Error).message.split("\n")[0] });
    }
  }
  if (deferred > 0) log("fills deferred", { deferred });
  return filled;
}

type Plan = { market: Market; adjustment: number; reason: string; why: string; change: number };

async function cycle() {
  const now = (await client.getBlock()).timestamp;
  const plans: Plan[] = [];
  // Pool price over reference price, for the markets that have a fresh reference.
  const ratios = new Map<Hex, number>();
  let failed = 0;

  await Promise.all(
    markets.map(async (market) => {
      try {
        const { observation, live } = await readMarket(client, deployment, market, now, policy.useUiMultiplier);
        const rules = rulesFor(policy, market.category);
        if (observation.poolPrice && observation.referencePrice && (observation.referenceAge ?? Infinity) <= rules.staleAfterSeconds) {
          ratios.set(market.id, observation.poolPrice / observation.referencePrice);
        }
        const wanted = wantedAdjustment(observation, rules);
        const decision = shouldWrite(wanted.adjustment, live, policy);
        if (wanted.adjustment !== 0 || live) {
          log("market", {
            market: market.base,
            poolPrice: observation.poolPrice,
            referencePrice: observation.referencePrice,
            referenceAgeSeconds: observation.referenceAge,
            wantedPips: wanted.adjustment,
            reason: wanted.reason,
            livePips: live?.adjustment,
            liveSecondsLeft: live?.secondsLeft,
            action: decision.write ? "write" : "none",
            why: decision.why,
          });
        }
        if (decision.write) {
          plans.push({ market, adjustment: wanted.adjustment, reason: wanted.reason, why: decision.why, change: Math.abs(wanted.adjustment - (live?.adjustment ?? 0)) });
        }
      } catch (error) {
        failed++;
        log("read failed", { market: market.base, error: (error as Error).message.split("\n")[0] });
      }
    }),
  );

  // The biggest changes go first when there are more than one cycle may send.
  plans.sort((a, b) => b.change - a.change);
  const sending = plans.slice(0, policy.maxWritesPerCycle);
  let written = 0;
  for (const plan of sending) {
    const call = {
      address: deployment.hook,
      abi: hookAbi,
      functionName: "setOverride",
      args: [plan.market.id, plan.adjustment, policy.ttlSeconds],
    } as const;
    try {
      if (!wallet || !signer) {
        log("would write", { market: plan.market.base, adjustmentPips: plan.adjustment, ttlSeconds: policy.ttlSeconds, reason: plan.reason });
        continue;
      }
      // Simulated first, so a call that would revert costs nothing.
      const { request } = await client.simulateContract({ ...call, account: signer.account });
      const hash: Hex = await wallet.writeContract({ ...request, gas: withMargin(await client.estimateContractGas({ ...call, account: signer.account })) });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new Error("the transaction reverted");
      written++;
      log("written", { market: plan.market.base, adjustmentPips: plan.adjustment, ttlSeconds: policy.ttlSeconds, reason: plan.reason, hash });
    } catch (error) {
      log("write failed", { market: plan.market.base, adjustmentPips: plan.adjustment, error: (error as Error).message.split("\n")[0] });
    }
  }
  const pokeRoundsSent = await pokeGauge();
  const rebalanced = await rebalanceVaults(now, ratios);
  const ordersFilled = await fillOrders();
  log("cycle", { chainTime: Number(now), watched: markets.length, readFailed: failed, wanted: plans.length, written, deferred: plans.length - sending.length, pokeRounds: pokeRoundsSent, rebalanced, ordersFilled });
}

let stopping = false;
let wake: (() => void) | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopping = true;
    wake?.();
  });
}

do {
  try {
    await cycle();
  } catch (error) {
    // A cycle that fails as a whole (the RPC is down, say) is retried on the next tick. Overrides
    // already written simply expire, so the pools fall back to their models on their own.
    log("cycle failed", { error: (error as Error).message.split("\n")[0] });
  }
  if (ONCE || stopping) break;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, interval * 1000);
    wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
} while (!stopping);
log("stopped");
