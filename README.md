<p align="center">
  <a href="https://dynamous.io"><img src="docs/assets/banner.png" alt="Dynamous: fees that move with the market" width="100%"></a>
</p>

<p align="center">
  <a href="https://dynamous.io"><img alt="App" src="https://img.shields.io/badge/app-dynamous.io-5fd4b1?style=flat-square&labelColor=0b0d10"></a>
  <a href="docs/README.md"><img alt="Docs" src="https://img.shields.io/badge/docs-read-5fd4b1?style=flat-square&labelColor=0b0d10"></a>
  <img alt="Solidity" src="https://img.shields.io/badge/solidity-0.8.26-eceff3?style=flat-square&labelColor=0b0d10">
  <img alt="Uniswap v4" src="https://img.shields.io/badge/uniswap-v4%20hooks-eceff3?style=flat-square&labelColor=0b0d10">
  <img alt="Chain" src="https://img.shields.io/badge/chain-4663-eceff3?style=flat-square&labelColor=0b0d10">
  <a href="https://x.com/DynamousApp"><img alt="X" src="https://img.shields.io/badge/X-@DynamousApp-eceff3?style=flat-square&labelColor=0b0d10"></a>
</p>

# Dynamous

A dynamic-fee exchange built on Uniswap v4 hooks, with ve(3,3) emissions. The governance token
is Dynamous (DYN). **The contracts are unaudited. Do not use them with real funds.**

## Links

| | |
| --- | --- |
| App | https://dynamous.io |
| Token page | https://dynamous.io/token |
| X | https://x.com/DynamousApp |
| Network | Robinhood Chain (chain 4663) |

## Documentation

The [docs](docs/README.md) explain the fee models with their numbers, liquidity and staking, locking and
voting, the token, the contracts' roles and limits, the keeper, and the security status.

## Deployed contracts

On Robinhood Chain. The same list is in [`deployments/4663.json`](deployments/4663.json).

| Contract | Address |
| --- | --- |
| Dynamic-fee hook | `0x4F594AF66D095b125239AE128aC336F88E426880` |
| Swap router | `0xF57A3D6b7d17022a5fCfb2C17a17354080c27A9b` |
| Access manager | `0x1052c8A44fA9997Def1f6b9464BC4Cea4f5258e8` |
| Voting escrow | `0xCDDB57eCa3a6365f061C337BA6F097AB4Ae18f78` |
| Voter | `0x769bD9983766f48A873d5Ee5592527E6572C71d5` |
| Gauge | `0x9F48158B3427E8988Fe0c01A49337D47930f4516` |
| Rebase distributor | `0x3aab1e353FA2c2cddC62d35d7a7bC9045a12D747` |
| Minter | `0xD4E19fd47722E90d2eb3727Df864749c2Fa2a2E2` |
| Token locked by the voting escrow | `0x7365B8a6D73BA2c2856B89DEE276c738911F24c2` |
| Uniswap v4 pool manager (not ours) | `0x8366a39CC670B4001A1121B8F6A443A643e40951` |

The DYN token sold on the Pons launchpad is `0xcd4f4ff65bd67407de3d428b8d91761ad9fcff41`. The voting
escrow does not lock that token yet.

## What is here

| Folder | Contents |
| --- | --- |
| `src/` | The hook (`DynamicFeeHook`, `LiquidityHook`), the swap router, the managed-liquidity vault, limit orders, and the ve(3,3) contracts in `src/ve/` (voting escrow, voter, minter, gauge, rebase distributor) |
| `script/` | Deploy scripts for a local network and for mainnet, and the script that opens markets from a catalogue |
| `markets/` | The asset catalogue for Robinhood Chain and the script that builds it |
| `test/` | Foundry tests |
| `dapp/` | The web app (Next.js, wagmi, viem) |
| `keeper/` | The off-chain keeper: temporary fee adjustments within each pool's band, keeping the rewards gauge up to date, moving the vaults' price ranges, and filling limit orders |

