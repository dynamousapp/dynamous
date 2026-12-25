// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {StateView} from "v4-periphery/src/lens/StateView.sol";
import {HookMiner} from "v4-periphery/test/shared/HookMiner.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {DynamicFeeHook} from "../src/DynamicFeeHook.sol";
import {LiquidityHook} from "../src/LiquidityHook.sol";
import {SwapRouter} from "../src/SwapRouter.sol";
import {GovToken} from "../src/ve/GovToken.sol";
import {VotingEscrow, IVoteLedger} from "../src/ve/VotingEscrow.sol";
import {Voter} from "../src/ve/Voter.sol";
import {Gauge} from "../src/ve/Gauge.sol";
import {Minter} from "../src/ve/Minter.sol";
import {RebaseDistributor} from "../src/ve/RebaseDistributor.sol";

/// @notice Deploys the protocol and its swap router against an existing Uniswap v4 PoolManager and hands the admin
/// role to `ADMIN`. It deploys no tokens other than the governance token, opens no markets and
/// allowlists no incentive tokens: the admin does that afterwards.
///
/// Environment:
///   POOL_MANAGER      the chain's Uniswap v4 PoolManager (required)
///   ADMIN             the account that ends up as the only admin; use a multisig (required)
///   INITIAL_SUPPLY    governance tokens to mint once, in wei (default 0)
///   SUPPLY_RECIPIENT  who receives them (default ADMIN)
///   KEEPER            may write temporary fee adjustments inside each pool's band (default: nobody)
///   EMERGENCY         may end a fee adjustment early; keep it separate from KEEPER (default: nobody)
///   HARD_CAP          the highest swap fee the hook can ever charge, in pips (default 50000 = 5%)
///
/// The broadcasting account pays for the deployment and holds the admin role only until the last
/// two transactions, which grant it to ADMIN and renounce it.
contract DeployMainnet is Script {
    uint256 constant ROBINHOOD_CHAIN = 4663;
    /// Uniswap v4 PoolManager on Robinhood Chain, as listed in Uniswap's deployment docs.
    address constant ROBINHOOD_POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    uint64 constant ADMIN_ROLE = 0;
    uint64 constant KEEPER_ROLE = 1;
    uint64 constant EMERGENCY_ROLE = 2;
    uint64 constant VOTER_ROLE = 3;
    uint64 constant MINTER_ROLE = 4;
    uint64 constant EMISSION_ROLE = 5;

    function run() external {
        IPoolManager manager = IPoolManager(vm.envAddress("POOL_MANAGER"));
        address admin = vm.envAddress("ADMIN");
        uint256 initialSupply = vm.envOr("INITIAL_SUPPLY", uint256(0));
        address recipient = vm.envOr("SUPPLY_RECIPIENT", admin);
        uint24 hardCap = uint24(vm.envOr("HARD_CAP", uint256(50_000)));

        require(admin != address(0) && recipient != address(0), "ADMIN or SUPPLY_RECIPIENT is zero");
        require(address(manager).code.length > 0, "POOL_MANAGER has no code on this chain");
        if (block.chainid == ROBINHOOD_CHAIN) {
            require(address(manager) == ROBINHOOD_POOL_MANAGER, "not Robinhood Chain's PoolManager");
        }

        vm.startBroadcast();
        address deployer = msg.sender;
        AccessManager authority = new AccessManager(deployer);

        // The hook's address has to encode its permissions, so a matching CREATE2 salt is mined.
        bytes memory args = abi.encode(manager, address(authority), hardCap);
        (address expected, bytes32 salt) = HookMiner.find(
            CREATE2_FACTORY,
            uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG),
            type(LiquidityHook).creationCode,
            args
        );
        LiquidityHook hook = new LiquidityHook{salt: salt}(manager, address(authority), hardCap);
        require(address(hook) == expected, "hook address mismatch");

        SwapRouter router = new SwapRouter(manager);
        // A read-only lens the dApp uses for pool prices.
        StateView stateView = new StateView(manager);
        GovToken gov = new GovToken(address(authority));
        VotingEscrow ve = new VotingEscrow(IERC20(address(gov)));
        Voter voter = new Voter(ve, hook, address(authority));
        ve.setVoter(IVoteLedger(address(voter)));
        Gauge gauge = new Gauge(IERC20(address(gov)), voter, address(authority));
        RebaseDistributor rebases = new RebaseDistributor(IERC20(address(gov)), voter, address(authority));
        Minter minter = new Minter(gov, voter, gauge, rebases);

        // The one-off initial supply, before minting is handed to the minter for good.
        if (initialSupply > 0) gov.mint(recipient, initialSupply);

        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = LiquidityHook.sweepVoterFees.selector;
        authority.setTargetFunctionRole(address(hook), selectors, VOTER_ROLE);
        authority.grantRole(VOTER_ROLE, address(voter), 0);
        selectors[0] = GovToken.mint.selector;
        authority.setTargetFunctionRole(address(gov), selectors, MINTER_ROLE);
        authority.grantRole(MINTER_ROLE, address(minter), 0);
        selectors[0] = Gauge.notifyEmission.selector;
        authority.setTargetFunctionRole(address(gauge), selectors, EMISSION_ROLE);
        selectors[0] = RebaseDistributor.notify.selector;
        authority.setTargetFunctionRole(address(rebases), selectors, EMISSION_ROLE);
        authority.grantRole(EMISSION_ROLE, address(minter), 0);
        hook.setStakeListener(gauge);

        // Fee overrides: the keeper writes them, a separate emergency role ends them early. Until
        // those accounts are named, nobody holds the roles and no override can be written. The
        // admin can grant them later through the AccessManager.
        selectors[0] = DynamicFeeHook.setOverride.selector;
        authority.setTargetFunctionRole(address(hook), selectors, KEEPER_ROLE);
        selectors[0] = DynamicFeeHook.clearOverride.selector;
        authority.setTargetFunctionRole(address(hook), selectors, EMERGENCY_ROLE);
        address keeper = vm.envOr("KEEPER", address(0));
        address emergency = vm.envOr("EMERGENCY", address(0));
        if (keeper != address(0)) authority.grantRole(KEEPER_ROLE, keeper, 0);
        if (emergency != address(0)) authority.grantRole(EMERGENCY_ROLE, emergency, 0);

        if (admin != deployer) {
            authority.grantRole(ADMIN_ROLE, admin, 0);
            authority.renounceRole(ADMIN_ROLE, deployer);
        }
        vm.stopBroadcast();

        string memory json = string.concat(
            '{\n  "chainId": ',
            vm.toString(block.chainid),
            ',\n  "poolManager": "',
            vm.toString(address(manager)),
            '",\n  "admin": "',
            vm.toString(admin),
            '",\n  "authority": "',
            vm.toString(address(authority)),
            '",\n  "hook": "',
            vm.toString(address(hook)),
            '",\n  "swapRouter": "',
            vm.toString(address(router)),
            '",\n  "stateView": "',
            vm.toString(address(stateView)),
            '",\n  "govToken": "',
            vm.toString(address(gov))
        );
        json = string.concat(
            json,
            '",\n  "votingEscrow": "',
            vm.toString(address(ve)),
            '",\n  "voter": "',
            vm.toString(address(voter)),
            '",\n  "gauge": "',
            vm.toString(address(gauge)),
            '",\n  "rebaseDistributor": "',
            vm.toString(address(rebases)),
            '",\n  "minter": "',
            vm.toString(address(minter)),
            '"\n}\n'
        );
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeFile(path, json);
        console2.log("Deployment written to", path);
    }
}
