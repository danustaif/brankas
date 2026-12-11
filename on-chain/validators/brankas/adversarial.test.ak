//// Transaction-level adversarial tests (spec §14). Each vault `Spend` runs
//// what the ledger would run: the smart wallet's core Spend checks
//// (`core_spend`) plus all four spender scripts. Attacks are `fail` tests;
//// `control_*` tests are the positive controls.

use aiken/crypto.{ScriptHash}
use brankas/brankas_policy
use brankas/freeze_guard
use brankas/test_helpers.{
  alice, allow_list_hash, bob, brankas_hash, delay, deposit_allow_hash,
  depositors, entry, external_input, fee_cap_hash, foreign_hash,
  freeze_guard_hash, guard_input, guard_policy, initial_state, interval_ms,
  max_instant, max_pending, members_input, members_policy, output_reference, pay,
  settings_token, spend_tx, spenders, state, unfrozen, vault_output, wallet_hash,
  wallet_output, wallet_token, with_outputs,
}
use brankas/types.{
  BrankasAction, BrankasState, Execute, GuardState, Instant, Pending, Prune,
  Queue,
}
use cardano/address.{Credential, Script}
use cardano/assets
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/smart_wallet/checks
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types
use contracts_library/smart_wallet/withdrawal_scripts/asset_list_logic
use contracts_library/smart_wallet/withdrawal_scripts/fee_cap_logic

/// `fee_cap` parameter (2 ADA, spec §4.5).
const max_fee = 2_000_000

// ---------------------------------------------------------------- core Spend

/// Mirrors the `Spend` branch of the library's `smart_wallet.ak` (monorepo
/// only, not in the Aiken package; spec §15 A10): the preconditions of
/// `smart_wallet.ak:45-48`, then `checks.signed_m_of_n`,
/// `checks.withdrawals_invoked` and `checks.validate_spend_continuation`.
fn core_spend(tx: Transaction, own_ref: OutputReference) -> Bool {
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  expect InlineDatum(raw) = own_input.output.datum
  expect wallet_datum: WalletDatum = raw
  expect Script(own_hash) = own_input.output.address.payment_credential
  expect assets.has_nft(own_input.output.value, own_hash, wallet_token)
  and {
    checks.signed_m_of_n(tx, members_policy, settings_token),
    checks.withdrawals_invoked(wallet_datum.spenders, tx.withdrawals),
    checks.validate_spend_continuation(
      wallet_datum,
      own_input.output.value,
      own_input.output.address,
      own_hash,
      wallet_token,
      tx,
    ),
  }
}

/// Mirrors the `Deposit` branch of `smart_wallet.ak`: the same preconditions,
/// then `checks.validate_deposit`.
fn core_deposit(tx: Transaction, own_ref: OutputReference, out_ix: Int) -> Bool {
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  expect Script(own_hash) = own_input.output.address.payment_credential
  expect assets.has_nft(own_input.output.value, own_hash, wallet_token)
  checks.validate_deposit(out_ix, own_ref, wallet_token, tx)
}

// ---------------------------------------------------------------- vaults

/// One Brankas vault: its script hash and its four spender script hashes.
type Vault {
  hash: ScriptHash,
  fee_cap: ScriptHash,
  allow_list: ScriptHash,
  freeze: ScriptHash,
  brankas: ScriptHash,
}

/// Vault A, the vault of `test_helpers` (`spend_tx`, `wallet_output`).
fn vault_a() -> Vault {
  Vault {
    hash: wallet_hash,
    fee_cap: fee_cap_hash,
    allow_list: allow_list_hash,
    freeze: freeze_guard_hash,
    brankas: brankas_hash,
  }
}

/// Vault B: a second Brankas vault with its own scripts.
fn vault_b() -> Vault {
  Vault {
    hash: #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0",
    fee_cap: #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1",
    allow_list: #"d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2",
    freeze: #"d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3",
    brankas: #"d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4",
  }
}

fn vault_utxo(v: Vault, lovelace: Int, s: BrankasState) -> Output {
  let stateless: Data = 0
  let brankas: Data = s
  vault_output(
    v.hash,
    lovelace,
    WalletDatum {
      spenders: [
        Pair(v.fee_cap, stateless),
        Pair(v.allow_list, stateless),
        Pair(v.freeze, stateless),
        Pair(v.brankas, brankas),
      ],
      depositors: [],
    },
  )
}