## Fees

Each pool has a fee model (market hours, volatility, or peg-aware) and a band set by the admin:

    fee = min(hard cap, clamp(model fee + keeper adjustment, band min, band max))

The keeper's adjustment expires by itself (at most one day) and a separate emergency role can clear it early.

## Run it locally

Requires [Foundry](https://book.getfoundry.sh/) and Node.js 22.18 or newer.

```shell
git submodule update --init --recursive
forge test

anvil
forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --unlocked --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266

cd dapp && npm install && npm run dev
```

The local deploy writes the addresses the web app reads to `dapp/src/generated/deployment.json`.
The copy in this repository points at a local test network, so a hosted build of the web app
shows live data only once a real deployment has been written there
(`node dapp/scripts/use-deployment.mjs <chainId>`). [DEPLOY-MAINNET.md](DEPLOY-MAINNET.md) walks through
the deployment to Robinhood Chain.

## Keeper

```shell
cd keeper && npm install && npm test
RPC_URL=http://127.0.0.1:8545 node src/index.ts          # report only
```

Sending transactions needs `--send` and an encrypted keystore; see the top of `keeper/src/index.ts`.

## Managed liquidity

`src/LiquidityVault.sol` is an optional contract on top of the hook. For each pool it is opened
on, it keeps one staked price range and hands out shares of it:

- **Deposit with one token.** The vault sells what is needed in the pool itself, adds the
  liquidity and returns what does not fit. The dApp works out how much to sell
  (`dapp/src/lib/vaultMath.ts`) and bounds the price the deposit will accept.
- **The range follows the price.** When the price has left the range and stayed put for a few
  cycles, the keeper moves the range back over it (`keeper/src/vault.ts`). Where a market has a
  reference price, the keeper does not follow a pool price that is away from it.
- **Depositors earn DYN.** The range is staked, so its swap fees go to voters and the gauge's
  rewards are shared among the vault's depositors.

Withdrawals cannot be paused and need no keeper. The vault is in the Portfolio page under
*Add liquidity → Managed* once the deployment file has a `vault` address; see
`DEPLOY-MAINNET.md` for adding it. Keeper rules for it go under `"vaults"` in
`keeper/policy.json` (`"vaults": false` leaves the vaults alone).

## Locks (veDYN)

`src/ve/VotingEscrow.sol` locks DYN into a veNFT for 1 to 104 weeks; voting power is the amount
times the time left, out of 104 weeks. On top of that a lock's owner can:

- **Make it permanent.** It keeps its full power and never unlocks, until the owner ends that,
  which turns it into a 104-week lock.
- **Merge** one lock into another (the later unlock date is kept; the emptied veNFT stays with
  its owner so rewards from its past votes can still be claimed) and **split** part of a lock
  off into a new veNFT with the same unlock date.
- **Claim several epochs at once** (`Voter.claimMany`).
- **Only allowed pools get votes.** The voter keeps a list of pools the admin allowed
  (`setVotable`); a vote or an incentive for any other pool is refused. Since anyone can open a
  pool for a token of their own making, this is what keeps a week's emission from being voted
  into one. A pool taken off the list keeps the votes already cast for it until the epoch ends.

A lock that has voted in the running epoch cannot be merged away or split until its vote is
withdrawn or the epoch ends: a vote counts the power the lock had when it voted, and tokens
that left afterwards would vote again from where they went. The escrow reads that from the
voter, which the deployer names once (`setVoter`) and cannot change.

The first deployment's escrow has none of this, and the Vote page hides these controls when it
finds that version. `DEPLOY-MAINNET.md` describes replacing it.

## Limit orders

`src/LimitOrders.sol` is an optional contract on top of the hook, with no admin and no settings.
An order is liquidity in the narrowest price range the pool has (one tick spacing, about 0.6%),
on the far side of the current price:

- **It trades as the price moves through its range**, at the range's prices, so the price it
  gets is the range's average. A sell never starts below the price asked for, and a buy never
  above it; the page rounds the price to the nearest range that keeps that true.
- **It is paid out once the price is all the way through.** Anyone can call `fill`; the proceeds
  go to the order's owner only. The keeper does it each cycle (`keeper/src/orders.ts`, rules under
  `"orders"` in `keeper/policy.json`), and the owner can press *Collect* themselves.
