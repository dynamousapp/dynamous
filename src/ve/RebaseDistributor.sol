// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {VotingEscrow} from "./VotingEscrow.sol";
import {Voter} from "./Voter.sol";
import {Epochs} from "./Epochs.sol";

/// @notice Pays the weekly rebase, which offsets part of the dilution that emissions cause to
/// locked tokens.
///
/// The rebase minted at the start of an epoch is shared between the veNFTs that voted in the
/// epoch before it, in proportion to the voting power they used. A veNFT that did not vote gets
/// none of that week's rebase. A claim is added to the veNFT's lock; if the lock has already
/// expired it is paid to the veNFT's owner instead.
///
/// Because a claim can only ever go to the veNFT it belongs to, anyone may trigger it.
contract RebaseDistributor is AccessManaged, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    VotingEscrow public immutable ve;
    Voter public immutable voter;

    mapping(uint256 epoch => uint256) public rebase;
    mapping(uint256 epoch => mapping(uint256 tokenId => bool)) public claimed;

    event RebaseNotified(uint256 indexed epoch, uint256 amount);
    event RebaseClaimed(uint256 indexed tokenId, uint256 amount, bool addedToLock);

    error BadEpoch();

    constructor(IERC20 _token, Voter _voter, address authority) AccessManaged(authority) {
        token = _token;
        voter = _voter;
        ve = _voter.ve();
        _token.forceApprove(address(ve), type(uint256).max);
    }

    /// @notice Record the rebase for the running epoch. The minter sends the tokens first.
    function notify(uint256 epoch, uint256 amount) external restricted {
        if (epoch != Epochs.index(block.timestamp) || rebase[epoch] != 0) revert BadEpoch();
        rebase[epoch] = amount;
        emit RebaseNotified(epoch, amount);
    }

    /// @notice A veNFT's unclaimed share of one epoch's rebase.
    function claimable(uint256 tokenId, uint256 epoch) public view returns (uint256) {
        if (epoch == 0 || claimed[epoch][tokenId]) return 0;
        uint256 total = voter.totalVotes(epoch - 1);
        if (total == 0) return 0;
        return rebase[epoch] * voter.usedPower(epoch - 1, tokenId) / total;
    }

    /// @notice Claim a veNFT's rebase for `epochs`.
    function claim(uint256 tokenId, uint256[] calldata epochs) external nonReentrant returns (uint256 amount) {
        for (uint256 i; i < epochs.length; ++i) {
            uint256 share = claimable(tokenId, epochs[i]);
            if (share == 0) continue;
            claimed[epochs[i]][tokenId] = true;
            amount += share;
        }
        if (amount == 0) return 0;
        (, uint64 end) = ve.locks(tokenId);
        bool live = end > block.timestamp;
        if (live) ve.depositFor(tokenId, amount);
        else token.safeTransfer(ve.ownerOf(tokenId), amount);
        emit RebaseClaimed(tokenId, amount, live);
    }
}
