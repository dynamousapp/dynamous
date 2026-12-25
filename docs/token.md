# The DYN token

## Addresses

There are two token contracts on Robinhood Chain that carry the name. This page states plainly
which is which.

| | Address | What it is |
| --- | --- | --- |
| **DYN on Pons** | `0xcd4f4ff65bd67407de3d428b8d91761ad9fcff41` | The token the project launched on the Pons launchpad. Fixed supply of 1,000,000,000. This is the one that is traded. |
| **Voting token** | `0x7365B8a6D73BA2c2856B89DEE276c738911F24c2` | The `GovToken` contract of the first protocol deployment. The voting escrow locks this one and the minter mints it as emissions. |

The site states the same on its token page: https://dynamous.io/token

**Today the voting escrow does not lock the Pons token.** Bringing the two together needs a change
to the voting contracts, because the minter creates new tokens and a launchpad token with a fixed
supply cannot be minted. Until that is done, holding DYN bought on Pons gives no voting power in
the app.

## Checking a token

Anyone can create a token called Dynamous or DYN. Compare the address with the ones above before
buying, and do not rely on a name or a logo.

## What is not promised

Nothing in this repository or on the site promises a price, a yield or a return. The contracts
have not been audited. Nothing here is advice to buy.