- **Nothing guarantees a fill.** Until `fill` is called the order is ordinary liquidity: if the
  price comes back first, the order turns back into the token it started as.
- **It earns swap fees** while it waits and trades, like other unstaked liquidity, less the
  hook's claim fee. They are paid out with the order.

Cancelling is open to the owner at any time, cannot be paused, and returns whatever the order
holds. Orders are placed from a market's page under *Limit* and listed there and in the
Portfolio, once the deployment file has a `limitOrders` address; see `DEPLOY-MAINNET.md`.

## Reading the chain through the site

The pages read prices, fees and positions straight from the chain's public endpoint. Some
networks block that endpoint; there the browser switches to the site's own relay, `/api/rpc`,
after the first failed read (`dapp/src/lib/relay.ts`). The relay only reads, and only this
app's contracts, tokens and price feeds (`dapp/src/server/rpc/guard.ts`); it never sends a
transaction, and it passes nothing about the visitor on to the node. Transactions still go out
through the visitor's own wallet, so on such a network the wallet needs an endpoint it can reach.
Set `RPC_URL` on the server to relay through an endpoint of your own first (see *Reading the chain*).

## Profiles

Each wallet has a profile (display name, avatar colour, default slippage, favourite markets) at `/profile`.
It needs a connected wallet. Where it is kept depends on how the web app is configured:

| Setting | Profiles are kept | Sign-in |
| --- | --- | --- |
| nothing set | in the visitor's browser | none |
| `DATABASE_URL` and `SESSION_SECRET` | in a Neon Postgres database | the wallet signs a message (EIP-4361) |
| `PROFILE_STORE=memory` (development only) | in the dev server's memory | the wallet signs a message |

To switch on the database: create a Neon project, then set `DATABASE_URL` to its connection string and
`SESSION_SECRET` to at least 32 random characters (for example `openssl rand -hex 32`) in the web app's
environment. The `profiles` table is created on first use. Neither value belongs in git.


## Asset logos

`dapp/public/logos` holds one 96×96 PNG per listed asset, named `SYMBOL.png`, and `dapp/src/generated/logos.json` lists the symbols that have one. An asset without a file shows its initials instead. The stock and fund logos were retrieved from financialmodelingprep.com, the Oklo, Trump Media and Ethereum marks from the nvstly/icons collection, and the USDG mark from CoinGecko. They are trademarks of their owners and are used only to identify each asset; `DYN.svg` is this project's own mark.

## Price charts and analytics

The dApp keeps its own index of the pool manager's `Swap`, `ModifyLiquidity` and `Initialize`
events for the listed pools (`dapp/src/server/analytics/`). It feeds the price chart on each
market page and the Analytics page: liquidity, swap volume, fees and swap counts.

- **No background job.** Every request for analytics first brings the index up to the chain, for
  a few seconds at most, so the figures are as fresh as the last visit. A long history is read
  over several visits; the pages say how many blocks are still to go.
- **Storage** is the Postgres database in `DATABASE_URL`, in tables that start with `ax_`. They
  are created on first use. Without a database the charts are simply not shown; on a developer's
  machine the index lives in memory instead.
- **Reading the chain** uses two endpoints when `RPC_URL` is set on the server: that one and
  the chain's public one. A provider's free plan typically answers fast but keeps only the
  newest blocks and counts every call against a per-second limit, while the public endpoint
  answers everything but turns a busy server away. So events (`eth_getLogs`) go to the public
  endpoint, everything else to `RPC_URL`, and whatever one declines is asked at the other. The
  relay (`/api/rpc`) and the index both work this way. `RPC_URL` is as good as a key: set it in
  the hosting environment, never as `NEXT_PUBLIC_RPC_URL` and never in the repository. Without
  it only the public endpoint is used. Indexing starts at the block the hook was created in. A node that keeps no old
  state cannot say which block that was; the index then looks back for the first pool that was
  opened, over as many requests as it takes. To skip the search, set `startBlock` in the
  deployment file.
