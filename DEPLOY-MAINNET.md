# Deploying Dynamous to Robinhood Chain

A runbook for the first mainnet deployment (chain 4663). Every command runs from the repository root unless it says otherwise. You run them yourself, with your own key: nothing here needs a private key in a file, an environment variable or a chat.

## The short way: the Deploy page

The web app has a page that does steps 3 to 5 from a browser wallet: open `/deploy` on the site, connect the wallet that will deploy, and press each button in turn. Every button sends one transaction that you confirm in the wallet. At the end, download the deployment file, save it as `dapp/src/generated/deployment.json`, commit and push (step 6).

The page and the scripts below do the same thing; use one or the other. The page needs no command line and no RPC endpoint of its own, because it reads and sends through the wallet. After changing a contract or a catalogue, refresh what the page deploys with `forge build && node dapp/scripts/build-deploy-artifacts.mjs`.

## Before you start

Read these first. None of them can be undone after step 3.

- **The contracts have not been audited.** Real funds will be at risk from the first deposit. Decide whether that is acceptable before you deploy.
- **The token is permanent.** Its name (`Dynamous`), symbol (`DYN`) and the one-off initial supply are fixed at deployment. After it, only the Minter can mint, on its weekly schedule.
- **The hard fee cap is permanent.** `HARD_CAP` (default 5%) is the highest swap fee the hook can ever charge.
- **The admin controls everything else**: fee models, pausing, roles. Plan for it to end up in a multisig.

You need:

| | |
| --- | --- |
| Foundry and Node.js 22.18+ | `forge test` must pass (139 tests) |
| An RPC endpoint for chain 4663 | the public one is `https://rpc.mainnet.chain.robinhood.com`; it must be reachable from your connection |
| A deployer account with ETH on Robinhood Chain | the local simulation of the deployment used about 22.5 million gas; configuring 195 markets costs more on top |
| The admin address | a multisig you control |
| Optional: keeper and emergency addresses | two separate accounts |

## 1. Put the deployer key in an encrypted keystore

```shell
cast wallet import dynamous-deployer --interactive
```

Foundry asks for the private key and a password and stores the key encrypted under `~/.foundry/keystores`. Later commands ask for the password again. Then note the address:

```shell
cast wallet address --account dynamous-deployer
```

## 2. Set the values and check the chain

```shell
export RPC_URL=https://rpc.mainnet.chain.robinhood.com
export DEPLOYER=0x...   # the address from step 1
export POOL_MANAGER=0x8366a39CC670B4001A1121B8F6A443A643e40951
```

`POOL_MANAGER` is Uniswap v4's PoolManager on Robinhood Chain; the script refuses any other address on chain 4663. Check all three of these before going on:

```shell
cast chain-id --rpc-url $RPC_URL                      # must print 4663
cast code $POOL_MANAGER --rpc-url $RPC_URL | head -c 20   # must not be 0x
cast balance $DEPLOYER --ether --rpc-url $RPC_URL
```

Choose the deployment settings:

| Variable | Meaning | Default |
| --- | --- | --- |
| `ADMIN` | the account that ends up as the only admin | required |
| `INITIAL_SUPPLY` | DYN minted once, in wei (18 decimals) | 0 |
| `SUPPLY_RECIPIENT` | who receives it | `ADMIN` |
| `KEEPER` | may write temporary fee adjustments inside each pool's band | nobody |
| `EMERGENCY` | may end a fee adjustment early | nobody |
| `HARD_CAP` | highest swap fee ever, in pips | 50000 (5%) |

**Use the deployer as `ADMIN` for now.** Step 4 has to be sent by the admin, and `forge script` cannot send from a multisig. Step 5 hands the admin role to the multisig once the markets are set up.

```shell
export ADMIN=$DEPLOYER
export SUPPLY_RECIPIENT=0x...            # where the initial DYN should go, e.g. the multisig
export INITIAL_SUPPLY=0                  # in wei; 1,000,000 DYN is 1000000000000000000000000
```

## 3. Deploy the protocol

Simulate first. This sends nothing:

```shell
forge script script/DeployMainnet.s.sol --rpc-url $RPC_URL --account dynamous-deployer --sender $DEPLOYER
```

It must end with `SIMULATION COMPLETE` and show the estimated cost. Then send it:

```shell
forge script script/DeployMainnet.s.sol --rpc-url $RPC_URL --account dynamous-deployer --sender $DEPLOYER --broadcast
```

The addresses are written to `deployments/4663.json`. To publish the source on the block explorer, add `--verify --verifier blockscout --verifier-url https://robinhoodchain.blockscout.com/api/` (this explorer URL has not been tried from this repository).

