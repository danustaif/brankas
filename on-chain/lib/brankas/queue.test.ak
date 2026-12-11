//// Unit tests for `brankas/queue` (spec §5.3 to §5.6; B2, B3, B4, B6, B7,
//// B8, T3).

use aiken/interval.{Finite}
use aiken/primitive/bytearray
use brankas/period.{net_outflow}
use brankas/queue.{
  execute_valid, find_entry, paid_to, prune_valid, queue_unchanged, queue_valid,
  received_by, withdrawals_own,
}
use brankas/test_helpers.{
  alice, alice_key, bob, bob_key, delay, entry, external_input, foreign_hash,
  max_pending, output_reference, pay, spend_tx, state, unfrozen, vault_output,
  wallet, wallet_output, wallet_token, with_outputs,
}
use brankas/types.{BrankasState, GuardState, Pending}
use cardano/address.{
  Address, Inline, Pointer, Script, VerificationKey, from_script,
  with_delegation_key, with_delegation_script,
}
use cardano/transaction.{Input, Output, Transaction}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types

fn q(pending: List<Pending>, next_id: Int) -> BrankasState {
  state(0, 0, pending, next_id)
}

fn e0() -> Pending {
  entry(0, alice(), 100, 1_000)
}

fn e1() -> Pending {
  entry(1, bob(), 200, 1_100)
}

fn e2() -> Pending {
  entry(2, alice(), 300, 1_200)
}

// ---------------------------------------------------------------- Instant

test b8_instant_queue_unchanged_ok() {
  queue_unchanged(q([e0()], 1), q([e0()], 1))
}

test b8_instant_next_id_changed_rejected() fail {
  queue_unchanged(q([e0()], 1), q([e0()], 2))
}

test b8_instant_entry_dropped_rejected() fail {
  queue_unchanged(q([e0()], 1), q([], 1))
}

// ---------------------------------------------------------------- Queue

fn queue(
  current: BrankasState,
  next: BrankasState,
  amount: Int,
  upper: Int,
) -> Bool {
  queue_valid(current, next, wallet(), bob(), amount, upper, delay, max_pending)
}

test b3_queue_appends_entry_ok() {
  let new = Pending {
    id: 1,
    recipient: bob(),
    amount: 200,
    created_at: 1_100,
    release_after: 1_400,
  }
  queue(q([e0()], 1), q([e0(), new], 2), 200, 1_100)
}

test b3_queue_release_after_one_short_rejected() fail {
  let new = Pending {
    id: 1,
    recipient: bob(),
    amount: 200,
    created_at: 1_100,
    release_after: 1_399,
  }
  queue(q([e0()], 1), q([e0(), new], 2), 200, 1_100)
}

test b3_queue_created_at_backdated_rejected() fail {
  // created_at moved back before the upper bound to release earlier.
  let new = Pending {
    id: 1,
    recipient: bob(),
    amount: 200,
    created_at: 1_099,
    release_after: 1_399,
  }
  queue(q([e0()], 1), q([e0(), new], 2), 200, 1_100)
}

test b3_queue_created_at_forward_rejected() fail {
  let new = Pending {
    id: 1,
    recipient: bob(),
    amount: 200,
    created_at: 1_101,
    release_after: 1_401,
  }
  queue(q([e0()], 1), q([e0(), new], 2), 200, 1_100)
}

test queue_amount_one_ok() {
  queue(q([], 0), q([entry(0, bob(), 1, 1_100)], 1), 1, 1_100)
}

test queue_amount_zero_rejected() fail {
  queue(q([], 0), q([entry(0, bob(), 0, 1_100)], 1), 0, 1_100)
}

test queue_amount_negative_rejected() fail {
  queue(q([], 0), q([entry(0, bob(), -1, 1_100)], 1), -1, 1_100)
}

test b6_queue_up_to_max_pending_ok() {
  // 2 entries + 1 = max_pending (3).
  queue(
    q([e0(), e1()], 2),
    q([e0(), e1(), entry(2, bob(), 50, 1_200)], 3),
    50,
    1_200,
  )
}

test b6_queue_over_max_pending_rejected() fail {
  let full = [e0(), e1(), e2()]
  queue(
    q(full, 3),
    q(list_push(full, entry(3, bob(), 50, 1_300)), 4),
    50,
    1_300,
  )
}

test b8_queue_next_id_not_bumped_rejected() fail {
  queue(q([], 0), q([entry(0, bob(), 50, 1_100)], 0), 50, 1_100)
}

test b8_queue_entry_prepended_rejected() fail {
  queue(q([e0()], 1), q([entry(1, bob(), 50, 1_100), e0()], 2), 50, 1_100)
}

