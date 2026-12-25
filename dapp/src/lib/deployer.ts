// The deployment, step by step, for the /deploy page. It does in the browser what
// script/DeployMainnet.s.sol and script/ConfigureMarkets.s.sol do from the command line, with the
// visitor's own wallet signing every transaction. Keep the three in step when one changes.
import {
  concatHex,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAbiItem,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  parseUnits,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { hookAbi } from "@/generated/hookAbi";

export const ROBINHOOD_CHAIN = 4663;
/** Uniswap v4 PoolManager on Robinhood Chain, as listed in Uniswap's deployment docs. */
export const ROBINHOOD_POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
/** The deterministic deployment proxy the hook is created through, so its address can be chosen. */
export const CREATE2_FACTORY: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
/** Optional: bundles reads and pool openings when the chain has it. */
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

export const ROLE = { admin: 0n, keeper: 1n, emergency: 2n, voter: 3n, minter: 4n, emission: 5n, lister: 6n } as const;
const DYNAMIC_FEE_FLAG = 0x800000;
const TICK_SPACING = 60;
// beforeInitialize, beforeAddLiquidity and beforeSwap: the permissions the hook's address has to encode.
const HOOK_FLAGS = (1n << 13n) | (1n << 11n) | (1n << 7n);
const HOOK_FLAG_MASK = (1n << 14n) - 1n;
const MIN_SQRT_PRICE = 4295128739n;
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
/** A feed older than this is ignored. Stock feeds stop over a long weekend. */
const MAX_FEED_AGE = 4n * 24n * 3600n;

export const authorityAbi = parseAbi([
  "function multicall(bytes[] data) returns (bytes[])",
  "function execute(address target, bytes data) payable returns (uint32)",
  "function setTargetFunctionRole(address target, bytes4[] selectors, uint64 roleId)",
  "function grantRole(uint64 roleId, address account, uint32 executionDelay)",
  "function revokeRole(uint64 roleId, address account)",
  "function renounceRole(uint64 roleId, address callerConfirmation)",
  "function hasRole(uint64 roleId, address account) view returns (bool isMember, uint32 executionDelay)",
  "function getTargetFunctionRole(address target, bytes4 selector) view returns (uint64)",
]);
const tokenAbi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function mint(address to, uint256 amount)",
]);
const feedAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)",
]);
const managerAbi = parseAbi([
  "function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)",
]);
const stateViewAbi = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)"]);
const multicall3Abi = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
]);

export type ContractKey =
  | "authority"
  | "hook"
  | "swapRouter"
  | "stateView"
  | "govToken"
  | "votingEscrow"
  | "voter"
  | "gauge"
  | "rebaseDistributor"
  | "minter";
/** `vault` (managed liquidity), `limitOrders` and `listings` (community markets) are optional, and added after everything else. */
export type Addresses = Partial<Record<ContractKey | "vault" | "limitOrders" | "listings", Address>>;

export type Artifacts = {
  contracts: Record<string, { abi: unknown[]; bytecode: string }>;
  catalogues: Record<string, Catalogue>;
};
export type Asset = { addr: string; category: string; feed: string; name: string; priceE6: number; symbol: string };
export type Catalogue = { chainId: number; quote: string; quoteSymbol: string; markets: Asset[] };

export type Settings = {
  /** Highest swap fee the hook can ever charge, in pips. */
  hardCap: number;
  /** Governance tokens minted once, in whole tokens. */
  initialSupply: string;
  recipient: string;
  keeper: string;
  emergency: string;
  /** New York's offset from UTC, in hours. */
  utcOffset: number;
};

export type Clients = { publicClient: PublicClient; walletClient: WalletClient; account: Address };
type Context = { manager: Address; addresses: Addresses; settings: Settings; account: Address };

const need = (addresses: Addresses, key: keyof Addresses): Address => {
  const value = addresses[key];
  if (!value) throw new Error(`${key} is not deployed yet`);
  return value;
};

