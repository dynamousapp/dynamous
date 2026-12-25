import { encodeAbiParameters, keccak256, parseAbi, type Address, type Hex } from "viem";
import deployment from "@/generated/deployment.json";

export const DYNAMIC_FEE_FLAG = 0x800000;
export const MIN_SQRT_PRICE = 4295128739n;
export const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;

export const addresses = {
  poolManager: deployment.poolManager as Address,
  stateView: deployment.stateView as Address,
  swapRouter: deployment.swapRouter as Address,
  hook: deployment.hook as Address,
  govToken: deployment.govToken as Address,
  votingEscrow: deployment.votingEscrow as Address,
  voter: deployment.voter as Address,
  gauge: deployment.gauge as Address,
  minter: deployment.minter as Address,
  rebaseDistributor: deployment.rebaseDistributor as Address,
};

/** true on the local test network, where test tokens can be minted freely. */
export const IS_LOCAL = deployment.chainId === 31337;
export const NETWORK_NAME = IS_LOCAL ? "Local test network" : "Robinhood Chain";
export const READ_ERROR = IS_LOCAL
  ? "Could not read the contracts. Make sure anvil is running on 127.0.0.1:8545 and the deploy script has been run."
  : "Could not reach Robinhood Chain from this connection, so prices and fees cannot be shown. Some networks block the chain's public endpoint; try another connection.";

export const CATEGORIES = [
  { id: "stock", label: "Stocks", kind: "Tokenized stock" },
  { id: "etf", label: "Funds", kind: "Tokenized fund" },
  { id: "commodity", label: "Commodities", kind: "Commodity fund" },
  { id: "crypto", label: "Crypto", kind: "Crypto" },
  { id: "community", label: "Community", kind: "Community token" },
  { id: "stable", label: "Stablecoins", kind: "Stablecoin" },
] as const;

/** Symbol of the governance token. */
export const GOV_SYMBOL = "DYN";

