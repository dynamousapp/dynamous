// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";

/// @notice The governance token that is locked for voting power. Name and symbol are placeholders.
/// Minting is restricted to the role held by the Minter, which follows a fixed weekly schedule.
contract GovToken is ERC20, AccessManaged {
    constructor(address authority) ERC20("Dynamous", "DYN") AccessManaged(authority) {}

    function mint(address to, uint256 amount) external restricted {
        _mint(to, amount);
    }
}
