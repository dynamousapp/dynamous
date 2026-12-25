// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {MarketLib} from "./MarketLib.sol";

interface IVotable {
    function setVotable(PoolId[] calldata pools, bool allowed) external;
}

interface IToken {
    function symbol() external view returns (string memory);
    function decimals() external view returns (uint8);
}

interface IPriceFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @notice Sets a fee model for every asset in a catalogue and opens its pool against the quote
/// token. Run it as the hook's admin, after the protocol is deployed.
///
/// An asset is skipped, with a line in the output, when its address has no code or its on-chain
/// symbol differs from the catalogue. A pool is opened only when a starting price is known: from
/// the asset's price feed if it has a fresh one, otherwise from `priceE6` in the catalogue. Assets
/// without a price get their fee model and can be opened by running the script again later. The
/// script only does what is still missing, so it is safe to run more than once.
///
/// Environment:
///   HOOK        the deployed hook (required)
///   CATALOGUE   path of the catalogue (default markets/robinhood-<chainId>.json)
///   UTC_OFFSET  New York's offset from UTC in hours (default -5; use -4 during daylight saving)
///   VOTER       the deployed voter (optional). When given, every open pool of the catalogue is
///               allowed for voting; the broadcaster must be the admin.
///
/// The starting price only matters until the first liquidity arrives. Whoever adds liquidity first
/// should check the pool price against the real price before depositing.
contract ConfigureMarkets is Script {
    using StateLibrary for IPoolManager;

    struct Asset {
        address addr;
        string category;
        address feed;
        string name;
        uint256 priceE6;
        string symbol;
    }

    /// A feed older than this is ignored. Stock feeds stop over a long weekend.
    uint256 constant MAX_FEED_AGE = 4 days;

    uint256 public configured;
    uint256 public opened;
    uint256 public skipped;
    /// Pools of the catalogue that are open after the run.
    PoolId[] public openPools;

    function run() external {
        DynamicFeeHook hook = DynamicFeeHook(vm.envAddress("HOOK"));
        string memory path =
            vm.envOr("CATALOGUE", string.concat("markets/robinhood-", vm.toString(block.chainid), ".json"));
        int32 utcOffset = int32(vm.envOr("UTC_OFFSET", int256(-5)) * 1 hours);

        vm.startBroadcast();
        configureAll(hook, path, string.concat("deployments/", vm.toString(block.chainid), "-markets.json"), utcOffset);
        address voter = vm.envOr("VOTER", address(0));
        if (voter != address(0) && openPools.length > 0) IVotable(voter).setVotable(openPools, true);
        vm.stopBroadcast();
    }

    function configureAll(DynamicFeeHook hook, string memory path, string memory out, int32 utcOffset) public {
        string memory json = vm.readFile(path);
        uint256 chainId = vm.parseJsonUint(json, ".chainId");
        require(chainId == block.chainid, "catalogue is for another chain");
        address quote = vm.parseJsonAddress(json, ".quote");
        string memory quoteSymbol = vm.parseJsonString(json, ".quoteSymbol");
        Asset[] memory assets = abi.decode(vm.parseJson(json, ".markets"), (Asset[]));

        require(quote.code.length > 0, "quote token has no code");
        require(_same(IToken(quote).symbol(), quoteSymbol), "quote token symbol mismatch");
        uint8 quoteDecimals = IToken(quote).decimals();
        IPoolManager manager = hook.poolManager();

        vm.writeFile(out, "[\n");
        bool first = true;
        for (uint256 i; i < assets.length; ++i) {
            Asset memory a = assets[i];
            if (a.addr.code.length == 0) {
                console2.log("skipped, no contract at the address:", a.symbol);
                ++skipped;
                continue;
            }
            if (!_same(IToken(a.addr).symbol(), a.symbol)) {
                console2.log("skipped, on-chain symbol differs:", a.symbol);
                ++skipped;
                continue;
            }
            uint8 decimals = IToken(a.addr).decimals();
            bool baseIsCurrency0 = a.addr < quote;
            PoolKey memory key = PoolKey(
                Currency.wrap(baseIsCurrency0 ? a.addr : quote),
                Currency.wrap(baseIsCurrency0 ? quote : a.addr),
                LPFeeLibrary.DYNAMIC_FEE_FLAG,
                MarketLib.TICK_SPACING,
                IHooks(address(hook))
            );
            PoolId id = key.toId();

            if (hook.modelOf(id) == DynamicFeeHook.FeeModel.None) {
                MarketLib.configure(hook, key, a.category, utcOffset);
                ++configured;
            }
            (uint160 sqrtPrice,,,) = manager.getSlot0(id);
            if (sqrtPrice == 0) {
                uint256 priceE6 = _price(a);
                if (priceE6 == 0) {
                    console2.log("fee model set, not opened (no price):", a.symbol);
                } else {
                    sqrtPrice = MarketLib.sqrtPriceX96(priceE6, decimals, quoteDecimals, baseIsCurrency0);
                    manager.initialize(key, sqrtPrice);
                    ++opened;
                }
            }

            if (sqrtPrice != 0) openPools.push(id);

            vm.writeLine(out, string.concat(first ? "" : ",", _entry(a, quote, quoteSymbol, decimals, quoteDecimals, sqrtPrice != 0)));
            first = false;
        }
        vm.writeLine(out, "]");
        console2.log("fee models set:", configured);
        console2.log("pools opened:", opened);
        console2.log("skipped:", skipped);
    }

    /// The asset's price in quote tokens times 1e6, or 0 when none is known.
    function _price(Asset memory a) internal view returns (uint256) {
        if (a.feed != address(0) && a.feed.code.length > 0) {
            try IPriceFeed(a.feed).latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
                if (answer > 0 && block.timestamp - updatedAt <= MAX_FEED_AGE) {
                    return uint256(answer) * 1e6 / 10 ** IPriceFeed(a.feed).decimals();
                }
            } catch {}
        }
        return a.priceE6;
    }

    function _entry(
        Asset memory a,
        address quote,
        string memory quoteSymbol,
        uint8 decimals,
        uint8 quoteDecimals,
        bool isOpen
    ) internal pure returns (string memory) {
        bool baseIsCurrency0 = a.addr < quote;
        string memory head = string.concat(
            '  {"base": "', a.symbol, '", "quote": "', quoteSymbol, '", "name": "', a.name, '", "category": "', a.category
        );
        string memory tokens = string.concat(
            '", "baseToken": "',
            vm.toString(a.addr),
            '", "quoteToken": "',
            vm.toString(quote),
            '", "currency0": "',
            vm.toString(baseIsCurrency0 ? a.addr : quote),
            '", "currency1": "',
            vm.toString(baseIsCurrency0 ? quote : a.addr)
        );
        return string.concat(
            head,
            tokens,
            '", "feed": "',
            vm.toString(a.feed),
            '", "tickSpacing": ',
            vm.toString(int256(MarketLib.TICK_SPACING)),
            ', "baseDecimals": ',
            vm.toString(uint256(decimals)),
            ', "quoteDecimals": ',
            vm.toString(uint256(quoteDecimals)),
            ', "opened": ',
            isOpen ? "true" : "false",
            "}"
        );
    }

    function _same(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