test b8_queue_reused_id_rejected() fail {
  queue(q([e0()], 1), q([e0(), entry(0, bob(), 50, 1_100)], 2), 50, 1_100)
}

test queue_to_vault_itself_rejected() fail {
  let vault = wallet_output(0, q([], 0)).address
  let new = Pending {
    id: 0,
    recipient: vault,
    amount: 50,
    created_at: 1_100,
    release_after: 1_400,
  }
  queue_valid(
    q([], 0),
    q([new], 1),
    wallet(),
    vault,
    50,
    1_100,
    delay,
    max_pending,
  )
}

// ------------------------------------------------- Queue recipient (BRK-SEC-03)

fn queue_to(recipient: Address) -> Bool {
  let new = Pending {
    id: 0,
    recipient,
    amount: 50,
    created_at: 1_100,
    release_after: 1_400,
  }
  queue_valid(
    q([], 0),
    q([new], 1),
    wallet(),
    recipient,
    50,
    1_100,
    delay,
    max_pending,
  )
}

fn oversized_hash() -> ByteArray {
  bytearray.from_int_big_endian(1, 4_000)
}

test brk_sec_03_queue_key_recipient_ok() {
  queue_to(bob())
}

test brk_sec_03_queue_key_recipient_inline_script_stake_ok() {
  queue_to(bob() |> with_delegation_script(foreign_hash))
}

// --------------------------------------- BRK-AUD-14 script recipient at Queue

test brk_aud_14_queue_script_recipient_rejected() fail {
  // Who can claim an output at a script address is decided by its datum,
  // which Execute does not fix: the Execute builder would pick the owner.
  queue_to(from_script(foreign_hash) |> with_delegation_key(bob_key))
}

test brk_aud_14_queue_key_recipient_with_key_stake_ok() {
  queue_to(bob() |> with_delegation_key(alice_key))
}

test brk_sec_03_queue_oversized_payment_hash_rejected() fail {
  queue_to(
    Address {
      payment_credential: VerificationKey(oversized_hash()),
      stake_credential: None,
    },
  )
}

