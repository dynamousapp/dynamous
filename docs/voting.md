# Locking and voting

<p align="center"><img src="assets/lock-vote-earn.png" alt="How one epoch works: lock, vote, emit, earn" width="92%"></p>

## Locks

`VotingEscrow` locks DYN into a veNFT for 1 to 104 weeks.

    voting power = amount locked × time left ÷ 104 weeks

Power falls as the unlock date approaches. A lock's owner can also:

- **make it permanent**, which keeps full power and never unlocks until the owner ends that,
  turning it into a 104-week lock;
- **merge** one lock into another (the later unlock date is kept);
- **split** part of a lock into a new veNFT with the same unlock date.

A lock that has voted in the running epoch cannot be merged away or split until the vote is
withdrawn or the epoch ends.

## Epochs

An epoch is one week and starts every **Tuesday at 00:00 UTC**.

## Voting

Each epoch a veNFT splits its voting power across up to 10 pools. Votes do not carry over: vote
again each epoch. Voting again in the same epoch replaces the earlier vote.

Only pools the admin has allowed can receive votes. Anyone can open a pool for a token of their
own making, and this list is what keeps a week's emission from being voted into one.

## What voters earn

Everything that reaches a pool's pot during an epoch is shared among that epoch's voters for the
pool, in proportion to their votes, and becomes claimable when the epoch ends:

- the swap fees of the pool's **staked** liquidity;
- incentives anyone posts for the pool, in tokens the admin has allowed (up to 8 per pool).

## Emissions

`Minter` mints the weekly emission. Once per epoch anyone can call `update`.

| | |
| --- | --- |
| First weekly emission | 100,000 DYN |
| Change per mint | Each mint is 99% of the one before |
| Split between pools | By the votes of the epoch that just ended |
| Paid to | Staked liquidity that is in range, streamed evenly over the epoch |

If nobody voted in the finished epoch, or nobody called `update` during an epoch, that epoch's
emission is never minted and the rate does not decay.

The schedule is fixed in code. Nobody, including the admin, can change it or mint through the
minter in any other way.

## Rebases

On top of each emission the minter mints a rebase for lockers: the emission times the share of
the token supply that is locked. With 40% of supply locked, a 100,000 emission adds a 40,000
rebase.

A rebase is shared between the veNFTs that voted in the epoch before, in proportion to the power
they used. A veNFT that did not vote gets none of that week's rebase. A claim is added to the
veNFT's lock; if the lock has expired, it is paid to the owner.

## Status on mainnet

The voting contracts on Robinhood Chain are the first version. It does not yet have permanent locks, merge, split or the allowlist of votable
pools. Those are in this repository and will replace the first version.

The token the mainnet voting escrow locks is the one the first deployment created, which is not
the DYN sold on the Pons launchpad. See [The DYN token](token.md).
