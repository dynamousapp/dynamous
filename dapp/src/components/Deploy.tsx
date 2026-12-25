"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPublicClient, createWalletClient, custom, formatEther, getAddress, http, isAddress, type Address, type EIP1193Provider, type Hex, type PublicClient } from "viem";
import { anvil } from "viem/chains";
import deployment from "@/generated/deployment.json";
import { DEV_ACCOUNT, robinhood } from "@/lib/wagmi";
import { shortAddress } from "@/lib/profile";
import {
  CREATE2_FACTORY,
  DEPLOY_STEPS,
  ROBINHOOD_CHAIN,
  ROBINHOOD_POOL_MANAGER,
  ROLE,
  configureMarkets,
  VAULT_WIDTHS,
  deployContract,
  escrowState,
  switchVoting,
  VOTING_KEYS,
  type VotingAddresses,
  deployLimitOrders,
  deployListings,
  allowVoting,
  votingPending,
  allowListings,
  listingsAllowed,
  deployVault,
  deploymentFile,
  enableVaults,
  grantAdmin,
  hasRole,
  openPools,
  planMarkets,
  renounceAdmin,
  reserveRebalanceForKeeper,
  setRoles,
  toWei,
  type Addresses,
  type Artifacts,
  type Catalogue,
  type Clients,
  type MarketPlan,
  type Settings,
  type VaultSetup,
  routerChainsPools,
  vaultSetup,
} from "@/lib/deployer";

/** Markets handled by one transaction. Small enough to stay well inside a block. */
const BATCH = 20;
/** The local test network is offered only while developing, with the node's unlocked account. */
const LOCAL = process.env.NODE_ENV !== "production" && (deployment.chainId as number) === anvil.id;
const DEFAULTS: Settings = { hardCap: 50_000, initialSupply: "0", recipient: "", keeper: "", emergency: "", utcOffset: -5 };

type Session = { clients: Clients; chainId: number; manager: Address };
type Checks = { balance: bigint; manager: boolean; factory: boolean };
type MarketState = { plans: MarketPlan[]; quoteDecimals: number; bundled: boolean };

const storageKey = (s: Session) => `dynamous-deploy:${s.chainId}:${s.clients.account}`;
const optional = (value: string) => value === "" || isAddress(value);
const firstLine = (error: unknown) => (error instanceof Error ? error.message.split("\n")[0] : "Something went wrong");

/** The local network has no catalogue file, so one is made from the test markets, at a made-up price where a feed is stale. */
function catalogueFor(chainId: number, artifacts: Artifacts): Catalogue | undefined {
  if (artifacts.catalogues[chainId]) return artifacts.catalogues[chainId];
  if (!LOCAL || chainId !== anvil.id || !deployment.markets.length) return undefined;
  const markets = deployment.markets as unknown as { base: string; quote: string; name: string; category: string; baseToken: string; quoteToken: string; feed: string }[];
  return {
    chainId,
    quote: markets[0].quoteToken,
    quoteSymbol: markets[0].quote,
    markets: markets.map((m) => ({ addr: m.baseToken, category: m.category, feed: m.feed, name: m.name, priceE6: 100_000_000, symbol: m.base })),
  };
}

