# Brankas — Specification

> **Status: Draft (hackathon MVP)** · Scripts: `brankas_policy`, `freeze_guard`, plus six
> `contracts-library-aiken` v0.2.0 components used as-is. This document defines *what* the
> protocol does. It is the source of truth for `on-chain/` and `off-chain/`: if the code and
> this document disagree, this document wins, and a change starts here. It is the English,
> tightened form of the team's design doc ("SOT Brankas"), with the amendments of §15 applied.
> The library's own specs (`docs/smart-wallet/spec.md`, `docs/settings/spec.md`) still hold;
> their invariants I1 to I10 are not repeated here.

## Rule index

Code and tests cite rules as `spec §N.M <rule>`, for example `// spec §5.5 Execute (4)`.

| Rule ID | Topic | Section |
|---|---|---|
| — | Scripts, parameters, deploy order | §4.1 |
| — | Data types and encodings | §4.2, §4.3 |
| — | Default and devnet parameters | §4.5 |
| Publish | `brankas_policy` registration | §5.1 |
| G1 | Finite range inside one period | §5.2 |
| G2 | Old/new state from the NFT-bearing wallet UTxO | §5.2 |
| G3 | Outflow at the vault's NFT UTxO | §5.2 |
| G4 | Not frozen | §5.2 |
| G5 | No hidden outflows | §5.2 |
| G6 | Period roll-over and instant cap | §5.2 |
| Instant | Plain capped withdrawal | §5.3 |
| Queue | Add a delayed entry | §5.4 |
| Execute | Pay out one released entry | §5.5 |
| Prune | Drop cancelled entries | §5.6 |
| FG1 to FG3 | `freeze_guard` | §6 |
| — | Guardian operations, cancel rule, reaction time | §7 |
| — | User actions | §9 |
| — | Queue entry lifecycle | §10 |
| B1 to B10 | Invariants | §11 |
| T1 to T20 | Threat model | §12 |
| — | Trust assumptions | §13 |
| ADV-01 to ADV-17 | Required tests | §14 |
| A1 to A10, S1 to S5, BRK-AUD-01 to 17 | Amendments to the design doc and audit fixes | §15 |

## 1. Summary

Brankas is a Cardano vault in which a leaked owner key does not mean an emptied balance.
Small withdrawals go out at once, up to a cap per period. Large withdrawals enter a delayed
queue that a guardian can cancel. The guardian can also freeze the vault, and can replace the
owner key after a delay.

Brankas is built on ContractsLibrary v0.2.0. The library already provides an M-of-N smart
wallet, a settings instance with a propose-then-apply delay, and ready-made withdrawal scripts
(`fee_cap`, `asset_allow_list`, `lovelace_spending_period_limit`, ...). Brankas does not rewrite
any of them. It adds:

1. **`brankas_policy`**: a stateful withdraw-0 spender script that keeps the per-period
   spending counter and the queue of large withdrawals in the vault's own datum. Queued funds
   stay in the vault until the delay has passed and the owner runs Execute.
2. **Settings Guard**: a library `settings` instance owned by the guardian whose value is
   `GuardState { frozen, cancel_before }`. One change to `cancel_before` cancels every queue
   entry created before it.
3. **`freeze_guard`**: a small stateless spender script that rejects every Spend while the
   Settings Guard says `frozen`. It is written as a reference validator so it can be proposed
   to the library.

## 2. Scope

**MVP.** Create vault, Deposit, Instant, Queue, Execute, Prune, Cancel, Freeze, Unfreeze. Only
lovelace is rate-limited and only lovelace can be deposited: native tokens can neither leave
(`asset_allow_list`) nor enter (`asset_deposit_allow_list`), both with an empty list (B9, S5). One owner (`threshold = 1`) and one guardian key. Yaci devnet for end-to-end tests,
preprod for the deployed demo.

**Out of scope (roadmap).** Guardian multisig; owner-key rotation from the UI (it already works
on-chain through Settings Members, §7.5); per-period caps for native tokens; an unfreeze delay
longer than the freeze delay; notifications; a paid keeper service; native-token deposits.

## 3. Roles and terms

### 3.1 Roles

The names in the "In code" column are used verbatim in code, tests and UI.

| Role | In code | Who | Can | Cannot |
|---|---|---|---|---|
| Owner | `owner` (a `members` entry in Settings Members) | The user's everyday key | Spend within the per-period cap; create queue entries; Execute after the delay; Prune cancelled entries | Change vault policy; shorten the delay; withdraw while frozen or after cancellation |
| Guardian | `guardian` | A separate key: hardware wallet, team mate, or service | Freeze, Unfreeze, cancel the queue through `cancel_before`; propose and apply a new `members` set after `recovery_delay` | Spend from the vault directly. It is **not** a limited role: it can install its own key as `members` after `recovery_delay` (no owner veto), freeze for ever, or Close either Settings instance, which stops every vault Spend; in the MVP it is also the admin (T11, T19, T20) |
| Admin | `admin` (smart wallet parameter) | Same key as the guardian in the MVP | `Mint`, `UpdatePermissions`, `Close` | Ordinary Spend. `Close` can send all funds anywhere, so the admin must be a cold key |
| Watcher | `watcher` | Backend loop and guardian page | Read the queue and raise alerts for unknown recipients | Change anything on-chain |

### 3.2 Terms

| Term | Meaning |
|---|---|
| Vault | One smart wallet UTxO carrying the wallet NFT. Identity = smart wallet policy + token name. |
| Settings Members | A `settings` instance whose `current` is `WalletConfig { members, threshold }`. The vault reads it as a reference input for its M-of-N floor. |
| Settings Guard | A `settings` instance whose `current` is `GuardState { frozen, cancel_before }`. `freeze_guard` and `brankas_policy` read it as a reference input. |
| Outflow | Lovelace leaving the vault's NFT-bearing UTxO in a transaction (G3). |
| Instant charge | The part of the outflow charged against `max_instant` for the current period (G6). |
| Queue entry | A `Pending` element of the `brankas_policy` state: recipient, amount, creation time, release time. Its funds stay in the vault until Execute. |
| Period | A `[start, end)` time bucket at a fixed multiple of `interval` ms, exactly as in the library's `lovelace_spending_period_limit`. |
| Delay (`delay`) | Minimum time between an entry's creation and its Execute. |
| Frozen | `GuardState.frozen == True`. Every Spend is rejected, Execute and Prune included. Deposits still work. |
| Cancelled | An entry with `created_at < GuardState.cancel_before`. It can never be executed and may be removed by Prune. |
| Withdraw-0 | A staking script invoked by a zero-amount reward withdrawal so its logic validates the transaction. |

