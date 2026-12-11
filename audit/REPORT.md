# Brankas internal security audit

Date: 2026-12-11. Audited commit: `baa38bf`. Spec: `spec/brankas.md` (amendments in §15).
Procedure: design doc, section "Prosedur security audit internal", steps 1 to 8.

## Summary

| Severity | Total | Fixed | Acknowledged | Open |
|---|---:|---:|---:|---:|
| Critical | 0 | 0 | 0 | 0 |
| High | 1 | 1 | 0 | 0 |
| Medium | 9 | 5 | 4 | 0 |
| Low | 7 | 7 | 0 | 0 |
| Info | 21 | 0 | 1 | 20 |
| **Total** | **38** | **13** | **5** | **20** |

Four of the Medium findings duplicate another finding; the second round found them independently (05 = 02, 07 = 03, 08 = 04, 11 = 06). Counting each issue once gives 34 distinct findings.

**Release rule** (design doc: no Critical or High finding may be Open at the final SHA): **holds.** No Critical finding was found. The one High finding, BRK-AUD-14, is fixed. Its tests fail on `baa38bf` and pass with the fix. Every Open finding is Info.

The fixes are in the working tree on top of `baa38bf` and are not committed yet. "Fixed" below means fixed in that working tree. The final submitted SHA must include them.

## 1. Scope

### Commit and toolchain

| Item | Value |
|---|---|
| Audited commit | `baa38bf291285750bef3a14bdd5deb9d0adf2483` (feat(offchain): BRK-015..023 datum, scripts, builders, guardian, CLI, devnet e2e) |
| Working tree at audit start | HEAD, plus the `budget` recipes in `Justfile` and `on-chain/Justfile` (no source changes) |
| Aiken compiler | v1.1.24+bacbeb3, Plutus V3 |
| Aiken deps | aiken-lang/stdlib v4.0.0, input-output-hk/contracts-library-aiken v0.2.0, aiken-lang/fuzz v3.0.0 |
| Off-chain library | @contracts-library/meshjs 0.2.0 (ships smart_wallet, fee_cap, asset_allow_list, asset_deposit_allow_list and Settings precompiled) |
| Spec | `spec/brankas.md` |

### In-scope on-chain files (line counts at `baa38bf`)

| File | Lines | Role |
|---|---:|---|
| on-chain/validators/brankas/brankas_policy.ak | 61 | validator (withdraw-0 policy) |
| on-chain/validators/brankas/freeze_guard.ak | 47 | validator (withdraw-0 freeze guard) |
| on-chain/lib/brankas/policy.ak | 144 | lib |
| on-chain/lib/brankas/queue.ak | 209 | lib |
| on-chain/lib/brankas/period.ak | 86 | lib |
| on-chain/lib/brankas/guard.ak | 29 | lib |
| on-chain/lib/brankas/types.ak | 49 | lib |
| **Production subtotal** | **625** | |
| on-chain/lib/brankas/test_helpers.ak | 285 | test support |
| on-chain/lib/brankas/guard.test.ak | 78 | test |
| on-chain/lib/brankas/period.test.ak | 169 | test |
| on-chain/lib/brankas/policy.test.ak | 380 | test |
| on-chain/lib/brankas/properties.test.ak | 211 | property tests |
| on-chain/lib/brankas/queue.test.ak | 590 | test |
| on-chain/lib/brankas/types.test.ak | 45 | test |
| on-chain/validators/brankas/adversarial.test.ak | 813 | adversarial tests |
| on-chain/validators/brankas/wrappers.test.ak | 120 | test |
| **Total (16 files)** | **3,316** | |

Off-chain in scope: `off-chain/src` (builders in `tx/`, `guardian`, `read`, `events`, `scripts`, `datum`, `config`, `cli`).

Trusted components: contracts-library-aiken v0.2.0 and the contracts-library monorepo validators `smart_wallet` and `settings` (spec §13). They were read for context but not reviewed line by line.

### Compiled scripts (unapplied, `blueprint/plutus.json`)

At `baa38bf`, `blueprint/plutus.json` was byte-identical to a fresh `aiken build` (checked with `cmp`), and the hashes in `off-chain/src/blueprint.generated.ts` matched it.

| Validator | Hash at `baa38bf` | Size | Hash after fixes | Size | Parameters |
|---|---|---:|---|---:|---|
| brankas_policy (publish / withdraw / else) | `c6ddccbef2f0425e079778142043ea45ce2fd34026dc48c04546b872` | 5,474 | `ae00e2ee03c55a3ae128f8bcc03e7e79892a60f7508b16681cae62d4` | 5,593 | wallet, wallet_token_name, guard_policy, guard_token, interval, max_instant, delay, max_pending |
| freeze_guard (publish / withdraw / else) | `a8e6324762f214544099150f5c2a78ffa7c57266fcce7c12b1e442b0` | 2,329 | `696a936b3fb8fc8ad5aa16e2ac87ac1074091e2b9d534635c5aa5451` | 2,398 | wallet, wallet_token_name, guard_policy, guard_token |

Both hashes changed because of the BRK-AUD-13 fix (both validators) and the BRK-AUD-02/05/14 fixes (`queue.ak`). The blueprint was regenerated, and the expected hashes in `off-chain/src/scripts.test.ts` were recomputed with `aiken blueprint apply` / `hash`.

### Applied scripts (illustrative)

These hashes come from `vaultScripts()` with the dummy config of `scripts.test.ts`: owner `a1`x28, guardian `b2`x28, and seeds `01`x32 at #0, #1 and #2 for members, guard and wallet. They belong to no deployed vault; they only pin the parameter application for this snapshot. Sizes in brackets are the applied `code` length in bytes.

| Script | `baa38bf` DEVNET | `baa38bf` PREPROD | After fixes DEVNET | After fixes PREPROD |
|---|---|---|---|---|
| settings_members | `731f1ba3f3ca0aadff4cbbdb282d7ec898ed4a6d251b106ab32dfdf0` (2,641) | same | unchanged | unchanged |
| settings_guard | `609acb9284a450c2c23667ce3045c703bb451653075a243419fd2266` (2,637) | same | unchanged | unchanged |
| smart_wallet | `3ca1d179d5812da09526f9e301dccaa2fcb395e72981e8a51aeaede6` (5,927) | same | unchanged | unchanged |
| fee_cap | `4bba0e6e1607ef9c103bb54029e301811b0e1a4ae8f09ea853bb97f8` (1,722) | same | unchanged | unchanged |
| asset_allow_list | `ef980ac71188072b22c835780d1657b7bf76ed64c18201f8da13f4c2` (2,584) | same | unchanged | unchanged |
| asset_deposit_allow_list | `9d7531731abb7346a7afba4cb98da31d26dd70a7cc8b03456d02db9e` (2,584) | same | unchanged | unchanged |
| freeze_guard | `d59b1ae085cf0dd44a62ba0d0a13161f30247244968ea1f76bc4ff2a` (2,431) | same | `d77d4edf38f9535e2dafdf650f5b59f7382942c2c51679ff61011355` (2,500) | same |
| brankas_policy | `84583c34e5ee6e1499670eef19c2aa1e1dd03e09925705e1673faed9` (5,609) | `0d6fc0e403e717ed52d4f7beb0dbfdaec439a4d2676e0ca42a953247` (5,611) | `3d389fe0d646af57fdd6e6dee6d34daf81690913f79c3a537a82d3cb` (5,728) | `aeb4c83ab82adbfd19997176296a2556b60ff82ed1e02b8910b137c4` (5,730) |

