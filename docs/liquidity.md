# Liquidity

## Positions

Liquidity is concentrated, as in Uniswap v3 and v4: a position covers a price range and earns only
while the price is inside it. All of a pool's liquidity sits in the Uniswap v4 pool manager in the
hook's name, and the hook keeps the ledger of who owns which share of each range. One share is one
unit of liquidity.

Rules the hook enforces:

- Only the owner can withdraw their shares, to an address they choose.
- **Withdrawing and unstaking cannot be paused by any role.**
- The admin has no path to a provider's principal.

## Unstaked or staked

| | Unstaked | Staked |
| --- | --- | --- |
| Swap fees | Kept by the provider, less the claim fee | Go to the pool's voter pot |
| DYN emissions | None | Earned while the range contains the price |

The claim fee is taken from an unstaked position's swap fees when they are collected. It is 10%
by default and the contract caps it at 20%.

Staking happens in the hook itself: there is nothing to deposit elsewhere. The hook reports every
stake change and every swap to the gauge, which pays emissions per second to the staked shares
that are in range at that moment. Rewards that stream while no staked share is in range are held
back and added to the pool's next stream.

## Managed liquidity (vault)

`LiquidityVault` is an optional contract on top of the hook. For each pool it is opened on, it
keeps one staked range and hands out shares of it.

- **Deposit with one token.** The vault sells what is needed in the pool itself, adds the
  liquidity and returns what does not fit.
- **The range follows the price.** When the price has left the range and stayed put, the keeper
  moves the range back over it. The contract limits how far one move may go and how often
  (at most once every 10 minutes).
- **Depositors earn DYN.** The range is staked, so its swap fees go to voters and the gauge's
  rewards are shared among the vault's depositors.
- **Withdrawals cannot be paused** and need no keeper.

## Limit orders

`LimitOrders` is an optional contract with no admin and no settings. An order is liquidity in the
narrowest range the pool has (one tick spacing, about 0.6%), on the far side of the current price.

- It trades as the price moves through its range, so the price it gets is the range's average. A
  sell never starts below the price asked for, and a buy never above it.
- Once the price is all the way through, anyone can call `fill`; the proceeds go to the order's
  owner only.
- Nothing guarantees a fill. If the price comes back before `fill` is called, the order turns
  back into the token it started as.
- The owner can cancel at any time. Cancelling cannot be paused.

## Status on mainnet

The hook and the swap router are deployed. The vault and limit orders are in this repository but
not yet deployed on Robinhood Chain; see [Contracts](contracts.md).
