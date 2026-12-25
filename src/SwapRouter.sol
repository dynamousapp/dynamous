// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice A small router for swaps of an exact input amount, through one pool or a short chain
/// of pools.
///
/// The caller states the least they will accept and a deadline; the swap reverts if either is
/// missed. The router holds no funds between calls and has no admin. It pulls the input straight
/// from the caller, so the caller must have approved it. ERC-20 tokens only.
///
/// On a chain of pools only the first input and the last output move as tokens: what one pool pays
/// out is what the next one is given, inside the PoolManager's accounts.
contract SwapRouter is IUnlockCallback {
    using SafeERC20 for IERC20;

    struct ExactInputSingle {
        PoolKey key;
        /// true to sell currency0 for currency1.
        bool zeroForOne;
        uint128 amountIn;
        /// The swap reverts if it would pay out less than this.
        uint128 amountOutMin;
        address recipient;
        uint256 deadline;
    }

    struct Hop {
        PoolKey key;
        /// true to sell currency0 for currency1 in this pool.
        bool zeroForOne;
    }

    struct ExactInput {
        /// The pools to go through, in order. Each one must take what the one before pays out.
        Hop[] path;
        uint128 amountIn;
        /// The swap reverts if the last pool would pay out less than this.
        uint128 amountOutMin;
        address recipient;
        uint256 deadline;
    }

    /// The longest chain of pools a single swap may use.
    uint256 public constant MAX_HOPS = 4;

    IPoolManager public immutable manager;

    error Expired();
    error ZeroAmount();
    error NativeNotSupported();
    error NotPoolManager();
    error BadPath();
    /// A pool after the first could not take everything the pool before it paid out.
    error PoolOutOfLiquidity(uint256 hop);
    error TooLittleReceived(uint256 amountOut, uint256 amountOutMin);

    constructor(IPoolManager _manager) {
        manager = _manager;
    }

    /// @return amountIn The input actually taken. It is less than asked for only when the pool
    /// runs out of liquidity before the whole amount is sold.
    function exactInputSingle(ExactInputSingle calldata params) external returns (uint256 amountIn, uint256 amountOut) {
        Hop[] memory path = new Hop[](1);
        path[0] = Hop(params.key, params.zeroForOne);
        return _swap(ExactInput(path, params.amountIn, params.amountOutMin, params.recipient, params.deadline));
    }

    /// @notice Sells an exact amount through `path`, one pool after another.
    /// @return amountIn The input actually taken. It is less than asked for only when the first
    /// pool runs out of liquidity before the whole amount is sold.
    /// @return amountOut What the last pool paid to the recipient.
    function exactInput(ExactInput calldata params) external returns (uint256 amountIn, uint256 amountOut) {
        return _swap(params);
    }

    function _swap(ExactInput memory params) internal returns (uint256 amountIn, uint256 amountOut) {
        if (block.timestamp > params.deadline) revert Expired();
        if (params.amountIn == 0) revert ZeroAmount();
        uint256 hops = params.path.length;
        if (hops == 0 || hops > MAX_HOPS) revert BadPath();
        Currency expected;
        for (uint256 i; i < hops; ++i) {
            Hop memory hop = params.path[i];
            if (hop.key.currency0.isAddressZero()) revert NativeNotSupported();
            (Currency from, Currency to) =
                hop.zeroForOne ? (hop.key.currency0, hop.key.currency1) : (hop.key.currency1, hop.key.currency0);
            if (i != 0 && Currency.unwrap(from) != Currency.unwrap(expected)) revert BadPath();
            expected = to;
        }
        (amountIn, amountOut) = abi.decode(manager.unlock(abi.encode(msg.sender, params)), (uint256, uint256));
    }

    function unlockCallback(bytes calldata raw) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotPoolManager();
        (address payer, ExactInput memory params) = abi.decode(raw, (address, ExactInput));

        uint256 amountIn;
        uint256 amount = params.amountIn;
        uint256 hops = params.path.length;
        for (uint256 i; i < hops; ++i) {
            Hop memory hop = params.path[i];
            BalanceDelta delta = manager.swap(
                hop.key,
                SwapParams({
                    zeroForOne: hop.zeroForOne,
                    amountSpecified: -int256(amount),
                    sqrtPriceLimitX96: hop.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                ""
            );
            (int128 inDelta, int128 outDelta) =
                hop.zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
            uint256 taken = uint256(uint128(-inDelta));
            if (i == 0) amountIn = taken;
            // Anything a later pool leaves unsold would be stranded in the PoolManager.
            else if (taken != amount) revert PoolOutOfLiquidity(i);
            amount = uint256(uint128(outDelta));
        }
        if (amount < params.amountOutMin) revert TooLittleReceived(amount, params.amountOutMin);

        Hop memory first = params.path[0];
        Hop memory last = params.path[hops - 1];
        Currency currencyIn = first.zeroForOne ? first.key.currency0 : first.key.currency1;
        Currency currencyOut = last.zeroForOne ? last.key.currency1 : last.key.currency0;
        manager.sync(currencyIn);
        IERC20(Currency.unwrap(currencyIn)).safeTransferFrom(payer, address(manager), amountIn);
        manager.settle();
        manager.take(currencyOut, params.recipient, amount);
        return abi.encode(amountIn, amount);
    }
}
