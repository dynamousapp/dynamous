#!/usr/bin/env node
// Writes src/generated/deployArtifacts.json for the /deploy page: the creation bytecode of every
// contract the deployment makes, and the market catalogues. Run it after `forge build` whenever a
// contract or a catalogue changes:
//
//   node scripts/build-deploy-artifacts.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAMES = ["AccessManager", "LiquidityHook", "SwapRouter", "StateView", "GovToken", "VotingEscrow", "Voter", "Gauge", "RebaseDistributor", "Minter", "LiquidityVault", "LimitOrders", "CommunityListings"];

const contracts = {};
for (const name of NAMES) {
  const artifact = JSON.parse(readFileSync(join(root, "out", `${name}.sol`, `${name}.json`), "utf8"));
  const bytecode = artifact.bytecode.object;
  if (!/^0x[0-9a-f]+$/.test(bytecode)) throw new Error(`${name}: bytecode has unlinked libraries or is empty`);
  contracts[name] = { abi: artifact.abi.filter((item) => item.type === "constructor"), bytecode };
}

const catalogues = {};
for (const file of readdirSync(join(root, "markets"))) {
  const match = /^robinhood-(\d+)\.json$/.exec(file);
  if (!match) continue;
  const { chainId, quote, quoteSymbol, markets } = JSON.parse(readFileSync(join(root, "markets", file), "utf8"));
  if (String(chainId) !== match[1]) throw new Error(`${file} is for chain ${chainId}`);
  catalogues[chainId] = { chainId, quote, quoteSymbol, markets };
}

const out = join(root, "dapp", "src", "generated", "deployArtifacts.json");
writeFileSync(out, JSON.stringify({ contracts, catalogues }) + "\n");
console.log(`${out}: ${NAMES.length} contracts, catalogues for chain ${Object.keys(catalogues).join(", ")}`);
