# Contracts

## Deployed on Robinhood Chain (chain 4663)

| Contract | Address |
| --- | --- |
| Hook (`LiquidityHook`) | `0x4F594AF66D095b125239AE128aC336F88E426880` |
| Swap router | `0xF57A3D6b7d17022a5fCfb2C17a17354080c27A9b` |
| Access manager | `0x1052c8A44fA9997Def1f6b9464BC4Cea4f5258e8` |
| Voting escrow | `0xCDDB57eCa3a6365f061C337BA6F097AB4Ae18f78` |
| Voter | `0x769bD9983766f48A873d5Ee5592527E6572C71d5` |
| Gauge | `0x9F48158B3427E8988Fe0c01A49337D47930f4516` |
| Rebase distributor | `0x3aab1e353FA2c2cddC62d35d7a7bC9045a12D747` |
| Minter | `0xD4E19fd47722E90d2eb3727Df864749c2Fa2a2E2` |
| Voting token (`GovToken`) | `0x7365B8a6D73BA2c2856B89DEE276c738911F24c2` |
| Admin | `0xd16dF22604D13C86c68839374090f3a25AD58211` |

Not ours, used by the above:

| Contract | Address |
| --- | --- |
| Uniswap v4 pool manager | `0x8366a39CC670B4001A1121B8F6A443A643e40951` |
| Uniswap v4 state view | `0xD04095b427e9B52020B0a780005C504C2997d13D` |

The same list is in [`deployments/4663.json`](../deployments/4663.json), and the open pools are in
[`deployments/4663-markets.json`](../deployments/4663-markets.json).

## In this repository, not yet deployed

`LiquidityVault`, `LimitOrders`, `CommunityListings`, the multi-hop version of `SwapRouter`, and
the second version of the voting contracts (permanent locks, merge, split, votable-pool list).

## Roles

Permissions are held in one OpenZeppelin `AccessManager`. Each restricted function belongs to one
role.

| Role | Held by | Can |
| --- | --- | --- |
| Admin | The admin address | Configure pools' fee models and bands, set holidays and UTC offsets, set the claim fee (up to 20%), pause deposits, staking and fee claims, allow incentive tokens and votable pools, grant and revoke roles |
| Keeper | The keeper's address | Set a temporary fee adjustment on a pool |
| Emergency | A separate address | Clear a fee adjustment early |
| Voter | The voter contract | Pull voter fees from the hook into the epoch's pot |
| Minter | The minter contract | Mint the voting token |
| Emission | The minter contract | Tell the gauge and the rebase distributor about a new emission |
| Lister | The community listings contract, once deployed | Give a new pool the fixed community fee settings |

## What the admin cannot do

- Take or move a liquidity provider's principal. There is no such function.
- Pause withdrawals or unstaking.
- Raise a fee above the hard cap, or change the hard cap.
- Change the emission schedule, or mint outside it.
- Touch rewards held by the voter or the gauge.
- Upgrade the contracts. None of them is a proxy.

## What the admin can do, and why it matters

- Change a pool's fee model and band within the hard cap.
- Set the claim fee on unstaked positions' swap fees, up to 20%.
- Pause new deposits, staking and fee claims. Withdrawing and unstaking keep working.
- Send a pool's voter fee pot to an address. This touches only fees set aside for voters, never principal.
- Decide which pools can be voted for and which tokens can be posted as incentives.

The admin is currently a single address. Anyone relying on the protocol should weigh that.

## Building and testing

    git submodule update --init --recursive
    forge test

Solidity 0.8.26, Foundry. Dependencies: Uniswap v4-core and v4-periphery, OpenZeppelin Contracts,
forge-std.
