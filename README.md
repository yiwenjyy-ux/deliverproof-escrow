# DeliverProof Escrow

**x402 settles the payment. DeliverProof checks the delivery.** Escrowed funds on Stellar release only when the delivered hash matches the commitment made at funding time — wrong work, no payment, enforced by a Soroban contract instead of trust.

| | |
|---|---|
| Network | Stellar **testnet** (Protocol 30) |
| Contract | [`CCHPGFP7ZOK6SIAHZ2RMWWPLG24HY2BUYDKVBDN52FLU7FPKWCEEX2ZF`](https://stellar.expert/explorer/testnet/contract/CCHPGFP7ZOK6SIAHZ2RMWWPLG24HY2BUYDKVBDN52FLU7FPKWCEEX2ZF) |
| Deploy tx | [`30d1ddbe…a53e`](https://stellar.expert/explorer/testnet/tx/30d1ddbea24f648a3698f3052365e3b9666ccd2b9112473750282869737ba53e) |
| Release tx (25 XLM paid after proven delivery) | [`bc1b7bb5…a37a`](https://stellar.expert/explorer/testnet/tx/bc1b7bb501dc16d5f8eb7999090e865157b000d32dccca103bcd2384523ca37a) |
| Demo | `npm ci && npm run dev` — zero wallet, zero API keys (below) |

## How to run

Clone, then `npm ci && npm run dev` and open http://localhost:5173 (details below). No wallet, keys, or environment variables needed; it talks to the testnet contract above.

## Try it in 60 seconds (no wallet, no keys)

Requires Node ≥ 22.12.

```bash
npm ci
npm run dev        # http://localhost:5173
```

The demo generates three throwaway testnet keypairs (buyer / seller / arbiter) in your browser, funds them via Friendbot, and walks the full flow against the live contract above:

1. **Fund all roles** via Friendbot.
2. **Lock funds** — the buyer escrows test XLM against the SHA-256 of a deliverable.
3. **Submit WRONG hash** — watch the contract reject it (`Error(Contract, #5)` = HashMismatch). Funds stay locked.
4. **Submit correct hash**, then **release** — the seller is paid. Every step links to stellar.expert.
5. Also try dispute → arbiter resolution, and refund-after-expiry.

Freighter connection is available as an optional button; the demo never requires it. Demo secrets live only in your browser's localStorage and hold no real funds.

## Verify on-chain without the UI

```bash
npm run verify:testnet   # contract alive? escrow count?
npm run e2e:testnet      # fresh accounts: lock → wrong-hash rejected → deliver → release → expiry refund → dispute/arbitration
```

`e2e:testnet` prints every transaction hash with a stellar.expert link and writes `e2e-result.json`. Last verified run: see `e2e-result.json` in this repo.

## How it works

```
Buyer agent ──create(amount, sha256(deliverable), deadline)──▶ ┌──────────────┐
                                                               │  DeliverProof │
Seller agent ─submit_delivery(sha256(delivered))─────────────▶ │    escrow     │
              (rejected unless hash == commitment)             │   (Soroban)   │
Buyer ────────release()──────────────────────────────────────▶ └──────┬───────┘
                                                                      │ pays seller
No delivery by deadline ──refund_expired()──▶ buyer refunded          │
Dispute ──dispute()──▶ arbiter ──resolve(pay_seller)──▶ seller or buyer
```

- **Commitment**: at funding time the buyer commits to `SHA-256(deliverable)`. The deliverable itself (data file, report, code bundle, API response) never goes on-chain — only its hash.
- **Proof**: the seller submits the hash of what they delivered. The contract compares byte-for-byte; a mismatch is rejected, so payment cannot release against the wrong work.
- **Liveness**: if the buyer goes silent after proven delivery, the seller auto-claims after the deadline. If nothing is delivered, anyone can trigger the buyer's refund after the deadline.
- **Disputes**: either party freezes the escrow; a named arbiter settles it.
- **Token**: any Stellar Asset Contract token; the demo uses native XLM's SAC (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` on testnet), so USDC works by passing its SAC address to `create`.

### Contract functions (8 entry points, 8.1 KB Wasm)

| Function | Caller | Effect |
|---|---|---|
| `create(buyer, seller, arbiter, token, amount, commitment, deadline) -> id` | buyer | Locks `amount` against the hash commitment |
| `submit_delivery(id, seller, delivered_hash)` | seller | Accepts delivery only if hash matches commitment |
| `release(id, caller)` | buyer, or seller after deadline | Pays seller (delivery must be proven) |
| `refund_expired(id)` | anyone | Refunds buyer if deadline passed undelivered |
| `dispute(id, caller)` | buyer or seller | Freezes escrow for arbitration |
| `resolve(id, arbiter, pay_seller)` | arbiter | Settles a dispute |
| `get_escrow(id) -> Escrow` | anyone | Reads escrow state |
| `count() -> u64` | anyone | Total escrows created |

Reproduce with the Stellar CLI (read-only example):

```bash
stellar contract invoke \
  --id CCHPGFP7ZOK6SIAHZ2RMWWPLG24HY2BUYDKVBDN52FLU7FPKWCEEX2ZF \
  --network testnet --source-account <any-funded-testnet-account> \
  -- count
```

## For agents: MCP server

Agents can use escrow as a tool. A dependency-free MCP server (stdio) exposes `escrow_create`, `escrow_submit_delivery`, `escrow_release`, `escrow_refund_expired`, `escrow_dispute`, `escrow_resolve`, `escrow_get`:

```bash
BUYER_SECRET=S... SELLER_SECRET=S... ARBITER_SECRET=S... \
  node scripts/mcp-server.mjs
```

Secrets come from the environment, never from tool arguments. Testnet only.

## Redeploy in one command (testnet-reset recovery)

Testnet may be reset; accounts, contracts and history would be wiped. Recovery is one command and needs no Rust toolchain (the compiled Wasm is committed base64-encoded in `artifacts/`, sha256 `88b50a13734285ac01bb981f73f93766d569049e88780d9d76a721372668c96a`):

```bash
npm run deploy:testnet
```

It creates/reuses a throwaway deployer (`.local/deployer.json`, git-ignored), Friendbot-funds it, uploads the Wasm, deploys a fresh instance, extends instance + code TTL to ~2,000,000 ledgers, and rewrites `deployment.json` + `src/config.js`. Then `npm run e2e:testnet` re-proves the flow.

To rebuild the Wasm from source instead:

```bash
# stellar-cli 30.0.1, Rust stable, target wasm32v1-none
stellar contract build --manifest-path contracts/escrow/Cargo.toml
```

## Tests

```bash
npm run test:contract   # cargo test — 6 unit tests
```

Covers: happy path lock→deliver→release, wrong-hash rejection with funds staying locked, expiry refund (and too-early refund rejection), seller auto-claim after deadline, dispute resolved by arbiter only, invalid inputs.

## Version lock (Protocol 30)

| Component | Version |
|---|---|
| Stellar protocol (testnet) | 30 |
| stellar-cli | 30.0.1 |
| soroban-sdk (Rust) | =30.0.0 (pinned in `contracts/escrow/Cargo.toml`, `Cargo.lock` committed) |
| @stellar/stellar-sdk (JS) | 17.5.0 (`package-lock.json` committed) |
| Node | ≥ 22.12 |

Self-check: `stellar --version`, `node --version`, `npm ls @stellar/stellar-sdk`.

## Configuration

**No API keys required — public testnet endpoints are the defaults** (Soroban RPC `https://soroban-testnet.stellar.org`, Horizon `https://horizon-testnet.stellar.org`, Friendbot). `.env.example` lists optional overrides only. No secret is committed anywhere in this repo; deployer/demo keys are generated locally at runtime.

## Troubleshooting

- **Friendbot 400 / rate limit**: the account is already funded, or Friendbot is throttling — wait a minute and retry; the scripts retry transient failures automatically.
- **Simulation `Error(Contract, #5)`**: HashMismatch — that's the counter-example working. #4 = WrongState, #10 = DeadlineNotReached.
- **Contract not found / archived**: testnet reset or TTL expiry. Run `npm run verify:testnet`; if it fails, `npm run deploy:testnet` and commit the new `deployment.json`.
- **`op_no_trust`** when using a non-native token: the receiving account needs a trustline for that asset first. Native XLM needs none.
- **RPC 403 with default HTTP clients**: send a non-default `User-Agent` header.

## Why this exists (pitch in one page)

**Problem.** Agent commerce is arriving on Stellar via x402/MPP payment rails. Those rails settle payment instantly — but they say nothing about whether the paid-for work was delivered, or delivered correctly. A buyer agent paying for a dataset, report, or API result today must either trust the seller or pay only after delivery and make the seller trust them. Fulfillment is the missing half of agent payments.

**Demo.** Above: lock → wrong-hash rejected on-chain → correct delivery → release, plus expiry refund and arbitration, all against a live testnet contract, zero wallet required.

**Architecture.** One small Soroban contract (8 functions) as the verification core + classic Stellar assets via SAC for payment + a JS demo with built-in testnet wallets + an MCP server so agents can call escrow as a tool. Contract ID and tx hashes are the proof; either layer can be verified independently on stellar.expert.

**Market.** Every paid agent-to-agent task with a checkable deliverable: data purchases, content/report generation, code bounties, API results. SDF is positioning Stellar as the x402 settlement layer; fulfillment verification is the adjacent layer nobody owns yet.

**Competitors.** x402/MPP facilitators: payment only, no fulfillment. Trustless Work: general milestone escrow for human freelancing, not hash-committed agent delivery. Generic agent marketplaces: discovery/orchestration, not delivery verification. DeliverProof is deliberately a single primitive that composes with all of them.

**Roadmap.** Multi-deliverable / partial release; delivery via encrypted payload + hash reveal; USDC mainnet deployment with x402 facilitator integration (pay-per-call with escrowed fulfillment); arbiter staking; SDK packages (TS/Python).

## License

MIT