## 4. Scripts, types and parameters

### 4.1 Scripts and deploy order

A vault is eight on-chain scripts: six used as-is from the library, two new. The table order
is the deploy order, because later script hashes depend on earlier ones.

| # | Script | Origin | Parameters | Role |
|---|---|---|---|---|
| 1 | Settings Members | `settings` (library, **untyped**, §7.1) | `seed_utxo`, `propose_auth = guardian`, `apply_auth = guardian`, `apply_delay = recovery_delay`, token name | Holds `WalletConfig { members, threshold }` |
| 2 | Settings Guard | `settings` (library, **untyped**, §7.1) | `seed_utxo`, `propose_auth = guardian`, `apply_auth = guardian`, `apply_delay = guard_delay`, token name | Holds `GuardState { frozen, cancel_before }` |
| 3 | Vault | `smart_wallet` (library) | `seed_utxo`, Settings Members policy and token name, `wallet_token_name`, `admin` | M-of-N floor; invokes the spender scripts |
| 4 | `fee_cap` | library | `wallet`, `wallet_token_name`, `max_fee` | Caps the fee (T8) |
| 5 | `asset_allow_list` | library | `wallet`, `wallet_token_name`, `allowed = []` | No native token can leave on Spend (B9) |
| 6 | `asset_deposit_allow_list` | library (depositor) | `wallet`, `wallet_token_name`, `allowed = []` | No native token can enter on Deposit (B9, S5) |
| 7 | `freeze_guard` | **new** (§6) | `wallet`, `wallet_token_name`, `guard_policy`, `guard_token` | Rejects Spend while frozen |
| 8 | `brankas_policy` | **new** (§5) | `wallet`, `wallet_token_name`, `guard_policy`, `guard_token`, `interval`, `max_instant`, `delay`, `max_pending` | Per-period cap and queue |

`wallet` is `Script(vault_hash)`. There is no dependency cycle: the vault hash depends on
Settings Members and `admin`, not on the spender scripts, which live in the datum.

The vault's `Mint` publishes scripts 4 to 8 (one `RegisterCredential` and its `Publish`
redeemer each, one stake deposit each), signed by the admin. Script 6 is published with role
`Depositor`, the others with role `Spender`. Each Settings instance is
launched by its `apply_auth` (the guardian).

### 4.2 Data types

```aiken
pub type GuardState {
  frozen: Bool,
  cancel_before: Int,  // POSIX ms. An entry with created_at < cancel_before is cancelled
}

pub type Pending {
  id: Int,
  recipient: Address,
  amount: Lovelace,      // > 0
  created_at: Int,       // upper bound of the Queue transaction
  release_after: Int,    // created_at + delay
}

pub type BrankasState {
  period: Int,           // end of the charged period, 0 = none yet
  acc_spend: Int,        // instant lovelace charged in that period
  pending: List<Pending>,
  next_id: Int,
}

pub type BrankasAction {
  Instant
  Queue { recipient: Address, amount: Lovelace }
  Execute { id: Int }
  Prune
}
```

`BrankasState` is the `Data` of the `brankas_policy` entry in the vault's
`WalletDatum.spenders`. `BrankasAction` is the redeemer of the `brankas_policy` `withdraw`
handler. The smart wallet never reads spender redeemers, so there is no conflict.

### 4.3 Data encodings

Off-chain encoders (`off-chain/src/datum.ts`) mirror these exactly.

| Type | Encoding |
|---|---|
| `Bool` | `False = Constr0[]`, `True = Constr1[]` |
| `GuardState` | `Constr0[frozen, cancel_before]` |
| `Pending` | `Constr0[id, address, amount, created_at, release_after]` (address via `addressToData`) |
| `BrankasState` | `Constr0[period, acc_spend, List<Pending>, next_id]` |
| `BrankasAction` | `Instant = Constr0[]`, `Queue = Constr1[address, amount]`, `Execute = Constr2[id]`, `Prune = Constr3[]` |

`Instant = Constr0[]` is the same redeemer the library's `invokeWithdrawalScript` hard-codes,
so an Instant can be built with the library's `walletSpendParts`.

### 4.4 Initial vault datum

At `Mint` the vault's `spenders` map holds exactly four entries and `depositors` exactly one:

| Map | Key | Initial `Data` |
|---|---|---|
| `spenders` | `fee_cap` | `0` |
| `spenders` | `asset_allow_list` | `0` |
| `spenders` | `freeze_guard` | `0` |
| `spenders` | `brankas_policy` | `Constr0[0, 0, [], 0]` |
| `depositors` | `asset_deposit_allow_list` | `0` |

Deposits stay permissionless (the depositor script needs no signature) but carry lovelace only
(S5). An empty `depositors` map would let anyone add native tokens to the vault UTxO; every
Spend must then carry them all (B9), and its cost grows with their number until it no longer
fits the transaction budget (§13).

### 4.5 Parameters

| Parameter | Preprod demo | Devnet (e2e) | Suggested production |
|---|---|---|---|
| `interval` | 3 600 000 ms (1 h) | 300 000 ms (5 min) | 86 400 000 ms (1 day) |
| `max_instant` | 50 ADA | 50 ADA | 500 ADA |
| `delay` | 600 000 ms (10 min) | 60 000 ms (1 min) | 86 400 000 ms (24 h) |
| `max_pending` | 5 | 5 | 8 |
| `guard_delay` | 0 ms | 0 ms | 0 ms |
| guardian propose TTL (off-chain, from now) | 120 000 ms | 20 000 ms | 120 000 ms |
| `recovery_delay` | 600 000 ms | 600 000 ms | 172 800 000 ms (48 h) |
| `max_fee` | 2 ADA | 2 ADA | 2 ADA |

