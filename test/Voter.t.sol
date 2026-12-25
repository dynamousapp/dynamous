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
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {IAccessManaged} from "@openzeppelin/contracts/access/manager/IAccessManaged.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {GovToken} from "../src/ve/GovToken.sol";
import {Epochs} from "../src/ve/Epochs.sol";
import {VotingEscrow, IVoteLedger} from "../src/ve/VotingEscrow.sol";
import {Voter} from "../src/ve/Voter.sol";

contract VoterTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;

    uint256 constant WEEK = 7 days;
    /// Wednesday 16 Dec 2026 00:00 UTC: one day into an epoch.
    uint256 constant START = 1_797_206_400 + 2 days;
    uint64 constant VOTER_ROLE = 3;

    LiquidityHook hook;
    AccessManager authority;
    GovToken gov;
    VotingEscrow ve;
    Voter voter;
    MockERC20 token0;
    MockERC20 token1;
    PoolKey keyB;
    PoolId idA;
    PoolId idB;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");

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

        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = LiquidityHook.sweepVoterFees.selector;
        authority.setTargetFunctionRole(address(hook), selectors, VOTER_ROLE);
        authority.grantRole(VOTER_ROLE, address(voter), 0);
        voter.setIncentiveToken(address(token0), true);

        for (uint256 i; i < 3; ++i) {
            address user = [alice, bob, carol][i];
            gov.mint(user, 1_000_000 ether);
            token0.mint(user, 1e30);
            token1.mint(user, 1e30);
            vm.startPrank(user);
            gov.approve(address(ve), type(uint256).max);
            token0.approve(address(voter), type(uint256).max);
            token0.approve(address(hook), type(uint256).max);
            token1.approve(address(hook), type(uint256).max);
            vm.stopPrank();
        }
    }

    // ------------------------------------------------------------------
    // VotingEscrow
    // ------------------------------------------------------------------

    function test_lock_mintsNftAndRoundsToEpoch() public {
        vm.prank(alice);
        uint256 id = ve.createLock(100 ether, 104 weeks);

        assertEq(ve.ownerOf(id), alice);
        assertEq(gov.balanceOf(address(ve)), 100 ether);
        assertEq(ve.totalLocked(), 100 ether);
        (uint128 amount, uint64 end) = ve.locks(id);
        assertEq(amount, 100 ether);
        // START is a Wednesday, so the unlock falls back to the Tuesday before START + 104 weeks.
        assertEq(end, START - 1 days + 104 weeks);
        assertEq(ve.powerOf(id), uint256(100 ether) * (104 weeks - 1 days) / 104 weeks);
        assertEq(ve.locksOf(alice).length, 1);
    }

    function test_lock_powerDecaysToZero() public {
        vm.prank(alice);
        uint256 id = ve.createLock(100 ether, 52 weeks);
        uint256 atStart = ve.powerOf(id);
        assertApproxEqRel(atStart, 50 ether, 0.01e18);

        vm.warp(START + 26 weeks);
        assertApproxEqRel(ve.powerOf(id), atStart / 2, 0.01e18);
        vm.warp(START + 52 weeks);
        assertEq(ve.powerOf(id), 0);
    }

    function test_lock_durationBounds() public {
        vm.startPrank(alice);
        vm.expectRevert(VotingEscrow.BadDuration.selector);
        ve.createLock(1 ether, 1 weeks - 1);
        vm.expectRevert(VotingEscrow.BadDuration.selector);
        ve.createLock(1 ether, 104 weeks + 1);
        vm.expectRevert(VotingEscrow.ZeroAmount.selector);
        ve.createLock(0, 4 weeks);
        ve.createLock(1 ether, 1 weeks);
        vm.stopPrank();
    }

    function test_lock_increaseAndExtend() public {
        vm.startPrank(alice);
        uint256 id = ve.createLock(100 ether, 4 weeks);
        uint256 before = ve.powerOf(id);

        ve.increaseAmount(id, 100 ether);
        assertEq(ve.powerOf(id), before * 2);

        ve.extendLock(id, 8 weeks);
        assertGt(ve.powerOf(id), before * 2);
        vm.expectRevert(VotingEscrow.BadDuration.selector);
        ve.extendLock(id, 8 weeks);
        vm.expectRevert(VotingEscrow.BadDuration.selector);
        ve.extendLock(id, 4 weeks);
        vm.stopPrank();
    }

    function test_lock_onlyOwnerManages() public {
        vm.prank(alice);
        uint256 id = ve.createLock(100 ether, 4 weeks);

        vm.startPrank(bob);
        vm.expectRevert(VotingEscrow.NotOwner.selector);
        ve.increaseAmount(id, 1 ether);
        vm.expectRevert(VotingEscrow.NotOwner.selector);
        ve.extendLock(id, 8 weeks);
        vm.warp(START + 5 weeks);
        vm.expectRevert(VotingEscrow.NotOwner.selector);
        ve.withdraw(id);
        vm.stopPrank();
    }

    function test_lock_withdrawOnlyAfterExpiry() public {
        vm.startPrank(alice);
        uint256 id = ve.createLock(100 ether, 4 weeks);
        uint256 before = gov.balanceOf(alice);

        vm.expectRevert(VotingEscrow.LockNotExpired.selector);
        ve.withdraw(id);

        vm.warp(START + 4 weeks);
        vm.expectRevert(VotingEscrow.LockExpired.selector);
        ve.increaseAmount(id, 1 ether);
        ve.withdraw(id);
        assertEq(gov.balanceOf(alice), before + 100 ether);
        assertEq(ve.totalLocked(), 0);
        assertEq(ve.ownerOf(id), alice, "the veNFT stays");

        vm.expectRevert(VotingEscrow.NothingLocked.selector);
        ve.withdraw(id);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Voting
    // ------------------------------------------------------------------

    function test_vote_splitsPowerByWeight() public {
        uint256 id = _lock(alice, 100 ether);
        uint256 power = ve.powerOf(id);
        _vote(alice, id, 3, 1);

        uint256 epoch = voter.currentEpoch();
        assertEq(voter.votesOf(epoch, id, idA), power * 3 / 4);
        assertEq(voter.votesOf(epoch, id, idB), power / 4);
        assertEq(voter.poolVotes(epoch, idA), power * 3 / 4);
        assertEq(voter.totalVotes(epoch), voter.usedPower(epoch, id));
        assertEq(voter.votedPools(epoch, id).length, 2);
    }

    function test_vote_againReplacesEarlierVote() public {
        uint256 id = _lock(alice, 100 ether);
        _vote(alice, id, 1, 1);
        _voteOne(alice, id, idB);

        uint256 epoch = voter.currentEpoch();
        assertEq(voter.poolVotes(epoch, idA), 0);
        assertEq(voter.poolVotes(epoch, idB), ve.powerOf(id));
        assertEq(voter.totalVotes(epoch), ve.powerOf(id));
        assertEq(voter.votedPools(epoch, id).length, 1);
    }

    function test_vote_reset() public {
        uint256 id = _lock(alice, 100 ether);
        _vote(alice, id, 1, 1);
        vm.prank(alice);
        voter.reset(id);
        assertEq(voter.totalVotes(voter.currentEpoch()), 0);
        assertEq(voter.poolVotes(voter.currentEpoch(), idA), 0);
    }

    function test_vote_rejectsBadInput() public {
        uint256 id = _lock(alice, 100 ether);
        PoolId[] memory pools = new PoolId[](2);
        uint256[] memory weights = new uint256[](2);
        (pools[0], pools[1]) = (idA, idA);
        (weights[0], weights[1]) = (1, 1);

        vm.startPrank(alice);
        vm.expectRevert(Voter.BadVote.selector);
        voter.vote(id, pools, weights);

        pools[1] = PoolId.wrap(bytes32(uint256(1)));
        vm.expectRevert(Voter.UnknownPool.selector);
        voter.vote(id, pools, weights);

        pools[1] = idB;
        weights[1] = 0;
        vm.expectRevert(Voter.BadVote.selector);
        voter.vote(id, pools, weights);
        vm.expectRevert(Voter.BadVote.selector);
        voter.vote(id, new PoolId[](0), new uint256[](0));
        vm.stopPrank();

        weights[1] = 1;
        vm.prank(bob);
        vm.expectRevert(Voter.NotAuthorized.selector);
        voter.vote(id, pools, weights);
    }

    function test_vote_needsLivePower() public {
        vm.prank(alice);
        uint256 id = ve.createLock(100 ether, 1 weeks);
        vm.warp(START + 1 weeks);
        PoolId[] memory pools = new PoolId[](1);
        uint256[] memory weights = new uint256[](1);
        (pools[0], weights[0]) = (idA, 1);
        vm.prank(alice);
        vm.expectRevert(Voter.NoVotingPower.selector);
        voter.vote(id, pools, weights);
    }

    function test_vote_doesNotCarryOver() public {
        uint256 id = _lock(alice, 100 ether);
        _voteOne(alice, id, idA);
        vm.warp(START + WEEK);
        assertEq(voter.poolVotes(voter.currentEpoch(), idA), 0);
    }

    // ------------------------------------------------------------------
    // Rewards
    // ------------------------------------------------------------------

    function test_incentive_sharedByVotes() public {
        uint256 a = _lock(alice, 100 ether);
        uint256 b = _lock(bob, 300 ether);
        _voteOne(alice, a, idA);
        _voteOne(bob, b, idA);
        vm.prank(carol);
        voter.addIncentive(idA, address(token0), 400 ether);

        uint256 epoch = voter.currentEpoch();
        PoolId[] memory pools = _one(idA);
        vm.prank(alice);
        vm.expectRevert(Voter.EpochNotOver.selector);
        voter.claim(a, epoch, pools);

        vm.warp(START + WEEK);
        assertApproxEqAbs(voter.claimable(a, epoch, idA)[0].amount, 100 ether, 1);

        uint256 beforeA = token0.balanceOf(alice);
        uint256 beforeB = token0.balanceOf(bob);
        vm.prank(alice);
        voter.claim(a, epoch, pools);
        vm.prank(bob);
        voter.claim(b, epoch, pools);
        assertApproxEqAbs(token0.balanceOf(alice) - beforeA, 100 ether, 1);
        assertApproxEqAbs(token0.balanceOf(bob) - beforeB, 300 ether, 1);

        // A second claim pays nothing.
        vm.prank(alice);
        voter.claim(a, epoch, pools);
        assertApproxEqAbs(token0.balanceOf(alice) - beforeA, 100 ether, 1);
        assertEq(voter.claimable(a, epoch, idA)[0].amount, 0);
    }

    function test_incentive_onlyForThatPoolsVoters() public {
        uint256 a = _lock(alice, 100 ether);
        uint256 b = _lock(bob, 100 ether);
        _voteOne(alice, a, idA);
        _voteOne(bob, b, idB);
        vm.prank(carol);
        voter.addIncentive(idA, address(token0), 50 ether);
        uint256 epoch = voter.currentEpoch();
        vm.warp(START + WEEK);

        uint256 before = token0.balanceOf(bob);
        vm.prank(bob);
        voter.claim(b, epoch, _one(idA));
        assertEq(token0.balanceOf(bob), before);
        assertEq(voter.claimable(a, epoch, idA)[0].amount, 50 ether);
    }

    function test_incentive_rejectsUnlistedTokenAndPool() public {
        vm.startPrank(carol);
        vm.expectRevert(Voter.TokenNotAllowed.selector);
        voter.addIncentive(idA, address(token1), 1 ether);
        vm.expectRevert(Voter.UnknownPool.selector);
        voter.addIncentive(PoolId.wrap(bytes32(uint256(1))), address(token0), 1 ether);
        vm.expectRevert(Voter.ZeroAmount.selector);
        voter.addIncentive(idA, address(token0), 0);
        vm.stopPrank();

        vm.prank(carol);
        vm.expectRevert();
        voter.setIncentiveToken(address(token1), true);
    }

    function test_fees_fromStakedLiquidityReachVoters() public {
        // Carol provides staked liquidity, so the swap fee is set aside for voters.
        vm.prank(carol);
        hook.deposit(key, -600, 600, 100 ether, type(uint256).max, type(uint256).max, block.timestamp, true);
        swap(key, true, -1 ether, ZERO_BYTES);
        hook.settle(key, -600, 600, carol);

        uint256 a = _lock(alice, 100 ether);
        _voteOne(alice, a, idA);
        (uint256 amount0,) = voter.collectFees(key);
        assertApproxEqAbs(amount0, 3e15, 2, "0.30% of 1 token");

        uint256 epoch = voter.currentEpoch();
        assertEq(voter.rewardsOf(epoch, idA)[0].token, address(token0));
        vm.warp(START + WEEK);
        uint256 before = token0.balanceOf(alice);
        vm.prank(alice);
        voter.claim(a, epoch, _one(idA));
        assertEq(token0.balanceOf(alice) - before, amount0);
    }

    function test_collectFees_rejectsForeignHook() public {
        PoolKey memory fake = key;
        fake.hooks = IHooks(address(0xdead));
        vm.expectRevert(Voter.UnknownPool.selector);
        voter.collectFees(fake);
    }

    function test_rollover_movesUnvotedRewardsForward() public {
        vm.prank(carol);
        voter.addIncentive(idA, address(token0), 10 ether);
        uint256 epoch = voter.currentEpoch();

        vm.expectRevert(Voter.EpochNotOver.selector);
        voter.rollover(epoch, idA);

        vm.warp(START + WEEK);
        voter.rollover(epoch, idA);
        assertEq(voter.rewards(epoch, idA, address(token0)), 0);
        assertEq(voter.rewards(epoch + 1, idA, address(token0)), 10 ether);

        // The next epoch's voter receives it.
        uint256 a = _lock(alice, 100 ether);
        _voteOne(alice, a, idA);
        vm.warp(START + 2 * WEEK);
        uint256 before = token0.balanceOf(alice);
        vm.prank(alice);
        voter.claim(a, epoch + 1, _one(idA));
        assertEq(token0.balanceOf(alice) - before, 10 ether);
    }

    function test_rollover_refusedWhenPoolHadVotes() public {
        uint256 a = _lock(alice, 100 ether);
        _voteOne(alice, a, idA);
        vm.prank(carol);
        voter.addIncentive(idA, address(token0), 10 ether);
        uint256 epoch = voter.currentEpoch();
        vm.warp(START + WEEK);
        vm.expectRevert(Voter.PoolHadVotes.selector);
        voter.rollover(epoch, idA);
    }

    function test_claim_followsTheNft() public {
        uint256 a = _lock(alice, 100 ether);
        _voteOne(alice, a, idA);
        vm.prank(carol);
        voter.addIncentive(idA, address(token0), 10 ether);
        uint256 epoch = voter.currentEpoch();
        vm.warp(START + WEEK);

        vm.prank(alice);
        ve.transferFrom(alice, bob, a);
        vm.prank(alice);
        vm.expectRevert(Voter.NotAuthorized.selector);
        voter.claim(a, epoch, _one(idA));

        uint256 before = token0.balanceOf(bob);
        vm.prank(bob);
        voter.claim(a, epoch, _one(idA));
        assertEq(token0.balanceOf(bob) - before, 10 ether);
    }

    /// Whatever the locks, weights and reward size, claims never pay out more than was put in.
    function testFuzz_claimsNeverExceedRewards(uint96 lockA, uint96 lockB, uint8 weightA, uint8 weightB, uint96 reward)
        public
    {
        uint256 a = _lock(alice, bound(lockA, 1e15, 1_000_000 ether));
        uint256 b = _lock(bob, bound(lockB, 1e15, 1_000_000 ether));
        _vote(alice, a, bound(weightA, 1, 100), bound(weightB, 1, 100));
        _voteOne(bob, b, idA);
        uint256 amount = bound(reward, 1, 1e27);
        vm.startPrank(carol);
        voter.addIncentive(idA, address(token0), amount);
        voter.addIncentive(idB, address(token0), amount);
        vm.stopPrank();

        uint256 epoch = voter.currentEpoch();
        vm.warp(START + WEEK);
        PoolId[] memory pools = new PoolId[](2);
        (pools[0], pools[1]) = (idA, idB);
        uint256 held = token0.balanceOf(address(voter));
        vm.prank(alice);
        voter.claim(a, epoch, pools);
        vm.prank(bob);
        voter.claim(b, epoch, pools);

        uint256 paid = held - token0.balanceOf(address(voter));
        assertLe(paid, 2 * amount);
        assertApproxEqAbs(paid, 2 * amount, 2, "only rounding dust is left behind");
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------
    // Permanent locks
    // ------------------------------------------------------------------

    function test_permanent_keepsFullPowerAndNeverExpires() public {
        uint256 id = _lock(alice, 100 ether);
        assertLt(ve.powerOf(id), 51 ether);

        vm.prank(bob);
        vm.expectRevert(VotingEscrow.NotOwner.selector);
        ve.lockPermanent(id);
        vm.prank(alice);
        ve.lockPermanent(id);
        assertEq(ve.powerOf(id), 100 ether);
        (, uint64 end) = ve.locks(id);
        assertEq(end, ve.PERMANENT());

        vm.warp(START + 300 weeks);
        assertEq(ve.powerOf(id), 100 ether);
        vm.startPrank(alice);
        vm.expectRevert(VotingEscrow.LockNotExpired.selector);
        ve.withdraw(id);
        vm.expectRevert(VotingEscrow.AlreadyPermanent.selector);
        ve.lockPermanent(id);
        vm.expectRevert(VotingEscrow.BadDuration.selector);
        ve.extendLock(id, 104 weeks);
        // It can still be added to, and voted with.
        ve.increaseAmount(id, 50 ether);
        vm.stopPrank();
        assertEq(ve.powerOf(id), 150 ether);
        _voteOne(alice, id, idA);
        assertEq(voter.usedPower(voter.currentEpoch(), id), 150 ether);
    }

    function test_permanent_canBeUndoneIntoATwoYearLock() public {
        uint256 id = _lock(alice, 100 ether);
        vm.startPrank(alice);
        vm.expectRevert(VotingEscrow.NotPermanent.selector);
        ve.unlockPermanent(id);
        ve.lockPermanent(id);
        vm.warp(START + 10 weeks);
        ve.unlockPermanent(id);
        vm.stopPrank();

        (, uint64 end) = ve.locks(id);
        assertEq(end, Epochs.start(block.timestamp + 104 weeks));
        assertApproxEqRel(ve.powerOf(id), 100 ether, 0.01e18);
        vm.warp(end);
        assertEq(ve.powerOf(id), 0);
        vm.prank(alice);
        ve.withdraw(id);
        assertEq(gov.balanceOf(alice), 1_000_000 ether);
    }

    function test_permanent_expiredLockCanBeRelockedButEmptyOneCannot() public {
        uint256 id = _lock(alice, 100 ether);
        vm.warp(START + 60 weeks);
        vm.startPrank(alice);
        ve.lockPermanent(id);
        assertEq(ve.powerOf(id), 100 ether);
        ve.unlockPermanent(id);
        vm.warp(block.timestamp + 105 weeks);
        ve.withdraw(id);
        vm.expectRevert(VotingEscrow.NothingLocked.selector);
        ve.lockPermanent(id);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Merging and splitting
    // ------------------------------------------------------------------

    function test_merge_movesEverythingAndKeepsTheLaterEnd() public {
        vm.startPrank(alice);
        uint256 a = ve.createLock(100 ether, 20 weeks);
        uint256 b = ve.createLock(300 ether, 80 weeks);
        (, uint64 endB) = ve.locks(b);
        ve.merge(a, b);
        vm.stopPrank();

        (uint128 amountA, uint64 endA) = ve.locks(a);
        (uint128 amountB, uint64 endAfter) = ve.locks(b);
        assertEq(amountA, 0);
        assertEq(endA, 0);
        assertEq(amountB, 400 ether);
        assertEq(endAfter, endB);
        assertEq(ve.powerOf(a), 0);
        assertEq(ve.totalLocked(), 400 ether);
        assertEq(gov.balanceOf(address(ve)), 400 ether);
        // The emptied veNFT stays with its owner.
        assertEq(ve.ownerOf(a), alice);

        // The other way round the shorter lock takes the longer one's end.
        vm.startPrank(alice);
        uint256 c = ve.createLock(50 ether, 4 weeks);
        ve.merge(b, c);
        vm.stopPrank();
        (uint128 amountC, uint64 endC) = ve.locks(c);
        assertEq(amountC, 450 ether);
        assertEq(endC, endB);
    }

    function test_merge_intoOrFromAPermanentLockIsPermanent() public {
        vm.startPrank(alice);
        uint256 a = ve.createLock(100 ether, 20 weeks);
        uint256 b = ve.createLock(300 ether, 80 weeks);
        ve.lockPermanent(a);
        ve.merge(a, b);
        vm.stopPrank();
        assertEq(ve.powerOf(b), 400 ether);
        (, uint64 end) = ve.locks(b);
        assertEq(end, ve.PERMANENT());
    }

    function test_merge_guards() public {
        uint256 a = _lock(alice, 100 ether);
        uint256 a2 = _lock(alice, 100 ether);
        uint256 b = _lock(bob, 100 ether);

        vm.startPrank(alice);
        vm.expectRevert(VotingEscrow.SameLock.selector);
        ve.merge(a, a);
        // Neither someone else's lock into mine, nor mine into theirs.
        vm.expectRevert(VotingEscrow.NotOwner.selector);
        ve.merge(b, a);
        vm.expectRevert(VotingEscrow.NotOwner.selector);
        ve.merge(a, b);
        vm.stopPrank();

        // An expired lock can be merged into a live one, but nothing into an expired one.
        vm.warp(START + 30 weeks);
        uint256 fresh = _lock(alice, 10 ether);
        vm.warp(START + 53 weeks);
        vm.startPrank(alice);
        vm.expectRevert(VotingEscrow.LockExpired.selector);
        ve.merge(fresh, a);
        ve.merge(a, fresh);
        (uint128 amount,) = ve.locks(fresh);
        assertEq(amount, 110 ether);
        // Nothing left in it to merge again.
        vm.expectRevert(VotingEscrow.NothingLocked.selector);
        ve.merge(a, fresh);
        vm.stopPrank();
        a2;
    }

    function test_merge_aLockThatVotedCannotVoteAgainThroughAnother() public {
        uint256 a = _lock(alice, 100 ether);
        uint256 a2 = _lock(alice, 100 ether);
        _voteOne(alice, a, idA);
        uint256 epoch = voter.currentEpoch();
        uint256 total = voter.totalVotes(epoch);

        vm.startPrank(alice);
        vm.expectRevert(VotingEscrow.VotedThisEpoch.selector);
        ve.merge(a, a2);
        // The other direction is fine: the lock that receives keeps its own vote.
        ve.merge(a2, a);
        vm.stopPrank();
        assertEq(voter.totalVotes(epoch), total);

        // After withdrawing the vote, or in the next epoch, it can go.
        uint256 a3 = _lock(alice, 100 ether);
        vm.startPrank(alice);
        voter.reset(a);
        ve.merge(a, a3);
        vm.stopPrank();
        _voteOne(alice, a3, idA);
        // All of Alice's power, counted once.
        assertEq(voter.totalVotes(epoch), ve.powerOf(a3));
    }

    function test_split_makesANewLockWithTheSameEnd() public {
        uint256 a = _lock(alice, 100 ether);
        uint256 powerBefore = ve.powerOf(a);
        vm.prank(alice);
        uint256 b = ve.split(a, 30 ether);

        (uint128 amountA, uint64 endA) = ve.locks(a);
        (uint128 amountB, uint64 endB) = ve.locks(b);
        assertEq(amountA, 70 ether);
        assertEq(amountB, 30 ether);
        assertEq(endA, endB);
        assertEq(ve.ownerOf(b), alice);
        assertApproxEqAbs(ve.powerOf(a) + ve.powerOf(b), powerBefore, 1);
        assertEq(ve.totalLocked(), 100 ether);
        assertEq(ve.locksOf(alice).length, 2);

        // A split part can be given away, and comes out for its new owner at the end.
        vm.prank(alice);
        ve.transferFrom(alice, bob, b);
        vm.warp(endB);
        vm.prank(bob);
        ve.withdraw(b);
        assertEq(gov.balanceOf(bob), 1_000_000 ether + 30 ether);
    }

    function test_split_guards() public {
        uint256 a = _lock(alice, 100 ether);
        vm.prank(bob);
        vm.expectRevert(VotingEscrow.NotOwner.selector);
        ve.split(a, 10 ether);

        vm.startPrank(alice);
        vm.expectRevert(VotingEscrow.ZeroAmount.selector);
        ve.split(a, 0);
        vm.expectRevert(VotingEscrow.ZeroAmount.selector);
        ve.split(a, 100 ether);
        vm.stopPrank();

        _voteOne(alice, a, idA);
        vm.prank(alice);
        vm.expectRevert(VotingEscrow.VotedThisEpoch.selector);
        ve.split(a, 10 ether);

        vm.warp(START + 53 weeks);
        vm.prank(alice);
        vm.expectRevert(VotingEscrow.LockExpired.selector);
        ve.split(a, 10 ether);
    }

    function test_split_aPermanentLockStaysPermanent() public {
        uint256 a = _lock(alice, 100 ether);
        vm.startPrank(alice);
        ve.lockPermanent(a);
        uint256 b = ve.split(a, 40 ether);
        vm.stopPrank();
        assertEq(ve.powerOf(a), 60 ether);
        assertEq(ve.powerOf(b), 40 ether);
    }

    function test_mergeAndSplit_needTheVoterToBeNamed() public {
        VotingEscrow fresh = new VotingEscrow(IERC20(address(gov)));
        vm.startPrank(alice);
        gov.approve(address(fresh), type(uint256).max);
        uint256 a = fresh.createLock(100 ether, 52 weeks);
        uint256 b = fresh.createLock(100 ether, 52 weeks);
        vm.expectRevert(VotingEscrow.VoterNotSet.selector);
        fresh.merge(a, b);
        vm.expectRevert(VotingEscrow.VoterNotSet.selector);
        fresh.split(a, 1 ether);
        // Only the deployer names it, and only once.
        vm.expectRevert(VotingEscrow.NotDeployer.selector);
        fresh.setVoter(IVoteLedger(address(voter)));
        vm.stopPrank();

        fresh.setVoter(IVoteLedger(address(voter)));
        vm.expectRevert(VotingEscrow.VoterAlreadySet.selector);
        fresh.setVoter(IVoteLedger(address(voter)));
        vm.prank(alice);
        fresh.merge(a, b);
    }

    function test_merge_pastRewardsStayWithTheEmptiedLock() public {
        uint256 a = _lock(alice, 100 ether);
        uint256 a2 = _lock(alice, 100 ether);
        _voteOne(alice, a, idA);
        vm.prank(carol);
        voter.addIncentive(idA, address(token0), 50 ether);
        uint256 epoch = voter.currentEpoch();

        vm.warp(START + WEEK);
        vm.prank(alice);
        ve.merge(a, a2);
        uint256 before = token0.balanceOf(alice);
        vm.prank(alice);
        voter.claim(a, epoch, _one(idA));
        assertApproxEqAbs(token0.balanceOf(alice) - before, 50 ether, 1);
    }

    function testFuzz_mergeAndSplit_keepPowerAndTokens(uint96 x, uint96 y, uint96 part, bool permanent) public {
        x = uint96(bound(x, 2, 400_000 ether));
        y = uint96(bound(y, 1, 400_000 ether));
        part = uint96(bound(part, 1, x - 1));
        vm.startPrank(alice);
        uint256 a = ve.createLock(x, 52 weeks);
        uint256 b = ve.createLock(y, 52 weeks);
        if (permanent) {
            ve.lockPermanent(a);
            ve.lockPermanent(b);
        }
        uint256 power = ve.powerOf(a) + ve.powerOf(b);

        uint256 c = ve.split(a, part);
        assertLe(ve.powerOf(a) + ve.powerOf(b) + ve.powerOf(c), power);
        ve.merge(c, b);
        ve.merge(a, b);
        vm.stopPrank();
        // Exactly the power of one lock holding both amounts: two locks round down twice, one
        // rounds down once, so it may be a wei more than the two were, never more than that.
        (, uint64 end) = ve.locks(b);
        uint256 whole = permanent ? uint256(x) + y : (uint256(x) + y) * (end - block.timestamp) / ve.MAX_LOCK();
        assertEq(ve.powerOf(b), whole);
        assertLe(ve.powerOf(b), power + 1);
        (uint128 amount,) = ve.locks(b);
        assertEq(amount, uint256(x) + y);
        assertEq(ve.totalLocked(), uint256(x) + y);
        assertEq(gov.balanceOf(address(ve)), uint256(x) + y);
    }

    // ------------------------------------------------------------------
    // Claiming several epochs at once
    // ------------------------------------------------------------------

    function test_claimMany_paysSeveralEpochsInOneCall() public {
        uint256 a = _lock(alice, 100 ether);
        uint256 first = voter.currentEpoch();
        _vote(alice, a, 1, 1);
        vm.startPrank(carol);
        voter.addIncentive(idA, address(token0), 10 ether);
        voter.addIncentive(idB, address(token0), 20 ether);
        vm.stopPrank();

        vm.warp(START + WEEK);
        _voteOne(alice, a, idA);
        vm.prank(carol);
        voter.addIncentive(idA, address(token0), 40 ether);

        uint256[] memory epochs = new uint256[](2);
        PoolId[][] memory pools = new PoolId[][](2);
        (epochs[0], epochs[1]) = (first, first + 1);
        pools[0] = new PoolId[](2);
        (pools[0][0], pools[0][1]) = (idA, idB);
        pools[1] = _one(idA);

        // Not while one of them is still running.
        vm.prank(alice);
        vm.expectRevert(Voter.EpochNotOver.selector);
        voter.claimMany(a, epochs, pools);

        vm.warp(START + 2 * WEEK);
        vm.prank(bob);
        vm.expectRevert(Voter.NotAuthorized.selector);
        voter.claimMany(a, epochs, pools);

        uint256 before = token0.balanceOf(alice);
        vm.prank(alice);
        voter.claimMany(a, epochs, pools);
        assertApproxEqAbs(token0.balanceOf(alice) - before, 70 ether, 3);
        // Nothing twice, by either function.
        vm.startPrank(alice);
        voter.claimMany(a, epochs, pools);
        voter.claim(a, first, pools[0]);
        vm.stopPrank();
        assertApproxEqAbs(token0.balanceOf(alice) - before, 70 ether, 3);

        vm.prank(alice);
        vm.expectRevert(Voter.BadVote.selector);
        voter.claimMany(a, epochs, new PoolId[][](1));
    }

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

    function _lock(address user, uint256 amount) internal returns (uint256 id) {
        vm.prank(user);
        id = ve.createLock(amount, 52 weeks);
    }

    function _one(PoolId pool) internal pure returns (PoolId[] memory pools) {
        pools = new PoolId[](1);
        pools[0] = pool;
    }

    function _voteOne(address user, uint256 id, PoolId pool) internal {
        uint256[] memory weights = new uint256[](1);
        weights[0] = 1;
        vm.prank(user);
        voter.vote(id, _one(pool), weights);
    }

    function _vote(address user, uint256 id, uint256 weightA, uint256 weightB) internal {
        PoolId[] memory pools = new PoolId[](2);
        uint256[] memory weights = new uint256[](2);
        (pools[0], pools[1]) = (idA, idB);
        (weights[0], weights[1]) = (weightA, weightB);
        vm.prank(user);
        voter.vote(id, pools, weights);
    }

    // ------------------------------------------------------------------
    // Which pools may be voted for
    // ------------------------------------------------------------------

    function _allow(PoolId pool, bool allowed) internal {
        PoolId[] memory list = new PoolId[](1);
        list[0] = pool;
        voter.setVotable(list, allowed);
    }

    function test_votable_aPoolThatIsNotAllowedGetsNoVotesOrIncentives() public {
        _allow(idB, false);
        vm.prank(alice);
        uint256 id = ve.createLock(100 ether, 104 weeks);

        PoolId[] memory pools = new PoolId[](2);
        (pools[0], pools[1]) = (idA, idB);
        uint256[] memory weights = new uint256[](2);
        (weights[0], weights[1]) = (1, 1);
        vm.expectRevert(abi.encodeWithSelector(Voter.PoolNotVotable.selector, idB));
        vm.prank(alice);
        voter.vote(id, pools, weights);

        vm.expectRevert(abi.encodeWithSelector(Voter.PoolNotVotable.selector, idB));
        vm.prank(alice);
        voter.addIncentive(idB, address(token0), 1 ether);

        // The allowed pool is unaffected, and the other one works again once it is allowed.
        PoolId[] memory one = new PoolId[](1);
        one[0] = idA;
        uint256[] memory all = new uint256[](1);
        all[0] = 1;
        vm.prank(alice);
        voter.vote(id, one, all);
        assertEq(voter.poolVotes(voter.currentEpoch(), idA), ve.powerOf(id));

        _allow(idB, true);
        vm.prank(alice);
        voter.vote(id, pools, weights);
        assertGt(voter.poolVotes(voter.currentEpoch(), idB), 0);
    }

    function test_votable_stoppingAPoolKeepsVotesAlreadyCast() public {
        vm.prank(alice);
        uint256 id = ve.createLock(100 ether, 104 weeks);
        PoolId[] memory pools = new PoolId[](1);
        pools[0] = idB;
        uint256[] memory weights = new uint256[](1);
        weights[0] = 1;
        vm.prank(alice);
        voter.vote(id, pools, weights);
        uint256 epoch = voter.currentEpoch();
        uint256 cast = voter.poolVotes(epoch, idB);
        assertGt(cast, 0);

        _allow(idB, false);
        assertEq(voter.poolVotes(epoch, idB), cast, "this epoch's votes stand");
        // The voter can still take the vote back, and cannot cast it again.
        vm.prank(alice);
        voter.reset(id);
        assertEq(voter.poolVotes(epoch, idB), 0);
        vm.expectRevert(abi.encodeWithSelector(Voter.PoolNotVotable.selector, idB));
        vm.prank(alice);
        voter.vote(id, pools, weights);
    }

    function test_votable_onlyTheAdminDecides() public {
        PoolId[] memory list = new PoolId[](1);
        list[0] = idA;
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, alice));
        vm.prank(alice);
        voter.setVotable(list, false);
        assertTrue(voter.isVotable(idA));
    }

    function test_votable_aNewVoterAllowsNothing() public {
        Voter fresh = new Voter(ve, hook, address(authority));
        assertFalse(fresh.isVotable(idA));
        assertFalse(fresh.isVotable(idB));
    }
}
