import * as StellarSdk from "@stellar/stellar-sdk";
import { isConnected, requestAccess } from "@stellar/freighter-api";
import { CONFIG } from "./config.js";
import "./style.css";

const NETWORK = StellarSdk.Networks.TESTNET;
const rpc = new StellarSdk.rpc.Server(CONFIG.rpcUrl);
const horizon = new StellarSdk.Horizon.Server(CONFIG.horizonUrl);
const NATIVE_TOKEN_ID =
  CONFIG.nativeTokenId ||
  StellarSdk.Asset.native().contractId(NETWORK);
const XLM = 10_000_000n;

const explorerTx = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
const explorerContract = (id) =>
  `https://stellar.expert/explorer/testnet/contract/${id}`;
const explorerAccount = (id) =>
  `https://stellar.expert/explorer/testnet/account/${id}`;

const $ = (sel) => document.querySelector(sel);
const logEl = () => $("#log");

function log(message, href) {
  const line = document.createElement("div");
  line.className = "log-line";
  if (href) {
    const a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.rel = "noreferrer";
    a.textContent = message;
    line.append(a);
  } else {
    line.textContent = message;
  }
  logEl().prepend(line);
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// --- Demo roles: generated locally, Friendbot-funded, testnet only. ------
function loadRoles() {
  const saved = localStorage.getItem("deliverproof-roles-v1");
  if (saved) {
    const parsed = JSON.parse(saved);
    return Object.fromEntries(
      Object.entries(parsed).map(([name, secret]) => [
        name,
        StellarSdk.Keypair.fromSecret(secret),
      ]),
    );
  }
  const roles = {
    buyer: StellarSdk.Keypair.random(),
    seller: StellarSdk.Keypair.random(),
    arbiter: StellarSdk.Keypair.random(),
  };
  localStorage.setItem(
    "deliverproof-roles-v1",
    JSON.stringify(
      Object.fromEntries(
        Object.entries(roles).map(([name, kp]) => [name, kp.secret()]),
      ),
    ),
  );
  return roles;
}
const roles = loadRoles();

async function fund(publicKey) {
  const res = await fetch(
    `https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`,
  );
  if (!res.ok && res.status !== 400) {
    throw new Error(`Friendbot ${res.status}`);
  }
}

async function balance(publicKey) {
  try {
    const account = await horizon.loadAccount(publicKey);
    return account.balances.find((b) => b.asset_type === "native")?.balance ?? "0";
  } catch {
    return "not funded";
  }
}

async function refreshBalances() {
  for (const [name, kp] of Object.entries(roles)) {
    const el = $(`#bal-${name}`);
    if (el) el.textContent = `${await balance(kp.publicKey())} XLM`;
  }
}

// --- Contract invocation (simulate -> assemble -> sign -> send) ----------
const addr = (pk) => StellarSdk.Address.fromString(pk).toScVal();
const u64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: "i128" });
const bytes32 = (hex) =>
  StellarSdk.xdr.ScVal.scvBytes(
    Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16))),
  );

