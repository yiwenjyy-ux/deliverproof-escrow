#!/usr/bin/env node
// Check the deployed contract is still alive on testnet (e.g. after a
// possible testnet reset). Exit 0 = alive, 1 = redeploy needed.
//
//   npm run verify:testnet
import * as StellarSdk from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { explorerContract, rpc, simulateCall } from "./lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const deployment = JSON.parse(
  readFileSync(join(root, "deployment.json"), "utf8"),
);
console.log(`Contract: ${deployment.contractId}`);
console.log(`  ${explorerContract(deployment.contractId)}`);

const health = await rpc.getHealth();
console.log(`RPC health: ${health.status}, latest ledger ${health.latestLedger}`);

try {
  const deployer = StellarSdk.Keypair.fromPublicKey(deployment.deployer);
  const count = await simulateCall({
    source: deployer,
    contractId: deployment.contractId,
    method: "count",
    args: [],
  });
  console.log(`Contract alive. Escrows created so far: ${count}`);
} catch (e) {
  console.error(`Contract NOT reachable: ${e.message}`);
  console.error("Testnet may have been reset. Recover with: npm run deploy:testnet");
  process.exit(1);
}