Every deployment must satisfy the reaction-time rule of §7.4:
`propose_ttl + guard_delay + Apply inclusion < delay`, checked off-chain with 30 000 ms for
Apply inclusion (`APPLY_MARGIN_MS`). On preprod and mainnet a block comes every 20 s on
average, so a 20 s Propose window expires unincluded about half the time; 120 s leaves about
0.3% (BRK-AUD-06). The devnet makes a block every second or so and keeps 20 s.

### 4.6 Transaction size and reference scripts

A Spend carries the vault script and four spender scripts. Inline witnesses can approach the
16 KB transaction limit, so deploy publishes one reference-script UTxO per script and every
builder spends through those references. `just budget` records execution units **and**
transaction size per action.

The reference-script outputs sit at the address of the native script `sig(guardian)` (M1), not
at the guardian's wallet address, so no wallet's coin selection spends them by accident. Their
min-UTxO deposit (about 117 ADA for the eight scripts) is not burnt: once the vault is retired,
the guardian reclaims it with `reclaim-refs`, which refuses while the vault holds more than
it started with (10 ADA) or any queue entry. The lock itself does not check this: reclaiming a live vault stops
every builder until someone publishes the scripts again; the bytes are public, so the owner can.

## 5. `brankas_policy`

A stateful, wallet-parameterized withdraw-0 spender script with two handlers: `publish` and
`withdraw`. Any other purpose fails.

### 5.1 Publish

Uses the library's `withdrawal.reference_publish` with role `Spender`.

1. **Register.** The initial `Data` (read from the NFT-bearing wallet **output**) must cast to
   `BrankasState` and equal `BrankasState { period: 0, acc_spend: 0, pending: [], next_id: 0 }`.
   The parameters must be valid: `interval > 0`, `max_instant >= 0`, `delay > 0`,
   `0 < max_pending <= 8`.
2. **Unregister.** Allowed only when the script is leaving the wallet: listed in the
   NFT-bearing wallet input and not in the wallet output (admin `UpdatePermissions` or
   `Close`). Stricter than the library's `reference_publish`, which also accepts a
   re-registration in the same transaction; a witness-free legacy registration satisfies that
   inside any unsigned `Deposit` (T10, BRK-AUD-13). The same applies to `freeze_guard` (FG1).
3. Any other certificate fails.

### 5.2 Withdraw: rules for every action

Each rule holds for every `BrankasAction`. The parameter checks of §5.1 are re-checked, as in
the library.

- **G1 — One finite period.** Both validity bounds are `Finite` (`lower`, `upper`). The whole
  range lies in one period: with `period = (lower / interval + 1) * interval`,
  `upper < period` when the upper bound is inclusive, else `upper <= period`. `period > 0`.
- **G2 — State from the vault UTxO.** `current` is read with
  `withdrawal.own_withdrawal_data_in` (NFT-bearing wallet **input**) and `next` with
  `withdrawal.own_withdrawal_data` (NFT-bearing wallet **output**). Both are cast with
  `expect s: BrankasState = data`; a missing UTxO, datum or key fails.
- **G3 — Outflow.** `outflow = lovelace_of(sum_at_credential(input outputs, wallet,
  wallet_token_name)) - lovelace_of(sum_at_credential(outputs, wallet, wallet_token_name))`,
  using the library's pub `checks.sum_at_credential`, which counts only NFT-bearing UTxOs at
  `wallet`. `outflow >= 0` is checked explicitly before use (the core's subset continuation
  already implies it). The fee is part of the outflow **only when the vault funds it**; when an
  external payer funds it (Mesh `TxBuilder` with a `payer`), it is not. Fee burning is bounded
  by `fee_cap` (T8), not by this rule.
- **G4 — Not frozen.** `GuardState` is read from the reference inputs with
  `settings/utils.get_settings_datum(tx, guard_policy, guard_token)` (strict NFT match) and
  cast with `expect g: GuardState = datum.current`. If `g.frozen`, reject. A malformed value
  fails the cast, so every Spend is rejected (fails closed, §7.1).
- **G5 — No hidden outflows.** `hidden_outflow_logic.no_hidden_outflows(tx)`: no proposal
  procedures, no treasury donation, no deposit-taking certificate.
- **G6 — Period and instant cap.** Each action defines its instant charge `c >= 0`. Exactly as
  `lovelace_spending_period_limit_logic.ak:84-110`:
  - `period >= current.period` (a past period is rejected);
  - if `current.period == period`: `current.acc_spend + c <= max_instant` and
    `next.acc_spend == current.acc_spend + c`;
  - otherwise (roll-over): `c <= max_instant` and `next.acc_spend == c`;
  - `next.period == period`.

One transaction runs one action per vault: the ledger allows one withdrawal per reward account.

### 5.3 Instant

| | |
|---|---|
| **Charge** | `c = outflow` |
| **Extra conditions** | none |
| **State change** | `period`, `acc_spend` per G6. `next.pending == current.pending`, `next.next_id == current.next_id` |

### 5.4 Queue

| | |
|---|---|
| **Charge** | `c = outflow` (normally the fee when the vault pays it, otherwise 0) |
| **State change** | `period`, `acc_spend` per G6. `next.pending == current.pending ++ [entry]` with `entry = Pending { id: current.next_id, recipient, amount, created_at: upper, release_after: upper + delay }`. `next.next_id == current.next_id + 1` |

Conditions:

1. `0 < amount <= 45 000 000 000 000 000` (the total lovelace supply). No entry can pay more,
   and an unbounded integer could bloat the datum by kilobytes (BRK-AUD-02, BRK-AUD-05).
2. `recipient.payment_credential` is a `VerificationKey` (BRK-AUD-14). Funds at a script
   address belong to whoever its datum names, and Execute (4) fixes only the address, so the
   Execute builder would choose the beneficiary of a payment the guardian approved. This also
   excludes the vault's own credential (S1, §15), whose continuation output would count as
   the payout in Execute. Instant may still pay a script.
3. `recipient` is well formed (S3): its payment credential hash is 28 bytes, and its stake
   credential is `None` or `Inline` with a 28-byte hash (`Pointer` is rejected). With (1),
   every field the owner chooses (`recipient`, `amount`) is size-bounded and the others come
   from the transaction, so `max_pending` bounds the datum (T6).
