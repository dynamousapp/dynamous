// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";

/// @notice Told by the liquidity hook about stake changes and about swaps that are about to run.
interface IStakeListener {
    /// @param staked The owner's staked shares in this price range after the change.
    function onStakeChange(
        PoolId pool,
        int24 tickSpacing,
        address owner,
        int24 tickLower,
        int24 tickUpper,
        uint128 staked
    ) external;

    /// @notice Called before every swap, while the pool is still at its pre-swap price.
    function onSwap(PoolId pool) external;
}
