#!/usr/bin/env node
// Minimal MCP (Model Context Protocol) server over stdio, no extra deps.
// Lets an AI agent use DeliverProof escrow as a tool:
//
//   BUYER_SECRET=S... SELLER_SECRET=S... ARBITER_SECRET=S... \
//     node scripts/mcp-server.mjs
//
// Testnet only. Secrets come from the environment, never from tool args.
// Tools: escrow_create, escrow_submit_delivery, escrow_release,
//        escrow_refund_expired, escrow_dispute, escrow_resolve, escrow_get
import * as StellarSdk from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  addr,
  bool,
  bytes32,
  contractCall,
  explorerTx,
  i128,
  invoke,
  NATIVE_TOKEN_ID,
  sha256Hex,
  simulateCall,
  u64,
} from "./lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { contractId } = JSON.parse(
  readFileSync(join(root, "deployment.json"), "utf8"),
);

function roleKeypair(name) {
  const secret = process.env[`${name.toUpperCase()}_SECRET`];
  if (!secret) throw new Error(`${name.toUpperCase()}_SECRET env not set`);
  return StellarSdk.Keypair.fromSecret(secret);
}

const TOOLS = [
  {
    name: "escrow_create",
    description:
      "Lock test XLM in escrow against the SHA-256 of the expected deliverable text. Buyer signs (BUYER_SECRET).",
    inputSchema: {
      type: "object",
      properties: {
        seller: { type: "string", description: "Seller G-address" },
        arbiter: { type: "string", description: "Arbiter G-address" },
        amountXlm: { type: "number" },
        deliverable: {
          type: "string",
          description: "Expected deliverable contents; hashed on the client",
        },
        deadlineMinutes: { type: "number", default: 60 },
      },
      required: ["seller", "arbiter", "amountXlm", "deliverable"],
    },
  },
  {
    name: "escrow_submit_delivery",
    description:
      "Seller proves delivery by submitting the deliverable contents; the contract rejects a hash mismatch. SELLER_SECRET signs.",
    inputSchema: {
      type: "object",
      properties: {
        escrowId: { type: "number" },
        deliverable: { type: "string" },
      },
      required: ["escrowId", "deliverable"],
    },
  },
  {
    name: "escrow_release",
    description: "Buyer releases escrowed funds to the seller after proven delivery.",
    inputSchema: {
      type: "object",
      properties: { escrowId: { type: "number" } },
      required: ["escrowId"],
    },
  },
  {
    name: "escrow_refund_expired",
    description: "Refund the buyer after the deadline passes with no proven delivery.",
    inputSchema: {
      type: "object",
      properties: { escrowId: { type: "number" } },
      required: ["escrowId"],
    },
  },
  {
    name: "escrow_dispute",
    description: "Buyer freezes the escrow for arbitration.",
    inputSchema: {
      type: "object",
      properties: { escrowId: { type: "number" } },
      required: ["escrowId"],
    },
  },
  {
    name: "escrow_resolve",
    description: "Arbiter settles a dispute. ARBITER_SECRET signs.",
    inputSchema: {
      type: "object",
      properties: {
        escrowId: { type: "number" },
        paySeller: { type: "boolean" },
      },
      required: ["escrowId", "paySeller"],
    },
  },
  {
    name: "escrow_get",
    description: "Read one escrow's on-chain state.",
    inputSchema: {
      type: "object",
      properties: { escrowId: { type: "number" } },
      required: ["escrowId"],
    },
  },
];

async function callTool(name, args) {
  const buyer = () => roleKeypair("buyer");
  switch (name) {
    case "escrow_create": {
      const kp = buyer();
      const deadline =
        Math.floor(Date.now() / 1000) + (args.deadlineMinutes ?? 60) * 60;
      const { hash, returnValue } = await invoke({
        source: kp,
        operation: contractCall(contractId, "create", [
          addr(kp.publicKey()),
          addr(args.seller),
          addr(args.arbiter),
          addr(NATIVE_TOKEN_ID),
          i128(BigInt(Math.round(args.amountXlm * 1e7))),
          bytes32(sha256Hex(args.deliverable)),
          u64(deadline),
        ]),
      });
      return { escrowId: Number(returnValue), tx: hash, explorer: explorerTx(hash) };
    }
    case "escrow_submit_delivery": {
      const kp = roleKeypair("seller");
      const { hash } = await invoke({
        source: kp,
        operation: contractCall(contractId, "submit_delivery", [
          u64(args.escrowId),
          addr(kp.publicKey()),
          bytes32(sha256Hex(args.deliverable)),
        ]),
      });
      return { tx: hash, explorer: explorerTx(hash) };
    }
    case "escrow_release": {
      const kp = buyer();
      const { hash } = await invoke({
        source: kp,
        operation: contractCall(contractId, "release", [
          u64(args.escrowId),
          addr(kp.publicKey()),
        ]),
      });
      return { tx: hash, explorer: explorerTx(hash) };
    }
    case "escrow_refund_expired": {
      const kp = buyer();
      const { hash } = await invoke({
        source: kp,
        operation: contractCall(contractId, "refund_expired", [
          u64(args.escrowId),
        ]),
      });
      return { tx: hash, explorer: explorerTx(hash) };
    }
    case "escrow_dispute": {
      const kp = buyer();
      const { hash } = await invoke({
        source: kp,
        operation: contractCall(contractId, "dispute", [
          u64(args.escrowId),
          addr(kp.publicKey()),
        ]),
      });
      return { tx: hash, explorer: explorerTx(hash) };
    }
    case "escrow_resolve": {
      const kp = roleKeypair("arbiter");
      const { hash } = await invoke({
        source: kp,
        operation: contractCall(contractId, "resolve", [
          u64(args.escrowId),
          addr(kp.publicKey()),
          bool(args.paySeller),
        ]),
      });
      return { tx: hash, explorer: explorerTx(hash) };
    }
    case "escrow_get": {
      const state = await simulateCall({
        source: buyer(),
        contractId,
        method: "get_escrow",
        args: [u64(args.escrowId)],
      });
      return JSON.parse(
        JSON.stringify(state, (_, v) =>
          typeof v === "bigint"
            ? v.toString()
            : v instanceof Uint8Array
              ? Buffer.from(v).toString("hex")
              : v,
        ),
      );
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const reply = (result) =>
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n",
    );
  try {
    if (msg.method === "initialize") {
      reply({
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "deliverproof-escrow", version: "0.1.0" },
      });
    } else if (msg.method === "tools/list") {
      reply({ tools: TOOLS });
    } else if (msg.method === "tools/call") {
      const result = await callTool(msg.params.name, msg.params.arguments ?? {});
      reply({
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    } else if (msg.id !== undefined) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }) + "\n",
      );
    }
  } catch (e) {
    if (msg.id !== undefined) {
      reply({
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      });
    }
  }
});
