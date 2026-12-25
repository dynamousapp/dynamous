// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Weekly epochs that start every Tuesday at 00:00 UTC.
library Epochs {
    uint256 internal constant WEEK = 7 days;
    /// Unix time 0 was a Thursday; five days later is the first Tuesday.
    uint256 internal constant OFFSET = 5 days;

    function index(uint256 timestamp) internal pure returns (uint256) {
        return (timestamp - OFFSET) / WEEK;
    }

    function start(uint256 timestamp) internal pure returns (uint256) {
        return index(timestamp) * WEEK + OFFSET;
    }
}
