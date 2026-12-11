# Brankas

**A leaked key should not mean an empty wallet.** Brankas is a Cardano vault where small withdrawals go out at once but only up to a cap per period, large withdrawals wait in a delayed queue that a guardian can cancel, and the guardian can freeze the vault or replace the owner key after a delay.

Built for the Cardano DevX Hackathon (10–13 Dec 2026) with [cardano-init](https://github.com/input-output-hk/cardano-init) and IOG's [contracts-library](https://github.com/input-output-hk/contracts-library).

## Team

| Name | Role |
|---|---|
| _to be filled in_ | |

## How it works

| You want to | What happens on chain |
|---|---|
| Withdraw a little | `Instant`: leaves at once; the total per period is capped at `max_instant` |
| Withdraw a lot | `Queue`: recorded in the vault datum; the funds stay in the vault until `release_after`, then `Execute` pays exactly the queued recipient |
| Stop an attacker | The guardian raises `cancel_before` (every earlier entry can never execute) or freezes the vault (every Spend fails); the vault itself is not touched |
| Recover a lost key | The guardian proposes new members; they apply after `recovery_delay` |
| Set up a vault for someone | On the web, the guardian connects a wallet, enters the owner's address and limits, and signs six transactions (about 120 tADA, of which about 117 is a reclaimable deposit) |

The guarantee (spec §11, B1–B10): **a holder of the owner key alone cannot move more than `max_instant` per period, and anything larger gives the guardian `delay` to react.**

The full protocol is in [`spec/brankas.md`](spec/brankas.md): roles, scripts and deploy order, data types, rules G1–G6, invariants B1–B10, threat model T1–T20.

## Library components vs new code

| Component | Source |
|---|---|
| Smart wallet (vault UTxO, M-of-N via Settings Members) | contracts-library, used as is |
| Settings (Members, Guard) | contracts-library, used as is (untyped) |
| `fee_cap`, `asset_allow_list`, `asset_deposit_allow_list` | contracts-library withdrawal scripts, used as is |
| `brankas_policy` (period cap + delayed queue in the vault datum) | **new**, `on-chain/validators/brankas/` |
| `freeze_guard` (rejects every Spend while frozen; library-style, proposable upstream) | **new**, `on-chain/validators/brankas/` |
| Builders, CLI, backend (chain proxy, watcher, alerts), frontend | **new**, `off-chain/`, `backend/`, `frontend/` |

Library code is imported (`contracts_library/...`, `@contracts-library/meshjs`), never copied; the two private helpers that had to be mirrored are marked in `on-chain/lib/brankas/period.ak`.

## Run it

Requirements: Node ≥ 22.13, [`just`](https://just.systems), Aiken v1.1.24 (`npm i -g @aiken-lang/aikup && aikup install v1.1.24`), and for the devnet tests Yaci DevKit (`npm i -g @bloxbean/yaci-devkit@0.12`). `cardano-init doctor` checks all of them.

```bash
just build     # validators, blueprint, off-chain, backend, frontend
just test      # Aiken unit/property/adversarial tests, Vitest, backend tests, devnet end-to-end
```

### Frontend against preprod (one command)

```bash
cp off-chain/.env.example off-chain/.env.local   # then fill in PROVIDER and PROVIDER_KEY
just frontend                                    # backend on 127.0.0.1:8787, UI on http://localhost:3000
```

Anyone can create their own vault from **Create a vault** (`/new`): the connected wallet becomes the guardian, the owner is another wallet. Each user sees the vaults they own or guard once their wallet is connected. Guardian changes made in the UI (known recipients, acknowledging alerts) are signed with the wallet (CIP-8).

`PROVIDER` is `demeter`, `blockfrost` or `koios`; `PROVIDER_KEY` is your own preprod key for it ([Demeter](https://demeter.run) works now that Blockfrost is closing). The key stays in the backend process: the browser talks to `/api`, the backend builds each transaction with the off-chain package, and your CIP-30 wallet (Lace, Eternl, … on preprod) only signs. The demo vault in [`deployments/preprod.json`](deployments/preprod.json) is registered at start.

The mnemonics in `.env.example` are only needed for the CLI (`just deploy-preprod`, `just -f off-chain/Justfile <recipe>`), not for the UI.

## Preprod deployment

From `deployments/preprod.json`; `just addresses` prints this table.

<!-- addresses:start -->
_Not deployed yet._
<!-- addresses:end -->

## Evidence

| What | Where |
|---|---|
| Protocol specification | [`spec/brankas.md`](spec/brankas.md) |
| Internal audit (0 Critical, 1 High fixed, findings and fixes) | [`audit/REPORT.md`](audit/REPORT.md) |
| Trust assumptions and accepted risks | [`SECURITY.md`](SECURITY.md) |
| Property tests, 1,000 samples, label coverage | `just pbt` |
| Execution budget per action | `just budget` |
| Adversarial transaction tests ADV-01..17 | `on-chain/validators/brankas/adversarial.test.ak` |
| Devnet end-to-end scenario (7 steps) | `off-chain/src/brankas.integration.test.ts` |
| Developer-experience notes | [`DEVX-NOTES.md`](DEVX-NOTES.md) |

## Repository layout

```
on-chain/    Aiken: lib/brankas (logic), validators/brankas (thin wrappers + tests)
off-chain/   TypeScript: datum, scripts, pure tx builders, runner, read/events, CLI
backend/     Hono + node:sqlite: chain proxy, vault API, tx build, alert watcher
frontend/    Next.js 16: vault and guardian pages, CIP-30 signing
devnet/      Yaci DevKit lifecycle for the end-to-end tests
spec/        Protocol specification
audit/       Internal audit report
deployments/ Script hashes, addresses and reference-script UTxOs per network
```

## Third-party code

Dependencies only: Aiken stdlib, `contracts-library-aiken`, `aiken-lang/fuzz`, `@meshsdk/*`, `@contracts-library/meshjs`, Hono, Zod, Next.js, React, TanStack Query, Zustand, Tailwind CSS. `on-chain/scripts/pbt-coverage.mjs` is copied from `contracts-library-aiken` v0.2.0 (Apache-2.0).
