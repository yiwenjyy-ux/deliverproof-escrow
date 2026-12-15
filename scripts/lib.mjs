// Shared testnet helpers for deploy / e2e / verify scripts.
// Testnet only. No API keys: public SDF endpoints, Friendbot-funded accounts.
import * as StellarSdk from "@stellar/stellar-sdk";
import { createHash } from "node:crypto";

export const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;
export const RPC_URL =
  process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
export const HORIZON_URL =
  process.env.STELLAR_HORIZON_URL || "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL =
  process.env.STELLAR_FRIENDBOT_URL || "https://friendbot.stellar.org";
// Native XLM Stellar Asset Contract on testnet.
export const NATIVE_TOKEN_ID = StellarSdk.Asset.native().contractId(
  NETWORK_PASSPHRASE,
);

export const rpc = new StellarSdk.rpc.Server(RPC_URL);
export const horizon = new StellarSdk.Horizon.Server(HORIZON_URL);

export const explorerTx = (hash) =>
  `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerContract = (id) =>
  `https://stellar.expert/explorer/testnet/contract/${id}`;

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

export async function friendbotFund(publicKey) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(
        `${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`,
      );
      if (!res.ok) {
        const body = await res.text();
        // Already-funded accounts return 400; fine for idempotent runs.
        if (!/already|exists|funded/i.test(body)) {
          throw new Error(
            `Friendbot failed (${res.status}): ${body.slice(0, 300)}`,
          );
        }
      }
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      await sleep(3000);
    }
  }
  if (lastError) throw lastError;
  // Wait until Horizon sees the account.
  for (let i = 0; i < 30; i++) {
    try {
      await horizon.loadAccount(publicKey);
      return;
    } catch {
      await sleep(2000);
    }
  }
  throw new Error(`Account ${publicKey} not visible after Friendbot`);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Retry transient network failures (read-only / idempotent calls only). */
export async function withRetry(fn, attempts = 4) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!/fetch failed|socket|timeout|ECONN|network/i.test(e.message)) throw e;
      await sleep(2500);
    }
  }
  throw last;
}

/**
 * Build → simulate → assemble → sign → send → poll, for one Soroban op.
 * Returns { hash, returnValue } with returnValue already scValToNative'd.
 */
export async function invoke({ source, operation, signers = [source] }) {
  const account = await withRetry(() => rpc.getAccount(source.publicKey()));
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();

  const sim = await withRetry(() => rpc.simulateTransaction(tx));
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  for (const signer of signers) prepared.sign(signer);

  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(
      `sendTransaction ERROR: ${JSON.stringify(sent.errorResult)}`,
    );
  }
  for (let i = 0; i < 60; i++) {
    const got = await rpc.getTransaction(sent.hash);
    if (got.status === "SUCCESS") {
      return {
        hash: sent.hash,
        returnValue: got.returnValue
          ? StellarSdk.scValToNative(got.returnValue)
          : null,
        rawReturnValue: got.returnValue || null,
      };
    }
    if (got.status === "FAILED") {
      throw new Error(`Transaction ${sent.hash} FAILED on-chain`);
    }
    await sleep(2000);
  }
  throw new Error(`Transaction ${sent.hash} not confirmed in time`);
}

/** Simulate-only contract call; throws with the contract error on failure. */
export async function simulateCall({ source, contractId, method, args }) {
  const account = await withRetry(() => rpc.getAccount(source.publicKey()));
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(120)
    .build();
  const sim = await withRetry(() => rpc.simulateTransaction(tx));
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(sim.error);
  }
  return sim.result?.retval
    ? StellarSdk.scValToNative(sim.result.retval)
    : null;
}

export const addr = (publicKey) =>
  StellarSdk.Address.fromString(publicKey).toScVal();
export const u64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: "u64" });
export const i128 = (n) =>
  StellarSdk.nativeToScVal(BigInt(n), { type: "i128" });
export const bytes32 = (hex) =>
  StellarSdk.xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
export const bool = (b) => StellarSdk.nativeToScVal(b);

export function contractCall(contractId, method, args) {
  return new StellarSdk.Contract(contractId).call(method, ...args);
}

export async function xlmBalance(publicKey) {
  const account = await withRetry(() => horizon.loadAccount(publicKey));
  const native = account.balances.find((b) => b.asset_type === "native");
  return native ? native.balance : "0";
}