/** The contracts, in the order they are created. Each one's arguments come from the ones before it. */
export const DEPLOY_STEPS: { key: ContractKey; contract: string; label: string; args: (c: Context) => unknown[] }[] = [
  { key: "authority", contract: "AccessManager", label: "Access manager", args: (c) => [c.account] },
  { key: "hook", contract: "LiquidityHook", label: "Fee and liquidity hook", args: (c) => [c.manager, need(c.addresses, "authority"), c.settings.hardCap] },
  { key: "swapRouter", contract: "SwapRouter", label: "Swap router", args: (c) => [c.manager] },
  { key: "stateView", contract: "StateView", label: "Price lens", args: (c) => [c.manager] },
  { key: "govToken", contract: "GovToken", label: "DYN token", args: (c) => [need(c.addresses, "authority")] },
  { key: "votingEscrow", contract: "VotingEscrow", label: "Voting escrow (veDYN)", args: (c) => [need(c.addresses, "govToken")] },
  { key: "voter", contract: "Voter", label: "Voter", args: (c) => [need(c.addresses, "votingEscrow"), need(c.addresses, "hook"), need(c.addresses, "authority")] },
  { key: "gauge", contract: "Gauge", label: "Rewards gauge", args: (c) => [need(c.addresses, "govToken"), need(c.addresses, "voter"), need(c.addresses, "authority")] },
  {
    key: "rebaseDistributor",
    contract: "RebaseDistributor",
    label: "Rebase distributor",
    args: (c) => [need(c.addresses, "govToken"), need(c.addresses, "voter"), need(c.addresses, "authority")],
  },
  {
    key: "minter",
    contract: "Minter",
    label: "Minter",
    args: (c) => [need(c.addresses, "govToken"), need(c.addresses, "voter"), need(c.addresses, "gauge"), need(c.addresses, "rebaseDistributor")],
  },
];

/** Sends a transaction with a 20% gas margin and waits for it. Throws when it reverts. */
async function send(clients: Clients, tx: { to?: Address; data: Hex }): Promise<TransactionReceipt> {
  const { publicClient, walletClient, account } = clients;
  const estimate = await publicClient.estimateGas({ account, ...tx });
  const hash = await walletClient.sendTransaction({ account, chain: walletClient.chain, ...tx, gas: (estimate * 12n) / 10n });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("The transaction was mined but reverted.");
  return receipt;
}

const hasCode = async (client: PublicClient, address: Address) => ((await client.getCode({ address })) ?? "0x") !== "0x";

/**
 * Finds a CREATE2 salt that puts the hook at an address whose low bits spell its permissions.
 * About one salt in 16,000 fits; the loop yields now and then so the page stays responsive.
 */
export async function mineHookSalt(initCode: Hex): Promise<{ salt: Hex; address: Address }> {
  const initHash = keccak256(initCode);
  for (let i = 0; i < 2_000_000; i++) {
    const salt = pad(toHex(i), { size: 32 });
    const hash = keccak256(concatHex(["0xff", CREATE2_FACTORY, salt, initHash]));
    if ((BigInt(`0x${hash.slice(-4)}`) & HOOK_FLAG_MASK) === HOOK_FLAGS) return { salt, address: getAddress(`0x${hash.slice(-40)}`) };
    if (i % 4000 === 3999) await new Promise((resolve) => setTimeout(resolve));
  }
  throw new Error("No hook address found. Try again.");
}

/** Creates the next contract and returns its address. */
export async function deployContract(clients: Clients, artifacts: Artifacts, context: Context, key: ContractKey): Promise<Address> {
  const step = DEPLOY_STEPS.find((s) => s.key === key)!;
  const artifact = artifacts.contracts[step.contract];
  const initCode = encodeDeployData({ abi: artifact.abi as Abi, bytecode: artifact.bytecode as Hex, args: step.args(context) });

  if (key !== "hook") {
    const receipt = await send(clients, { data: initCode });
    if (!receipt.contractAddress) throw new Error("The transaction created no contract.");
    const created = getAddress(receipt.contractAddress);
    // The escrow is told which voter to read, once, by the wallet that deployed it. Until then it
    // refuses to merge or split locks.
    if (key === "voter") {
      await send(clients, { to: need(context.addresses, "votingEscrow"), data: encodeFunctionData({ abi: escrowAbi, functionName: "setVoter", args: [created] }) });
    }
    return created;
  }
  if (!(await hasCode(clients.publicClient, CREATE2_FACTORY))) throw new Error("This chain has no deterministic deployment proxy, which the hook needs.");
  const { salt, address } = await mineHookSalt(initCode);
  // Same bytecode and arguments give the same address, so code already there is this very hook.
  if (await hasCode(clients.publicClient, address)) return address;
  await send(clients, { to: CREATE2_FACTORY, data: concatHex([salt, initCode]) });
  if (!(await hasCode(clients.publicClient, address))) throw new Error("The hook was not created at the expected address.");
  return address;
}

