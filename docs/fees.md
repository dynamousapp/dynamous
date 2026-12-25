# Fees

Fees are in pips: 1 pip is 0.0001%, so 3000 pips is 0.30%.

## The formula

    fee = min(hard cap, clamp(model fee + keeper adjustment, band minimum, band maximum))

Three layers, from the outside in:

1. **Hard cap.** One number for every pool of the hook, fixed when the hook is deployed. It
   cannot be changed afterwards. The deploy script's default is 50,000 pips (5%).
2. **Band.** A minimum and maximum per pool, set by the admin and never above the hard cap.
3. **Model fee plus adjustment.** The fee the pool's model gives for this moment, plus a temporary
   signed adjustment from the keeper that expires by itself.

Each pool can also carry an extra fee for one direction of trade (buys or sells). The catalogue
markets set both extras to zero.

## Model 1: market hours

For tokenized stocks, funds and commodity funds. The fee depends on the session of the reference
exchange, in the exchange's local time:

| Session | New York time | Fee |
| --- | --- | --- |
| Regular | 09:30 to 16:00, Monday to Friday | 0.30% |
| Extended | 04:00 to 09:30 and 16:00 to 20:00 | 0.80% |
| Closed | every other time, weekends and holidays | 2.00% |

Band: 0.30% to 3.00%.

The contract keeps the exchange's offset from UTC and a list of holidays per pool. The admin
updates the offset when daylight saving time changes and marks holidays in advance.

## Model 2: volatility

For crypto assets and for any token that has no exchange schedule. The hook keeps an accumulator
per pool: every swap adds the number of ticks the price has moved since the last update, and the
accumulator decays in a straight line to zero over the decay period.

    model fee = base fee + fee per tick × accumulator

| Setting | Crypto | Other tokens |
| --- | --- | --- |
| Base fee | 0.05% | 0.30% |
| Fee per tick | 10 pips | 20 pips |
| Accumulator limit | 5,000 | 10,000 |
| Decay period | 1 hour | 1 hour |
| Band | 0.05% to 1.00% | 0.30% to 3.00% |

A calm market trades at the base fee. A fast move raises the fee quickly, and it falls back over
the following hour.

## Model 3: peg-aware

For assets meant to trade at a fixed price. The pool has a peg tick and a deadband around it.
Inside the deadband the fee is the base fee. Outside it, a swap that pushes the price **further
from** the peg pays an extra amount per tick of distance; a swap that brings the price **back**
pays only the base fee.

No catalogue market uses this model yet.

## The keeper's adjustment

The keeper can add to or subtract from the model fee for a pool, for example when the pool's price
has drifted from a reference price. The contract limits this:

- the result is still clamped to the pool's band and the hard cap;
- an adjustment lasts at most one day and then expires without any transaction;
- a separate emergency role can clear it early.

See [Keeper](keeper.md).

## Where to see the fee

<p align="center"><img src="assets/market.png" alt="A market page showing the fee being charged right now" width="92%"></p>

Each market's page on the site shows the fee being charged right now, the session or state that
sets it, the band and the hard cap. The same numbers can be read from the hook: `modelOf`,
`bandOf`, `hoursOf`, `volParamsOf`, `pegOf`, `overrideOf` and `HARD_CAP`.