export type PoolKey = {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

export type Market = {
  base: string;
  quote: string;
  /** Full name of the base asset. */
  name: string;
  category: string;
  /** The category in words, e.g. "Tokenized stock". */
  kind: string;
  baseToken: Address;
  quoteToken: Address;
  baseDecimals: number;
  quoteDecimals: number;
  /** false while the market has a fee model but no pool yet. */
  opened: boolean;
  key: PoolKey;
  id: Hex;
  /** true when the base token is the pool's currency0. */
  baseIsCurrency0: boolean;
  /** true for a market anyone opened through the listings contract. Its symbol and name are whatever the token says, unchecked. */
  community?: boolean;
};

function poolId(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

const listed: Market[] = deployment.markets.map((m) => {
  const key: PoolKey = {
    currency0: m.currency0 as Address,
    currency1: m.currency1 as Address,
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: m.tickSpacing,
    hooks: addresses.hook,
  };
  return {
    base: m.base,
    quote: m.quote,
    name: m.name,
    category: m.category,
    kind: CATEGORIES.find((c) => c.id === m.category)?.kind ?? m.category,
    baseToken: m.baseToken as Address,
    quoteToken: m.quoteToken as Address,
    baseDecimals: m.baseDecimals,
    quoteDecimals: m.quoteDecimals,
    opened: m.opened,
    key,
    id: poolId(key),
    baseIsCurrency0: m.baseToken.toLowerCase() === m.currency0.toLowerCase(),
  };
});

/** Every asset in the catalogue, whether or not its pool is open yet. */
export const catalogue = listed;
/** Markets with an open pool: the ones that can be traded, funded and voted on. */
export const markets = listed.filter((m) => m.opened);

/** Community markets, by lower-case token address. They are read from the chain while the app runs, so this starts empty. */
const community = new Map<string, Market>();
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const ADDRESS_PATTERN = ADDRESS;

/** What a token says about itself, cut down to something safe to show: no control characters, no long strings. */
const clean = (text: string, max: number) => text.replace(/[^\x20-\x7E]/g, "").trim().slice(0, max);

/** Builds a community market for `token` against the catalogue's quote token. */
export function communityMarket(token: Address, symbol: string, name: string, decimals: number): Market | undefined {
  const quote = listed[0];
  if (!quote) return undefined;
  const baseFirst = token.toLowerCase() < quote.quoteToken.toLowerCase();
  const key: PoolKey = {
    currency0: baseFirst ? token : quote.quoteToken,
    currency1: baseFirst ? quote.quoteToken : token,
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: 60,
    hooks: addresses.hook,
  };
  return {
    base: clean(symbol, 12) || `${token.slice(0, 6)}…`,
    quote: quote.quote,
    name: clean(name, 40) || "Unnamed token",
    category: "community",
    kind: "Community token",
    baseToken: token,
    quoteToken: quote.quoteToken,
    baseDecimals: decimals,
    quoteDecimals: quote.quoteDecimals,
    opened: true,
    key,
    id: poolId(key),
    baseIsCurrency0: baseFirst,
    community: true,
  };
}

/** Replaces the known community markets with `list`. */
export function registerCommunity(list: Market[]) {
  community.clear();
  for (const market of list) community.set(market.baseToken.toLowerCase(), market);
}

/** Where a market's page is. A community market goes by its token's address, since anyone can pick its symbol. */
export const marketPath = (market: Market) => `/markets/${market.community ? market.baseToken.toLowerCase() : market.base.toLowerCase()}`;

/** A catalogue market by its base symbol, or a community market by its token's address. */
export const findMarket = (base: string) => (ADDRESS.test(base) ? community.get(base.toLowerCase()) : markets.find((m) => m.base.toLowerCase() === base.toLowerCase()));

/** Decimals of a token used anywhere in the deployment; 18 for anything else. */
export function decimalsOf(token: string): number {
  const address = token.toLowerCase();
  for (const m of listed) {
    if (address === m.baseToken.toLowerCase()) return m.baseDecimals;
    if (address === m.quoteToken.toLowerCase()) return m.quoteDecimals;
  }
  return community.get(address)?.baseDecimals ?? 18;
}

/** A raw token amount as a number of whole tokens. */
export const fromUnits = (value: bigint | number, decimals: number) => Number(value) / 10 ** decimals;

export const stateViewAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
]);

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
]);

export const swapRouterAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct ExactInputSingle { PoolKey key; bool zeroForOne; uint128 amountIn; uint128 amountOutMin; address recipient; uint256 deadline; }",
  "struct Hop { PoolKey key; bool zeroForOne; }",
  "struct ExactInput { Hop[] path; uint128 amountIn; uint128 amountOutMin; address recipient; uint256 deadline; }",
  "function exactInputSingle(ExactInputSingle params) returns (uint256 amountIn, uint256 amountOut)",
  "function exactInput(ExactInput params) returns (uint256 amountIn, uint256 amountOut)",
  "function MAX_HOPS() view returns (uint256)",
  "error BadPath()",
  "error PoolOutOfLiquidity(uint256 hop)",
  "error Expired()",
  "error ZeroAmount()",
  "error TooLittleReceived(uint256 amountOut, uint256 amountOutMin)",
]);

export const MODEL_LABEL = ["Not configured", "Market hours", "Volatility", "Peg-aware"] as const;
export const SESSION_LABEL = ["Market closed", "Pre / post market", "Regular session"] as const;

/** Fee in pips (1e-6) as a percentage, e.g. 3000 -> "0.30%". */
export function formatFee(pips: number | undefined): string {
  if (pips === undefined) return "–";
  return `${(pips / 10_000).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 3 })}%`;
}

/** A signed fee change in pips, e.g. 9000 -> "+0.90%", -500 -> "−0.05%". */
export function formatAdjustment(pips: number): string {
  return `${pips < 0 ? "−" : "+"}${formatFee(Math.abs(pips))}`;
}

export function formatAmount(value: number | undefined, digits = 4): string {
  if (value === undefined || !Number.isFinite(value)) return "–";
  return value.toLocaleString("en-US", { maximumFractionDigits: value >= 1000 ? 2 : digits });
}