4. `length(next.pending) <= max_pending`.
5. The new entry equals `entry` above field by field; the existing entries are unchanged and in
   order.

`created_at` is the **upper** bound: the latest time the transaction can be included. Under G1
it can lie up to one `interval` after the real time. The guardian's cancel rule (§7.3) accounts
for this.

### 5.5 Execute

| | |
|---|---|
| **Charge** | `c = outflow - amount` |
| **State change** | `period`, `acc_spend` per G6. `next.pending` = `current.pending` without the entry with `id`, others unchanged and in order. `next.next_id == current.next_id` |

Conditions:

1. An entry with `id` exists in `current.pending` (ids are unique: `next_id` only grows).
2. `lower >= entry.release_after` (the earliest possible inclusion is after release).
3. `entry.created_at >= GuardState.cancel_before` (not cancelled).
4. **Net to the recipient** (S4): the sum of lovelace over outputs whose address equals
   `entry.recipient`, minus the lovelace of every input whose payment credential equals the
   recipient's, is `>= amount`. The subtraction applies when that credential is a `Script`: a
   UTxO at a script anyone can spend (for example another vault, re-created through its
   permissionless `Deposit`) must not count as the payout. A `VerificationKey` recipient's UTxOs
   can only be spent with its own signature, so nothing is subtracted and the recipient may fund
   the fee from its own wallet. Since Queue (2) admits key recipients only, the `Script` case
   is defence in depth.
5. `outflow >= amount` (A3): the vault itself funds the payout. A recipient funded from other
   inputs does not satisfy Execute. The instant part `outflow - amount` is therefore `>= 0`
   and is charged under `max_instant`.
6. **Own scripts only** (A2): every withdrawal in the transaction whose credential is a
   `Script` must be a key of this vault's `WalletDatum.spenders`, read from the NFT-bearing
   wallet input. Key-hash withdrawals are allowed. This stops a second vault's Execute in the
   same transaction from claiming the same recipient output.

One entry per transaction: the redeemer names a single `id` (B7).

### 5.6 Prune

| | |
|---|---|
| **Charge** | `c = outflow` |
| **State change** | `period`, `acc_spend` per G6. `next.pending` is `current.pending` with exactly the cancelled entries removed; `next.next_id == current.next_id` |

Condition (S2): `next.pending == filter(current.pending, e.created_at >= GuardState.cancel_before)`.
Every cancelled entry is removed, every other entry is kept unchanged field by field and in
order. The builder computes the same filter from the Settings Guard it references, so a Prune
can always be built.

## 6. `freeze_guard`

A stateless withdraw-0 spender script, parameterized by `wallet`, `wallet_token_name`,
`guard_policy`, `guard_token`. It is independent of Brankas so any smart wallet can use it.

- **FG1 — Publish.** `withdrawal.reference_publish` with role `Spender` and
  `withdrawal.stateless_data_valid`: the registered `Data` is `0`. Unregistration only when
  the script leaves the wallet, as §5.1 (2).
- **FG2 — Withdraw.** `withdrawal.reference_withdraw` with role `Spender`: its `Data` stays `0`
  across the Spend.
- **FG3 — Not frozen.** `GuardState` read as in G4 has `frozen == False`. A malformed value
  fails closed.

Any other purpose fails. `brankas_policy` repeats the frozen check (G4), so freezing holds even
if `freeze_guard` were removed by `UpdatePermissions`.

## 7. Guard state and guardian operations

The guardian never touches the vault. Every guardian action is a Propose then an Apply on a
Settings instance; the new value takes effect for the next vault Spend, because both scripts
read Settings Guard as a reference input.

### 7.1 Untyped settings, fail closed

Settings Members and Settings Guard use the **untyped** library `settings` validator (meshjs
`settingsScript`), never `settingsTypedScript`: the typed variant only admits single-field
constructors, and `WalletConfig` has two fields. The untyped validator accepts any `current`.
Brankas reads it with a typed cast, so a malformed `GuardState` fails the cast and every Spend
is rejected until the guardian applies a valid value.

### 7.2 Freeze and Unfreeze

Freeze applies `GuardState { frozen: True, cancel_before }`; Unfreeze applies
`GuardState { frozen: False, cancel_before }`. Both keep `cancel_before` unchanged.

### 7.3 Cancel

`cancelAll` applies a new `cancel_before`:

```
cancel_before' = max(now, max { e.created_at | e in pending }) + 1
```

`now` alone is not enough: Queue stores `created_at = upper`, which can be up to one
`interval` in the future (§5.4), so an entry queued just now may carry `created_at > now` and
would survive `cancel_before = now`. ADV-17 demonstrates this. Off-chain tooling must also keep
`cancel_before` non-decreasing: lowering it would make cancelled entries executable again. Both
rules are off-chain; the untyped settings validator does not enforce them.

A `cancel_before` in the future also cancels entries queued before that time. The owner
re-queues after it.

### 7.4 Reaction time

The guardian's worst-case time to cancel or freeze is

```
reaction = propose_ttl + guard_delay + Apply inclusion
```

because Settings Propose sets `next_apply >= upper + apply_delay`, and Apply needs
`lower >= next_apply`. Every deployment requires `reaction < delay`, counted from the moment the
watcher reports the entry. Devnet: `20 s + 0 + inclusion < 60 s`.

Off-chain, the Propose is valid from 5 s before now (clock skew) until `propose_ttl` after now.
If its output has not appeared 30 s after that upper bound, it expired unincluded and is built
and sent again, up to four times; each such retry adds `propose_ttl + 30 s`. The vault
parameters are refused unless `propose_ttl + guard_delay + 30 000 ms < delay` (§4.5,
BRK-AUD-06, BRK-AUD-11, BRK-AUD-16).

### 7.5 Member rotation

The guardian proposes a new `WalletConfig` on Settings Members and applies it after
`recovery_delay`. From then on the vault's M-of-N floor uses the new members (T13).

## 8. Why the queue lives in the datum

An earlier design moved queued funds into a separate queue-validator UTxO. It was rejected
because of one attack: the owner key could fund the queue output from its own money in the same
transaction, so vault funds left as an uncapped instant withdrawal. With the queue in the vault
datum, queued funds never leave the vault before the delay, and `outflow` only measures the
NFT-bearing vault UTxO, which cannot be forged (T4).

