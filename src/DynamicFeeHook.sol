// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";

/// @title DynamicFeeHook
/// @notice Hook Uniswap v4 yang menentukan biaya swap per pasar. Hook ini hanya memvalidasi pool saat
/// dibuat dan mengembalikan biaya sebelum tiap swap. Ia tidak memegang izin return-delta, tidak
/// menyentuh likuiditas, dan tidak bisa di-upgrade.
/// @dev Biaya dalam pip (1e-6): 3000 = 0,30%. Urutan lapisan biaya:
///   1. `HARD_CAP`, immutable, berlaku untuk semua pool hook ini.
///   2. Pita `[minFee, maxFee]` per pool, diatur admin dan tidak pernah di atas `HARD_CAP`.
///   3. The model's fee (market hours, volatility or peg-aware) plus the buy/sell extra, plus a
///      temporary signed adjustment from the keeper that expires on its own:
///      fee = min(HARD_CAP, clamp(model fee + keeper adjustment, minFee, maxFee)).
contract DynamicFeeHook is IHooks, AccessManaged {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    // ------------------------------------------------------------------
    // Tipe
    // ------------------------------------------------------------------

    enum FeeModel {
        None,
        MarketHours,
        Volatility,
        PegAware
    }

    enum Session {
        Closed,
        Extended,
        Regular
    }

    /// @notice Batas dan biaya dasar sebuah pool.
    struct FeeBand {
        uint24 minFee;
        uint24 maxFee;
        /// Biaya saat kondisi normal: sesi reguler, volatilitas nol, atau harga di peg.
        uint24 baseFee;
        /// Tambahan untuk swap token0 -> token1.
        uint24 extraZeroForOne;
        /// Tambahan untuk swap token1 -> token0.
        uint24 extraOneForZero;
    }

    /// @notice Jadwal mingguan bursa acuan. Waktu dalam detik sejak tengah malam waktu lokal bursa.
    struct HoursParams {
        uint24 extendedFee;
        uint24 closedFee;
        /// Selisih waktu lokal bursa dari UTC dalam detik. Admin mengubahnya saat pergantian DST.
        int32 utcOffset;
        uint32 preOpen;
        uint32 regularOpen;
        uint32 regularClose;
        uint32 postClose;
    }

    struct VolParams {
        /// Tambahan biaya per tick pergerakan harga yang terakumulasi.
        uint24 feePerTick;
        /// Akumulator meluruh linear ke nol selama periode ini (detik).
        uint32 decayPeriod;
        uint32 maxAccumulator;
    }

    struct VolState {
        int24 lastTick;
        uint40 lastUpdate;
        uint32 accumulator;
    }

    struct PegParams {
        int24 pegTick;
        /// Jarak dari peg (tick) yang masih dikenai biaya dasar.
        uint24 deadband;
        /// Tambahan biaya per tick di luar deadband, hanya untuk swap yang menjauhkan harga dari peg.
        uint24 feePerTick;
    }

    struct FeeOverride {
        /// Pips added to the model's fee while the override is live; negative lowers it.
        int24 adjustment;
        uint40 expiry;
    }

    // ------------------------------------------------------------------
    // Konstanta dan penyimpanan
    // ------------------------------------------------------------------

    uint40 public constant MAX_OVERRIDE_TTL = 1 days;
    int32 internal constant MAX_UTC_OFFSET = 14 hours;
    uint256 internal constant DAY = 1 days;

    IPoolManager public immutable poolManager;
    /// @notice Batas keras biaya untuk semua pool hook ini. Tidak bisa diubah setelah deploy.
    uint24 public immutable HARD_CAP;

    mapping(PoolId => FeeModel) public modelOf;
    mapping(PoolId => FeeBand) public bandOf;
    mapping(PoolId => HoursParams) public hoursOf;
    mapping(PoolId => VolParams) public volParamsOf;
    mapping(PoolId => VolState) public volStateOf;
    mapping(PoolId => PegParams) public pegOf;
    mapping(PoolId => FeeOverride) public overrideOf;
    /// @notice Hari libur per pool. Kunci kedua = nomor hari lokal bursa sejak epoch Unix.
    mapping(PoolId => mapping(uint256 => bool)) public isHoliday;

    // ------------------------------------------------------------------
    // Event dan error
    // ------------------------------------------------------------------

    event PoolConfigured(PoolId indexed id, FeeModel model, FeeBand band);
    event HolidaySet(PoolId indexed id, uint256 indexed day, bool closed);
    event UtcOffsetSet(PoolId indexed id, int32 utcOffset);
    event OverrideSet(PoolId indexed id, int24 adjustment, uint40 expiry);
    event OverrideCleared(PoolId indexed id);

    error NotPoolManager();
    error HookNotImplemented();
    error InvalidHardCap();
    error WrongHook();
    error NotDynamicFee();
    error PoolNotConfigured();
    error InvalidBand();
    error InvalidSchedule();
    error InvalidParams();
    error AdjustmentOutsideBand();
    error InvalidTtl();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(IPoolManager _poolManager, address _authority, uint24 _hardCap) AccessManaged(_authority) {
        if (_hardCap == 0 || _hardCap > LPFeeLibrary.MAX_LP_FEE) revert InvalidHardCap();
        poolManager = _poolManager;
        HARD_CAP = _hardCap;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
    }

    function getHookPermissions() public pure virtual returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: true,
            afterInitialize: false,
            beforeAddLiquidity: false,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: false,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: false,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    // ------------------------------------------------------------------
    // Konfigurasi (peran admin)
    // ------------------------------------------------------------------

    function configureMarketHours(PoolKey calldata key, FeeBand calldata band, HoursParams calldata p)
        external
        restricted
    {
        if (
            p.preOpen > p.regularOpen || p.regularOpen >= p.regularClose || p.regularClose > p.postClose
                || p.postClose > DAY
        ) revert InvalidSchedule();
        _checkOffset(p.utcOffset);
        PoolId id = _setBand(key, FeeModel.MarketHours, band);
        hoursOf[id] = p;
    }

    function configureVolatility(PoolKey calldata key, FeeBand calldata band, VolParams calldata p)
        external
        restricted
    {
        if (p.decayPeriod == 0) revert InvalidParams();
        PoolId id = _setBand(key, FeeModel.Volatility, band);
        volParamsOf[id] = p;
    }

    function configurePegAware(PoolKey calldata key, FeeBand calldata band, PegParams calldata p)
        external
        restricted
    {
        if (p.pegTick < TickMath.MIN_TICK || p.pegTick > TickMath.MAX_TICK) revert InvalidParams();
        PoolId id = _setBand(key, FeeModel.PegAware, band);
        pegOf[id] = p;
    }

    /// @notice Menandai atau menghapus hari libur bursa untuk sebuah pool.
    function setHolidays(PoolId id, uint256[] calldata dayNumbers, bool closed) external restricted {
        for (uint256 i; i < dayNumbers.length; ++i) {
            isHoliday[id][dayNumbers[i]] = closed;
            emit HolidaySet(id, dayNumbers[i], closed);
        }
    }

    /// @notice Menggeser zona waktu bursa, dipakai saat pergantian DST.
    function setUtcOffset(PoolId id, int32 utcOffset) external restricted {
        if (modelOf[id] != FeeModel.MarketHours) revert PoolNotConfigured();
        _checkOffset(utcOffset);
        hoursOf[id].utcOffset = utcOffset;
        emit UtcOffsetSet(id, utcOffset);
    }

    // ------------------------------------------------------------------
    // Override (peran keeper dan darurat)
    // ------------------------------------------------------------------

    /// @notice Adds `adjustment` pips to the model's fee until the override expires. A negative
    /// value lowers the fee. It replaces any override already set for the pool.
    /// @dev The model keeps running underneath, and the result is still clamped to the pool's band,
    /// so the keeper can never take the fee outside it. An adjustment larger than the band is wide
    /// could only ever pin the fee to one edge and is rejected as a mistake. If the keeper stops,
    /// the pool is back on its model within `MAX_OVERRIDE_TTL`.
    function setOverride(PoolId id, int24 adjustment, uint40 ttl) external restricted {
        if (modelOf[id] == FeeModel.None) revert PoolNotConfigured();
        if (ttl == 0 || ttl > MAX_OVERRIDE_TTL) revert InvalidTtl();
        FeeBand storage band = bandOf[id];
        int256 width = int256(uint256(band.maxFee - band.minFee));
        if (adjustment == 0 || adjustment > width || adjustment < -width) revert AdjustmentOutsideBand();
        uint40 expiry = uint40(block.timestamp) + ttl;
        overrideOf[id] = FeeOverride({adjustment: adjustment, expiry: expiry});
        emit OverrideSet(id, adjustment, expiry);
    }

    /// @notice Ends a pool's override early. Meant for an emergency role separate from the keeper.

    function clearOverride(PoolId id) external restricted {
        delete overrideOf[id];
        emit OverrideCleared(id);
    }

    // ------------------------------------------------------------------
    // Hook
    // ------------------------------------------------------------------

    /// @dev Pool hanya boleh dibuat jika memakai biaya dinamis dan sudah dikonfigurasi admin.
    function beforeInitialize(address, PoolKey calldata key, uint160 sqrtPriceX96)
        external
        onlyPoolManager
        returns (bytes4)
    {
        if (!LPFeeLibrary.isDynamicFee(key.fee)) revert NotDynamicFee();
        PoolId id = key.toId();
        if (modelOf[id] == FeeModel.None) revert PoolNotConfigured();
        volStateOf[id] = VolState({
            lastTick: TickMath.getTickAtSqrtPrice(sqrtPriceX96),
            lastUpdate: uint40(block.timestamp),
            accumulator: 0
        });
        return IHooks.beforeInitialize.selector;
    }

    /// @dev Runs first in `beforeSwap`, for contracts that build on this hook.
    function _onSwap(PoolId id) internal virtual {}

    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        _onSwap(id);
        FeeModel model = modelOf[id];
        int24 tick;
        uint32 accumulator;

        if (model == FeeModel.Volatility) {
            (, tick,,) = poolManager.getSlot0(id);
            accumulator = _accumulatorAt(id, tick);
            volStateOf[id] = VolState({lastTick: tick, lastUpdate: uint40(block.timestamp), accumulator: accumulator});
        } else if (model == FeeModel.PegAware) {
            (, tick,,) = poolManager.getSlot0(id);
        }

        uint24 fee = _fee(id, model, params.zeroForOne, tick, accumulator);
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    // ------------------------------------------------------------------
    // Pembacaan
    // ------------------------------------------------------------------

    /// @notice Biaya yang akan dikenakan pada swap berikutnya untuk arah yang diberikan.
    function quoteFee(PoolKey calldata key, bool zeroForOne) external view returns (uint24) {
        PoolId id = key.toId();
        FeeModel model = modelOf[id];
        if (model == FeeModel.None) revert PoolNotConfigured();
        int24 tick;
        uint32 accumulator;
        if (model == FeeModel.Volatility) {
            (, tick,,) = poolManager.getSlot0(id);
            accumulator = _accumulatorAt(id, tick);
        } else if (model == FeeModel.PegAware) {
            (, tick,,) = poolManager.getSlot0(id);
        }
        return _fee(id, model, zeroForOne, tick, accumulator);
    }

    /// @notice Sesi bursa acuan sebuah pool jam bursa pada suatu waktu.
    function sessionAt(PoolId id, uint256 timestamp) public view returns (Session) {
        HoursParams storage p = hoursOf[id];
        uint256 local = uint256(int256(timestamp) + int256(p.utcOffset));
        uint256 day = local / DAY;
        uint256 dayOfWeek = (day + 4) % 7; // 0 = Minggu; 1 Januari 1970 adalah Kamis.
        if (dayOfWeek == 0 || dayOfWeek == 6 || isHoliday[id][day]) return Session.Closed;
        uint256 sec = local % DAY;
        if (sec >= p.regularOpen && sec < p.regularClose) return Session.Regular;
        if (sec >= p.preOpen && sec < p.postClose) return Session.Extended;
        return Session.Closed;
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    function _setBand(PoolKey calldata key, FeeModel model, FeeBand calldata band) internal returns (PoolId id) {
        if (address(key.hooks) != address(this)) revert WrongHook();
        if (!LPFeeLibrary.isDynamicFee(key.fee)) revert NotDynamicFee();
        if (band.maxFee > HARD_CAP || band.minFee > band.baseFee || band.baseFee > band.maxFee) revert InvalidBand();
        id = key.toId();
        modelOf[id] = model;
        bandOf[id] = band;
        emit PoolConfigured(id, model, band);
    }

    function _checkOffset(int32 utcOffset) internal pure {
        if (utcOffset < -MAX_UTC_OFFSET || utcOffset > MAX_UTC_OFFSET) revert InvalidParams();
    }

    /// @dev Akumulator volatilitas: pergerakan tick sejak swap terakhir ditambahkan dulu, lalu semuanya
    /// meluruh linear. Pergerakan itu terjadi pada swap terakhir (waktu `lastUpdate`), jadi ikut meluruh;
    /// tanpa ini swap pertama setelah jeda panjang akan membayar volatilitas yang sudah basi.
    function _accumulatorAt(PoolId id, int24 tick) internal view returns (uint32) {
        VolState memory s = volStateOf[id];
        VolParams memory p = volParamsOf[id];
        if (s.lastUpdate == 0) return 0;

        uint256 elapsed = block.timestamp - s.lastUpdate;
        if (elapsed >= p.decayPeriod) return 0;
        int256 move = int256(tick) - int256(s.lastTick);
        uint256 total = uint256(s.accumulator) + uint256(move < 0 ? -move : move);
        if (total > p.maxAccumulator) total = p.maxAccumulator;
        return uint32(total * (p.decayPeriod - elapsed) / p.decayPeriod);
    }

    function _fee(PoolId id, FeeModel model, bool zeroForOne, int24 tick, uint32 accumulator)
        internal
        view
        returns (uint24)
    {
        FeeBand memory band = bandOf[id];
        FeeOverride memory o = overrideOf[id];
        uint256 fee;

        if (model == FeeModel.MarketHours) {
            Session s = sessionAt(id, block.timestamp);
            fee = s == Session.Regular
                ? band.baseFee
                : s == Session.Extended ? hoursOf[id].extendedFee : hoursOf[id].closedFee;
        } else if (model == FeeModel.Volatility) {
            fee = uint256(band.baseFee) + uint256(accumulator) * volParamsOf[id].feePerTick;
        } else if (model == FeeModel.PegAware) {
            fee = band.baseFee + _pegSurcharge(pegOf[id], tick, zeroForOne);
        } else {
            revert PoolNotConfigured();
        }
        fee += zeroForOne ? band.extraZeroForOne : band.extraOneForZero;

        // The keeper's adjustment sits on top of the model and under the band.
        if (block.timestamp < o.expiry) {
            int256 adjusted = int256(fee) + o.adjustment;
            fee = adjusted > 0 ? uint256(adjusted) : 0;
        }

        if (fee < band.minFee) fee = band.minFee;
        if (fee > band.maxFee) fee = band.maxFee;
        if (fee > HARD_CAP) fee = HARD_CAP;
        return uint24(fee);
    }

    /// @dev Swap token0 -> token1 menurunkan tick. Tambahan hanya dikenakan bila swap mendorong harga
    /// makin jauh dari peg; swap yang mengembalikan harga ke peg membayar biaya dasar.
    function _pegSurcharge(PegParams memory p, int24 tick, bool zeroForOne) internal pure returns (uint256) {
        int256 distance = int256(tick) - int256(p.pegTick);
        uint256 absDistance = uint256(distance < 0 ? -distance : distance);
        if (absDistance <= p.deadband) return 0;
        bool worsening = distance < 0 ? zeroForOne : !zeroForOne;
        return worsening ? (absDistance - p.deadband) * p.feePerTick : 0;
    }

    // ------------------------------------------------------------------
    // Fungsi hook yang tidak dipakai
    // ------------------------------------------------------------------

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        virtual
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, int128)
    {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }
}