DEVNET_PARAMS is PREPROD_PARAMS with `interval = 300_000` and `delay = 60_000`. Both presets use max_instant 50 ADA, max_pending 5, guard_delay 0, recovery_delay 600_000 and max_fee 2 ADA. Only `brankas_policy` takes interval and delay as parameters, so it is the only hash that differs between the presets. `proposeTtl` is an off-chain setting and changes no hash. It was 20 s at `baa38bf` and is 120 s on preprod after BRK-AUD-06/11. No `deployments/*.json` exists, so there are no on-chain hashes to compare against.

## 2. Methodology

1. **Spec trace (step 2).** For each of G1 to G6, every row of the action tables (§5.1 to §5.6, §6) and every invariant B1 to B10, the auditor named the function that enforces it and the test that proves it. A rule without code or without a test is a finding. Each claimed test was checked by mutation on a scratch copy of `on-chain/`: the enforcing clause was replaced by `True` (or removed), and `aiken check` had to fail. A mutant that survived the whole suite became a finding (BRK-AUD-01, 18 to 20, 23, 24, 27, 35). Off-chain mirrors of the rules got the same treatment with vitest.
2. **Vulnerability-class checklist (step 3).** The design doc's 14 classes, answered in section 3.
3. **Attacker models (step 4).** Separate auditors played two attackers. The owner-key holder wants to move more than `max_instant` per period without delay. A third party with no key wants vault funds or a stuck vault. A fifth auditor reviewed the off-chain builders, CLI, watcher and configuration. Every attack was written as a transaction against the test helpers and run with `aiken check` (vitest for off-chain).
4. **Two rounds of independent auditors.** Round 1 used five lenses: trace, checklist, owner attacker, third-party attacker and off-chain. Round 2 repeated them without access to round 1's results, then dropped titles round 1 had already reported.
5. **Adversarial verification.** Three independent verifiers received each candidate finding, with the code and the repro, and tried to refute it. A finding is confirmed with at least 2 of 3 votes. The verifiers also re-rated severity with the rubric below. The single-auditor Info observations (BRK-AUD-26 to 38) were reported without a vote.
6. **Property tests (step 5).** `just pbt`, 1,000 samples per property, with label coverage.
7. **Execution budget (step 6).** `just budget` gives the script-only ex-units of every `control_*` transaction. The devnet end-to-end run gives a per-transaction table.
8. **Fix and verify (step 7).** Each fix comes with tests named `brk_aud_NN_*`. Each test was shown to fail before the fix and pass after it. "Before" was produced by reverting the fixed source (git HEAD for the validators and off-chain files, line edits for `queue.ak`). For coverage findings, "before" is the mutant the finding describes. Positive controls (`*_ok`, `control_*`) pass in both states.

Severity rubric (design doc):

| Severity | Brankas definition |
|---|---|
| Critical | An owner-key holder can move more than `max_instant` per period without delay, or anyone can take vault funds |
| High | The delay can be bypassed, a cancel or freeze can be ignored, or the vault can be locked permanently |
| Medium | Recoverable denial of service, execution budget near the limit, state bloat that disrupts |
| Low | Deviation from the spec without fund impact |
| Info | Style, documentation, suggestions |

## 3. Vulnerability-class checklist

Answers are for `baa38bf`. "Yes" means the expected property holds. Every "No" links to its finding. The "After fixes" column gives the state of the working tree.

| Class | Question | Answer at `baa38bf` | After fixes |
|---|---|---|---|
| Double satisfaction | Can one output satisfy two obligations? | **Yes.** Execute takes one entry per tx: the redeemer names one id (B7, ADV-11). Outflow is measured only on the NFT-bearing vault UTxO. Every script withdrawal must be one of this vault's spenders (Execute (6), ADV-16). A re-created script recipient is netted out (S4). The claim that a foreign spend validator could share the recipient output was refuted 0/3. The Execute (5) wording gap is Info BRK-AUD-21 | Unchanged; Queue now admits key recipients only (BRK-AUD-14) |
| Missing UTxO authentication | Are the vault and Settings identified by NFT, not by address? | **Yes.** The vault is found by `has_nft` on the wallet credential. Settings Guard and Members are found by `has_nft_strict`, with policy and token taken from the validator parameters (ADV-14). Casts are strict: an extra constructor field fails `expect` | Unchanged |
| Time handling | Is lower used as "now" and upper as "at the latest"? Are infinite bounds rejected? | **Yes** on-chain. Both bounds go through `expect Finite`. The period comes from lower, and upper must lie in the same period (inclusive and exclusive cases). Execute uses lower; Queue stores `created_at = upper`. Test gaps: BRK-AUD-18, 24, 27. Off-chain, the guardian Propose TTL was too short: BRK-AUD-06/11, 16 | Off-chain fixed |
| Token security and dust | Can junk tokens make the vault unspendable? | **Yes.** Deposits run `asset_deposit_allow_list` with `allowed = []` (S5, BRK-SEC-02); Spend runs `asset_allow_list` with `[]`. The design doc's expected answer ("deposit open in MVP") is out of date | Unchanged |
| Unbounded datum | Can the state grow without bound? | **No.** List length (`max_pending <= 8`) and recipient size (S3) are bounded, but `Pending.amount` could be any integer: BRK-AUD-02, 05 | Fixed: `amount <= 45 * 10^15` |
| Unbounded value | Can the vault hold too many tokens? | **Yes.** The vault holds only lovelace plus one NFT; no path lets a non-admin add a token | Unchanged |
| UTxO contention | Do users compete for the same UTxO? | **No.** The design doc's answer ("one vault per user") misses that the permissionless Deposit accepts an unsigned zero-value re-creation of the vault UTxO: BRK-AUD-03, 07 | Acknowledged; off-chain retry |
| Arbitrary datum | Is the initial state validated at registration? | **Yes.** The Mint requires a Publish for every spender and depositor (`withdrawals_published`). The `brankas_policy` publish handler checks `params_valid` and the exact initial state; the stateless scripts require 0. Test gaps: BRK-AUD-19, 20. Pre-Mint registration front-run: BRK-AUD-04, 08 | Front-run acknowledged, detection added |
| Other redeemer | Can another action be used to skip a rule? | **Yes.** All four actions run under one `and { params_valid, !frozen, no_hidden_outflows, action_valid }`, and each calls `charge_valid`. Deposit cannot remove value or change spender Data. Test gaps: BRK-AUD-01 (Prune charge), 23 (`else`), 36 (G5) | BRK-AUD-01 fixed |
| Missed input | Is any vault input left unvalidated? | **Yes.** One NFT means one vault UTxO. Outputs at the wallet credential without the NFT are rejected, and NFT-less UTxOs there cannot be spent | Unchanged |
| Insufficient staking control | Can the vault's stake credential be changed? | **Yes.** Every continuation keeps `address`, stake part included. Spender publish handlers fail on delegation certificates | Unchanged |
| Certificate deregistration | Can a spender script be unregistered out of band? | **No.** A bare unregistration is rejected. But an unsigned Deposit could unregister a script and re-register it with a witness-free legacy certificate: BRK-AUD-13 | Fixed for `brankas_policy` and `freeze_guard`; library scripts residual (T10) |
| Evaluation order | Is any security condition behind a short-circuit `\|\|`, a trace `?` or a branch that may not be evaluated? (The design doc row is truncated, BRK-AUD-37; this is the completed question.) | **Yes, none is.** `action_valid` is bound eagerly and conjoined, and every `expect` fails closed. `interval = 0` crashes the division, which also fails closed. The library's `role_removed \|\| script_reregistered` relies on the `expect` inside `role_removed`; BRK-AUD-13 closes the second branch | Unchanged |
| Arithmetic | Can a subtraction go negative or overflow? | **Yes, safe.** `charge_valid` checks `instant >= 0` for every action. Execute checks `outflow >= amount` first. `acc_spend` grows from 0 by non-negative values, and `interval > 0`. Plutus integers do not overflow. Off-chain code uses bigint and decodes tag-2 bignums exactly. The spec's "checked explicitly" wording for G3 is Info BRK-AUD-33 | Unchanged |

