// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {LiquidityHook} from "./LiquidityHook.sol";

/// @title LimitOrders
/// @notice Limit orders, made of liquidity. An order puts one token into the narrowest price
/// range the pool has, on the far side of the current price. As swaps move the price through
/// that range the token is sold for the other one, at the range's prices. Once the price is all
/// the way through, anyone can `fill` the order: the proceeds are taken out and sent to its owner.
///
/// @dev What to know about orders of this kind:
///   - An order sells across its range, one tick spacing wide, so its price is the range's
///     average and not a single figure. It never sells for less than the range's near edge.
///   - Until it is filled, an order is ordinary liquidity. If the price comes back before anyone
///     calls `fill`, the order is turned back into the token it started as. A keeper fills
///     promptly; nothing here guarantees one does.
///   - While it waits and while it trades, the order earns the pool's swap fees like any other
///     unstaked liquidity, less the hook's claim fee. They are paid out with the order.
///   - The owner can cancel at any time and gets whatever the order holds at that moment.
///     Cancelling cannot be paused and needs nobody else.
///   - This contract has no admin. It holds every order's liquidity in the hook under its own
///     name; only an order's owner can cancel it, and a fill pays only its owner.
contract LimitOrders is ReentrancyGuard {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using SafeERC20 for IERC20;

    struct Order {
        address owner;
        PoolId pool;
        int24 tickLower;
        /// True for an order that sells currency0 for currency1.
        bool zeroForOne;
        uint128 liquidity;
        /// The range's fee counters when the order was placed.
        uint256 snap0;
        uint256 snap1;
        /// Where the order sits in its owner's and its pool's lists.
        uint32 ownerIndex;
        uint32 poolIndex;
    }

    struct Range {
        /// The liquidity of all open orders in the range. Equals this contract's shares there.
        uint128 liquidity;
        /// Swap fees per unit of liquidity so far, times 2^128.
        uint256 acc0;
        uint256 acc1;
    }

    struct OrderView {
        uint256 id;
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        bool zeroForOne;
        uint128 liquidity;
        /// What the order holds right now.
        uint256 amount0;
        uint256 amount1;
        /// Fees collected for the order so far. Fees still in the pool are not counted.
        uint256 fees0;
        uint256 fees1;
        bool fillable;
    }

    uint256 internal constant Q128 = 1 << 128;
    /// The hook's claim fee can never be set above this, so it is always accepted.
    uint16 internal constant ANY_CLAIM_FEE = 10_000;

    IPoolManager public immutable manager;
    LiquidityHook public immutable hook;

    uint256 public nextId = 1;
    mapping(uint256 id => Order) internal _orders;
    mapping(PoolId => PoolKey) internal _keys;
    mapping(bytes32 rangeId => Range) public ranges;
    mapping(address owner => uint256[]) internal _byOwner;
    mapping(PoolId => uint256[]) internal _byPool;

    event Placed(uint256 indexed id, address indexed owner, PoolId indexed pool, int24 tickLower, bool zeroForOne, uint128 liquidity, uint256 amountIn);
    event Filled(uint256 indexed id, address indexed owner, uint256 amount0, uint256 amount1, uint256 fees0, uint256 fees1);
    event Cancelled(uint256 indexed id, address indexed owner, uint256 amount0, uint256 amount1, uint256 fees0, uint256 fees1);

    error WrongHook();
    error PoolNotOpen();
    error BadTick();
    /// The range is not wholly on the far side of the price: a swap would do instead.
    error PriceAlreadyThere();
    error ZeroAmount();
    error NotOwner();
    error NotFillable();
    error OnlySelf();
    error TooFewFilled(uint256 filled);

    constructor(LiquidityHook _hook) {
        hook = _hook;
        manager = _hook.poolManager();
    }

    // ------------------------------------------------------------------
    // Orders
    // ------------------------------------------------------------------

    /// @notice Places an order selling `amountIn` of one token across one range of the pool.
    /// @param tickLower The range's lower tick, a multiple of the tick spacing. An order selling
    /// currency0 needs a range above the current price; one selling currency1, a range below it.
    /// @param zeroForOne True to sell currency0 for currency1.
    /// @param amountIn The most to sell. Dust that does not make a whole unit of liquidity stays
    /// with the caller.
    /// @return id The order's id.
    /// @return used How much of the token was taken.
    function place(PoolKey calldata key, int24 tickLower, bool zeroForOne, uint256 amountIn, uint256 deadline)
        external
        nonReentrant
        returns (uint256 id, uint256 used)
    {
        if (address(key.hooks) != address(hook)) revert WrongHook();
        PoolId pool = key.toId();
        (uint160 sqrtPrice, int24 tick,,) = manager.getSlot0(pool);
        if (sqrtPrice == 0) revert PoolNotOpen();
        int24 tickUpper = tickLower + key.tickSpacing;
        if (tickLower % key.tickSpacing != 0 || tickLower < TickMath.minUsableTick(key.tickSpacing) || tickUpper > TickMath.maxUsableTick(key.tickSpacing)) {
            revert BadTick();
        }
        if (zeroForOne ? tick >= tickLower : tick < tickUpper) revert PriceAlreadyThere();

        uint160 sqrtLower = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sqrtUpper = TickMath.getSqrtPriceAtTick(tickUpper);
        uint128 liquidity = zeroForOne
            ? LiquidityAmounts.getLiquidityForAmount0(sqrtLower, sqrtUpper, amountIn)
            : LiquidityAmounts.getLiquidityForAmount1(sqrtLower, sqrtUpper, amountIn);
        if (liquidity == 0) revert ZeroAmount();

        if (_keys[pool].tickSpacing == 0) _keys[pool] = key;
        Range storage range = ranges[_rangeId(pool, tickLower)];
        // Fees earned so far belong to the orders already there.
        _harvest(key, tickLower, tickUpper, range);

        IERC20 token = IERC20(Currency.unwrap(zeroForOne ? key.currency0 : key.currency1));
        token.safeTransferFrom(msg.sender, address(this), amountIn);
        token.forceApprove(address(hook), amountIn);
        (uint256 used0, uint256 used1) =
            hook.deposit(key, tickLower, tickUpper, liquidity, zeroForOne ? amountIn : 0, zeroForOne ? 0 : amountIn, deadline, false);
        token.forceApprove(address(hook), 0);
        used = used0 + used1;
        if (amountIn > used) token.safeTransfer(msg.sender, amountIn - used);

        id = nextId++;
        range.liquidity += liquidity;
        _orders[id] = Order({
            owner: msg.sender,
            pool: pool,
            tickLower: tickLower,
            zeroForOne: zeroForOne,
            liquidity: liquidity,
            snap0: range.acc0,
            snap1: range.acc1,
            ownerIndex: uint32(_byOwner[msg.sender].length),
            poolIndex: uint32(_byPool[pool].length)
        });
        _byOwner[msg.sender].push(id);
        _byPool[pool].push(id);
        emit Placed(id, msg.sender, pool, tickLower, zeroForOne, liquidity, used);
    }

    /// @notice Cancels the caller's order and sends what it holds, and its fees, to `to`.
    /// Works whatever the price is and whether or not the hook is paused.
    function cancel(uint256 id, address to) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        Order memory order = _orders[id];
        if (order.owner != msg.sender) revert NotOwner();
        uint256 fees0;
        uint256 fees1;
        (amount0, amount1, fees0, fees1) = _close(id, order, to);
        emit Cancelled(id, order.owner, amount0, amount1, fees0, fees1);
    }

    /// @notice Fills the orders in `ids` that the price has gone all the way through, sending
    /// each one's proceeds to its owner. Anyone can call it. Orders that are not ready, are gone,
    /// or whose owner cannot be paid are skipped.
    /// @param minFilled The fewest orders that must be filled, or the call reverts. A skipped
    /// order looks the same whether it was not ready or its fill ran out of gas, and a wallet's
    /// gas estimate settles for the least gas that does not revert: pass the number expected,
    /// so that the estimate is one that really fills them.
    /// @return filled How many orders were filled.
    function fill(uint256[] calldata ids, uint256 minFilled) external nonReentrant returns (uint256 filled) {
        for (uint256 i; i < ids.length; ++i) {
            // One order that cannot be paid out must not hold up the others.
            try this.fillOne(ids[i]) {
                ++filled;
            } catch {}
        }
        if (filled < minFilled) revert TooFewFilled(filled);
    }

    /// @dev One fill, as a call of its own so that it can fail by itself. Only `fill` calls it.
    function fillOne(uint256 id) external {
        if (msg.sender != address(this)) revert OnlySelf();
        Order memory order = _orders[id];
        if (order.owner == address(0) || !_fillable(order)) revert NotFillable();
        (uint256 amount0, uint256 amount1, uint256 fees0, uint256 fees1) = _close(id, order, order.owner);
        emit Filled(id, order.owner, amount0, amount1, fees0, fees1);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Whether the price has gone all the way through an order's range.
    function isFillable(uint256 id) external view returns (bool) {
        Order memory order = _orders[id];
        return order.owner != address(0) && _fillable(order);
    }

    function ownerOf(uint256 id) external view returns (address) {
        return _orders[id].owner;
    }

    /// @notice An owner's open orders.
    function ordersOf(address owner) external view returns (OrderView[] memory list) {
        uint256[] storage ids = _byOwner[owner];
        list = new OrderView[](ids.length);
        for (uint256 i; i < ids.length; ++i) list[i] = _view(ids[i]);
    }

    /// @notice How many open orders a pool has.
    function openCount(PoolId pool) external view returns (uint256) {
        return _byPool[pool].length;
    }

    /// @notice The orders among a pool's open ones, from position `start`, that can be filled
    /// now: at most `count` positions are looked at.
    function fillable(PoolId pool, uint256 start, uint256 count) external view returns (uint256[] memory ids) {
        uint256[] storage all = _byPool[pool];
        uint256 end = start + count > all.length ? all.length : start + count;
        if (start >= end) return ids;
        uint256[] memory found = new uint256[](end - start);
        uint256 n;
        for (uint256 i = start; i < end; ++i) {
            if (_fillable(_orders[all[i]])) found[n++] = all[i];
        }
        ids = new uint256[](n);
        for (uint256 i; i < n; ++i) ids[i] = found[i];
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    function _rangeId(PoolId pool, int24 tickLower) internal pure returns (bytes32) {
        return keccak256(abi.encode(pool, tickLower));
    }

    function _fillable(Order memory order) internal view returns (bool) {
        (, int24 tick,,) = manager.getSlot0(order.pool);
        return order.zeroForOne ? tick >= order.tickLower + _keys[order.pool].tickSpacing : tick < order.tickLower;
    }

    /// @dev Collects the range's swap fees from the hook and shares them among its orders. A hook
    /// that is paused does not pay fees out; they wait there for the next collection.
    function _harvest(PoolKey memory key, int24 tickLower, int24 tickUpper, Range storage range) internal {
        if (range.liquidity == 0) return;
        try hook.claimFees(key, tickLower, tickUpper, address(this), ANY_CLAIM_FEE) returns (uint256 fees0, uint256 fees1) {
            if (fees0 > 0) range.acc0 += FullMath.mulDiv(fees0, Q128, range.liquidity);
            if (fees1 > 0) range.acc1 += FullMath.mulDiv(fees1, Q128, range.liquidity);
        } catch {}
    }

    /// @dev Takes an order out of the hook and pays it, with its fees, to `to`.
    function _close(uint256 id, Order memory order, address to)
        internal
        returns (uint256 amount0, uint256 amount1, uint256 fees0, uint256 fees1)
    {
        PoolKey memory key = _keys[order.pool];
        int24 tickUpper = order.tickLower + key.tickSpacing;
        Range storage range = ranges[_rangeId(order.pool, order.tickLower)];
        _harvest(key, order.tickLower, tickUpper, range);
        fees0 = FullMath.mulDiv(order.liquidity, range.acc0 - order.snap0, Q128);
        fees1 = FullMath.mulDiv(order.liquidity, range.acc1 - order.snap1, Q128);

        range.liquidity -= order.liquidity;
        _remove(_byOwner[order.owner], order.ownerIndex, true);
        _remove(_byPool[order.pool], order.poolIndex, false);
        delete _orders[id];

        (amount0, amount1) = hook.withdraw(key, order.tickLower, tickUpper, order.liquidity, to, 0, 0, block.timestamp);
        if (fees0 > 0) IERC20(Currency.unwrap(key.currency0)).safeTransfer(to, fees0);
        if (fees1 > 0) IERC20(Currency.unwrap(key.currency1)).safeTransfer(to, fees1);
    }

    /// @dev Removes one id from a list by moving the last one into its place.
    function _remove(uint256[] storage list, uint32 index, bool ownerList) internal {
        uint256 last = list[list.length - 1];
        if (index != list.length - 1) {
            list[index] = last;
            if (ownerList) _orders[last].ownerIndex = index;
            else _orders[last].poolIndex = index;
        }
        list.pop();
    }

    function _view(uint256 id) internal view returns (OrderView memory v) {
        Order memory order = _orders[id];
        PoolKey memory key = _keys[order.pool];
        Range storage range = ranges[_rangeId(order.pool, order.tickLower)];
        int24 tickUpper = order.tickLower + key.tickSpacing;
        (uint160 sqrtPrice,,,) = manager.getSlot0(order.pool);
        uint160 a = TickMath.getSqrtPriceAtTick(order.tickLower);
        uint160 b = TickMath.getSqrtPriceAtTick(tickUpper);
        uint160 p = sqrtPrice < a ? a : sqrtPrice > b ? b : sqrtPrice;
        v = OrderView({
            id: id,
            key: key,
            tickLower: order.tickLower,
            tickUpper: tickUpper,
            zeroForOne: order.zeroForOne,
            liquidity: order.liquidity,
            amount0: SqrtPriceMath.getAmount0Delta(p, b, order.liquidity, false),
            amount1: SqrtPriceMath.getAmount1Delta(a, p, order.liquidity, false),
            fees0: FullMath.mulDiv(order.liquidity, range.acc0 - order.snap0, Q128),
            fees1: FullMath.mulDiv(order.liquidity, range.acc1 - order.snap1, Q128),
            fillable: _fillable(order)
        });
    }
}