fn vault_withdrawals(v: Vault) -> Pairs<Credential, Int> {
  [
    Pair(Script(v.fee_cap), 0),
    Pair(Script(v.allow_list), 0),
    Pair(Script(v.freeze), 0),
    Pair(Script(v.brankas), 0),
  ]
}

/// Every script vault `v`'s `Spend` of the input at `own_ref` runs: the core
/// Spend checks, then `fee_cap`, `asset_allow_list` (`allowed = []`),
/// `freeze_guard` and `brankas_policy` under `action`. `fee_cap` and
/// `asset_allow_list` run their library logic modules.
fn vault_spend(
  v: Vault,
  tx: Transaction,
  own_ref: OutputReference,
  action: BrankasAction,
) -> Bool {
  let wallet = Script(v.hash)
  and {
    core_spend(tx, own_ref),
    fee_cap_logic.fee_within_cap(tx, max_fee),
    asset_list_logic.only_allowed_assets_moved(tx, wallet, wallet_token, []),
    freeze_guard.freeze_guard.withdraw(
      wallet,
      wallet_token,
      guard_policy,
      settings_token,
      Void,
      Script(v.freeze),
      tx,
    ),
    brankas_policy.brankas_policy.withdraw(
      wallet,
      wallet_token,
      guard_policy,
      settings_token,
      interval_ms,
      max_instant,
      delay,
      max_pending,
      action,
      Script(v.brankas),
      tx,
    ),
  }
}

/// Vault A's `Spend` of its input at index 0 (the `spend_tx` layout).
fn spend(tx: Transaction, action: BrankasAction) -> Bool {
  vault_spend(vault_a(), tx, output_reference(0), action)
}

fn frozen() -> GuardState {
  GuardState { frozen: True, cancel_before: 0 }
}

// ---------------------------------------------------------------- fixtures

/// Instant of `amount` to alice in the period ending at 2_000.
fn instant_tx(amount: Int, guard: GuardState) -> Transaction {
  spend_tx(
    1_000,
    1_000 - amount,
    1_500,
    1_600,
    initial_state(),
    state(2_000, amount, [], 0),
    guard,
  )
    |> with_outputs([pay(alice(), amount)])
}

/// Queue 500 to bob over [1_500, 1_600] with the given `release_after`.
fn queued(release_after: Int) -> Pending {
  Pending {
    id: 0,
    recipient: bob(),
    amount: 500,
    created_at: 1_600,
    release_after,
  }
}

fn queue_tx(next: BrankasState, guard: GuardState) -> Transaction {
  spend_tx(1_000, 1_000, 1_500, 1_600, initial_state(), next, guard)
}

fn queue_bob() -> BrankasAction {
  Queue { recipient: bob(), amount: 500 }
}

/// alice's 500 entry, created at 1_100 and releasable at 1_400.
fn alice_entry() -> Pending {
  entry(0, alice(), 500, 1_100)
}

/// Execute `alice_entry` over [lower, 1_600]; `alice_out` reaches alice.
fn execute_tx(lower: Int, guard: GuardState, alice_out: Int) -> Transaction {
  spend_tx(
    1_000,
    500,
    lower,
    1_600,
    state(2_000, 0, [alice_entry()], 1),
    state(2_000, 0, [], 1),
    guard,
  )
    |> with_outputs([pay(alice(), alice_out)])
}

fn kept() -> Pending {
  entry(1, bob(), 300, 1_200)
}

/// Prune with `cancel_before = 1_150`: bob's 1_100 entry is cancelled, `kept`
/// is not.
fn prune_tx(next: BrankasState, frozen: Bool) -> Transaction {
  spend_tx(
    1_000,
    1_000,
    1_500,
    1_600,
    state(2_000, 0, [entry(0, bob(), 500, 1_100), kept()], 2),
    next,
    GuardState { frozen, cancel_before: 1_150 },
  )
}

// ---------------------------------------------------------------- controls

test control_instant_at_cap() {
  spend(instant_tx(100, unfrozen()), Instant)
}

test control_queue() {
  spend(queue_tx(state(2_000, 0, [queued(1_900)], 1), unfrozen()), queue_bob())
}

test control_execute_at_release() {
  spend(execute_tx(1_400, unfrozen(), 500), Execute { id: 0 })
}

test control_prune() {
  spend(prune_tx(state(2_000, 0, [kept()], 2), False), Prune)
}