/** Whether the swap router at `address` can chain pools. The first version, for one pool only, has no such constant. */
export async function routerChainsPools(client: PublicClient, address: Address): Promise<boolean> {
  try {
    const hops = await client.readContract({ address, abi: parseAbi(["function MAX_HOPS() view returns (uint256)"]), functionName: "MAX_HOPS" });
    return hops >= 2n;
  } catch {
    return false;
  }
}

const escrowAbi = parseAbi([
  "function setVoter(address voter)",
  "function PERMANENT() view returns (uint64)",
  "function totalLocked() view returns (uint256)",
]);
const voterSetupAbi = parseAbi([
  "function setIncentiveToken(address token, bool allowed)",
  "function setVotable(bytes32[] pools, bool allowed)",
  "function isVotable(bytes32 pool) view returns (bool)",
]);

/** The contracts that hang off the vote escrow, in the order they are created. Replacing the escrow means replacing them all. */
export const VOTING_KEYS = ["votingEscrow", "voter", "gauge", "rebaseDistributor", "minter"] as const;
export type VotingAddresses = Partial<Record<(typeof VOTING_KEYS)[number], Address>>;

/**
 * Whether the vote escrow at `address` has permanent locks, merging and splitting. The first
 * version has no such constant. `locked` is what it holds: locks do not move to a new escrow.
 */
export async function escrowState(client: PublicClient, address: Address): Promise<{ current: boolean; locked: bigint }> {
  const locked = await client.readContract({ address, abi: escrowAbi, functionName: "totalLocked" });
  try {
    await client.readContract({ address, abi: escrowAbi, functionName: "PERMANENT" });
    return { current: true, locked };
  } catch {
    return { current: false, locked };
  }
}

const selector = (name: string) => toFunctionSelector(getAbiItem({ abi: hookAbi as Abi, name }) as AbiFunction);
const call = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: authorityAbi as Abi, functionName, args });
const through = (target: Address, data: Hex) => call("execute", [target, data]);

export const toWei = (tokens: string) => parseUnits(tokens.trim() || "0", 18);

/** The roles the voting contracts need, and the tokens the voter accepts as incentives. */
function votingRoles(hook: Address, gov: Address, quote: Address | undefined, v: Required<VotingAddresses>): Hex[] {
  const allow = (token: Address) => through(v.voter, encodeFunctionData({ abi: voterSetupAbi, functionName: "setIncentiveToken", args: [token, true] }));
  return [
    call("grantRole", [ROLE.voter, v.voter, 0]),
    call("grantRole", [ROLE.minter, v.minter, 0]),
    call("setTargetFunctionRole", [v.gauge, [toFunctionSelector("notifyEmission(uint256,uint256)")], ROLE.emission]),
    call("setTargetFunctionRole", [v.rebaseDistributor, [toFunctionSelector("notify(uint256,uint256)")], ROLE.emission]),
    call("grantRole", [ROLE.emission, v.minter, 0]),
    through(hook, encodeFunctionData({ abi: hookAbi as Abi, functionName: "setStakeListener", args: [v.gauge] })),
    allow(gov),
    ...(quote ? [allow(quote)] : []),
  ];
}

/**
 * Moves the protocol from one set of voting contracts to another, in one transaction by the
 * admin: the old voter and minter lose their roles, so nothing can mint through them any more,
 * and the new ones get them. Locks, votes and stakes recorded in the old contracts stay there.
 */
