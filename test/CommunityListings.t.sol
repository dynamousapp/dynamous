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
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {IAccessManaged} from "@openzeppelin/contracts/access/manager/IAccessManaged.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {CommunityListings} from "../src/CommunityListings.sol";

contract CommunityListingsTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint64 constant LISTER_ROLE = 6;

    AccessManager authority;
    LiquidityHook hook;
    CommunityListings listings;
    MockERC20 quote;
    address anyone = makeAddr("anyone");

    function setUp() public {
        deployFreshManagerAndRouters();
        authority = new AccessManager(address(this));
        address hookAddress = address(
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG)
                ^ (uint160(0x4444) << 144)
        );
        deployCodeTo("LiquidityHook.sol:LiquidityHook", abi.encode(manager, address(authority), uint24(50_000)), hookAddress);
        hook = LiquidityHook(hookAddress);
        quote = new MockERC20("Quote", "USDG", 6);
        listings = new CommunityListings(hook, address(quote));

        // What the admin does once: giving pools a volatility model becomes its own role,
        // held by the listings contract and by the admin.
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = DynamicFeeHook.configureVolatility.selector;
        authority.setTargetFunctionRole(address(hook), selectors, LISTER_ROLE);
        authority.grantRole(LISTER_ROLE, address(listings), 0);
        authority.grantRole(LISTER_ROLE, address(this), 0);
    }

    function _token(string memory symbol) internal returns (MockERC20) {
        return new MockERC20(symbol, symbol, 18);
    }

    function test_anyoneCanListAToken() public {
        MockERC20 token = _token("MEME");
        vm.warp(1_800_000_000);
        vm.prank(anyone);
        PoolId id = listings.list(address(token), SQRT_PRICE_1_1);

        (uint160 sqrtPrice,,,) = manager.getSlot0(id);
        assertEq(sqrtPrice, SQRT_PRICE_1_1, "pool created at the given price");
        assertEq(uint8(hook.modelOf(id)), uint8(DynamicFeeHook.FeeModel.Volatility));
        (uint24 minFee, uint24 maxFee, uint24 baseFee,,) = hook.bandOf(id);
        assertEq(minFee, 3000);
        assertEq(baseFee, 3000);
        assertEq(maxFee, 30_000);
        assertEq(hook.quoteFee(listings.keyOf(address(token)), true), 3000, "calm market charges the base fee");

        assertEq(listings.count(), 1);
        assertEq(listings.indexOf(address(token)), 1);
        CommunityListings.Listing[] memory all = listings.page(0, 10);
        assertEq(all.length, 1);
        assertEq(all[0].token, address(token));
        assertEq(all[0].lister, anyone);
        assertEq(all[0].listedAt, 1_800_000_000);
    }

    function test_keyPutsTheLowerAddressFirst() public {
        for (uint256 i = 0; i < 6; i++) {
            MockERC20 token = _token("T");
            PoolKey memory key = listings.keyOf(address(token));
            assertTrue(Currency.unwrap(key.currency0) < Currency.unwrap(key.currency1));
            assertTrue(Currency.unwrap(key.currency0) == address(quote) || Currency.unwrap(key.currency1) == address(quote));
            assertEq(PoolId.unwrap(listings.list(address(token), SQRT_PRICE_1_1)), PoolId.unwrap(key.toId()));
        }
        assertEq(listings.count(), 6);
    }

    function test_aTokenIsListedOnce() public {
        MockERC20 token = _token("MEME");
        listings.list(address(token), SQRT_PRICE_1_1);
        vm.expectRevert(CommunityListings.AlreadyListed.selector);
        vm.prank(anyone);
        listings.list(address(token), SQRT_PRICE_2_1);
        (, uint24 maxFee,,,) = hook.bandOf(listings.keyOf(address(token)).toId());
        assertEq(maxFee, 30_000);
    }

    function test_anAdminMarketCannotBeTakenOver() public {
        // The admin gave this pool a tight band. It has no pool yet, which is the moment a listing could try to replace it.
        MockERC20 token = _token("NVDA");
        PoolKey memory key = listings.keyOf(address(token));
        hook.configureVolatility(key, DynamicFeeHook.FeeBand(500, 10_000, 500, 0, 0), DynamicFeeHook.VolParams(10, 1 hours, 5000));

        vm.expectRevert(CommunityListings.AlreadyListed.selector);
        vm.prank(anyone);
        listings.list(address(token), SQRT_PRICE_1_1);

        (, uint24 maxFee, uint24 baseFee,,) = hook.bandOf(key.toId());
        assertEq(baseFee, 500);
        assertEq(maxFee, 10_000);
        assertEq(listings.count(), 0);
    }

    function test_refusesTheQuoteTokenNativeAndPlainAddresses() public {
        vm.expectRevert(CommunityListings.QuoteToken.selector);
        listings.list(address(quote), SQRT_PRICE_1_1);
        vm.expectRevert(CommunityListings.NativeNotSupported.selector);
        listings.list(address(0), SQRT_PRICE_1_1);
        vm.expectRevert(CommunityListings.NotAContract.selector);
        listings.list(makeAddr("wallet"), SQRT_PRICE_1_1);
    }

    function test_aBadPriceListsNothing() public {
        MockERC20 token = _token("MEME");
        vm.expectRevert();
        listings.list(address(token), 1);
        assertEq(listings.count(), 0);
        assertEq(uint8(hook.modelOf(listings.keyOf(address(token)).toId())), uint8(DynamicFeeHook.FeeModel.None), "nothing left configured");
        // And the token can still be listed properly afterwards.
        listings.list(address(token), SQRT_PRICE_1_1);
        assertEq(listings.count(), 1);
    }

    function test_doesNothingWithoutTheRole() public {
        authority.revokeRole(LISTER_ROLE, address(listings));
        MockERC20 token = _token("MEME");
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, address(listings)));
        listings.list(address(token), SQRT_PRICE_1_1);
    }

    function test_theRoleReachesNothingElseOnTheHook() public {
        // Holding the listing role must not let an account pause the hook, set overrides or change other models.
        address holder = makeAddr("holder");
        authority.grantRole(LISTER_ROLE, holder, 0);
        MockERC20 token = _token("MEME");
        PoolKey memory key = listings.keyOf(address(token));
        vm.startPrank(holder);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, holder));
        hook.setPaused(true);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, holder));
        hook.setOverride(key.toId(), 100, 1 hours);
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, holder));
        hook.configurePegAware(key, DynamicFeeHook.FeeBand(500, 10_000, 500, 0, 0), DynamicFeeHook.PegParams(0, 10, 10));
        vm.stopPrank();
    }

    function test_theBandFollowsALowerHardCap() public {
        address low = address(
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG) ^ (uint160(0x5555) << 144)
        );
        deployCodeTo("LiquidityHook.sol:LiquidityHook", abi.encode(manager, address(authority), uint24(2000)), low);
        CommunityListings other = new CommunityListings(LiquidityHook(low), address(quote));
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = DynamicFeeHook.configureVolatility.selector;
        authority.setTargetFunctionRole(low, selectors, LISTER_ROLE);
        authority.grantRole(LISTER_ROLE, address(other), 0);

        MockERC20 token = _token("MEME");
        PoolId id = other.list(address(token), SQRT_PRICE_1_1);
        (uint24 minFee, uint24 maxFee, uint24 baseFee,,) = LiquidityHook(low).bandOf(id);
        assertEq(maxFee, 2000);
        assertEq(baseFee, 2000);
        assertEq(minFee, 2000);
    }

    function test_pagesThroughTheList() public {
        address[] memory tokens = new address[](5);
        for (uint256 i = 0; i < 5; i++) {
            tokens[i] = address(_token("T"));
            listings.list(tokens[i], SQRT_PRICE_1_1);
        }
        CommunityListings.Listing[] memory middle = listings.page(1, 3);
        assertEq(middle.length, 3);
        assertEq(middle[0].token, tokens[1]);
        assertEq(middle[2].token, tokens[3]);
        assertEq(listings.page(4, 10).length, 1);
        assertEq(listings.page(5, 10).length, 0);
        assertEq(listings.page(99, 1).length, 0);
    }
}
