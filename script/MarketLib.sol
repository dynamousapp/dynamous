// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

/// @notice Shared by the deploy scripts: fee settings per asset category and price conversion.
library MarketLib {
    int24 internal constant TICK_SPACING = 60;

    error PriceOutOfRange();
    error UnknownCategory(string category);

    function _is(string memory a, string memory b) private pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    /// Stocks, funds and commodity funds follow exchange hours; everything else follows volatility.
    function followsMarketHours(string memory category) internal pure returns (bool) {
        return _is(category, "stock") || _is(category, "etf") || _is(category, "commodity");
    }

    /// @param utcOffset New York's offset from UTC in seconds: -5 hours in winter, -4 hours in summer.
    function configure(DynamicFeeHook hook, PoolKey memory key, string memory category, int32 utcOffset) internal {
        if (followsMarketHours(category)) {
            // 0.30% in the regular session, 0.80% before and after it, 2% while the exchange is closed.
            hook.configureMarketHours(
                key,
                DynamicFeeHook.FeeBand(3000, 30_000, 3000, 0, 0),
                DynamicFeeHook.HoursParams({
                    extendedFee: 8000,
                    closedFee: 20_000,
                    utcOffset: utcOffset,
                    preOpen: 4 hours,
                    regularOpen: 9 hours + 30 minutes,
                    regularClose: 16 hours,
                    postClose: 20 hours
                })
            );
        } else if (_is(category, "crypto")) {
            // 0.05% when calm, up to 1% when the price moves fast.
            hook.configureVolatility(
                key,
                DynamicFeeHook.FeeBand(500, 10_000, 500, 0, 0),
                DynamicFeeHook.VolParams({feePerTick: 10, decayPeriod: 1 hours, maxAccumulator: 5000})
            );
        } else if (_is(category, "community")) {
            // Thinner, jumpier markets: 0.30% when calm, up to 3%.
            hook.configureVolatility(
                key,
                DynamicFeeHook.FeeBand(3000, 30_000, 3000, 0, 0),
                DynamicFeeHook.VolParams({feePerTick: 20, decayPeriod: 1 hours, maxAccumulator: 10_000})
            );
        } else {
            revert UnknownCategory(category);
        }
    }

    /// @notice The pool price for a base token worth `priceE6` / 1e6 quote tokens.
    /// @param baseIsCurrency0 true when the base token sorts before the quote token.
    function sqrtPriceX96(uint256 priceE6, uint8 baseDecimals, uint8 quoteDecimals, bool baseIsCurrency0)
        internal
        pure
        returns (uint160)
    {
        if (priceE6 == 0) revert PriceOutOfRange();
        // Raw quote units per raw base unit, as a fraction.
        uint256 quotePart = priceE6 * 10 ** quoteDecimals;
        uint256 basePart = 1e6 * 10 ** baseDecimals;
        (uint256 numerator, uint256 denominator) = baseIsCurrency0 ? (quotePart, basePart) : (basePart, quotePart);
        // sqrt(ratio * 2^192), taken as sqrt(ratio * 2^128) * 2^32 so the product cannot overflow.
        uint256 root = Math.sqrt(FullMath.mulDiv(numerator, 1 << 128, denominator)) << 32;
        if (root < TickMath.MIN_SQRT_PRICE || root >= TickMath.MAX_SQRT_PRICE) revert PriceOutOfRange();
        return uint160(root);
    }
}
