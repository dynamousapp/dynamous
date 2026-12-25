# Security

## How users are protected

- **No upgrades.** No contract is a proxy. A deployed contract's code cannot change.
- **No admin path to principal.** Liquidity providers' shares can only be withdrawn by their owner.
- **Withdrawals cannot be paused**, in the hook, the vault and limit orders.
- **A hard cap on fees**, fixed at deployment.
- **A fixed emission schedule.** The minter has no admin function.
- **A bounded keeper.** Its fee adjustments stay inside each pool's band and expire by themselves.
- **The swap router holds no funds** between calls and has no admin.

## Testing and review

The contracts are covered by a Foundry test suite of more than 200 tests in [`test/`](../test),
including fuzz tests of the fee models, the gauge's reward accounting and the vault. The source is
public so anyone can review it. A third-party audit has not been done yet.

## Known limits

- **One admin address.** It can change fee models and bands within the hard cap, set the claim fee
  up to 20%, pause deposits, staking and fee claims, and choose which pools can be voted for. It is not a
  multisig or a timelock today.
- **Holidays and daylight saving time are set by hand.** If a holiday is not marked, a stock pool
  charges the regular-session fee on a day its exchange is closed.
- **The market-hours model trusts the clock, not a price feed.** It does not know about trading
  halts.
- **The gauge can lag a large price move.** Rewards for that time are held back for the pool's
  next stream; they are delayed, not redirected.
- **Tokenized assets carry their issuer's risk.** A token that represents a stock depends on
  whoever issued it; the exchange cannot change that.
- **Community tokens are unchecked.** See [Community tokens](community-tokens.md).

## Reporting a problem

Send a private message to [@DynamousApp](https://x.com/DynamousApp) on X before publishing
details, and include the contract, the function and the steps to reproduce.
