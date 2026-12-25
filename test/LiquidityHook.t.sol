// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";

contract LiquidityHookTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    int24 constant LOWER = -600;
    int24 constant UPPER = 600;
    uint128 constant L = 100 ether;
    /// Biaya swap tetap 0,30% supaya hitungan biaya mudah diperiksa.
    uint256 constant SWAP_IN = 1 ether;
    uint256 constant SWAP_FEE = 3e15;

    LiquidityHook hook;
    AccessManager authority;
    MockERC20 token0;
    MockERC20 token1;
    PoolId id;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address stranger = makeAddr("stranger");
    address treasury = makeAddr("treasury");

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        token0 = MockERC20(Currency.unwrap(currency0));
        token1 = MockERC20(Currency.unwrap(currency1));

        authority = new AccessManager(address(this));
        address hookAddress = address(
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG)
                ^ (uint160(0x4444) << 144)
        );
        deployCodeTo("LiquidityHook.sol:LiquidityHook", abi.encode(manager, address(authority), uint24(50_000)), hookAddress);
        hook = LiquidityHook(hookAddress);

        key = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(hookAddress));
        id = key.toId();
        hook.configureVolatility(
            key,
            DynamicFeeHook.FeeBand(3000, 3000, 3000, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 0, decayPeriod: 1 hours, maxAccumulator: 0})
        );
        manager.initialize(key, SQRT_PRICE_1_1);

        _fund(alice);
        _fund(bob);
    }

    // ------------------------------------------------------------------
    // Deposit
    // ------------------------------------------------------------------

    function test_directLiquidity_reverts() public {
        vm.expectRevert();
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(LOWER, UPPER, 1 ether, 0), ZERO_BYTES);
    }

    function test_deposit_mintsSharesAndPullsTokens() public {
        uint256 before0 = token0.balanceOf(alice);
        uint256 before1 = token1.balanceOf(alice);

        (uint256 amount0, uint256 amount1) = _deposit(alice, L, false);

        assertGt(amount0, 0);
        assertGt(amount1, 0);
        assertEq(token0.balanceOf(alice), before0 - amount0);
        assertEq(token1.balanceOf(alice), before1 - amount1);
        assertEq(token0.balanceOf(address(hook)), 0, "hook tidak memegang pokok");

        LiquidityHook.PositionView memory p = hook.positionOf(alice, key, LOWER, UPPER);
        assertEq(p.shares, L);
        assertEq(p.staked, 0);
        assertEq(_poolLiquidity(), L);
        assertEq(hook.positionsOf(alice).length, 1);
    }

    function test_deposit_listsRangeOnce() public {
        _deposit(alice, L, false);
        _deposit(alice, L, false);
        assertEq(hook.positionsOf(alice).length, 1);
        assertEq(hook.positionsOf(alice)[0].shares, 2 * L);
    }

    function test_deposit_revertsOnSlippage() public {
        vm.prank(alice);
        vm.expectRevert(LiquidityHook.Slippage.selector);
        hook.deposit(key, LOWER, UPPER, L, 0, type(uint256).max, block.timestamp, false);
    }

    function test_deposit_revertsAfterDeadline() public {
        vm.warp(1000);
        vm.prank(alice);
        vm.expectRevert(LiquidityHook.Expired.selector);
        hook.deposit(key, LOWER, UPPER, L, type(uint256).max, type(uint256).max, 999, false);
    }

    function test_deposit_revertsForUnconfiguredPool() public {
        PoolKey memory other = key;
        other.tickSpacing = 10;
        vm.prank(alice);
        vm.expectRevert(DynamicFeeHook.PoolNotConfigured.selector);
        hook.deposit(other, LOWER, UPPER, L, type(uint256).max, type(uint256).max, block.timestamp, false);
    }

    function test_deposit_revertsWhenPaused() public {
        hook.setPaused(true);
        vm.prank(alice);
        vm.expectRevert(LiquidityHook.Paused.selector);
        hook.deposit(key, LOWER, UPPER, L, type(uint256).max, type(uint256).max, block.timestamp, false);
    }

    // ------------------------------------------------------------------
    // Pembagian biaya
    // ------------------------------------------------------------------

    function test_fees_unstakedKeepsFeesMinusClaimFee() public {
        _deposit(alice, L, false);
        _swap(true);

        LiquidityHook.PositionView memory p = hook.positionOf(alice, key, LOWER, UPPER);
        assertApproxEqAbs(p.claimable0, SWAP_FEE * 90 / 100, 2, "tampilan sebelum dikumpulkan");
        assertEq(p.claimable1, 0);

        uint256 before = token0.balanceOf(alice);
        vm.prank(alice);
        (uint256 paid0,) = hook.claimFees(key, LOWER, UPPER, alice, 1000);

        assertEq(paid0, p.claimable0);
        assertEq(token0.balanceOf(alice), before + paid0);
        (uint256 voter0,) = hook.voterFees(id);
        assertApproxEqAbs(voter0, SWAP_FEE / 10, 2);
        assertApproxEqAbs(paid0 + voter0, SWAP_FEE, 2);
    }

    function test_fees_sharedProRata() public {
        _deposit(alice, L, false);
        _deposit(bob, 3 * L, false);
        _swap(true);
        _swap(false);

        LiquidityHook.PositionView memory a = hook.positionOf(alice, key, LOWER, UPPER);
        LiquidityHook.PositionView memory b = hook.positionOf(bob, key, LOWER, UPPER);
        assertApproxEqAbs(b.claimable0, 3 * a.claimable0, 3);
        assertApproxEqAbs(b.claimable1, 3 * a.claimable1, 3);
        assertApproxEqAbs(a.claimable0 + b.claimable0, SWAP_FEE * 90 / 100, 3);
    }

    function test_fees_lateDepositorGetsNoEarlierFees() public {
        _deposit(alice, L, false);
        _swap(true);
        _deposit(bob, L, false);

        assertEq(hook.positionOf(bob, key, LOWER, UPPER).claimable0, 0);
        assertApproxEqAbs(hook.positionOf(alice, key, LOWER, UPPER).claimable0, SWAP_FEE * 90 / 100, 2);
    }

    function test_fees_stakedGoEntirelyToVoters() public {
        _deposit(alice, L, true);
        _swap(true);

        assertEq(hook.positionOf(alice, key, LOWER, UPPER).claimable0, 0);
        vm.prank(alice);
        (uint256 paid0, uint256 paid1) = hook.claimFees(key, LOWER, UPPER, alice, 1000);
        assertEq(paid0 + paid1, 0);
        (uint256 voter0,) = hook.voterFees(id);
        assertApproxEqAbs(voter0, SWAP_FEE, 2);
    }

    function test_fees_partialStakeSplits() public {
        _deposit(alice, L, false);
        vm.prank(alice);
        hook.stake(key, LOWER, UPPER, L / 2);
        _swap(true);

        // Separuh staked ke voter; separuh sisanya dipotong claim fee 10%.
        assertApproxEqAbs(hook.positionOf(alice, key, LOWER, UPPER).claimable0, SWAP_FEE * 45 / 100, 2);
    }

    function test_fees_stakeAppliesOnlyToLaterFees() public {
        _deposit(alice, L, false);
        _swap(true);
        vm.prank(alice);
        hook.stake(key, LOWER, UPPER, L);
        _swap(true);

        // Biaya swap pertama tetap milik alice; biaya swap kedua untuk voter.
        vm.prank(alice);
        (uint256 paid0,) = hook.claimFees(key, LOWER, UPPER, alice, 1000);
        assertApproxEqAbs(paid0, SWAP_FEE * 90 / 100, 3);
    }

    function test_settle_anyoneCanRealiseVoterFees() public {
        _deposit(alice, L, true);
        _swap(true);
        (uint256 beforeVoter0,) = hook.voterFees(id);
        assertEq(beforeVoter0, 0);

        vm.prank(stranger);
        hook.settle(key, LOWER, UPPER, alice);
        (uint256 voter0,) = hook.voterFees(id);
        assertApproxEqAbs(voter0, SWAP_FEE, 2);
    }

    function test_claimFees_revertsAboveAcceptedFee() public {
        _deposit(alice, L, false);
        vm.prank(alice);
        vm.expectRevert(LiquidityHook.ClaimFeeTooHigh.selector);
        hook.claimFees(key, LOWER, UPPER, alice, 999);
    }

    // ------------------------------------------------------------------
    // Penarikan dan stake
    // ------------------------------------------------------------------

    function test_withdraw_returnsPrincipal() public {
        (uint256 in0, uint256 in1) = _deposit(alice, L, false);
        uint256 before0 = token0.balanceOf(bob);

        vm.prank(alice);
        (uint256 out0, uint256 out1) = hook.withdraw(key, LOWER, UPPER, L, bob, 0, 0, block.timestamp);

        assertApproxEqAbs(out0, in0, 1);
        assertApproxEqAbs(out1, in1, 1);
        assertEq(token0.balanceOf(bob), before0 + out0, "dikirim ke alamat yang dipilih");
        assertEq(hook.positionOf(alice, key, LOWER, UPPER).shares, 0);
        assertEq(_poolLiquidity(), 0);
    }

    function test_withdraw_worksWhilePaused() public {
        _deposit(alice, L, true);
        hook.setPaused(true);

        vm.startPrank(alice);
        hook.unstake(key, LOWER, UPPER, L / 2);
        hook.withdraw(key, LOWER, UPPER, L, alice, 0, 0, block.timestamp);
        vm.stopPrank();
        assertEq(hook.positionOf(alice, key, LOWER, UPPER).shares, 0);
    }

    function test_withdraw_unstakesWhatItNeeds() public {
        _deposit(alice, L, true);
        vm.prank(alice);
        hook.withdraw(key, LOWER, UPPER, L * 3 / 4, alice, 0, 0, block.timestamp);

        LiquidityHook.PositionView memory p = hook.positionOf(alice, key, LOWER, UPPER);
        assertEq(p.shares, L / 4);
        assertEq(p.staked, L / 4);
    }

    function test_withdraw_keepsFeesClaimable() public {
        _deposit(alice, L, false);
        _deposit(bob, L, false);
        _swap(true);

        vm.startPrank(alice);
        hook.withdraw(key, LOWER, UPPER, L, alice, 0, 0, block.timestamp);
        (uint256 paid0,) = hook.claimFees(key, LOWER, UPPER, alice, 1000);
        vm.stopPrank();
        assertApproxEqAbs(paid0, SWAP_FEE * 45 / 100, 2);
    }

    function test_withdraw_revertsBeyondShares() public {
        _deposit(alice, L, false);
        vm.prank(alice);
        vm.expectRevert(LiquidityHook.InsufficientShares.selector);
        hook.withdraw(key, LOWER, UPPER, L + 1, alice, 0, 0, block.timestamp);
    }

    function test_withdraw_strangerCannotTakeOthersShares() public {
        _deposit(alice, L, false);
        vm.prank(stranger);
        vm.expectRevert(LiquidityHook.InsufficientShares.selector);
        hook.withdraw(key, LOWER, UPPER, L, stranger, 0, 0, block.timestamp);
    }

    function test_withdraw_revertsOnSlippage() public {
        _deposit(alice, L, false);
        vm.prank(alice);
        vm.expectRevert(LiquidityHook.Slippage.selector);
        hook.withdraw(key, LOWER, UPPER, L, alice, type(uint256).max, 0, block.timestamp);
    }

    function test_stake_boundedByShares() public {
        _deposit(alice, L, false);
        vm.startPrank(alice);
        vm.expectRevert(LiquidityHook.InsufficientShares.selector);
        hook.stake(key, LOWER, UPPER, L + 1);
        hook.stake(key, LOWER, UPPER, L);
        vm.expectRevert(LiquidityHook.InsufficientShares.selector);
        hook.unstake(key, LOWER, UPPER, L + 1);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------

    function test_setClaimFee_boundedAndRestricted() public {
        vm.expectRevert(LiquidityHook.ClaimFeeTooHigh.selector);
        hook.setClaimFee(2001);
        hook.setClaimFee(2000);
        assertEq(hook.claimFeeBps(), 2000);

        vm.prank(stranger);
        vm.expectRevert();
        hook.setClaimFee(0);
    }

    function test_claimFeeChange_appliesOnlyToNewFees() public {
        _deposit(alice, L, false);
        _swap(true);
        vm.prank(stranger);
        hook.settle(key, LOWER, UPPER, alice);
        hook.setClaimFee(2000);
        _swap(true);

        vm.prank(alice);
        (uint256 paid0,) = hook.claimFees(key, LOWER, UPPER, alice, 2000);
        assertApproxEqAbs(paid0, SWAP_FEE * 90 / 100 + SWAP_FEE * 80 / 100, 4);
    }

    function test_sweepVoterFees_cannotTouchLpFunds() public {
        _deposit(alice, L, false);
        _swap(true);
        vm.prank(stranger);
        hook.settle(key, LOWER, UPPER, alice);

        vm.prank(stranger);
        vm.expectRevert();
        hook.sweepVoterFees(key, stranger);

        hook.sweepVoterFees(key, treasury);
        assertApproxEqAbs(token0.balanceOf(treasury), SWAP_FEE / 10, 2);

        // Setelah pot voter diambil, alice tetap menerima seluruh biaya dan pokoknya.
        vm.startPrank(alice);
        (uint256 paid0,) = hook.claimFees(key, LOWER, UPPER, alice, 1000);
        hook.withdraw(key, LOWER, UPPER, L, alice, 0, 0, block.timestamp);
        vm.stopPrank();
        assertApproxEqAbs(paid0, SWAP_FEE * 90 / 100, 2);
    }

    // ------------------------------------------------------------------
    // Fuzz: buku besar selalu cocok dengan PoolManager dan selalu bisa membayar
    // ------------------------------------------------------------------

    function testFuzz_ledgerStaysSolvent(uint256 seed, uint8 steps) public {
        steps = uint8(bound(steps, 4, 40));
        for (uint256 i; i < steps; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            address user = seed % 2 == 0 ? alice : bob;
            uint256 action = (seed >> 8) % 6;
            uint128 amount = uint128(bound(seed >> 16, 1e12, 50 ether));
            LiquidityHook.PositionView memory p = hook.positionOf(user, key, LOWER, UPPER);

            vm.startPrank(user);
            if (action == 0 || p.shares == 0) {
                hook.deposit(key, LOWER, UPPER, amount, type(uint256).max, type(uint256).max, block.timestamp, seed % 3 == 0);
            } else if (action == 1) {
                hook.withdraw(key, LOWER, UPPER, uint128(bound(amount, 1, p.shares)), user, 0, 0, block.timestamp);
            } else if (action == 2 && p.shares > p.staked) {
                hook.stake(key, LOWER, UPPER, uint128(bound(amount, 1, p.shares - p.staked)));
            } else if (action == 3 && p.staked > 0) {
                hook.unstake(key, LOWER, UPPER, uint128(bound(amount, 1, p.staked)));
            } else if (action == 4) {
                hook.claimFees(key, LOWER, UPPER, user, 1000);
            }
            vm.stopPrank();

            if (action == 5 && _poolLiquidity() > 1 ether) {
                // Selalu menukar ke arah tengah rentang agar harga tidak terdorong ke batas ekstrem.
                (, int24 tick,,) = manager.getSlot0(id);
                _swapAmount(tick > 0, bound(seed >> 32, 1e12, 0.5 ether));
            }

            uint256 total = uint256(hook.positionOf(alice, key, LOWER, UPPER).shares) + hook.positionOf(bob, key, LOWER, UPPER).shares;
            (uint128 totalShares,,) = hook.ranges(keccak256(abi.encode(id, LOWER, UPPER)));
            assertEq(totalShares, total, "total saham = jumlah saham pemilik");
            assertEq(_poolLiquidity(), total, "likuiditas PoolManager = total saham");
        }

        // Semua orang keluar dan pot voter diambil: tidak ada transfer yang boleh gagal.
        _exit(alice);
        _exit(bob);
        hook.sweepVoterFees(key, treasury);
        assertEq(_poolLiquidity(), 0);
    }

    // ------------------------------------------------------------------
    // Pembantu
    // ------------------------------------------------------------------

    function _fund(address user) internal {
        token0.mint(user, 1e30);
        token1.mint(user, 1e30);
        vm.startPrank(user);
        token0.approve(address(hook), type(uint256).max);
        token1.approve(address(hook), type(uint256).max);
        vm.stopPrank();
    }

    function _deposit(address user, uint128 liquidity, bool staked) internal returns (uint256, uint256) {
        vm.prank(user);
        return hook.deposit(key, LOWER, UPPER, liquidity, type(uint256).max, type(uint256).max, block.timestamp, staked);
    }

    function _exit(address user) internal {
        LiquidityHook.PositionView memory p = hook.positionOf(user, key, LOWER, UPPER);
        vm.startPrank(user);
        if (p.shares > 0) hook.withdraw(key, LOWER, UPPER, p.shares, user, 0, 0, block.timestamp);
        hook.claimFees(key, LOWER, UPPER, user, 1000);
        vm.stopPrank();
    }

    function _swap(bool zeroForOne) internal {
        _swapAmount(zeroForOne, SWAP_IN);
    }

    function _swapAmount(bool zeroForOne, uint256 amountIn) internal {
        swap(key, zeroForOne, -int256(amountIn), ZERO_BYTES);
    }

    function _poolLiquidity() internal view returns (uint128 liquidity) {
        (liquidity,,) = manager.getPositionInfo(id, address(hook), LOWER, UPPER, bytes32(0));
    }
}
