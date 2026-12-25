# Points

The Points page shows a score for each wallet. It is counted from on-chain events by the site's
own index.

| Activity | Points |
| --- | --- |
| Trading | 100 for each whole USDG of swap fees a wallet pays |
| Liquidity | 100 for each whole USDG of swap fees a wallet collects |
| Invitations | 10% of the points of each wallet you invited, on top of their own |

Counting fees instead of volume means points cost what they are worth: trading back and forth to
collect them pays the full fee each time.

## Invitations

An invitation link is `https://dynamous.io/?ref=<wallet address>`. The invited wallet confirms it
once on the Points page with a signature. A wallet's inviter is set once, a wallet cannot invite
itself, and the 10% is not passed further up the chain. The invited wallet keeps all of its own
points.

## What is not counted

- Fees collected through the vault or a limit order.
- Fees from staked liquidity (those go to voters).
- Anything in community markets.
- Trades a smart-contract wallet makes through a relayer.

## What points are

A score. There is no token behind them, nothing in the contracts reads them, and nothing is
promised for them.