async function invoke(signer, method, args) {
  if (!CONFIG.contractId) {
    throw new Error("No contract configured. Run: npm run deploy:testnet");
  }
  const account = await rpc.getAccount(signer.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: NETWORK,
  })
    .addOperation(new StellarSdk.Contract(CONFIG.contractId).call(method, ...args))
    .setTimeout(120)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(sim.error);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error("sendTransaction ERROR");
  for (let i = 0; i < 60; i++) {
    const got = await rpc.getTransaction(sent.hash);
    if (got.status === "SUCCESS") {
      return {
        hash: sent.hash,
        returnValue: got.returnValue
          ? StellarSdk.scValToNative(got.returnValue)
          : null,
      };
    }
    if (got.status === "FAILED") throw new Error(`tx ${sent.hash} FAILED`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("confirmation timeout");
}

let currentEscrowId = Number(localStorage.getItem("deliverproof-escrow") || 0);
let currentCommitment = localStorage.getItem("deliverproof-commitment") || "";

function setEscrow(id, commitment) {
  currentEscrowId = id;
  currentCommitment = commitment;
  localStorage.setItem("deliverproof-escrow", String(id));
  localStorage.setItem("deliverproof-commitment", commitment);
  $("#escrow-id").textContent = id ? `#${id}` : "none yet";
}

async function busy(button, fn) {
  button.disabled = true;
  try {
    await fn();
  } catch (e) {
    log(`✗ ${e.message}`);
  } finally {
    button.disabled = false;
    refreshBalances();
  }
}

// --- UI --------------------------------------------------------------------
document.querySelector("#app").innerHTML = `
  <header>
    <p class="eyebrow">Stellar testnet · Soroban · agent commerce</p>
    <h1>DeliverProof Escrow</h1>
    <p class="lede">x402 settles the <em>payment</em>. DeliverProof checks the
    <em>delivery</em>: escrowed funds release only when the delivered hash
    matches the commitment made at funding time. Wrong work, no payment —
    enforced by the contract, not by trust.</p>
    <p class="contract">
      ${
        CONFIG.contractId
          ? `Contract <a target="_blank" rel="noreferrer" href="${explorerContract(CONFIG.contractId)}">${CONFIG.contractId}</a>`
          : "Contract not deployed yet — run <code>npm run deploy:testnet</code>"
      }
    </p>
    <button id="freighter" class="ghost">Connect Freighter (optional)</button>
    <span id="freighter-state" class="muted"></span>
  </header>

  <section>
    <h2>1 · Demo roles (zero-wallet)</h2>
    <p class="muted">Three testnet keypairs generated in your browser and funded
    by Friendbot. Secrets never leave this device and hold no real funds.
    Judges need no wallet to run the full flow.</p>
    <div class="roles">
      ${Object.entries(roles)
        .map(
          ([name, kp]) => `
        <div class="role">
          <strong>${name}</strong>
          <a target="_blank" rel="noreferrer" href="${explorerAccount(kp.publicKey())}">${kp.publicKey().slice(0, 8)}…${kp.publicKey().slice(-6)}</a>
          <span id="bal-${name}">…</span>
        </div>`,
        )
        .join("")}
    </div>
    <button id="fund">Fund all roles via Friendbot</button>
  </section>

  <section>
    <h2>2 · Buyer locks funds against a deliverable</h2>
    <label>Deliverable (its SHA-256 becomes the commitment)
      <input id="deliverable" value="quarterly-market-report-v1.pdf (demo contents)" />
    </label>
    <label>Amount (test XLM)
      <input id="amount" type="number" value="25" min="1" />
    </label>
    <label>Deadline (minutes from now)
      <input id="deadline" type="number" value="60" min="1" />
    </label>
    <button id="create">Lock funds in escrow</button>
    <p class="muted">Current escrow: <strong id="escrow-id">none yet</strong></p>
  </section>

  <section>
    <h2>3 · Seller delivers — or tries to cheat</h2>
    <button id="deliver-wrong" class="danger">Submit WRONG hash (must be rejected)</button>
    <button id="deliver-right">Submit correct delivery hash</button>
  </section>

  <section>
    <h2>4 · Settle</h2>
    <button id="release">Buyer releases to seller</button>
    <button id="dispute" class="ghost">Buyer raises dispute</button>
    <button id="resolve-seller" class="ghost">Arbiter: pay seller</button>
    <button id="resolve-buyer" class="ghost">Arbiter: refund buyer</button>
    <button id="refund" class="ghost">Refund after expiry (no delivery)</button>
  </section>

  <section>
    <h2>On-chain log</h2>
    <div id="log"></div>
  </section>
`;

setEscrow(currentEscrowId, currentCommitment);
refreshBalances();

$("#fund").onclick = (e) =>
  busy(e.target, async () => {
    for (const kp of Object.values(roles)) await fund(kp.publicKey());
    log("All roles funded via Friendbot (10,000 test XLM each).");
  });

$("#create").onclick = (e) =>
  busy(e.target, async () => {
    const commitment = await sha256Hex($("#deliverable").value);
    const amount = BigInt(Math.round(Number($("#amount").value))) * XLM;
    const deadline =
      Math.floor(Date.now() / 1000) + Number($("#deadline").value) * 60;
    const { hash, returnValue } = await invoke(roles.buyer, "create", [
      addr(roles.buyer.publicKey()),
      addr(roles.seller.publicKey()),
      addr(roles.arbiter.publicKey()),
      addr(NATIVE_TOKEN_ID),
      i128(amount),
      bytes32(commitment),
      u64(deadline),
    ]);
    setEscrow(Number(returnValue), commitment);
    log(`✔ Escrow #${returnValue} funded — commitment ${commitment.slice(0, 16)}…`, explorerTx(hash));
  });

$("#deliver-wrong").onclick = (e) =>
  busy(e.target, async () => {
    const wrong = await sha256Hex("some other file entirely");
    try {
      const { hash } = await invoke(roles.seller, "submit_delivery", [
        u64(currentEscrowId),
        addr(roles.seller.publicKey()),
        bytes32(wrong),
      ]);
      log("✗ Wrong hash was accepted — this should never happen.", explorerTx(hash));
    } catch (err) {
      log(`✔ Wrong hash rejected by contract: ${err.message.slice(0, 140)}`);
    }
  });

$("#deliver-right").onclick = (e) =>
  busy(e.target, async () => {
    const { hash } = await invoke(roles.seller, "submit_delivery", [
      u64(currentEscrowId),
      addr(roles.seller.publicKey()),
      bytes32(currentCommitment),
    ]);
    log("✔ Delivery proven: hash matches commitment.", explorerTx(hash));
  });

$("#release").onclick = (e) =>
  busy(e.target, async () => {
    const { hash } = await invoke(roles.buyer, "release", [
      u64(currentEscrowId),
      addr(roles.buyer.publicKey()),
    ]);
    log("✔ Released to seller.", explorerTx(hash));
  });

$("#dispute").onclick = (e) =>
  busy(e.target, async () => {
    const { hash } = await invoke(roles.buyer, "dispute", [
      u64(currentEscrowId),
      addr(roles.buyer.publicKey()),
    ]);
    log("Escrow frozen for arbitration.", explorerTx(hash));
  });

const resolve = (paySeller) => (e) =>
  busy(e.target, async () => {
    const { hash } = await invoke(roles.arbiter, "resolve", [
      u64(currentEscrowId),
      addr(roles.arbiter.publicKey()),
      StellarSdk.nativeToScVal(paySeller),
    ]);
    log(`✔ Arbiter resolved: ${paySeller ? "paid seller" : "refunded buyer"}.`, explorerTx(hash));
  });
$("#resolve-seller").onclick = resolve(true);
$("#resolve-buyer").onclick = resolve(false);

$("#refund").onclick = (e) =>
  busy(e.target, async () => {
    const { hash } = await invoke(roles.buyer, "refund_expired", [
      u64(currentEscrowId),
    ]);
    log("✔ Refunded to buyer after expiry.", explorerTx(hash));
  });

$("#freighter").onclick = async () => {
  try {
    const { isConnected: connected } = await isConnected();
    if (!connected) {
      $("#freighter-state").textContent =
        "Freighter not detected — the demo above works without it.";
      return;
    }
    const { address } = await requestAccess();
    $("#freighter-state").textContent = `Connected: ${address}`;
  } catch (err) {
    $("#freighter-state").textContent = `Freighter: ${err.message}`;
  }
};