export async function switchVoting(clients: Clients, addresses: Addresses, next: VotingAddresses, quote: Address | undefined, openPools: Hex[] = []) {
  const fresh = Object.fromEntries(VOTING_KEYS.map((key) => [key, need(next as Addresses, key)])) as Required<VotingAddresses>;
  const calls = [
    call("revokeRole", [ROLE.voter, need(addresses, "voter")]),
    call("revokeRole", [ROLE.minter, need(addresses, "minter")]),
    call("revokeRole", [ROLE.emission, need(addresses, "minter")]),
    ...votingRoles(need(addresses, "hook"), need(addresses, "govToken"), quote, fresh),
    // A new voter allows no pool. The markets that are open now are allowed in the same step, so voting does not stop.
    ...(openPools.length ? [through(fresh.voter, encodeFunctionData({ abi: voterSetupAbi, functionName: "setVotable", args: [openPools, true] }))] : []),
  ];
  await send(clients, { to: need(addresses, "authority"), data: call("multicall", [calls]) });
}

/**
 * The open markets that cannot be voted for yet, or null when the voter is an early version that
 * lets any pool be voted for.
 */
export async function votingPending(client: PublicClient, addresses: Addresses, plans: MarketPlan[], bundled: boolean): Promise<Hex[] | null> {
  const voter = need(addresses, "voter");
  const open = plans.filter((plan) => !plan.skipped && plan.opened);
  if (open.length === 0) return [];
  const calls = open.map((plan) => ({ address: voter, abi: voterSetupAbi, functionName: "isVotable", args: [plan.id] }) as const);
  try {
    const allowed = bundled ? await client.multicall({ contracts: calls, allowFailure: false, multicallAddress: MULTICALL3 }) : await Promise.all(calls.map((item) => client.readContract(item)));
    return open.filter((_, i) => !allowed[i]).map((plan) => plan.id);
  } catch {
    return null;
  }
}

/** Lets `pools` be voted for and given incentives. Only the admin can. */
export const allowVoting = (clients: Clients, addresses: Addresses, pools: Hex[]) =>
  send(clients, { to: need(addresses, "authority"), data: through(need(addresses, "voter"), encodeFunctionData({ abi: voterSetupAbi, functionName: "setVotable", args: [pools, true] })) });

/** Wires the contracts together in one transaction: the initial supply, then who may call what. */
export async function setRoles(clients: Clients, context: Context, quote?: Address) {
  const { addresses, settings } = context;
  const [hook, gov, voter, gauge, rebases, minter] = (["hook", "govToken", "voter", "gauge", "rebaseDistributor", "minter"] as const).map((k) => need(addresses, k));
  const supply = toWei(settings.initialSupply);
  const calls: Hex[] = [];
  // The one-off initial supply, before minting is handed to the minter for good.
  if (supply > 0n) {
    const recipient = getAddress(settings.recipient || context.account);
    calls.push(through(gov, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [recipient, supply] })));
  }
  calls.push(
    call("setTargetFunctionRole", [hook, [selector("sweepVoterFees")], ROLE.voter]),
    call("setTargetFunctionRole", [gov, [toFunctionSelector("mint(address,uint256)")], ROLE.minter]),
    ...votingRoles(hook, gov, quote, { votingEscrow: need(addresses, "votingEscrow"), voter, gauge, rebaseDistributor: rebases, minter }),
    // Fee overrides: the keeper writes them, a separate emergency role ends them early.
    call("setTargetFunctionRole", [hook, [selector("setOverride")], ROLE.keeper]),
    call("setTargetFunctionRole", [hook, [selector("clearOverride")], ROLE.emergency]),
  );
  if (settings.keeper) calls.push(call("grantRole", [ROLE.keeper, getAddress(settings.keeper), 0]));
  if (settings.emergency) calls.push(call("grantRole", [ROLE.emergency, getAddress(settings.emergency), 0]));
  await send(clients, { to: need(addresses, "authority"), data: call("multicall", [calls]) });
}

export async function hasRole(client: PublicClient, authority: Address, role: bigint, account: Address): Promise<boolean> {
  const [member] = await client.readContract({ address: authority, abi: authorityAbi, functionName: "hasRole", args: [role, account] });
  return member;
}

