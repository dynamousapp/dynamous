# Keeper

The keeper is an off-chain program in [`keeper/`](../keeper). It does four jobs, and the
contracts limit each of them.

| Job | What it does | What limits it |
| --- | --- | --- |
| Fee adjustment | Adds to or subtracts from a pool's model fee when the pool's price is away from a reference price | The result stays inside the pool's band and the hard cap; an adjustment expires after at most one day; the emergency role can clear it |
| Gauge upkeep | Calls `poke` so the gauge follows large price moves | Anyone can call it; it can only book rewards to the shares that earned them |
| Vault ranges | Moves a vault's range back over the price | The vault caps how far one move may go, how often, and the fee the pool may be charging at the time |
| Limit orders | Calls `fill` on orders the price has passed | Anyone can call it; proceeds go to the order's owner only |

## Policy

The keeper's own rules are in [`keeper/policy.json`](../keeper/policy.json): how far a price must
drift before it acts, the largest adjustment it will make per asset category, how long a reference
price may be stale, and how many transactions it sends per cycle.

## Running it

    cd keeper && npm install && npm test
    RPC_URL=<endpoint> node src/index.ts          # report only

Without `--send` it only reports what it would do. Sending transactions needs `--send` and an
encrypted keystore. The settings are listed at the top of [`keeper/src/index.ts`](../keeper/src/index.ts).

## If the keeper stops

Swaps, deposits, withdrawals, voting and claims do not depend on it. Fees fall back to what each
pool's model gives. Vault ranges stop following the price, so a vault whose price has left its
range earns nothing until someone moves it. Limit orders can be collected by their owners.
