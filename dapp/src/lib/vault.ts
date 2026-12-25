import { parseAbi, type Address } from "viem";
import deployment from "@/generated/deployment.json";

/** The managed-liquidity vault, where this deployment has one. */
export const vaultAddress = (deployment as { vault?: string }).vault as Address | undefined;

export const vaultAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Vault { PoolKey key; int24 tickLower; int24 tickUpper; int24 halfWidth; int24 maxMove; uint24 maxFee; bool depositsPaused; uint64 lastRebalance; uint128 liquidity; uint256 totalShares; uint256 idle0; uint256 idle1; uint256 acc; }",
  "function vaultOf(bytes32 id) view returns (Vault)",
  "function accountOf(bytes32 id, address owner) view returns (uint256 shares, uint256 claimable)",
  "function deposit(PoolKey key, uint256 amount0, uint256 amount1, bool zeroForOne, uint256 swapAmount, int24 minTick, int24 maxTick, uint256 minShares, uint256 deadline) returns (uint256 shares, uint256 refund0, uint256 refund1)",
  "function withdraw(PoolKey key, uint256 shares, address to, uint256 amount0Min, uint256 amount1Min, uint256 deadline) returns (uint256 amount0, uint256 amount1)",
  "function claim(PoolKey key, address to) returns (uint256 amount)",
  "function enable(PoolKey[] keys, int24 halfWidth, int24 maxMove, uint24 maxFee)",
  "function rebalance(PoolKey key, int24 tickLower, bool zeroForOne, uint256 swapAmount, int24 minTick, int24 maxTick, uint128 minLiquidity)",
  "error NotEnabled()",
  "error DepositsPaused()",
  "error Expired()",
  "error ZeroAmount()",
  "error SwapTooLarge()",
  "error PriceOutOfBounds(int24 tick)",
  "error TooFewShares(uint256 shares)",
  "error TooLittleReceived()",
  "error NothingDeployed()",
  "error TooLittleForIdle(uint256 amount0, uint256 amount1)",
]);

export type VaultInfo = {
  tickLower: number;
  tickUpper: number;
  halfWidth: number;
  maxMove: number;
  maxFee: number;
  depositsPaused: boolean;
  lastRebalance: bigint;
  liquidity: bigint;
  totalShares: bigint;
  idle0: bigint;
  idle1: bigint;
};

/** The price may end this many ticks (about 0.5%) from where a deposit expects it. */
export const DEPOSIT_TOLERANCE_TICKS = 50;