## 4. Set up the markets

The catalogue `markets/robinhood-4663.json` lists 195 assets against USDG. The script checks each token's address and symbol on-chain, gives each market its fee model, and opens the pool of every asset that has a fresh price feed.

```shell
export HOOK=$(node -p "require('./deployments/4663.json').hook")
export UTC_OFFSET=-5     # New York's offset from UTC: -5 in winter, -4 during daylight saving
```

Simulate, read the output, then send:

```shell
forge script script/ConfigureMarkets.s.sol --rpc-url $RPC_URL --account dynamous-deployer --sender $DEPLOYER
```

```shell
forge script script/ConfigureMarkets.s.sol --rpc-url $RPC_URL --account dynamous-deployer --sender $DEPLOYER --broadcast
```

The output ends with three counts: fee models set, pools opened, skipped. An asset is skipped when nothing is deployed at its address or its on-chain symbol differs from the catalogue. An asset without a price gets its fee model but no pool; give it a `priceE6` in the catalogue (price in USDG times 1,000,000) and run the script again. Running it again is safe: it only does what is still missing. The result is written to `deployments/4663-markets.json`.

The catalogue was built from a third party's copy of Robinhood's token registry. Before sending, compare a few addresses in it with the official list at https://docs.robinhood.com/chain/contracts.

## 5. Hand the admin role to the multisig

```shell
export AUTHORITY=$(node -p "require('./deployments/4663.json').authority")
export MULTISIG=0x...
```

Grant first, confirm, and only then give up the deployer's role. Renouncing before the multisig holds the role would leave the protocol without an admin for good.

```shell
cast send $AUTHORITY "grantRole(uint64,address,uint32)" 0 $MULTISIG 0 --rpc-url $RPC_URL --account dynamous-deployer
```

```shell
cast call $AUTHORITY "hasRole(uint64,address)(bool,uint32)" 0 $MULTISIG --rpc-url $RPC_URL    # must print true
```

```shell
cast send $AUTHORITY "renounceRole(uint64,address)" 0 $DEPLOYER --rpc-url $RPC_URL --account dynamous-deployer
```

```shell
cast call $AUTHORITY "hasRole(uint64,address)(bool,uint32)" 0 $DEPLOYER --rpc-url $RPC_URL    # must print false
```

## 6. Point the web app at mainnet

```shell
node dapp/scripts/use-deployment.mjs 4663
```

It prints the number of markets and how many are open. Then check the build and publish:

```shell
cd dapp && npm run build
```

```shell
git add deployments/4663.json deployments/4663-markets.json dapp/src/generated/deployment.json && git commit -m "Point the web app at Robinhood Chain" && git push
```

The push deploys the site. It reads the chain through the public RPC; to use another endpoint, set `NEXT_PUBLIC_RPC_URL` in the hosting environment.

## 7. After the deployment

- **Liquidity.** An open pool has a price but nothing to trade against. Whoever adds liquidity first should compare the pool price with the real price before depositing: the starting price came from a feed or the catalogue.
- **Keeper.** If you named a `KEEPER`, run the service with that account's encrypted keystore; the settings are at the top of `keeper/src/index.ts`. Start without `--send` and read its reports first.
- **Emissions.** Weekly DYN emissions begin once someone starts them from the Vote page. From then on they follow the Minter's schedule.
- **Incentive tokens.** The admin allowlists them on the Voter with `setIncentiveToken`.
- **Stock market holidays and daylight saving.** The admin sets holidays with `setHolidays` and changes the New York offset with `setUtcOffset` when the clocks change.

## If something goes wrong

- **A script stops halfway.** Run the same command again with `--resume` to send the transactions that are left. `ConfigureMarkets` can also simply be run again.
- **The deployment went out with a wrong setting.** Contracts cannot be edited. Deploy again; the first set of contracts stays on-chain, unused.
- **To go back to the local test network in the web app**, run the local deploy script again (see the README).

## Replacing the swap router

The swap router has no admin and no other contract refers to it, so a newer version can be
deployed beside the old one at any time. Pools, liquidity, locks and votes are untouched.

1. Open the Deploy page with the wallet that deployed. If the router on the chain is an older
   version, section 3 shows **Deploy the new swap router**. Any wallet can pay for this step.
