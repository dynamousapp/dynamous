// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Enumerable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Enumerable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Epochs} from "./Epochs.sol";

/// The part of the voter this contract reads: the power a veNFT has voted with in an epoch.
interface IVoteLedger {
    function usedPower(uint256 epoch, uint256 tokenId) external view returns (uint256);
}

/// @notice Locks the governance token into a veNFT for 1 to 104 weeks.
/// Voting power is `amount * timeLeft / 104 weeks`, so it decays linearly to zero at unlock.
/// A lock can also be made permanent: it then keeps its full power and never expires, until its
/// owner turns it back into a 104-week lock. Locks can be merged into one another and split.
/// There is no admin: nobody can pause withdrawals, change a lock, or move locked tokens. The
/// deployer names the voter contract once, and has no say after that.
contract VotingEscrow is ERC721Enumerable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_LOCK = 1 weeks;
    uint256 public constant MAX_LOCK = 104 weeks;
    /// The unlock time of a permanent lock: never.
    uint64 public constant PERMANENT = type(uint64).max;

    struct Lock {
        uint128 amount;
        uint64 end;
    }

    struct LockView {
        uint256 id;
        uint256 amount;
        uint256 end;
        uint256 power;
    }

    IERC20 public immutable token;
    address public immutable deployer;
    /// The voter, read to keep a lock that has voted this epoch from being merged away or split.
    IVoteLedger public voter;
    mapping(uint256 tokenId => Lock) public locks;
    uint256 public nextId = 1;
    uint256 public totalLocked;

    event LockCreated(uint256 indexed tokenId, address indexed owner, uint256 amount, uint256 end);
    event LockIncreased(uint256 indexed tokenId, uint256 amount);
    event LockExtended(uint256 indexed tokenId, uint256 end);
    event Withdrawn(uint256 indexed tokenId, address indexed owner, uint256 amount);
    event Merged(uint256 indexed from, uint256 indexed to, uint256 amount, uint256 end);
    event Split(uint256 indexed from, uint256 indexed tokenId, uint256 amount);
    event PermanentSet(uint256 indexed tokenId, bool permanent, uint256 end);
    event VoterSet(address voter);

    error ZeroAmount();
    error BadDuration();
    error NotOwner();
    error LockExpired();
    error LockNotExpired();
    error NothingLocked();
    error NotDeployer();
    error VoterAlreadySet();
    error VoterNotSet();
    error SameLock();
    /// The lock has voted this epoch. Its vote would be counted again from the lock its tokens
    /// move to: withdraw the vote first, or wait for the next epoch.
    error VotedThisEpoch();
    error AlreadyPermanent();
    error NotPermanent();

    constructor(IERC20 _token) ERC721("Dynamous veNFT", "veDYN") {
        token = _token;
        deployer = msg.sender;
    }

    /// @notice Names the voter contract. Once, by the deployer; it cannot be changed afterwards.
    function setVoter(IVoteLedger _voter) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (address(voter) != address(0)) revert VoterAlreadySet();
        if (address(_voter) == address(0)) revert VoterNotSet();
        voter = _voter;
        emit VoterSet(address(_voter));
    }

    /// @notice Lock `amount` for `duration`. The unlock time is rounded down to the start of an epoch.
    function createLock(uint256 amount, uint256 duration) external nonReentrant returns (uint256 tokenId) {
        if (amount == 0) revert ZeroAmount();
        uint256 end = _end(duration);
        tokenId = nextId++;
        locks[tokenId] = Lock(_toUint128(amount), uint64(end));
        totalLocked += amount;
        _mint(msg.sender, tokenId);
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit LockCreated(tokenId, msg.sender, amount, end);
    }

    function increaseAmount(uint256 tokenId, uint256 amount) external nonReentrant {
        if (ownerOf(tokenId) != msg.sender) revert NotOwner();
        _increase(tokenId, amount);
    }

    /// @notice Add the caller's tokens to anyone's lock. The tokens become the veNFT owner's.
    function depositFor(uint256 tokenId, uint256 amount) external nonReentrant {
        _requireOwned(tokenId);
        _increase(tokenId, amount);
    }

    function _increase(uint256 tokenId, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        Lock storage lock = locks[tokenId];
        if (lock.end <= block.timestamp) revert LockExpired();
        lock.amount = _toUint128(uint256(lock.amount) + amount);
        totalLocked += amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit LockIncreased(tokenId, amount);
    }

    /// @notice Push the unlock time out to `duration` from now. It can only move later.
    function extendLock(uint256 tokenId, uint256 duration) external {
        if (ownerOf(tokenId) != msg.sender) revert NotOwner();
        Lock storage lock = locks[tokenId];
        if (lock.amount == 0) revert NothingLocked();
        uint256 end = _end(duration);
        if (end <= lock.end) revert BadDuration();
        lock.end = uint64(end);
        emit LockExtended(tokenId, end);
    }

    /// @notice Make a lock permanent: it keeps its full voting power and never expires.
    function lockPermanent(uint256 tokenId) external {
        if (ownerOf(tokenId) != msg.sender) revert NotOwner();
        Lock storage lock = locks[tokenId];
        if (lock.amount == 0) revert NothingLocked();
        if (lock.end == PERMANENT) revert AlreadyPermanent();
        lock.end = PERMANENT;
        emit PermanentSet(tokenId, true, PERMANENT);
    }

    /// @notice Turn a permanent lock back into one that unlocks in 104 weeks.
    function unlockPermanent(uint256 tokenId) external {
        if (ownerOf(tokenId) != msg.sender) revert NotOwner();
        Lock storage lock = locks[tokenId];
        if (lock.end != PERMANENT) revert NotPermanent();
        uint256 end = _end(MAX_LOCK);
        lock.end = uint64(end);
        emit PermanentSet(tokenId, false, end);
    }

    /// @notice Move everything locked in `from` into `to`. The later of the two unlock times is
    /// kept. `from` is left empty, and stays with its owner so that rewards from its past votes
    /// can still be claimed. The caller must own both.
    function merge(uint256 from, uint256 to) external nonReentrant {
        if (from == to) revert SameLock();
        if (ownerOf(from) != msg.sender || ownerOf(to) != msg.sender) revert NotOwner();
        Lock memory source = locks[from];
        Lock storage target = locks[to];
        if (source.amount == 0 || target.amount == 0) revert NothingLocked();
        if (target.end <= block.timestamp) revert LockExpired();
        _requireNotVoted(from);

        delete locks[from];
        target.amount = _toUint128(uint256(target.amount) + source.amount);
        if (source.end > target.end) target.end = source.end;
        emit Merged(from, to, source.amount, target.end);
    }

    /// @notice Move `amount` out of a lock into a new veNFT with the same unlock time, owned by
    /// the caller.
    function split(uint256 tokenId, uint256 amount) external nonReentrant returns (uint256 newId) {
        if (ownerOf(tokenId) != msg.sender) revert NotOwner();
        Lock storage lock = locks[tokenId];
        if (amount == 0 || amount >= lock.amount) revert ZeroAmount();
        if (lock.end <= block.timestamp) revert LockExpired();
        _requireNotVoted(tokenId);

        lock.amount -= uint128(amount);
        newId = nextId++;
        locks[newId] = Lock(uint128(amount), lock.end);
        _mint(msg.sender, newId);
        emit Split(tokenId, newId, amount);
    }

    /// @notice Take the tokens back once the lock has expired. The veNFT stays with its owner so
    /// that rewards from past votes can still be claimed.
    function withdraw(uint256 tokenId) external nonReentrant {
        if (ownerOf(tokenId) != msg.sender) revert NotOwner();
        Lock storage lock = locks[tokenId];
        if (lock.end > block.timestamp) revert LockNotExpired();
        uint256 amount = lock.amount;
        if (amount == 0) revert NothingLocked();
        lock.amount = 0;
        totalLocked -= amount;
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(tokenId, msg.sender, amount);
    }

    function powerOf(uint256 tokenId) public view returns (uint256) {
        Lock memory lock = locks[tokenId];
        if (lock.end <= block.timestamp) return 0;
        if (lock.end == PERMANENT) return lock.amount;
        return uint256(lock.amount) * (lock.end - block.timestamp) / MAX_LOCK;
    }

    function isApprovedOrOwner(address spender, uint256 tokenId) external view returns (bool) {
        return _isAuthorized(_requireOwned(tokenId), spender, tokenId);
    }

    function locksOf(address owner) external view returns (LockView[] memory list) {
        uint256 count = balanceOf(owner);
        list = new LockView[](count);
        for (uint256 i; i < count; ++i) {
            uint256 id = tokenOfOwnerByIndex(owner, i);
            list[i] = LockView(id, locks[id].amount, locks[id].end, powerOf(id));
        }
    }

    /// @dev A vote is counted with the power the lock had when it voted. Tokens that leave a lock
    /// after it voted would vote a second time from where they went.
    function _requireNotVoted(uint256 tokenId) private view {
        if (address(voter) == address(0)) revert VoterNotSet();
        if (voter.usedPower(Epochs.index(block.timestamp), tokenId) != 0) revert VotedThisEpoch();
    }

    function _end(uint256 duration) private view returns (uint256) {
        if (duration < MIN_LOCK || duration > MAX_LOCK) revert BadDuration();
        return Epochs.start(block.timestamp + duration);
    }

    function _toUint128(uint256 value) private pure returns (uint128) {
        if (value > type(uint128).max) revert ZeroAmount();
        return uint128(value);
    }
}
