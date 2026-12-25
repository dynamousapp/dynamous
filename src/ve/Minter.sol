// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {GovToken} from "./GovToken.sol";
import {Voter} from "./Voter.sol";
import {Gauge} from "./Gauge.sol";
import {RebaseDistributor} from "./RebaseDistributor.sol";
import {Epochs} from "./Epochs.sol";

/// @notice Mints the weekly emission and hands it to the gauge.
///
/// Once per epoch, anyone can call `update`. It mints `weekly` tokens for the epoch that just
/// began, to be shared between pools by the votes of the epoch that just ended, and then lowers
/// `weekly` by 1%. If nobody voted in the finished epoch, or nobody called `update` during an
/// epoch, that epoch's emission is never minted and the rate does not decay.
///
/// On top of each emission it mints a rebase for veNFTs: the emission times the share of the
/// token supply that is locked. With 40% of supply locked, a 100,000 emission adds a 40,000 rebase.
///
/// The schedule is fixed in code. Nobody, including the admin, can change it or mint through
/// this contract in any other way.
contract Minter {
    uint256 public constant INITIAL_WEEKLY = 100_000 ether;
    /// Each mint is 99% of the one before.
    uint256 public constant DECAY_BPS = 9900;

    GovToken public immutable token;
    Voter public immutable voter;
    Gauge public immutable gauge;
    RebaseDistributor public immutable distributor;

    /// The next emission.
    uint256 public weekly = INITIAL_WEEKLY;
    /// The last epoch `update` has handled.
    uint256 public activeEpoch;
    /// Emissions minted so far, not counting rebases.
    uint256 public totalMinted;
    uint256 public totalRebased;

    event Minted(uint256 indexed epoch, uint256 amount, uint256 rebase);
    event Skipped(uint256 indexed epoch);

    constructor(GovToken _token, Voter _voter, Gauge _gauge, RebaseDistributor _distributor) {
        distributor = _distributor;
        token = _token;
        voter = _voter;
        gauge = _gauge;
        activeEpoch = Epochs.index(block.timestamp);
    }

    /// @notice Mint the running epoch's emission if that has not happened yet.
    function update() public returns (uint256 minted) {
        uint256 epoch = Epochs.index(block.timestamp);
        if (epoch <= activeEpoch) return 0;
        activeEpoch = epoch;
        if (voter.totalVotes(epoch - 1) == 0) {
            emit Skipped(epoch);
            return 0;
        }
        minted = weekly;
        weekly = minted * DECAY_BPS / 10_000;
        totalMinted += minted;
        uint256 rebase = rebaseFor(minted);
        token.mint(address(gauge), minted);
        gauge.notifyEmission(epoch, minted);
        if (rebase > 0) {
            totalRebased += rebase;
            token.mint(address(distributor), rebase);
            distributor.notify(epoch, rebase);
        }
        emit Minted(epoch, minted, rebase);
    }

    /// @notice `update`, then start streaming the emissions to `pools`.
    function distribute(PoolId[] calldata pools) external {
        update();
        gauge.distribute(pools);
    }

    /// @notice The rebase that would go with an emission of `amount` at the current supply.
    function rebaseFor(uint256 amount) public view returns (uint256) {
        uint256 supply = token.totalSupply();
        return supply == 0 ? 0 : amount * voter.ve().totalLocked() / supply;
    }

    /// @notice The emission `update` would mint if it were called now.
    function mintable() external view returns (uint256) {
        uint256 epoch = Epochs.index(block.timestamp);
        if (epoch <= activeEpoch || voter.totalVotes(epoch - 1) == 0) return 0;
        return weekly;
    }
}
