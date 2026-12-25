import { defineChain } from "viem";
import { createConfig, http } from "wagmi";
import { anvil } from "wagmi/chains";
import { injected, mock } from "wagmi/connectors";
import deployment from "@/generated/deployment.json";
import { withRelay } from "./relay";

/** Anvil's first account. It is unlocked on the local node, so no key is needed in the browser. */
export const DEV_ACCOUNT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;

export const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [process.env.NEXT_PUBLIC_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
});

// The network follows the deployment the dApp was built with. The local one gets the unlocked
// test account; a real network only ever uses the visitor's own wallet.
const local = (deployment.chainId as number) === anvil.id;

export const config = createConfig({
  chains: [local ? anvil : robinhood],
  connectors: local ? [mock({ accounts: [DEV_ACCOUNT], features: { reconnect: true } }), injected()] : [injected()],
  // Reads that are asked for together travel in one HTTP request. On the real network they fall
  // back to this site's relay where the chain's endpoint cannot be reached.
  transports: { [anvil.id]: http("http://127.0.0.1:8545", { batch: true }), [robinhood.id]: withRelay(undefined) },
  ssr: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}