## 9. User actions

| Product action | Vault redeemer | `brankas_policy` redeemer | Signed by | Reference inputs |
|---|---|---|---|---|
| Create vault | `Mint` | `publish` for all four spenders and the depositor | admin | none |
| Deposit (lovelace only) | `Deposit` | does not run (`asset_deposit_allow_list` runs) | anyone | none |
| Small withdrawal | `Spend` | `Instant` | owner | Members, Guard |
| Request large withdrawal | `Spend` | `Queue` | owner | Members, Guard |
| Release large withdrawal | `Spend` | `Execute` | owner | Members, Guard |
| Clear cancelled entries | `Spend` | `Prune` | owner | Members, Guard |
| Freeze, Unfreeze, Cancel | vault untouched | does not run | guardian (Propose then Apply on Settings Guard) | none |
| Replace owner key | vault untouched | does not run | guardian (Propose then Apply on Settings Members) | none |
| Change policy | `UpdatePermissions` | `publish` for each new script | admin | none |

Every vault Spend also invokes `fee_cap`, `asset_allow_list` and `freeze_guard`. Each
withdraw-0 withdraws the account's whole reward balance, read from the provider: the ledger
takes only the whole balance, and a third party can credit one (T18, BRK-AUD-15). An owner
action whose vault UTxO was spent first (for example by a third party's Deposit, T16) is
fetched, built and sent again, up to three tries. Deploy checks that no withdraw-0 credential
is registered before it submits the Mint (T17). Off-chain builders set both validity bounds explicitly and round them to slot boundaries before computing
`created_at`, `period` and `release_after`, since the chain sees slot-aligned bounds.
"Owner" in this table means the keys in Settings Members `current`, so builders take their
default signers from it, not from the deploy-time owner. When a payout (Instant, or Execute
of an entry) is under the min UTxO of its output, the payer tops that output up; the vault
outflow stays the amount, so Instant charges and Execute (4)/(5) are unchanged. A Spend
whose continuation would fall under its own min UTxO is refused off-chain, since a Spend
cannot add lovelace to the vault.

## 10. Queue entry lifecycle

An entry has exactly two endings: paid to the recipient fixed at Queue time, or cancelled by the
guardian and then removed with no funds moving. Status is derived, not stored.

| Status | Condition | Leaves by |
|---|---|---|
| Pending | in `pending`, `created_at >= cancel_before`, `now < release_after` | time → Ready; guardian cancel → Cancelled |
| Ready | in `pending`, `created_at >= cancel_before`, `now >= release_after` | owner Execute → Executed; guardian cancel → Cancelled |
| Executed | removed by Execute | terminal |
| Cancelled | in `pending`, `created_at < cancel_before` | owner Prune → Pruned |
| Pruned | removed by Prune | terminal |

```
Queue ──► Pending ──(release_after)──► Ready ──Execute──► Executed
             │                           │
             └──────(cancel_before)──────┴──► Cancelled ──Prune──► Pruned
```

While frozen, nothing leaves Pending or Ready through a transaction (G4), but the status keeps
following time. Cancellation does not touch the vault; Prune only frees `max_pending` slots.
Cancelled is terminal as long as `cancel_before` never decreases (§7.3).

## 11. Invariants

Brankas guarantees one thing: the owner key alone cannot move more than `max_instant` per period
out of the vault, and anything larger gives the guardian `delay` to react.

| ID | Invariant | Enforced by | Required tests |
|---|---|---|---|
| B1 | Instant outflow charged in one period is `<= max_instant` | G1, G3, G6; Execute (5) | `prop_b1_instant_never_exceeds_cap`; unit at the cap and cap + 1; ADV-01 to ADV-04, ADV-13 |
| B2 | Vault lovelace leaves for a queue entry only through Execute at or after `release_after` | Execute (2), (5) | `prop_b2_execute_before_release_rejected`; ADV-05 |
| B3 | `created_at` is the Queue upper bound and `release_after = created_at + delay` | Queue (5) | unit with the upper bound moved earlier and later; ADV-06 |
| B4 | A cancelled entry (`created_at < cancel_before`) is never executed | Execute (3) | `prop_b4_cancelled_never_executes`; ADV-07, ADV-17 |
| B5 | While `frozen`, no Spend passes | FG3, G4 | unit for every action while frozen; ADV-08 |
| B6 | `length(pending) <= max_pending` | Queue (4), Publish (1) | unit at the limit and limit + 1; ADV-09 |
| B7 | Execute raises the recipient's net balance by at least `amount` out of vault funds, one entry per transaction, and no recipient output serves two vaults | Execute (4), (5), (6) | unit with recipient short by 1 lovelace; unit "recipient funded externally"; `brk_sec_01_*` (recipient re-created in the same transaction); ADV-10, ADV-11, ADV-16 |
| B8 | The new state is a legal successor of the old: no entry appears, changes or disappears outside the action's rule | Instant, Queue (5), Execute, Prune (S2) | `prop_b8_state_transition_only_by_action`; ADV-12 |
| B9 | No native token leaves on Spend or enters on Deposit | `asset_allow_list` and `asset_deposit_allow_list`, both with `allowed = []` | unit with a partial token outflow; `brk_sec_02_dust_deposit_rejected` |
| B10 | Only the guardian changes `GuardState` and `members` | library `settings`, `propose_auth = apply_auth = guardian` | devnet: owner Propose is rejected |

## 12. Threat model

| # | Threat | Attacker | Mitigation | MVP status |
|---|---|---|---|---|
| T1 | Owner key leaks; attacker drains the vault | Owner-key holder | Per-period cap (B1), delayed queue (B2, B3), guardian freeze and cancel (B4, B5) | Mitigated. Loss is at most `max_instant` per period until the guardian freezes; around a period boundary two caps can be spent in quick succession |
| T2 | Attacker queues a large withdrawal to itself | Owner-key holder | Watcher alerts; guardian raises `cancel_before` by the §7.3 rule (ADV-17) before `release_after` | Mitigated while the guardian is active and `reaction < delay` (§7.4) |
| T3 | Double satisfaction: one recipient output counted for two entries, or a recipient UTxO spent and re-created in the Execute transaction counted as the payout | Owner or attacker | One entry per Execute (B7, ADV-11); within one transaction every script withdrawal must belong to this vault (Execute (6), ADV-16); the recipient's net gain is measured (Execute (4), S4) | Mitigated |
| T4 | Outside inputs fund outputs to disguise vault outflow | Owner-key holder | `outflow` counts only the NFT-bearing vault UTxO; queue lives in the datum (§8); Execute requires `outflow >= amount`; Queue rejects a recipient at the vault credential (S1) | Mitigated by design (ADV-13, "recipient funded externally") |
| T5 | Validity-range games: backdating to reset the period or to release early | Owner-key holder | G1 (range in one period); `created_at = upper`; Execute uses `lower` | Mitigated, same pattern as the library (ADV-03, ADV-04) |
| T6 | Datum bloat makes the vault unspendable | Owner-key holder | `max_pending <= 8`; each entry's recipient is a well-formed key address and its amount at most the lovelace supply (Queue (1) to (3), S3, BRK-AUD-02); guardian cancel then owner Prune | Mitigated. A full queue blocks new Queue until cancelled; Instant still works |
| T7 | Hidden outflow through certificate deposits, proposals, treasury donations | Owner-key holder | G5 `no_hidden_outflows` | Mitigated (ADV-15) |
| T8 | Inflated fee burns ADA | Owner-key holder | `fee_cap`. The fee counts in the outflow only when the vault funds it (G3), so the cap is the real bound | Mitigated |
| T9 | Fake Settings Guard as reference input | Anyone | Settings located by `has_nft_strict` under the policy fixed in the parameters | Mitigated (ADV-14) |
| T10 | Spender script unregistered out of band, bricking the vault or churning its stake deposit | Anyone | `reference_publish` rejects an unregistration that leaves the script unregistered. `brankas_policy` and `freeze_guard` accept unregistration only when the script leaves the wallet (§5.1 (2)). The library's `fee_cap`, `asset_allow_list` and `asset_deposit_allow_list` still accept an unregister plus witness-free re-register in an unsigned Deposit: the vault keeps working, only the stake deposit changes hands, and only gains anything if `keyDeposit` is lowered | Mitigated for Brankas scripts (BRK-AUD-13); library residual accepted |
| T11 | Guardian or admin key leaks | Guardian-key holder | Outside the MVP guarantee. In the MVP guardian and admin are **one** cold key (§3.1, `admin = guardian`), distinct from the owner key: it can Close the vault and send everything anywhere, or rotate `members` to itself. Roadmap: guardian multisig, separate admin | Trust assumption |
| T12 | Guardian inactive during an attack | Operations | Watcher; long production `delay`; notifications on the roadmap | Product risk, recorded in SECURITY.md |
| T13 | Owner loses the key (not stolen) | Operations | Guardian proposes new `members`, applies after `recovery_delay` (§7.5) | Supported on-chain, UI on the roadmap |
| T14 | Attacker races the owner to Execute a legitimate entry | Owner-key holder | No loss: the key recipient fixed at Queue time still gains at least `amount` net (Execute (4)). Only key recipients can be queued (Queue (2)), so the output datum the attacker picks cannot change who owns the payout (BRK-AUD-14) | Accepted |
| T15 | Dust tokens deposited until every Spend exceeds the execution budget | Anyone | Deposits accept lovelace only (`asset_deposit_allow_list`, S5) | Mitigated |
| T16 | UTxO contention: unsigned zero-value Deposits re-create the vault UTxO so every owner Spend built on the old one fails | Anyone | Off-chain: owner actions refetch and rebuild on a spent-input error (§9). Guardian actions never touch the vault, queue entries never expire, no funds move, and the attacker pays a script fee per block | Accepted (BRK-AUD-03, BRK-AUD-07): inherent to permissionless Deposit; a minimum-deposit depositor would only raise the cost |
| T17 | A third party registers a withdraw-0 credential (witness-free legacy certificate) before the vault Mint, so the Mint can never register it | Anyone | Deploy checks registration before the Mint and stops with `CREDENTIAL_REGISTERED`, the wallet seed unspent; the operator deploys again with new seeds. The hashes are public from the seeds transaction on, and the Mint itself is visible in the mempool, so this cannot be prevented off-chain | Accepted (BRK-AUD-04, BRK-AUD-08): no vault exists yet, no funds at risk; the attacker loses its stake deposit per attempt |
| T18 | A third party credits a spender's reward account (pool deposit refund, governance deposit return), so a withdrawal of 0 is rejected by the ledger | Anyone | Builders withdraw the whole balance (§9). Anyone can sweep that balance through a Deposit; vault funds are untouched | Mitigated off-chain (BRK-AUD-15) |
| T19 | Guardian key lost | Operations | None on-chain: guardian and admin are script parameters. Lost while frozen, the vault is locked for good (Unfreeze and Close both need that key); lost while unfrozen, the owner keeps Instant and Queue/Execute but nobody can cancel. Roadmap: guardian multisig, or an owner-plus-time escape hatch | Trust assumption, recorded in SECURITY.md |
| T20 | Guardian Closes Settings Guard or Settings Members (burns the NFT) | Guardian-key holder | Every vault Spend then fails (`get_settings_datum`), and only the admin's Close recovers the funds. Never Close either Settings instance | Trust assumption, recorded in SECURITY.md |

## 13. Trust assumptions

- The guardian key (also the admin in the MVP) differs from the owner key, is kept cold and
  is never lost: the admin can `Close` and send all funds anywhere, and nothing replaces a
  lost guardian key (T11, T19).
- `propose_ttl + guard_delay + Apply inclusion < delay` (§7.4), and the guardian follows the
  cancel rule of §7.3.
- The library `settings` and `smart_wallet` are trusted, as in the library's own assumptions.
  `contracts-library-aiken` v0.2.0 is beta and not externally audited.
- Deposits are open to anyone but carry lovelace only (S5). Measured without that depositor:
  with 50 one-token dust policies in the vault UTxO, the core continuation check plus
  `asset_allow_list` cost about 22M memory units, above the 14M per-transaction limit, so
  every Spend fails from roughly 35 to 50 policies on and only the admin's `Close` recovers.
- Execute (6) forbids batching an Execute with withdraw-0 scripts that are not this vault's
  spenders. Accepted.
- Anyone can spend and re-create the vault UTxO through Deposit (T16), and anyone can register
  the vault's withdraw-0 credentials before the Mint (T17). Both are recoverable denial of
  service that the off-chain tooling retries or reports.
- Queue pays key addresses only (Queue (2)); a script payee is paid through an Instant or
  through a key address that forwards.
- The guardian can reclaim the reference scripts (M1), which stops the vault's transactions
  until they are published again. This is no more than the guardian's freeze already allows.
- The web backend (M2, M3) holds no key: the vault creator's and the guardian's wallets sign
  every transaction and every guardian setting change in the browser.

## 14. Required tests

Unit and property tests live in `on-chain/lib/brankas/*.test.ak`. Transaction-level tests live
in `on-chain/validators/brankas/adversarial.test.ak`; positive controls are named `control_*`
and attacks are marked `fail`. The library's `smart_wallet` validator cannot be imported from
the package, so these tests use a test-only `core_spend` helper built from
`checks.signed_m_of_n`, `checks.withdrawals_invoked` and `checks.validate_spend_continuation`
plus the preconditions of `smart_wallet.ak:45-48`, mirroring the library's Spend branch. The
devnet end-to-end scenario lives in `off-chain/src/brankas.integration.test.ts` and runs from
`devnet/` through `just test`.

| ID | Attack | Expected | Covers |
|---|---|---|---|
| ADV-01 | Instant 1 lovelace over `max_instant` | Rejected | B1 |
| ADV-02 | Two Instants in one period summing over the cap | Second rejected | B1 |
| ADV-03 | Lower bound moved into a past period to reset `acc_spend` | Rejected | B1, T5 |
| ADV-04 | Validity range spanning two periods | Rejected | B1, T5 |
| ADV-05 | Execute 1 ms before `release_after` | Rejected | B2 |
| ADV-06 | Queue with `release_after < upper + delay` in the new state | Rejected | B3 |
| ADV-07 | Execute an entry with `created_at < cancel_before` | Rejected | B4 |
| ADV-08 | Instant, Queue, Execute, Prune while frozen | All rejected | B5 |
| ADV-09 | Queue when `pending` already holds `max_pending` | Rejected | B6 |
| ADV-10 | Execute with the recipient output 1 lovelace short | Rejected | B7 |
| ADV-11 | Execute two entries to one recipient with one output | Rejected | B7, T3 |
| ADV-12 | Change another entry's `amount` or `recipient` during Execute or Prune | Rejected | B8 |
| ADV-13 | Extra outside input funds outputs to disguise vault outflow | Outflow still taken from the NFT UTxO; rejected over the cap | T4 |
| ADV-14 | Fake Settings Guard reference input with `frozen = False` and no real NFT | Rejected | T9 |
| ADV-15 | Spend with a stake registration certificate to burn lovelace as a deposit | Rejected | T7 |
| ADV-16 | Two vaults, one recipient output: both Execute an entry of the same recipient and amount in one transaction | Rejected (Execute (6)); `control_` positive: a single vault's Execute passes | B7, T3 |
| ADV-17 | Entry with `created_at` at the period end: `cancel_before = created_at + 1` rejects its Execute, while `cancel_before = now` would not catch it | Rejected with the §7.3 rule; documents why `now` is insufficient | B4, T2 |

Also required: unit "recipient funded externally" (Execute with `outflow < amount`, rejected;
A3) and a positive control for every action. Tests for review findings are named after the
finding (`brk_sec_01_*` recipient re-created in the Execute transaction, `brk_sec_02_*` dust
deposit, `brk_sec_03_*` malformed recipient, `brk_aud_NN_*` for internal-audit finding
BRK-AUD-NN, on-chain in `*.test.ak` and off-chain in `off-chain/src/**/*.test.ts`).

## 15. Amendments to the design doc

The design doc was reviewed against `contracts-library-aiken` v0.2.0 while writing this spec.
These decisions change or sharpen it; the sections above already include them.

| ID | Issue | Decision | Reason | Where |
|---|---|---|---|---|
| A1 | `period_end` and `net_outflow` are private in `lovelace_spending_period_limit_logic` | `lib/brankas/period.ak` re-implements them with a `/// Mirrors ... (private in contracts-library-aiken v0.2.0)` comment; outflow is built on pub `checks.sum_at_credential` and `assets.lovelace_of`. Same-period and roll-over logic match `lovelace_spending_period_limit_logic.ak:84-110` exactly | Cannot import private functions; copying the logic verbatim keeps library semantics | G1, G3, G6 |
| A2 | Cross-vault double satisfaction: two vaults' Executes in one transaction can share one recipient output | Execute requires every `Script` withdrawal in the transaction to be a key of this vault's `WalletDatum.spenders`; key-hash withdrawals allowed. ADV-16 plus a positive control | A per-vault "recipient total >= amount" check cannot see the other vault's claim | §5.5 (6), B7, T3 |
| A3 | Execute could be satisfied by a recipient funded from outside while the instant part went negative | Execute requires `outflow >= amount`; `outflow - amount` (>= 0) is charged to `acc_spend` under `max_instant`. Unit "recipient funded externally" is rejected | No negative charge; queued value must come from the vault | §5.5 (5), B7, T4 |
| A4 | `created_at = upper` can be up to one interval in the future, so `cancel_before = now` can miss a fresh entry | On-chain unchanged. Guardian `cancelAll` sets `cancel_before = max(now, max created_at) + 1`. ADV-17 shows the gap and the fix | Accepted with an off-chain rule; tightening the Queue range would change the library-compatible G1 | §5.4, §7.3, T2 |
| A5 | "The fee always counts in the outflow" is false when another party pays the fee | Outflow is lovelace leaving the vault's NFT UTxO; the fee counts only when the vault funds it. T8 rests on `fee_cap` | Mesh `TxBuilder` with a `payer` funds the fee outside the vault | G3, T8 |
| A6 | `settingsTypedScript` only admits one-field constructors | Settings Members and Settings Guard use the untyped `settingsScript`. A malformed `GuardState` fails the cast and every Spend is rejected | `WalletConfig` has two fields; failing closed is the safe direction | §7.1, G4, FG3 |
| A7 | The guardian needs Propose then Apply; the design doc did not budget that time | Reaction time = `propose_ttl + guard_delay + Apply inclusion`, must be `< delay`. Devnet: `interval` 300 000 ms, `delay` 60 000 ms, propose TTL 20 000 ms. Preprod demo unchanged | Devnet values must leave room for both guardian transactions | §4.5, §7.4 |
| A8 | Spend carries the vault plus four spender scripts | Deploy publishes reference-script UTxOs; builders use them; `just budget` records tx sizes | Inline witnesses can approach the 16 KB tx limit | §4.6 |
| A9 | Devnet e2e location | `off-chain/src/brankas.integration.test.ts`, run by `devnet/` through `just test`, not a file in `devnet/` | Reuses the scaffold's integration-test gate and provider setup | §14 |
| A10 | The library's `smart_wallet` validator is monorepo-only, not in the Aiken package | Adversarial tests use a test-only `core_spend` composed from `checks.signed_m_of_n`, `checks.withdrawals_invoked`, `checks.validate_spend_continuation` and the preconditions of `smart_wallet.ak:45-48` | Tests must still exercise the core Spend checks | §14 |

**Spec-level addition found while writing this document.**

| ID | Issue | Decision | Where |
|---|---|---|---|
| S1 | A Queue entry whose recipient is the vault's own address would let Execute count the continuation output as the payout, so `amount` could leave to any address with zero instant charge | Queue rejects `recipient.payment_credential == wallet` | §5.4 (2), T4 |

**Additions from the security review (findings BRK-SEC-01 to BRK-SEC-04).**

| ID | Issue | Decision | Where |
|---|---|---|---|
| S2 | §5.6 allowed Prune to remove any subset of cancelled entries; the code and the design doc ("cancelled entries are removed, the others stay in order") remove all of them | Prune removes exactly the cancelled entries. Stricter than the old text and never blocks the owner, since the builder computes the same filter | §5.6, B8 |
| S3 | `recipient` was only type-cast, so a Queue could store addresses of any size (oversized hashes, `Pointer` integers) that no output can match, bloating the datum | Queue requires 28-byte hashes and a `None` or `Inline` stake credential | §5.4 (3), T6 |
| S4 | Execute counted gross outputs at the recipient. A recipient UTxO anyone can spend and re-create (any vault, through `Deposit`) satisfied the check while the vault's `amount` went elsewhere | Execute measures the recipient's net gain: inputs at a `Script` recipient's payment credential are subtracted | §5.5 (4), B7, T3, T14 |
| S5 | With `depositors` empty anyone could add native tokens; every Spend must keep them (B9) and its cost grows until it exceeds the budget | `depositors` holds `asset_deposit_allow_list` with `allowed = []`: deposits carry lovelace only. As defence in depth, a deposit into another vault in the same transaction runs a foreign script withdrawal, which Execute (6) rejects | §4.1, §4.4, B9, T15 |

**Fixes from the internal audit (BRK-AUD-01 to BRK-AUD-17).**

| ID | Issue | Decision | Where |
|---|---|---|---|
| BRK-AUD-01 | Prune's G6 charge had no test | Tests with a Prune outflow: charged, over the cap, uncharged, drain, period roll-over | §5.6, B1 |
| BRK-AUD-02, 05 | Queue `amount` was an unbounded integer | `amount <= 45 * 10^15` on-chain and off-chain | §5.4 (1), T6 |
| BRK-AUD-03, 07 | Anyone can occupy the vault UTxO with unsigned zero-value Deposits | Accepted on-chain; owner actions rebuild on a spent input | §9, T16 |
| BRK-AUD-04, 08 | Withdraw-0 credentials can be registered before the Mint | Accepted; deploy detects it before the Mint | §9, T17 |
| BRK-AUD-06, 11 | The guardian Propose had about 15 s of validity and expired about half the time on public networks | TTL counted from now, 120 s on preprod; an expired Propose is sent again | §4.5, §7.4 |
| BRK-AUD-09 | The guardian row overstated its limits; no threat for a lost guardian key | Role table, T11, T19, T20, SECURITY.md | §3.1, §12, §13 |
| BRK-AUD-10 | Watcher reported an Execute as cancel plus Prune | A removed live entry is executed unless the balance did not fall by its amount | watcher (`events.ts`) |
| BRK-AUD-12 | `PROVIDER=yaci` counted as a devnet | Devnet only with `INDEXER_URL`; deploy always refuses mainnet | CLI |
| BRK-AUD-13 | An unsigned Deposit could unregister and re-register Brankas scripts | Unregistration only when the script leaves the wallet | §5.1 (2), FG1, T10 |
| BRK-AUD-14 | Execute fixes the payout address, not its datum | Queue accepts key recipients only | §5.4 (2), T14 |
| BRK-AUD-15 | A credited reward account stopped every withdraw-0 of 0 | Builders withdraw the whole balance | §9, T18 |
| BRK-AUD-16 | The reaction-time check left out Apply inclusion | `proposeTtl + guardDelay + 30 000 ms < delay` | §4.5, §7.4 |
| BRK-AUD-17 | No cap warning for a spend in a period's last poll interval | The watcher reads the datum's own period and `acc_spend` | watcher (`events.ts`) |

**Additions for multi-user use through the web (2026-12-12).**

| ID | Issue | Decision | Where |
|---|---|---|---|
| M1 | Reference scripts were locked under a never-valid native script, burning about 117 ADA per vault | Lock them under `sig(guardian)`; `reclaim-refs` returns the deposit to the guardian once the vault is retired | §4.6, §13 |
| M2 | Vaults could only be created from the CLI, so the web served one demo vault | The web creates vaults: the guardian connects a wallet, gives the owner address and parameters, and signs the six deploy transactions of §4.1 one by one; the backend builds each one and registers the vault after the Mint | §4.1, backend |
| M3 | Anyone could change a vault's known-recipient list or acknowledge its alerts | Both writes carry a CIP-8 signature by the vault's guardian key over `brankas:<action>:<vault id>:<body hash>:<time>`, valid for 5 minutes and accepted once | backend, §13 |