## 4. Findings

Status legend:
- **Fixed**: fixed in the working tree on top of `baa38bf`, not yet committed.
- **Acknowledged**: accepted risk, documented, with a mitigation.
- **Open**: not addressed.

"Votes" is how many of the three verifiers confirmed the finding.

### 4.1 Overview

| ID | Title | Severity | Votes | Status |
|---|---|---|---|---|
| BRK-AUD-14 | Execute does not fix the payout datum, so a queued payment to a datum-keyed script can be redirected or locked | High | 3/3 | Fixed |
| BRK-AUD-02 | `Pending.amount` is unbounded; the owner key can bloat the datum by kilobytes per entry | Medium | 3/3 | Fixed |
| BRK-AUD-05 | Queue `amount` unbounded; T6 bound does not hold (duplicate of 02) | Medium | 3/3 | Fixed |
| BRK-AUD-03 | Permissionless zero-value Deposit lets anyone contend for the vault UTxO | Medium | 3/3 | Acknowledged |
| BRK-AUD-07 | Unsigned zero-value Deposits block every owner action (duplicate of 03) | Medium | 3/3 | Acknowledged |
| BRK-AUD-04 | Spender stake credentials can be pre-registered before the vault Mint | Medium | 3/3 | Acknowledged |
| BRK-AUD-08 | Spender hashes are public before the Mint; a third party can block deployment (duplicate of 04) | Medium | 3/3 | Acknowledged |
| BRK-AUD-06 | Guardian Propose has an effective 15 s validity window on public networks | Medium | 3/3 | Fixed |
| BRK-AUD-11 | Guardian Propose expires about half the time on preprod; expiry seen only after 180 s (duplicate of 06) | Medium | 3/3 | Fixed |
| BRK-AUD-15 | A third party can credit a spender's reward account, so every 0-amount withdrawal fails | Medium | 3/3 | Fixed |
| BRK-AUD-01 | Prune's G6 charge has no test | Low | 3/3 | Fixed |
| BRK-AUD-09 | Guardian is not limited as §3.1 claims; no path to replace a lost guardian key | Low | 3/3 | Fixed |
| BRK-AUD-10 | Watcher reports an executed entry as cancelled and pruned | Low | 3/3 | Fixed |
| BRK-AUD-12 | `PROVIDER=yaci` bypasses the mainnet deploy guard and forces devnet parameters | Low | 3/3 | Fixed |
| BRK-AUD-13 | An unsigned Deposit can unregister a vault script by re-registering it with a legacy certificate | Low | 3/3 | Fixed |
| BRK-AUD-16 | Reaction-time parameter check leaves out Apply inclusion and fixed waits | Low | 3/3 | Fixed |
| BRK-AUD-17 | No `cap_warning` when an Instant lands in the last poll interval of a period | Low | 3/3 | Fixed |
| BRK-AUD-18 | G1 exclusive-upper rule has no rejection test | Info | 3/3 | Open |
| BRK-AUD-19 | `publish_initial_pending_set_rejected` tests nothing | Info | 3/3 | Open |
| BRK-AUD-20 | `freeze_guard` FG1 and FG2 have no tests | Info | 3/3 | Open |
| BRK-AUD-21 | Execute (5) does not tie the vault outflow to the recipient payment; spec wording overstates it | Info | 2/3 | Open |
| BRK-AUD-22 | Deploy writes its record only at the end; a mid-way failure orphans live NFTs | Info | 3/3 | Open |
| BRK-AUD-23 | The `else` handlers of both validators have no test | Info | 3/3 | Open |
| BRK-AUD-24 | G1 finite lower bound is effectively untested | Info | 3/3 | Open |
| BRK-AUD-25 | `rotateMembers` accepts the guardian key as a vault member | Info | 3/3 | Open |
| BRK-AUD-26 | Publish (2)/(3) not tested for either Brankas script | Info | n/a | Open |
| BRK-AUD-27 | G1 `period > 0` has no test | Info | n/a | Open |
| BRK-AUD-28 | An entry paid to another vault's address becomes an NFT-less, locked UTxO | Info | n/a | Open |
| BRK-AUD-29 | `cancel_before` monotonicity is off-chain only; unpruned cancelled entries can be revived | Info | n/a | Acknowledged |
| BRK-AUD-30 | Read and watch views omit Execute blockers and Settings proposals | Info | n/a | Open |
| BRK-AUD-31 | Committed root `.env` overrides the gitignored `.env.local`, secrets included | Info | n/a | Open |
| BRK-AUD-32 | Off-chain mirror: Execute charge and Instant `amount > 0` untested | Info | n/a | Open |
| BRK-AUD-33 | Spec G3 says `outflow >= 0` is checked explicitly; no such check | Info | n/a | Open |
| BRK-AUD-34 | Spec §9 Execute coin-selection rule has no code or test | Info | n/a | Open |
| BRK-AUD-35 | `withdrawals_own`'s wallet-credential filter has no test | Info | n/a | Open |
| BRK-AUD-36 | G5 tested only for `RegisterCredential` | Info | n/a | Open |
| BRK-AUD-37 | Design doc checklist row "Evaluation order" is truncated | Info | n/a | Open |
| BRK-AUD-38 | Justfile recipes interpolate recipient and amount into the shell unquoted | Info | n/a | Open |

