#!/usr/bin/env node
// End-to-end testnet proof, fresh accounts every run:
//
//   npm run e2e:testnet
//
// 1. Happy path: lock 25 XLM -> wrong hash rejected -> correct hash
//    accepted -> buyer releases -> seller balance increases.
// 2. Expiry path: lock with a short deadline, never deliver, refund.
// 3. Dispute path: lock -> dispute -> arbiter refunds buyer.
//
// Prints every tx hash with a stellar.expert link and writes e2e-result.json.
import * as StellarSdk from "@stellar/stellar-sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addr,
  bool,
  bytes32,
  contractCall,
  explorerContract,
  explorerTx,
  friendbotFund,
  i128,
  invoke,
  NATIVE_TOKEN_ID,
  sha256Hex,
  simulateCall,
  sleep,
  u64,
  xlmBalance,
} from "./lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { contractId } = JSON.parse(
  readFileSync(join(root, "deployment.json"), "utf8"),
);
console.log(`Contract: ${contractId}`);
console.log(`  ${explorerContract(contractId)}`);

const buyer = StellarSdk.Keypair.random();
const seller = StellarSdk.Keypair.random();
const arbiter = StellarSdk.Keypair.random();
for (const [name, kp] of [
  ["buyer", buyer],
  ["seller", seller],
  ["arbiter", arbiter],
]) {
  await friendbotFund(kp.publicKey());
  console.log(`${name} funded: ${kp.publicKey()}`);
}

const XLM = 10_000_000n; // stroops
const results = { contractId, steps: [] };
const record = (step, hash, note = "") => {
  results.steps.push({ step, hash, explorer: explorerTx(hash), note });
  console.log(`✔ ${step}: ${explorerTx(hash)} ${note}`);
};

async function createEscrow(amountXlm, commitmentHex, deadlineSecs) {
  const deadline = Math.floor(Date.now() / 1000) + deadlineSecs;
  const { hash, returnValue } = await invoke({
    source: buyer,
    operation: contractCall(contractId, "create", [
      addr(buyer.publicKey()),
      addr(seller.publicKey()),
      addr(arbiter.publicKey()),
      addr(NATIVE_TOKEN_ID),
      i128(BigInt(amountXlm) * XLM),
      bytes32(commitmentHex),
      u64(deadline),
    ]),
  });
  return { id: Number(returnValue), hash };
}

// ---- 1. Happy path + wrong-hash counter-example -------------------------
const deliverable = "quarterly-market-report-v1.pdf (demo contents)";
const commitment = sha256Hex(deliverable);
const sellerBefore = Number(await xlmBalance(seller.publicKey()));

const escrow1 = await createEscrow(25, commitment, 3600);
record("create escrow #1 (lock 25 XLM)", escrow1.hash, `id=${escrow1.id}`);

try {
  await simulateCall({
    source: seller,
    contractId,
    method: "submit_delivery",
    args: [u64(escrow1.id), addr(seller.publicKey()), bytes32(sha256Hex("wrong file"))],
  });
  throw new Error("wrong hash was NOT rejected — contract bug");
} catch (e) {
  if (/NOT rejected/.test(e.message)) throw e;
  console.log(`✔ wrong-hash delivery rejected in simulation: ${e.message.slice(0, 160)}`);
  results.steps.push({ step: "wrong hash rejected (simulation)", note: e.message.slice(0, 300) });
}

const delivered = await invoke({
  source: seller,
  operation: contractCall(contractId, "submit_delivery", [
    u64(escrow1.id),
    addr(seller.publicKey()),
    bytes32(commitment),
  ]),
});
record("submit correct delivery hash", delivered.hash);

const released = await invoke({
  source: buyer,
  operation: contractCall(contractId, "release", [
    u64(escrow1.id),
    addr(buyer.publicKey()),
  ]),
});
record("buyer releases to seller", released.hash);

const sellerAfter = Number(await xlmBalance(seller.publicKey()));
console.log(`Seller balance: ${sellerBefore} -> ${sellerAfter} XLM`);
if (sellerAfter - sellerBefore < 24.9) {
  throw new Error("Seller did not receive the escrowed 25 XLM");
}

// ---- 2. Expiry refund ----------------------------------------------------
const escrow2 = await createEscrow(5, sha256Hex("never delivered"), 25);
record("create escrow #2 (short deadline)", escrow2.hash, `id=${escrow2.id}`);
console.log("Waiting for deadline to pass…");
await sleep(32_000);
const refunded = await invoke({
  source: buyer,
  operation: contractCall(contractId, "refund_expired", [u64(escrow2.id)]),
});
record("refund after expiry, no delivery", refunded.hash);

// ---- 3. Dispute + arbiter resolution -------------------------------------
const escrow3 = await createEscrow(7, sha256Hex("disputed work"), 3600);
record("create escrow #3", escrow3.hash, `id=${escrow3.id}`);
const disputed = await invoke({
  source: buyer,
  operation: contractCall(contractId, "dispute", [
    u64(escrow3.id),
    addr(buyer.publicKey()),
  ]),
});
record("buyer raises dispute", disputed.hash);
const resolved = await invoke({
  source: arbiter,
  operation: contractCall(contractId, "resolve", [
    u64(escrow3.id),
    addr(arbiter.publicKey()),
    bool(false),
  ]),
});
record("arbiter resolves (refund buyer)", resolved.hash);

const finalState = await simulateCall({
  source: buyer,
  contractId,
  method: "get_escrow",
  args: [u64(escrow1.id)],
});
console.log("Escrow #1 final state:", JSON.stringify(finalState, (_, v) =>
  typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v,
));

results.accounts = {
  buyer: buyer.publicKey(),
  seller: seller.publicKey(),
  arbiter: arbiter.publicKey(),
};
results.ranAt = new Date().toISOString();
writeFileSync(join(root, "e2e-result.json"), JSON.stringify(results, null, 2) + "\n");
console.log("\nAll end-to-end paths passed. Wrote e2e-result.json");
