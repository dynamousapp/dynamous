// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickBitmap} from "@uniswap/v4-core/src/libraries/TickBitmap.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {LiquidityHook} from "../LiquidityHook.sol";
import {Voter} from "./Voter.sol";
import {Epochs} from "./Epochs.sol";
import {IStakeListener} from "./IStakeListener.sol";

/// @notice Pays the weekly emissions to staked liquidity that is in range.
///
/// Each epoch's emission is split between pools by the votes of the epoch before it. A pool's
/// share streams evenly until the end of the running epoch. Every second of the stream is divided
/// among the staked shares whose price range contains the pool's price at that moment; a staked
/// position earns nothing while the price is outside its range. Rewards that stream while no
/// staked share is in range are held back and added to the pool's next stream.
///
/// The hook reports every stake change and every swap here, so there is nothing to deposit:
/// staking in the hook is what earns. The bookkeeping follows Uniswap v3's: a running reward per
/// in-range share, and for each range boundary the part of it that accrued on the other side.
///
/// A large price move is followed a bounded number of boundaries at a time, so this contract can
/// be behind the pool's price for a while. Nothing is booked while it is: the time since the last
/// booking stays pending until the price has been followed all the way, and is then paid to the
/// shares that are really in range. If something happens first that would make that pending time
/// ambiguous (another swap, a stake being added, a new stream starting), its rewards are held
/// back for the pool's next stream instead of being paid to anyone. Scattering many small
/// positions to slow the following down can therefore delay rewards, never redirect them.
/// No admin can move the rewards held here.
contract Gauge is AccessManaged, ReentrancyGuard, IStakeListener {
    using SafeERC20 for IERC20;
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;
    using TickBitmap for mapping(int16 => uint256);

    /// Epochs of missed emissions one `distribute` call will catch up for a pool.
    uint256 public constant MAX_CATCH_UP = 26;
    /// Bitmap words and range boundaries one call will walk through to follow a price move. A
    /// bigger move is finished by later calls; `poke` does it on demand.
    uint256 public constant MAX_STEPS = 16;
    /// Before a swap the hook calls with a fixed gas allowance. Following then stops early when
    /// less gas than this is left, so that call always gets to finish its bookkeeping. Every
    /// other call follows its full `MAX_STEPS` and simply needs the gas for it: a limit that
    /// depended on the gas sent would let a gas estimate settle on a call that follows nothing.
    uint256 internal constant SWAP_GAS_RESERVE = 100_000;
    uint256 internal constant RATE_SCALE = 1e18;

    struct PoolState {
        uint256 totalStaked;
        /// Reward per in-range staked share so far, times 2^128.
        uint256 acc;
        /// Reward per second, times `RATE_SCALE`.
        uint256 rate;
        uint64 lastUpdate;
        uint64 periodFinish;
        /// Rewards that streamed while no staked share was in range.
        uint256 carry;
        /// The last epoch whose emission this pool has received.
        uint256 pulledEpoch;
        /// Staked shares whose range contains `tick`.
        uint256 activeStaked;
        /// The pool tick this contract has followed the price to.
        int24 tick;
        int24 tickSpacing;
        bool seen;
    }

    struct TickInfo {
        /// Staked shares that use this tick as a boundary.
        uint128 gross;
        /// Staked shares that come into range when the price rises through this tick.
        int128 net;
        /// The part of `acc` that accrued on the side of this tick the price is not on.
        uint256 outside;
    }

    struct Position {
        uint128 staked;
        uint256 snap;
        bool listed;
    }

    struct RangeRef {
        int24 tickLower;
        int24 tickUpper;
    }

    IERC20 public immutable token;
    Voter public immutable voter;
    LiquidityHook public immutable hook;
    IPoolManager public immutable manager;
    /// The epoch this contract was deployed in. Emissions start with the one after it.
    uint256 public immutable firstEpoch;

    mapping(uint256 epoch => uint256) public emission;
    uint256 public lastNotified;
    mapping(PoolId => PoolState) public pools;
    mapping(PoolId => mapping(int24 tick => TickInfo)) public ticks;
    mapping(PoolId => mapping(int16 => uint256)) private _bitmaps;
    mapping(bytes32 positionKey => Position) private _positions;
    mapping(PoolId => mapping(address owner => RangeRef[])) private _ranges;
    /// @notice Rewards already booked to an owner and not yet paid.
    mapping(PoolId => mapping(address owner => uint256)) public owed;

    event EmissionNotified(uint256 indexed epoch, uint256 amount);
    event Distributed(PoolId indexed pool, uint256 indexed epoch, uint256 amount, uint256 periodFinish);
    event StakeSynced(PoolId indexed pool, address indexed owner, int24 tickLower, int24 tickUpper, uint256 staked);
    /// Rewards held back for the pool's next stream because the price had not been followed yet.
    event HeldBack(PoolId indexed pool, uint256 amount);
    event RewardPaid(PoolId indexed pool, address indexed owner, address to, uint256 amount);

    error NotHook();
    error BadEpoch();

    constructor(IERC20 _token, Voter _voter, address authority) AccessManaged(authority) {
        token = _token;
        voter = _voter;
        hook = _voter.hook();
        manager = hook.poolManager();
        firstEpoch = Epochs.index(block.timestamp);
        lastNotified = firstEpoch;
    }

    // ------------------------------------------------------------------
    // Emissions in
    // ------------------------------------------------------------------

    /// @notice Record the emission for the running epoch. The minter sends the tokens first.
    function notifyEmission(uint256 epoch, uint256 amount) external restricted {
        if (epoch != Epochs.index(block.timestamp) || epoch <= lastNotified) revert BadEpoch();
        emission[epoch] = amount;
        lastNotified = epoch;
        emit EmissionNotified(epoch, amount);
    }

    /// @notice Start streaming each pool's share of the emissions it has not received yet.
    /// Anyone can call it; claiming does it for the pools being claimed.
    function distribute(PoolId[] calldata ids) external nonReentrant {
        for (uint256 i; i < ids.length; ++i) _distribute(ids[i], pools[ids[i]]);
    }

    // ------------------------------------------------------------------
    // Reports from the hook
    // ------------------------------------------------------------------

    /// @dev Kept free of anything that can revert, because the hook lets an unstake or a
    /// withdrawal go through even when this call fails.
    function onStakeChange(PoolId id, int24 tickSpacing, address owner, int24 tickLower, int24 tickUpper, uint128 staked)
        external
    {
        if (msg.sender != address(hook)) revert NotHook();
        _setStake(id, tickSpacing, owner, tickLower, tickUpper, staked);
    }

    /// @dev Books the rewards up to now against the pre-swap price. The next call, whoever makes
    /// it, sees the price the swap left behind and follows it before booking anything more.
    /// The price is about to move, so time that is still pending cannot be kept for later.
    function onSwap(PoolId id) external {
        if (msg.sender != address(hook)) revert NotHook();
        _checkpoint(id, pools[id], true, SWAP_GAS_RESERVE);
    }

    /// @notice Make this contract's record of a position match the hook's. Anyone can call it.
    /// It is the fallback for a stake made before the hook reported here, or a report that failed.
    function reconcile(PoolKey calldata key, int24 tickLower, int24 tickUpper, address owner) external nonReentrant {
        if (address(key.hooks) != address(hook)) revert NotHook();
        uint128 staked = hook.positionOf(owner, key, tickLower, tickUpper).staked;
        _setStake(key.toId(), key.tickSpacing, owner, tickLower, tickUpper, staked);
    }

    /// @notice Follow the pools' prices and book rewards up to now. Anyone can call it. A pool
    /// that is far behind needs several rounds; the same pool may be listed more than once.
    function poke(PoolId[] calldata ids) external nonReentrant {
        for (uint256 i; i < ids.length; ++i) _checkpoint(ids[i], pools[ids[i]], false, 0);
    }

    /// @notice How many steps of following this contract is behind a pool's price, counted up to
    /// `limit`. One call follows `MAX_STEPS` of them; while a pool is further behind than that,
    /// its rewards wait, and `poke` brings it up to date.
    function stepsBehind(PoolId id, uint256 limit) external view returns (uint256 steps) {
        PoolState storage pool = pools[id];
        (, int24 tick,,) = manager.getSlot0(id);
        int24 spacing = pool.tickSpacing;
        if (!pool.seen || spacing == 0) return 0;
        int24 at = pool.tick;
        bool down = tick < at;
        while (at != tick && steps < limit) {
            ++steps;
            (int24 next,) = _bitmaps[id].nextInitializedTickWithinOneWord(at, spacing, down);
            if (down ? next <= tick : next > tick) break;
            at = down ? next - 1 : next;
        }
    }

    // ------------------------------------------------------------------
    // Rewards out
    // ------------------------------------------------------------------

    /// @notice Pay the caller's rewards for `ids` to `to`.
    function claim(PoolId[] calldata ids, address to) external nonReentrant returns (uint256 amount) {
        for (uint256 i; i < ids.length; ++i) {
            PoolId id = ids[i];
            PoolState storage pool = pools[id];
            _distribute(id, pool);
            _checkpoint(id, pool, false, 0);
            RangeRef[] storage ranges = _ranges[id][msg.sender];
            for (uint256 j; j < ranges.length; ++j) {
                Position storage position = _positions[_key(id, msg.sender, ranges[j].tickLower, ranges[j].tickUpper)];
                if (position.staked == 0) continue;
                uint256 inside = _inside(id, ranges[j].tickLower, ranges[j].tickUpper, pool.tick, pool.acc, 0, pool.tick);
                _book(id, msg.sender, position, inside);
            }
            uint256 due = owed[id][msg.sender];
            if (due == 0) continue;
            owed[id][msg.sender] = 0;
            amount += due;
            emit RewardPaid(id, msg.sender, to, due);
        }
        if (amount > 0) token.safeTransfer(to, amount);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice What `claim` would pay `owner` for a pool right now, not counting emissions the
    /// pool has not started streaming yet.
    function earned(PoolId id, address owner) external view returns (uint256 amount) {
        PoolState storage pool = pools[id];
        // Follow the price in memory first, the way `_checkpoint` would.
        (int24 tick, uint256 active) = _peek(id, pool);
        uint256 acc = pool.acc;
        if (active > 0) acc += (_streamed(pool) << 128) / active;

        amount = owed[id][owner];
        RangeRef[] storage ranges = _ranges[id][owner];
        for (uint256 i; i < ranges.length; ++i) {
            Position storage position = _positions[_key(id, owner, ranges[i].tickLower, ranges[i].tickUpper)];
            if (position.staked == 0) continue;
            uint256 inside = _inside(id, ranges[i].tickLower, ranges[i].tickUpper, tick, acc, pool.acc, pool.tick);
            unchecked {
                amount += (uint256(position.staked) * (inside - position.snap)) >> 128;
            }
        }
    }

    /// @notice An owner's staked shares in a pool, and how many of them are in range right now.
    function stakeOf(PoolId id, address owner) external view returns (uint256 staked, uint256 inRange) {
        (, int24 tick,,) = manager.getSlot0(id);
        RangeRef[] storage ranges = _ranges[id][owner];
        for (uint256 i; i < ranges.length; ++i) {
            uint256 amount = _positions[_key(id, owner, ranges[i].tickLower, ranges[i].tickUpper)].staked;
            staked += amount;
            if (ranges[i].tickLower <= tick && tick < ranges[i].tickUpper) inRange += amount;
        }
    }

    /// @notice A pool's staked shares that are in range at the pool's current price.
    function activeStaked(PoolId id) external view returns (uint256 active) {
        (, active) = _peek(id, pools[id]);
    }

    /// @notice A pool's share of emissions that `distribute` would start streaming now.
    function pending(PoolId id) public view returns (uint256 amount, uint256 upTo) {
        PoolState storage pool = pools[id];
        uint256 from = pool.pulledEpoch < firstEpoch ? firstEpoch : pool.pulledEpoch;
        upTo = lastNotified;
        if (upTo > from + MAX_CATCH_UP) upTo = from + MAX_CATCH_UP;
        for (uint256 epoch = from + 1; epoch <= upTo; ++epoch) {
            uint256 total = voter.totalVotes(epoch - 1);
            if (total == 0) continue;
            amount += emission[epoch] * voter.poolVotes(epoch - 1, id) / total;
        }
    }

    /// @notice Reward tokens per second currently streaming to a pool.
    function rewardRate(PoolId id) external view returns (uint256) {
        PoolState storage pool = pools[id];
        return block.timestamp < pool.periodFinish ? pool.rate / RATE_SCALE : 0;
    }

    // ------------------------------------------------------------------
    // Stakes
    // ------------------------------------------------------------------

    function _key(PoolId id, address owner, int24 tickLower, int24 tickUpper) private pure returns (bytes32) {
        return keccak256(abi.encode(id, owner, tickLower, tickUpper));
    }

    function _setStake(PoolId id, int24 tickSpacing, address owner, int24 tickLower, int24 tickUpper, uint128 staked)
        private
    {
        PoolState storage pool = pools[id];
        if (pool.tickSpacing == 0) pool.tickSpacing = tickSpacing;
        Position storage position = _positions[_key(id, owner, tickLower, tickUpper)];
        uint128 old = position.staked;
        // Added shares must not share in time that is still pending from before they existed.
        // Removing shares only gives that time up, so it can stay pending for the others.
        _checkpoint(id, pool, staked > old, 0);
        if (staked == old) return;

        // Boundaries are set up before the range's reward is read, and torn down after.
        if (staked > old) _moveBoundaries(id, pool, tickLower, tickUpper, int128(staked - old));
        uint256 inside = _inside(id, tickLower, tickUpper, pool.tick, pool.acc, 0, pool.tick);
        _book(id, owner, position, inside);
        if (staked < old) _moveBoundaries(id, pool, tickLower, tickUpper, -int128(old - staked));

        position.staked = staked;
        pool.totalStaked = pool.totalStaked + staked - old;
        if (tickLower <= pool.tick && pool.tick < tickUpper) pool.activeStaked = pool.activeStaked + staked - old;
        if (!position.listed) {
            position.listed = true;
            _ranges[id][owner].push(RangeRef(tickLower, tickUpper));
        }
        emit StakeSynced(id, owner, tickLower, tickUpper, staked);
    }

    /// @dev Moves what a position earned since its last snapshot into `owed`.
    function _book(PoolId id, address owner, Position storage position, uint256 inside) private {
        unchecked {
            uint256 gained = (uint256(position.staked) * (inside - position.snap)) >> 128;
            if (gained > 0) owed[id][owner] += gained;
        }
        position.snap = inside;
    }

    function _moveBoundaries(PoolId id, PoolState storage pool, int24 tickLower, int24 tickUpper, int128 delta) private {
        _moveBoundary(id, pool, tickLower, delta, delta);
        _moveBoundary(id, pool, tickUpper, delta, -delta);
    }

    function _moveBoundary(PoolId id, PoolState storage pool, int24 tick, int128 grossDelta, int128 netDelta) private {
        TickInfo storage info = ticks[id][tick];
        uint128 grossBefore = info.gross;
        uint128 grossAfter = grossDelta < 0 ? grossBefore - uint128(-grossDelta) : grossBefore + uint128(grossDelta);
        if (grossBefore == 0) {
            // By convention everything so far accrued below a boundary the price is at or above.
            info.outside = tick <= pool.tick ? pool.acc : 0;
            _bitmaps[id].flipTick(tick, pool.tickSpacing);
        }
        if (grossAfter == 0) {
            _bitmaps[id].flipTick(tick, pool.tickSpacing);
            delete ticks[id][tick];
            return;
        }
        info.gross = grossAfter;
        info.net += netDelta;
    }

    // ------------------------------------------------------------------
    // Following the price
    // ------------------------------------------------------------------

    /// @dev The reward per share accrued inside a range. `acc` is the running total to measure
    /// against and `tick` the price to measure at. When the caller has followed the price in
    /// memory only, `accAtMove` and `stored` say how to flip the boundaries it passed.
    function _inside(
        PoolId id,
        int24 tickLower,
        int24 tickUpper,
        int24 tick,
        uint256 acc,
        uint256 accAtMove,
        int24 stored
    ) private view returns (uint256) {
        uint256 lower = _outside(id, tickLower, tick, accAtMove, stored);
        uint256 upper = _outside(id, tickUpper, tick, accAtMove, stored);
        unchecked {
            uint256 below = tick >= tickLower ? lower : acc - lower;
            uint256 above = tick < tickUpper ? upper : acc - upper;
            return acc - below - above;
        }
    }

    function _outside(PoolId id, int24 boundary, int24 tick, uint256 accAtMove, int24 stored)
        private
        view
        returns (uint256 outside)
    {
        outside = ticks[id][boundary].outside;
        bool passed = tick > stored ? (stored < boundary && boundary <= tick) : (tick < boundary && boundary <= stored);
        if (passed) {
            unchecked {
                outside = accAtMove - outside;
            }
        }
    }

    /// @dev Where the price is now and how many staked shares are in range there, without writing.
    function _peek(PoolId id, PoolState storage pool) private view returns (int24 tick, uint256 active) {
        (, tick,,) = manager.getSlot0(id);
        active = pool.activeStaked;
        int24 spacing = pool.tickSpacing;
        if (!pool.seen || spacing == 0) return (tick, active);
        int24 at = pool.tick;
        if (tick < at) {
            while (true) {
                (int24 next, bool initialized) = _bitmaps[id].nextInitializedTickWithinOneWord(at, spacing, true);
                if (next <= tick) break;
                if (initialized) active = uint256(int256(active) - ticks[id][next].net);
                at = next - 1;
            }
        } else {
            while (at < tick) {
                (int24 next, bool initialized) = _bitmaps[id].nextInitializedTickWithinOneWord(at, spacing, false);
                if (next > tick) break;
                if (initialized) active = uint256(int256(active) + ticks[id][next].net);
                at = next;
            }
        }
    }

    /// @dev Moves `pool.tick` toward the pool's real tick, flipping every boundary on the way.
    /// It runs before any reward is booked, and nothing is booked until it has arrived, so the
    /// boundaries flip at the reward total of the moment the price moved.
    /// @return arrived Whether `pool.tick` is now the pool's real tick.
    function _follow(PoolId id, PoolState storage pool, uint256 gasReserve) private returns (bool arrived) {
        (, int24 tick,,) = manager.getSlot0(id);
        if (!pool.seen) {
            pool.seen = true;
            pool.tick = tick;
            return true;
        }
        int24 at = pool.tick;
        if (tick == at) return true;
        int24 spacing = pool.tickSpacing;
        if (spacing == 0) {
            pool.tick = tick;
            return true;
        }

        uint256 acc = pool.acc;
        uint256 active = pool.activeStaked;
        bool down = tick < at;
        for (uint256 steps; steps < MAX_STEPS && at != tick; ++steps) {
            if (gasleft() < gasReserve) break;
            (int24 next, bool initialized) = _bitmaps[id].nextInitializedTickWithinOneWord(at, spacing, down);
            if (down ? next <= tick : next > tick) {
                at = tick;
                break;
            }
            if (initialized) {
                TickInfo storage info = ticks[id][next];
                unchecked {
                    info.outside = acc - info.outside;
                }
                active = uint256(down ? int256(active) - info.net : int256(active) + info.net);
            }
            at = down ? next - 1 : next;
        }
        pool.tick = at;
        pool.activeStaked = active;
        return at == tick;
    }

    // ------------------------------------------------------------------
    // Streams
    // ------------------------------------------------------------------

    /// @dev Rewards streamed since the pool's last checkpoint.
    function _streamed(PoolState storage pool) private view returns (uint256) {
        uint256 until = block.timestamp < pool.periodFinish ? block.timestamp : pool.periodFinish;
        if (until <= pool.lastUpdate) return 0;
        return pool.rate * (until - pool.lastUpdate) / RATE_SCALE;
    }

    /// @dev Follows the price and books the rewards streamed since the last booking. While the
    /// price has not been followed all the way, the shares in range are not known: the time is
    /// left pending, or with `settle` its rewards are held back for the next stream.
    function _checkpoint(PoolId id, PoolState storage pool, bool settle, uint256 gasReserve) private {
        bool arrived = _follow(id, pool, gasReserve);
        if (!arrived && !settle) return;
        uint256 amount = _streamed(pool);
        if (amount > 0) {
            if (arrived && pool.activeStaked > 0) {
                pool.acc += (amount << 128) / pool.activeStaked;
            } else {
                pool.carry += amount;
                if (!arrived) emit HeldBack(id, amount);
            }
        }
        pool.lastUpdate = uint64(block.timestamp);
    }

    function _distribute(PoolId id, PoolState storage pool) private {
        (uint256 amount, uint256 upTo) = pending(id);
        if (upTo <= pool.pulledEpoch) return;
        pool.pulledEpoch = upTo;

        // The rate is about to change, so time that is still pending has to be settled at the old one.
        _checkpoint(id, pool, true, 0);
        // Whatever is left of a stream still running, and what streamed to nobody, joins the new one.
        if (block.timestamp < pool.periodFinish) {
            amount += pool.rate * (pool.periodFinish - block.timestamp) / RATE_SCALE;
        }
        amount += pool.carry;
        pool.carry = 0;

        uint256 finish = Epochs.start(block.timestamp) + Epochs.WEEK;
        pool.rate = amount * RATE_SCALE / (finish - block.timestamp);
        pool.periodFinish = uint64(finish);
        emit Distributed(id, upTo, amount, finish);
    }
}
