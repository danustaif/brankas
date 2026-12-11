//// Unit tests for `brankas/policy` (spec §5.1 to §5.6): registration checks
//// and every action branch through the full withdraw rule.

use aiken/math
use aiken/primitive/bytearray
use brankas/policy.{initial_state_valid, params_valid, validate_withdraw}
use brankas/test_helpers.{
  alice, bob, brankas_hash, delay, entry, foreign_hash, guard_policy,
  initial_state, interval_ms, max_instant, members_input, output_reference, pay,
  run, settings_token, spend_tx, state, unfrozen, vault_output, wallet,
  wallet_token, with_outputs,
}
use brankas/types.{
  BrankasState, Execute, GuardState, Instant, Pending, Prune, Queue,
}
use cardano/address.{Address, Pointer, Script, VerificationKey}
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{Input, Transaction}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types

fn frozen() -> GuardState {
  GuardState { frozen: True, cancel_before: 0 }
}

// ---------------------------------------------------------------- params_valid

test publish_params_valid_defaults() {
  params_valid(interval_ms, max_instant, delay, 3)
}

test publish_params_zero_interval_rejected() fail {
  params_valid(0, max_instant, delay, 3)
}

test publish_params_zero_max_instant_ok() {
  params_valid(interval_ms, 0, delay, 3)
}

test publish_params_negative_max_instant_rejected() fail {
  params_valid(interval_ms, -1, delay, 3)
}

test publish_params_zero_delay_rejected() fail {
  params_valid(interval_ms, max_instant, 0, 3)
}

test publish_params_zero_max_pending_rejected() fail {
  params_valid(interval_ms, max_instant, delay, 0)
}

test t6_publish_params_max_pending_eight_ok() {
  params_valid(interval_ms, max_instant, delay, 8)
}

test t6_publish_params_max_pending_nine_rejected() fail {
  params_valid(interval_ms, max_instant, delay, 9)
}

// ---------------------------------------------------------- initial_state_valid

fn initial(s: BrankasState) -> Bool {
  let d: Data = s
  initial_state_valid(d)
}

test publish_initial_state_ok() {
  initial(initial_state())
}

test publish_initial_period_set_rejected() fail {
  initial(state(1, 0, [], 0))
}

test publish_initial_acc_set_rejected() fail {
  initial(state(0, 1, [], 0))
}

test publish_initial_pending_set_rejected() fail {
  initial(state(0, 0, [entry(0, bob(), 1, 0)], 1))
}

test publish_initial_next_id_set_rejected() fail {
  initial(state(0, 0, [], 1))
}

test publish_initial_not_a_state_fails() fail {
  initial_state_valid(0)
}

// ---------------------------------------------------------------- Instant

/// Instant of 100 (the cap) in the period ending at 2_000.
fn instant_tx(guard: GuardState) -> Transaction {
  spend_tx(
    1_000,
    900,
    1_500,
    1_600,
    initial_state(),
    state(2_000, 100, [], 0),
    guard,
  )
    |> with_outputs([pay(alice(), 100)])
}

test b1_instant_at_cap_ok() {
  run(instant_tx(unfrozen()), Instant)
}

test b1_instant_cap_plus_one_rejected() fail {
  let tx = spend_tx(
    1_000,
    899,
    1_500,
    1_600,
    initial_state(),
    state(2_000, 101, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 101)])
  run(tx, Instant)
}

test b1_second_instant_over_cap_rejected() fail {
  let tx = spend_tx(
    1_000,
    999,
    1_500,
    1_600,
    state(2_000, 100, [], 0),
    state(2_000, 101, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), 1)])
  run(tx, Instant)
}

test b5_instant_frozen_rejected() fail {
  run(instant_tx(frozen()), Instant)
}

test t7_instant_with_deposit_certificate_rejected() fail {
  let tx = instant_tx(unfrozen())
  let tx = Transaction {
    ..tx,
    certificates: [
      RegisterCredential { credential: Script(foreign_hash), deposit: Never },
    ],
  }
  run(tx, Instant)
}

test g2_missing_wallet_output_fails() fail {
  let tx = instant_tx(unfrozen())
  run(Transaction { ..tx, outputs: [pay(alice(), 100)] }, Instant)
}

test g4_missing_guard_fails() fail {
  let tx = instant_tx(unfrozen())
  run(Transaction { ..tx, reference_inputs: [members_input()] }, Instant)
}

test params_invalid_at_withdraw_rejected() fail {
  validate_withdraw(
    instant_tx(unfrozen()),
    wallet(),
    wallet_token,
    brankas_hash,
    guard_policy,
    settings_token,
    interval_ms,
    max_instant,
    delay,
    9,
    Instant,
  )
}

// ---------------------------------------------------------------- Queue