export function Deploy() {
  const [session, setSession] = useState<Session | null>(null);
  const [checks, setChecks] = useState<Checks | null>(null);
  const [artifacts, setArtifacts] = useState<Artifacts | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [addresses, setAddresses] = useState<Addresses>({});
  const [wired, setWired] = useState(false);
  // false when the deployed swap router is the first version, which cannot cross two pools.
  const [routerCurrent, setRouterCurrent] = useState(true);
  // The deployed vote escrow: whether it is the current version, and what is locked in it.
  const [escrow, setEscrow] = useState<{ current: boolean; locked: bigint } | null>(null);
  // Replacement voting contracts deployed so far, before the protocol is switched over to them.
  const [nextVoting, setNextVoting] = useState<VotingAddresses>({});
  const [marketState, setMarketState] = useState<MarketState | null>(null);
  const [vault, setVault] = useState<VaultSetup | null>(null);
  const [listingsOn, setListingsOn] = useState(false);
  const [notVotable, setNotVotable] = useState<Hex[] | null>(null);
  const [vaultWidth, setVaultWidth] = useState<number>(VAULT_WIDTHS[1]);
  const [multisig, setMultisig] = useState("");
  const [admins, setAdmins] = useState({ me: false, multisig: false });
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(false);

  const catalogue = session && artifacts ? catalogueFor(session.chainId, artifacts) : undefined;
  const deployed = DEPLOY_STEPS.every((step) => addresses[step.key]);
  const nextStep = DEPLOY_STEPS.find((step) => !addresses[step.key]);
  const nextVotingKey = VOTING_KEYS.find((key) => !nextVoting[key]);

  // Everything shown is read back from the chain, so a reload or a second device picks up where the last one stopped.
  const refresh = useCallback(
    async (s: Session, current: Addresses, target: string) => {
      const client = s.clients.publicClient;
      const [balance, managerCode, factoryCode] = await Promise.all([
        client.getBalance({ address: s.clients.account }),
        client.getCode({ address: s.manager }),
        client.getCode({ address: CREATE2_FACTORY }),
      ]);
      setChecks({ balance, manager: (managerCode ?? "0x") !== "0x", factory: (factoryCode ?? "0x") !== "0x" });
      if (current.swapRouter) setRouterCurrent(await routerChainsPools(client, current.swapRouter));
      setEscrow(current.votingEscrow ? await escrowState(client, current.votingEscrow) : null);
      if (!current.authority) return;
      const isWired = current.minter ? await hasRole(client, current.authority, ROLE.emission, current.minter) : false;
      setWired(isWired);
      setAdmins({
        me: await hasRole(client, current.authority, ROLE.admin, s.clients.account),
        multisig: isAddress(target) ? await hasRole(client, current.authority, ROLE.admin, getAddress(target)) : false,
      });
      setListingsOn(current.listings ? await listingsAllowed(client, current) : false);
      if (!isWired || !catalogue) return;
      const planned = await planMarkets(client, catalogue, current);
      setMarketState(planned);
      setNotVotable(current.voter ? await votingPending(client, current, planned.plans, planned.bundled) : null);
      setVault(current.vault ? await vaultSetup(client, current, planned.plans, planned.bundled) : null);
    },
    [catalogue],
  );

  useEffect(() => {
    import("@/generated/deployArtifacts.json").then((module) => setArtifacts(module.default as unknown as Artifacts));
  }, []);

  // Load what this wallet already did on this chain, once the session and the artifacts are there.
  useEffect(() => {
    if (!session || !artifacts || loaded.current) return;
    loaded.current = true;
    let saved: { addresses?: Addresses; settings?: Settings; multisig?: string; nextVoting?: VotingAddresses } = {};
    try {
      saved = JSON.parse(localStorage.getItem(storageKey(session)) ?? "{}");
    } catch {}
    const savedMultisig = saved.multisig ?? "";
    setSettings({ ...DEFAULTS, ...saved.settings });
    setMultisig(savedMultisig);
    setNextVoting(saved.nextVoting ?? {});
    (async () => {
      // Keep the remembered contracts only as far as they really exist on this chain.
      const kept: Addresses = {};
      for (const step of DEPLOY_STEPS) {
        const address = saved.addresses?.[step.key];
        if (!address || !isAddress(address) || ((await session.clients.publicClient.getCode({ address })) ?? "0x") === "0x") break;
        kept[step.key] = address;
      }
      // The optional contracts; the ones this site already uses count too.
      for (const key of ["vault", "limitOrders", "listings"] as const) {
        const known = saved.addresses?.[key] ?? (deployment.chainId === session.chainId ? (deployment as Record<string, unknown>)[key] : undefined);
        if (kept.minter && typeof known === "string" && isAddress(known) && ((await session.clients.publicClient.getCode({ address: known })) ?? "0x") !== "0x") kept[key] = known;
      }
      setAddresses(kept);
      await refresh(session, kept, savedMultisig);
    })().catch((e) => setError(firstLine(e)));
  }, [session, artifacts, refresh]);

  useEffect(() => {
    if (!session || !loaded.current) return;
    try {
      localStorage.setItem(storageKey(session), JSON.stringify({ addresses, settings, multisig, nextVoting }));
    } catch {}
  }, [session, addresses, settings, multisig, nextVoting]);

  async function run(label: string, action: (s: Session) => Promise<Addresses | void>) {
    if (!session) return;
    setBusy(label);
    setError(null);
    let current = addresses;
    try {
      const changed = await action(session);
      if (changed) {
        current = changed;
        setAddresses(changed);
      }
    } catch (e) {
      setError(firstLine(e));
    }
    try {
      await refresh(session, current, multisig);
    } catch (e) {
      setError((previous) => previous ?? firstLine(e));
    }
    setBusy(null);
  }

  async function connect(kind: "wallet" | "local") {
    setError(null);
    try {
      if (kind === "local") {
        const transport = http("http://127.0.0.1:8545");
        const clients: Clients = {
          publicClient: createPublicClient({ chain: anvil, transport }) as PublicClient,
          walletClient: createWalletClient({ chain: anvil, transport, account: DEV_ACCOUNT }),
          account: DEV_ACCOUNT,
        };
        setSession({ clients, chainId: anvil.id, manager: getAddress(deployment.poolManager) });
        return;
      }
      const provider = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
      if (!provider) throw new Error("No browser wallet found. Install one, or open this page in your wallet's browser.");
      const transport = custom(provider);
      const walletClient = createWalletClient({ chain: robinhood, transport });
      const [account] = await walletClient.requestAddresses();
      if ((await walletClient.getChainId()) !== ROBINHOOD_CHAIN) {
        try {
          await walletClient.switchChain({ id: ROBINHOOD_CHAIN });
        } catch {
          await walletClient.addChain({ chain: robinhood });
        }
        if ((await walletClient.getChainId()) !== ROBINHOOD_CHAIN) throw new Error("Switch your wallet to Robinhood Chain and connect again.");
      }
      // Reads go through the wallet too, so the page needs no RPC endpoint of its own.
      const clients: Clients = { publicClient: createPublicClient({ chain: robinhood, transport }) as PublicClient, walletClient, account: getAddress(account) };
      setSession({ clients, chainId: ROBINHOOD_CHAIN, manager: ROBINHOOD_POOL_MANAGER });
    } catch (e) {
      setError(firstLine(e));
    }
  }

  const context = (s: Session) => ({ manager: s.manager, addresses, settings, account: s.clients.account });
  const settingsError = !Number.isInteger(settings.hardCap) || settings.hardCap < 1 || settings.hardCap > 1_000_000
    ? "The hard cap must be between 1 and 1,000,000 pips."
    : !/^\d*\.?\d*$/.test(settings.initialSupply.trim())
      ? "The initial supply must be a number."
      : !optional(settings.recipient) || !optional(settings.keeper) || !optional(settings.emergency)
        ? "One of the addresses is not valid. Check it for a typo: mixed-case addresses carry a checksum."
        : settings.keeper && settings.keeper.toLowerCase() === settings.emergency.toLowerCase()
          ? "Keeper and emergency must be different accounts."
          : null;
  const ready = Boolean(session && artifacts && checks?.manager && accepted && !busy);

  const plans = marketState?.plans ?? [];
  const listed = plans.filter((p) => !p.skipped);
  const toConfigure = listed.filter((p) => !p.configured);
  const toOpen = listed.filter((p) => p.configured && !p.opened && p.sqrtPrice > 0n);
  const noPrice = listed.filter((p) => !p.opened && p.sqrtPrice === 0n);

  function download() {
    if (!session || !catalogue || !marketState) return;
    const admin = admins.me || !isAddress(multisig) ? session.clients.account : getAddress(multisig);
    const file = deploymentFile(session.chainId, session.manager, admin, addresses, catalogue, marketState.plans, marketState.quoteDecimals);
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2) + "\n"], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `deployment-${session.chainId}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const text = (key: "recipient" | "keeper" | "emergency" | "initialSupply", label: string, hint: string, placeholder: string) => (
    <label className="field text">
      <span className="field-top">
        <span>{label}</span>
        <span>{hint}</span>
      </span>
      <input value={settings[key]} placeholder={placeholder} disabled={wired} spellCheck={false} onChange={(e) => setSettings((current) => ({ ...current, [key]: e.target.value.trim() }))} />
    </label>
  );

  return (
    <div className="stack deploy">
      <section className="card">
        <div className="card-head">
          <h2>Before you start</h2>
          <span className="status warn">Cannot be undone</span>
        </div>
        <ul className="deploy-list">
          <li>The contracts have not been audited. Real funds are at risk from the first deposit.</li>
          <li>The token&rsquo;s name and symbol, its one-off initial supply and the hard fee cap are fixed for good once deployed.</li>
          <li>Your wallet becomes the admin and pays for every step. The last section hands the admin role to a multisig.</li>
          <li>Each button sends one transaction that you confirm in your wallet. Nothing is sent without that.</li>
        </ul>
        <label className="deploy-check">
          <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
          <span>I understand, and I am deploying with my own wallet and funds.</span>
        </label>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>1 · Wallet</h2>
          {session && <span className="status calm">{session.chainId === ROBINHOOD_CHAIN ? "Robinhood Chain" : "Local test network"}</span>}
        </div>
        {!session ? (
          <div className="deploy-actions">
            <button className="button" onClick={() => connect("wallet")}>
              Connect wallet
            </button>
            {LOCAL && (
              <button className="button ghost" onClick={() => connect("local")}>
                Use the local test account
              </button>
            )}
          </div>
        ) : (
          <dl className="rows">
            <div>
              <dt>Deployer</dt>
              <dd className="mono">{session.clients.account}</dd>
            </div>
            <div>
              <dt>Balance</dt>
              <dd>{checks ? `${Number(formatEther(checks.balance)).toLocaleString("en-US", { maximumFractionDigits: 5 })} ETH` : "–"}</dd>
            </div>
            <div>
              <dt>Uniswap v4 PoolManager</dt>
              <dd>{!checks ? "–" : checks.manager ? "Found" : "Not found on this chain"}</dd>
            </div>
            <div>
              <dt>Deployment proxy for the hook</dt>
              <dd>{!checks ? "–" : checks.factory ? "Found" : "Not found on this chain"}</dd>
            </div>
          </dl>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>2 · Settings</h2>
          <span className="muted small">{wired ? "Fixed: already deployed" : "Used by the steps below"}</span>
        </div>
        <div className="form">
          {text("initialSupply", "Initial DYN supply", "whole tokens, minted once", "0")}
          {text("recipient", "Supply recipient", "defaults to your wallet", "0x…")}
          <label className="field text">
            <span className="field-top">
              <span>Hard fee cap</span>
              <span>{(settings.hardCap / 10_000).toLocaleString("en-US")}% · in pips</span>
            </span>
            <input
              value={settings.hardCap}
              inputMode="numeric"
              disabled={Boolean(addresses.hook)}
              onChange={(e) => setSettings((current) => ({ ...current, hardCap: Number(e.target.value.replace(/\D/g, "")) }))}
            />
          </label>
          {text("keeper", "Keeper", "optional · may adjust fees inside each band", "0x…")}
          {text("emergency", "Emergency", "optional · may end an adjustment early", "0x…")}
        </div>
        {settingsError && <p className="notice bad">{settingsError}</p>}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>3 · Contracts</h2>
          <span className="muted small">
            {DEPLOY_STEPS.filter((s) => addresses[s.key]).length + (wired ? 1 : 0)} of {DEPLOY_STEPS.length + 1} done
          </span>
        </div>
        <dl className="rows">
          {DEPLOY_STEPS.map((step) => (
            <div key={step.key}>
              <dt>{step.label}</dt>
              <dd className="mono">{addresses[step.key] ?? "–"}</dd>
            </div>
          ))}
          <div>
            <dt>Roles and initial supply</dt>
            <dd>{wired ? "Set" : "–"}</dd>
          </div>
        </dl>
        {nextStep ? (
          <button
            className="button wide"
            disabled={!ready || Boolean(settingsError) || (nextStep.key === "hook" && !checks?.factory)}
            onClick={() => run(`Deploying ${nextStep.label}…`, async (s) => ({ ...addresses, [nextStep.key]: await deployContract(s.clients, artifacts!, context(s), nextStep.key) }))}
          >
            {busy ?? `Deploy: ${nextStep.label}`}
          </button>
        ) : !wired ? (
          <button className="button wide" disabled={!ready || Boolean(settingsError)} onClick={() => run("Setting roles…", (s) => setRoles(s.clients, context(s), catalogue?.quote as Address | undefined))}>
            {busy ?? (toWei(settings.initialSupply) > 0n ? "Set roles and mint the initial supply" : "Set roles")}
          </button>
        ) : (
          <p className="notice ok">All contracts are deployed and wired together.</p>
        )}
        {deployed && wired && escrow && !escrow.current && (
          <>
            <p className="notice">
              This vote escrow is the first version. A newer one adds permanent locks, merging and splitting locks, and claiming several epochs of rewards at once. It cannot be
              changed in place: the escrow, voter, gauge, rebase distributor and minter are deployed again (six transactions from any wallet), then the admin switches the
              protocol over in one more. Locks and staked liquidity recorded in the old contracts do not move, and the emission schedule starts again from its first week.
            </p>
            <dl className="rows">
              {VOTING_KEYS.map((key) => (
                <div key={key}>
                  <dt>New: {DEPLOY_STEPS.find((step) => step.key === key)!.label}</dt>
                  <dd className="mono">{nextVoting[key] ?? "–"}</dd>
                </div>
              ))}
              <div>
                <dt>Locked in the current escrow</dt>
                <dd>{Number(escrow.locked / 10n ** 14n) / 1e4} tokens</dd>
              </div>
            </dl>
            {escrow.locked > 0n ? (
              <p className="notice bad">Tokens are locked in the current escrow. Switching would leave those locks without votes or rewards, so this page will not do it.</p>
            ) : nextVotingKey ? (
              <button
                className="button wide"
                disabled={!ready}
                onClick={() =>
                  run(`Deploying: ${DEPLOY_STEPS.find((step) => step.key === nextVotingKey)!.label}…`, async (s) => {
                    const created = await deployContract(s.clients, artifacts!, { ...context(s), addresses: { ...addresses, ...nextVoting } }, nextVotingKey);
                    setNextVoting((current) => ({ ...current, [nextVotingKey]: created }));
                  })
                }
              >
                {busy ?? `Deploy the new one: ${DEPLOY_STEPS.find((step) => step.key === nextVotingKey)!.label}`}
              </button>
            ) : (
              <button
                className="button wide"
                disabled={!ready || !admins.me}
                onClick={() =>
                  run("Switching to the new voting contracts…", async (s) => {
                    await switchVoting(
                      s.clients,
                      addresses,
                      nextVoting,
                      catalogue?.quote as Address | undefined,
                      (marketState?.plans ?? []).filter((plan) => !plan.skipped && plan.opened).map((plan) => plan.id),
                    );
                    // A vault pays out through the gauge it was built with, so one tied to the old gauge is dropped.
                    const { vault: _old, ...rest } = addresses;
                    void _old;
                    setNextVoting({});
                    return { ...rest, ...nextVoting };
                  })
                }
              >
                {busy ?? (admins.me ? "Switch to the new voting contracts" : "Only the admin can switch")}
              </button>
            )}
          </>
        )}
        {deployed && !routerCurrent && (
          <>
            <p className="notice">
              This swap router is the first version: it trades one pool at a time. A newer one can swap one asset for another through {catalogue?.quoteSymbol ?? "the quote token"} in
              a single transaction. Deploying it changes nothing else; download the deployment file again afterwards.
            </p>
            <button
              className="button wide"
              disabled={!ready}
              onClick={() => run("Deploying the new swap router…", async (s) => ({ ...addresses, swapRouter: await deployContract(s.clients, artifacts!, context(s), "swapRouter") }))}
            >
              {busy ?? "Deploy the new swap router"}
            </button>
          </>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>4 · Markets</h2>
          <span className="muted small">{catalogue ? `${catalogue.markets.length} assets against ${catalogue.quoteSymbol}` : "No catalogue for this chain"}</span>
        </div>
        {!wired || !marketState ? (
          <p className="muted">{wired ? "Reading the catalogue from the chain…" : "Available once the contracts are deployed."}</p>
        ) : (
          <>
            <dl className="rows">
              <div>
                <dt>Fee model set</dt>
                <dd>
                  {listed.length - toConfigure.length} of {listed.length}
                </dd>
              </div>
              <div>
                <dt>Pools open</dt>
                <dd>
                  {listed.filter((p) => p.opened).length} of {listed.length}
                </dd>
              </div>
              <div>
                <dt>Waiting for a price</dt>
                <dd title={noPrice.map((p) => p.asset.symbol).join(", ")}>{noPrice.length}</dd>
              </div>
              <div>
                <dt>Left out</dt>
                <dd title={plans.filter((p) => p.skipped).map((p) => `${p.asset.symbol}: ${p.skipped}`).join("\n")}>{plans.length - listed.length}</dd>
              </div>
            </dl>
            <div className="deploy-choice" role="radiogroup" aria-label="New York time, for market hours">
              <span className="muted small">New York time, for market hours</span>
              {([-5, -4] as const).map((offset) => (
                <button
                  key={offset}
                  type="button"
                  role="radio"
                  aria-checked={settings.utcOffset === offset}
                  className={settings.utcOffset === offset ? "chip-button active" : "chip-button"}
                  disabled={toConfigure.length === 0}
                  onClick={() => setSettings((current) => ({ ...current, utcOffset: offset }))}
                >
                  {offset === -5 ? "Winter (UTC−5)" : "Summer (UTC−4)"}
                </button>
              ))}
            </div>
            {toConfigure.length > 0 ? (
              <button
                className="button wide"
                disabled={!ready || !admins.me}
                onClick={() => run("Setting fee models…", (s) => configureMarkets(s.clients, addresses, toConfigure.slice(0, BATCH), settings.utcOffset))}
              >
                {busy ?? `Set fee models: next ${Math.min(BATCH, toConfigure.length)} of ${toConfigure.length}`}
              </button>
            ) : toOpen.length > 0 ? (
              <button className="button wide" disabled={!ready} onClick={() => run("Opening pools…", (s) => openPools(s.clients, s.manager, toOpen.slice(0, BATCH), marketState.bundled))}>
                {busy ?? `Open pools: next ${Math.min(BATCH, toOpen.length)} of ${toOpen.length}`}
              </button>
            ) : (
              <p className="notice ok">Every listed market has its fee model, and every market with a price is open.</p>
            )}
            {!admins.me && toConfigure.length > 0 && <p className="notice bad">Only the admin can set fee models, and this wallet no longer is.</p>}
            {notVotable && notVotable.length > 0 && (
              <>
                <p className="notice">
                  {notVotable.length} open {notVotable.length === 1 ? "market is" : "markets are"} not allowed for voting yet, so {notVotable.length === 1 ? "it gets" : "they get"} no votes, incentives or
                  emissions. Only markets the admin allows can be voted for; community tokens never are unless you allow them yourself.
                </p>
                <button className="button wide" disabled={!ready || !admins.me} onClick={() => run("Allowing…", async (s) => void (await allowVoting(s.clients, addresses, notVotable.slice(0, 200))))}>
                  {busy ?? (admins.me ? `Allow voting on ${Math.min(notVotable.length, 200)} open ${notVotable.length === 1 ? "market" : "markets"}` : "Only the admin can allow voting")}
                </button>
              </>
            )}
            {!marketState.bundled && toOpen.length > 1 && <p className="muted small note">This chain has no Multicall3, so each pool is opened by its own transaction.</p>}
          </>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>5 · Managed liquidity</h2>
          <span className="muted small">Optional</span>
        </div>
        <p className="muted">
          A vault lets people add liquidity with one token and leave the price range to a keeper. It is a separate contract that holds its depositors&apos; liquidity; nothing else depends
          on it, and it can be added at any time.
        </p>
        {!wired || !marketState ? (
          <p className="muted">Available once the markets are set up.</p>
        ) : !addresses.vault ? (
          <button className="button wide" disabled={!ready} onClick={() => run("Deploying the vault…", async (s) => ({ ...addresses, vault: await deployVault(s.clients, artifacts!, addresses) }))}>
            {busy ?? "Deploy the liquidity vault"}
          </button>
        ) : !vault ? (
          <p className="muted">Reading the vault…</p>
        ) : (
          <>
            <dl className="rows">
              <div>
                <dt>Liquidity vault</dt>
                <dd className="mono">{addresses.vault}</dd>
              </div>
              <div>
                <dt>Rebalancing</dt>
                <dd>{vault.keeperSet ? "Reserved for the keeper role" : "Not set up yet"}</dd>
              </div>
              <div>
                <dt>Pools with a vault</dt>
                <dd>
                  {vault.enabled} of {vault.enabled + vault.pending.length} open pools
                </dd>
              </div>
            </dl>
            {!vault.keeperSet ? (
              <button className="button wide" disabled={!ready || !admins.me} onClick={() => run("Setting the keeper's right…", async (s) => void (await reserveRebalanceForKeeper(s.clients, addresses)))}>
                {busy ?? "Let the keeper role rebalance"}
              </button>
            ) : vault.pending.length > 0 ? (
              <>
                <div className="deploy-choice" role="radiogroup" aria-label="Width of each vault's price range">
                  <span className="muted small">Width of each vault&apos;s price range</span>
                  {VAULT_WIDTHS.map((width) => (
                    <button key={width} type="button" role="radio" aria-checked={vaultWidth === width} className={vaultWidth === width ? "chip-button active" : "chip-button"} onClick={() => setVaultWidth(width)}>
                      ±{Math.round((Math.pow(1.0001, width) - 1) * 100)}%
                    </button>
                  ))}
                </div>
                <button
                  className="button wide"
                  disabled={!ready || !admins.me}
                  onClick={() => run("Opening vaults…", async (s) => void (await enableVaults(s.clients, addresses, vault.pending.slice(0, BATCH), vaultWidth)))}
                >
                  {busy ?? `Open vaults: next ${Math.min(BATCH, vault.pending.length)} of ${vault.pending.length}`}
                </button>
              </>
            ) : (
              <p className="notice ok">Every open pool has a vault. Download the deployment file again so the site shows them.</p>
            )}
            {!admins.me && (!vault.keeperSet || vault.pending.length > 0) && <p className="notice bad">Only the admin can set up the vault, and this wallet no longer is.</p>}
            <p className="muted small note">
              The keeper account moves a vault&apos;s range when the price leaves it; run the keeper with <span className="mono">--send</span> for that. A narrower range earns more while it
              holds the price and is moved more often, and each move costs a swap fee.
            </p>
          </>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>6 · Limit orders</h2>
          <span className="muted small">Optional</span>
        </div>
        <p className="muted">
          Lets people leave an order that sells one token as the price moves through a narrow range. It is a separate contract with no admin and no settings; any wallet can deploy it.
        </p>
        {!wired ? (
          <p className="muted">Available once the contracts are deployed.</p>
        ) : addresses.limitOrders ? (
          <>
            <dl className="rows">
              <div>
                <dt>Limit orders</dt>
                <dd className="mono">{addresses.limitOrders}</dd>
              </div>
            </dl>
            <p className="notice ok">Deployed. Download the deployment file again so the site shows it, and run the keeper so orders are paid out promptly.</p>
          </>
        ) : (
          <button className="button wide" disabled={!ready} onClick={() => run("Deploying limit orders…", async (s) => ({ ...addresses, limitOrders: await deployLimitOrders(s.clients, artifacts!, addresses) }))}>
            {busy ?? "Deploy limit orders"}
          </button>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>7 · Community listings</h2>
          <span className="muted small">Optional</span>
        </div>
        <p className="muted">
          Lets anyone open a market for any token against {catalogue?.quoteSymbol ?? "the quote token"}, with fixed fee settings (0.30% when calm, up to 3%), without asking the admin. Nobody
          checks those tokens. The contract can only set up pools that have no fee model yet, so it cannot touch the catalogue&apos;s markets.
        </p>
        {!wired || !catalogue ? (
          <p className="muted">Available once the contracts are deployed.</p>
        ) : !addresses.listings ? (
          <button className="button wide" disabled={!ready} onClick={() => run("Deploying community listings…", async (s) => ({ ...addresses, listings: await deployListings(s.clients, artifacts!, addresses, getAddress(catalogue.quote)) }))}>
            {busy ?? "Deploy community listings"}
          </button>
        ) : (
          <>
            <dl className="rows">
              <div>
                <dt>Community listings</dt>
                <dd className="mono">{addresses.listings}</dd>
              </div>
              <div>
                <dt>Allowed to set up new pools</dt>
                <dd>{listingsOn ? "Yes" : "Not yet"}</dd>
              </div>
            </dl>
            {listingsOn ? (
              <p className="notice ok">Working. Download the deployment file again so the site shows the Community page.</p>
            ) : (
              <button className="button wide" disabled={!ready || !admins.me} onClick={() => run("Allowing listings…", async (s) => void (await allowListings(s.clients, addresses)))}>
                {busy ?? (admins.me ? "Allow community listings" : "Only the admin can allow listings")}
              </button>
            )}
            <p className="muted small note">
              Allowing it makes &quot;give a pool a volatility fee model&quot; a role of its own, held by this contract and by your wallet. If the admin role moves to a multisig later, grant
              the multisig role {String(ROLE.lister)} as well, or it cannot set up crypto markets from the catalogue. To stop listings, revoke that role from this contract.
            </p>
          </>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>8 · Hand over the admin role</h2>
          <span className="muted small">{!addresses.authority ? "After the markets" : admins.me ? "This wallet is the admin" : "This wallet is no longer the admin"}</span>
        </div>
        <label className="field text">
          <span className="field-top">
            <span>Multisig address</span>
            <span>{isAddress(multisig) ? (admins.multisig ? "holds the admin role" : "does not hold it yet") : "the new admin"}</span>
          </span>
          <input value={multisig} placeholder="0x…" spellCheck={false} onChange={(e) => setMultisig(e.target.value.trim())} onBlur={() => session && refresh(session, addresses, multisig).catch(() => {})} />
        </label>
        <p className="muted small note">
          Grant first, check that the multisig really holds the role, then renounce. Renouncing with a wrong address in the box leaves the protocol without an admin for good.
        </p>
        <div className="deploy-actions">
          <button
            className="button"
            disabled={!ready || !wired || !admins.me || admins.multisig || !isAddress(multisig)}
            onClick={() => run("Granting…", async (s) => void (await grantAdmin(s.clients, addresses.authority!, getAddress(multisig))))}
          >
            Grant admin to the multisig
          </button>
          <button
            className="button ghost"
            disabled={!ready || !admins.me || !admins.multisig || toConfigure.length > 0}
            onClick={() => run("Renouncing…", async (s) => void (await renounceAdmin(s.clients, addresses.authority!)))}
          >
            Renounce my admin role
          </button>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>9 · Point the web app at it</h2>
          <span className="muted small">One file</span>
        </div>
        <p className="muted">
          The file lists the contract addresses and markets. Saved as <span className="mono">dapp/src/generated/deployment.json</span> and pushed, it switches this site from the test network to the deployment.
        </p>
        <button className="button" disabled={!deployed || !wired || !marketState} onClick={download}>
          Download deployment file
        </button>
      </section>

      {busy && <p className="notice">{busy} Confirm in your wallet, then keep this page open until the block arrives.</p>}
      {error && <p className="notice bad">{error}</p>}
      {session && (
        <p className="muted small">
          Progress is kept in this browser for {shortAddress(session.clients.account)} and checked against the chain each time.
        </p>
      )}
    </div>
  );
}
