// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {DynamicFeeHook} from "./DynamicFeeHook.sol";

/// @title CommunityListings
/// @notice Lets anyone open a market for any token against the quote token, without asking the
/// admin. The hook only allows a pool that has a fee model, and only a trusted role may give it
/// one; this contract holds that role and uses it for exactly one thing: giving a pool that has
/// no model yet the fixed community settings below, then creating it.
/// @dev It can never touch a pool that is already configured, so the markets the admin set up
/// (opened or not) are out of its reach. It has no owner, holds no tokens and cannot be changed.
/// Nothing here vouches for a token: a listed token can be worthless, a copy of another token's
/// name, or built to cheat its holders.
contract CommunityListings {
    using PoolIdLibrary for PoolKey;

    struct Listing {
        address token;
        address lister;
        uint40 listedAt;
    }

    int24 public constant TICK_SPACING = 60;
    /// Thin, jumpy markets: 0.30% when calm, rising with price movement up to 3%.
    uint24 public constant BASE_FEE = 3000;
    uint24 public constant MAX_FEE = 30_000;
    uint24 public constant FEE_PER_TICK = 20;
    uint32 public constant DECAY_PERIOD = 1 hours;
    uint32 public constant MAX_ACCUMULATOR = 10_000;

    DynamicFeeHook public immutable hook;
    IPoolManager public immutable manager;
    /// The token every community market is priced in.
    address public immutable quote;

    Listing[] internal _listings;
    /// Position of a token in the list, counted from 1. Zero means it was not listed here.
    mapping(address => uint256) public indexOf;

    event Listed(address indexed token, address indexed lister, PoolId indexed id, uint160 sqrtPriceX96);

    error NativeNotSupported();
    error QuoteToken();
    error NotAContract();
    /// The pool already has a fee model: it was listed here before, or it is one of the admin's markets.
    error AlreadyListed();

    constructor(DynamicFeeHook _hook, address _quote) {
        if (_quote == address(0)) revert NativeNotSupported();
        hook = _hook;
        manager = _hook.poolManager();
        quote = _quote;
    }

    /// @notice The pool a token is, or would be, traded in.
    function keyOf(address token) public view returns (PoolKey memory) {
        (address a, address b) = token < quote ? (token, quote) : (quote, token);
        return PoolKey(Currency.wrap(a), Currency.wrap(b), LPFeeLibrary.DYNAMIC_FEE_FLAG, TICK_SPACING, IHooks(address(hook)));
    }

    /// @notice Opens a market for `token` at the given starting price.
    /// @param sqrtPriceX96 The pool's starting price in Uniswap's format: the square root of
    /// (currency1 per currency0), times 2^96. The pool starts empty, so a wrong price costs
    /// nobody anything; the first swap against real liquidity moves it.
    function list(address token, uint160 sqrtPriceX96) external returns (PoolId id) {
        if (token == address(0)) revert NativeNotSupported();
        if (token == quote) revert QuoteToken();
        if (token.code.length == 0) revert NotAContract();

        PoolKey memory key = keyOf(token);
        id = key.toId();
        if (hook.modelOf(id) != DynamicFeeHook.FeeModel.None) revert AlreadyListed();

        // Never above the hook's own cap, whatever that was set to.
        uint24 cap = hook.HARD_CAP();
        uint24 maxFee = MAX_FEE < cap ? MAX_FEE : cap;
        uint24 baseFee = BASE_FEE < maxFee ? BASE_FEE : maxFee;
        hook.configureVolatility(
            key,
            DynamicFeeHook.FeeBand(baseFee, maxFee, baseFee, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: FEE_PER_TICK, decayPeriod: DECAY_PERIOD, maxAccumulator: MAX_ACCUMULATOR})
        );
        manager.initialize(key, sqrtPriceX96);

        _listings.push(Listing(token, msg.sender, uint40(block.timestamp)));
        indexOf[token] = _listings.length;
        emit Listed(token, msg.sender, id, sqrtPriceX96);
    }

    function count() external view returns (uint256) {
        return _listings.length;
    }

    /// @notice Up to `size` listings starting at position `start` (from 0), oldest first.
    function page(uint256 start, uint256 size) external view returns (Listing[] memory out) {
        uint256 total = _listings.length;
        if (start >= total) return out;
        uint256 end = start + size > total ? total : start + size;
        out = new Listing[](end - start);
        for (uint256 i = start; i < end; i++) {
            out[i - start] = _listings[i];
        }
    }
}
