# usdc-escrow

[![ci](https://github.com/AbdulWahabTanveer/usdc-escrow/actions/workflows/ci.yml/badge.svg)](https://github.com/AbdulWahabTanveer/usdc-escrow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Milestone payments in USDC, with the backend a web product needs around them. A client funds the whole job up front. The payee gets each milestone when the client accepts it, or when the client says nothing for the agreed number of days. If they disagree, a named arbiter splits that one milestone and the rest carries on.

It's a personal project. The contract hasn't been audited and isn't deployed anywhere, so don't put real money in it.

![An agreement as the client sees it](docs/screenshots/client.png)

If you only open one file, make it [`MilestoneEscrow.invariant.t.sol`](contracts/test/MilestoneEscrow.invariant.t.sol). It lets two people, an arbiter, the owner and the token issuer do random things to the contract, checks after every step that the balance equals what is owed, and ends each run by pausing the contract and getting every last unit out.

## Try it

Node 24 or newer, nothing else.

```bash
npm ci
npm run demo
```

Open http://localhost:3200 and sign in as the local client, payee or arbiter. These are Hardhat's public test accounts wrapped as browser wallets, so you don't need MetaMask. There are three agreements in there already, one of them in dispute. The API docs are at http://127.0.0.1:4200/docs.

## How a payment travels

```mermaid
sequenceDiagram
  participant W as Client's wallet
  participant P as Page
  participant A as API
  participant C as MilestoneEscrow
  participant M as Merchant
  P->>A: draft terms
  A-->>P: terms text and its hash
  P->>A: permit, then transaction
  A-->>P: unsigned data, simulated first
  P->>W: check the values, ask to sign
  W->>C: createAgreementWithPermit(terms hash, milestones)
  A->>C: read events 12 blocks deep
  A->>A: update status and queue webhook in one database transaction
  A->>M: signed webhook, retried until it lands or is parked
```

The API never holds a key and can't move money. It prepares transactions, and the wallet signs them.

- `contracts/` has the escrow, its tests and a mock USDC that copies the parts of the real one that bite: 6 decimals, permit version "2", a blacklist. The states and the money rules are in [docs/contract.md](docs/contract.md).
- `api/` is NestJS and plain SQL: wallet sign-in, agreements, the payment watcher, webhooks. [`webhook-receiver.ts`](api/examples/webhook-receiver.ts) shows the merchant's side.
- `web/` is one React page.

Why it's built this way, and what each choice costs, is in [docs/decisions.md](docs/decisions.md).

## Tests

```bash
npm test                          # both suites
npm run coverage -w contracts
npm run lint && npm run typecheck
```

35 contract tests (unit, fuzz, four invariants) reach every line of the escrow. 56 API tests run the real app against a real Hardhat chain. They sign with wallets, replay sign-ins, drop a payment in a reorg, and point webhooks at private addresses. By default the database is PGlite, which is Postgres in WASM. CI repeats the API tests on a normal Postgres.

## What's missing

- The watcher is small on purpose. If a reorg goes deeper than the confirmations it stops and reports itself unhealthy, and a person decides. [chain-event-indexer](https://github.com/AbdulWahabTanveer/chain-event-indexer) treats that problem in depth.
- The page funds by permit only. The API also supports approve then create, which smart-contract wallets need, but I haven't built the screen.
- I've used the page with the built-in local wallets, not with a real browser extension.
- Rate limits count in memory, so a second API instance needs a shared store. The schema is one SQL file. A second version of it would need real migrations.
- The arbiter works from whatever the two sides send them. There's no place for evidence.