export const grantAdmin = (clients: Clients, authority: Address, to: Address) =>
  send(clients, { to: authority, data: call("grantRole", [ROLE.admin, to, 0]) });
export const renounceAdmin = (clients: Clients, authority: Address) =>
  send(clients, { to: authority, data: call("renounceRole", [ROLE.admin, clients.account]) });

// ---------------------------------------------------------------------------------------------
// Markets
// ---------------------------------------------------------------------------------------------

type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };

export type MarketPlan = {
  asset: Asset;
  /** Why the asset is left out, when it is. */
  skipped?: string;
  key: PoolKey;
  id: Hex;
  decimals: number;
  configured: boolean;
  opened: boolean;
  /** Starting price for the pool, or 0 when none is known. */
  sqrtPrice: bigint;
};

const followsMarketHours = (category: string) => category === "stock" || category === "etf" || category === "commodity";
const hasModel = (category: string) => followsMarketHours(category) || category === "crypto" || category === "community";

function sqrt(value: bigint): bigint {
  if (value < 2n) return value;
  let x = value;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + value / x) / 2n;
  }
  return x;
}

/** The pool price for a base token worth `priceE6` / 1e6 quote tokens, or 0 when it is out of range. */
export function sqrtPriceX96(priceE6: bigint, baseDecimals: number, quoteDecimals: number, baseIsCurrency0: boolean): bigint {
  if (priceE6 <= 0n) return 0n;
  const quotePart = priceE6 * 10n ** BigInt(quoteDecimals);
  const basePart = 1_000_000n * 10n ** BigInt(baseDecimals);
  const [numerator, denominator] = baseIsCurrency0 ? [quotePart, basePart] : [basePart, quotePart];
  const root = sqrt((numerator << 128n) / denominator) << 32n;
  return root < MIN_SQRT_PRICE || root >= MAX_SQRT_PRICE ? 0n : root;
}

const poolId = (key: PoolKey): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );

type Read = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

/** Many reads at once: one request through Multicall3 where the chain has it, otherwise a few at a time. */
async function readMany(client: PublicClient, reads: Read[], bundled: boolean): Promise<unknown[]> {
  if (bundled) {
    const results = await client.multicall({ contracts: reads, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 16_384 });
    return results.map((r) => (r.status === "success" ? r.result : undefined));
  }
  const out: unknown[] = [];
  for (let i = 0; i < reads.length; i += 40) {
    out.push(...(await Promise.all(reads.slice(i, i + 40).map((read) => client.readContract(read).catch(() => undefined)))));
  }
  return out;
}

