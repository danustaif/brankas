# Developer-experience notes

What got in the way while building Brankas with cardano-init 0.6.1, contracts-library v0.2.0, MeshJS 2.0.1 and Yaci DevKit 0.12, on macOS (Apple Silicon). Each item says what happened, how we worked around it, and what would fix it upstream.

## cardano-init

- **Template versions drift apart.** `--contracts-library` pinned `contracts-library-aiken` v0.1.0 in `on-chain/aiken.toml` while `off-chain/` already used `@contracts-library/meshjs` 0.2.0. The comment says to bump them together; the generator could do it. Fix: generate matching versions.
- **`aiken-lang/fuzz` is not declared.** Aiken does not pull transitive dependencies, so property tests do not compile until the project declares `aiken-lang/fuzz` itself, even though the library uses it. Fix: add it to the template.
- **Default network is `preview`.** The hackathon requires preprod; one line in `.env`, but easy to miss.

## Yaci DevKit

- **Companion mode fails on Apple Silicon without Rosetta.** The Haskell `cardano-node` it downloads is x86_64 (`Bad CPU type in executable`), so `just test` never got a devnet and still printed a passing-looking log. We default `NODEMODE=yano-only` in `devnet/Justfile` (yaci-cli is Spring Boot, so the env var overrides `nodeMode`). Fix: ship an arm64 node or pick yano-only on arm64.
- **Yano start races a fixed 30 s timeout.** On a Mac whose hostname does not resolve (`hostname` not in `/etc/hosts`), Yano's native image blocks about 30 s in a hostname lookup, so it starts in ~33 s and yaci-cli gives up at 30 s. `devnet-test.sh` now retries once; adding `127.0.0.1 <hostname>.local` to `/etc/hosts` removes the delay. Fix: make the start timeout configurable, or avoid `getLocalHost()` at start.
- **Yaci Store reports a wrong `data_hash` next to inline datums**, and Mesh then refuses to spend or reference the UTxO. `read.ts` drops a `dataHash` that does not match the datum (`withConsistentDatum`).
- **Yano lists some transactions under a different hash** than the body that was signed, so waiting by tx hash never ends on the devnet. We wait until the inputs are spent instead (`waitForInputsSpent`). Public networks are not affected.
- **The faucet fails for a while after the chain starts moving** (HTTP 500); top-ups need a retry.

## contracts-library

- **Useful helpers are private.** `period_end` and `net_outflow` in `lovelace_spending_period_limit_logic` are not `pub`, so a stateful withdrawal script with a different state cannot reuse them and has to mirror them. Fix: make them `pub` (candidate issue upstream).
- **The library's validators are not importable for tests.** The smart wallet validator and the withdrawal-script wrappers live only in the monorepo, so a downstream project cannot run them in Aiken tests next to its own scripts; we composed a `core_spend` mirror from the public `checks` functions. Fix: publish the validators (or a test harness) in the Aiken package.
- **`walletSpendParts` fits stateless spenders only.** It hard-codes the withdraw redeemer to `Constr 0 []`, always adds one payout output and one reference input. A stateful spender with its own redeemer (Brankas `Queue`/`Execute`/`Prune`) needs hand-rolled parts.
- **Inline scripts hit the 16 KB limit.** A vault Mint registering five scripts, or a Spend running four spenders, is over 16 384 bytes with inline witnesses; the library builders take only inline `PlutusScript`. We publish reference scripts first and pass `{ reference }`. Fix: accept `PlutusScriptInput` in the builders.
- **`settingsTypedScript` only admits one-field values.** The template deploys the typed variant, which rejects a two-field `WalletConfig` or our `GuardState`; the untyped `settingsScript` is the right one here.

## MeshJS 2

- **First evaluation is priced at the whole block budget.** With `fee_cap` in the transaction, Mesh's first build has a fee above the cap and the script rejects it; we build once with the fee fixed at the cap, then again with the measured minimum.
- **`Payer` accepts a plain address and `addWitnesses` exists**, which made a clean split possible: the backend builds unsigned transactions, a CIP-30 wallet signs in the browser, the backend adds the witness and submits. Worth documenting as a pattern.

## Tooling

- **Next.js 16's scaffold turns on `cacheComponents` and writes `AGENTS.md` on every `next dev`.** For a fully client-side wallet UI we turned the cache defaults off and keep the generated file out of the repo.
- **Vitest 2 (Vite) does not resolve `node:sqlite`.** It strips the `node:` prefix; loading it with `createRequire` works around it.
