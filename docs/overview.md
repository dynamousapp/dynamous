# Overview

## The idea

A pool with one fixed fee charges the wrong fee most of the time. A tokenized stock is a good
example: while its exchange is open, arbitrage keeps the pool's price close to the real one and
liquidity providers carry little risk. Overnight and at weekends the real price can move with no
way to trade against it, and the same fee no longer pays for that risk.

Dynamous sets the fee at the moment of each swap. A Uniswap v4 hook runs before the swap, looks at
the state of that market and returns the fee to charge.

## The parts

| Part | Role |
| --- | --- |
| **Hook** (`LiquidityHook`, which extends `DynamicFeeHook`) | Sets the fee for every swap and keeps the ledger of liquidity positions |
| **Swap router** | Swaps an exact input through one pool or a short chain of pools |
| **Voting escrow** | Locks DYN into a veNFT that carries voting power |
| **Voter** | Records each epoch's votes and pays voters the fees and incentives of the pools they backed |
| **Minter** | Mints the weekly emission on a schedule fixed in code |
| **Gauge** | Streams the emission to staked liquidity that is in range |
| **Rebase distributor** | Pays lockers a rebase that offsets part of the dilution from emissions |
| **Vault, limit orders, community listings** | Optional contracts on top of the hook |
| **Keeper** | An off-chain program that nudges fees within each pool's band and does routine upkeep |
| **Web app** | The site at dynamous.io |

## How value moves

1. A trader swaps. The hook charges the fee its model gives for that moment.
2. The fee goes to that pool's liquidity. For **unstaked** positions the provider keeps it, less a
   claim fee. For **staked** positions the whole fee goes to the pool's voter pot instead.
3. Staked positions earn the weekly **DYN emission**, split between pools by the previous epoch's
   votes and paid only while a position's range contains the price.
4. **Voters** receive the voter pot (swap fees plus any posted incentives) of the pools they voted
   for, once the epoch ends.

So a liquidity provider chooses between swap fees (unstaked) and emissions (staked), and a locker
earns the fees of the markets they direct emissions to.

## Markets

The catalogue lists 195 tokenized assets on Robinhood Chain: 177 stocks, 14 funds, 3 commodity
funds and 1 crypto asset, each paired with USDG. Listing in the catalogue and having an open pool
are different things: pools are opened in stages. The site's Markets page shows which are open.
