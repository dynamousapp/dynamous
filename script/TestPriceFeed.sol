// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice A stand-in for a Chainlink price feed, for the local network only. Anyone can set it.
contract TestPriceFeed {
    uint8 public constant decimals = 8;
    int256 public answer;
    uint256 public updatedAt;

    constructor(int256 _answer) {
        set(_answer);
    }

    function set(int256 _answer) public {
        answer = _answer;
        updatedAt = block.timestamp;
    }

    /// Moves the timestamp only, to imitate a feed that has stopped updating.
    function setUpdatedAt(uint256 _updatedAt) external {
        updatedAt = _updatedAt;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}
