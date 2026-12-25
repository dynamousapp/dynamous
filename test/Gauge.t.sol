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
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {IAccessManaged} from "@openzeppelin/contracts/access/manager/IAccessManaged.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {GovToken} from "../src/ve/GovToken.sol";
import {VotingEscrow, IVoteLedger} from "../src/ve/VotingEscrow.sol";
import {Voter} from "../src/ve/Voter.sol";
import {Gauge} from "../src/ve/Gauge.sol";
import {Minter} from "../src/ve/Minter.sol";
import {RebaseDistributor} from "../src/ve/RebaseDistributor.sol";
import {IStakeListener} from "../src/ve/IStakeListener.sol";

contract BrokenListener is IStakeListener {
    function onStakeChange(PoolId, int24, address, int24, int24, uint128) external pure {
        revert("broken");
    }

    function onSwap(PoolId) external pure {
        revert("broken");
    }
}

contract GaugeTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint256 constant WEEK = 7 days;
    /// Wednesday 16 Dec 2026 00:00 UTC: one day into an epoch.
    uint256 constant START = 1_797_206_400 + 2 days;
    /// The start of the next epoch, and of the one after it.
    uint256 constant EPOCH1 = START - 1 days + WEEK;
    uint256 constant EPOCH2 = EPOCH1 + WEEK;
    uint64 constant MINTER_ROLE = 4;
    uint64 constant EMISSION_ROLE = 5;
    uint256 constant WEEKLY = 100_000 ether;

    LiquidityHook hook;
    AccessManager authority;
    GovToken gov;
    VotingEscrow ve;
    Voter voter;
    Gauge gauge;
    Minter minter;
    RebaseDistributor rebases;
    PoolKey keyB;
    PoolId idA;
    PoolId idB;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address mallory = makeAddr("mallory");

    function setUp() public {
        vm.warp(START);
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();

        authority = new AccessManager(address(this));
        address hookAddress = address(
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG)
                ^ (uint160(0x4444) << 144)
        );
        deployCodeTo("LiquidityHook.sol:LiquidityHook", abi.encode(manager, address(authority), uint24(50_000)), hookAddress);
        hook = LiquidityHook(hookAddress);

        key = _pool(60);
        keyB = _pool(10);
        idA = key.toId();
        idB = keyB.toId();

        gov = new GovToken(address(authority));
        ve = new VotingEscrow(IERC20(address(gov)));
        voter = new Voter(ve, hook, address(authority));
        ve.setVoter(IVoteLedger(address(voter)));
        {
            PoolId[] memory open = new PoolId[](2);
            open[0] = idA;
            open[1] = idB;
            voter.setVotable(open, true);
        }
        gauge = new Gauge(IERC20(address(gov)), voter, address(authority));
        rebases = new RebaseDistributor(IERC20(address(gov)), voter, address(authority));
        minter = new Minter(gov, voter, gauge, rebases);
        hook.setStakeListener(gauge);

        for (uint256 i; i < 3; ++i) {
            address user = [alice, bob, mallory][i];
            // Mallory only provides liquidity; she holds no governance tokens.
            if (user != mallory) gov.mint(user, 1_000_000 ether);
            MockERC20(Currency.unwrap(currency0)).mint(user, 1e30);
            MockERC20(Currency.unwrap(currency1)).mint(user, 1e30);
            vm.startPrank(user);
            gov.approve(address(ve), type(uint256).max);
            MockERC20(Currency.unwrap(currency0)).approve(address(hook), type(uint256).max);
            MockERC20(Currency.unwrap(currency1)).approve(address(hook), type(uint256).max);
            vm.stopPrank();
        }

        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = GovToken.mint.selector;
        authority.setTargetFunctionRole(address(gov), selectors, MINTER_ROLE);
        authority.grantRole(MINTER_ROLE, address(minter), 0);
        selectors[0] = Gauge.notifyEmission.selector;
        authority.setTargetFunctionRole(address(gauge), selectors, EMISSION_ROLE);
        selectors[0] = RebaseDistributor.notify.selector;
        authority.setTargetFunctionRole(address(rebases), selectors, EMISSION_ROLE);
        authority.grantRole(EMISSION_ROLE, address(minter), 0);
    }

    // ------------------------------------------------------------------
    // Minter
    // ------------------------------------------------------------------

    function test_minter_nothingBeforeTheFirstEpochEnds() public {
        _voteAll(alice, idA);
        assertEq(minter.mintable(), 0);
        assertEq(minter.update(), 0);
        assertEq(gov.balanceOf(address(gauge)), 0);
    }

    function test_minter_mintsOncePerEpochAndDecays() public {
        uint256 id = _voteAll(alice, idA);
        vm.warp(EPOCH1);
        assertEq(minter.mintable(), WEEKLY);
        assertEq(minter.update(), WEEKLY);
        assertEq(minter.update(), 0);
        assertEq(gov.balanceOf(address(gauge)), WEEKLY);
        assertEq(gauge.emission(voter.currentEpoch()), WEEKLY);
        assertEq(minter.weekly(), WEEKLY * 99 / 100);

        _revote(alice, id, idA);
        vm.warp(EPOCH2);
        assertEq(minter.update(), WEEKLY * 99 / 100);
        assertEq(minter.totalMinted(), WEEKLY + WEEKLY * 99 / 100);
    }

    function test_minter_skipsAnEpochNobodyVotedIn() public {
        vm.warp(EPOCH1);
        assertEq(minter.mintable(), 0);
        assertEq(minter.update(), 0);
        assertEq(minter.weekly(), WEEKLY);
        assertEq(gov.totalSupply(), 2_000_000 ether);

        // The skipped epoch is gone for good, but the next one works as usual.
        _voteAll(alice, idA);
        vm.warp(EPOCH2);
        assertEq(minter.update(), WEEKLY);
    }

    function test_minter_onlyTheMinterMintsAndNotifies() public {
        uint256 epoch = voter.currentEpoch();
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, alice));
        gov.mint(alice, 1);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, alice));
        gauge.notifyEmission(epoch, 1);
        vm.stopPrank();
        // Not even the admin, once the role is set.
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, address(this)));
        gov.mint(address(this), 1);
    }

    // ------------------------------------------------------------------
    // Gauge
    // ------------------------------------------------------------------

    function test_gauge_splitsEmissionBetweenPoolsByVotes() public {
        uint256 id = _lock(alice);
        _vote(alice, id, 3, 1);
        _stake(alice, key, 100 ether);
        _stake(bob, keyB, 5 ether);

        vm.warp(EPOCH1);
        minter.distribute(_both());
        vm.warp(EPOCH2);

        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY * 3 / 4, 1e12);
        assertApproxEqRel(gauge.earned(idB, bob), WEEKLY / 4, 1e12);
        assertEq(gauge.earned(idB, alice), 0);
    }

    function test_gauge_sharesByStakeAndTime() public {
        _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        // Bob joins halfway with the same stake: he gets half of the second half.
        vm.warp(EPOCH1 + WEEK / 2);
        _stake(bob, key, 100 ether);
        vm.warp(EPOCH2);

        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY * 3 / 4, 1e12);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 4, 1e12);
    }

    function test_gauge_unstakedSharesEarnNothing() public {
        _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        _deposit(bob, key, 100 ether, false);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        vm.warp(EPOCH1 + WEEK / 2);
        assertEq(gauge.earned(idA, bob), 0);
        // Alice unstakes: she keeps what she earned and stops earning.
        vm.prank(alice);
        hook.unstake(key, -600, 600, 100 ether);
        uint256 atUnstake = gauge.earned(idA, alice);
        assertApproxEqRel(atUnstake, WEEKLY / 2, 1e12);
        vm.warp(EPOCH2);
        assertEq(gauge.earned(idA, alice), atUnstake);
    }

    function test_gauge_withdrawRemovesTheStake() public {
        _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        _stake(bob, key, 100 ether);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        vm.warp(EPOCH1 + WEEK / 2);
        vm.prank(bob);
        hook.withdraw(key, -600, 600, 100 ether, bob, 0, 0, block.timestamp);
        (uint256 total,,,,,,,,,,) = gauge.pools(idA);
        assertEq(total, 100 ether);

        vm.warp(EPOCH2);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 4, 1e12);
        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY * 3 / 4, 1e12);
    }

    function test_gauge_claimPaysOnce() public {
        _voteAll(alice, idA);
        _stake(bob, key, 100 ether);
        vm.warp(EPOCH1);
        // Claiming starts the pool's stream by itself once the emission is minted.
        minter.update();
        vm.prank(bob);
        assertEq(gauge.claim(_one(idA), bob), 0);

        vm.warp(EPOCH2);
        uint256 before = gov.balanceOf(bob);
        vm.startPrank(bob);
        uint256 paid = gauge.claim(_one(idA), bob);
        assertApproxEqRel(paid, WEEKLY, 1e12);
        assertEq(gov.balanceOf(bob) - before, paid);
        assertEq(gauge.claim(_one(idA), bob), 0);
        vm.stopPrank();
        assertEq(gauge.earned(idA, bob), 0);
    }

    function test_gauge_lateDistributeStreamsOverWhatIsLeft() public {
        _voteAll(alice, idA);
        _stake(bob, key, 100 ether);
        vm.warp(EPOCH1 + 6 days);
        minter.distribute(_one(idA));
        assertEq(gauge.earned(idA, bob), 0);
        vm.warp(EPOCH2);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY, 1e12);
    }

    function test_gauge_holdsRewardsWhileNobodyIsStaked() public {
        uint256 id = _voteAll(alice, idA);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));
        _revote(alice, id, idA);

        // Nobody staked during the whole first stream: it is added to the next one.
        vm.warp(EPOCH2);
        _stake(bob, key, 100 ether);
        minter.distribute(_one(idA));
        vm.warp(EPOCH2 + WEEK);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY + WEEKLY * 99 / 100, 1e12);
    }

    function test_gauge_catchesUpOnAMissedEpoch() public {
        uint256 id = _voteAll(alice, idA);
        _stake(bob, key, 100 ether);
        vm.warp(EPOCH1);
        minter.update();
        _revote(alice, id, idA);
        vm.warp(EPOCH2);
        // The pool never started its first stream; both emissions arrive together.
        (uint256 amount,) = gauge.pending(idA);
        assertEq(amount, WEEKLY);
        minter.update();
        (amount,) = gauge.pending(idA);
        assertEq(amount, WEEKLY + WEEKLY * 99 / 100);
        gauge.distribute(_one(idA));
        vm.warp(EPOCH2 + WEEK);
        assertApproxEqRel(gauge.earned(idA, bob), amount, 1e12);
    }

    function test_gauge_onlyTheHookReportsStakes() public {
        vm.prank(alice);
        vm.expectRevert(Gauge.NotHook.selector);
        gauge.onStakeChange(idA, 60, alice, -600, 600, 1e30);
        vm.prank(alice);
        vm.expectRevert(Gauge.NotHook.selector);
        gauge.onSwap(idA);
    }

    function test_hook_brokenListenerCannotBlockExits() public {
        _stake(alice, key, 100 ether);
        hook.setStakeListener(new BrokenListener());

        vm.startPrank(alice);
        vm.expectRevert("broken");
        hook.deposit(key, -600, 600, 1 ether, type(uint256).max, type(uint256).max, block.timestamp, true);
        hook.unstake(key, -600, 600, 40 ether);
        hook.withdraw(key, -600, 600, 100 ether, alice, 0, 0, block.timestamp);
        vm.stopPrank();
        assertEq(hook.positionOf(alice, key, -600, 600).shares, 0);
    }

    function test_hook_exitNeedsEnoughGasForTheListener() public {
        _stake(alice, key, 100 ether);
        vm.prank(alice);
        // Enough for the hook's own work, too little to give the listener its full allowance.
        vm.expectRevert(LiquidityHook.NotEnoughGas.selector);
        hook.unstake{gas: 250_000}(key, -600, 600, 40 ether);
    }

    function testFuzz_claimsNeverExceedEmission(uint96 stakeA, uint96 stakeB, uint32 joinAt, uint32 leaveAt) public {
        stakeA = uint96(bound(stakeA, 1e6, 1e24));
        stakeB = uint96(bound(stakeB, 1e6, 1e24));
        joinAt = uint32(bound(joinAt, 0, WEEK - 1));
        leaveAt = uint32(bound(leaveAt, joinAt, WEEK));

        _voteAll(alice, idA);
        _stake(alice, key, stakeA);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));
        vm.warp(EPOCH1 + joinAt);
        _stake(bob, key, stakeB);
        vm.warp(EPOCH1 + leaveAt);
        vm.prank(bob);
        hook.unstake(key, -600, 600, stakeB);
        vm.warp(EPOCH2 + 1 days);

        vm.prank(alice);
        uint256 paidA = gauge.claim(_one(idA), alice);
        vm.prank(bob);
        uint256 paidB = gauge.claim(_one(idA), bob);
        assertLe(paidA + paidB, WEEKLY);
        assertApproxEqRel(paidA + paidB, WEEKLY, 1e12);
        assertGe(gov.balanceOf(address(gauge)), 0);
    }

    // ------------------------------------------------------------------
    // In-range rewards
    // ------------------------------------------------------------------

    function test_range_outOfRangeStakeEarnsNothing() public {
        _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        // Bob's range sits above the price: staked, but out of range.
        _depositAt(bob, key, 1200, 1800, 5000 ether, true);
        (uint256 staked, uint256 inRange) = gauge.stakeOf(idA, bob);
        assertEq(staked, 5000 ether);
        assertEq(inRange, 0);
        assertEq(gauge.activeStaked(idA), 100 ether);

        vm.warp(EPOCH1);
        minter.distribute(_one(idA));
        vm.warp(EPOCH2);
        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY, 1e12);
        assertEq(gauge.earned(idA, bob), 0);
    }

    function test_range_rewardsFollowThePrice() public {
        _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        _depositAt(bob, key, 1200, 1800, 5000 ether, true);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        // Halfway through, the price moves into Bob's range and out of Alice's.
        vm.warp(EPOCH1 + WEEK / 2);
        _moveTo(key, 1500);
        assertEq(gauge.activeStaked(idA), 5000 ether);
        (, uint256 inRange) = gauge.stakeOf(idA, alice);
        assertEq(inRange, 0);

        vm.warp(EPOCH2);
        // The view has to follow the swap by itself: nothing has touched the gauge since.
        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY / 2, 1e12);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 2, 1e12);

        vm.prank(alice);
        assertApproxEqRel(gauge.claim(_one(idA), alice), WEEKLY / 2, 1e12);
        vm.prank(bob);
        assertApproxEqRel(gauge.claim(_one(idA), bob), WEEKLY / 2, 1e12);
    }

    function test_range_leavingAndComingBack() public {
        uint256 id = _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        // Unstaked liquidity further out, so that the price has somewhere to go.
        _depositAt(bob, key, -6000, 6000, 1000 ether, false);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));
        _revote(alice, id, idA);

        vm.warp(EPOCH1 + 2 days);
        _moveTo(key, -900);
        vm.warp(EPOCH1 + 3 days);
        uint256 whileOut = gauge.earned(idA, alice);
        assertApproxEqRel(whileOut, WEEKLY * 2 / 7, 1e12);
        _moveTo(key, 0);
        vm.warp(EPOCH2);
        // Six days in range out of seven.
        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY * 6 / 7, 1e12);

        // The day nobody was in range is not lost: it joins the next stream.
        minter.distribute(_one(idA));
        (,,,,, uint256 carry,,,,,) = gauge.pools(idA);
        assertEq(carry, 0);
        vm.warp(EPOCH2 + WEEK);
        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY + WEEKLY * 99 / 100, 1e12);
    }

    function test_range_twoRangesOfOneOwner() public {
        _voteAll(alice, idA);
        _stake(bob, key, 100 ether);
        _depositAt(bob, key, -1200, 1200, 100 ether, true);
        _stake(alice, key, 200 ether);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        // Past 600 only Bob's wide range is still in range.
        vm.warp(EPOCH1 + WEEK / 2);
        _moveTo(key, 900);
        vm.warp(EPOCH2);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 4 + WEEKLY / 2, 1e12);
        assertApproxEqRel(gauge.earned(idA, alice), WEEKLY / 4, 1e12);

        // Unstaking the narrow range keeps what it earned and leaves the wide one in place.
        vm.prank(bob);
        hook.unstake(key, -600, 600, 100 ether);
        (uint256 staked, uint256 inRange) = gauge.stakeOf(idA, bob);
        assertEq(staked, 100 ether);
        assertEq(inRange, 100 ether);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY * 3 / 4, 1e12);
    }

    function test_range_reconcileFixesAMissedReport() public {
        // A stake made while the hook was not reporting to the gauge.
        hook.setStakeListener(IStakeListener(address(0)));
        _stake(alice, key, 100 ether);
        hook.setStakeListener(gauge);
        (uint256 staked,) = gauge.stakeOf(idA, alice);
        assertEq(staked, 0);

        gauge.reconcile(key, -600, 600, alice);
        (staked,) = gauge.stakeOf(idA, alice);
        assertEq(staked, 100 ether);

        // And the other way round: an unstake the gauge never heard about.
        hook.setStakeListener(IStakeListener(address(0)));
        vm.prank(alice);
        hook.unstake(key, -600, 600, 100 ether);
        hook.setStakeListener(gauge);
        gauge.reconcile(key, -600, 600, alice);
        (staked,) = gauge.stakeOf(idA, alice);
        assertEq(staked, 0);
        assertEq(gauge.activeStaked(idA), 0);
    }

    function test_range_bigMoveIsFollowedInSteps() public {
        _voteAll(alice, idA);
        // Many staked ranges between the price and where it is going.
        for (int24 i; i < 40; ++i) {
            _depositAt(bob, key, 60 * (i + 1), 60 * (i + 2), 1 ether, true);
        }
        _stake(alice, key, 100 ether);
        _depositAt(bob, key, 6000, 6600, 100 ether, true);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        _moveTo(key, 6300);
        vm.warp(EPOCH1 + 1);
        // One call does not get all the way there; a few do.
        gauge.poke(_one(idA));
        (,,,,,,,, int24 tick,,) = gauge.pools(idA);
        assertLt(tick, 6000);
        for (uint256 i; i < 5; ++i) gauge.poke(_one(idA));
        (,,,,,,, uint256 active, int24 reached,,) = gauge.pools(idA);
        assertGe(reached, 6000);
        assertEq(active, 100 ether);
        assertEq(gauge.activeStaked(idA), 100 ether);
    }

    // ------------------------------------------------------------------
    // Many small positions
    // ------------------------------------------------------------------

    /// Mallory scatters dust ranges between the price and Bob's range, parks a real stake among
    /// them, and the price then jumps to Bob's range. Returns after a day in which nothing
    /// touched the gauge, so it is still far behind the price.
    function _scatterAndJump() internal returns (uint256 lock) {
        lock = _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        _depositAt(bob, key, 6000, 6600, 100 ether, true);
        for (int24 i; i < 40; ++i) {
            _depositAt(mallory, key, 60 * (i + 1), 60 * (i + 2), 1e9, true);
        }
        // Where one bounded catch-up from the old price comes to rest.
        _depositAt(mallory, key, 900, 1020, 100 ether, true);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));
        _moveTo(key, 6300);
        vm.warp(EPOCH1 + 1 days);
    }

    function test_dust_stepsBehindSaysHowManyPokesAreNeeded() public {
        assertEq(gauge.stepsBehind(idA, 1000), 0);
        _scatterAndJump();
        uint256 steps = gauge.stepsBehind(idA, 1000);
        assertGt(steps, 40);
        assertEq(gauge.stepsBehind(idA, 5), 5);
        // Exactly that many steps, in rounds of MAX_STEPS, bring the gauge up to date.
        uint256 rounds = (steps + gauge.MAX_STEPS() - 1) / gauge.MAX_STEPS();
        PoolId[] memory ids = new PoolId[](rounds - 1);
        for (uint256 i; i < ids.length; ++i) ids[i] = idA;
        gauge.poke(ids);
        assertGt(gauge.stepsBehind(idA, 1000), 0);
        gauge.poke(_one(idA));
        assertEq(gauge.stepsBehind(idA, 1000), 0);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 7, 1e12);
    }

    function test_dust_pokeWorksAtAnyGasThatLetsItFinish() public {
        _scatterAndJump();
        // A wallet estimates the least gas a call succeeds with. Whatever that is, the call
        // must have followed its full round: here, the cheapest poke that does not revert.
        uint256 snap = vm.snapshotState();
        for (uint256 gas = 30_000; gas <= 600_000; gas += 15_000) {
            vm.revertToState(snap);
            (bool ok,) = address(gauge).call{gas: gas}(abi.encodeCall(gauge.poke, (_one(idA))));
            if (!ok) continue;
            (,,,,,,,, int24 reached,,) = gauge.pools(idA);
            assertEq(reached, 960);
            return;
        }
        fail();
    }

    function test_dust_swapNeedsTheListenersGasAllowance() public {
        _stake(alice, key, 100 ether);
        SwapParams memory params =
            SwapParams({zeroForOne: true, amountSpecified: -1e15, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1});
        PoolSwapTest.TestSettings memory settings = PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false});
        // Too little gas to hand the gauge its allowance: the swap reverts instead of skipping it.
        vm.expectRevert();
        swapRouter.swap{gas: 250_000}(key, params, settings, "");
        swapRouter.swap{gas: 900_000}(key, params, settings, "");
    }

    function _catchUp() internal {
        for (uint256 i; i < 6; ++i) gauge.poke(_one(idA));
        (,,,,,,,, int24 reached,,) = gauge.pools(idA);
        assertGe(reached, 6000);
    }

    function test_dust_parkedStakeEarnsNothingWhileTheGaugeIsBehind() public {
        _scatterAndJump();
        // Her claim moves the gauge part of the way, to where her stake is parked.
        vm.prank(mallory);
        assertEq(gauge.claim(_one(idA), mallory), 0);
        (,,,,,,,, int24 reached,,) = gauge.pools(idA);
        assertLt(reached, 6000);

        _catchUp();
        vm.prank(mallory);
        assertEq(gauge.claim(_one(idA), mallory), 0);
        // The whole day belongs to Bob, the only one in range since the jump.
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 7, 1e12);
        assertEq(gauge.earned(idA, alice), 0);
    }

    function test_dust_swapWhileBehindHoldsTheRewardsBack() public {
        uint256 lock = _scatterAndJump();
        _revote(alice, lock, idA);
        // The price moves again before the gauge has caught up with the first jump.
        _moveTo(key, 6360);
        (,,,,, uint256 carry,,,,,) = gauge.pools(idA);
        assertApproxEqRel(carry, WEEKLY / 7, 1e12);

        _catchUp();
        assertEq(gauge.earned(idA, mallory), 0);
        assertEq(gauge.earned(idA, alice), 0);
        assertEq(gauge.earned(idA, bob), 0);

        // From here on Bob earns as usual, and what was held back joins the next stream.
        vm.warp(EPOCH1 + 2 days);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 7, 1e12);
        vm.warp(EPOCH2);
        minter.distribute(_one(idA));
        vm.warp(EPOCH2 + WEEK);
        // Six days of the first week, and all of the second with the held-back day in it.
        uint256 second = WEEKLY * 99 / 100;
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY * 6 / 7 + second + WEEKLY / 7, 1e12);
        assertEq(gauge.earned(idA, mallory), 0);
    }

    function test_dust_lateStakeCannotTakeTheTimeBeforeIt() public {
        _scatterAndJump();
        // Staking into the live range while the gauge is behind must not reach back in time.
        _depositAt(mallory, key, 6000, 6600, 9900 ether, true);
        _catchUp();
        assertEq(gauge.earned(idA, mallory), 0);
        assertEq(gauge.earned(idA, bob), 0);

        vm.warp(EPOCH1 + 2 days);
        assertApproxEqRel(gauge.earned(idA, mallory), WEEKLY / 7 * 99 / 100, 1e12);
        assertApproxEqRel(gauge.earned(idA, bob), WEEKLY / 7 / 100, 1e12);
    }

    function test_dust_leavingWhileBehindHurtsNobodyElse() public {
        _scatterAndJump();
        _depositAt(alice, key, 6000, 6600, 100 ether, true);
        (,,,,, uint256 carry,,,,,) = gauge.pools(idA);
        vm.warp(EPOCH1 + 2 days);
        // Alice leaves while the gauge is behind: she gives up the pending day, Bob loses nothing.
        vm.prank(alice);
        hook.unstake(key, 6000, 6600, 100 ether);
        _catchUp();
        assertGe(gauge.earned(idA, bob), WEEKLY / 7 / 2);
        assertEq(gauge.earned(idA, mallory), 0);
        (,,,,, uint256 carryAfter,,,,,) = gauge.pools(idA);
        assertEq(carryAfter, carry);
    }

    function test_dust_swapCheckpointFitsItsGasAllowance() public {
        _scatterAndJump();
        // The hook hands the gauge 300,000 gas before a swap. Every boundary on the way is being
        // crossed for the first time, the most expensive case, and storage starts cold.
        vm.cool(address(gauge));
        vm.prank(address(hook));
        gauge.onSwap{gas: 300_000}(idA);
        (,,, uint64 lastUpdate,,,,,,,) = gauge.pools(idA);
        assertEq(lastUpdate, block.timestamp);
    }

    function testFuzz_dust_claimsNeverExceedEmission(int16[4] memory moves, uint24[4] memory waits, uint8 pokes) public {
        _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        _depositAt(bob, key, -3000, 3000, 50 ether, true);
        for (int24 i = -30; i < 30; ++i) {
            _depositAt(mallory, key, 60 * i, 60 * (i + 1), 1e9, true);
        }
        _depositAt(mallory, key, 900, 1020, 100 ether, true);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        uint256 at = EPOCH1;
        for (uint256 i; i < 4; ++i) {
            at += bound(waits[i], 1, 1 days);
            vm.warp(at);
            _moveTo(key, int24(bound(moves[i], -2400, 2400)));
            if ((pokes >> i) & 1 == 1) gauge.poke(_one(idA));
            if ((pokes >> (i + 4)) & 1 == 1) {
                vm.prank(mallory);
                hook.unstake(key, 900, 1020, 10 ether);
            }
        }
        vm.warp(EPOCH2);
        minter.distribute(_one(idA));
        vm.warp(EPOCH2 + WEEK);
        for (uint256 i; i < 12; ++i) gauge.poke(_one(idA));

        uint256 paid;
        for (uint256 i; i < 3; ++i) {
            address user = [alice, bob, mallory][i];
            vm.prank(user);
            paid += gauge.claim(_one(idA), user);
        }
        assertLe(paid, WEEKLY + WEEKLY * 99 / 100);
        assertLe(paid, gov.balanceOf(address(gauge)) + paid);
    }

    function test_hook_brokenListenerCannotBlockSwaps() public {
        _stake(alice, key, 100 ether);
        hook.setStakeListener(new BrokenListener());
        _moveTo(key, 300);
        (, int24 tick,,) = manager.getSlot0(idA);
        assertGt(tick, 200);
    }

    function testFuzz_range_claimsNeverExceedEmission(int16 firstMove, int16 secondMove, uint32 firstAt, uint32 secondAt)
        public
    {
        int24 tickOne = int24(bound(firstMove, -1500, 1500));
        int24 tickTwo = int24(bound(secondMove, -1500, 1500));
        firstAt = uint32(bound(firstAt, 1, WEEK / 2));
        secondAt = uint32(bound(secondAt, firstAt, WEEK));

        _voteAll(alice, idA);
        _stake(alice, key, 100 ether);
        _depositAt(bob, key, -1200, 0, 300 ether, true);
        _depositAt(bob, key, 600, 1200, 50 ether, true);
        vm.warp(EPOCH1);
        minter.distribute(_one(idA));

        vm.warp(EPOCH1 + firstAt);
        _moveTo(key, tickOne);
        vm.warp(EPOCH1 + secondAt);
        _moveTo(key, tickTwo);
        vm.warp(EPOCH2 + 1 days);

        uint256 expectA = gauge.earned(idA, alice);
        uint256 expectB = gauge.earned(idA, bob);
        vm.prank(alice);
        uint256 paidA = gauge.claim(_one(idA), alice);
        vm.prank(bob);
        uint256 paidB = gauge.claim(_one(idA), bob);
        assertEq(paidA, expectA);
        assertEq(paidB, expectB);
        (,,,,, uint256 carry,,,,,) = gauge.pools(idA);
        assertLe(paidA + paidB + carry, WEEKLY);
        assertApproxEqRel(paidA + paidB + carry, WEEKLY, 1e12);
    }

    // ------------------------------------------------------------------
    // Rebase
    // ------------------------------------------------------------------

    function test_rebase_sizedByLockedShareOfSupply() public {
        // 1,000 of the 2,000,000 supply is locked.
        _voteAll(alice, idA);
        vm.warp(EPOCH1);
        assertEq(minter.rebaseFor(WEEKLY), 50 ether);
        minter.update();
        assertEq(gov.balanceOf(address(rebases)), 50 ether);
        assertEq(rebases.rebase(voter.currentEpoch()), 50 ether);
        assertEq(minter.totalRebased(), 50 ether);
        assertEq(gov.totalSupply(), 2_000_000 ether + WEEKLY + 50 ether);
    }

    function test_rebase_sharedByVotingPowerUsed() public {
        // Same amount, but Bob locks for half as long: half the power, a third of the rebase.
        uint256 a = _voteAll(alice, idA);
        vm.prank(bob);
        uint256 b = ve.createLock(1000 ether, 26 weeks);
        _revote(bob, b, idB);

        vm.warp(EPOCH1);
        minter.update();
        uint256 epoch = voter.currentEpoch();
        uint256 total = rebases.rebase(epoch);
        assertEq(total, 100 ether);
        assertApproxEqRel(rebases.claimable(a, epoch), total * 2 / 3, 0.01e18);
        assertApproxEqRel(rebases.claimable(b, epoch), total / 3, 0.01e18);
        assertLe(rebases.claimable(a, epoch) + rebases.claimable(b, epoch), total);
    }

    function test_rebase_claimGoesIntoTheLock() public {
        uint256 id = _voteAll(alice, idA);
        vm.warp(EPOCH1);
        minter.update();
        uint256[] memory epochs = _epochs(voter.currentEpoch());

        uint256 wallet = gov.balanceOf(alice);
        // Anyone can trigger it; it still lands in Alice's lock.
        vm.prank(bob);
        assertEq(rebases.claim(id, epochs), 50 ether);
        (uint128 amount,) = ve.locks(id);
        assertEq(amount, 1050 ether);
        assertEq(ve.totalLocked(), 1050 ether);
        assertEq(gov.balanceOf(alice), wallet);

        assertEq(rebases.claim(id, epochs), 0);
        assertEq(rebases.claimable(id, epochs[0]), 0);
    }

    function test_rebase_expiredLockIsPaidToTheOwner() public {
        vm.prank(alice);
        uint256 id = ve.createLock(1000 ether, 1 weeks);
        _revote(alice, id, idA);
        vm.warp(EPOCH1);
        minter.update();

        uint256 wallet = gov.balanceOf(alice);
        assertEq(rebases.claim(id, _epochs(voter.currentEpoch())), 50 ether);
        assertEq(gov.balanceOf(alice), wallet + 50 ether);
        (uint128 amount,) = ve.locks(id);
        assertEq(amount, 1000 ether);
    }

    function test_rebase_noneWithoutAVote() public {
        _voteAll(alice, idA);
        uint256 idle = _lock(bob);
        vm.warp(EPOCH1);
        minter.update();
        uint256 epoch = voter.currentEpoch();
        assertEq(rebases.claimable(idle, epoch), 0);
        assertEq(rebases.claim(idle, _epochs(epoch)), 0);
        // An epoch with no rebase recorded, and one in the future, pay nothing either.
        assertEq(rebases.claimable(idle, epoch - 1), 0);
        assertEq(rebases.claimable(idle, epoch + 1), 0);
    }

    function test_rebase_onlyTheMinterNotifies() public {
        uint256 epoch = voter.currentEpoch();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, alice));
        rebases.notify(epoch, 1);
    }

    function test_ve_depositForAddsToALiveLockOnly() public {
        uint256 id = _lock(alice);
        vm.startPrank(bob);
        ve.depositFor(id, 10 ether);
        (uint128 amount,) = ve.locks(id);
        assertEq(amount, 1010 ether);
        vm.warp(START + 53 weeks);
        vm.expectRevert(VotingEscrow.LockExpired.selector);
        ve.depositFor(id, 10 ether);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _pool(int24 spacing) internal returns (PoolKey memory k) {
        k = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, spacing, IHooks(address(hook)));
        hook.configureVolatility(
            k,
            DynamicFeeHook.FeeBand(3000, 3000, 3000, 0, 0),
            DynamicFeeHook.VolParams({feePerTick: 0, decayPeriod: 1 hours, maxAccumulator: 0})
        );
        manager.initialize(k, SQRT_PRICE_1_1);
    }

    function _deposit(address user, PoolKey memory k, uint128 liquidity, bool staked) internal {
        _depositAt(user, k, -600, 600, liquidity, staked);
    }

    function _depositAt(address user, PoolKey memory k, int24 lower, int24 upper, uint128 liquidity, bool staked) internal {
        vm.prank(user);
        hook.deposit(k, lower, upper, liquidity, type(uint256).max, type(uint256).max, block.timestamp, staked);
    }

    /// Swaps until the pool's price reaches `tick`.
    function _moveTo(PoolKey memory k, int24 tick) internal {
        (uint160 price,,,) = manager.getSlot0(k.toId());
        uint160 target = TickMath.getSqrtPriceAtTick(tick);
        if (price == target) return;
        swapRouter.swap(
            k,
            SwapParams({zeroForOne: target < price, amountSpecified: -1e30, sqrtPriceLimitX96: target}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function _stake(address user, PoolKey memory k, uint128 liquidity) internal {
        _deposit(user, k, liquidity, true);
    }

    function _lock(address user) internal returns (uint256 id) {
        vm.prank(user);
        id = ve.createLock(1000 ether, 52 weeks);
    }

    function _one(PoolId pool) internal pure returns (PoolId[] memory pools) {
        pools = new PoolId[](1);
        pools[0] = pool;
    }

    function _epochs(uint256 epoch) internal pure returns (uint256[] memory list) {
        list = new uint256[](1);
        list[0] = epoch;
    }

    function _both() internal view returns (PoolId[] memory pools) {
        pools = new PoolId[](2);
        (pools[0], pools[1]) = (idA, idB);
    }

    function _voteAll(address user, PoolId pool) internal returns (uint256 id) {
        id = _lock(user);
        _revote(user, id, pool);
    }

    function _revote(address user, uint256 id, PoolId pool) internal {
        uint256[] memory weights = new uint256[](1);
        weights[0] = 1;
        vm.prank(user);
        voter.vote(id, _one(pool), weights);
    }

    function _vote(address user, uint256 id, uint256 weightA, uint256 weightB) internal {
        uint256[] memory weights = new uint256[](2);
        (weights[0], weights[1]) = (weightA, weightB);
        vm.prank(user);
        voter.vote(id, _both(), weights);
    }
}