test control_core_spend_requires_owner() fail {
  let tx = instant_tx(100, unfrozen())
  spend(Transaction { ..tx, extra_signatories: [] }, Instant)
}

test control_core_spend_requires_all_spenders() fail {
  let tx = instant_tx(100, unfrozen())
  expect [_fee, ..rest] = tx.withdrawals
  spend(Transaction { ..tx, withdrawals: rest }, Instant)
}

// ---------------------------------------------------------------- ADV-01..04

test adv_01_instant_cap_plus_one() fail {
  spend(instant_tx(101, unfrozen()), Instant)
}

/// A second Instant of `amount` after 100 was already charged to the period.
fn second_instant(amount: Int) -> Transaction {
  spend_tx(
    900,
    900 - amount,
    1_700,
    1_800,
    state(2_000, 100, [], 0),
    state(2_000, 100 + amount, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), amount)])
}

test control_adv_02_second_instant_zero() {
  spend(second_instant(0), Instant)
}

test adv_02_second_instant_over_cap() fail {
  spend(second_instant(1), Instant)
}

test control_adv_02_next_period_resets() {
  let tx = spend_tx(
    900,
    800,
    2_100,
    2_200,
    state(2_000, 100, [], 0),
    state(3_000, 100, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 100)])
  spend(tx, Instant)
}

test adv_03_lower_bound_in_past_period() fail {
  // The period ending at 3_000 already used the cap; the range is moved back
  // into the period ending at 2_000 to start from 0 again.
  let tx = spend_tx(
    1_000,
    950,
    1_500,
    1_600,
    state(3_000, 100, [], 0),
    state(2_000, 50, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 50)])
  spend(tx, Instant)
}

test adv_04_range_spans_two_periods() fail {
  let tx = spend_tx(
    1_000,
    950,
    1_900,
    2_100,
    initial_state(),
    state(2_000, 50, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 50)])
  spend(tx, Instant)
}

// ---------------------------------------------------------------- ADV-05..07

test adv_05_execute_one_ms_before_release() fail {
  spend(execute_tx(1_399, unfrozen(), 500), Execute { id: 0 })
}

test adv_06_queue_release_after_too_early() fail {
  spend(queue_tx(state(2_000, 0, [queued(1_899)], 1), unfrozen()), queue_bob())
}

test adv_07_execute_cancelled_entry() fail {
  let guard = GuardState { frozen: False, cancel_before: 1_101 }
  spend(execute_tx(1_400, guard, 500), Execute { id: 0 })
}

// ---------------------------------------------------------------- ADV-08

test adv_08_instant_frozen() fail {
  spend(instant_tx(100, frozen()), Instant)
}

test adv_08_queue_frozen() fail {
  spend(queue_tx(state(2_000, 0, [queued(1_900)], 1), frozen()), queue_bob())
}

test adv_08_execute_frozen() fail {
  spend(execute_tx(1_400, frozen(), 500), Execute { id: 0 })
}

test adv_08_prune_frozen() fail {
  spend(prune_tx(state(2_000, 0, [kept()], 2), True), Prune)
}

// ---------------------------------------------------------------- ADV-09..12

test adv_09_queue_when_full() fail {
  let full = [
    entry(0, bob(), 1, 1_000),
    entry(1, bob(), 1, 1_000),
    entry(2, bob(), 1, 1_000),
  ]
  let new = Pending { ..queued(1_900), id: 3 }
  let tx = spend_tx(
    1_000,
    1_000,
    1_500,
    1_600,
    state(2_000, 0, full, 3),
    state(
      2_000,
      0,
      [
        entry(0, bob(), 1, 1_000),
        entry(1, bob(), 1, 1_000),
        entry(2, bob(), 1, 1_000),
        new,
      ],
      4,
    ),
    unfrozen(),
  )
  spend(tx, queue_bob())
}

test adv_10_recipient_output_one_short() fail {
  let tx = execute_tx(1_400, unfrozen(), 499) |> with_outputs([pay(bob(), 1)])
  spend(tx, Execute { id: 0 })
}

test adv_11_two_entries_one_output() fail {
  // Two 500 entries to alice; one 500 output; both entries removed.
  let twin = Pending { ..alice_entry(), id: 1 }
  let tx = spend_tx(
    1_000,
    500,
    1_400,
    1_600,
    state(2_000, 0, [alice_entry(), twin], 2),
    state(2_000, 0, [], 2),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 500)])
  spend(tx, Execute { id: 0 })
}