test brk_sec_03_queue_short_script_hash_rejected() fail {
  queue_to(from_script(#"00"))
}

test brk_sec_03_queue_oversized_stake_hash_rejected() fail {
  queue_to(
    Address {
      ..bob(),
      stake_credential: Some(Inline(VerificationKey(oversized_hash()))),
    },
  )
}

test brk_sec_03_queue_pointer_stake_rejected() fail {
  queue_to(
    Address {
      ..bob(),
      stake_credential: Some(
        Pointer {
          slot_number: bytearray.to_int_big_endian(oversized_hash()),
          transaction_index: 0,
          certificate_index: 0,
        },
      ),
    },
  )
}

fn list_push(xs: List<Pending>, x: Pending) -> List<Pending> {
  when xs is {
    [] -> [x]
    [h, ..t] -> [h, ..list_push(t, x)]
  }
}

// ---------------------------------------------------------------- Execute

/// e0 pays alice 100, releasable at 1_300.
fn execute_tx(lower: Int, vault_out: Int, alice_out: Int) -> Transaction {
  spend_tx(
    1_000,
    vault_out,
    lower,
    lower,
    q([e0(), e1()], 2),
    q([e1()], 2),
    GuardState { frozen: False, cancel_before: 0 },
  )
    |> with_outputs([pay(alice(), alice_out)])
}

fn exec(
  tx: Transaction,
  next: BrankasState,
  e: Pending,
  cancel_before: Int,
) -> Bool {
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  execute_valid(
    tx,
    wallet(),
    wallet_token,
    q([e0(), e1()], 2),
    next,
    e,
    lower,
    cancel_before,
    net_outflow(tx, wallet(), wallet_token),
  )
}

test find_entry_present() {
  find_entry([e0(), e1()], 1) == Some(e1())
}

test find_entry_missing() {
  find_entry([e0(), e1()], 5) == None
}

test b2_execute_at_release_ok() {
  exec(execute_tx(1_300, 900, 100), q([e1()], 2), e0(), 0)
}

test b2_execute_one_ms_before_release_rejected() fail {
  exec(execute_tx(1_299, 900, 100), q([e1()], 2), e0(), 0)
}

test b4_execute_created_at_equal_cancel_before_ok() {
  exec(execute_tx(1_300, 900, 100), q([e1()], 2), e0(), 1_000)
}

test b4_execute_cancelled_rejected() fail {
  exec(execute_tx(1_300, 900, 100), q([e1()], 2), e0(), 1_001)
}

test b7_execute_recipient_short_by_one_rejected() fail {
  // The vault still sends 100, but only 99 reach the recipient.
  let tx = execute_tx(1_300, 900, 99) |> with_outputs([pay(bob(), 1)])
  exec(tx, q([e1()], 2), e0(), 0)
}

test b7_execute_recipient_split_outputs_ok() {
  let tx = execute_tx(1_300, 900, 60) |> with_outputs([pay(alice(), 40)])
  exec(tx, q([e1()], 2), e0(), 0)
}

test b7_execute_other_stake_address_not_counted() fail {
  let staked = with_delegation_key(alice(), bob_key)
  let tx = execute_tx(1_300, 900, 0) |> with_outputs([pay(staked, 100)])
  exec(tx, q([e1()], 2), e0(), 0)
}

test a3_execute_recipient_funded_externally_rejected() fail {
  // The vault keeps its lovelace; an outside input pays the recipient.
  let tx = execute_tx(1_300, 1_000, 100)
  let tx = Transaction { ..tx, inputs: [external_input(1, 100), ..tx.inputs] }
  exec(tx, q([e1()], 2), e0(), 0)
}

test a3_execute_outflow_above_amount_ok() {
  // 150 leaves the vault for a 100 entry; the extra 50 is charged as instant
  // by the caller.
  let tx = execute_tx(1_300, 850, 100) |> with_outputs([pay(bob(), 50)])
  exec(tx, q([e1()], 2), e0(), 0)
}

test a2_foreign_script_withdrawal_rejected() fail {
  let tx = execute_tx(1_300, 900, 100)
  let tx = Transaction {
    ..tx,
    withdrawals: [Pair(Script(foreign_hash), 0), ..tx.withdrawals],
  }
  exec(tx, q([e1()], 2), e0(), 0)
}

test a2_key_withdrawal_allowed() {
  let tx = execute_tx(1_300, 900, 100)
  let tx = Transaction {
    ..tx,
    withdrawals: [Pair(VerificationKey(alice_key), 0), ..tx.withdrawals],
  }
  exec(tx, q([e1()], 2), e0(), 0)
}

test a2_withdrawals_own_without_wallet_input_fails() fail {
  let tx = execute_tx(1_300, 900, 100)
  withdrawals_own(Transaction { ..tx, inputs: [] }, wallet(), wallet_token)
}

// ------------------------------------- Execute net to recipient (BRK-SEC-01)

const vault_b_hash = #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"

/// A library smart wallet with open deposits (`depositors = []`).
fn vault_b(lovelace: Int) -> Output {
  vault_output(
    vault_b_hash,
    lovelace,
    WalletDatum { spenders: [], depositors: [] },
  )
}

/// A legitimate 500 entry from this vault to vault B, released at 1_300.
fn to_vault_b() -> Pending {
  entry(0, from_script(vault_b_hash), 500, 1_000)
}

/// This vault releases 500 for `to_vault_b`; vault B is spent from `b_in` and
/// re-created with `b_out`; `extra` outputs are appended.
fn vault_b_tx(b_in: Int, b_out: Int, extra: List<Output>) -> Transaction {
  let tx = spend_tx(
    1_000,
    500,
    1_300,
    1_300,
    q([to_vault_b()], 1),
    q([], 1),
    unfrozen(),
  )
  Transaction {
    ..tx,
    inputs: [
      Input { output_reference: output_reference(5), output: vault_b(b_in) },
      ..tx.inputs
    ],
    outputs: list_concat([vault_b(b_out), ..tx.outputs], extra),
  }
}

fn exec_to_vault_b(tx: Transaction) -> Bool {
  execute_valid(
    tx,
    wallet(),
    wallet_token,
    q([to_vault_b()], 1),
    q([], 1),
    to_vault_b(),
    1_300,
    0,
    net_outflow(tx, wallet(), wallet_token),
  )
}

test brk_sec_01_recipient_recreated_unchanged_rejected() fail {
  // Vault B is spent with Deposit and re-created as it was; the 500 the vault
  // releases goes to bob. Gross outputs at B are 5_000, net gain is 0.
  exec_to_vault_b(vault_b_tx(5_000, 5_000, [pay(bob(), 500)]))
}

test brk_sec_01_recipient_recreated_one_short_rejected() fail {
  exec_to_vault_b(vault_b_tx(5_000, 5_499, [pay(bob(), 1)]))
}

test brk_sec_01_recipient_recreated_with_amount_ok() {
  // Vault B is spent and re-created with the 500 added: net gain 500.
  exec_to_vault_b(vault_b_tx(5_000, 5_500, []))
}

test brk_sec_01_recipient_paid_without_spending_it_ok() {
  let tx = spend_tx(
    1_000,
    500,
    1_300,
    1_300,
    q([to_vault_b()], 1),
    q([], 1),
    unfrozen(),
  )
    |> with_outputs([vault_b(500)])
  exec_to_vault_b(tx)
}

test brk_sec_01_recipient_credential_other_stake_spent_rejected() fail {
  // An input at the recipient's payment credential under another stake key
  // is still subtracted.
  let staked = vault_b(5_000)
  let staked = Output {
    ..staked,
    address: with_delegation_key(staked.address, bob_key),
  }
  let tx = spend_tx(
    1_000,
    500,
    1_300,
    1_300,
    q([to_vault_b()], 1),
    q([], 1),
    unfrozen(),
  )
  let tx = Transaction {
    ..tx,
    inputs: [
      Input { output_reference: output_reference(5), output: staked },
      ..tx.inputs
    ],
    outputs: [vault_b(5_000), pay(bob(), 500), ..tx.outputs],
  }
  exec_to_vault_b(tx)
}

test brk_sec_01_key_recipient_funds_fee_from_own_wallet_ok() {
  // alice's own input pays the fee; her change and the 100 share an output.
  // Only alice can spend her UTxO, so it is not subtracted.
  let tx = execute_tx(1_300, 900, 148)
  let alice_input = Input {
    output_reference: output_reference(6),
    output: pay(alice(), 50),
  }
  exec(
    Transaction { ..tx, inputs: [alice_input, ..tx.inputs] },
    q([e1()], 2),
    e0(),
    0,
  )
}

test brk_sec_01_received_by_script_nets_inputs() {
  received_by(vault_b_tx(5_000, 5_200, []), from_script(vault_b_hash)) == 200
}

fn list_concat(xs: List<Output>, ys: List<Output>) -> List<Output> {
  when xs is {
    [] -> ys
    [h, ..t] -> [h, ..list_concat(t, ys)]
  }
}

test b8_execute_keeps_order_of_others_ok() {
  // Remove the middle entry of three.
  let current = q([e0(), e1(), e2()], 3)
  let tx = execute_tx(1_400, 800, 0) |> with_outputs([pay(bob(), 200)])
  execute_valid(
    tx,
    wallet(),
    wallet_token,
    current,
    q([e0(), e2()], 3),
    e1(),
    1_400,
    0,
    200,
  )
}

test b8_execute_reorders_others_rejected() fail {
  let current = q([e0(), e1(), e2()], 3)
  let tx = execute_tx(1_400, 800, 0) |> with_outputs([pay(bob(), 200)])
  execute_valid(
    tx,
    wallet(),
    wallet_token,
    current,
    q([e2(), e0()], 3),
    e1(),
    1_400,
    0,
    200,
  )
}

test b8_execute_alters_other_entry_rejected() fail {
  let altered = Pending { ..e1(), recipient: alice() }
  exec(execute_tx(1_300, 900, 100), q([altered], 2), e0(), 0)
}

test b8_execute_entry_not_removed_rejected() fail {
  exec(execute_tx(1_300, 900, 100), q([e0(), e1()], 2), e0(), 0)
}

test b8_execute_next_id_changed_rejected() fail {
  exec(execute_tx(1_300, 900, 100), q([e1()], 3), e0(), 0)
}

// ---------------------------------------------------------------- Prune

fn cancelled_mix() -> List<Pending> {
  // created_at: 1_000, 1_100, 1_200; cancel_before 1_150 cancels e0 and e1.
  [e0(), e1(), e2()]
}

test b8_prune_drops_all_cancelled_ok() {
  prune_valid(q(cancelled_mix(), 3), q([e2()], 3), 1_150)
}

test b8_prune_nothing_cancelled_ok() {
  prune_valid(q(cancelled_mix(), 3), q(cancelled_mix(), 3), 1_000)
}

test b8_prune_drops_live_entry_rejected() fail {
  prune_valid(q(cancelled_mix(), 3), q([], 3), 1_150)
}

test b8_prune_keeps_cancelled_entry_rejected() fail {
  prune_valid(q(cancelled_mix(), 3), q([e1(), e2()], 3), 1_150)
}

test b8_prune_reorders_rejected() fail {
  prune_valid(q(cancelled_mix(), 3), q([e2(), e1()], 3), 1_100)
}

test b8_prune_next_id_changed_rejected() fail {
  prune_valid(q(cancelled_mix(), 3), q([e2()], 4), 1_150)
}

// ---------------------------------------------------------------- paid_to

test b7_paid_to_sums_exact_address_only() {
  paid_to([pay(alice(), 10), pay(bob(), 20), pay(alice(), 5)], alice()) == 15
}

test b7_paid_to_none_is_zero() {
  paid_to([pay(bob(), 20)], alice()) == 0
}
