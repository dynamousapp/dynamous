# Community tokens

The hook only allows a pool that has a fee model, and only a trusted role can give it one. That
keeps the main list curated. `CommunityListings` is the way for anyone to open a market without
the admin: a contract that holds that one right and uses it for one thing.

`list(token, sqrtPriceX96)` creates the token's pool against USDG with fixed settings:

| Setting | Value |
| --- | --- |
| Fee model | Volatility |
| Fee when calm | 0.30% |
| Highest fee | 3.00% |
| Tick spacing | 60 |

## Limits

- **It cannot touch an existing market.** It refuses any pool that already has a fee model.
- **It has no owner and no settings**, and holds no tokens. To stop new listings, the admin
  revokes its role; markets already listed keep working.
- **Nobody checks the tokens.** A listed token can copy another token's name and symbol, be
  worthless, or be built so it cannot be sold.

## How the site keeps them apart

Because anyone can list a token, price it and trade it with themselves, community markets are kept
out of everything such trading could inflate:

- the analytics totals and the daily volume chart count catalogue markets only;
- a community pool's liquidity is counted as the USDG in it, never the token's own side;
- swaps and fees in community pools earn no points;
- the trending list follows the catalogue;
- they cannot be voted for unless the admin allows one.

Each community market is addressed by its token's address (`/markets/0x…`), not by a symbol anyone
can pick, and the page says that nobody has checked it.

## Status on mainnet

Not yet deployed.