test adv_12_execute_alters_other_entry() fail {
  let tx = spend_tx(
    1_000,
    500,
    1_400,
    1_600,
    state(2_000, 0, [alice_entry(), kept()], 2),
    state(2_000, 0, [Pending { ..kept(), amount: 1 }], 2),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 500)])
  spend(tx, Execute { id: 0 })
}

test adv_12_prune_alters_kept_entry() fail {
  spend(
    prune_tx(
      state(2_000, 0, [Pending { ..kept(), recipient: alice() }], 2),
      False,
    ),
    Prune,
  )
}

// ---------------------------------------------------------------- ADV-13..15

test adv_13_outside_input_disguises_outflow() fail {
  // The vault loses 200 but an outside 500 input pays most of alice's 700;
  // the state claims only 100 was spent.
  let tx = spend_tx(
    1_000,
    800,
    1_500,
    1_600,
    initial_state(),
    state(2_000, 100, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 700)])
  spend(
    Transaction { ..tx, inputs: [external_input(1, 500), ..tx.inputs] },
    Instant,
  )
}

test adv_14_fake_guard_without_nft() fail {
  let tx = instant_tx(100, unfrozen())
  let real = guard_input(unfrozen())
  let fake = Input {
    ..real,
    output: Output { ..real.output, value: assets.from_lovelace(2_000_000) },
  }
  spend(
    Transaction { ..tx, reference_inputs: [members_input(), fake] },
    Instant,
  )
}

test adv_15_stake_registration_certificate() fail {
  let tx = instant_tx(100, unfrozen())
  let cert = RegisterCredential {
    credential: Script(
      #"e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3",
    ),
    deposit: Never,
  }
  spend(Transaction { ..tx, certificates: [cert] }, Instant)
}

// ---------------------------------------------------------------- ADV-16

/// A 100 entry to alice in vault `v`, executed from 1_000 down to 900.
fn alice_100() -> Pending {
  entry(0, alice(), 100, 1_100)
}

fn executing_vault(
  v: Vault,
  index: Int,
  lovelace: Int,
  s: BrankasState,
) -> Input {
  Input {
    output_reference: output_reference(index),
    output: vault_utxo(v, lovelace, s),
  }
}

test control_adv_16_single_vault_execute() {
  let a = vault_a()
  let before = state(2_000, 0, [alice_100()], 1)
  let after = state(2_000, 0, [], 1)
  let tx = spend_tx(1_000, 900, 1_400, 1_600, before, after, unfrozen())
    |> with_outputs([pay(alice(), 100)])
  vault_spend(a, tx, output_reference(0), Execute { id: 0 })
}

test adv_16_two_vaults_one_recipient_output() fail {
  // Vaults A and B each hold a 100 entry to alice. One 100 output to alice
  // would satisfy both; the other 100 goes to bob.
  let (a, b) = (vault_a(), vault_b())
  let before = state(2_000, 0, [alice_100()], 1)
  let after = state(2_000, 0, [], 1)
  let tx = spend_tx(1_000, 900, 1_400, 1_600, before, after, unfrozen())
  let tx = Transaction {
    ..tx,
    inputs: [
      executing_vault(a, 0, 1_000, before),
      executing_vault(b, 1, 1_000, before),
    ],
    outputs: [
      vault_utxo(a, 900, after),
      vault_utxo(b, 900, after),
      pay(alice(), 100),
      pay(bob(), 100),
    ],
    withdrawals: list_concat(vault_withdrawals(a), vault_withdrawals(b)),
  }
  and {
    vault_spend(a, tx, output_reference(0), Execute { id: 0 }),
    vault_spend(b, tx, output_reference(1), Execute { id: 0 }),
  }
}

fn list_concat(
  xs: Pairs<Credential, Int>,
  ys: Pairs<Credential, Int>,
) -> Pairs<Credential, Int> {
  when xs is {
    [] -> ys
    [h, ..t] -> [h, ..list_concat(t, ys)]
  }
}

// ---------------------------------------------------------------- ADV-17

/// An entry queued over [1_500, 1_999]: `created_at` is the last ms of the
/// period ending at 2_000, `release_after` 2_299.
fn late_entry() -> Pending {
  entry(0, alice(), 500, 1_999)
}