type Priced = Pick<Market, "baseIsCurrency0" | "baseDecimals" | "quoteDecimals">;

/** Turns raw token1-per-token0 into whole quote tokens per whole base token. */
function quotePerBase(token1PerToken0: number, market: Priced): number {
  const raw = market.baseIsCurrency0 ? token1PerToken0 : 1 / token1PerToken0;
  return raw * 10 ** (market.baseDecimals - market.quoteDecimals);
}

/** Price of the base token in the quote token. */
export function priceFromSqrt(sqrtPriceX96: bigint, market: Priced): number {
  const sqrt = Number(sqrtPriceX96) / 2 ** 96;
  return quotePerBase(sqrt * sqrt, market);
}

/** Splits a v4 BalanceDelta (int256) into signed amount0 and amount1. */
export function splitDelta(delta: bigint): [bigint, bigint] {
  return [BigInt.asIntN(128, delta >> 128n), BigInt.asIntN(128, delta)];
}

// ------------------------------------------------------------------
// Price-range math (for display; the contract does its own exact arithmetic)
// ------------------------------------------------------------------

const sqrtAtTick = (tick: number) => Math.pow(1.0001, tick / 2);

/** Price of the base token in the quote token at a tick. */
export function priceAtTick(tick: number, market: Priced): number {
  return quotePerBase(Math.pow(1.0001, tick), market);
}

/** Amounts of token0 and token1 (raw units, as numbers) that a liquidity amount represents in a range. */
export function amountsForLiquidity(sqrtPriceX96: bigint, tickLower: number, tickUpper: number, liquidity: number) {
  const sqrtP = Number(sqrtPriceX96) / 2 ** 96;
  const a = sqrtAtTick(tickLower);
  const b = sqrtAtTick(tickUpper);
  const p = Math.min(Math.max(sqrtP, a), b);
  return { amount0: liquidity * (1 / p - 1 / b), amount1: liquidity * (p - a) };
}

/** A symmetric range of ±`width` (e.g. 0.05 = 5%) around the current tick, rounded to the tick spacing. */
export function rangeAround(tick: number, width: number, tickSpacing: number) {
  const distance = Math.log(1 + width) / Math.log(1.0001);
  const tickLower = Math.floor((tick - distance) / tickSpacing) * tickSpacing;
  const tickUpper = Math.ceil((tick + distance) / tickSpacing) * tickSpacing;
  return { tickLower, tickUpper: tickUpper === tickLower ? tickLower + tickSpacing : tickUpper };
}

/** Liquidity that a quote-token amount (raw units) can form in a range that straddles the current price. */
export function liquidityForQuote(
  sqrtPriceX96: bigint,
  tickLower: number,
  tickUpper: number,
  quoteWei: number,
  quoteIsCurrency0: boolean,
): number {
  const sqrtP = Number(sqrtPriceX96) / 2 ** 96;
  const a = sqrtAtTick(tickLower);
  const b = sqrtAtTick(tickUpper);
  const perUnit = quoteIsCurrency0 ? 1 / sqrtP - 1 / b : sqrtP - a;
  return perUnit > 0 ? quoteWei / perUnit : 0;
}

export const findMarketByKey = (key: { currency0: string; currency1: string; tickSpacing: number }) =>
  [...markets, ...community.values()].find(
    (m) =>
      m.key.currency0.toLowerCase() === key.currency0.toLowerCase() &&
      m.key.currency1.toLowerCase() === key.currency1.toLowerCase() &&
      m.key.tickSpacing === key.tickSpacing,
  );

/** Symbol for a token address used anywhere in the deployment. */
export function symbolOf(token: string): string {
  const address = token.toLowerCase();
  if (address === addresses.govToken.toLowerCase()) return GOV_SYMBOL;
  for (const m of markets) {
    if (address === m.baseToken.toLowerCase()) return m.base;
    if (address === m.quoteToken.toLowerCase()) return m.quote;
  }
  return community.get(address)?.base ?? `${token.slice(0, 6)}…`;
}