/** Checks every asset of the catalogue on-chain and works out what is still to do for it. */
export async function planMarkets(client: PublicClient, catalogue: Catalogue, addresses: Addresses): Promise<{ plans: MarketPlan[]; quoteDecimals: number; bundled: boolean }> {
  const hook = need(addresses, "hook");
  const stateView = need(addresses, "stateView");
  const quote = getAddress(catalogue.quote);
  const bundled = await hasCode(client, MULTICALL3);

  const [quoteSymbol, quoteDecimals] = await Promise.all([
    client.readContract({ address: quote, abi: tokenAbi, functionName: "symbol" }).catch(() => undefined),
    client.readContract({ address: quote, abi: tokenAbi, functionName: "decimals" }).catch(() => undefined),
  ]);
  if (quoteSymbol !== catalogue.quoteSymbol || quoteDecimals === undefined) throw new Error(`The quote token at ${quote} is not ${catalogue.quoteSymbol}.`);
  const now = (await client.getBlock()).timestamp;

  const keys = catalogue.markets.map((asset) => {
    const base = getAddress(asset.addr);
    const baseIsCurrency0 = BigInt(base) < BigInt(quote);
    const key: PoolKey = { currency0: baseIsCurrency0 ? base : quote, currency1: baseIsCurrency0 ? quote : base, fee: DYNAMIC_FEE_FLAG, tickSpacing: TICK_SPACING, hooks: hook };
    return { base, baseIsCurrency0, key, id: poolId(key), feed: getAddress(asset.feed) };
  });
  // Six reads per asset, in a fixed order.
  const reads: Read[] = keys.flatMap(({ base, id, feed }) => [
    { address: base, abi: tokenAbi as Abi, functionName: "symbol" },
    { address: base, abi: tokenAbi as Abi, functionName: "decimals" },
    { address: hook, abi: hookAbi as Abi, functionName: "modelOf", args: [id] },
    { address: stateView, abi: stateViewAbi as Abi, functionName: "getSlot0", args: [id] },
    { address: feed, abi: feedAbi as Abi, functionName: "latestRoundData" },
    { address: feed, abi: feedAbi as Abi, functionName: "decimals" },
  ]);
  const results = await readMany(client, reads, bundled);

  const plans = catalogue.markets.map((asset, i): MarketPlan => {
    const { baseIsCurrency0, key, id, feed } = keys[i];
    const [symbol, decimals, model, slot0, round, feedDecimals] = results.slice(i * 6, i * 6 + 6) as [
      string | undefined,
      number | undefined,
      number | undefined,
      readonly [bigint, number, number, number] | undefined,
      readonly [bigint, bigint, bigint, bigint, bigint] | undefined,
      number | undefined,
    ];
    const plan: MarketPlan = { asset, key, id, decimals: decimals ?? 18, configured: false, opened: false, sqrtPrice: 0n };
    if (symbol === undefined || decimals === undefined) return { ...plan, skipped: "no token at the address" };
    if (symbol !== asset.symbol) return { ...plan, skipped: `on-chain symbol is ${symbol}` };
    if (!hasModel(asset.category)) return { ...plan, skipped: `no fee model for category ${asset.category}` };
    if (model === undefined || slot0 === undefined) throw new Error(`Could not read the pool state of ${asset.symbol}.`);

    let priceE6 = BigInt(asset.priceE6);
    if (feed !== zeroAddress && round && feedDecimals !== undefined && round[1] > 0n && now - round[3] <= MAX_FEED_AGE) {
      priceE6 = (round[1] * 1_000_000n) / 10n ** BigInt(feedDecimals);
    }
    return {
      ...plan,
      configured: Number(model) !== 0,
      opened: slot0[0] !== 0n,
      sqrtPrice: sqrtPriceX96(priceE6, decimals, Number(quoteDecimals), baseIsCurrency0),
    };
  });
  return { plans, quoteDecimals: Number(quoteDecimals), bundled };
}

function configureData(plan: MarketPlan, utcOffsetHours: number): Hex {
  const band = (minFee: number, maxFee: number) => ({ minFee, maxFee, baseFee: minFee, extraZeroForOne: 0, extraOneForZero: 0 });
  const { category } = plan.asset;
  if (followsMarketHours(category)) {
    // 0.30% in the regular session, 0.80% before and after it, 2% while the exchange is closed.
    const hours = { extendedFee: 8000, closedFee: 20_000, utcOffset: utcOffsetHours * 3600, preOpen: 4 * 3600, regularOpen: 9 * 3600 + 1800, regularClose: 16 * 3600, postClose: 20 * 3600 };
    return encodeFunctionData({ abi: hookAbi as Abi, functionName: "configureMarketHours", args: [plan.key, band(3000, 30_000), hours] });
  }
  // Crypto: 0.05% when calm, up to 1%. Community tokens are thinner and jumpier: 0.30%, up to 3%.
  const [fees, vol] =
    category === "crypto"
      ? [band(500, 10_000), { feePerTick: 10, decayPeriod: 3600, maxAccumulator: 5000 }]
      : [band(3000, 30_000), { feePerTick: 20, decayPeriod: 3600, maxAccumulator: 10_000 }];
  return encodeFunctionData({ abi: hookAbi as Abi, functionName: "configureVolatility", args: [plan.key, fees, vol] });
}

/** Sets the fee model of several markets in one transaction. The sender must be the admin. */
export async function configureMarkets(clients: Clients, addresses: Addresses, plans: MarketPlan[], utcOffsetHours: number) {
  const hook = need(addresses, "hook");
  const calls = plans.map((plan) => through(hook, configureData(plan, utcOffsetHours)));
  await send(clients, { to: need(addresses, "authority"), data: call("multicall", [calls]) });
}

