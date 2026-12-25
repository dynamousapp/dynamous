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
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {IAccessManaged} from "@openzeppelin/contracts/access/manager/IAccessManaged.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {LiquidityVault} from "../src/LiquidityVault.sol";
import {GovToken} from "../src/ve/GovToken.sol";
import {VotingEscrow, IVoteLedger} from "../src/ve/VotingEscrow.sol";
import {Voter} from "../src/ve/Voter.sol";
import {Gauge} from "../src/ve/Gauge.sol";
import {Minter} from "../src/ve/Minter.sol";
import {RebaseDistributor} from "../src/ve/RebaseDistributor.sol";

contract LiquidityVaultTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint256 constant WEEK = 7 days;
    uint256 constant START = 1_797_206_400 + 2 days;
    uint256 constant EPOCH1 = START - 1 days + WEEK;
    uint256 constant EPOCH2 = EPOCH1 + WEEK;
    uint64 constant KEEPER_ROLE = 1;
    uint64 constant MINTER_ROLE = 4;
    uint64 constant EMISSION_ROLE = 5;
    uint256 constant WEEKLY = 100_000 ether;
    uint256 constant Q96 = 1 << 96;

    int24 constant HALF = 600;
    int24 constant MAX_MOVE = 300;
    uint24 constant MAX_FEE = 5000;

    LiquidityHook hook;
    LiquidityVault vault;
    AccessManager authority;
    GovToken gov;
    VotingEscrow ve;
    Voter voter;
    Gauge gauge;
    Minter minter;
    MockERC20 token0;
    MockERC20 token1;
    PoolId id;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address whale = makeAddr("whale");
    address keeper = makeAddr("keeper");

    function setUp() public {
        vm.warp(START);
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

        key = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(hook)));
        id = key.toId();
        // A flat 0.30% fee.
        hook.configureVolatility(
            key,
            DynamicFeeHook.FeeBand(3000, 3000, 3000, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 0, decayPeriod: 1 hours, maxAccumulator: 0})
        );
        manager.initialize(key, SQRT_PRICE_1_1);

        gov = new GovToken(address(authority));
        ve = new VotingEscrow(IERC20(address(gov)));
        voter = new Voter(ve, hook, address(authority));
        ve.setVoter(IVoteLedger(address(voter)));
        {
            PoolId[] memory open = new PoolId[](1);
            open[0] = id;
            voter.setVotable(open, true);
        }
        gauge = new Gauge(IERC20(address(gov)), voter, address(authority));
        RebaseDistributor rebases = new RebaseDistributor(IERC20(address(gov)), voter, address(authority));
        minter = new Minter(gov, voter, gauge, rebases);
        hook.setStakeListener(gauge);
        vault = new LiquidityVault(hook, gauge, address(authority));

        gov.mint(alice, 1_000_000 ether);
        vm.prank(alice);
        gov.approve(address(ve), type(uint256).max);

        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = GovToken.mint.selector;
        authority.setTargetFunctionRole(address(gov), selectors, MINTER_ROLE);
        authority.grantRole(MINTER_ROLE, address(minter), 0);
        selectors[0] = Gauge.notifyEmission.selector;
        authority.setTargetFunctionRole(address(gauge), selectors, EMISSION_ROLE);
        selectors[0] = RebaseDistributor.notify.selector;
        authority.setTargetFunctionRole(address(rebases), selectors, EMISSION_ROLE);
        authority.grantRole(EMISSION_ROLE, address(minter), 0);
        selectors[0] = LiquidityVault.rebalance.selector;
        authority.setTargetFunctionRole(address(vault), selectors, KEEPER_ROLE);
        authority.grantRole(KEEPER_ROLE, keeper, 0);

        for (uint256 i; i < 3; ++i) {
            address user = [alice, bob, whale][i];
            token0.mint(user, 1e30);
            token1.mint(user, 1e30);
            vm.startPrank(user);
            token0.approve(address(vault), type(uint256).max);
            token1.approve(address(vault), type(uint256).max);
            token0.approve(address(hook), type(uint256).max);
            token1.approve(address(hook), type(uint256).max);
            vm.stopPrank();
        }

        // Deep, unstaked liquidity from someone else, so swaps have something to trade against.
        vm.prank(whale);
        hook.deposit(key, -6000, 6000, 1_000_000 ether, type(uint256).max, type(uint256).max, block.timestamp, false);

        vault.enable(_keys(key), HALF, MAX_MOVE, MAX_FEE);
    }

    // ------------------------------------------------------------------
    // Enabling
    // ------------------------------------------------------------------

    function test_enable_centresTheRangeOnThePrice() public view {
        LiquidityVault.Vault memory v = vault.vaultOf(id);
        assertEq(v.tickLower, -600);
        assertEq(v.tickUpper, 600);
        assertEq(v.halfWidth, HALF);
        assertEq(v.totalShares, 0);
    }

    function test_enable_onlyAdminOnceAndWithSaneLimits() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, alice));
        vault.enable(_keys(key), HALF, MAX_MOVE, MAX_FEE);

        // Enabling again changes nothing, wherever the price has gone since.
        _moveTo(900);
        vault.enable(_keys(key), 1200, MAX_MOVE, MAX_FEE);
        assertEq(vault.vaultOf(id).tickLower, -600);
        assertEq(vault.vaultOf(id).halfWidth, HALF);

        PoolKey memory other = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));
        // A pool that was never opened is skipped.
        vault.enable(_keys(other), 100, MAX_MOVE, MAX_FEE);
        assertEq(vault.vaultOf(other.toId()).halfWidth, 0);
        // A width that is not a multiple of the tick spacing.
        vm.expectRevert(LiquidityVault.BadLimits.selector);
        vault.setLimits(key, 601, MAX_MOVE, MAX_FEE);
        vm.expectRevert(LiquidityVault.BadLimits.selector);
        vault.enable(_keys(other), 105, MAX_MOVE, MAX_FEE);
        // Another hook's pool.
        other.hooks = IHooks(address(0xBEEF));
        vm.expectRevert(LiquidityVault.WrongHook.selector);
        vault.enable(_keys(other), 100, MAX_MOVE, MAX_FEE);
    }

    // ------------------------------------------------------------------
    // Deposits
    // ------------------------------------------------------------------

    function test_deposit_bothTokensBecomeStakedLiquidity() public {
        vm.prank(alice);
        (uint256 shares, uint256 refund0, uint256 refund1) =
            vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);

        LiquidityVault.Vault memory v = vault.vaultOf(id);
        assertEq(shares, v.liquidity);
        assertEq(v.totalShares, shares);
        // At a price of 1 in a symmetric range both tokens are used in full, to the wei.
        assertLe(refund0, 1);
        assertLe(refund1, 1);
        assertEq(token0.balanceOf(alice), 1e30 - 100 ether + refund0);

        // The vault's position in the hook is the whole of it, and all of it is staked.
        LiquidityHook.PositionView memory position = hook.positionOf(address(vault), key, -600, 600);
        assertEq(position.shares, v.liquidity);
        assertEq(position.staked, v.liquidity);
        (uint256 staked,) = gauge.stakeOf(id, address(vault));
        assertEq(staked, v.liquidity);
        _assertHoldsNothing();
    }

    function test_deposit_oneTokenIsSwappedToFit() public {
        uint256 swap = _swapFor(100 ether, 0);
        // Roughly half is sold.
        assertApproxEqRel(swap, 50 ether, 0.01e18);

        uint256 before1 = token1.balanceOf(alice);
        vm.prank(alice);
        (uint256 shares, uint256 refund0, uint256 refund1) = vault.deposit(key, 100 ether, 0, true, swap, -10, 10, 0, block.timestamp);

        assertGt(shares, 0);
        // Alice brought no currency1 and is not charged any; what comes back is small change.
        assertEq(token1.balanceOf(alice), before1 + refund1);
        assertLt(refund0 + refund1, 0.2 ether);
        _assertHoldsNothing();

        // Taking it straight out again returns the 100, less the swap fee on the half sold.
        vm.prank(alice);
        (uint256 out0, uint256 out1) = vault.withdraw(key, shares, alice, 0, 0, block.timestamp);
        assertApproxEqRel(out0 + out1 + refund0 + refund1, 100 ether - 0.15 ether, 0.002e18);
    }

    function test_deposit_secondDepositorGetsSharesInProportion() public {
        vm.prank(alice);
        (uint256 first,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        vm.prank(bob);
        (uint256 second,,) = vault.deposit(key, 25 ether, 25 ether, false, 0, -10, 10, 0, block.timestamp);
        assertApproxEqRel(second, first / 4, 1e6);

        vm.prank(bob);
        (uint256 out0, uint256 out1) = vault.withdraw(key, second, bob, 0, 0, block.timestamp);
        assertApproxEqAbs(out0, 25 ether, 10);
        assertApproxEqAbs(out1, 25 ether, 10);
        // Alice's share is untouched by Bob coming and going.
        vm.prank(alice);
        (out0, out1) = vault.withdraw(key, first, alice, 0, 0, block.timestamp);
        assertApproxEqAbs(out0, 100 ether, 10);
        assertApproxEqAbs(out1, 100 ether, 10);
        assertEq(vault.vaultOf(id).totalShares, 0);
        assertEq(vault.vaultOf(id).liquidity, 0);
    }

    function test_deposit_guards() public {
        vm.startPrank(alice);
        vm.expectRevert(LiquidityVault.ZeroAmount.selector);
        vault.deposit(key, 0, 0, false, 0, -10, 10, 0, block.timestamp);

        vm.expectRevert(LiquidityVault.Expired.selector);
        vault.deposit(key, 1 ether, 1 ether, false, 0, -10, 10, 0, block.timestamp - 1);

        // More to sell than was brought.
        vm.expectRevert(LiquidityVault.SwapTooLarge.selector);
        vault.deposit(key, 1 ether, 0, true, 2 ether, -10, 10, 0, block.timestamp);

        // The pool's price is not where the caller said it should be.
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.PriceOutOfBounds.selector, int24(0)));
        vault.deposit(key, 1 ether, 1 ether, false, 0, 5, 10, 0, block.timestamp);

        vm.expectPartialRevert(LiquidityVault.TooFewShares.selector);
        vault.deposit(key, 1 ether, 1 ether, false, 0, -10, 10, 1e30, block.timestamp);

        PoolKey memory other = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));
        vm.expectRevert(LiquidityVault.NotEnabled.selector);
        vault.deposit(other, 1 ether, 1 ether, false, 0, -10, 10, 0, block.timestamp);
        vm.stopPrank();
    }

    function test_deposit_tickBoundsStopAPushedPrice() public {
        uint256 swap = _swapFor(100 ether, 0);
        // Someone pushes the price just before Alice's deposit lands.
        _moveTo(120);
        vm.prank(alice);
        vm.expectPartialRevert(LiquidityVault.PriceOutOfBounds.selector);
        vault.deposit(key, 100 ether, 0, true, swap, -30, 30, 0, block.timestamp);
        assertEq(token0.balanceOf(alice), 1e30);
    }

    function test_deposit_pauseStopsDepositsOnly() public {
        vm.prank(alice);
        (uint256 shares,,) = vault.deposit(key, 10 ether, 10 ether, false, 0, -10, 10, 0, block.timestamp);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, alice));
        vault.setDepositsPaused(key, true);
        vault.setDepositsPaused(key, true);

        vm.startPrank(alice);
        vm.expectRevert(LiquidityVault.DepositsPaused.selector);
        vault.deposit(key, 1 ether, 1 ether, false, 0, -10, 10, 0, block.timestamp);
        vault.withdraw(key, shares, alice, 0, 0, block.timestamp);
        vm.stopPrank();
    }

    function test_deposit_tokensSentDirectlyChangeNothing() public {
        vm.prank(alice);
        (uint256 first,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        // A "donation" does not make existing shares dearer or cheaper.
        vm.prank(whale);
        token0.transfer(address(vault), 1000 ether);
        vm.prank(bob);
        (uint256 second,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        assertApproxEqRel(second, first, 1e6);

        vm.prank(bob);
        (uint256 out0,) = vault.withdraw(key, second, bob, 0, 0, block.timestamp);
        assertApproxEqAbs(out0, 100 ether, 10);
    }

    // ------------------------------------------------------------------
    // Withdrawals
    // ------------------------------------------------------------------

    function test_withdraw_onlyOwnSharesAndWithinMinimums() public {
        vm.prank(alice);
        (uint256 shares,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);

        vm.prank(bob);
        vm.expectRevert(LiquidityVault.ZeroAmount.selector);
        vault.withdraw(key, shares, bob, 0, 0, block.timestamp);

        vm.startPrank(alice);
        vm.expectRevert(LiquidityVault.ZeroAmount.selector);
        vault.withdraw(key, shares + 1, alice, 0, 0, block.timestamp);
        vm.expectRevert(LiquidityVault.TooLittleReceived.selector);
        vault.withdraw(key, shares, alice, 101 ether, 0, block.timestamp);

        // Half, to someone else.
        (uint256 out0, uint256 out1) = vault.withdraw(key, shares / 2, bob, 49 ether, 49 ether, block.timestamp);
        vm.stopPrank();
        assertEq(token0.balanceOf(bob), 1e30 + out0);
        assertEq(token1.balanceOf(bob), 1e30 + out1);
        (uint256 left,) = vault.accountOf(id, alice);
        assertEq(left, shares - shares / 2);
    }

    function test_withdraw_worksWhenTheHookIsPausedAndTheGaugeFails() public {
        vm.prank(alice);
        (uint256 shares,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        hook.setPaused(true);
        vm.mockCallRevert(address(gauge), abi.encodeWithSelector(Gauge.claim.selector), "broken");

        // Nothing new can come in ...
        vm.prank(bob);
        vm.expectRevert();
        vault.deposit(key, 1 ether, 1 ether, false, 0, -10, 10, 0, block.timestamp);
        // ... but Alice gets out in full.
        vm.prank(alice);
        (uint256 out0, uint256 out1) = vault.withdraw(key, shares, alice, 0, 0, block.timestamp);
        assertApproxEqAbs(out0, 100 ether, 10);
        assertApproxEqAbs(out1, 100 ether, 10);
    }

    // ------------------------------------------------------------------
    // Rewards
    // ------------------------------------------------------------------

    function test_rewards_goToDepositorsByShareAndTime() public {
        _voteForThePool();
        vm.prank(alice);
        vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        vm.warp(EPOCH1);
        minter.distribute(_one());

        // Bob joins halfway through the stream with the same amount: half of the second half.
        vm.warp(EPOCH1 + WEEK / 2);
        vm.prank(bob);
        vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        vm.warp(EPOCH2);

        (, uint256 aliceDue) = vault.accountOf(id, alice);
        (, uint256 bobDue) = vault.accountOf(id, bob);
        assertApproxEqRel(aliceDue, WEEKLY * 3 / 4, 1e12);
        assertApproxEqRel(bobDue, WEEKLY / 4, 1e12);

        vm.prank(alice);
        uint256 paid = vault.claim(key, alice);
        assertApproxEqAbs(paid, aliceDue, 1e6);
        assertEq(gov.balanceOf(alice), 1_000_000 ether - 1000 ether + paid);
        // Claiming twice pays once.
        vm.prank(alice);
        assertEq(vault.claim(key, alice), 0);

        vm.prank(bob);
        assertApproxEqAbs(vault.claim(key, bob), bobDue, 1e6);
        // What the vault was paid, it has paid on, to within rounding.
        assertLt(gov.balanceOf(address(vault)), 1e6);
    }

    function test_rewards_stayClaimableAfterWithdrawing() public {
        _voteForThePool();
        vm.prank(alice);
        (uint256 shares,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        vm.warp(EPOCH1);
        minter.distribute(_one());
        vm.warp(EPOCH1 + WEEK / 2);

        vm.startPrank(alice);
        vault.withdraw(key, shares, alice, 0, 0, block.timestamp);
        assertApproxEqRel(vault.claim(key, alice), WEEKLY / 2, 1e12);
        vm.stopPrank();
    }

    function test_rewards_noneForAnyoneWhoWasNotThere() public {
        _voteForThePool();
        vm.prank(alice);
        vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        vm.warp(EPOCH1);
        minter.distribute(_one());
        vm.warp(EPOCH2);

        // Bob deposits after the whole week has streamed, and takes nothing of it.
        vm.startPrank(bob);
        vault.deposit(key, 1000 ether, 1000 ether, false, 0, -10, 10, 0, block.timestamp);
        assertEq(vault.claim(key, bob), 0);
        vm.stopPrank();
        (, uint256 aliceDue) = vault.accountOf(id, alice);
        assertApproxEqRel(aliceDue, WEEKLY, 1e12);
    }

    // ------------------------------------------------------------------
    // Rebalancing
    // ------------------------------------------------------------------

    function test_rebalance_movesTheRangeBackOverThePrice() public {
        vm.prank(alice);
        (uint256 shares,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        // The price runs out of the top of the range: the vault now holds currency1 only.
        _moveTo(900);
        uint256 valueBefore = _vaultValue();

        (bool zeroForOne, uint256 swap) = _rebalanceSwap(840);
        assertFalse(zeroForOne);
        vm.prank(keeper);
        vault.rebalance(key, 840 - HALF, zeroForOne, swap, 800, 1000, 1);

        LiquidityVault.Vault memory v = vault.vaultOf(id);
        assertEq(v.tickLower, 240);
        assertEq(v.tickUpper, 1440);
        (, int24 tick,,) = manager.getSlot0(id);
        assertTrue(v.tickLower <= tick && tick < v.tickUpper);
        // Shares are unchanged; their liquidity is now in the new range, staked.
        assertEq(v.totalShares, shares);
        assertEq(hook.positionOf(address(vault), key, 240, 1440).staked, v.liquidity);
        assertEq(hook.positionOf(address(vault), key, -600, 600).shares, 0);
        // The move cost the swap fee on the half that was sold, and little else.
        assertApproxEqRel(_vaultValue(), valueBefore, 0.004e18);
        assertEq(token0.balanceOf(address(vault)), v.idle0);
        assertEq(token1.balanceOf(address(vault)), v.idle1);

        // A withdrawal pays out the undeployed remainder too, and empties the vault.
        vm.prank(alice);
        vault.withdraw(key, shares, alice, 0, 0, block.timestamp);
        _assertHoldsNothing();
        assertEq(vault.vaultOf(id).idle0 + vault.vaultOf(id).idle1, 0);
    }

    function test_rebalance_leftoversCannotBeSkimmedByALateDeposit() public {
        vm.prank(alice);
        (uint256 shares,,) = vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        _moveTo(900);
        // A clumsy rebalance: it sells a little too little and leaves some of currency1 undeployed.
        (bool zeroForOne, uint256 swap) = _rebalanceSwap(840);
        vm.prank(keeper);
        vault.rebalance(key, 240, zeroForOne, swap * 995 / 1000, 800, 1000, 1);
        LiquidityVault.Vault memory v = vault.vaultOf(id);
        assertGt(v.idle1, 0.2 ether);

        // Bob deposits fifty times the vault and leaves at once.
        (, int24 tick,,) = manager.getSlot0(id);
        (uint160 sqrtPrice,,,) = manager.getSlot0(id);
        uint256 before = _value(sqrtPrice, token0.balanceOf(bob), token1.balanceOf(bob));
        vm.startPrank(bob);
        (uint256 bobShares,,) = vault.deposit(key, 5000 ether, 5000 ether, false, 0, tick - 5, tick + 5, 0, block.timestamp);
        vault.withdraw(key, bobShares, bob, 0, 0, block.timestamp);
        vm.stopPrank();
        // He is no richer for it ...
        assertLe(_value(sqrtPrice, token0.balanceOf(bob), token1.balanceOf(bob)), before);
        // ... and Alice's undeployed tokens are all still hers.
        vm.prank(alice);
        (, uint256 out1) = vault.withdraw(key, shares, alice, 0, 0, block.timestamp);
        assertGe(vault.vaultOf(id).idle1 + out1, v.idle1);
        assertGe(out1, v.idle1);
        _assertHoldsNothing();
    }

    function test_rebalance_onlyTheKeeperAndNotTooOften() public {
        vm.prank(alice);
        vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        _moveTo(900);
        (bool zeroForOne, uint256 swap) = _rebalanceSwap(840);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, alice));
        vault.rebalance(key, 240, zeroForOne, swap, 800, 1000, 1);
        // Not even the admin: the function belongs to the keeper role.
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, address(this)));
        vault.rebalance(key, 240, zeroForOne, swap, 800, 1000, 1);

        vm.startPrank(keeper);
        vault.rebalance(key, 240, zeroForOne, swap, 800, 1000, 1);
        vm.expectRevert(LiquidityVault.TooSoon.selector);
        vault.rebalance(key, 240, false, 0, 800, 1000, 1);
        vm.warp(block.timestamp + 10 minutes);
        vault.rebalance(key, 240, false, 0, 800, 1000, 1);
        vm.stopPrank();
    }

    function test_rebalance_limits() public {
        vm.prank(alice);
        vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        _moveTo(900);
        (bool zeroForOne, uint256 swap) = _rebalanceSwap(840);
        vm.startPrank(keeper);

        // A range that does not hold the price, or is off the tick grid.
        vm.expectRevert(LiquidityVault.BadRange.selector);
        vault.rebalance(key, 960, zeroForOne, swap, 800, 1000, 1);
        vm.expectRevert(LiquidityVault.BadRange.selector);
        vault.rebalance(key, 241, zeroForOne, swap, 800, 1000, 1);
        // The keeper's own price bounds.
        vm.expectPartialRevert(LiquidityVault.PriceOutOfBounds.selector);
        vault.rebalance(key, 240, zeroForOne, swap, 0, 100, 1);
        // Less liquidity than the keeper said to expect.
        vm.expectPartialRevert(LiquidityVault.TooLittleLiquidity.selector);
        vault.rebalance(key, 240, zeroForOne, swap, 800, 1000, type(uint128).max);
        // No swap at all leaves half the vault undeployed.
        vm.expectRevert(LiquidityVault.TooMuchIdle.selector);
        vault.rebalance(key, 240, false, 0, 800, 1000, 0);
        vm.stopPrank();

        // A swap fee above the vault's cap.
        vault.setLimits(key, HALF, MAX_MOVE, 2999);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.FeeTooHigh.selector, uint24(3000)));
        vault.rebalance(key, 240, zeroForOne, swap, 800, 1000, 1);
    }

    function test_rebalance_cannotPushThePriceFar() public {
        // The vault is most of this pool's depth, so its own swap would move the price a lot.
        vm.prank(whale);
        hook.withdraw(key, -6000, 6000, 999_000 ether, whale, 0, 0, block.timestamp);
        vm.prank(alice);
        vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        _moveTo(900);
        (bool zeroForOne, uint256 swap) = _rebalanceSwap(840);

        vm.prank(keeper);
        vm.expectPartialRevert(LiquidityVault.PriceMovedTooFar.selector);
        vault.rebalance(key, 240, zeroForOne, swap, -10000, 10000, 1);
    }

    function test_rebalance_keepsRewardsWithTheSharesThatEarnedThem() public {
        _voteForThePool();
        vm.prank(alice);
        vault.deposit(key, 100 ether, 100 ether, false, 0, -10, 10, 0, block.timestamp);
        vm.warp(EPOCH1);
        minter.distribute(_one());
        vm.warp(EPOCH1 + WEEK / 2);

        // Moved within the old range, so the stake stays in range throughout.
        _moveTo(300);
        (bool zeroForOne, uint256 swap) = _rebalanceSwap(300);
        vm.prank(keeper);
        vault.rebalance(key, 300 - HALF, zeroForOne, swap, 200, 400, 1);
        vm.warp(EPOCH2);

        (, uint256 due) = vault.accountOf(id, alice);
        assertApproxEqRel(due, WEEKLY, 1e12);
        vm.prank(alice);
        assertApproxEqAbs(vault.claim(key, alice), due, 1e6);
    }

    function test_rebalance_anEmptyVaultJustMoves() public {
        _moveTo(900);
        vm.prank(keeper);
        vault.rebalance(key, 240, false, 0, 800, 1000, 0);
        assertEq(vault.vaultOf(id).tickLower, 240);
        // The first depositor comes in at the new range.
        (bool zeroForOne, uint256 swap) = _swapForRange(240, 1440, 100 ether, 0);
        vm.prank(alice);
        (uint256 shares,,) = vault.deposit(key, 100 ether, 0, zeroForOne, swap, 800, 1000, 0, block.timestamp);
        assertGt(shares, 0);
    }

    // ------------------------------------------------------------------
    // Callback and fuzzing
    // ------------------------------------------------------------------

    function test_callback_onlyThePoolManager() public {
        vm.prank(alice);
        vm.expectRevert(LiquidityVault.NotPoolManager.selector);
        vault.unlockCallback("");
    }

    function testFuzz_deposit_anyMixInAndOut(uint96 amount0, uint96 amount1, int16 startTick) public {
        amount0 = uint96(bound(amount0, 0, 1000 ether));
        amount1 = uint96(bound(amount1, 0, 1000 ether));
        vm.assume(uint256(amount0) + amount1 > 1e15);
        // Anywhere inside the range.
        _moveTo(int24(bound(startTick, -550, 550)));
        (, int24 tick,,) = manager.getSlot0(id);

        (bool zeroForOne, uint256 swap) = _swapForRange(-600, 600, amount0, amount1);
        vm.prank(alice);
        (uint256 shares, uint256 refund0, uint256 refund1) =
            vault.deposit(key, amount0, amount1, zeroForOne, swap, tick - 60, tick + 60, 0, block.timestamp);

        // The vault keeps nothing for itself and its books match the hook's.
        _assertHoldsNothing();
        LiquidityVault.Vault memory v = vault.vaultOf(id);
        assertEq(v.totalShares, shares);
        assertEq(hook.positionOf(address(vault), key, -600, 600).shares, v.liquidity);

        vm.prank(alice);
        (uint256 out0, uint256 out1) = vault.withdraw(key, shares, alice, 0, 0, block.timestamp);
        // In value, Alice gets back what she brought, less at most the swap fee and price impact.
        (uint160 sqrtPrice,,,) = manager.getSlot0(id);
        uint256 brought = _value(sqrtPrice, amount0, amount1);
        uint256 returned = _value(sqrtPrice, out0 + refund0, out1 + refund1);
        assertLe(returned, brought + brought / 1000);
        assertGe(returned, brought - brought / 100);
        _assertHoldsNothing();
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _keys(PoolKey memory k) internal pure returns (PoolKey[] memory keys) {
        keys = new PoolKey[](1);
        keys[0] = k;
    }

    function _one() internal view returns (PoolId[] memory pools) {
        pools = new PoolId[](1);
        pools[0] = id;
    }

    function _voteForThePool() internal {
        vm.startPrank(alice);
        uint256 lock = ve.createLock(1000 ether, 52 weeks);
        uint256[] memory weights = new uint256[](1);
        weights[0] = 1;
        voter.vote(lock, _one(), weights);
        vm.stopPrank();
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

    function _assertHoldsNothing() internal view {
        LiquidityVault.Vault memory v = vault.vaultOf(id);
        assertEq(token0.balanceOf(address(vault)), v.idle0);
        assertEq(token1.balanceOf(address(vault)), v.idle1);
        assertEq(token0.allowance(address(vault), address(hook)), 0);
        assertEq(token1.allowance(address(vault), address(hook)), 0);
    }

    function _value(uint160 sqrtPrice, uint256 amount0, uint256 amount1) internal pure returns (uint256) {
        return FullMath.mulDiv(FullMath.mulDiv(amount0, sqrtPrice, Q96), sqrtPrice, Q96) + amount1;
    }

    /// What the vault's liquidity and undeployed tokens are worth, in currency1.
    function _vaultValue() internal view returns (uint256) {
        LiquidityVault.Vault memory v = vault.vaultOf(id);
        (uint160 sqrtPrice,,,) = manager.getSlot0(id);
        (uint256 amount0, uint256 amount1) = _amountsFor(sqrtPrice, v.tickLower, v.tickUpper, v.liquidity);
        return _value(sqrtPrice, amount0 + v.idle0, amount1 + v.idle1);
    }

    function _amountsFor(uint160 sqrtPrice, int24 lower, int24 upper, uint128 liquidity)
        internal
        pure
        returns (uint256 amount0, uint256 amount1)
    {
        uint160 a = TickMath.getSqrtPriceAtTick(lower);
        uint160 b = TickMath.getSqrtPriceAtTick(upper);
        uint160 p = sqrtPrice < a ? a : sqrtPrice > b ? b : sqrtPrice;
        amount0 = SqrtPriceMath.getAmount0Delta(p, b, liquidity, false);
        amount1 = SqrtPriceMath.getAmount1Delta(a, p, liquidity, false);
    }

    function _swapFor(uint256 amount0, uint256 amount1) internal view returns (uint256 swap) {
        (, swap) = _swapForRange(-600, 600, amount0, amount1);
    }

    /// The swap a keeper would make to move the vault's whole holding into a range centred on `centre`.
    function _rebalanceSwap(int24 centre) internal view returns (bool, uint256) {
        LiquidityVault.Vault memory v = vault.vaultOf(id);
        (uint160 sqrtPrice,,,) = manager.getSlot0(id);
        (uint256 amount0, uint256 amount1) = _amountsFor(sqrtPrice, v.tickLower, v.tickUpper, v.liquidity);
        return _swapForRange(centre - HALF, centre + HALF, amount0 + v.idle0, amount1 + v.idle1);
    }

    /// How much of which token to sell so that the rest fits a range at the pool's current price.
    /// This is the arithmetic the dApp and the keeper do off-chain; it ignores price impact.
    function _swapForRange(int24 lower, int24 upper, uint256 amount0, uint256 amount1)
        internal
        view
        returns (bool zeroForOne, uint256 swap)
    {
        (uint160 sqrtPrice,,,) = manager.getSlot0(id);
        (uint256 unit0, uint256 unit1) = _amountsFor(sqrtPrice, lower, upper, 1e24);
        uint256 value0 = _value(sqrtPrice, amount0, 0);
        uint256 unitValue0 = _value(sqrtPrice, unit0, 0);
        uint256 keep = 1e6 - 3000;
        if (unit1 == 0) return (false, amount1);
        if (unitValue0 == 0) return (true, amount0);
        // r = unitValue0 / unit1 is the value ratio the range needs.
        if (value0 * unit1 > amount1 * unitValue0) {
            // Too much currency0. Sell s of it, in currency1 terms: (value0 - r * amount1) / (1 + r * keep).
            uint256 sold = FullMath.mulDiv(value0 * unit1 - amount1 * unitValue0, 1e6, unit1 * 1e6 + unitValue0 * keep);
            return (true, FullMath.mulDiv(sold, amount0, value0));
        }
        // Too much currency1. Sell t of it: (r * amount1 - value0) / (r + keep).
        swap = FullMath.mulDiv(amount1 * unitValue0 - value0 * unit1, 1e6, unitValue0 * 1e6 + unit1 * keep);
        return (false, swap);
    }
}
