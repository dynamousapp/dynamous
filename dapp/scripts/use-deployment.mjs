#!/usr/bin/env node
// Points the dApp at a deployed network by writing src/generated/deployment.json from the files
// the deploy scripts leave in ../deployments.
//
//   node scripts/use-deployment.mjs 4663
//
// Needs deployments/<chainId>.json (from DeployMainnet) and deployments/<chainId>-markets.json
// (from ConfigureMarkets). Run the local deploy script again to go back to the local network.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const chainId = process.argv[2];
const out = process.argv[3] ?? join(root, "dapp", "src", "generated", "deployment.json");
if (!/^\d+$/.test(chainId ?? "")) {
  console.error("usage: node scripts/use-deployment.mjs <chainId> [output file]");
  process.exit(1);
}

const read = (name) => {
  try {
    return JSON.parse(readFileSync(join(root, "deployments", name), "utf8"));
  } catch (error) {
    console.error(`cannot read deployments/${name}: ${error.code === "ENOENT" ? "the file does not exist yet" : error.message}`);
    process.exit(1);
  }
};
const contracts = read(`${chainId}.json`);
const markets = read(`${chainId}-markets.json`);

const required = ["poolManager", "stateView", "swapRouter", "hook", "govToken", "votingEscrow", "voter", "gauge", "minter", "rebaseDistributor"];
const missing = required.filter((key) => !/^0x[0-9a-fA-F]{40}$/.test(contracts[key] ?? ""));
if (missing.length) {
  console.error(`deployments/${chainId}.json has no address for: ${missing.join(", ")}`);
  process.exit(1);
}
if (String(contracts.chainId) !== chainId) {
  console.error(`deployments/${chainId}.json is for chain ${contracts.chainId}`);
  process.exit(1);
}

writeFileSync(out, JSON.stringify({ ...contracts, markets }, null, 2) + "\n");
const open = markets.filter((m) => m.opened).length;
console.log(`${out}: chain ${chainId}, ${markets.length} markets, ${open} open`);
