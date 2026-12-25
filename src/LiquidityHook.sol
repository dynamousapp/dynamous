// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {DynamicFeeHook} from "./DynamicFeeHook.sol";
import {IStakeListener} from "./ve/IStakeListener.sol";

/// @title LiquidityHook
/// @notice Hook biaya dinamis yang juga menjadi buku besar posisi. Seluruh likuiditas pool berada di
/// PoolManager atas nama hook ini; hook mencatat bagian tiap dompet per rentang harga. Satu saham sama
/// dengan satu unit likuiditas.
/// @dev Aturan yang dijaga kontrak ini:
///   - Hanya pemilik yang bisa menarik sahamnya, ke alamat yang ia pilih.
///   - `withdraw` dan `unstake` tidak bisa dijeda oleh peran mana pun.
///   - Admin hanya bisa mengatur claim fee (maksimal `MAX_CLAIM_FEE_BPS`), jeda deposit dan klaim,
///     serta mengambil pot biaya voter. Tidak ada jalur admin ke pokok LP.
///   - Biaya swap posisi yang di-stake seluruhnya masuk pot voter; posisi yang tidak di-stake
///     menyimpan biayanya dikurangi claim fee.
contract LiquidityHook is DynamicFeeHook, IUnlockCallback, ReentrancyGuard {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------
    // Tipe
    // ------------------------------------------------------------------

    struct Range {
        uint128 totalShares;
        /// Biaya kumulatif per saham, dikali 2^128.
        uint256 acc0;
        uint256 acc1;
    }

    struct Position {
        uint128 shares;
        uint128 staked;
        uint256 snap0;
        uint256 snap1;
        uint128 owed0;
        uint128 owed1;
        bool listed;
    }

    struct RangeRef {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
    }

    struct PositionView {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        uint128 shares;
        uint128 staked;
        uint256 claimable0;
        uint256 claimable1;
    }

    struct VoterFees {
        uint256 amount0;
        uint256 amount1;
    }

    struct CallbackData {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        int256 liquidityDelta;
        address payer;
        address recipient;
    }

    // ------------------------------------------------------------------
    // Konstanta dan penyimpanan
    // ------------------------------------------------------------------

    uint16 public constant MAX_CLAIM_FEE_BPS = 2000;
    uint256 internal constant Q128 = 1 << 128;
    uint256 internal constant BPS = 10_000;

    /// Gas handed to the stake listener when a position is being unstaked or withdrawn.
    uint256 internal constant LISTENER_GAS = 800_000;
    /// Gas handed to the stake listener before a swap.
    uint256 internal constant SWAP_LISTENER_GAS = 300_000;

    uint16 public claimFeeBps = 1000;
    bool public paused;
    /// @notice Told about every stake change, so that it can pay rewards to staked positions.
    IStakeListener public stakeListener;

    mapping(bytes32 rangeId => Range) public ranges;
    mapping(bytes32 rangeId => mapping(address owner => Position)) internal _positions;
    mapping(address owner => RangeRef[]) internal _refs;
    /// @notice Biaya milik voter per pool: biaya posisi staked ditambah claim fee posisi tak staked.
    mapping(PoolId => VoterFees) public voterFees;

    // ------------------------------------------------------------------
    // Event dan error
    // ------------------------------------------------------------------

    event Deposited(
        address indexed owner, PoolId indexed id, int24 tickLower, int24 tickUpper, uint128 shares, uint256 amount0, uint256 amount1
    );
    event Withdrawn(
        address indexed owner, PoolId indexed id, int24 tickLower, int24 tickUpper, uint128 shares, uint256 amount0, uint256 amount1
    );
    event StakeChanged(address indexed owner, PoolId indexed id, int24 tickLower, int24 tickUpper, uint128 staked);
    event FeesClaimed(address indexed owner, PoolId indexed id, address to, uint256 amount0, uint256 amount1);
    event VoterFeesAccrued(PoolId indexed id, uint256 amount0, uint256 amount1);
    event VoterFeesSwept(PoolId indexed id, address to, uint256 amount0, uint256 amount1);
    event ClaimFeeSet(uint16 bps);
    event PausedSet(bool paused);
    event StakeListenerSet(address listener);

    error DirectLiquidityDisabled();
    error Paused();
    error Expired();
    error ZeroAmount();
    error NativeNotSupported();
    error InsufficientShares();
    error Slippage();
    error ClaimFeeTooHigh();
    error NotEnoughGas();

    modifier whenNotPaused() {
        if (paused) revert Paused();
        _;
    }

    modifier beforeDeadline(uint256 deadline) {
        if (block.timestamp > deadline) revert Expired();
        _;
    }

    constructor(IPoolManager _poolManager, address _authority, uint24 _hardCap)
        DynamicFeeHook(_poolManager, _authority, _hardCap)
    {}

    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeAddLiquidity = true;
        p.beforeSwap = true;
    }

    /// @dev PoolManager tidak memanggil hook untuk aksi yang dimulai hook itu sendiri, jadi fungsi ini
    /// hanya terpanggil untuk likuiditas dari pihak lain, dan selalu menolaknya.
    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert DirectLiquidityDisabled();
    }

    // ------------------------------------------------------------------
    // Aksi pengguna
    // ------------------------------------------------------------------

    /// @notice Menambah likuiditas di sebuah rentang dan menerima saham sejumlah `liquidity`.
    function deposit(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint256 amount0Max,
        uint256 amount1Max,
        uint256 deadline,
        bool stakeShares
    ) external nonReentrant whenNotPaused beforeDeadline(deadline) returns (uint256 amount0, uint256 amount1) {
        if (liquidity == 0) revert ZeroAmount();
        PoolId id = key.toId();
        if (address(key.hooks) != address(this) || modelOf[id] == FeeModel.None) revert PoolNotConfigured();

        (int128 p0, int128 p1, uint128 f0, uint128 f1) =
            _modify(key, tickLower, tickUpper, int256(uint256(liquidity)), msg.sender, address(0));
        amount0 = uint256(uint128(-p0));
        amount1 = uint256(uint128(-p1));
        if (amount0 > amount0Max || amount1 > amount1Max) revert Slippage();

        bytes32 rangeId = _rangeId(id, tickLower, tickUpper);
        Range storage range = ranges[rangeId];
        Position storage pos = _positions[rangeId][msg.sender];
        _book(id, range, f0, f1);
        _settle(id, range, pos);

        range.totalShares += liquidity;
        pos.shares += liquidity;
        if (!pos.listed) {
            pos.listed = true;
            _refs[msg.sender].push(RangeRef(key, tickLower, tickUpper));
        }
        emit Deposited(msg.sender, id, tickLower, tickUpper, liquidity, amount0, amount1);
        if (stakeShares) _setStaked(key, id, pos, tickLower, tickUpper, pos.staked + liquidity, false);
    }

    /// @notice Menarik likuiditas ke alamat `to`. Tidak bisa dijeda. Saham yang di-stake ikut
    /// dilepas sejauh dibutuhkan. Biaya yang belum diklaim tetap bisa diklaim setelahnya.
    function withdraw(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        address to,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external nonReentrant beforeDeadline(deadline) returns (uint256 amount0, uint256 amount1) {
        if (liquidity == 0) revert ZeroAmount();
        PoolId id = key.toId();
        bytes32 rangeId = _rangeId(id, tickLower, tickUpper);
        Range storage range = ranges[rangeId];
        Position storage pos = _positions[rangeId][msg.sender];
        if (pos.shares < liquidity) revert InsufficientShares();

        (int128 p0, int128 p1, uint128 f0, uint128 f1) =
            _modify(key, tickLower, tickUpper, -int256(uint256(liquidity)), address(0), to);
        amount0 = uint256(uint128(p0));
        amount1 = uint256(uint128(p1));
        if (amount0 < amount0Min || amount1 < amount1Min) revert Slippage();

        _book(id, range, f0, f1);
        _settle(id, range, pos);

        range.totalShares -= liquidity;
        pos.shares -= liquidity;
        emit Withdrawn(msg.sender, id, tickLower, tickUpper, liquidity, amount0, amount1);
        if (pos.staked > pos.shares) _setStaked(key, id, pos, tickLower, tickUpper, pos.shares, true);
    }

    /// @notice Menandai saham sebagai staked: biaya swapnya dialihkan ke voter. Bukan penguncian.
    function stake(PoolKey calldata key, int24 tickLower, int24 tickUpper, uint128 shares)
        external
        nonReentrant
        whenNotPaused
    {
        (PoolId id, Range storage range, Position storage pos) = _load(key, tickLower, tickUpper, msg.sender);
        if (shares == 0 || pos.shares - pos.staked < shares) revert InsufficientShares();
        // Kumpulkan dulu biaya yang sudah diperoleh, supaya dibagi dengan status stake yang lama.
        _collect(key, id, range, tickLower, tickUpper);
        _settle(id, range, pos);
        _setStaked(key, id, pos, tickLower, tickUpper, pos.staked + shares, false);
    }

    /// @notice Melepas stake. Tidak bisa dijeda.
    function unstake(PoolKey calldata key, int24 tickLower, int24 tickUpper, uint128 shares) external nonReentrant {
        (PoolId id, Range storage range, Position storage pos) = _load(key, tickLower, tickUpper, msg.sender);
        if (shares == 0 || pos.staked < shares) revert InsufficientShares();
        _collect(key, id, range, tickLower, tickUpper);
        _settle(id, range, pos);
        _setStaked(key, id, pos, tickLower, tickUpper, pos.staked - shares, true);
    }

    /// @notice Mengumpulkan biaya rentang dari PoolManager lalu membayar bagian pemanggil.
    /// @param maxFeeBps Claim fee tertinggi yang diterima pemanggil.
    function claimFees(PoolKey calldata key, int24 tickLower, int24 tickUpper, address to, uint16 maxFeeBps)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 amount0, uint256 amount1)
    {
        if (claimFeeBps > maxFeeBps) revert ClaimFeeTooHigh();
        (PoolId id, Range storage range, Position storage pos) = _load(key, tickLower, tickUpper, msg.sender);
        _collect(key, id, range, tickLower, tickUpper);
        _settle(id, range, pos);

        amount0 = pos.owed0;
        amount1 = pos.owed1;
        pos.owed0 = 0;
        pos.owed1 = 0;
        if (amount0 > 0) IERC20(Currency.unwrap(key.currency0)).safeTransfer(to, amount0);
        if (amount1 > 0) IERC20(Currency.unwrap(key.currency1)).safeTransfer(to, amount1);
        emit FeesClaimed(msg.sender, id, to, amount0, amount1);
    }

    /// @notice Membukukan biaya sebuah posisi tanpa membayarnya. Siapa pun boleh memanggil; dipakai
    /// agar bagian voter dari posisi staked terealisasi tanpa menunggu pemiliknya bertindak.
    function settle(PoolKey calldata key, int24 tickLower, int24 tickUpper, address owner) external nonReentrant {
        (PoolId id, Range storage range, Position storage pos) = _load(key, tickLower, tickUpper, owner);
        _collect(key, id, range, tickLower, tickUpper);
        _settle(id, range, pos);
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------

    function setClaimFee(uint16 bps) external restricted {
        if (bps > MAX_CLAIM_FEE_BPS) revert ClaimFeeTooHigh();
        claimFeeBps = bps;
        emit ClaimFeeSet(bps);
    }

    /// @notice Menjeda deposit, stake, dan klaim biaya. Penarikan dan unstake tetap berjalan.
    function setPaused(bool value) external restricted {
        paused = value;
        emit PausedSet(value);
    }

    /// @notice Sets the contract that is told about stake changes and swaps. Stakes made before
    /// it was set are not reported to it. It never handles LP principal or fees.
    function setStakeListener(IStakeListener listener) external restricted {
        stakeListener = listener;
        emit StakeListenerSet(address(listener));
    }

    /// @notice Mengirim pot biaya voter sebuah pool. Hanya menyentuh `voterFees`, bukan pokok LP.
    function sweepVoterFees(PoolKey calldata key, address to) external restricted nonReentrant {
        PoolId id = key.toId();
        VoterFees memory fees = voterFees[id];
        delete voterFees[id];
        if (fees.amount0 > 0) IERC20(Currency.unwrap(key.currency0)).safeTransfer(to, fees.amount0);
        if (fees.amount1 > 0) IERC20(Currency.unwrap(key.currency1)).safeTransfer(to, fees.amount1);
        emit VoterFeesSwept(id, to, fees.amount0, fees.amount1);
    }

    // ------------------------------------------------------------------
    // Pembacaan
    // ------------------------------------------------------------------

    function positionOf(address owner, PoolKey calldata key, int24 tickLower, int24 tickUpper)
        external
        view
        returns (PositionView memory)
    {
        return _view(owner, RangeRef(key, tickLower, tickUpper));
    }

    /// @notice Semua rentang yang pernah diisi sebuah dompet, termasuk yang sahamnya sudah nol.
    function positionsOf(address owner) external view returns (PositionView[] memory out) {
        RangeRef[] storage refs = _refs[owner];
        out = new PositionView[](refs.length);
        for (uint256 i; i < refs.length; ++i) {
            out[i] = _view(owner, refs[i]);
        }
    }

    // ------------------------------------------------------------------
    // PoolManager callback
    // ------------------------------------------------------------------

    function unlockCallback(bytes calldata raw) external onlyPoolManager returns (bytes memory) {
        CallbackData memory data = abi.decode(raw, (CallbackData));
        (BalanceDelta callerDelta, BalanceDelta fees) = poolManager.modifyLiquidity(
            data.key,
            ModifyLiquidityParams({
                tickLower: data.tickLower,
                tickUpper: data.tickUpper,
                liquidityDelta: data.liquidityDelta,
                salt: 0
            }),
            ""
        );
        BalanceDelta principal = callerDelta - fees;

        _move(data.key.currency0, principal.amount0(), fees.amount0(), data.payer, data.recipient);
        _move(data.key.currency1, principal.amount1(), fees.amount1(), data.payer, data.recipient);
        return abi.encode(principal.amount0(), principal.amount1(), fees.amount0(), fees.amount1());
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    function _rangeId(PoolId id, int24 tickLower, int24 tickUpper) internal pure returns (bytes32) {
        return keccak256(abi.encode(id, tickLower, tickUpper));
    }

    function _load(PoolKey calldata key, int24 tickLower, int24 tickUpper, address owner)
        internal
        view
        returns (PoolId id, Range storage range, Position storage pos)
    {
        id = key.toId();
        bytes32 rangeId = _rangeId(id, tickLower, tickUpper);
        range = ranges[rangeId];
        pos = _positions[rangeId][owner];
    }

    function _modify(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        int256 liquidityDelta,
        address payer,
        address recipient
    ) internal returns (int128 p0, int128 p1, uint128 f0, uint128 f1) {
        if (key.currency0.isAddressZero()) revert NativeNotSupported();
        bytes memory result =
            poolManager.unlock(abi.encode(CallbackData(key, tickLower, tickUpper, liquidityDelta, payer, recipient)));
        int128 fee0;
        int128 fee1;
        (p0, p1, fee0, fee1) = abi.decode(result, (int128, int128, int128, int128));
        f0 = uint128(fee0);
        f1 = uint128(fee1);
    }

    /// @dev Menyelesaikan satu mata uang di dalam unlock: biaya diambil ke hook, pokok dibayar oleh
    /// `payer` (deposit) atau dikirim ke `recipient` (penarikan).
    function _move(Currency currency, int128 principal, int128 fee, address payer, address recipient) internal {
        if (fee > 0) poolManager.take(currency, address(this), uint128(fee));
        if (principal < 0) {
            poolManager.sync(currency);
            IERC20(Currency.unwrap(currency)).safeTransferFrom(payer, address(poolManager), uint128(-principal));
            poolManager.settle();
        } else if (principal > 0) {
            poolManager.take(currency, recipient, uint128(principal));
        }
    }

    /// @dev Menarik biaya yang menumpuk di PoolManager untuk rentang ini dan membukukannya.
    function _collect(PoolKey calldata key, PoolId id, Range storage range, int24 tickLower, int24 tickUpper)
        internal
    {
        if (range.totalShares == 0) return;
        (,, uint128 f0, uint128 f1) = _modify(key, tickLower, tickUpper, 0, address(0), address(0));
        _book(id, range, f0, f1);
    }

    /// @dev Membagi biaya baru ke semua saham yang ada sebelum jumlah saham berubah.
    function _book(PoolId id, Range storage range, uint128 f0, uint128 f1) internal {
        if (f0 == 0 && f1 == 0) return;
        uint128 total = range.totalShares;
        if (total == 0) {
            _toVoters(id, f0, f1);
            return;
        }
        range.acc0 += (uint256(f0) << 128) / total;
        range.acc1 += (uint256(f1) << 128) / total;
    }

    /// @dev Memindahkan biaya yang sudah dibukukan ke saldo pemilik dan pot voter.
    function _settle(PoolId id, Range storage range, Position storage pos) internal {
        (uint256 own0, uint256 voter0) = _split(pos, range.acc0 - pos.snap0);
        (uint256 own1, uint256 voter1) = _split(pos, range.acc1 - pos.snap1);
        pos.snap0 = range.acc0;
        pos.snap1 = range.acc1;
        pos.owed0 += uint128(own0);
        pos.owed1 += uint128(own1);
        if (voter0 > 0 || voter1 > 0) _toVoters(id, voter0, voter1);
    }

    function _split(Position storage pos, uint256 accDelta) internal view returns (uint256 own, uint256 voter) {
        uint256 shares = pos.shares;
        if (shares == 0 || accDelta == 0) return (0, 0);
        uint256 earned = FullMath.mulDiv(shares, accDelta, Q128);
        uint256 stakedPart = earned * pos.staked / shares;
        uint256 claimFee = (earned - stakedPart) * claimFeeBps / BPS;
        voter = stakedPart + claimFee;
        own = earned - voter;
    }

    /// @dev Changes the caller's staked shares and tells the listener. When `exiting` (unstake and
    /// withdraw, which must always work) a failing listener is ignored; the gas check stops the
    /// caller from making it fail on purpose by sending too little gas.
    function _setStaked(
        PoolKey calldata key,
        PoolId id,
        Position storage pos,
        int24 tickLower,
        int24 tickUpper,
        uint128 value,
        bool exiting
    ) internal {
        pos.staked = value;
        emit StakeChanged(msg.sender, id, tickLower, tickUpper, value);
        IStakeListener listener = stakeListener;
        if (address(listener) == address(0)) return;
        if (!exiting) {
            listener.onStakeChange(id, key.tickSpacing, msg.sender, tickLower, tickUpper, value);
            return;
        }
        if (gasleft() < LISTENER_GAS * 21 / 20) revert NotEnoughGas();
        try listener.onStakeChange{gas: LISTENER_GAS}(id, key.tickSpacing, msg.sender, tickLower, tickUpper, value) {}
            catch {}
    }

    /// @dev Lets the listener book rewards against the pre-swap price. A failing listener never
    /// stops a swap. The gas check makes sure the listener really gets its allowance: without
    /// it, a gas estimate would settle on a swap that leaves the listener too little to work with.
    function _onSwap(PoolId id) internal override {
        IStakeListener listener = stakeListener;
        if (address(listener) == address(0)) return;
        if (gasleft() < SWAP_LISTENER_GAS * 21 / 20) revert NotEnoughGas();
        try listener.onSwap{gas: SWAP_LISTENER_GAS}(id) {} catch {}
    }

    function _toVoters(PoolId id, uint256 amount0, uint256 amount1) internal {
        VoterFees storage fees = voterFees[id];
        fees.amount0 += amount0;
        fees.amount1 += amount1;
        emit VoterFeesAccrued(id, amount0, amount1);
    }

    function _view(address owner, RangeRef memory ref) internal view returns (PositionView memory v) {
        PoolId id = ref.key.toId();
        bytes32 rangeId = _rangeId(id, ref.tickLower, ref.tickUpper);
        Range storage range = ranges[rangeId];
        Position storage pos = _positions[rangeId][owner];

        uint256 acc0 = range.acc0;
        uint256 acc1 = range.acc1;
        if (range.totalShares > 0) {
            // Tambahkan biaya yang masih menumpuk di PoolManager dan belum dikumpulkan.
            (uint128 liquidity, uint256 last0, uint256 last1) =
                poolManager.getPositionInfo(id, address(this), ref.tickLower, ref.tickUpper, bytes32(0));
            (uint256 inside0, uint256 inside1) = poolManager.getFeeGrowthInside(id, ref.tickLower, ref.tickUpper);
            unchecked {
                acc0 += (FullMath.mulDiv(inside0 - last0, liquidity, Q128) << 128) / range.totalShares;
                acc1 += (FullMath.mulDiv(inside1 - last1, liquidity, Q128) << 128) / range.totalShares;
            }
        }
        (uint256 own0,) = _split(pos, acc0 - pos.snap0);
        (uint256 own1,) = _split(pos, acc1 - pos.snap1);

        v = PositionView({
            key: ref.key,
            tickLower: ref.tickLower,
            tickUpper: ref.tickUpper,
            shares: pos.shares,
            staked: pos.staked,
            claimable0: pos.owed0 + own0,
            claimable1: pos.owed1 + own1
        });
    }
}
