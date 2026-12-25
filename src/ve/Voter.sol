// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {DynamicFeeHook} from "../DynamicFeeHook.sol";
import {LiquidityHook} from "../LiquidityHook.sol";
import {VotingEscrow} from "./VotingEscrow.sol";
import {Epochs} from "./Epochs.sol";

/// @notice Weekly voting by veNFTs, and the rewards voters earn for it.
///
/// Each epoch a veNFT splits its voting power across pools. Everything that reaches a pool's
/// reward pot during that epoch (the swap fees the hook set aside for voters, plus incentives
/// anyone posts) is shared among that epoch's voters for the pool, in proportion to their votes,
/// and becomes claimable once the epoch has ended. Votes do not carry over: vote again each epoch.
///
/// The per-pool vote totals recorded here also decide how the Gauge splits each week's emission.
/// The admin's powers are two allowlists: which tokens may be posted as incentives, and which
/// pools may be voted for. The second matters because anyone can open a pool for any token: without
/// it, a holder could vote the week's emission into a pool of a token they made themselves.
/// No admin can touch rewards.
contract Voter is AccessManaged, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    uint256 public constant MAX_POOLS_PER_VOTE = 10;
    uint256 public constant MAX_REWARD_TOKENS = 8;

    struct Reward {
        address token;
        uint256 amount;
    }

    VotingEscrow public immutable ve;
    LiquidityHook public immutable hook;

    mapping(address token => bool) public isIncentiveToken;
    /// Pools that may be voted for and given incentives.
    mapping(PoolId => bool) public isVotable;

    mapping(uint256 epoch => uint256) public totalVotes;
    mapping(uint256 epoch => mapping(PoolId => uint256)) public poolVotes;
    mapping(uint256 epoch => mapping(uint256 tokenId => mapping(PoolId => uint256))) public votesOf;
    mapping(uint256 epoch => mapping(uint256 tokenId => uint256)) public usedPower;
    mapping(uint256 epoch => mapping(uint256 tokenId => PoolId[])) private _votedPools;

    mapping(uint256 epoch => mapping(PoolId => mapping(address token => uint256))) public rewards;
    mapping(uint256 epoch => mapping(PoolId => address[])) private _rewardTokens;
    mapping(uint256 epoch => mapping(PoolId => mapping(address token => bool))) private _listed;
    mapping(uint256 epoch => mapping(uint256 tokenId => mapping(PoolId => mapping(address token => bool)))) public
        claimed;

    event Voted(uint256 indexed epoch, uint256 indexed tokenId, PoolId[] pools, uint256[] votes);
    event VoteReset(uint256 indexed epoch, uint256 indexed tokenId);
    event RewardAdded(uint256 indexed epoch, PoolId indexed pool, address indexed token, uint256 amount, bool fees);
    event RewardClaimed(
        uint256 indexed epoch, uint256 indexed tokenId, PoolId indexed pool, address token, address to, uint256 amount
    );
    event RewardRolledOver(uint256 indexed fromEpoch, PoolId indexed pool, address indexed token, uint256 amount);
    event IncentiveTokenSet(address indexed token, bool allowed);
    event PoolVotableSet(PoolId indexed pool, bool allowed);

    error NotAuthorized();
    error BadVote();
    error NoVotingPower();
    error UnknownPool();
    error PoolNotVotable(PoolId pool);
    error TokenNotAllowed();
    error ZeroAmount();
    error EpochNotOver();
    error PoolHadVotes();
    error TooManyRewardTokens();

    constructor(VotingEscrow _ve, LiquidityHook _hook, address authority) AccessManaged(authority) {
        ve = _ve;
        hook = _hook;
    }

    // ------------------------------------------------------------------
    // Voting
    // ------------------------------------------------------------------

    function currentEpoch() public view returns (uint256) {
        return Epochs.index(block.timestamp);
    }

    function epochEnd() external view returns (uint256) {
        return Epochs.start(block.timestamp) + Epochs.WEEK;
    }

    /// @notice Split the veNFT's current voting power across `pools` in proportion to `weights`.
    /// Voting again in the same epoch replaces the earlier vote.
    function vote(uint256 tokenId, PoolId[] calldata pools, uint256[] calldata weights) external nonReentrant {
        _authorize(tokenId);
        uint256 count = pools.length;
        if (count == 0 || count != weights.length || count > MAX_POOLS_PER_VOTE) revert BadVote();

        uint256 epoch = currentEpoch();
        _reset(epoch, tokenId);

        uint256 power = ve.powerOf(tokenId);
        if (power == 0) revert NoVotingPower();
        uint256 weightSum;
        for (uint256 i; i < count; ++i) weightSum += weights[i];
        if (weightSum == 0) revert BadVote();

        uint256[] memory votes = new uint256[](count);
        uint256 used;
        for (uint256 i; i < count; ++i) {
            PoolId pool = pools[i];
            if (hook.modelOf(pool) == DynamicFeeHook.FeeModel.None) revert UnknownPool();
            if (!isVotable[pool]) revert PoolNotVotable(pool);
            uint256 amount = power * weights[i] / weightSum;
            // A zero share, or the same pool listed twice, is a mistake in the caller's input.
            if (amount == 0 || votesOf[epoch][tokenId][pool] != 0) revert BadVote();
            votesOf[epoch][tokenId][pool] = amount;
            poolVotes[epoch][pool] += amount;
            _votedPools[epoch][tokenId].push(pool);
            votes[i] = amount;
            used += amount;
        }
        totalVotes[epoch] += used;
        usedPower[epoch][tokenId] = used;
        emit Voted(epoch, tokenId, pools, votes);
    }

    /// @notice Withdraw this epoch's vote.
    function reset(uint256 tokenId) external nonReentrant {
        _authorize(tokenId);
        uint256 epoch = currentEpoch();
        _reset(epoch, tokenId);
        emit VoteReset(epoch, tokenId);
    }

    // ------------------------------------------------------------------
    // Rewards in
    // ------------------------------------------------------------------

    /// @notice Post an incentive for this epoch's voters of `pool`.
    function addIncentive(PoolId pool, address token, uint256 amount) external nonReentrant {
        if (!isIncentiveToken[token]) revert TokenNotAllowed();
        if (hook.modelOf(pool) == DynamicFeeHook.FeeModel.None) revert UnknownPool();
        if (!isVotable[pool]) revert PoolNotVotable(pool);
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();
        _credit(currentEpoch(), pool, token, received, false);
    }

    /// @notice Pull the swap fees the hook has set aside for voters into this epoch's pot for the pool.
    /// Anyone can call it.
    function collectFees(PoolKey calldata key) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        if (address(key.hooks) != address(hook)) revert UnknownPool();
        PoolId pool = key.toId();
        address token0 = Currency.unwrap(key.currency0);
        address token1 = Currency.unwrap(key.currency1);
        uint256 before0 = IERC20(token0).balanceOf(address(this));
        uint256 before1 = IERC20(token1).balanceOf(address(this));
        hook.sweepVoterFees(key, address(this));
        amount0 = IERC20(token0).balanceOf(address(this)) - before0;
        amount1 = IERC20(token1).balanceOf(address(this)) - before1;
        uint256 epoch = currentEpoch();
        if (amount0 > 0) _credit(epoch, pool, token0, amount0, true);
        if (amount1 > 0) _credit(epoch, pool, token1, amount1, true);
    }

    /// @notice Move a finished epoch's rewards for a pool nobody voted on into the current epoch,
    /// so they are not stranded. Anyone can call it.
    function rollover(uint256 epoch, PoolId pool) external nonReentrant {
        uint256 current = currentEpoch();
        if (epoch >= current) revert EpochNotOver();
        if (poolVotes[epoch][pool] != 0) revert PoolHadVotes();
        address[] storage tokens = _rewardTokens[epoch][pool];
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i];
            uint256 amount = rewards[epoch][pool][token];
            if (amount == 0) continue;
            rewards[epoch][pool][token] = 0;
            _credit(current, pool, token, amount, false);
            emit RewardRolledOver(epoch, pool, token, amount);
        }
    }

    // ------------------------------------------------------------------
    // Rewards out
    // ------------------------------------------------------------------

    /// @notice Claim a veNFT's share of a finished epoch's rewards for `pools`. Paid to the veNFT's owner.
    function claim(uint256 tokenId, uint256 epoch, PoolId[] calldata pools) external nonReentrant {
        _authorize(tokenId);
        if (epoch >= currentEpoch()) revert EpochNotOver();
        _claim(tokenId, epoch, pools, ve.ownerOf(tokenId));
    }

    function _claim(uint256 tokenId, uint256 epoch, PoolId[] calldata pools, address to) private {
        for (uint256 i; i < pools.length; ++i) {
            PoolId pool = pools[i];
            uint256 votes = votesOf[epoch][tokenId][pool];
            if (votes == 0) continue;
            uint256 total = poolVotes[epoch][pool];
            address[] storage tokens = _rewardTokens[epoch][pool];
            for (uint256 j; j < tokens.length; ++j) {
                address token = tokens[j];
                if (claimed[epoch][tokenId][pool][token]) continue;
                claimed[epoch][tokenId][pool][token] = true;
                uint256 amount = rewards[epoch][pool][token] * votes / total;
                if (amount == 0) continue;
                IERC20(token).safeTransfer(to, amount);
                emit RewardClaimed(epoch, tokenId, pool, token, to, amount);
            }
        }
    }

    /// @notice Claim a veNFT's rewards for several finished epochs in one call: `pools[i]` are
    /// the pools to claim for in `epochs[i]`.
    function claimMany(uint256 tokenId, uint256[] calldata epochs, PoolId[][] calldata pools) external nonReentrant {
        _authorize(tokenId);
        if (epochs.length != pools.length) revert BadVote();
        address to = ve.ownerOf(tokenId);
        uint256 current = currentEpoch();
        for (uint256 i; i < epochs.length; ++i) {
            if (epochs[i] >= current) revert EpochNotOver();
            _claim(tokenId, epochs[i], pools[i], to);
        }
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------

    /// @notice Allows or stops voting for `pools`. Stopping does not undo votes already cast this
    /// epoch: those stand until the epoch ends, and the pool gets its share one last time.
    function setVotable(PoolId[] calldata pools, bool allowed) external restricted {
        for (uint256 i; i < pools.length; ++i) {
            isVotable[pools[i]] = allowed;
            emit PoolVotableSet(pools[i], allowed);
        }
    }

    function setIncentiveToken(address token, bool allowed) external restricted {
        isIncentiveToken[token] = allowed;
        emit IncentiveTokenSet(token, allowed);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function rewardsOf(uint256 epoch, PoolId pool) external view returns (Reward[] memory list) {
        address[] storage tokens = _rewardTokens[epoch][pool];
        list = new Reward[](tokens.length);
        for (uint256 i; i < tokens.length; ++i) list[i] = Reward(tokens[i], rewards[epoch][pool][tokens[i]]);
    }

    /// @notice What `claim` would pay this veNFT for one pool. During the running epoch it is an
    /// estimate that moves as votes and rewards come in.
    function claimable(uint256 tokenId, uint256 epoch, PoolId pool) external view returns (Reward[] memory list) {
        address[] storage tokens = _rewardTokens[epoch][pool];
        list = new Reward[](tokens.length);
        uint256 votes = votesOf[epoch][tokenId][pool];
        uint256 total = poolVotes[epoch][pool];
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i];
            uint256 amount =
                votes == 0 || claimed[epoch][tokenId][pool][token] ? 0 : rewards[epoch][pool][token] * votes / total;
            list[i] = Reward(token, amount);
        }
    }

    function votedPools(uint256 epoch, uint256 tokenId) external view returns (PoolId[] memory) {
        return _votedPools[epoch][tokenId];
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _authorize(uint256 tokenId) private view {
        if (!ve.isApprovedOrOwner(msg.sender, tokenId)) revert NotAuthorized();
    }

    function _reset(uint256 epoch, uint256 tokenId) private {
        PoolId[] storage pools = _votedPools[epoch][tokenId];
        uint256 count = pools.length;
        if (count == 0) return;
        for (uint256 i; i < count; ++i) {
            PoolId pool = pools[i];
            poolVotes[epoch][pool] -= votesOf[epoch][tokenId][pool];
            delete votesOf[epoch][tokenId][pool];
        }
        totalVotes[epoch] -= usedPower[epoch][tokenId];
        delete usedPower[epoch][tokenId];
        delete _votedPools[epoch][tokenId];
    }

    function _credit(uint256 epoch, PoolId pool, address token, uint256 amount, bool fees) private {
        if (!_listed[epoch][pool][token]) {
            if (_rewardTokens[epoch][pool].length >= MAX_REWARD_TOKENS) revert TooManyRewardTokens();
            _listed[epoch][pool][token] = true;
            _rewardTokens[epoch][pool].push(token);
        }
        rewards[epoch][pool][token] += amount;
        emit RewardAdded(epoch, pool, token, amount, fees);
    }
}
