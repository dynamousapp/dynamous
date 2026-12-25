import "server-only";
import deployment from "@/generated/deployment.json";

const LOCAL = (deployment.chainId as number) === 31337;

/** The chain's public endpoint. It answers everything, but turns a busy server away. */
export const COMMON_RPC = LOCAL ? "http://127.0.0.1:8545" : "https://rpc.mainnet.chain.robinhood.com";

/**
 * The site's own endpoint, from `RPC_URL`. It is tried first for everything but events, and what
 * it declines goes to the public one. A provider's address is as good as a key, so it is read on
 * the server only and never sent to a browser.
 */
export const ownRpc = (): string | undefined => (LOCAL ? undefined : (process.env.RPC_URL ?? process.env.NEXT_PUBLIC_RPC_URL)?.trim() || undefined);
