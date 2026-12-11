# Security

Brankas is a hackathon MVP. It runs on `contracts-library-aiken` v0.2.0, which is beta and has
not been externally audited, and it has had one internal audit (`audit/REPORT.md`). Do not
put funds in it that you cannot afford to lose. `spec/brankas.md` §12 (threat model) and §13
(trust assumptions) are authoritative; this file is what operators and users must know.

## What the vault guarantees

The owner key alone cannot move more than `max_instant` per period out of the vault, and
anything larger waits `delay`, during which the guardian can cancel it or freeze the vault.
This holds only under the assumptions below.

## Trust assumptions

- **The guardian key is honest, available, cold and separate from the owner key.** In the
  MVP the guardian is also the smart wallet admin. That one key can `Close` the vault and send
  everything anywhere, and it can install its own key as `members` after `recovery_delay`
  with no owner veto (T11). Deploy refuses owner == guardian.
- **The guardian key is never lost.** Guardian and admin are script parameters, so nothing
  replaces a lost guardian key. Lost while the vault is frozen, the funds are locked for good,
  because Unfreeze and Close both need it. Lost while unfrozen, the owner keeps Instant and
  Queue/Execute, but nobody can cancel (T19).
- **The guardian reacts in time.** `propose_ttl + guard_delay + Apply inclusion < delay`
  (§7.4). `validateVaultParams` enforces `proposeTtl + guardDelay + 30 s < delay`; the
  preprod propose TTL is 120 s and an expired Propose is sent again.
- **The guardian follows the cancel rule** of §7.3 (`cancel_before = max(now, max
  created_at) + 1`) and never lowers `cancel_before`. The Settings validator accepts any
  value, so a lower value from other tooling makes every unpruned cancelled entry executable
  at once. Prune cancelled entries promptly.
- **The guardian never Closes Settings Guard or Settings Members.** Closing burns the NFT,
  every vault Spend then fails, and only the admin's `Close` of the vault recovers the funds
  (T20).
- **The library is trusted.** `settings` and `smart_wallet` from contracts-library are
  trusted, as in the library's own assumptions. contracts-library-aiken v0.2.0 is beta and
  not externally audited. Versions are pinned (contracts-library-aiken v0.2.0,
  `@contracts-library/meshjs` 0.2.0) and must be bumped together.

## Accepted risks

- **Inactive guardian (T12).** If nobody watches, a queued withdrawal by a leaked owner key
  releases after `delay`. Run the watcher and use a long production `delay` (24 h);
  notifications are on the roadmap. Losses before a freeze are bounded by `max_instant` per
  period, and around a period boundary two caps can be spent in quick succession (T1).
- **UTxO contention (T16).** Anyone can spend and re-create the vault UTxO with an unsigned
  zero-value Deposit, so an owner transaction built on the old UTxO fails. The CLI refetches
  and rebuilds up to three times; under a sustained attack, retry. Guardian actions are not
  affected, queue entries do not expire, and no funds move.
- **Pre-Mint credential registration (T17).** Anyone can register a vault's withdraw-0 stake
  credential before its Mint. Deploy then stops with `CREDENTIAL_REGISTERED` before the Mint,
  the wallet seed unspent; deploy again with new seeds. No vault exists yet, so no funds are
  at risk.
- **Credited reward accounts (T18).** Anyone can credit a spender's reward account. The
  builders withdraw the whole balance, so Spends keep working, and anyone can sweep that
  balance through a Deposit. Vault funds are untouched.
- **Library registration churn (T10).** `brankas_policy` and `freeze_guard` accept
  unregistration only when the script leaves the wallet. The library's `fee_cap`,
  `asset_allow_list` and `asset_deposit_allow_list` still accept an unregister plus a
  witness-free re-register inside an unsigned Deposit. The vault keeps working; only the stake
  deposit changes hands.
- **Execute batching.** Execute forbids withdraw-0 scripts that are not this vault's spenders
  in the same transaction, so an Execute cannot be batched with another vault's actions.
- **Key recipients only.** Queue pays key addresses only. Pay a script address with an
  Instant, or through a key address that forwards. Do not Instant to another Brankas vault's
  address: a payment without that vault's NFT is locked for good; use that vault's Deposit.
- **Signed guardian writes (spec §15 M3).** Changing a vault's known-recipient list and
  acknowledging its alerts need a CIP-8 signature by that vault's guardian key over the exact
  request, valid 5 minutes and accepted once. `POST /vaults` (register an existing vault) stays
  open: it only adds a vault that exists on chain and was verified against its record. The
  backend listens on `127.0.0.1` by default and holds no key.
- **Web vault creation (spec §15 M2).** The connected wallet becomes the guardian and signs
  all six deploy transactions; the backend builds and submits them and cannot sign. An
  abandoned creation stops after 10 minutes without a signature; what was already on chain
  (seed UTxOs at the guardian's address, reference scripts under `sig(guardian)`) stays the
  guardian's.
- **Reclaimable reference scripts (spec §4.6, M1).** The about 117 ADA of reference scripts
  sit under the native script `sig(guardian)`. `reclaim-refs` refuses while the vault holds
  more than it started with or a queue entry, but the guardian key alone can spend them;
  doing so on a live vault stops its transactions until someone republishes the scripts (the
  bytes are public). This adds nothing beyond the guardian's existing freeze.
- **Devnet is not the reference node.** The end-to-end tests run on Yaci DevKit's Yano node
  (`NODEMODE=yano-only`), not the Haskell `cardano-node`. Ledger behaviour such as min-UTxO,
  fee and certificate rules may differ. Preprod is the reference test, and some ledger-level
  findings (T17, T18) were reasoned from the Conway rules rather than observed on a node.
- **Open Info findings.** The internal audit left only Info findings open: test-coverage
  gaps and documentation fixes. See `audit/REPORT.md` §4.

## Operations

- `deploy` refuses mainnet. Only `INDEXER_URL` (a local devnet) selects devnet parameters and
  `deployments/devnet.json`.
- Keep `MNEMONIC` and `GUARDIAN_MNEMONIC` in the gitignored `off-chain/.env.local` only. A key
  set in the committed root `.env` takes precedence over `.env.local`, so never put secrets
  there.
- Quote recipient arguments to the `just` recipes, and only use addresses you have checked.
- If deploy fails part-way, the record is not written; recover the vault from the logged
  `[brankas] seeds:` transaction before deploying again.

## Reporting a vulnerability

Report privately through GitHub security advisories on this repository: open the
repository's **Security** tab and choose **Report a vulnerability**
(`https://github.com/danustaif/brankas/security/advisories/new`). Please do not open a public
issue for a security problem.

Include the affected commit, the component (on-chain validator, off-chain builder, CLI or
watcher), a description of the impact using the severity rubric in `audit/REPORT.md`, and a
reproduction, ideally an Aiken test or a transaction shape. You will get an acknowledgement
on the advisory; fixes are published with a regression test named after the finding. There
is no bug bounty.

## Audit

The internal audit of commit `baa38bf`, its findings, their status, property-test results and
execution budgets are in [`audit/REPORT.md`](audit/REPORT.md).
