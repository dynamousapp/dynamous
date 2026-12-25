// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script} from "forge-std/Script.sol";
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {SwapRouter} from "../src/SwapRouter.sol";
import {StateView} from "v4-periphery/src/lens/StateView.sol";
import {HookMiner} from "v4-periphery/test/shared/HookMiner.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {MarketLib} from "./MarketLib.sol";
import {TestPriceFeed} from "./TestPriceFeed.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {GovToken} from "../src/ve/GovToken.sol";
import {VotingEscrow, IVoteLedger} from "../src/ve/VotingEscrow.sol";
import {Voter} from "../src/ve/Voter.sol";
import {Gauge} from "../src/ve/Gauge.sol";
import {Minter} from "../src/ve/Minter.sol";
import {RebaseDistributor} from "../src/ve/RebaseDistributor.sol";

/// @notice For a local network (anvil) only: PoolManager, hook, test tokens and eight example
/// markets across the asset categories, each with liquidity deposited by the deployer.
/// Set EXTRA_MARKETS to add that many more test stock markets.
contract DeployLocal is Script {
    uint24 constant HARD_CAP = 50_000;
    string constant OUT = "dapp/src/generated/deployment.json";

    IPoolManager manager;
    LiquidityHook hook;
    MockERC20 usdg;
    GovToken gov;
    VotingEscrow ve;
    Voter voter;
    Gauge gauge;
    Minter minter;
    RebaseDistributor rebases;
    uint64 constant VOTER_ROLE = 3;
    uint64 constant MINTER_ROLE = 4;
    uint64 constant EMISSION_ROLE = 5;

    function run() external {
        vm.startBroadcast();
        address deployer = msg.sender;

        manager = IPoolManager(address(new PoolManager(deployer)));
        SwapRouter swapRouter = new SwapRouter(manager);
        StateView stateView = new StateView(manager);
        AccessManager authority = new AccessManager(deployer);

        bytes memory args = abi.encode(manager, address(authority), HARD_CAP);
        (address expected, bytes32 salt) = HookMiner.find(
            CREATE2_FACTORY,
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG),
            type(LiquidityHook).creationCode,
            args
        );
        hook = new LiquidityHook{salt: salt}(manager, address(authority), HARD_CAP);
        require(address(hook) == expected, "alamat hook tidak cocok");

        // The quote token has 6 decimals, like most dollar stablecoins; the others have 18.
        usdg = _token("Test Dollar", "USDG", 6, deployer, swapRouter);
        Spec[8] memory specs = [
            Spec("NVIDIA (test)", "NVDA", "stock", 180e6, 60, 6000, 4_000_000e6),
            Spec("Apple (test)", "AAPL", "stock", 250e6, 60, 6000, 3_000_000e6),
            Spec("S&P 500 fund (test)", "SPY", "etf", 680e6, 60, 6000, 5_000_000e6),
            Spec("Gold fund (test)", "GLD", "commodity", 400e6, 60, 6000, 2_000_000e6),
            Spec("Silver fund (test)", "SLV", "commodity", 50e6, 60, 6000, 1_000_000e6),
            Spec("Wrapped Ether (test)", "WETH", "crypto", 3000e6, 60, 6000, 6_000_000e6),
            Spec("Community token (test)", "MEME", "community", 4200, 60, 12_000, 200_000e6),
            Spec("Stablecoin (test)", "aUSD", "stable", 1e6, 1, 100, 10_000_000e6)
        ];
        string memory list;
        for (uint256 i; i < specs.length; ++i) {
            list = string.concat(list, i == 0 ? "" : ",\n", _list(specs[i], deployer, swapRouter));
        }
        // Extra look-alike stock markets, for trying the dApp at the size of a real catalogue.
        uint256 extra = vm.envOr("EXTRA_MARKETS", uint256(0));
        for (uint256 i; i < extra; ++i) {
            string memory symbol = string.concat("T", vm.toString(100 + i));
            Spec memory spec = Spec(string.concat("Test stock ", vm.toString(i + 1)), symbol, "stock", (20 + i) * 1e6, 60, 6000, 100_000e6);
            list = string.concat(list, ",\n", _list(spec, deployer, swapRouter));
        }

        _deployVe(authority, deployer);

        vm.stopBroadcast();

        string memory json = string.concat(
            '{\n  "chainId": ',
            vm.toString(block.chainid),
            ',\n  "poolManager": "',
            vm.toString(address(manager)),
            '",\n  "stateView": "',
            vm.toString(address(stateView)),
            '",\n  "swapRouter": "',
            vm.toString(address(swapRouter)),
            '",\n  "hook": "',
            vm.toString(address(hook)),
            '",\n  "authority": "',
            vm.toString(address(authority)),
            '",\n  "govToken": "',
            vm.toString(address(gov)),
            '",\n  "votingEscrow": "',
            vm.toString(address(ve)),
            '",\n  "voter": "',
            vm.toString(address(voter)),
            '",\n  "gauge": "',
            vm.toString(address(gauge)),
            '",\n  "minter": "',
            vm.toString(address(minter)),
            '",\n  "rebaseDistributor": "',
            vm.toString(address(rebases)),
            '",\n  "markets": [\n'
        );
        vm.writeFile(OUT, string.concat(json, list, "\n  ]\n}\n"));
    }

    /// Governance token, vote escrow and voter. The voter is the only account allowed to pull the
    /// hook's voter fees. One million test tokens go to the deployer so the Vote page can be tried.
    function _deployVe(AccessManager authority, address deployer) internal {
        gov = new GovToken(address(authority));
        ve = new VotingEscrow(IERC20(address(gov)));
        voter = new Voter(ve, hook, address(authority));
        ve.setVoter(IVoteLedger(address(voter)));

        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = LiquidityHook.sweepVoterFees.selector;
        authority.setTargetFunctionRole(address(hook), selectors, VOTER_ROLE);
        authority.grantRole(VOTER_ROLE, address(voter), 0);
        voter.setIncentiveToken(address(usdg), true);
        voter.setIncentiveToken(address(gov), true);

        gov.mint(deployer, 1_000_000 ether);
        gov.approve(address(ve), type(uint256).max);
        gov.approve(address(voter), type(uint256).max);
        usdg.approve(address(voter), type(uint256).max);

        // Fee overrides: on the local network the deployer plays both keeper and emergency.
        selectors[0] = DynamicFeeHook.setOverride.selector;
        authority.setTargetFunctionRole(address(hook), selectors, 1);
        selectors[0] = DynamicFeeHook.clearOverride.selector;
        authority.setTargetFunctionRole(address(hook), selectors, 2);
        authority.grantRole(1, deployer, 0);
        authority.grantRole(2, deployer, 0);

        // Emissions: from here on only the minter can mint, and only it can feed the gauge.
        gauge = new Gauge(IERC20(address(gov)), voter, address(authority));
        rebases = new RebaseDistributor(IERC20(address(gov)), voter, address(authority));
        minter = new Minter(gov, voter, gauge, rebases);
        hook.setStakeListener(gauge);
        selectors[0] = GovToken.mint.selector;
        authority.setTargetFunctionRole(address(gov), selectors, MINTER_ROLE);
        authority.grantRole(MINTER_ROLE, address(minter), 0);
        selectors[0] = Gauge.notifyEmission.selector;
        authority.setTargetFunctionRole(address(gauge), selectors, EMISSION_ROLE);
        selectors[0] = RebaseDistributor.notify.selector;
        authority.setTargetFunctionRole(address(rebases), selectors, EMISSION_ROLE);
        authority.grantRole(EMISSION_ROLE, address(minter), 0);
    }

    struct Spec {
        string name;
        string symbol;
        string category;
        /// Price in USDG times 1e6.
        uint256 priceE6;
        int24 tickSpacing;
        /// Half the width of the seeded range, in ticks.
        int24 halfRange;
        /// USDG put into the seeded position; the matching base amount follows from the range.
        uint256 quoteAmount;
    }

    function _token(string memory name, string memory symbol, uint8 decimals, address to, SwapRouter swapRouter)
        internal
        returns (MockERC20 token)
    {
        token = new MockERC20(name, symbol, decimals);
        token.mint(to, 1e12 * 10 ** decimals);
        token.approve(address(hook), type(uint256).max);
        token.approve(address(swapRouter), type(uint256).max);
    }

    /// Deploys a test token, sets its market's fee model, opens the pool with liquidity from the
    /// deployer and returns the market's entry for the dApp.
    function _list(Spec memory spec, address deployer, SwapRouter swapRouter) internal returns (string memory) {
        MockERC20 base = _token(spec.name, spec.symbol, 18, deployer, swapRouter);
        bool baseIsCurrency0 = address(base) < address(usdg);
        PoolKey memory key = PoolKey(
            Currency.wrap(baseIsCurrency0 ? address(base) : address(usdg)),
            Currency.wrap(baseIsCurrency0 ? address(usdg) : address(base)),
            LPFeeLibrary.DYNAMIC_FEE_FLAG,
            spec.tickSpacing,
            IHooks(address(hook))
        );
        uint160 sqrtPrice = MarketLib.sqrtPriceX96(spec.priceE6, 18, 6, baseIsCurrency0);
        int24 tick = TickMath.getTickAtSqrtPrice(sqrtPrice);

        if (keccak256(bytes(spec.category)) == keccak256("stable")) {
            // 0.01% at the peg, rising as the price leaves it.
            hook.configurePegAware(
                key,
                DynamicFeeHook.FeeBand(100, 5000, 100, 0, 0),
                DynamicFeeHook.PegParams({pegTick: tick, deadband: 5, feePerTick: 20})
            );
        } else {
            MarketLib.configure(hook, key, spec.category, -5 hours);
        }
        manager.initialize(key, sqrtPrice);
        {
            PoolId[] memory votable = new PoolId[](1);
            votable[0] = PoolIdLibrary.toId(key);
            voter.setVotable(votable, true);
        }

        int24 lower = (tick - spec.halfRange) / spec.tickSpacing * spec.tickSpacing;
        int24 upper = (tick + spec.halfRange) / spec.tickSpacing * spec.tickSpacing;
        uint128 liquidity = baseIsCurrency0
            ? LiquidityAmounts.getLiquidityForAmount1(TickMath.getSqrtPriceAtTick(lower), sqrtPrice, spec.quoteAmount)
            : LiquidityAmounts.getLiquidityForAmount0(sqrtPrice, TickMath.getSqrtPriceAtTick(upper), spec.quoteAmount);
        hook.deposit(key, lower, upper, liquidity, type(uint256).max, type(uint256).max, block.timestamp + 1 hours, false);

        // A reference price for the keeper to compare the pool against.
        TestPriceFeed feed = new TestPriceFeed(int256(spec.priceE6 * 100));

        return string.concat(
            '    {"base": "',
            spec.symbol,
            '", "quote": "USDG", "name": "',
            spec.name,
            '", "category": "',
            spec.category,
            '", "baseToken": "',
            vm.toString(address(base)),
            '", "quoteToken": "',
            vm.toString(address(usdg)),
            '", "currency0": "',
            vm.toString(Currency.unwrap(key.currency0)),
            '", "currency1": "',
            vm.toString(Currency.unwrap(key.currency1)),
            '", "tickSpacing": ',
            vm.toString(int256(spec.tickSpacing)),
            ', "feed": "',
            vm.toString(address(feed)),
            '", "baseDecimals": 18, "quoteDecimals": 6, "opened": true}'
        );
    }
}