- Prices are the pool's price after each swap; volume and fees are valued in the quote token;
  liquidity is valued at each pool's current price.

## Points and invitations

The Points page shows a score for each wallet, counted by the same index that feeds the charts
(`dapp/src/server/analytics/indexer.ts`), so it needs the same database and nothing else. The
rules are in `dapp/src/lib/points.ts`:

- **Trading:** 100 points for each whole quote token of swap fees a wallet pays. A swap's event
  names the router, so the wallet is read from the transaction that carried it.
- **Liquidity:** 100 points for each whole quote token of fees a wallet collects (`FeesClaimed`
  on the hook), with the base-token part valued at the pool's price at that moment.
- **Invitations:** a wallet that invited another is given 10% of that wallet's own points on
  top. The invited wallet keeps all of its points, and the share is not passed further up.

Counting fees rather than volume means points cost what they are worth: trading back and forth
to collect them pays the full fee each time.

An invitation link is `/?ref=<wallet address>`. The address waits in the visitor's browser until
they connect a wallet and confirm it on the Points page, which asks for the same sign-in
signature as a profile. A wallet's inviter is set once; a wallet cannot invite itself or one of
the wallets up its own chain of inviters. Invitations are kept in the `pt_referrals` table.

What is not counted: fees collected through the vault or a limit order (the contract collects
them on behalf of its users), fees from staked liquidity (those go to voters), and anything a
smart-contract wallet trades through a relayer (the relayer sent the transaction). Points are a
score only: there is no token behind them and nothing in the contracts reads them.

Changing a rule in `points.ts` only affects what is counted from then on. To count history again
under new rules, raise `INDEX_VERSION` in the indexer; every deployment then reads the chain from
the start. This release raises it once, so the first visit after deploying re-reads history.

## Community tokens

The hook only allows a pool that has a fee model, and only a trusted role can give it one. That
keeps the main list curated, and it also means nobody can open a market without the admin.
`src/CommunityListings.sol` is the way round it: a contract that holds that one right and uses it
for one thing. `list(token, sqrtPriceX96)` gives the token's pool against the quote token the
fixed community settings (0.30% when calm, up to 3% with fast price moves, tick spacing 60) and
creates the pool. Anyone can call it, for any token contract.

- **It cannot touch an existing market.** It refuses any pool that already has a fee model,
  which covers every catalogue market, opened or not, and every token listed before.
- **It has no owner and no settings**, and holds no tokens. To stop new listings, the admin
  revokes its role; markets already listed keep working.
- **Nobody checks the tokens.** A listed token can copy another token's name and symbol, be
  worthless, or be built so it cannot be sold. The site says so on every community page, shows
  the token's address next to its symbol, and addresses each market by that address
  (`/markets/0x…`) rather than by a symbol anyone can pick.

On the site, **Markets → Community tokens** lists them and has the form to list one; liquidity is
added from the Portfolio page like for any market. The site reads the newest 300 listings from
the chain. Community markets have price charts, and the Analytics page lists them in a table of their
own. Because anyone can list a token, price it and trade it with themselves, they are kept out
of everything such trading could inflate:

- the analytics totals and the daily volume chart count catalogue markets only, and a
  community pool's liquidity is counted as the quote tokens in it, never the token's own side;
- swaps and fees in community pools earn no points;
- the trending list on the home page follows the catalogue;
- they cannot be voted for unless the admin allows one (see *Locks*).

The site's index follows the newest 300 listings. A deployment that gains the listings contract
reads its history again from the start, so the community pools' earlier swaps are counted.

Setting it up is in `DEPLOY-MAINNET.md`, "Adding community listings".