### 4.2 Details

#### BRK-AUD-14: Execute does not fix the payout datum

| Field | Content |
|---|---|
| Severity | High |
| Location | `on-chain/lib/brankas/queue.ak` `paid_to`, `received_by`, `execute_valid`; `types.ak` `Pending`; `off-chain/src/tx/vault.ts` payout output |
| Description | A `Pending` entry stores only `recipient` and `amount`. Execute counts the lovelace at outputs whose address equals the recipient and ignores the output datum. On many script addresses (escrow, DEX orders, marketplaces) the datum decides who can claim the funds. Attack with a leaked owner key: the real owner queues a legitimate large payment to such an address, and the guardian sees a known recipient and does not cancel. The attacker then Executes it with a datum that names the attacker and claims the output. This takes the whole queued amount, far above `max_instant`, and the delay gives the guardian nothing to react to. For a V1/V2 recipient script, an Execute with no datum locks the payout for good, and the honest builder also wrote no datum. This contradicts T14 and §3.1 |
| Reproduction | `brk_aud_14_queue_to_datum_keyed_script` (adversarial), `brk_aud_14_queue_to_script_recipient_rejected` (policy), `brk_aud_14_queue_script_recipient_rejected` (queue), off-chain `brk_aud_14` in `state.test.ts`. Audit repro: `owneraudit_execute_script_recipient_attacker_datum` (passed on `baa38bf`) |
| Recommendation | Bind the datum at Queue time, or restrict Queue recipients to key payment credentials |
| Status | **Fixed.** Queue accepts only `VerificationKey` payment credentials (`key_recipient` in `queue.ak`), mirrored in `state.ts`. Spec §5.4 (2), T14 and §13 are updated. `brk_sec_03_queue_script_recipient_inline_stake_ok` was renamed `brk_sec_03_queue_key_recipient_inline_script_stake_ok`. Product effect: a script payee is paid through Instant or through a forwarding key address |

#### BRK-AUD-02 and BRK-AUD-05: `Pending.amount` is unbounded

| Field | Content |
|---|---|
| Severity | Medium |
| Location | `on-chain/lib/brankas/queue.ak` `queue_valid` (only `amount > 0`); spec §5.4 (3), T6 |
| Description | S3 bounds the recipient, but `amount` comes from the redeemer with no upper bound, and Plutus integers have no size limit. An owner-key holder can queue entries with multi-kilobyte amounts. They never execute, but they stay until the guardian cancels and the owner prunes. Until then: every Instant and Execute must re-emit the bloated datum, leaving a few hundred bytes of headroom under 16,384; the continuation's min-UTxO rises to about 30 to 60 ADA, which a Spend cannot top up; and fees rise. This is recoverable state bloat, and T6's bounded-datum claim was false |
| Reproduction | `brk_aud_02_queue_kilobyte_amount_rejected`, `brk_aud_05_queue_amount_two_pow_64_rejected`, `brk_aud_05_queue_amount_total_supply_plus_one_rejected` (control `brk_aud_05_queue_amount_total_supply_ok`); off-chain `brk_aud_02`, `brk_aud_05` in `state.test.ts`. Audit repro: `audit_queue_huge_amount_accepted` (2^60000 passed on `baa38bf`) |
| Recommendation | Bound `amount` (total lovelace supply, or the vault balance); mirror off-chain; fix T6 |
| Status | **Fixed.** `amount <= max_lovelace` (45 * 10^15) in `queue.ak`, `MAX_LOVELACE` in `state.ts`; spec §5.4 (1) and T6 updated |

#### BRK-AUD-03 and BRK-AUD-07: UTxO contention through zero-value Deposit

| Field | Content |
|---|---|
| Severity | Medium |
| Location | Library `checks.validate_deposit` (continuation >= input, no signature) with `asset_deposit_allow_list` (`allowed = []`); `off-chain/src/tx/run.ts`; spec §9, §12 |
| Description | Deposit needs no signature and accepts a continuation equal to the input. Anyone can keep re-creating the vault UTxO, chaining on the pending output. Every owner Instant, Queue, Execute and Prune built on the previous UTxO then fails with a missing input or a mempool conflict. The attacker pays only fees, no funds move, and guardian actions never touch the vault. The design doc's checklist answer for UTxO contention did not account for this |
| Reproduction | Off-chain `brk_aud_03` / `brk_aud_07` in `builders.test.ts` (a fake chain where a Deposit moves the vault UTxO), with control "any other submit error is not retried". Audit repros: `audit_zero_value_unsigned_deposit_accepted`, `zz_audit_tmp2` (both passed on `baa38bf`) |
| Recommendation | Accept and document, retry off-chain; optionally a minimum-deposit depositor to raise the griefing cost |
| Status | **Acknowledged.** On-chain is unchanged: a minimum deposit would only raise the cost, and it would add a trusted script. Owner actions refetch and rebuild up to 3 times on a spent-input error (`retryOnSpentInput`). Recorded as T16, in §13 and in SECURITY.md. The design doc's checklist answer still needs correcting by hand, because the design doc is outside the repo |

#### BRK-AUD-04 and BRK-AUD-08: pre-Mint registration of spender credentials

| Field | Content |
|---|---|
| Severity | Medium |
| Location | `off-chain/src/tx/run.ts` `deployVault`; `off-chain/src/tx/create.ts` `mintVaultParts`; library `mint.validate_mint`, `withdrawal.own_removed` |
| Description | The withdraw-0 script hashes are public from the seeds transaction on, and the script bytes from the reference-script transactions. A Conway legacy stake registration needs no witness, so anyone can register one of the five credentials before the Mint, and the Mint can then never register it. Unregistering needs the script's publish handler, which needs a wallet input that does not exist yet. The operator must redeploy with new seeds; the attacker pays a key deposit per credential. No funds are at risk |
| Reproduction | Off-chain `brk_aud_04` / `brk_aud_08` in `builders.test.ts`. The ledger-level devnet repro was not run; the behaviour follows from the Conway rule that the library's `published_in_tx` comment also relies on |
| Recommendation | Chain the Mint right after the reference scripts and launches, detect already-registered credentials before spending seeds, document |
| Status | **Acknowledged.** `deployVault` checks every withdraw-0 credential before the Mint (`registeredCredentials`) and stops with `CREDENTIAL_REGISTERED`, leaving the wallet seed unspent. Recorded as T17 and in SECURITY.md |

#### BRK-AUD-06 and BRK-AUD-11: guardian Propose expires on public networks

