// Everything the keeper reads from, and writes to, the chain.
import { encodeAbiParameters, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { Observation } from "./policy.ts";

export const hookAbi = parseAbi([
  "function modelOf(bytes32 id) view returns (uint8)",
  "function bandOf(bytes32 id) view returns (uint24 minFee, uint24 maxFee, uint24 baseFee, uint24 extraZeroForOne, uint24 extraOneForZero)",
  "function overrideOf(bytes32 id) view returns (int24 adjustment, uint40 expiry)",
  "function sessionAt(bytes32 id, uint256 timestamp) view returns (uint8)",
  "function setOverride(bytes32 id, int24 adjustment, uint40 ttl)",
  "error AdjustmentOutsideBand()",
  "error InvalidTtl()",
  "error PoolNotConfigured()",
  "error AccessManagedUnauthorized(address caller)",
]);
const stateViewAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
]);
const feedAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)",
]);
const tokenAbi = parseAbi(["function uiMultiplier() view returns (uint256)"]);
export const gaugeAbi = parseAbi([
  "function MAX_STEPS() view returns (uint256)",
  "function stepsBehind(bytes32 id, uint256 limit) view returns (uint256)",
  "function poke(bytes32[] ids)",
]);
export const authorityAbi = parseAbi(["function hasRole(uint64 roleId, address account) view returns (bool isMember, uint32 executionDelay)"]);

export const KEEPER_ROLE = 1n;
const DYNAMIC_FEE_FLAG = 0x800000;
const ZERO = "0x0000000000000000000000000000000000000000";

export type Deployment = {
  chainId: number;
  hook: Address;
  stateView: Address;
  authority?: Address;
  gauge?: Address;
  /** The managed-liquidity vault, where one is deployed. */
  vault?: Address;
  /** The limit-order contract, where one is deployed. */
  limitOrders?: Address;
  markets: MarketEntry[];
};
export type MarketEntry = {
  base: string;
  quote: string;
  category: string;
  baseToken: Address;
  currency0: Address;
  currency1: Address;
  tickSpacing: number;
  baseDecimals: number;
  quoteDecimals: number;
  opened: boolean;
  feed?: Address;
};
export type OpenMarket = MarketEntry & { id: Hex };
export type Market = OpenMarket & { feed: Address };

/** The markets whose fee the keeper can watch: open pools that have a reference price feed. */
export function watchable(deployment: Deployment): Market[] {
  return openMarkets(deployment).filter((m): m is Market => !!m.feed && m.feed.toLowerCase() !== ZERO);
}

/** Every open pool, with its pool id. */
export function openMarkets(deployment: Deployment): OpenMarket[] {
  return deployment.markets
    .filter((m) => m.opened)
    .map((m) => ({
      ...m,
      id: keccak256(
        encodeAbiParameters(
          [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
          [m.currency0, m.currency1, DYNAMIC_FEE_FLAG, m.tickSpacing, deployment.hook],
        ),
      ),
    }));
}

export type Reading = { observation: Observation; live?: { adjustment: number; secondsLeft: number } };

/** Reads one market. `now` is the chain's time: sessions and expiries are measured against it. */
export async function readMarket(
  client: PublicClient,
  deployment: Deployment,
  market: Market,
  now: bigint,
  useUiMultiplier: boolean,
): Promise<Reading> {
  const hook = { address: deployment.hook, abi: hookAbi } as const;
  const view = { address: deployment.stateView, abi: stateViewAbi } as const;
  const feed = { address: market.feed, abi: feedAbi } as const;

  // The pool's own state must all be readable. The reference price may fail; that is a signal too.
  const [model, band, override, session, slot0, liquidity] = await Promise.all([
    client.readContract({ ...hook, functionName: "modelOf", args: [market.id] }),
    client.readContract({ ...hook, functionName: "bandOf", args: [market.id] }),
    client.readContract({ ...hook, functionName: "overrideOf", args: [market.id] }),
    client.readContract({ ...hook, functionName: "sessionAt", args: [market.id, now] }).catch(() => 0),
    client.readContract({ ...view, functionName: "getSlot0", args: [market.id] }),
    client.readContract({ ...view, functionName: "getLiquidity", args: [market.id] }),
  ]);
  const [round, feedDecimals, multiplier] = await Promise.all([
    client.readContract({ ...feed, functionName: "latestRoundData" }).catch(() => undefined),
    client.readContract({ ...feed, functionName: "decimals" }).catch(() => undefined),
    useUiMultiplier
      ? client.readContract({ address: market.baseToken, abi: tokenAbi, functionName: "uiMultiplier" }).catch(() => undefined)
      : undefined,
  ]);

  let poolPrice: number | undefined;
  if (slot0[0] > 0n) {
    const sqrt = Number(slot0[0]) / 2 ** 96;
    const token1PerToken0 = sqrt * sqrt;
    const baseIsCurrency0 = market.baseToken.toLowerCase() === market.currency0.toLowerCase();
    poolPrice = (baseIsCurrency0 ? token1PerToken0 : 1 / token1PerToken0) * 10 ** (market.baseDecimals - market.quoteDecimals);
  }

  let referencePrice: number | undefined;
  let referenceAge: number | undefined;
  if (round && feedDecimals !== undefined && round[1] > 0n) {
    referencePrice = Number(round[1]) / 10 ** feedDecimals;
    // One token can stand for more or fewer than one share after a split or a dividend.
    if (multiplier !== undefined && multiplier > 0n) referencePrice *= Number(multiplier) / 1e18;
    referenceAge = Number(now - round[3]);
  }

  const [adjustment, expiry] = override;
  return {
    observation: {
      model,
      session,
      bandMinFee: band[0],
      bandMaxFee: band[1],
      poolPrice,
      referencePrice,
      referenceAge,
      liquidity,
    },
    live: BigInt(expiry) > now ? { adjustment, secondsLeft: Number(BigInt(expiry) - now) } : undefined,
  };
}
