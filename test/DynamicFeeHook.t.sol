// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";

contract DynamicFeeHookTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint24 constant HARD_CAP = 50_000; // 5%
    uint64 constant KEEPER_ROLE = 1;
    uint64 constant EMERGENCY_ROLE = 2;

    // Senin 14 Desember 2026 00:00 UTC. New York saat itu UTC-5.
    uint256 constant MONDAY = 1_797_206_400;
    int32 constant NY_OFFSET = -5 hours;

    bytes32 constant SWAP_TOPIC = keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");

    DynamicFeeHook hook;
    AccessManager authority;
    address keeper = makeAddr("keeper");
    address emergency = makeAddr("emergency");
    address stranger = makeAddr("stranger");

    PoolKey hoursKey;
    PoolKey volKey;
    PoolKey pegKey;
    PoolId hoursId;
    PoolId volId;
    PoolId pegId;

    function setUp() public {
        vm.warp(MONDAY + 15 hours); // Senin 10:00 di New York, sesi reguler.
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();

        authority = new AccessManager(address(this));
        address hookAddress =
            address(uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG) ^ (uint160(0x4444) << 144));
        deployCodeTo("DynamicFeeHook.sol:DynamicFeeHook", abi.encode(manager, address(authority), HARD_CAP), hookAddress);
        hook = DynamicFeeHook(hookAddress);

        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = DynamicFeeHook.setOverride.selector;
        authority.setTargetFunctionRole(hookAddress, selectors, KEEPER_ROLE);
        selectors[0] = DynamicFeeHook.clearOverride.selector;
        authority.setTargetFunctionRole(hookAddress, selectors, EMERGENCY_ROLE);
        authority.grantRole(KEEPER_ROLE, keeper, 0);
        authority.grantRole(EMERGENCY_ROLE, emergency, 0);

        hoursKey = _key(60);
        volKey = _key(10);
        pegKey = _key(1);
        hoursId = hoursKey.toId();
        volId = volKey.toId();
        pegId = pegKey.toId();

        hook.configureMarketHours(hoursKey, _band(3000, 30_000, 3000, 0, 0), _nyHours());
        hook.configureVolatility(
            volKey,
            _band(500, 10_000, 500, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 10, decayPeriod: 1 hours, maxAccumulator: 5000})
        );
        hook.configurePegAware(
            pegKey,
            _band(100, 5000, 100, 0, 0),
            DynamicFeeHook.PegParams({pegTick: 0, deadband: 5, feePerTick: 20})
        );

        manager.initialize(hoursKey, SQRT_PRICE_1_1);
        manager.initialize(volKey, SQRT_PRICE_1_1);
        manager.initialize(pegKey, SQRT_PRICE_1_1);
        _addLiquidity(hoursKey, 10 ether);
        _addLiquidity(volKey, 10 ether);
        _addLiquidity(pegKey, 100 ether);
    }

    // ------------------------------------------------------------------
    // Pembuatan pool
    // ------------------------------------------------------------------

    function test_permissions_onlyInitializeAndSwap() public view {
        Hooks.Permissions memory p = hook.getHookPermissions();
        assertTrue(p.beforeInitialize);
        assertTrue(p.beforeSwap);
        assertFalse(p.afterSwap);
        assertFalse(p.beforeSwapReturnDelta);
        assertFalse(p.afterSwapReturnDelta);
        assertFalse(p.beforeAddLiquidity);
        assertFalse(p.beforeRemoveLiquidity);
    }

    function test_initialize_revertsWhenNotConfigured() public {
        PoolKey memory key = _key(200);
        vm.expectRevert();
        manager.initialize(key, SQRT_PRICE_1_1);
    }

    function test_initialize_revertsForStaticFee() public {
        PoolKey memory key = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(key, SQRT_PRICE_1_1);
    }

    function test_configure_revertsAboveHardCap() public {
        vm.expectRevert(DynamicFeeHook.InvalidBand.selector);
        hook.configureVolatility(
            _key(200),
            _band(500, HARD_CAP + 1, 500, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 10, decayPeriod: 1 hours, maxAccumulator: 5000})
        );
    }

    function test_configure_revertsForOtherHook() public {
        PoolKey memory key = _key(200);
        key.hooks = IHooks(address(0));
        vm.expectRevert(DynamicFeeHook.WrongHook.selector);
        hook.configurePegAware(key, _band(100, 5000, 100, 0, 0), DynamicFeeHook.PegParams(0, 5, 20));
    }

    function test_configure_revertsForStranger() public {
        vm.prank(stranger);
        vm.expectRevert();
        hook.configurePegAware(_key(200), _band(100, 5000, 100, 0, 0), DynamicFeeHook.PegParams(0, 5, 20));
    }

    function test_beforeSwap_onlyPoolManager() public {
        vm.expectRevert(DynamicFeeHook.NotPoolManager.selector);
        hook.beforeSwap(address(this), hoursKey, SwapParams(true, -1, 0), "");
    }

    // ------------------------------------------------------------------
    // Model jam bursa
    // ------------------------------------------------------------------

    function test_hours_regularSession() public view {
        assertEq(uint8(hook.sessionAt(hoursId, vm.getBlockTimestamp())), uint8(DynamicFeeHook.Session.Regular));
        assertEq(hook.quoteFee(hoursKey, true), 3000);
    }

    function test_hours_extendedSession() public {
        vm.warp(MONDAY + 10 hours); // 05:00 New York
        assertEq(hook.quoteFee(hoursKey, true), 8000);
        vm.warp(MONDAY + 22 hours); // 17:00 New York
        assertEq(hook.quoteFee(hoursKey, true), 8000);
    }

    function test_hours_overnightClosed() public {
        vm.warp(MONDAY + 27 hours); // 22:00 New York
        assertEq(hook.quoteFee(hoursKey, true), 20_000);
    }

    function test_hours_sessionBoundaries() public {
        vm.warp(MONDAY + 14 hours + 30 minutes - 1); // 09:29:59
        assertEq(hook.quoteFee(hoursKey, true), 8000);
        vm.warp(MONDAY + 14 hours + 30 minutes); // 09:30:00, bel buka
        assertEq(hook.quoteFee(hoursKey, true), 3000);
        vm.warp(MONDAY + 21 hours - 1); // 15:59:59
        assertEq(hook.quoteFee(hoursKey, true), 3000);
        vm.warp(MONDAY + 21 hours); // 16:00:00, bel tutup
        assertEq(hook.quoteFee(hoursKey, true), 8000);
    }

    function test_hours_weekendClosed() public {
        vm.warp(MONDAY + 5 days + 15 hours); // Sabtu 10:00 New York
        assertEq(hook.quoteFee(hoursKey, true), 20_000);
        vm.warp(MONDAY + 6 days + 15 hours); // Minggu 10:00 New York
        assertEq(hook.quoteFee(hoursKey, true), 20_000);
    }

    function test_hours_holidayClosed() public {
        uint256[] memory dayNumbers = new uint256[](1);
        dayNumbers[0] = uint256(int256(vm.getBlockTimestamp()) + NY_OFFSET) / 1 days;
        hook.setHolidays(hoursId, dayNumbers, true);
        assertEq(hook.quoteFee(hoursKey, true), 20_000);

        hook.setHolidays(hoursId, dayNumbers, false);
        assertEq(hook.quoteFee(hoursKey, true), 3000);
    }

    function test_hours_utcOffsetShiftsSession() public {
        vm.warp(MONDAY + 1 days + 13 hours + 45 minutes); // Selasa 08:45 EST, tetapi 09:45 jika UTC-4
        assertEq(hook.quoteFee(hoursKey, true), 8000);
        hook.setUtcOffset(hoursId, -4 hours);
        assertEq(hook.quoteFee(hoursKey, true), 3000);
    }

    function test_hours_swapChargesSessionFee() public {
        assertEq(_swapFee(hoursKey, true, 0.01 ether), 3000);
        vm.warp(MONDAY + 27 hours);
        assertEq(_swapFee(hoursKey, true, 0.01 ether), 20_000);
    }

    // ------------------------------------------------------------------
    // Model volatilitas
    // ------------------------------------------------------------------

    function test_vol_restingFeeWhenCalm() public view {
        assertEq(hook.quoteFee(volKey, true), 500);
    }

    function test_vol_feeRisesAfterPriceMove() public {
        assertEq(_swapFee(volKey, true, 0.2 ether), 500);

        (, int24 tick,,) = manager.getSlot0(volId);
        uint256 moved = uint256(int256(-tick));
        assertGt(moved, 100);
        assertEq(hook.quoteFee(volKey, true), 500 + moved * 10);
        assertEq(_swapFee(volKey, false, 0.001 ether), 500 + moved * 10);
    }

    function test_vol_feeDecaysBackToRest() public {
        _swapFee(volKey, true, 0.2 ether);
        uint24 hot = hook.quoteFee(volKey, true);

        vm.warp(vm.getBlockTimestamp() + 30 minutes);
        uint24 half = hook.quoteFee(volKey, true);
        assertApproxEqAbs(half - 500, (hot - 500) / 2, 10);

        vm.warp(vm.getBlockTimestamp() + 30 minutes);
        assertEq(hook.quoteFee(volKey, true), 500);
        assertEq(_swapFee(volKey, true, 0.001 ether), 500);
    }

    function test_vol_feeCappedByBand() public {
        _swapFee(volKey, true, 2 ether);
        assertEq(hook.quoteFee(volKey, true), 10_000);
    }

    // ------------------------------------------------------------------
    // Model sadar peg
    // ------------------------------------------------------------------

    function test_peg_baseFeeAtPeg() public view {
        assertEq(hook.quoteFee(pegKey, true), 100);
        assertEq(hook.quoteFee(pegKey, false), 100);
    }

    function test_peg_surchargeOnlyAwayFromPeg() public {
        _swapFee(pegKey, true, 1 ether); // token0 dijual, tick turun di bawah peg
        (, int24 tick,,) = manager.getSlot0(pegId);
        assertLt(tick, -5);

        uint256 expected = 100 + (uint256(int256(-tick)) - 5) * 20;
        assertEq(hook.quoteFee(pegKey, true), expected); // menjauh dari peg
        assertEq(hook.quoteFee(pegKey, false), 100); // kembali ke peg
        assertEq(_swapFee(pegKey, false, 0.001 ether), 100);
    }

    function test_peg_surchargeMirrorsAbovePeg() public {
        _swapFee(pegKey, false, 1 ether);
        (, int24 tick,,) = manager.getSlot0(pegId);
        assertGt(tick, 5);
        assertGt(hook.quoteFee(pegKey, false), 100);
        assertEq(hook.quoteFee(pegKey, true), 100);
    }

    // ------------------------------------------------------------------
    // Selisih arah beli / jual
    // ------------------------------------------------------------------

    function test_directionalExtras() public {
        hook.configureMarketHours(hoursKey, _band(3000, 30_000, 3000, 500, 1500), _nyHours());
        assertEq(hook.quoteFee(hoursKey, true), 3500);
        assertEq(hook.quoteFee(hoursKey, false), 4500);
        assertEq(_swapFee(hoursKey, false, 0.01 ether), 4500);
    }

    // ------------------------------------------------------------------
    // Override keeper
    // ------------------------------------------------------------------

    function test_override_addsToModelUntilExpiry() public {
        vm.prank(keeper);
        hook.setOverride(hoursId, 9000, 1 hours);
        // Regular session: 0.30% from the model plus 0.90% from the keeper.
        assertEq(hook.quoteFee(hoursKey, true), 12_000);
        assertEq(_swapFee(hoursKey, true, 0.01 ether), 12_000);

        vm.warp(vm.getBlockTimestamp() + 1 hours);
        assertEq(hook.quoteFee(hoursKey, true), 3000);
    }

    function test_override_followsTheModelUnderneath() public {
        uint256 closedFee = _modelFeeAt(vm.getBlockTimestamp() + 12 hours);
        assertGt(closedFee, 3000);
        vm.prank(keeper);
        hook.setOverride(hoursId, 2000, 1 days);
        assertEq(hook.quoteFee(hoursKey, true), 5000);

        // After the close the model's fee changes, and the adjustment rides on the new one.
        vm.warp(vm.getBlockTimestamp() + 12 hours);
        assertEq(hook.quoteFee(hoursKey, true), closedFee + 2000);
    }

    function test_override_canLowerTheFee() public {
        uint256 closedFee = _modelFeeAt(vm.getBlockTimestamp() + 12 hours);
        vm.warp(vm.getBlockTimestamp() + 12 hours);
        vm.prank(keeper);
        hook.setOverride(hoursId, -5000, 1 hours);
        assertEq(hook.quoteFee(hoursKey, true), closedFee - 5000);
    }

    function test_override_isClampedToTheBand() public {
        // Up: the band's top, not model + adjustment.
        vm.prank(keeper);
        hook.setOverride(hoursId, 27_000, 1 hours);
        assertEq(hook.quoteFee(hoursKey, true), 30_000);
        vm.warp(vm.getBlockTimestamp() + 12 hours);
        vm.prank(keeper);
        hook.setOverride(hoursId, 27_000, 1 hours);
        assertEq(hook.quoteFee(hoursKey, true), 30_000);

        // Down: the band's floor, even when the adjustment is larger than the model's fee.
        vm.prank(keeper);
        hook.setOverride(hoursId, -27_000, 1 hours);
        assertEq(hook.quoteFee(hoursKey, true), 3000);
    }

    function test_override_replacesAnEarlierOne() public {
        vm.startPrank(keeper);
        hook.setOverride(hoursId, 9000, 1 hours);
        hook.setOverride(hoursId, 1000, 1 hours);
        vm.stopPrank();
        assertEq(hook.quoteFee(hoursKey, true), 4000);
    }

    function test_override_revertsWhenWiderThanTheBand() public {
        vm.startPrank(keeper);
        // The band is 0.30% to 3%, so 2.70% wide.
        vm.expectRevert(DynamicFeeHook.AdjustmentOutsideBand.selector);
        hook.setOverride(hoursId, 27_001, 1 hours);
        vm.expectRevert(DynamicFeeHook.AdjustmentOutsideBand.selector);
        hook.setOverride(hoursId, -27_001, 1 hours);
        vm.expectRevert(DynamicFeeHook.AdjustmentOutsideBand.selector);
        hook.setOverride(hoursId, 0, 1 hours);
        vm.stopPrank();
    }

    function test_override_revertsForBadTtl() public {
        vm.startPrank(keeper);
        vm.expectRevert(DynamicFeeHook.InvalidTtl.selector);
        hook.setOverride(hoursId, 9000, 0);
        vm.expectRevert(DynamicFeeHook.InvalidTtl.selector);
        hook.setOverride(hoursId, 9000, 1 days + 1);
        vm.stopPrank();
    }

    function test_override_onlyKeeper() public {
        vm.prank(stranger);
        vm.expectRevert();
        hook.setOverride(hoursId, 9000, 1 hours);
    }

    function test_override_emergencyCanClear() public {
        vm.prank(keeper);
        hook.setOverride(hoursId, 9000, 1 hours);

        vm.prank(keeper);
        vm.expectRevert();
        hook.clearOverride(hoursId);

        vm.prank(emergency);
        hook.clearOverride(hoursId);
        assertEq(hook.quoteFee(hoursKey, true), 3000);
    }

    /// The model's fee at a later time, read without any override in place.
    function _modelFeeAt(uint256 timestamp) internal returns (uint256 fee) {
        uint256 snapshot = vm.snapshotState();
        vm.warp(timestamp);
        fee = hook.quoteFee(hoursKey, true);
        vm.revertToState(snapshot);
    }

    // ------------------------------------------------------------------
    // Fuzz: biaya selalu di dalam pita dan di bawah batas keras
    // ------------------------------------------------------------------

    function testFuzz_hours_feeAlwaysInBand(uint32 skip, bool zeroForOne, uint24 extra) public {
        hook.configureMarketHours(hoursKey, _band(3000, 30_000, 3000, extra, extra), _nyHours());
        vm.warp(vm.getBlockTimestamp() + skip);
        uint24 fee = hook.quoteFee(hoursKey, zeroForOne);
        assertGe(fee, 3000);
        assertLe(fee, 30_000);
        assertLe(fee, HARD_CAP);
    }

    function testFuzz_vol_feeAlwaysInBand(uint96 amount, uint32 skip, bool zeroForOne, uint24 feePerTick) public {
        hook.configureVolatility(
            volKey,
            _band(500, 10_000, 500, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: feePerTick, decayPeriod: 1 hours, maxAccumulator: type(uint32).max})
        );
        uint256 size = bound(uint256(amount), 1e9, 3 ether);
        uint24 charged = _swapFee(volKey, zeroForOne, size);
        vm.warp(vm.getBlockTimestamp() + bound(uint256(skip), 0, 2 hours));
        uint24 next = _swapFee(volKey, !zeroForOne, size / 2 + 1);

        assertGe(charged, 500);
        assertLe(charged, 10_000);
        assertGe(next, 500);
        assertLe(next, 10_000);
    }

    function testFuzz_peg_feeAlwaysInBand(uint96 amount, bool zeroForOne, uint24 feePerTick, uint24 deadband) public {
        hook.configurePegAware(
            pegKey, _band(100, 5000, 100, 0, 0), DynamicFeeHook.PegParams({pegTick: 0, deadband: deadband, feePerTick: feePerTick})
        );
        _swapFee(pegKey, zeroForOne, bound(uint256(amount), 1e9, 30 ether));
        uint24 same = hook.quoteFee(pegKey, zeroForOne);
        uint24 back = hook.quoteFee(pegKey, !zeroForOne);
        assertGe(same, 100);
        assertLe(same, 5000);
        assertEq(back, 100);
    }

    function testFuzz_override_neverEscapesBand(int24 adjustment, uint40 ttl, uint32 skip) public {
        ttl = uint40(bound(uint256(ttl), 1, 1 days));
        vm.warp(vm.getBlockTimestamp() + bound(uint256(skip), 0, 7 days));
        uint256 model = hook.quoteFee(hoursKey, true);

        vm.prank(keeper);
        if (adjustment == 0 || adjustment > 27_000 || adjustment < -27_000) {
            vm.expectRevert(DynamicFeeHook.AdjustmentOutsideBand.selector);
            hook.setOverride(hoursId, adjustment, ttl);
            return;
        }
        hook.setOverride(hoursId, adjustment, ttl);
        uint256 fee = hook.quoteFee(hoursKey, true);
        assertGe(fee, 3000);
        assertLe(fee, 30_000);

        // Inside the band the fee is exactly model + adjustment.
        int256 wanted = int256(model) + adjustment;
        if (wanted >= 3000 && wanted <= 30_000) assertEq(fee, uint256(wanted));
    }

    // ------------------------------------------------------------------
    // Pembantu
    // ------------------------------------------------------------------

    function _key(int24 tickSpacing) internal view returns (PoolKey memory) {
        return PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, tickSpacing, IHooks(address(hook)));
    }

    function _band(uint24 minFee, uint24 maxFee, uint24 baseFee, uint24 extra0, uint24 extra1)
        internal
        pure
        returns (DynamicFeeHook.FeeBand memory)
    {
        return DynamicFeeHook.FeeBand(minFee, maxFee, baseFee, extra0, extra1);
    }

    function _nyHours() internal pure returns (DynamicFeeHook.HoursParams memory) {
        return DynamicFeeHook.HoursParams({
            extendedFee: 8000,
            closedFee: 20_000,
            utcOffset: NY_OFFSET,
            preOpen: 4 hours,
            regularOpen: 9 hours + 30 minutes,
            regularClose: 16 hours,
            postClose: 20 hours
        });
    }

    function _addLiquidity(PoolKey memory key, int256 liquidity) internal {
        modifyLiquidityRouter.modifyLiquidity(
            key, ModifyLiquidityParams({tickLower: -6000, tickUpper: 6000, liquidityDelta: liquidity, salt: 0}), ZERO_BYTES
        );
    }

    /// @dev Menjalankan swap exact-input sungguhan dan mengembalikan biaya yang dicatat PoolManager.
    function _swapFee(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal returns (uint24 fee) {
        vm.recordLogs();
        swap(key, zeroForOne, -int256(amountIn), ZERO_BYTES);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == SWAP_TOPIC) {
                (,,,,, fee) = abi.decode(logs[i].data, (int128, int128, uint160, uint128, int24, uint24));
                return fee;
            }
        }
        revert("Swap event tidak ditemukan");
    }
}