| Field | Content |
|---|---|
| Severity | Medium |
| Location | `off-chain/src/tx/run.ts` `proposeThenApply` (`validFrom = now - CLOCK_SKEW_MS`); library `proposeParts` (`until = validFrom + ttlMs`); `scripts.ts` `PREPROD_PARAMS.proposeTtl = 20_000`; `node.ts` `waitForTx` (180 s) |
| Description | Propose was valid for only about 15 s after submission. Preprod makes about one block every 20 s, so about 46% of Proposes expired unincluded. Each expiry surfaced only after the 180 s confirmation timeout, with no retry. Three misses in a row (about 10% likely) exceed the 600 s preprod delay, so an attacker's queued entry becomes executable before the cancel or freeze lands (T2) |
| Reproduction | `brk_aud_06` / `brk_aud_11` in `builders.test.ts` (propose, propose again, apply), `brk_aud_06` in `scripts.test.ts`. Analytic: 0.95^15 ≈ 0.46 |
| Recommendation | Longer TTL on public networks, measured from now; detect expiry at the upper bound and resubmit; add an inclusion margin to the parameter check |
| Status | **Fixed.** The TTL is counted from now, and `PREPROD_PARAMS.proposeTtl` is 120 s (devnet stays at 20 s). An expired Propose is detected at its upper bound plus 30 s grace and resent, up to 4 attempts (`GuardianTiming`). Spec §4.5 and §7.4 are updated. Residual: on a retry, `cancelAll` keeps the queue snapshot from the first attempt, so an entry queued between attempts needs another `cancel-all` |

#### BRK-AUD-15: third party credits a spender reward account

| Field | Content |
|---|---|
| Severity | Medium |
| Location | `off-chain/src/tx/vault.ts` (withdrawals with `amount: 0n`); library `reference_withdraw`, `validate_deposit` |
| Description | The ledger accepts a withdrawal only of the whole reward balance. Anyone can make a spender's balance non-zero: register a pool whose reward account is the script credential and retire it for the 500 ADA deposit refund, or have a governance deposit returned there. From then on, every owner Spend built with a 0 withdrawal fails. The attacker can sweep the balance back through an unsigned zero-value Deposit, so the DoS costs only fees. No vault funds are lost |
| Reproduction | Off-chain `brk_aud_15` in `builders.test.ts`. Audit repro `zz_audit_tmp2` (the sweep through Deposit passed on `baa38bf`) |
| Recommendation | Builders withdraw each account's exact balance |
| Status | **Fixed.** Builders read each spender's and the depositor's balance (`rewardBalances`) and withdraw all of it. Recorded as T18 and in §9 |

#### BRK-AUD-01: Prune's G6 charge has no test

| Field | Content |
|---|---|
| Severity | Low |
| Location | `on-chain/lib/brankas/policy.ak` `validate_withdraw`, Prune branch `charge(outflow)` |
| Description | Every Prune fixture had `vault_out == vault_in`. Replacing `charge(outflow)` with `True` left all 185 tests green, yet without that check a Prune could drain the vault in one transaction (Critical). The code was correct; the gap was test coverage |
| Reproduction | `brk_aud_01_prune_outflow_charged_ok`, `_over_cap_rejected`, `_uncharged_rejected`, `_drain_rejected`, `_rolls_period_ok` (policy.test); `brk_aud_01_prune_drains_over_cap`, `brk_aud_01_prune_outflow_not_charged`, `control_brk_aud_01_prune_with_charged_outflow` (adversarial). All rejection tests fail under the mutant |
| Recommendation | Add Prune-with-outflow tests |
| Status | **Fixed** (tests only) |

#### BRK-AUD-09: guardian powers overstated; lost guardian key not modelled

| Field | Content |
|---|---|
| Severity | Low |
| Location | spec §3.1, §7.5, §12, §13; `off-chain/src/scripts.ts` (`admin = guardian`); library settings `Close` |
| Description | In the MVP the guardian key is also the admin. That key can Close the vault and send everything anywhere, install its own key as `members` after `recovery_delay`, freeze for ever, or Close either Settings instance (every vault Spend then fails). Guardian and admin are script parameters, so a lost guardian key cannot be replaced; if it is lost while the vault is frozen, the funds are locked for good. The role table said the guardian cannot redirect funds |
| Reproduction | Spec and code reading (a documentation finding; no code behaviour changes) |
| Recommendation | Correct §3.1, add threat rows, advise never to Close Settings |
| Status | **Fixed** (documentation). The §3.1 Guardian row and T11 are corrected, T19 (lost guardian key) and T20 (Closing Settings) are added, §13 is updated, and SECURITY.md is written |

#### BRK-AUD-10: watcher misreports an Execute as cancel plus Prune

| Field | Content |
|---|---|
| Severity | Low |
| Location | `off-chain/src/events.ts` `diffVault` |
| Description | When an Execute and a `cancel_before` raise landed within one poll interval, the watcher emitted `cancel_before_raised`, `entry_cancelled` and `entry_pruned` for an entry whose funds had already left, and no `entry_executed`. The guardian was told the attack was stopped when it was not |
| Reproduction | `brk_aud_10` in `events.test.ts` |
| Recommendation | Classify a removed live entry by the balance delta |
| Status | **Fixed.** A live entry that disappears counts as executed, unless `cancel_before` reached it and the balance did not fall by its amount. Executed entries are left out of `entry_cancelled` and out of the raise count |

#### BRK-AUD-12: `PROVIDER=yaci` treated as devnet

| Field | Content |
|---|---|
| Severity | Low |
| Location | `off-chain/src/cli.ts` deploy; `off-chain/src/config.ts` |
| Description | Three things were keyed on the provider kind instead of the network: the mainnet refusal, the choice of DEVNET_PARAMS (60 s delay), and the gitignored `deployments/devnet.json` that the next deploy overwrites. A self-hosted Yaci Store on mainnet or preprod therefore produced a vault with devnet parameters, and a record that the next deploy overwrites |
| Reproduction | `brk_aud_12` in `config.test.ts` |
| Recommendation | Decide devnet from `INDEXER_URL` or network magic; always refuse mainnet |
| Status | **Fixed.** Devnet only when `INDEXER_URL` is set. `deploymentName` and `checkDeployTarget` in `config.ts` are used by `cli.ts`, and deploy always refuses mainnet |

#### BRK-AUD-13: registration churn through an unsigned Deposit

| Field | Content |
|---|---|
| Severity | Low |
| Location | `on-chain/validators/brankas/brankas_policy.ak` and `freeze_guard.ak` publish (library `reference_publish`, `checks.script_reregistered`) |
| Description | `reference_publish` accepts an unregistration when the same transaction re-registers the script. A legacy registration needs no witness, so the publish check (including `initial_state_valid`) never runs for it. An unsigned Deposit supplies the wallet input that `role_removed` needs. Anyone could therefore unregister and re-register any vault script, against T10 and §5.1 (2). The vault keeps working; the stake deposit changes hands, which only gains anything if `keyDeposit` is lowered |
| Reproduction | `brk_aud_13_brankas_churned_by_deposit_rejected`, `brk_aud_13_freeze_guard_churned_by_deposit_rejected`, controls `control_brk_aud_13_brankas_unregistered_at_close`, `control_brk_aud_13_freeze_guard_unregistered_at_close` (wrappers.test). Audit repro `zz_r2chk_unreg` (passed on `baa38bf`) |
| Recommendation | Accept unregistration only through `role_removed` |
| Status | **Fixed** for the Brankas scripts (`own_withdrawal_removed`). Residual: the library's `fee_cap`, `asset_allow_list` and `asset_deposit_allow_list` still allow the churn; documented in T10 |