fn queued() -> Pending {
  Pending {
    id: 0,
    recipient: bob(),
    amount: 500,
    created_at: 1_600,
    release_after: 1_900,
  }
}

/// Queue 500 to bob; the vault pays a 2 lovelace fee, charged as instant.
fn queue_tx(guard: GuardState, next: BrankasState) -> Transaction {
  spend_tx(1_000, 998, 1_500, 1_600, initial_state(), next, guard)
}

test b3_queue_ok() {
  run(
    queue_tx(unfrozen(), state(2_000, 2, [queued()], 1)),
    Queue { recipient: bob(), amount: 500 },
  )
}

test b3_queue_release_too_early_rejected() fail {
  let early = Pending { ..queued(), release_after: 1_899 }
  run(
    queue_tx(unfrozen(), state(2_000, 2, [early], 1)),
    Queue { recipient: bob(), amount: 500 },
  )
}

test b1_queue_fee_not_charged_rejected() fail {
  run(
    queue_tx(unfrozen(), state(2_000, 0, [queued()], 1)),
    Queue { recipient: bob(), amount: 500 },
  )
}

test brk_sec_03_queue_bloated_recipient_rejected() fail {
  // A 4 000-byte key hash and a 4 000-byte pointer: no ledger output can carry
  // this address, so the entry could only bloat the datum.
  let big = bytearray.from_int_big_endian(1, 4_000)
  let r = Address {
    payment_credential: VerificationKey(big),
    stake_credential: Some(
      Pointer {
        slot_number: bytearray.to_int_big_endian(big),
        transaction_index: 0,
        certificate_index: 0,
      },
    ),
  }
  let e = Pending {
    id: 0,
    recipient: r,
    amount: 1,
    created_at: 1_600,
    release_after: 1_900,
  }
  run(
    spend_tx(
      1_000,
      1_000,
      1_500,
      1_600,
      initial_state(),
      state(2_000, 0, [e], 1),
      unfrozen(),
    ),
    Queue { recipient: r, amount: 1 },
  )
}

// ------------------------------------- BRK-AUD-02 / BRK-AUD-05 amount bound

/// Queue `amount` to bob with no outflow: the entry holds `amount` as is.
fn queue_amount(amount: Int) -> Bool {
  let e = Pending { ..queued(), amount }
  run(
    spend_tx(
      1_000,
      1_000,
      1_500,
      1_600,
      initial_state(),
      state(2_000, 0, [e], 1),
      unfrozen(),
    ),
    Queue { recipient: bob(), amount },
  )
}

test brk_aud_02_queue_kilobyte_amount_rejected() fail {
  // About 7.5 KB of integer in the redeemer and in every later datum.
  queue_amount(math.pow2(60_000))
}

test brk_aud_05_queue_amount_two_pow_64_rejected() fail {
  queue_amount(math.pow2(64))
}

test brk_aud_05_queue_amount_total_supply_ok() {
  queue_amount(45_000_000_000_000_000)
}

test brk_aud_05_queue_amount_total_supply_plus_one_rejected() fail {
  queue_amount(45_000_000_000_000_001)
}

// ------------------------------------- BRK-AUD-14 script recipient at Queue

test brk_aud_14_queue_to_script_recipient_rejected() fail {
  let r = address.from_script(foreign_hash)
  let e = Pending { ..queued(), recipient: r }
  run(
    queue_tx(unfrozen(), state(2_000, 2, [e], 1)),
    Queue { recipient: r, amount: 500 },
  )
}

test b5_queue_frozen_rejected() fail {
  run(
    queue_tx(frozen(), state(2_000, 2, [queued()], 1)),
    Queue { recipient: bob(), amount: 500 },
  )
}

// ---------------------------------------------------------------- Execute

/// alice's 500 entry, created at 1_100 and releasable at 1_400.
fn alice_entry() -> Pending {
  entry(0, alice(), 500, 1_100)
}

fn execute_tx(
  guard: GuardState,
  vault_out: Int,
  next: BrankasState,
) -> Transaction {
  spend_tx(
    1_000,
    vault_out,
    1_500,
    1_600,
    state(2_000, 0, [alice_entry()], 1),
    next,
    guard,
  )
    |> with_outputs([pay(alice(), 500)])
}

test b2_execute_ok() {
  run(execute_tx(unfrozen(), 500, state(2_000, 0, [], 1)), Execute { id: 0 })
}

test b2_execute_unknown_id_fails() fail {
  run(execute_tx(unfrozen(), 500, state(2_000, 0, [], 1)), Execute { id: 1 })
}

test b4_execute_cancelled_rejected() fail {
  let guard = GuardState { frozen: False, cancel_before: 1_101 }
  run(execute_tx(guard, 500, state(2_000, 0, [], 1)), Execute { id: 0 })
}