/** Opens several pools at their starting prices: in one transaction where the chain has Multicall3, otherwise one each. */
export async function openPools(clients: Clients, manager: Address, plans: MarketPlan[], bundled: boolean) {
  const datas = plans.map((plan) => encodeFunctionData({ abi: managerAbi, functionName: "initialize", args: [plan.key, plan.sqrtPrice] }));
  if (bundled && datas.length > 1) {
    const calls = datas.map((callData) => ({ target: manager, allowFailure: false, callData }));
    await send(clients, { to: MULTICALL3, data: encodeFunctionData({ abi: multicall3Abi, functionName: "aggregate3", args: [calls] }) });
    return;
  }
  for (const data of datas) await send(clients, { to: manager, data });
}

// ---------------------------------------------------------------------------------------------
// Managed liquidity
// ---------------------------------------------------------------------------------------------

const vaultAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function vaultOf(bytes32 id) view returns ((PoolKey key, int24 tickLower, int24 tickUpper, int24 halfWidth, int24 maxMove, uint24 maxFee, bool depositsPaused, uint64 lastRebalance, uint128 liquidity, uint256 totalShares, uint256 idle0, uint256 idle1, uint256 acc))",
  "function enable(PoolKey[] keys, int24 halfWidth, int24 maxMove, uint24 maxFee)",
  "function rebalance(PoolKey key, int24 tickLower, bool zeroForOne, uint256 swapAmount, int24 minTick, int24 maxTick, uint128 minLiquidity)",
]);
const REBALANCE = toFunctionSelector(getAbiItem({ abi: vaultAbi, name: "rebalance" }) as AbiFunction);

/** Half the width of a vault's price range, in ticks: about ±3%, ±6% and ±13%. */
export const VAULT_WIDTHS = [300, 600, 1200] as const;
/**
 * What a rebalance may cost: its swap may move the pool's price by at most this many ticks (about
 * 1.2%), and is not made while the pool's fee is above this (1%).
 */
export const VAULT_LIMITS = { maxMove: 120, maxFee: 10_000 } as const;

export async function deployVault(clients: Clients, artifacts: Artifacts, addresses: Addresses): Promise<Address> {
  const artifact = artifacts.contracts.LiquidityVault;
  const args = [need(addresses, "hook"), need(addresses, "gauge"), need(addresses, "authority")];
  const receipt = await send(clients, { data: encodeDeployData({ abi: artifact.abi as Abi, bytecode: artifact.bytecode as Hex, args }) });
  if (!receipt.contractAddress) throw new Error("The transaction created no contract.");
  return getAddress(receipt.contractAddress);
}

/** Limit orders need nothing but the hook: no roles, no settings. */
export async function deployLimitOrders(clients: Clients, artifacts: Artifacts, addresses: Addresses): Promise<Address> {
  const artifact = artifacts.contracts.LimitOrders;
  const receipt = await send(clients, { data: encodeDeployData({ abi: artifact.abi as Abi, bytecode: artifact.bytecode as Hex, args: [need(addresses, "hook")] }) });
  if (!receipt.contractAddress) throw new Error("The transaction created no contract.");
  return getAddress(receipt.contractAddress);
}

/** Community listings: one contract through which anyone can open a market for any token against `quote`. */
export async function deployListings(clients: Clients, artifacts: Artifacts, addresses: Addresses, quote: Address): Promise<Address> {
  const artifact = artifacts.contracts.CommunityListings;
  const receipt = await send(clients, { data: encodeDeployData({ abi: artifact.abi as Abi, bytecode: artifact.bytecode as Hex, args: [need(addresses, "hook"), quote] }) });
  if (!receipt.contractAddress) throw new Error("The transaction created no contract.");
  return getAddress(receipt.contractAddress);
}

/** true once the listings contract may give new pools their fee model. */
export async function listingsAllowed(client: PublicClient, addresses: Addresses): Promise<boolean> {
  const authority = need(addresses, "authority");
  const role = await client.readContract({ address: authority, abi: authorityAbi, functionName: "getTargetFunctionRole", args: [need(addresses, "hook"), selector("configureVolatility")] });
  return role === ROLE.lister && (await hasRole(client, authority, ROLE.lister, need(addresses, "listings")));
}

