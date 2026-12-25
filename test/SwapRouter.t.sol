// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {SwapRouter} from "../src/SwapRouter.sol";

contract SwapRouterTest is Test, Deployers {
    LiquidityHook hook;
    SwapRouter router;
    MockERC20 token0;
    MockERC20 token1;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_797_206_400);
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
        // A flat 0.30% fee.
        hook.configureVolatility(
            key,
            DynamicFeeHook.FeeBand(3000, 3000, 3000, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 0, decayPeriod: 1 hours, maxAccumulator: 0})
        );
        manager.initialize(key, SQRT_PRICE_1_1);
        token0.approve(address(hook), type(uint256).max);
        token1.approve(address(hook), type(uint256).max);
        hook.deposit(key, -600, 600, 1000 ether, type(uint256).max, type(uint256).max, block.timestamp, false);

        router = new SwapRouter(manager);
        token0.mint(alice, 100 ether);
        token1.mint(alice, 100 ether);
        vm.startPrank(alice);
        token0.approve(address(router), type(uint256).max);
        token1.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _params(bool zeroForOne, uint128 amountIn, uint128 minOut, address to)
        internal
        view
        returns (SwapRouter.ExactInputSingle memory)
    {
        return SwapRouter.ExactInputSingle(key, zeroForOne, amountIn, minOut, to, block.timestamp);
    }

    function test_swap_paysTheRecipient() public {
        vm.prank(alice);
        (uint256 paid, uint256 received) = router.exactInputSingle(_params(true, 1 ether, 0, bob));

        assertEq(paid, 1 ether);
        assertEq(token0.balanceOf(alice), 99 ether);
        assertEq(token1.balanceOf(bob), received);
        // 1:1 price, 0.30% fee, a little price impact.
        assertApproxEqRel(received, 0.997 ether, 0.002e18);
        assertLt(received, 0.997 ether);
        // Nothing is left in the router.
        assertEq(token0.balanceOf(address(router)), 0);
        assertEq(token1.balanceOf(address(router)), 0);
    }

    function test_swap_otherDirection() public {
        vm.prank(alice);
        (, uint256 received) = router.exactInputSingle(_params(false, 1 ether, 0, alice));
        assertEq(token1.balanceOf(alice), 99 ether);
        assertEq(token0.balanceOf(alice), 100 ether + received);
    }

    function test_swap_revertsBelowTheMinimum() public {
        vm.startPrank(alice);
        vm.expectRevert();
        router.exactInputSingle(_params(true, 1 ether, 0.9975 ether, alice));
        // The same swap with a minimum it can meet goes through.
        router.exactInputSingle(_params(true, 1 ether, 0.99 ether, alice));
        vm.stopPrank();
    }

    function test_swap_minimumProtectsAgainstAPriceMove() public {
        // Alice quotes the swap, then someone moves the price before hers lands.
        uint256 snapshot = vm.snapshotState();
        vm.prank(alice);
        (, uint256 quoted) = router.exactInputSingle(_params(true, 1 ether, 0, alice));
        vm.revertToState(snapshot);

        token0.approve(address(router), type(uint256).max);
        router.exactInputSingle(_params(true, 20 ether, 0, address(this)));

        uint128 minOut = uint128(quoted * 995 / 1000);
        vm.prank(alice);
        vm.expectPartialRevert(SwapRouter.TooLittleReceived.selector);
        router.exactInputSingle(_params(true, 1 ether, minOut, alice));
        assertEq(token0.balanceOf(alice), 100 ether);
    }

    function test_swap_revertsAfterTheDeadline() public {
        SwapRouter.ExactInputSingle memory params = _params(true, 1 ether, 0, alice);
        params.deadline = block.timestamp - 1;
        vm.prank(alice);
        vm.expectRevert(SwapRouter.Expired.selector);
        router.exactInputSingle(params);
    }

    function test_swap_rejectsZeroAndStrangers() public {
        vm.prank(alice);
        vm.expectRevert(SwapRouter.ZeroAmount.selector);
        router.exactInputSingle(_params(true, 0, 0, alice));

        // Only the PoolManager may call back, so nobody can spend another user's approval.
        vm.prank(bob);
        vm.expectRevert(SwapRouter.NotPoolManager.selector);
        router.unlockCallback(abi.encode(alice, _path(_hop(key, true), 1 ether, 0, bob)));
    }

    function test_swap_takesOnlyWhatThePoolCanFill() public {
        token0.mint(alice, 1e24);
        vm.prank(alice);
        (uint256 paid, uint256 received) = router.exactInputSingle(_params(true, 1e24, 0, alice));
        // The pool only has liquidity down to tick -600.
        assertLt(paid, 100 ether);
        assertGt(received, 0);
        assertEq(token0.balanceOf(alice), 100 ether + 1e24 - paid);
    }

    function testFuzz_swap_neverPaysLessThanTheMinimum(uint64 amountIn, uint64 minOut, bool zeroForOne) public {
        amountIn = uint64(bound(amountIn, 1e9, 10 ether));
        uint256 before = (zeroForOne ? token1 : token0).balanceOf(bob);
        vm.prank(alice);
        try router.exactInputSingle(_params(zeroForOne, amountIn, minOut, bob)) returns (uint256, uint256 received) {
            assertGe(received, minOut);
            assertEq((zeroForOne ? token1 : token0).balanceOf(bob) - before, received);
        } catch {
            assertEq((zeroForOne ? token1 : token0).balanceOf(bob), before);
        }
    }

    // ------------------------------------------------------------------
    // Chains of pools
    // ------------------------------------------------------------------

    /// A second pool that shares `shared` with the first one, at the same price and fee.
    function _secondPool(MockERC20 shared) internal returns (PoolKey memory other, MockERC20 token2) {
        token2 = new MockERC20("Third", "THD", 18);
        token2.mint(address(this), 1e30);
        token2.approve(address(hook), type(uint256).max);
        (Currency a, Currency b) = address(shared) < address(token2)
            ? (Currency.wrap(address(shared)), Currency.wrap(address(token2)))
            : (Currency.wrap(address(token2)), Currency.wrap(address(shared)));
        other = PoolKey(a, b, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(hook)));
        hook.configureVolatility(
            other,
            DynamicFeeHook.FeeBand(3000, 3000, 3000, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 0, decayPeriod: 1 hours, maxAccumulator: 0})
        );
        manager.initialize(other, SQRT_PRICE_1_1);
        hook.deposit(other, -600, 600, 1000 ether, type(uint256).max, type(uint256).max, block.timestamp, false);
    }

    function _hop(PoolKey memory k, bool zeroForOne) internal pure returns (SwapRouter.Hop[] memory path) {
        path = new SwapRouter.Hop[](1);
        path[0] = SwapRouter.Hop(k, zeroForOne);
    }

    function _path(SwapRouter.Hop[] memory path, uint128 amountIn, uint128 minOut, address to)
        internal
        view
        returns (SwapRouter.ExactInput memory)
    {
        return SwapRouter.ExactInput(path, amountIn, minOut, to, block.timestamp);
    }

    /// token0 -> token1 in the first pool, then token1 -> token2 in the second.
    function _twoHops() internal returns (SwapRouter.Hop[] memory path, MockERC20 token2) {
        PoolKey memory other;
        (other, token2) = _secondPool(token1);
        path = new SwapRouter.Hop[](2);
        path[0] = SwapRouter.Hop(key, true);
        path[1] = SwapRouter.Hop(other, Currency.unwrap(other.currency0) == address(token1));
    }

    function test_path_onePoolMatchesTheSingleSwap() public {
        uint256 snapshot = vm.snapshotState();
        vm.prank(alice);
        (uint256 paidSingle, uint256 receivedSingle) = router.exactInputSingle(_params(true, 1 ether, 0, bob));
        vm.revertToState(snapshot);

        vm.prank(alice);
        (uint256 paid, uint256 received) = router.exactInput(_path(_hop(key, true), 1 ether, 0, bob));
        assertEq(paid, paidSingle);
        assertEq(received, receivedSingle);
    }

    function test_path_twoPoolsPayTheLastTokenOnly() public {
        (SwapRouter.Hop[] memory path, MockERC20 token2) = _twoHops();
        uint256 managerToken1 = token1.balanceOf(address(manager));

        vm.prank(alice);
        (uint256 paid, uint256 received) = router.exactInput(_path(path, 1 ether, 0, bob));

        assertEq(paid, 1 ether);
        assertEq(token0.balanceOf(alice), 99 ether);
        assertEq(token2.balanceOf(bob), received);
        // Two 0.30% fees and a little price impact in each pool.
        assertApproxEqRel(received, 0.994009 ether, 0.004e18);
        assertLt(received, 0.994009 ether);
        // The middle token never leaves the PoolManager, and nobody else is paid any of it.
        assertEq(token1.balanceOf(alice), 100 ether);
        assertEq(token1.balanceOf(bob), 0);
        assertEq(token1.balanceOf(address(manager)), managerToken1);
        // Nothing is left in the router.
        assertEq(token0.balanceOf(address(router)), 0);
        assertEq(token1.balanceOf(address(router)), 0);
        assertEq(token2.balanceOf(address(router)), 0);
    }

    function test_path_twoPoolsMatchTwoSeparateSwaps() public {
        (SwapRouter.Hop[] memory path, MockERC20 token2) = _twoHops();
        vm.prank(alice);
        token2.approve(address(router), type(uint256).max);

        uint256 snapshot = vm.snapshotState();
        vm.startPrank(alice);
        (, uint256 middle) = router.exactInput(_path(_hop(path[0].key, path[0].zeroForOne), 1 ether, 0, alice));
        (, uint256 separate) =
            router.exactInput(_path(_hop(path[1].key, path[1].zeroForOne), uint128(middle), 0, alice));
        vm.stopPrank();
        vm.revertToState(snapshot);

        vm.prank(alice);
        (, uint256 chained) = router.exactInput(_path(path, 1 ether, 0, alice));
        assertEq(chained, separate);
    }

    function test_path_minimumAppliesToTheFinalOutput() public {
        (SwapRouter.Hop[] memory path,) = _twoHops();
        vm.startPrank(alice);
        // More than one pool's fee would leave, less than two pools' fees leave.
        vm.expectPartialRevert(SwapRouter.TooLittleReceived.selector);
        router.exactInput(_path(path, 1 ether, 0.996 ether, alice));
        router.exactInput(_path(path, 1 ether, 0.99 ether, alice));
        vm.stopPrank();
    }

    function test_path_rejectsPoolsThatDoNotConnect() public {
        (SwapRouter.Hop[] memory path,) = _twoHops();
        // The second pool is asked to sell the token the first one did not pay out.
        path[1].zeroForOne = !path[1].zeroForOne;
        vm.prank(alice);
        vm.expectRevert(SwapRouter.BadPath.selector);
        router.exactInput(_path(path, 1 ether, 0, alice));
    }

    function test_path_rejectsEmptyAndOverlongPaths() public {
        vm.startPrank(alice);
        vm.expectRevert(SwapRouter.BadPath.selector);
        router.exactInput(_path(new SwapRouter.Hop[](0), 1 ether, 0, alice));

        // There and back again, five times: longer than the router allows.
        SwapRouter.Hop[] memory long = new SwapRouter.Hop[](5);
        for (uint256 i; i < 5; ++i) {
            long[i] = SwapRouter.Hop(key, i % 2 == 0);
        }
        vm.expectRevert(SwapRouter.BadPath.selector);
        router.exactInput(_path(long, 1 ether, 0, alice));
        vm.stopPrank();
    }

    function test_path_revertsWhenALaterPoolCannotTakeItAll() public {
        // A deep first pool and a second pool that is far too shallow for what the first pays out.
        hook.deposit(key, -600, 600, 100_000 ether, type(uint256).max, type(uint256).max, block.timestamp, false);
        (SwapRouter.Hop[] memory path,) = _twoHops();
        token0.mint(alice, 1000 ether);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SwapRouter.PoolOutOfLiquidity.selector, 1));
        router.exactInput(_path(path, 1000 ether, 0, alice));
        assertEq(token0.balanceOf(alice), 1100 ether);
    }

    function test_path_strangerCannotSpendAnApproval() public {
        (SwapRouter.Hop[] memory path,) = _twoHops();
        // Bob has no tokens and no approval; Alice's approval is of no use to him.
        vm.prank(bob);
        vm.expectRevert();
        router.exactInput(_path(path, 1 ether, 0, bob));
        assertEq(token0.balanceOf(alice), 100 ether);
    }

    function testFuzz_path_neverPaysLessThanTheMinimum(uint64 amountIn, uint64 minOut) public {
        (SwapRouter.Hop[] memory path, MockERC20 token2) = _twoHops();
        amountIn = uint64(bound(amountIn, 1e9, 10 ether));
        vm.prank(alice);
        try router.exactInput(_path(path, amountIn, minOut, bob)) returns (uint256 paid, uint256 received) {
            assertGe(received, minOut);
            assertEq(token2.balanceOf(bob), received);
            assertEq(token0.balanceOf(alice), 100 ether - paid);
        } catch {
            assertEq(token2.balanceOf(bob), 0);
            assertEq(token0.balanceOf(alice), 100 ether);
        }
    }
}