test control_adv_17_queue_at_period_end() {
  let tx = spend_tx(
    1_000,
    1_000,
    1_500,
    1_999,
    initial_state(),
    state(2_000, 0, [Pending { ..late_entry(), recipient: bob() }], 1),
    unfrozen(),
  )
  spend(tx, queue_bob())
}

/// Execute `late_entry` at 2_300 under `cancel_before`.
fn execute_late(cancel_before: Int) -> Bool {
  let tx = spend_tx(
    1_000,
    500,
    2_300,
    2_400,
    state(2_000, 0, [late_entry()], 1),
    state(3_000, 0, [], 1),
    GuardState { frozen: False, cancel_before },
  )
    |> with_outputs([pay(alice(), 500)])
  spend(tx, Execute { id: 0 })
}

test adv_17_cancel_before_now_misses_fresh_entry() {
  // The guardian reacts at now = 1_500 with cancel_before = now. The entry's
  // created_at (1_999) is later, so it is not cancelled and Execute passes:
  // this is why `now` alone is insufficient (spec §7.3).
  execute_late(1_500)
}

test adv_17_cancel_rule_rejects_fresh_entry() fail {
  // spec §7.3: cancel_before = max(now, max created_at) + 1 = 2_000.
  execute_late(2_000)
}

// ---------------------------------------------------------------- B9

/// Vault A holding `held` of a native token keeps `kept_qty` and sends the
/// rest to alice; no lovelace moves.
fn token_tx(held: Int, kept_qty: Int) -> Transaction {
  let token = #"7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a"
  let tx = spend_tx(
    1_000,
    1_000,
    1_500,
    1_600,
    initial_state(),
    state(2_000, 0, [], 0),
    unfrozen(),
  )
  expect [input] = tx.inputs
  expect [output] = tx.outputs
  let with_token = fn(o: Output, qty: Int) {
    Output { ..o, value: assets.add(o.value, token, "dust", qty) }
  }
  Transaction {
    ..tx,
    inputs: [Input { ..input, output: with_token(input.output, held) }],
    outputs: [
      with_token(output, kept_qty),
      with_token(pay(alice(), 0), held - kept_qty),
    ],
  }
}

test control_b9_token_kept() {
  spend(token_tx(10, 10), Instant)
}

test b9_partial_token_outflow_rejected() fail {
  spend(token_tx(10, 9), Instant)
}

// ------------------------------------------- BRK-SEC-01 recipient re-created

/// A library smart wallet with open deposits (`depositors = []`).
fn library_wallet(lovelace: Int) -> Output {
  vault_output(
    #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0",
    lovelace,
    WalletDatum { spenders: [], depositors: [] },
  )
}

/// Vault A releases a legitimate 500 entry to the library wallet. That
/// wallet is spent with `Deposit` from 5_000 and re-created with `w_out`;
/// `extra` outputs are appended.
fn recreated_tx(w_out: Int, extra: List<Output>) -> Transaction {
  let to_w = entry(0, library_wallet(0).address, 500, 1_100)
  let tx = spend_tx(
    1_000,
    500,
    1_400,
    1_600,
    state(2_000, 0, [to_w], 1),
    state(2_000, 0, [], 1),
    unfrozen(),
  )
  Transaction {
    ..tx,
    inputs: [
      Input {
        output_reference: output_reference(5),
        output: library_wallet(5_000),
      },
      ..tx.inputs
    ],
    outputs: [library_wallet(w_out), ..outputs_concat(tx.outputs, extra)],
  }
}

fn outputs_concat(xs: List<Output>, ys: List<Output>) -> List<Output> {
  when xs is {
    [] -> ys
    [h, ..t] -> [h, ..outputs_concat(t, ys)]
  }
}

test control_brk_sec_01_library_wallet_deposit_passes() {
  // The re-created wallet's own Deposit check passes, so only vault A's rule
  // can stop the attack below.
  core_deposit(recreated_tx(5_000, [pay(bob(), 500)]), output_reference(5), 0)
}

test brk_sec_01_recipient_wallet_recreated_by_deposit() fail {
  let tx = recreated_tx(5_000, [pay(bob(), 500)])
  and {
    core_deposit(tx, output_reference(5), 0),
    spend(tx, Execute { id: 0 }),
  }
}

test control_brk_sec_01_recipient_wallet_receives_amount() {
  let tx = recreated_tx(5_500, [])
  and {
    core_deposit(tx, output_reference(5), 0),
    spend(tx, Execute { id: 0 }),
  }
}