/**
 * Lets the listings contract work, in one transaction by the admin. Giving a pool a volatility fee
 * model becomes a role of its own, held by the listings contract and by the admin, who still
 * needs it for the catalogue's own markets. Nothing else on the hook is opened up.
 */
export const allowListings = (clients: Clients, addresses: Addresses) =>
  send(clients, {
    to: need(addresses, "authority"),
    data: call("multicall", [
      [
        call("setTargetFunctionRole", [need(addresses, "hook"), [selector("configureVolatility")], ROLE.lister]),
        call("grantRole", [ROLE.lister, need(addresses, "listings"), 0]),
        call("grantRole", [ROLE.lister, clients.account, 0]),
      ],
    ]),
  });

export type VaultSetup = {
  /** Whether rebalancing is reserved for the keeper role. Until it is, only the admin can rebalance. */
  keeperSet: boolean;
  enabled: number;
  /** Open pools that have no vault yet. */
  pending: MarketPlan[];
};

export async function vaultSetup(client: PublicClient, addresses: Addresses, plans: MarketPlan[], bundled: boolean): Promise<VaultSetup> {
  const vault = need(addresses, "vault");
  const open = plans.filter((plan) => !plan.skipped && plan.opened);
  const role = await client.readContract({ address: need(addresses, "authority"), abi: authorityAbi, functionName: "getTargetFunctionRole", args: [vault, REBALANCE] });
  const calls = open.map((plan) => ({ address: vault, abi: vaultAbi, functionName: "vaultOf", args: [plan.id] }) as const);
  const vaults = bundled
    ? await client.multicall({ contracts: calls, allowFailure: false, multicallAddress: MULTICALL3 })
    : await Promise.all(calls.map((call) => client.readContract(call)));
  const pending = open.filter((_, i) => vaults[i].halfWidth === 0);
  return { keeperSet: role === ROLE.keeper, enabled: open.length - pending.length, pending };
}

export const reserveRebalanceForKeeper = (clients: Clients, addresses: Addresses) =>
  send(clients, { to: need(addresses, "authority"), data: call("setTargetFunctionRole", [need(addresses, "vault"), [REBALANCE], ROLE.keeper]) });

/** Opens a vault on each pool, its first range centred on the pool's price. */
export const enableVaults = (clients: Clients, addresses: Addresses, plans: MarketPlan[], halfWidth: number) =>
  send(clients, {
    to: need(addresses, "vault"),
    data: encodeFunctionData({ abi: vaultAbi, functionName: "enable", args: [plans.map((plan) => plan.key), halfWidth, VAULT_LIMITS.maxMove, VAULT_LIMITS.maxFee] }),
  });

/** The file the web app reads: src/generated/deployment.json for this deployment. */
export function deploymentFile(chainId: number, manager: Address, admin: Address, addresses: Addresses, catalogue: Catalogue, plans: MarketPlan[], quoteDecimals: number) {
  const quote = getAddress(catalogue.quote);
  return {
    chainId,
    poolManager: manager,
    admin,
    ...Object.fromEntries(DEPLOY_STEPS.map((step) => [step.key, need(addresses, step.key)])),
    ...(addresses.vault ? { vault: addresses.vault } : {}),
    ...(addresses.limitOrders ? { limitOrders: addresses.limitOrders } : {}),
    ...(addresses.listings ? { listings: addresses.listings } : {}),
    markets: plans
      .filter((plan) => !plan.skipped)
      .map((plan) => ({
        base: plan.asset.symbol,
        quote: catalogue.quoteSymbol,
        name: plan.asset.name,
        category: plan.asset.category,
        baseToken: getAddress(plan.asset.addr),
        quoteToken: quote,
        currency0: plan.key.currency0,
        currency1: plan.key.currency1,
        feed: getAddress(plan.asset.feed),
        tickSpacing: TICK_SPACING,
        baseDecimals: plan.decimals,
        quoteDecimals,
        opened: plan.opened,
      })),
  };
}