test b5_execute_frozen_rejected() fail {
  run(execute_tx(frozen(), 500, state(2_000, 0, [], 1)), Execute { id: 0 })
}

test brk_sec_01_execute_to_recreated_wallet_rejected() fail {
  // The entry pays a library smart wallet with open deposits. The attacker
  // spends that wallet with `Deposit`, re-creates it unchanged and takes the
  // 500 the vault releases.
  let b = vault_output(
    #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0",
    5_000,
    WalletDatum { spenders: [], depositors: [] },
  )
  let tx = spend_tx(
    1_000,
    500,
    1_500,
    1_600,
    state(2_000, 0, [entry(0, b.address, 500, 1_100)], 1),
    state(2_000, 0, [], 1),
    unfrozen(),
  )
  run(
    Transaction {
      ..tx,
      inputs: [
        Input { output_reference: output_reference(5), output: b },
        ..tx.inputs
      ],
      outputs: [b, pay(bob(), 500), ..tx.outputs],
    },
    Execute { id: 0 },
  )
}

test b1_execute_extra_outflow_charged_ok() {
  let tx = execute_tx(unfrozen(), 450, state(2_000, 50, [], 1))
    |> with_outputs([pay(bob(), 50)])
  run(tx, Execute { id: 0 })
}

test b1_execute_extra_outflow_uncharged_rejected() fail {
  let tx = execute_tx(unfrozen(), 450, state(2_000, 0, [], 1))
    |> with_outputs([pay(bob(), 50)])
  run(tx, Execute { id: 0 })
}

test b1_execute_extra_outflow_cap_plus_one_rejected() fail {
  let tx = execute_tx(unfrozen(), 399, state(2_000, 101, [], 1))
    |> with_outputs([pay(bob(), 101)])
  run(tx, Execute { id: 0 })
}

// ---------------------------------------------------------------- Prune

fn prune_tx(guard: GuardState, next: BrankasState) -> Transaction {
  let current = state(
    2_000,
    0,
    [entry(0, bob(), 500, 1_100), entry(1, alice(), 300, 1_200)],
    2,
  )
  spend_tx(1_000, 1_000, 1_500, 1_600, current, next, guard)
}

test b4_prune_cancelled_ok() {
  let guard = GuardState { frozen: False, cancel_before: 1_150 }
  run(
    prune_tx(guard, state(2_000, 0, [entry(1, alice(), 300, 1_200)], 2)),
    Prune,
  )
}

test b8_prune_live_entry_rejected() fail {
  let guard = GuardState { frozen: False, cancel_before: 1_150 }
  run(prune_tx(guard, state(2_000, 0, [], 2)), Prune)
}

test b5_prune_frozen_rejected() fail {
  let guard = GuardState { frozen: True, cancel_before: 1_150 }
  run(
    prune_tx(guard, state(2_000, 0, [entry(1, alice(), 300, 1_200)], 2)),
    Prune,
  )
}

// ------------------------------------------- BRK-AUD-01 Prune outflow (G6)

/// Prune that drops bob's cancelled entry (as `prune_tx`) while `out` of the
/// vault's 1_000 leaves to bob, writing `acc` as the next acc_spend.
fn prune_outflow_tx(out: Int, acc: Int) -> Transaction {
  let current = state(
    2_000,
    0,
    [entry(0, bob(), 500, 1_100), entry(1, alice(), 300, 1_200)],
    2,
  )
  let next = state(2_000, acc, [entry(1, alice(), 300, 1_200)], 2)
  let guard = GuardState { frozen: False, cancel_before: 1_150 }
  spend_tx(1_000, 1_000 - out, 1_500, 1_600, current, next, guard)
    |> with_outputs([pay(bob(), out)])
}

test brk_aud_01_prune_outflow_charged_ok() {
  run(prune_outflow_tx(50, 50), Prune)
}

test brk_aud_01_prune_outflow_over_cap_rejected() fail {
  run(prune_outflow_tx(101, 101), Prune)
}

test brk_aud_01_prune_outflow_uncharged_rejected() fail {
  run(prune_outflow_tx(50, 0), Prune)
}

test brk_aud_01_prune_drain_rejected() fail {
  run(prune_outflow_tx(1_000, 1_000), Prune)
}

test brk_aud_01_prune_outflow_rolls_period_ok() {
  // The stored period (1_000) is over: the charge starts a new one at 2_000.
  let guard = GuardState { frozen: False, cancel_before: 1_150 }
  let current = state(
    1_000,
    100,
    [entry(0, bob(), 500, 1_100), entry(1, alice(), 300, 1_200)],
    2,
  )
  let next = state(2_000, 40, [entry(1, alice(), 300, 1_200)], 2)
  spend_tx(1_000, 960, 1_500, 1_600, current, next, guard)
    |> with_outputs([pay(bob(), 40)])
    |> run(Prune)
}