// ------------------------------------------- BRK-SEC-02 dust through Deposit

const dust_policy = #"7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b"

/// An unsigned `Deposit` into vault A adding `lovelace` and `dust` tokens,
/// with the given `depositors` map on the vault. The depositor scripts are
/// invoked by withdraw-0.
fn deposit_tx(
  vault_depositors: Pairs<ScriptHash, Data>,
  lovelace: Int,
  dust: Int,
) -> Transaction {
  let base = wallet_output(1_000, initial_state())
  let datum = WalletDatum {
    spenders: spenders(initial_state()),
    depositors: vault_depositors,
  }
  let before = Output { ..base, datum: InlineDatum(datum) }
  let after = Output {
    ..before,
    value: before.value
      |> assets.merge(assets.from_lovelace(lovelace))
      |> assets.add(dust_policy, "", dust),
  }
  Transaction {
    ..spend_tx(
      1_000,
      1_000,
      1_500,
      1_600,
      initial_state(),
      initial_state(),
      unfrozen(),
    ),
    inputs: [Input { output_reference: output_reference(0), output: before }],
    reference_inputs: [],
    outputs: [after],
    withdrawals: [Pair(Script(deposit_allow_hash), 0)],
    extra_signatories: [],
  }
}

/// The vault's `Deposit` with the spec §4.4 depositor: the core Deposit
/// checks plus `asset_deposit_allow_list` (`allowed = []`) logic.
fn deposit(tx: Transaction) -> Bool {
  and {
    core_deposit(tx, output_reference(0), 0),
    asset_list_logic.only_allowed_assets_moved(
      tx,
      Script(wallet_hash),
      wallet_token,
      [],
    ),
  }
}

test control_brk_sec_02_lovelace_deposit() {
  deposit(deposit_tx(depositors(), 5_000_000, 0))
}

test brk_sec_02_open_deposits_accept_dust() {
  // Before the fix (`depositors = []`) the core accepts any token, unsigned.
  core_deposit(deposit_tx([], 2_000_000, 1), output_reference(0), 0)
}

test brk_sec_02_dust_deposit_rejected() fail {
  deposit(deposit_tx(depositors(), 2_000_000, 1))
}

test brk_sec_02_depositor_must_run() fail {
  let tx = deposit_tx(depositors(), 2_000_000, 0)
  core_deposit(Transaction { ..tx, withdrawals: [] }, output_reference(0), 0)
}

test brk_sec_02_deposit_with_execute_rejected() fail {
  // A deposit into another vault runs that vault's depositor withdrawal; vault
  // A's Execute rejects the foreign script withdrawal (Execute (6)).
  let tx = execute_tx(1_400, unfrozen(), 500)
  let tx = Transaction {
    ..tx,
    withdrawals: [
      Pair(
        Script(#"d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5"),
        0,
      ),
      ..tx.withdrawals
    ],
  }
  spend(tx, Execute { id: 0 })
}

// ------------------------------------------- BRK-AUD-01 Prune drains vault

/// `prune_tx` with `out` of the vault's 1_000 leaving to bob and `acc` as the
/// next acc_spend.
fn prune_out_tx(out: Int, acc: Int) -> Transaction {
  spend_tx(
    1_000,
    1_000 - out,
    1_500,
    1_600,
    state(2_000, 0, [entry(0, bob(), 500, 1_100), kept()], 2),
    state(2_000, acc, [kept()], 2),
    GuardState { frozen: False, cancel_before: 1_150 },
  )
    |> with_outputs([pay(bob(), out)])
}

test control_brk_aud_01_prune_with_charged_outflow() {
  spend(prune_out_tx(100, 100), Prune)
}

test brk_aud_01_prune_drains_over_cap() fail {
  spend(prune_out_tx(900, 900), Prune)
}

test brk_aud_01_prune_outflow_not_charged() fail {
  spend(prune_out_tx(100, 0), Prune)
}

// --------------------------------- BRK-AUD-14 script recipient, datum at Execute

test brk_aud_14_queue_to_datum_keyed_script() fail {
  // The owner key queues a payment to an escrow-like script. At Execute the
  // builder would choose the output datum, and with it the beneficiary.
  let escrow = address.from_script(foreign_hash)
  let e = Pending { ..queued(1_900), recipient: escrow }
  spend(
    queue_tx(state(2_000, 0, [e], 1), unfrozen()),
    Queue { recipient: escrow, amount: 500 },
  )
}
