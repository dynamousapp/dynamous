// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {LiquidityHook} from "./LiquidityHook.sol";
import {Gauge} from "./ve/Gauge.sol";

/// @title LiquidityVault
/// @notice Managed liquidity. For each pool it is enabled on, the vault keeps one price range in
/// the liquidity hook, staked, and hands out shares of it. A depositor may bring one token or
/// both: the vault swaps what is needed in the pool itself, adds the liquidity and returns what
/// is left over. A keeper moves the range when the price has left it. Because the range is
/// staked, its swap fees go to the voters and the vault earns the gauge's rewards, which it pays
/// out to its depositors by share.
///
/// @dev What this contract guarantees, and what it leaves to trust:
///   - Only the owner of shares can withdraw them, to an address of their choosing. `withdraw`
///     cannot be paused by any role, and still works if the gauge fails.
///   - No role can take deposits out. The admin enables pools, sets their limits and pauses new
///     deposits. The keeper can only call `rebalance`, which moves the vault's own liquidity from
///     one range of a pool to another range of the same pool.
///   - A rebalance swaps in the pool at the pool's price, and pays its swap fee. A careless or
///     hostile keeper can therefore cost depositors money, within limits this contract enforces:
///     a wait between rebalances, a cap on the swap fee paid, a cap on how far the swap may move
///     the price, and a cap on what is left undeployed. It cannot do more than that.
///   - Shares follow liquidity, not a price: a deposit is worth exactly the liquidity it adds.
///     Tokens sent here directly are not counted for anyone.
contract LiquidityVault is AccessManaged, ReentrancyGuard, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using SafeERC20 for IERC20;

    struct Vault {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        /// Half the width of the range, in ticks. Zero while the pool is not enabled.
        int24 halfWidth;
        /// The furthest a rebalance's swap may move the pool's tick.
        int24 maxMove;
        /// The highest swap fee, in pips, a rebalance may pay.
        uint24 maxFee;
        bool depositsPaused;
        uint64 lastRebalance;
        /// The vault's shares in the hook for the current range.
        uint128 liquidity;
        uint256 totalShares;
        /// Tokens a rebalance could not deploy. They belong to the shareholders and are paid out
        /// with withdrawals.
        uint256 idle0;
        uint256 idle1;
        /// Reward per share so far, times 2^128.
        uint256 acc;
    }

    struct Account {
        uint256 shares;
        uint256 snap;
        uint256 owed;
    }

    struct SwapData {
        PoolKey key;
        bool zeroForOne;
        uint256 amountIn;
    }

    /// The least time between two rebalances of one pool.
    uint256 public constant REBALANCE_INTERVAL = 10 minutes;
    /// The most a rebalance may leave undeployed, in hundredths of a percent of the vault's value.
    uint256 public constant MAX_IDLE_BPS = 100;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant Q96 = 1 << 96;

    IPoolManager public immutable manager;
    LiquidityHook public immutable hook;
    Gauge public immutable gauge;
    IERC20 public immutable rewardToken;

    mapping(PoolId => Vault) internal _vaults;
    mapping(PoolId => mapping(address owner => Account)) internal _accounts;

    event Enabled(PoolId indexed id, int24 tickLower, int24 tickUpper, int24 halfWidth, int24 maxMove, uint24 maxFee);
    event LimitsSet(PoolId indexed id, int24 halfWidth, int24 maxMove, uint24 maxFee);
    event DepositsPausedSet(PoolId indexed id, bool paused);
    event Deposited(address indexed owner, PoolId indexed id, uint256 shares, uint128 liquidity, uint256 amount0, uint256 amount1);
    event Withdrawn(address indexed owner, PoolId indexed id, uint256 shares, uint128 liquidity, uint256 amount0, uint256 amount1);
    event Rebalanced(PoolId indexed id, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 idle0, uint256 idle1);
    event Harvested(PoolId indexed id, uint256 amount);
    event RewardPaid(address indexed owner, PoolId indexed id, address to, uint256 amount);

    error NotPoolManager();
    error NotEnabled();
    error WrongHook();
    error BadLimits();
    error BadRange();
    error DepositsPaused();
    error Expired();
    error ZeroAmount();
    error SwapTooLarge();
    error PriceOutOfBounds(int24 tick);
    error TooFewShares(uint256 shares);
    error TooLittleReceived();
    error TooLittleLiquidity(uint128 liquidity);
    error TooSoon();
    error FeeTooHigh(uint24 fee);
    error PriceMovedTooFar(int24 from, int24 to);
    error TooMuchIdle();
    error NothingDeployed();
    /// The deposit must bring at least this much towards the vault's undeployed tokens.
    error TooLittleForIdle(uint256 amount0, uint256 amount1);

    constructor(LiquidityHook _hook, Gauge _gauge, address authority) AccessManaged(authority) {
        hook = _hook;
        gauge = _gauge;
        manager = _hook.poolManager();
        rewardToken = _gauge.token();
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------

    /// @notice Opens a vault on each of `keys`, with its first range centred on the pool's price.
    /// A pool that already has a vault, or has no price yet, is skipped.
    /// @param halfWidth Half the range's width in ticks; a multiple of every pool's tick spacing.
    /// @param maxMove The furthest a rebalance's swap may move a pool's tick.
    /// @param maxFee The highest swap fee, in pips, a rebalance may pay.
    function enable(PoolKey[] calldata keys, int24 halfWidth, int24 maxMove, uint24 maxFee) external restricted {
        for (uint256 i; i < keys.length; ++i) {
            PoolKey calldata key = keys[i];
            if (address(key.hooks) != address(hook)) revert WrongHook();
            _checkLimits(key, halfWidth, maxMove);
            PoolId id = key.toId();
            Vault storage v = _vaults[id];
            (uint160 sqrtPrice, int24 tick,,) = manager.getSlot0(id);
            if (v.halfWidth != 0 || sqrtPrice == 0) continue;

            int24 centre = _floor(tick, key.tickSpacing);
            v.key = key;
            v.halfWidth = halfWidth;
            v.maxMove = maxMove;
            v.maxFee = maxFee;
            v.tickLower = centre - halfWidth;
            v.tickUpper = centre + halfWidth;
            emit Enabled(id, v.tickLower, v.tickUpper, halfWidth, maxMove, maxFee);
        }
    }

    /// @notice Changes a vault's limits. A new width applies from the next rebalance.
    function setLimits(PoolKey calldata key, int24 halfWidth, int24 maxMove, uint24 maxFee) external restricted {
        PoolId id = key.toId();
        Vault storage v = _enabled(id);
        _checkLimits(key, halfWidth, maxMove);
        v.halfWidth = halfWidth;
        v.maxMove = maxMove;
        v.maxFee = maxFee;
        emit LimitsSet(id, halfWidth, maxMove, maxFee);
    }

    /// @notice Stops or allows new deposits into one vault. Withdrawals and claims are unaffected.
    function setDepositsPaused(PoolKey calldata key, bool paused) external restricted {
        PoolId id = key.toId();
        _enabled(id).depositsPaused = paused;
        emit DepositsPausedSet(id, paused);
    }

    // ------------------------------------------------------------------
    // Depositors
    // ------------------------------------------------------------------

    /// @notice Adds liquidity to a pool's vault from any mix of its two tokens, even just one.
    /// @param amount0 Tokens of currency0 to bring. Whatever cannot be used is returned.
    /// @param amount1 Tokens of currency1 to bring.
    /// @param zeroForOne The direction of the balancing swap: true sells currency0.
    /// @param swapAmount How much of the tokens brought to sell in the pool first, so that the
    /// rest matches the range. Zero for no swap.
    /// @param minTick The deposit reverts if the pool's tick ends up below this ...
    /// @param maxTick ... or above this. Together they are the caller's guard against the pool's
    /// price having been pushed away from the market's.
    /// @param minShares The deposit reverts if it would earn fewer shares.
    function deposit(
        PoolKey calldata key,
        uint256 amount0,
        uint256 amount1,
        bool zeroForOne,
        uint256 swapAmount,
        int24 minTick,
        int24 maxTick,
        uint256 minShares,
        uint256 deadline
    ) external nonReentrant returns (uint256 shares, uint256 refund0, uint256 refund1) {
        if (block.timestamp > deadline) revert Expired();
        PoolId id = key.toId();
        Vault storage v = _enabled(id);
        if (v.depositsPaused) revert DepositsPaused();
        // Shares exist but none of their liquidity is deployed: a new share could not be priced.
        if (v.totalShares != 0 && v.liquidity == 0) revert NothingDeployed();
        if (amount0 == 0 && amount1 == 0) revert ZeroAmount();

        Account storage account = _accounts[id][msg.sender];
        // Rewards earned so far go to the shares that earned them, before this deposit adds more.
        _harvest(id, v);
        _settle(v, account);

        IERC20 token0 = IERC20(Currency.unwrap(key.currency0));
        IERC20 token1 = IERC20(Currency.unwrap(key.currency1));
        if (amount0 > 0) token0.safeTransferFrom(msg.sender, address(this), amount0);
        if (amount1 > 0) token1.safeTransferFrom(msg.sender, address(this), amount1);

        (amount0, amount1) = _balance(key, amount0, amount1, zeroForOne, swapAmount);
        (uint160 sqrtPrice, int24 tick,,) = manager.getSlot0(id);
        if (tick < minTick || tick > maxTick) revert PriceOutOfBounds(tick);

        // A vault may hold tokens its last rebalance could not deploy. They belong to the shares
        // that exist, so a newcomer pays in the same proportion as the liquidity they add:
        // otherwise a large deposit, withdrawn at once, would walk away with most of them.
        (uint256 keep0, uint256 keep1) = _idleShare(v, sqrtPrice, amount0, amount1);
        (uint128 liquidity, uint256 used0, uint256 used1) =
            _add(key, v.tickLower, v.tickUpper, sqrtPrice, amount0 - keep0, amount1 - keep1, deadline);
        if (liquidity == 0) revert ZeroAmount();
        if (v.totalShares == 0) {
            shares = liquidity;
            (keep0, keep1) = (0, 0);
        } else {
            shares = FullMath.mulDiv(liquidity, v.totalShares, v.liquidity);
            // Rounded up, and never more than was set aside for it above.
            keep0 = FullMath.mulDivRoundingUp(v.idle0, liquidity, v.liquidity);
            keep1 = FullMath.mulDivRoundingUp(v.idle1, liquidity, v.liquidity);
        }
        if (shares == 0 || shares < minShares) revert TooFewShares(shares);

        v.liquidity += liquidity;
        v.totalShares += shares;
        v.idle0 += keep0;
        v.idle1 += keep1;
        account.shares += shares;

        refund0 = amount0 - used0 - keep0;
        refund1 = amount1 - used1 - keep1;
        if (refund0 > 0) token0.safeTransfer(msg.sender, refund0);
        if (refund1 > 0) token1.safeTransfer(msg.sender, refund1);
        emit Deposited(msg.sender, id, shares, liquidity, used0, used1);
    }

    /// @notice Takes shares out as the two tokens, sent to `to`. Cannot be paused.
    /// @param amount0Min The withdrawal reverts if it would pay less of currency0 ...
    /// @param amount1Min ... or less of currency1.
    function withdraw(PoolKey calldata key, uint256 shares, address to, uint256 amount0Min, uint256 amount1Min, uint256 deadline)
        external
        nonReentrant
        returns (uint256 amount0, uint256 amount1)
    {
        if (block.timestamp > deadline) revert Expired();
        PoolId id = key.toId();
        Vault storage v = _vaults[id];
        Account storage account = _accounts[id][msg.sender];
        if (shares == 0 || account.shares < shares) revert ZeroAmount();

        // A gauge that fails must not lock anyone in. Rewards not collected now stay with the
        // vault's remaining shares.
        _tryHarvest(id, v);
        _settle(v, account);

        uint128 liquidity = uint128(FullMath.mulDiv(v.liquidity, shares, v.totalShares));
        uint256 idle0 = FullMath.mulDiv(v.idle0, shares, v.totalShares);
        uint256 idle1 = FullMath.mulDiv(v.idle1, shares, v.totalShares);

        v.liquidity -= liquidity;
        v.totalShares -= shares;
        v.idle0 -= idle0;
        v.idle1 -= idle1;
        account.shares -= shares;

        if (liquidity > 0) (amount0, amount1) = hook.withdraw(v.key, v.tickLower, v.tickUpper, liquidity, to, 0, 0, deadline);
        if (idle0 > 0) IERC20(Currency.unwrap(v.key.currency0)).safeTransfer(to, idle0);
        if (idle1 > 0) IERC20(Currency.unwrap(v.key.currency1)).safeTransfer(to, idle1);
        amount0 += idle0;
        amount1 += idle1;
        if (amount0 < amount0Min || amount1 < amount1Min) revert TooLittleReceived();
        emit Withdrawn(msg.sender, id, shares, liquidity, amount0, amount1);
    }

    /// @notice Pays the caller's rewards for a pool's vault to `to`.
    function claim(PoolKey calldata key, address to) external nonReentrant returns (uint256 amount) {
        PoolId id = key.toId();
        Vault storage v = _vaults[id];
        Account storage account = _accounts[id][msg.sender];
        _harvest(id, v);
        _settle(v, account);
        amount = account.owed;
        if (amount == 0) return 0;
        account.owed = 0;
        rewardToken.safeTransfer(to, amount);
        emit RewardPaid(msg.sender, id, to, amount);
    }

    // ------------------------------------------------------------------
    // Keeper
    // ------------------------------------------------------------------

    /// @notice Moves a vault's liquidity to a new range of the same width that holds the price.
    /// @param tickLower The new range's lower tick. Its upper tick follows from the vault's width.
    /// @param zeroForOne The direction of the balancing swap: true sells currency0.
    /// @param swapAmount How much to sell in the pool so that the tokens match the new range.
    /// @param minTick The rebalance reverts if the pool's tick ends up below this ...
    /// @param maxTick ... or above this.
    /// @param minLiquidity The rebalance reverts if less liquidity than this is deployed.
    function rebalance(
        PoolKey calldata key,
        int24 tickLower,
        bool zeroForOne,
        uint256 swapAmount,
        int24 minTick,
        int24 maxTick,
        uint128 minLiquidity
    ) external restricted nonReentrant {
        PoolId id = key.toId();
        Vault storage v = _enabled(id);
        if (block.timestamp < v.lastRebalance + REBALANCE_INTERVAL) revert TooSoon();
        v.lastRebalance = uint64(block.timestamp);
        _harvest(id, v);

        uint256 amount0 = v.idle0;
        uint256 amount1 = v.idle1;
        if (v.liquidity > 0) {
            (uint256 out0, uint256 out1) = hook.withdraw(key, v.tickLower, v.tickUpper, v.liquidity, address(this), 0, 0, block.timestamp);
            amount0 += out0;
            amount1 += out1;
        }

        (, int24 before,,) = manager.getSlot0(id);
        if (swapAmount > 0) {
            uint24 fee = hook.quoteFee(key, zeroForOne);
            if (fee > v.maxFee) revert FeeTooHigh(fee);
            (amount0, amount1) = _balance(key, amount0, amount1, zeroForOne, swapAmount);
        }
        (uint160 sqrtPrice, int24 tick,,) = manager.getSlot0(id);
        if (tick - before > v.maxMove || before - tick > v.maxMove) revert PriceMovedTooFar(before, tick);
        if (tick < minTick || tick > maxTick) revert PriceOutOfBounds(tick);

        int24 tickUpper = tickLower + 2 * v.halfWidth;
        if (tickLower % key.tickSpacing != 0 || tickLower > tick || tick >= tickUpper) revert BadRange();
        if (tickLower < TickMath.minUsableTick(key.tickSpacing) || tickUpper > TickMath.maxUsableTick(key.tickSpacing)) revert BadRange();

        (uint128 liquidity, uint256 used0, uint256 used1) = _add(key, tickLower, tickUpper, sqrtPrice, amount0, amount1, block.timestamp);
        if (liquidity < minLiquidity) revert TooLittleLiquidity(liquidity);
        uint256 idle0 = amount0 - used0;
        uint256 idle1 = amount1 - used1;
        if (_value(sqrtPrice, idle0, idle1) * BPS > _value(sqrtPrice, amount0, amount1) * MAX_IDLE_BPS) revert TooMuchIdle();

        v.tickLower = tickLower;
        v.tickUpper = tickUpper;
        v.liquidity = liquidity;
        v.idle0 = idle0;
        v.idle1 = idle1;
        emit Rebalanced(id, tickLower, tickUpper, liquidity, idle0, idle1);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function vaultOf(PoolId id) external view returns (Vault memory) {
        return _vaults[id];
    }

    /// @notice An owner's shares and the rewards they can claim, counting what the gauge has not
    /// paid the vault yet.
    function accountOf(PoolId id, address owner) external view returns (uint256 shares, uint256 claimable) {
        Vault storage v = _vaults[id];
        Account storage account = _accounts[id][owner];
        shares = account.shares;
        uint256 acc = v.acc;
        if (v.totalShares > 0) acc += (gauge.earned(id, address(this)) << 128) / v.totalShares;
        claimable = account.owed + FullMath.mulDiv(shares, acc - account.snap, 1 << 128);
    }

    // ------------------------------------------------------------------
    // PoolManager callback
    // ------------------------------------------------------------------

    /// @dev Only ever swaps this contract's own tokens into this contract.
    function unlockCallback(bytes calldata raw) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotPoolManager();
        SwapData memory data = abi.decode(raw, (SwapData));
        BalanceDelta delta = manager.swap(
            data.key,
            SwapParams({
                zeroForOne: data.zeroForOne,
                amountSpecified: -int256(data.amountIn),
                sqrtPriceLimitX96: data.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        (int128 inDelta, int128 outDelta) = data.zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
        uint256 amountIn = uint256(uint128(-inDelta));
        uint256 amountOut = uint256(uint128(outDelta));
        (Currency currencyIn, Currency currencyOut) =
            data.zeroForOne ? (data.key.currency0, data.key.currency1) : (data.key.currency1, data.key.currency0);
        manager.sync(currencyIn);
        IERC20(Currency.unwrap(currencyIn)).safeTransfer(address(manager), amountIn);
        manager.settle();
        manager.take(currencyOut, address(this), amountOut);
        return abi.encode(amountIn, amountOut);
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    function _enabled(PoolId id) internal view returns (Vault storage v) {
        v = _vaults[id];
        if (v.halfWidth == 0) revert NotEnabled();
    }

    function _checkLimits(PoolKey calldata key, int24 halfWidth, int24 maxMove) internal pure {
        if (halfWidth <= 0 || halfWidth % key.tickSpacing != 0 || maxMove < 0) revert BadLimits();
    }

    /// @dev The multiple of `spacing` at or below `tick`.
    function _floor(int24 tick, int24 spacing) internal pure returns (int24) {
        int24 compressed = tick / spacing;
        if (tick < 0 && tick % spacing != 0) --compressed;
        return compressed * spacing;
    }

    /// @dev Sells `swapAmount` of one token for the other in the pool and returns the new holdings.
    function _balance(PoolKey calldata key, uint256 amount0, uint256 amount1, bool zeroForOne, uint256 swapAmount)
        internal
        returns (uint256, uint256)
    {
        if (swapAmount == 0) return (amount0, amount1);
        if (swapAmount > (zeroForOne ? amount0 : amount1)) revert SwapTooLarge();
        (uint256 sold, uint256 bought) =
            abi.decode(manager.unlock(abi.encode(SwapData(key, zeroForOne, swapAmount))), (uint256, uint256));
        return zeroForOne ? (amount0 - sold, amount1 + bought) : (amount0 + bought, amount1 - sold);
    }

    /// @dev Adds as much staked liquidity to a range as the two amounts allow.
    function _add(PoolKey calldata key, int24 tickLower, int24 tickUpper, uint160 sqrtPrice, uint256 amount0, uint256 amount1, uint256 deadline)
        internal
        returns (uint128 liquidity, uint256 used0, uint256 used1)
    {
        liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPrice, TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), amount0, amount1
        );
        if (liquidity == 0) return (0, 0, 0);
        IERC20 token0 = IERC20(Currency.unwrap(key.currency0));
        IERC20 token1 = IERC20(Currency.unwrap(key.currency1));
        token0.forceApprove(address(hook), amount0);
        token1.forceApprove(address(hook), amount1);
        (used0, used1) = hook.deposit(key, tickLower, tickUpper, liquidity, amount0, amount1, deadline, true);
        token0.forceApprove(address(hook), 0);
        token1.forceApprove(address(hook), 0);
    }

    /// @dev What a deposit of these amounts must leave with the vault's undeployed tokens: its
    /// liquidity's share of them, estimated from the most liquidity the amounts could add, so it
    /// is never less than what the liquidity really added will owe.
    function _idleShare(Vault storage v, uint160 sqrtPrice, uint256 amount0, uint256 amount1)
        internal
        view
        returns (uint256 keep0, uint256 keep1)
    {
        if (v.totalShares == 0 || (v.idle0 == 0 && v.idle1 == 0)) return (0, 0);
        uint128 most = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPrice, TickMath.getSqrtPriceAtTick(v.tickLower), TickMath.getSqrtPriceAtTick(v.tickUpper), amount0, amount1
        );
        keep0 = FullMath.mulDivRoundingUp(v.idle0, most, v.liquidity);
        keep1 = FullMath.mulDivRoundingUp(v.idle1, most, v.liquidity);
        if (keep0 > amount0 || keep1 > amount1) revert TooLittleForIdle(keep0, keep1);
    }

    /// @dev Two amounts as one, in currency1, at the pool's price.
    function _value(uint160 sqrtPrice, uint256 amount0, uint256 amount1) internal pure returns (uint256) {
        return FullMath.mulDiv(FullMath.mulDiv(amount0, sqrtPrice, Q96), sqrtPrice, Q96) + amount1;
    }

    /// @dev Collects the vault's rewards for a pool from the gauge and shares them out.
    function _harvest(PoolId id, Vault storage v) internal {
        if (v.totalShares == 0) return;
        PoolId[] memory ids = new PoolId[](1);
        ids[0] = id;
        _credit(id, v, gauge.claim(ids, address(this)));
    }

    function _tryHarvest(PoolId id, Vault storage v) internal {
        if (v.totalShares == 0) return;
        PoolId[] memory ids = new PoolId[](1);
        ids[0] = id;
        try gauge.claim(ids, address(this)) returns (uint256 amount) {
            _credit(id, v, amount);
        } catch {}
    }

    function _credit(PoolId id, Vault storage v, uint256 amount) internal {
        if (amount == 0) return;
        v.acc += (amount << 128) / v.totalShares;
        emit Harvested(id, amount);
    }

    function _settle(Vault storage v, Account storage account) internal {
        account.owed += FullMath.mulDiv(account.shares, v.acc - account.snap, 1 << 128);
        account.snap = v.acc;
    }
}
