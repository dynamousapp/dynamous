# FAQ

**What is Dynamous?**
An exchange on Uniswap v4 for tokenized stocks, funds, commodities and crypto on Robinhood Chain,
where the swap fee of each market follows its asset.

**Why does the fee change?**
Because the risk of providing liquidity changes. A stock pool charges 0.30% while the exchange is
open, 0.80% in extended hours and 2.00% while it is closed. See [Fees](fees.md).

**Can the fee be anything?**
No. Each pool has a band, and the hook has a hard cap that cannot be changed after deployment.

**How many markets are there?**
195 assets are listed in the catalogue. Pools are opened in stages; the Markets page shows which
are open now.

**What do I pay with?**
Every catalogue market is paired with USDG.

**How do I earn as a liquidity provider?**
Unstaked, you keep your range's swap fees less the claim fee (10% by default). Staked, the swap fees go
to voters and you earn DYN emissions while the price is in your range. See [Liquidity](liquidity.md).

**How do I earn as a locker?**
Lock DYN, vote each epoch, and claim the swap fees and incentives of the pools you voted for once
the epoch ends. Lockers who voted also receive the weekly rebase. See [Locking and voting](voting.md).

**When does an epoch start?**
Every Tuesday at 00:00 UTC.

**Which DYN is the real one?**
See [The DYN token](token.md). Always compare the address.

**Can I lock the DYN I bought on Pons?**
Not yet. The voting escrow locks a different contract today; the token page explains why.

**Has it been audited?**
A third-party audit has not been done yet. [Security](security.md) lists what protects users today.

**Can the team take my liquidity?**
No function allows it, and withdrawals cannot be paused. The admin's powers are listed in
[Contracts](contracts.md).

**What happens if the keeper stops?**
Trading, withdrawing, voting and claiming keep working. See [Keeper](keeper.md).

**Where is the app?**
https://dynamous.io
