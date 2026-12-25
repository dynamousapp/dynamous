// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {ConfigureMarkets} from "../script/ConfigureMarkets.s.sol";
import {MarketLib} from "../script/MarketLib.sol";

contract StubToken {
    string public symbol;
    uint8 public decimals;

    function set(string memory _symbol, uint8 _decimals) external {
        symbol = _symbol;
        decimals = _decimals;
    }
}

contract StubFeed {
    int256 answer;
    uint256 updatedAt;

    function set(int256 _answer, uint256 _updatedAt) external {
        answer = _answer;
        updatedAt = _updatedAt;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

contract ConfigureMarketsTest is Test, Deployers {
    using StateLibrary for IPoolManager;

    string constant CATALOGUE = "test/fixtures/catalogue.json";
    string out;

    address constant QUOTE = address(uint160(0xB00001));
    address constant FEED = address(uint160(0xA0001));
    address constant GOLD = address(uint160(0xA0002));
    address constant WETH = address((uint160(0xFF) << 152) | 0xA0003);
    address constant TINY = address(uint160(0xA0004));
    address constant NOPX = address(uint160(0xA0005));
    address constant REAL = address(uint160(0xA0006));
    address constant GONE = address(uint160(0xA0007));
    address constant STAL = address(uint160(0xA0008));

    LiquidityHook hook;
    ConfigureMarkets script;

    function setUp() public {
        vm.warp(1_797_206_400);
        deployFreshManagerAndRouters();

        script = new ConfigureMarkets();
        AccessManager authority = new AccessManager(address(script));
        address hookAddress = address(
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG)
                ^ (uint160(0x4444) << 144)
        );
        deployCodeTo("LiquidityHook.sol:LiquidityHook", abi.encode(manager, address(authority), uint24(50_000)), hookAddress);
        hook = LiquidityHook(hookAddress);

        _token(QUOTE, "USDG", 6);
        _token(FEED, "FEED", 18);
        _token(GOLD, "GOLD", 18);
        _token(WETH, "WETH", 18);
        _token(TINY, "TINY", 9);
        _token(NOPX, "NOPX", 18);
        _token(REAL, "FAKE", 18);
        _token(STAL, "STAL", 18);
        // $123.45 from a fresh feed; a five-day-old answer on the other.
        _feed(address(uint160(0xF0001)), 123.45e8, block.timestamp - 1 hours);
        _feed(address(uint160(0xF0008)), 50e8, block.timestamp - 5 days);
    }

    function _token(address at, string memory symbol, uint8 decimals) internal {
        vm.etch(at, address(new StubToken()).code);
        StubToken(at).set(symbol, decimals);
    }

    function _feed(address at, int256 answer, uint256 updatedAt) internal {
        vm.etch(at, address(new StubFeed()).code);
        StubFeed(at).set(answer, updatedAt);
    }

    function _key(address base) internal view returns (PoolKey memory) {
        (address a, address b) = base < QUOTE ? (base, QUOTE) : (QUOTE, base);
        return PoolKey(Currency.wrap(a), Currency.wrap(b), LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(hook)));
    }

    /// The pool's price in quote tokens per base token, times 1e6, for the given decimals.
    function _priceE6(address base, uint8 decimals) internal view returns (uint256) {
        (uint160 sqrtPrice,,,) = manager.getSlot0(_key(base).toId());
        if (sqrtPrice == 0) return 0;
        // token1 per token0, scaled by 2^128. The quote token has 6 decimals, like the 1e6 scale.
        uint256 ratio = FullMath.mulDiv(sqrtPrice, sqrtPrice, 1 << 64);
        return base < QUOTE
            ? FullMath.mulDiv(ratio, 10 ** decimals, 1 << 128)
            : FullMath.mulDiv(10 ** decimals, 1 << 128, ratio);
    }

    /// Tests run side by side, so each writes its own file.
    function _run() internal {
        out = string.concat("deployments/test-", vm.toString(uint256(uint32(msg.sig))), ".json");
        script.configureAll(hook, CATALOGUE, out, -5 hours);
    }

    function _cleanUp() internal {
        vm.removeFile(out);
    }

    function test_configure_setsModelsAndPrices() public {
        _run();

        assertEq(uint8(hook.modelOf(_key(FEED).toId())), uint8(DynamicFeeHook.FeeModel.MarketHours));
        assertEq(uint8(hook.modelOf(_key(GOLD).toId())), uint8(DynamicFeeHook.FeeModel.MarketHours));
        assertEq(uint8(hook.modelOf(_key(NOPX).toId())), uint8(DynamicFeeHook.FeeModel.MarketHours));
        assertEq(uint8(hook.modelOf(_key(WETH).toId())), uint8(DynamicFeeHook.FeeModel.Volatility));
        assertEq(uint8(hook.modelOf(_key(TINY).toId())), uint8(DynamicFeeHook.FeeModel.Volatility));

        // Prices land where the catalogue or the feed puts them, whatever the decimals and token order.
        assertApproxEqRel(_priceE6(FEED, 18), 123.45e6, 1e12);
        assertApproxEqRel(_priceE6(GOLD, 18), 400e6, 1e12);
        assertApproxEqRel(_priceE6(WETH, 18), 3000e6, 1e12);
        assertApproxEqAbs(_priceE6(TINY, 9), 42, 1);
        // Both token orders are covered.
        assertTrue(WETH > QUOTE && GOLD < QUOTE);
        _cleanUp();
    }

    function test_configure_skipsWhatItCannotVerify() public {
        _run();
        // A different on-chain symbol, and an address without code: nothing is set.
        assertEq(uint8(hook.modelOf(_key(REAL).toId())), uint8(DynamicFeeHook.FeeModel.None));
        assertEq(uint8(hook.modelOf(_key(GONE).toId())), uint8(DynamicFeeHook.FeeModel.None));
        assertEq(script.skipped(), 2);
        // No price, or only a stale feed: the fee model is set but the pool stays closed.
        assertEq(_priceE6(NOPX, 18), 0);
        assertEq(_priceE6(STAL, 18), 0);
        assertEq(uint8(hook.modelOf(_key(STAL).toId())), uint8(DynamicFeeHook.FeeModel.MarketHours));
        assertEq(script.configured(), 6);
        assertEq(script.opened(), 4);
        _cleanUp();
    }

    function test_configure_canRunAgain() public {
        _run();
        // The stale feed comes back; a second run opens that pool and touches nothing else.
        _feed(address(uint160(0xF0008)), 50e8, block.timestamp);
        (uint160 before,,,) = manager.getSlot0(_key(GOLD).toId());
        _run();
        assertEq(script.configured(), 6);
        assertEq(script.opened(), 5);
        assertApproxEqRel(_priceE6(STAL, 18), 50e6, 1e12);
        (uint160 afterwards,,,) = manager.getSlot0(_key(GOLD).toId());
        assertEq(afterwards, before);
        _cleanUp();
    }

    function test_configure_writesTheMarketList() public {
        _run();
        string memory json = vm.readFile(out);
        assertEq(vm.parseJsonString(json, "[0].base"), "FEED");
        assertEq(vm.parseJsonUint(json, "[0].quoteDecimals"), 6);
        assertEq(vm.parseJsonBool(json, "[0].opened"), true);
        assertEq(vm.parseJsonString(json, "[4].base"), "NOPX");
        assertEq(vm.parseJsonBool(json, "[4].opened"), false);
        // Six verified assets are listed; the two skipped ones are not.
        assertEq(vm.parseJsonString(json, "[5].base"), "STAL");
        assertEq(vm.parseJsonUint(json, "[3].baseDecimals"), 9);
        _cleanUp();
    }

    function test_configure_rejectsAnotherChainsCatalogue() public {
        vm.chainId(4663);
        vm.expectRevert("catalogue is for another chain");
        _run();
    }

    /// The real catalogue decodes, and every entry has what the script needs.
    function test_catalogue_robinhoodChainParses() public view {
        string memory json = vm.readFile("markets/robinhood-4663.json");
        ConfigureMarkets.Asset[] memory assets = abi.decode(vm.parseJson(json, ".markets"), (ConfigureMarkets.Asset[]));
        assertGt(assets.length, 190);
        assertEq(vm.parseJsonUint(json, ".chainId"), 4663);
        uint256 withFeed;
        for (uint256 i; i < assets.length; ++i) {
            assertTrue(assets[i].addr != address(0));
            assertGt(bytes(assets[i].symbol).length, 0);
            bytes32 category = keccak256(bytes(assets[i].category));
            assertTrue(
                category == keccak256("stock") || category == keccak256("etf") || category == keccak256("commodity")
                    || category == keccak256("crypto") || category == keccak256("community")
            );
            if (assets[i].feed != address(0)) ++withFeed;
            for (uint256 j; j < i; ++j) assertTrue(assets[j].addr != assets[i].addr);
        }
        assertGt(withFeed, 30);
    }

    function testFuzz_sqrtPrice_matchesThePrice(uint256 priceE6, uint8 baseDecimals, bool baseFirst) public pure {
        priceE6 = bound(priceE6, 100, 1e15);
        baseDecimals = uint8(bound(baseDecimals, 6, 18));
        uint160 sqrtPrice = MarketLib.sqrtPriceX96(priceE6, baseDecimals, 6, baseFirst);
        // Squaring the result gives back the raw ratio.
        uint256 ratio = FullMath.mulDiv(sqrtPrice, sqrtPrice, 1 << 64);
        uint256 back = baseFirst
            ? FullMath.mulDiv(ratio, 10 ** baseDecimals, 1 << 128)
            : FullMath.mulDiv(10 ** baseDecimals, 1 << 128, ratio);
        assertApproxEqRel(back, priceE6, 0.02e18);
        assertGt(sqrtPrice, TickMath.MIN_SQRT_PRICE);
    }
}