2. Download the deployment file again (the page's last section) and install it with
   `node dapp/scripts/use-deployment.mjs 4663`.

Token approvals are per router: wallets approve the new one the first time they swap through it.
The old router keeps working for anyone who still calls it.

## Adding the liquidity vault

The vault (`src/LiquidityVault.sol`) is optional and separate: it lets people deposit with one
token and leaves the price range to the keeper. Nothing else refers to it, so it can be added
after everything else. It has not been audited, and it holds its depositors' liquidity.

1. Open the Deploy page with the admin wallet. In section 5, **Deploy the liquidity vault**
   (any wallet can pay for this one), then **Let the keeper role rebalance**, then pick a range
   width and **Open vaults** until every open pool has one (20 pools per transaction).
2. Download the deployment file again and install it with
   `node dapp/scripts/use-deployment.mjs 4663`. Put the vault's address in
   `deployments/4663.json` as `"vault"` first if you keep that file by hand. The Portfolio page
   shows the vault once the file is pushed.
3. Run the keeper with `--send` from an account that holds the keeper role. Without it nothing
   moves a range, and a vault whose price has left its range earns nothing until one does.

What the admin and keeper can and cannot do there:

- The admin opens vaults, changes their limits (`setLimits`) and pauses new deposits
  (`setDepositsPaused`). Nobody can pause withdrawals or take deposits out.
- The keeper can only call `rebalance`. Each rebalance swaps in the pool and pays its fee, so a
  careless keeper costs depositors money. The contract limits how much: one rebalance per pool
  every 10 minutes, no swap while the pool's fee is above 1%, a price move of at most 120 ticks
  (about 1.2%), and at most 1% of the vault left undeployed.

## Adding limit orders

`LimitOrders` is a separate contract that needs only the hook's address: no role, no setting,
and any wallet can deploy it. On the Deploy page, section **6 · Limit orders**, press
*Deploy limit orders*, then download the deployment file again (it now has a `limitOrders`
address), save it as `deployments/<chainId>.json`, run `node dapp/scripts/use-deployment.mjs
<chainId>` and push. The *Limit* tab appears on every market page.

Run the keeper with `--send` so that orders are paid out soon after the price has gone through
them; it needs no role for this, only gas. Without a keeper, owners can still collect a filled
order themselves, but an order nobody collects turns back if the price does.

The contract is unaudited, like the rest. It holds every open order's liquidity in the hook
under its own name.

## Replacing the voting contracts

The first vote escrow has no permanent locks, merging or splitting, and its voter cannot pay
several epochs in one call. None of these contracts can be changed in place, and the voter,
gauge, rebase distributor and minter each hold the address of the one before, so all five are
deployed again. The hook, the pools, the token and the access manager stay as they are.

Do it **before anyone has locked tokens or staked liquidity**. Locks stay in the old escrow
(they can be withdrawn there when they expire, but no longer vote or earn), staked liquidity
would have to be unstaked and staked again to be counted by the new gauge, and the new minter
starts the emission schedule again from its first week. The Deploy page refuses while the old
escrow holds tokens.

1. Open the Deploy page. Under **3 · Contracts** it says the escrow is the first version. Press
   the button five times, once per contract (any wallet; the voter step is two transactions,
   because the escrow is then told which voter to read).
2. With the admin wallet, press **Switch to the new voting contracts**. One transaction takes
   the voter, minter and emission roles from the old contracts and gives them to the new ones,
   points the hook's stake listener at the new gauge, and lets the new voter accept the
   governance token and the quote token as incentives. The old minter can mint nothing after it.
   It also allows voting on every market that is open at that moment: the new voter lets only
   pools the admin allowed be voted for, and starts with none.
3. Download the deployment file again and install it as before. If a liquidity vault was
   deployed, deploy it again in section 5: a vault pays out through the gauge it was built with.

Markets opened after the switch are not votable until the admin allows them: section
**4 · Markets** then shows **Allow voting on N open markets**. With the scripts, pass `VOTER` to
`ConfigureMarkets`. To stop voting on a pool, call `setVotable([id], false)` on the voter
through the access manager; votes already cast for it this epoch stand.

With the Foundry scripts instead of the page, `DeployMainnet.s.sol` now calls `setVoter` itself.


## Adding community listings

Optional. It lets anyone open a market for any token against the quote token; see "Community
tokens" in the README for what that does and does not check.

1. On the Deploy page, section **7 · Community listings**, press **Deploy community listings**.
   Any wallet can pay for this step.
2. With the admin wallet, press **Allow community listings**. One transaction does three things:
   giving a pool a volatility fee model becomes role 6 on the access manager, and that role is
   granted to the listings contract and to the admin wallet. The admin needs it to keep setting
   up the catalogue's own crypto markets.
3. Download the deployment file again (section 9) and install it, so the site shows the
   Community page.

If the admin role is later handed to a multisig, grant the multisig role 6 too. To stop new
listings, revoke role 6 from the listings contract; markets already listed are not affected.
