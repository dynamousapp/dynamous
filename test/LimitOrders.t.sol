// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {LimitOrders} from "../src/LimitOrders.sol";

contract LimitOrdersTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint256 constant Q96 = 1 << 96;

    LiquidityHook hook;
    LimitOrders orders;
    MockERC20 token0;
    MockERC20 token1;
    PoolId id;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address whale = makeAddr("whale");
    address anyone = makeAddr("anyone");

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        token0 = MockERC20(Currency.unwrap(currency0));
        token1 = MockERC20(Currency.unwrap(currency1));

        AccessManager authority = new AccessManager(address(this));
        address hookAddress = address(
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG)
                ^ (uint160(0x4444) << 144)
        );
        deployCodeTo("LiquidityHook.sol:LiquidityHook", abi.encode(manager, address(authority), uint24(50_000)), hookAddress);
        hook = LiquidityHook(hookAddress);

        key = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(hook)));
        id = key.toId();
        // A flat 0.30% fee.
        hook.configureVolatility(
            key,
            DynamicFeeHook.FeeBand(3000, 3000, 3000, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 0, decayPeriod: 1 hours, maxAccumulator: 0})
        );
        manager.initialize(key, SQRT_PRICE_1_1);
        orders = new LimitOrders(hook);

        for (uint256 i; i < 3; ++i) {
            address user = [alice, bob, whale][i];
            token0.mint(user, 1e30);
            token1.mint(user, 1e30);
            vm.startPrank(user);
            token0.approve(address(orders), type(uint256).max);
            token1.approve(address(orders), type(uint256).max);
            token0.approve(address(hook), type(uint256).max);
            token1.approve(address(hook), type(uint256).max);
            vm.stopPrank();
        }
        // Deep liquidity from someone else, so the price can be moved.
        vm.prank(whale);
        hook.deposit(key, -6000, 6000, 1_000_000 ether, type(uint256).max, type(uint256).max, block.timestamp, false);
    }

    // ------------------------------------------------------------------
    // Placing
    // ------------------------------------------------------------------

    function test_place_sellsOneTokenAcrossOneRange() public {
        vm.prank(alice);
        (uint256 orderId, uint256 used) = orders.place(key, 120, true, 10 ether, block.timestamp);

        assertEq(orderId, 1);
        assertApproxEqAbs(used, 10 ether, 1e6);
        assertEq(token0.balanceOf(alice), 1e30 - used);
        assertEq(token1.balanceOf(alice), 1e30);
        assertEq(orders.ownerOf(1), alice);

        LimitOrders.OrderView[] memory list = orders.ordersOf(alice);
        assertEq(list.length, 1);
        assertEq(list[0].tickLower, 120);
        assertEq(list[0].tickUpper, 180);
        assertTrue(list[0].zeroForOne);
        assertApproxEqAbs(list[0].amount0, used, 2);
        assertEq(list[0].amount1, 0);
        assertFalse(list[0].fillable);

        // The liquidity sits in the hook under this contract's name, unstaked, and nothing is left behind.
        LiquidityHook.PositionView memory position = hook.positionOf(address(orders), key, 120, 180);
        assertEq(position.shares, list[0].liquidity);
        assertEq(position.staked, 0);
        _assertHoldsNothing();
    }

    function test_place_rejectsWhatCannotBeAnOrder() public {
        vm.startPrank(alice);
        // Selling currency0 needs a range above the price; the price is at tick 0.
        vm.expectRevert(LimitOrders.PriceAlreadyThere.selector);
        orders.place(key, 0, true, 1 ether, block.timestamp);
        vm.expectRevert(LimitOrders.PriceAlreadyThere.selector);
        orders.place(key, -60, true, 1 ether, block.timestamp);
        // Selling currency1 needs a range below it.
        vm.expectRevert(LimitOrders.PriceAlreadyThere.selector);
        orders.place(key, 0, false, 1 ether, block.timestamp);
        vm.expectRevert(LimitOrders.PriceAlreadyThere.selector);
        orders.place(key, 60, false, 1 ether, block.timestamp);

        vm.expectRevert(LimitOrders.BadTick.selector);
        orders.place(key, 121, true, 1 ether, block.timestamp);
        vm.expectRevert(LimitOrders.BadTick.selector);
        orders.place(key, 887_220, true, 1 ether, block.timestamp);
        vm.expectRevert(LimitOrders.ZeroAmount.selector);
        orders.place(key, 120, true, 0, block.timestamp);
        vm.expectRevert(LiquidityHook.Expired.selector);
        orders.place(key, 120, true, 1 ether, block.timestamp - 1);

        PoolKey memory other = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));
        vm.expectRevert(LimitOrders.PoolNotOpen.selector);
        orders.place(other, 120, true, 1 ether, block.timestamp);
        other.hooks = IHooks(address(0xBEEF));
        vm.expectRevert(LimitOrders.WrongHook.selector);
        orders.place(other, 120, true, 1 ether, block.timestamp);
        vm.stopPrank();
        assertEq(orders.openCount(id), 0);
    }

    // ------------------------------------------------------------------
    // Filling
    // ------------------------------------------------------------------

    function test_fill_sellOrderPaysTheOwnerOnceThePriceIsThrough() public {
        vm.prank(alice);
        (, uint256 used) = orders.place(key, 120, true, 10 ether, block.timestamp);

        // Inside the range is not through it.
        _moveTo(150);
        assertFalse(orders.isFillable(1));
        vm.prank(anyone);
        assertEq(orders.fill(_ids(1), 0), 0);
        assertEq(orders.ownerOf(1), alice);

        _moveTo(200);
        assertTrue(orders.isFillable(1));
        assertEq(orders.fillable(id, 0, 10).length, 1);
        vm.prank(anyone);
        assertEq(orders.fill(_ids(1), 0), 1);

        uint256 got = token1.balanceOf(alice) - 1e30;
        // Sold at the range's average price, about tick 150, plus the swap fees it earned.
        assertApproxEqRel(got, _at(used, 150), 0.004e18);
        // Never for less than the price she asked for, the range's lower edge.
        assertGe(got, _at(used, 120));
        // The caller gets nothing; the order is gone.
        assertEq(token1.balanceOf(anyone), 0);
        assertEq(orders.ownerOf(1), address(0));
        assertEq(orders.ordersOf(alice).length, 0);
        assertEq(orders.openCount(id), 0);
        assertEq(hook.positionOf(address(orders), key, 120, 180).shares, 0);
        _assertHoldsNothing();
        // A second fill does nothing.
        assertEq(orders.fill(_ids(1), 0), 0);
    }

    function test_fill_buyOrderMirrorsIt() public {
        // Bob bids for currency0 below the price, paying currency1.
        vm.prank(bob);
        (, uint256 used) = orders.place(key, -180, false, 10 ether, block.timestamp);
        assertEq(token1.balanceOf(bob), 1e30 - used);

        _moveTo(-150);
        assertFalse(orders.isFillable(1));
        _moveTo(-200);
        assertEq(orders.fill(_ids(1), 0), 1);

        uint256 got = token0.balanceOf(bob) - 1e30;
        // He paid about the price at tick -150 for each currency0, and at most the price at -120.
        assertApproxEqRel(got, _inverse(used, -150), 0.004e18);
        assertGe(got, _inverse(used, -120));
        _assertHoldsNothing();
    }

    function test_fill_anOrderThePriceCameBackFromIsNotFilled() public {
        vm.prank(alice);
        (, uint256 used) = orders.place(key, 120, true, 10 ether, block.timestamp);
        _moveTo(300);
        assertTrue(orders.isFillable(1));
        // Nobody fills it, and the price falls back.
        _moveTo(0);
        assertFalse(orders.isFillable(1));
        assertEq(orders.fill(_ids(1), 0), 0);
        // It is currency0 again, with the fees of two crossings on top.
        LimitOrders.OrderView memory v = orders.ordersOf(alice)[0];
        assertApproxEqAbs(v.amount0, used, 2);
        assertEq(v.amount1, 0);
    }

    function test_fill_skipsWhatIsNotReadyAndCarriesOn() public {
        vm.startPrank(alice);
        orders.place(key, 120, true, 1 ether, block.timestamp);
        orders.place(key, 600, true, 1 ether, block.timestamp);
        orders.place(key, 180, true, 1 ether, block.timestamp);
        vm.stopPrank();
        _moveTo(400);

        uint256[] memory ready = orders.fillable(id, 0, 10);
        assertEq(ready.length, 2);
        assertEq(ready[0], 1);
        assertEq(ready[1], 3);
        // A window over the list sees only its part.
        assertEq(orders.fillable(id, 1, 1).length, 0);
        assertEq(orders.fillable(id, 2, 5).length, 1);
        assertEq(orders.fillable(id, 9, 5).length, 0);

        uint256[] memory ids = new uint256[](4);
        (ids[0], ids[1], ids[2], ids[3]) = (2, 99, 3, 1);
        assertEq(orders.fill(ids, 0), 2);
        LimitOrders.OrderView[] memory left = orders.ordersOf(alice);
        assertEq(left.length, 1);
        assertEq(left[0].id, 2);
        assertEq(orders.openCount(id), 1);
        // The lists still line up: the last order can be cancelled.
        vm.prank(alice);
        orders.cancel(2, alice);
        assertEq(orders.openCount(id), 0);
        _assertHoldsNothing();
    }

    function test_fill_anOwnerWhoCannotBePaidDoesNotBlockTheRest() public {
        vm.prank(alice);
        orders.place(key, 120, true, 1 ether, block.timestamp);
        vm.prank(bob);
        orders.place(key, 120, true, 1 ether, block.timestamp);
        _moveTo(300);
        // The token refuses to pay Alice (a blocked address, say).
        vm.mockCallRevert(address(token1), abi.encodeWithSelector(IERC20.transfer.selector, alice), "blocked");

        uint256[] memory ids = new uint256[](2);
        (ids[0], ids[1]) = (1, 2);
        assertEq(orders.fill(ids, 0), 1);
        assertGt(token1.balanceOf(bob), 1e30);
        // Alice's order is untouched and still hers.
        assertEq(orders.ownerOf(1), alice);
        vm.clearMockedCalls();
        assertEq(orders.fill(ids, 0), 1);
        assertGt(token1.balanceOf(alice), 1e30);
    }

    function test_fill_revertsBelowTheMinimumAskedFor() public {
        vm.startPrank(alice);
        orders.place(key, 120, true, 1 ether, block.timestamp);
        orders.place(key, 600, true, 1 ether, block.timestamp);
        vm.stopPrank();
        _moveTo(300);
        uint256[] memory ids = new uint256[](2);
        (ids[0], ids[1]) = (1, 2);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.TooFewFilled.selector, 1));
        orders.fill(ids, 2);
        // Too little gas for the fill itself must fail the call, not skip the order quietly.
        vm.expectRevert();
        orders.fill{gas: 120_000}(ids, 1);
        assertEq(orders.ownerOf(1), alice);
        assertEq(orders.fill(ids, 1), 1);
    }

    function test_fill_onlyThroughFill() public {
        vm.prank(alice);
        orders.place(key, 120, true, 1 ether, block.timestamp);
        _moveTo(300);
        vm.prank(anyone);
        vm.expectRevert(LimitOrders.OnlySelf.selector);
        orders.fillOne(1);
    }

    // ------------------------------------------------------------------
    // Cancelling
    // ------------------------------------------------------------------

    function test_cancel_returnsWhatTheOrderHolds() public {
        vm.prank(alice);
        (, uint256 used) = orders.place(key, 120, true, 10 ether, block.timestamp);

        vm.prank(bob);
        vm.expectRevert(LimitOrders.NotOwner.selector);
        orders.cancel(1, bob);

        vm.prank(alice);
        (uint256 amount0, uint256 amount1) = orders.cancel(1, alice);
        assertApproxEqAbs(amount0, used, 2);
        assertEq(amount1, 0);
        assertApproxEqAbs(token0.balanceOf(alice), 1e30, 2);
        // Gone: it cannot be cancelled twice or filled.
        vm.prank(alice);
        vm.expectRevert(LimitOrders.NotOwner.selector);
        orders.cancel(1, alice);
        _assertHoldsNothing();
    }

    function test_cancel_partWayThroughReturnsAMix() public {
        vm.prank(alice);
        (, uint256 used) = orders.place(key, 120, true, 10 ether, block.timestamp);
        _moveTo(150);
        vm.prank(alice);
        (uint256 amount0, uint256 amount1) = orders.cancel(1, bob);
        assertGt(amount0, 0);
        assertGt(amount1, 0);
        assertLt(amount0, used);
        // Paid to whoever she named, fees included.
        assertGe(token0.balanceOf(bob), 1e30 + amount0);
        assertGe(token1.balanceOf(bob), 1e30 + amount1);
        // What was sold went at no less than her price.
        assertGe(amount1, _at(used - amount0, 120));
    }

    function test_cancel_worksWhileTheHookIsPaused() public {
        vm.prank(alice);
        (, uint256 used) = orders.place(key, 120, true, 10 ether, block.timestamp);
        hook.setPaused(true);

        vm.prank(bob);
        vm.expectRevert(LiquidityHook.Paused.selector);
        orders.place(key, 120, true, 1 ether, block.timestamp);
        vm.prank(alice);
        (uint256 amount0,) = orders.cancel(1, alice);
        assertApproxEqAbs(amount0, used, 2);
    }

    // ------------------------------------------------------------------
    // Fees and sharing a range
    // ------------------------------------------------------------------

    function test_fees_goToTheOrdersThatWereThere() public {
        vm.prank(alice);
        (, uint256 aliceUsed) = orders.place(key, 120, true, 10 ether, block.timestamp);
        // The price crosses the range and comes back: Alice's order earned fees both ways.
        _moveTo(300);
        _moveTo(0);
        // Bob joins the same range afterwards, three times her size.
        vm.prank(bob);
        (, uint256 bobUsed) = orders.place(key, 120, true, 30 ether, block.timestamp);

        LimitOrders.OrderView memory a = orders.ordersOf(alice)[0];
        LimitOrders.OrderView memory b = orders.ordersOf(bob)[0];
        assertGt(a.fees0 + a.fees1, 0);
        assertEq(b.fees0 + b.fees1, 0);
        assertEq(hook.positionOf(address(orders), key, 120, 180).shares, a.liquidity + b.liquidity);

        _moveTo(300);
        uint256[] memory ids = new uint256[](2);
        (ids[0], ids[1]) = (1, 2);
        assertEq(orders.fill(ids, 0), 2);

        uint256 aliceGot = token1.balanceOf(alice) - 1e30;
        uint256 bobGot = token1.balanceOf(bob) - 1e30;
        // Per token sold Alice did better: she has the earlier crossings' fees. Bob got none of them.
        assertGt(aliceGot * bobUsed, bobGot * aliceUsed);
        assertGe(bobGot, _at(bobUsed, 120));
        // Alice also holds the currency0 fees of the crossing back down.
        assertGt(token0.balanceOf(alice), 1e30 - aliceUsed);
        assertEq(token0.balanceOf(bob), 1e30 - bobUsed);
        // Rounding leaves dust at most.
        assertLt(token0.balanceOf(address(orders)), 10);
        assertLt(token1.balanceOf(address(orders)), 10);
    }

    function test_fees_aBuyAndASellCanShareARange() public {
        vm.prank(alice);
        (, uint256 aliceUsed) = orders.place(key, 120, true, 10 ether, block.timestamp);
        _moveTo(300);
        // Alice's order is through but unfilled; Bob now bids in the very same range.
        vm.prank(bob);
        (, uint256 bobUsed) = orders.place(key, 120, false, 10 ether, block.timestamp);

        assertEq(orders.fill(_ids(1), 0), 1);
        assertGe(token1.balanceOf(alice) - 1e30, _at(aliceUsed, 120));
        // Bob's order is intact.
        LimitOrders.OrderView memory b = orders.ordersOf(bob)[0];
        assertApproxEqAbs(b.amount1, bobUsed, 2);
        assertFalse(b.fillable);

        _moveTo(0);
        assertEq(orders.fill(_ids(2), 0), 1);
        assertGe(token0.balanceOf(bob) - 1e30, _inverse(bobUsed, 180));
    }

    // ------------------------------------------------------------------
    // Fuzzing
    // ------------------------------------------------------------------

    function testFuzz_fill_neverBelowTheLimitPrice(uint96 amount, int8 slot, bool zeroForOne) public {
        amount = uint96(bound(amount, 1e9, 1000 ether));
        // Ranges from 1 to 40 spacings away from the price, on the side the order needs.
        int24 steps = int24(int256(bound(slot, 1, 40)));
        int24 tickLower = zeroForOne ? steps * 60 : -steps * 60 - 60;

        vm.prank(alice);
        (, uint256 used) = orders.place(key, tickLower, zeroForOne, amount, block.timestamp);
        assertLe(used, amount);
        _moveTo(zeroForOne ? tickLower + 200 : tickLower - 200);
        assertEq(orders.fill(_ids(1), 0), 1);

        if (zeroForOne) {
            assertEq(token0.balanceOf(alice), 1e30 - used);
            // One wei of rounding per step of the conversion, at most.
            assertGe(token1.balanceOf(alice) - 1e30 + 2, _at(used, tickLower));
        } else {
            assertEq(token1.balanceOf(alice), 1e30 - used);
            assertGe(token0.balanceOf(alice) - 1e30 + 2, _inverse(used, tickLower + 60));
        }
        assertEq(orders.openCount(id), 0);
        assertLt(token0.balanceOf(address(orders)), 10);
        assertLt(token1.balanceOf(address(orders)), 10);
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _ids(uint256 one) internal pure returns (uint256[] memory ids) {
        ids = new uint256[](1);
        ids[0] = one;
    }

    /// Currency1 for `amount0` of currency0 at a tick's price.
    function _at(uint256 amount0, int24 tick) internal pure returns (uint256) {
        uint160 sqrtPrice = TickMath.getSqrtPriceAtTick(tick);
        return FullMath.mulDiv(FullMath.mulDiv(amount0, sqrtPrice, Q96), sqrtPrice, Q96);
    }

    /// Currency0 for `amount1` of currency1 at a tick's price.
    function _inverse(uint256 amount1, int24 tick) internal pure returns (uint256) {
        uint160 sqrtPrice = TickMath.getSqrtPriceAtTick(tick);
        return FullMath.mulDiv(FullMath.mulDiv(amount1, Q96, sqrtPrice), Q96, sqrtPrice);
    }

    /// Nothing but the wei that sharing fees out rounds down.
    function _assertHoldsNothing() internal view {
        assertLt(token0.balanceOf(address(orders)), 10);
        assertLt(token1.balanceOf(address(orders)), 10);
        assertEq(token0.allowance(address(orders), address(hook)), 0);
        assertEq(token1.allowance(address(orders), address(hook)), 0);
    }

    /// Swaps until the pool's price reaches `tick`.
    function _moveTo(int24 tick) internal {
        (uint160 price,,,) = manager.getSlot0(id);
        uint160 target = TickMath.getSqrtPriceAtTick(tick);
        if (price == target) return;
        swapRouter.swap(
            key,
            SwapParams({zeroForOne: target < price, amountSpecified: -1e30, sqrtPriceLimitX96: target}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }
}