#### BRK-AUD-16: reaction-time check too loose

| Field | Content |
|---|---|
| Severity | Low |
| Location | `off-chain/src/scripts.ts` `validateVaultParams` |
| Description | Only `proposeTtl + guardDelay < delay` was checked, with no allowance for Apply inclusion or the runner's fixed waits. A vault whose `delay` was one millisecond above `proposeTtl` passed, although the guardian could never react in time. The shipped presets were not affected |
| Reproduction | `brk_aud_16` in `scripts.test.ts` |
| Recommendation | Require a margin |
| Status | **Fixed.** `proposeTtl + guardDelay + APPLY_MARGIN_MS (30 s) < delay`. The edge-case test that asserted the old boundary was updated |

#### BRK-AUD-17: missing cap warning at a period boundary

| Field | Content |
|---|---|
| Severity | Low |
| Location | `off-chain/src/read.ts` `deriveVaultView`; `off-chain/src/events.ts` `diffVault` |
| Description | `used` was computed against the period containing the poll time. A spend of up to `max_instant` in the last seconds of a period showed up at the next poll as `used = 0`, so no event fired at all |
| Reproduction | `brk_aud_17` in `events.test.ts` |
| Recommendation | Use the datum's own period and `acc_spend` |
| Status | **Fixed.** `VaultView.charged` holds the datum's `{period, accSpend}`, and the cap warning reads it |

#### Info findings

| ID | Location | Description | Reproduction | Recommendation | Status |
|---|---|---|---|---|---|
| BRK-AUD-18 | `period.ak` `charge_valid` exclusive branch; `test_helpers.spend_tx` | The ledger gives scripts an exclusive upper bound, but every transaction-level test uses the inclusive `interval.between`. Replacing `upper <= period` with `True` survives the suite | Mutant survives; repro `audit_g1_exclusive_upper_past_period_end_rejected` | Add the unit test; give `spend_tx` an exclusive-upper variant | Open |
| BRK-AUD-19 | `policy.test.ak` `publish_initial_pending_set_rejected` | The fixture also sets `next_id = 1`, so the test fails for the wrong reason; `list.is_empty(state.pending)` is untested | Repro `audit_publish_initial_pending_only_rejected` | Use `state(0, 0, [entry(0, bob(), 1, 0)], 0)` | Open |
| BRK-AUD-20 | `freeze_guard.ak` publish and withdraw | The FG1 (registered Data is 0) and FG2 (Data stays 0) mutants survive | Repros `audit_fg1_publish_nonzero_data_rejected`, `audit_fg2_withdraw_data_rewritten_rejected` | Add both fail tests to `wrappers.test.ak` | Open |
| BRK-AUD-21 | `queue.ak` `execute_valid`; spec §5.5 (5), B7 | `received_by >= amount` and `outflow >= amount` are independent checks. The recipient can be paid from the owner's own inputs while the vault's `amount` goes elsewhere. The swap is 1:1 and B1/B2 hold, so there is no fund impact, but the spec sentence "a recipient funded from other inputs does not satisfy Execute" is false | Proposed `brk_execute_recipient_paid_externally_vault_funds_elsewhere` | Reword §5.5 (5) and B7 | Open |
| BRK-AUD-22 | `run.ts` `deployVault`, `cli.ts` deploy | The record is written only after every deploy transaction. A timeout after `launchGuard` or `mint` leaves live NFTs (and maybe a funded vault) with no record, and the next deploy starts over | Make `waitForTx` time out after `mint` is submitted | Write a partial record after the seeds transaction and resume from it | Open |
| BRK-AUD-23 | Both validators' `else(_) { fail }` | No test calls `.else`; replacing `fail` with `True` survives | Mutant survives (581 checks, 0 errors) | One fail test per validator with a Spending and a Minting context | Open |
| BRK-AUD-24 | `period.ak` `expect Finite(lower)`; `policy.ak` `expect Finite(lower/upper)` | `g1_infinite_lower_fails` fails on `next.period`, not on finiteness. The duplicate checks in `validate_withdraw` have no test | Mutants survive | Rewrite the test; add `adv_g1_execute_infinite_lower_rejected` | Open |
| BRK-AUD-25 | `off-chain/src/tx/guardian.ts` `nextMembers`, `run.ts` `rotateMembers` | Member rotation accepts `vault.config.guardian` as a member, which recreates the single-key setup §13 forbids | `proposeMembersParts` with `[guardian]` builds | Throw `PARAMS_INVALID` when members include the guardian | Open |
| BRK-AUD-26 | Both validators' publish | No repo test exercises an out-of-band UnregisterCredential or a non-credential certificate. The `brk_aud_13_*` tests now cover part of this | Repros `audit_publish_unregister_out_of_band_rejected`, `audit_publish_unregister_on_close_ok` | Add them plus a delegation-certificate fail test | Open |
| BRK-AUD-27 | `period.ak` `period > 0` | Untested; the clause only matters for a negative lower bound | Repro `audit_g1_negative_lower_rejected` | Add the unit test or mark the clause defensive | Open |
| BRK-AUD-28 | `queue.ak` (only the own vault is rejected); `state.ts` `checkRecipient` | A payment to another Brankas vault's address can only be an NFT-less UTxO, locked for good. An attacker gains nothing, but an honest owner could lose the amount. Since BRK-AUD-14 a vault address (a script) can no longer be queued, so only Instant is still exposed | Queue and Execute to V2's address | `checkRecipient` refuses known smart-wallet hashes; document | Open |
| BRK-AUD-29 | Spec §7.3, §10; `guardian.ts` floor | The Settings validator accepts any `next`, so other tooling can lower `cancel_before`. Unpruned cancelled entries then become executable at once | Unit shape: `cancel_before` 2_000 then 900 | Document; optional expiry window for Ready entries | Acknowledged (SECURITY.md) |
| BRK-AUD-30 | `read.ts` `entryStatus`, `events.ts` | An entry shows "ready" while the vault is frozen, underfunded or has a pending cancel. There are no events for Settings Members or Guard proposals | `deriveVaultView` with a frozen guard | Add a `blocked` reason and proposal events | Open |
| BRK-AUD-31 | `off-chain/src/node.ts` `loadEnv` | With `override: false`, keys in the committed `../.env` win over `.env.local`, mnemonics included | `PROVIDER_URL` in both files | Load `.env.local` first, or allowlist the keys read from `../.env`; refuse secrets in tracked files | Open |
| BRK-AUD-32 | `state.test.ts`, `builders.test.ts` | Mutants of the Execute charge `outflow - amount` and of the Instant `amount <= 0` guard survive | Off-chain mutants survive | Add `outflow: amount + 7n` and `amount: 0n` cases | Open |
| BRK-AUD-33 | Spec §5.2 G3; `policy.ak` | The spec says `outflow >= 0` is checked explicitly. It is only implied by `instant >= 0` and Execute (5); the behaviour is equivalent | `grep "outflow >= 0"` finds no code | Align code or spec | Open |
| BRK-AUD-34 | Spec §9; `run.ts` `executeWithdrawal` | The rule "never select inputs at a Script recipient's credential" has no code. It holds by construction for key payers, and since BRK-AUD-14 no Script recipient can be queued | No `canSelect` in `executeWithdrawal` | Reword §9 or add the filter | Open |
| BRK-AUD-35 | `queue.ak` `withdrawals_own` | The `payment_credential == wallet` part is redundant with NFT uniqueness and untested | Mutant survives | Add a test or document as defence in depth | Open |
| BRK-AUD-36 | `policy.test.ak`, `adversarial.test.ak` | G5 is tested only with `RegisterCredential`. Treasury donations, proposals, and DRep and pool registrations are untested, although the behaviour is correct | Repro `zz_r2chk_g5` | Add `t7_*` fail tests | Open |
| BRK-AUD-37 | Design doc, checklist row "Evaluation order" | The question is truncated and the expected answer is empty | Design doc line 661 | Complete the row (section 3 of this report has the completed wording) | Open (design doc outside the repo) |
| BRK-AUD-38 | `off-chain/Justfile` deposit, instant, queue, execute | `{{recipient}}` and `{{amount}}` are interpolated into `sh` unquoted, so a pasted `$(...)` runs on the machine that holds the keys | `just instant 'addr_test1x$(touch /tmp/pwned)' 1` | Quote, or use positional arguments | Open |

