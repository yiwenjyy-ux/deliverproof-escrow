#!/usr/bin/env node
// One-command testnet (re)deployment:
//
//   npm run deploy:testnet
//
// Creates (or reuses) a local deployer account, funds it via Friendbot,
// uploads the contract Wasm, deploys a fresh instance, extends its TTL,
// and rewrites src/config.js + deployment.json with the new contract ID.
// This is the recovery path if testnet is reset: one command, ~1 minute.
//
// The deployer secret lives only in .local/deployer.json (git-ignored)
// or DEPLOYER_SECRET. It is a throwaway testnet key with no real funds.
import * as StellarSdk from "@stellar/stellar-sdk";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  explorerContract,
  explorerTx,
  friendbotFund,
  invoke,
  NATIVE_TOKEN_ID,
  RPC_URL,
  HORIZON_URL,
} from "./lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadWasm() {
  const built = join(
    root,
    "contracts/escrow/target/wasm32v1-none/release/deliverproof_escrow.wasm",
  );
  if (existsSync(built)) return readFileSync(built);
  // Committed fallback so redeploy works without a Rust toolchain.
  const b64Path = join(root, "artifacts/deliverproof_escrow.wasm.b64");
  if (existsSync(b64Path)) {
    return Buffer.from(readFileSync(b64Path, "utf8").trim(), "base64");
  }
  throw new Error(
    "No contract Wasm found. Build it first:\n" +
      "  stellar contract build --manifest-path contracts/escrow/Cargo.toml",
  );
}

function loadOrCreateDeployer() {
  if (process.env.DEPLOYER_SECRET) {
    return StellarSdk.Keypair.fromSecret(process.env.DEPLOYER_SECRET);
  }
  const dir = join(root, ".local");
  const file = join(dir, "deployer.json");
  if (existsSync(file)) {
    return StellarSdk.Keypair.fromSecret(
      JSON.parse(readFileSync(file, "utf8")).secret,
    );
  }
  const kp = StellarSdk.Keypair.random();
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      { publicKey: kp.publicKey(), secret: kp.secret(), note: "testnet only" },
      null,
      2,
    ),
  );
  console.log(`Created throwaway testnet deployer ${kp.publicKey()}`);
  console.log("Secret saved to .local/deployer.json (git-ignored).");
  return kp;
}

async function tryExtendTtl(contractId, wasmHash) {
  // Max out instance + code TTL so the contract survives a long judging
  // window without archival. Pure JS: ExtendFootprintTTLOp over both keys.
  try {
    const { rpc, NETWORK_PASSPHRASE } = await import("./lib.mjs");
    const instanceKey = StellarSdk.xdr.LedgerKey.contractData(
      new StellarSdk.xdr.LedgerKeyContractData({
        contract: StellarSdk.Address.fromString(contractId).toScAddress(),
        key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: StellarSdk.xdr.ContractDataDurability.persistent,
      }),
    );
    const codeKey = StellarSdk.xdr.LedgerKey.contractCode(
      new StellarSdk.xdr.LedgerKeyContractCode({ hash: wasmHash }),
    );
    const sorobanData = new StellarSdk.SorobanDataBuilder()
      .setReadOnly([instanceKey, codeKey])
      .build();
    const account = await rpc.getAccount(deployer.publicKey());
    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: "1000000",
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(
        StellarSdk.Operation.extendFootprintTtl({ extendTo: 2_000_000 }),
      )
      .setSorobanData(sorobanData)
      .setTimeout(120)
      .build();
    const sim = await rpc.simulateTransaction(tx);
    if (StellarSdk.rpc.Api.isSimulationError(sim)) {
      throw new Error(sim.error);
    }
    const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
    prepared.sign(deployer);
    const sent = await rpc.sendTransaction(prepared);
    console.log(`TTL extension tx: ${explorerTx(sent.hash)}`);
    return sent.hash;
  } catch (e) {
    console.log(
      `TTL extension skipped (${e.message}). The contract extends its ` +
        "instance TTL on every write; extend manually with:\n" +
        `  stellar contract extend --id ${contractId} --ledgers-to-extend 2000000 --network testnet`,
    );
  }
}

const deployer = loadOrCreateDeployer();
console.log(`Deployer: ${deployer.publicKey()}`);
await friendbotFund(deployer.publicKey());
console.log("Deployer funded via Friendbot.");

const wasm = loadWasm();
const wasmSha256 = createHash("sha256").update(wasm).digest("hex");
console.log(`Wasm: ${wasm.length} bytes, sha256 ${wasmSha256}`);

const upload = await invoke({
  source: deployer,
  operation: StellarSdk.Operation.uploadContractWasm({ wasm }),
});
const wasmHash = Buffer.from(upload.returnValue);
console.log(`Wasm uploaded: ${explorerTx(upload.hash)}`);

const salt = randomBytes(32);
const create = await invoke({
  source: deployer,
  operation: StellarSdk.Operation.createCustomContract({
    address: StellarSdk.Address.fromString(deployer.publicKey()),
    wasmHash,
    salt,
  }),
});
const contractId = create.returnValue;
console.log(`Contract deployed: ${contractId}`);
console.log(`  ${explorerContract(contractId)}`);
console.log(`  deploy tx: ${explorerTx(create.hash)}`);

const ttlTx = await tryExtendTtl(contractId, wasmHash);

const deployment = {
  network: "testnet",
  contractId,
  nativeTokenId: NATIVE_TOKEN_ID,
  deployer: deployer.publicKey(),
  deployTx: create.hash,
  ttlExtensionTx: ttlTx || null,
  uploadTx: upload.hash,
  wasmSha256,
  wasmBytes: wasm.length,
  rpcUrl: RPC_URL,
  horizonUrl: HORIZON_URL,
  deployedAt: new Date().toISOString(),
};
writeFileSync(
  join(root, "deployment.json"),
  JSON.stringify(deployment, null, 2) + "\n",
);
writeFileSync(
  join(root, "src/config.js"),
  `// Generated by scripts/deploy.mjs — public testnet values, no secrets.
export const CONFIG = ${JSON.stringify(
    {
      network: "testnet",
      contractId,
      nativeTokenId: NATIVE_TOKEN_ID,
      rpcUrl: RPC_URL,
      horizonUrl: HORIZON_URL,
      deployTx: create.hash,
  ttlExtensionTx: ttlTx || null,
    },
    null,
    2,
  )};
`,
);
console.log("Wrote deployment.json and src/config.js");