## 5. Refuted findings

| Claim | Claimed severity | Votes | Why refuted |
|---|---|---:|---|
| Execute does not restrict foreign script spend inputs, so one recipient output also satisfies another contract | Low | 0/3 | No fund impact for Brankas: the vault's outflow and the recipient's net gain are both still enforced. Any sharing is the foreign contract's own double-satisfaction problem |
| `cancelAll` fixes `cancel_before` from a pre-Propose snapshot, missing entries queued before the Apply | Medium | 0/3 | The §7.3 rule takes `max(now, max created_at) + 1`. Entries queued later have `created_at` past that floor and are a new event the watcher reports |
| Unfreeze does not check for live hostile entries or an unrotated owner | Low | 0/3 | Unfreeze is the guardian's decision by design, and only the guardian can do it |
| `cancel-all` checks the queue only before Propose, then prints Done | Medium | 1/3 | Same reasoning as the second row; the remaining gap on a Propose retry is noted under BRK-AUD-06/11 |
| The deployment file is only checked for internal consistency; `deposit` pays the vault it names | Low | 1/3 | `verifiedVault` (pre-audit fix SEC-03) re-derives every script, address and hash from the record and the bundled blueprint; the operator chooses the file |

## 6. Pre-audit fixes

The review phases before this audit found these, and the audited commits already fix them.

| ID | Title | Severity | Fixed in | Tests |
|---|---|---|---|---|
| BRK-SEC-01 | Execute counted a re-created recipient UTxO, so the vault's payout could go to the attacker | High | `b3f2b8d` (Execute measures the recipient's net gain, S4) | `brk_sec_01_*` |
| BRK-SEC-02 | Anyone could block every vault Spend by depositing about 35 to 50 dust tokens | Medium | `b3f2b8d` (depositor `asset_deposit_allow_list` with `allowed = []`, S5) | `brk_sec_02_*` |
| BRK-SEC-03 | Queue accepted recipient addresses of any size and shape | Low | `b3f2b8d` (`recipient_well_formed`, S3) | `brk_sec_03_*` |
| F1 | A Queue entry below the payout min-UTxO could never be executed by the builder | Low | `baa38bf` (the payer tops the payout up; the vault pays exactly the amount) | builders.test "(F1)" |
| F2 | Spend pre-checks missed the continuation and min-UTxO rules, surfacing raw evaluator errors | Low | `baa38bf` (`checkRecipient` on every payout, min-UTxO pre-check) | builders.test |
| F3 | Execute's lower bound was `now - skew`, so an entry shown as "ready" threw `NOT_RELEASED` | Low | `baa38bf` (`spendLowerBound`) | e2e step 4 |
| F4 | The default signer was the deploy-time owner, so owner actions broke after `rotateMembers` | Low | `baa38bf` (`spendSigners` from Settings Members `current`) | e2e step 7 |
| SEC-01 | Deploy accepted the same key as owner and guardian/admin | Low | `baa38bf` (`PARAMS_INVALID` before the seeds transaction) | scripts.test, run.test |
| SEC-02 | Guardian Apply re-read Settings Guard without confirming it was the Propose output | Low | `baa38bf` (`settingsAfter`) | guardian/run tests |
| SEC-03 | The deployment file was never cross-checked against the derived scripts or the blueprint | Low | `baa38bf` (`verifiedVault`, `DEPLOYMENT_INVALID`) | deployment.test |

## 7. Property tests (`just pbt`, 1,000 samples)

After fixes: exit 0, **4,201 checks** (201 unit tests plus 4 properties x 1,000), 0 errors, 0 warnings, seed 536486649. Label coverage: 4 labelled properties OK (minimum share 2%). At `baa38bf` the same run gave 4,181 checks (181 unit tests), 0 errors, seed 4171172882.

| Module | Tests (after fixes) | Passed | Tests at `baa38bf` |
|---|---:|---:|---:|
| brankas/adversarial.test | 46 | 46 | 42 |
| brankas/guard.test | 7 | 7 | 7 |
| brankas/period.test | 25 | 25 | 25 |
| brankas/policy.test | 48 | 48 | 38 |
| brankas/properties.test | 4 | 4 | 4 |
| brankas/queue.test | 58 | 58 | 56 |
| brankas/types.test | 6 | 6 | 6 |
| brankas/wrappers.test | 11 | 11 | 7 |
| **Total** | **205** | **205** | **185** |

| Property | Iterations | accepted | rejected | (`baa38bf`: accepted / rejected) |
|---|---:|---:|---:|---|
| prop_b1_instant_never_exceeds_cap | 1,000 | 417 | 583 | 435 / 565 |
| prop_b2_execute_before_release_rejected | 1,000 | 531 | 469 | 523 / 477 |
| prop_b4_cancelled_never_executes | 1,000 | 455 | 545 | 468 / 532 |
| prop_b8_state_transition_only_by_action | 1,000 | 573 | 427 | 591 / 409 |

Final `just test` after fixes: `aiken fmt --check` clean. Aiken: 601 checks at the default 100 samples, 0 errors. Off-chain: 203 tests passed, including the 7 devnet end-to-end steps.

## 8. Execution budget

### On-chain baselines (`just budget`, after fixes)

These are the script-only ex-units of each honest `control_*` transaction. They count only the measured script; the smart wallet, `fee_cap` and Settings run on top of it. Limits per transaction: 14,000,000 mem and 10,000,000,000 cpu.

| test | mem | cpu | mem % | cpu % |
|---|---:|---:|---:|---:|
| control_instant_at_cap | 1,979,173 | 635,275,213 | 14.1% | 6.4% |
| control_queue | 2,023,158 | 647,917,825 | 14.5% | 6.5% |
| control_execute_at_release | 2,241,744 | 723,043,025 | 16.0% | 7.2% |
| control_prune | 2,111,180 | 671,528,070 | 15.1% | 6.7% |
| control_core_spend_requires_owner | 378,081 | 110,366,121 | 2.7% | 1.1% |
| control_core_spend_requires_all_spenders | 413,709 | 125,695,358 | 3.0% | 1.3% |
| control_adv_02_second_instant_zero | 1,977,609 | 635,124,806 | 14.1% | 6.4% |
| control_adv_02_next_period_resets | 1,979,073 | 635,259,213 | 14.1% | 6.4% |
| control_adv_16_single_vault_execute | 2,241,544 | 723,011,025 | 16.0% | 7.2% |
| control_adv_17_queue_at_period_end | 2,029,270 | 649,688,693 | 14.5% | 6.5% |
| control_b9_token_kept | 2,170,563 | 691,609,430 | 15.5% | 6.9% |
| control_brk_sec_01_library_wallet_deposit_passes | 522,205 | 157,694,658 | 3.7% | 1.6% |
| control_brk_sec_01_recipient_wallet_receives_amount | 2,680,073 | 873,866,034 | 19.1% | 8.7% |
| control_brk_sec_02_lovelace_deposit | 1,110,487 | 337,074,483 | 7.9% | 3.4% |
| control_brk_aud_01_prune_with_charged_outflow | 2,146,997 | 686,113,007 | 15.3% | 6.9% |
| control_brk_aud_13_brankas_unregistered_at_close | 172,754 | 51,251,072 | 1.2% | 0.5% |
| control_brk_aud_13_freeze_guard_unregistered_at_close | 168,992 | 50,110,124 | 1.2% | 0.5% |

At `baa38bf` the shared rows were identical, except `control_queue` (2,019,293 / 646,585,295) and `control_adv_17_queue_at_period_end` (2,025,405 / 648,356,163). The new key-recipient and amount checks add about 4,000 mem to Queue.

### Devnet end-to-end, whole transaction (after fixes)

From the final `just test` run: the spec §14 scenario, 7 steps, on Yaci DevKit in `yano-only` mode. The mem and steps columns are the whole transaction's ex-units, all scripts included. Rows marked "(bypass)" are attack transactions built with the off-chain pre-check bypassed. The node refused each one, and their ex-units are the budget the builder declared.

| tx | bytes | fee (lovelace) | mem | steps |
|---|---:|---:|---:|---:|
| seeds | 420 | 173,861 | 0 | 0 |
| refScripts1 [settings_members, settings_guard, smart_wallet, fee_cap] | 13,338 | 742,253 | 0 | 0 |
| refScripts2 [asset_allow_list, asset_deposit_allow_list, freeze_guard, brankas_policy] | 13,809 | 762,977 | 0 | 0 |
| launchMembers | 3,253 | 308,277 | 115,919 | 42,645,299 |
| launchGuard | 3,221 | 306,869 | 115,919 | 42,645,299 |
| mint | 1,275 | 627,029 | 1,235,483 | 393,969,359 |
| deposit | 816 | 405,624 | 1,073,863 | 341,911,956 |
| instant | 1,268 | 685,880 | 2,284,965 | 773,553,935 |
| queue | 1,399 | 693,512 | 2,317,879 | 773,119,794 |
| execute before release (bypass) | 1,270 | 703,799 | 2,503,870 | 845,674,904 |
| execute | 1,270 | 703,799 | 2,503,870 | 845,674,904 |
| queue | 1,399 | 693,512 | 2,317,879 | 773,119,794 |
| cancelAll:propose | 3,250 | 309,421 | 129,219 | 49,705,558 |
| cancelAll:apply | 3,227 | 306,950 | 112,288 | 43,021,334 |
| execute after cancel (bypass) | 1,270 | 703,799 | 2,503,870 | 845,674,904 |
| prune | 1,203 | 680,677 | 2,269,387 | 753,520,103 |
| freeze:propose | 3,258 | 309,773 | 129,219 | 49,705,558 |
| freeze:apply | 3,227 | 306,950 | 112,288 | 43,021,334 |
| instant while frozen (bypass) | 1,268 | 683,370 | 2,259,607 | 759,029,014 |
| queue while frozen (bypass) | 1,395 | 693,211 | 2,316,419 | 772,559,657 |
| prune while frozen (bypass) | 1,199 | 677,253 | 2,229,441 | 740,434,166 |
| unfreeze:propose | 3,258 | 309,773 | 129,219 | 49,705,558 |
| unfreeze:apply | 3,227 | 306,950 | 112,288 | 43,021,334 |
| instant | 1,268 | 692,571 | 2,368,067 | 799,846,110 |
| rotateMembers:propose | 3,302 | 312,151 | 133,113 | 52,719,499 |
| rotateMembers:apply | 3,250 | 307,978 | 112,288 | 43,239,566 |
| spend with the rotated-out key (bypass) | 1,268 | 687,972 | 2,312,897 | 780,213,837 |
| spend with an outside key (bypass) | 1,264 | 690,306 | 2,338,255 | 794,738,758 |
| instant | 1,264 | 687,796 | 2,312,897 | 780,213,837 |

The heaviest vault action is Execute: 2,503,870 mem (17.9% of 14M), 845,674,904 steps (8.5% of 10G) and 1,270 bytes (7.8% of 16,384). The largest transactions are the two reference-script publications (13,809 bytes, 84% of the size limit), which run no script. No action is near a limit, so step 6 produces no budget finding. Two caveats:
- These runs use a short queue, at most one entry.
- Before the BRK-AUD-02/05 fix, a bloated `amount` could push a Spend's size (not its ex-units) toward the limit.

## 9. Reproduce

```
export PATH="$HOME/.aiken/bin:$HOME/.cargo/bin:$PATH"
cd brankas
git rev-parse HEAD
just test     # Aiken checks, off-chain unit tests, devnet end-to-end
just pbt      # 1,000 samples per property, writes on-chain/build/test-report.json
just budget   # control_* ex-units, writes on-chain/build/budget-report.json
```

The throwaway audit tests named in the reproduction columns (`audit_*`, `zz_*`, `owneraudit_*`) were run on scratch copies and then deleted. The regression tests kept in the repo are the `brk_aud_NN_*` tests above.
