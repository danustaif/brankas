//// Property tests for the `brankas_policy` withdraw rule (spec §11 B1, B2,
//// B4, B8). Each property labels accepted and rejected cases, and its
//// generator reaches the `±1` boundary with `fuzz.either`.

use aiken/collection/list
use aiken/fuzz
use brankas/test_helpers.{
  alice, bob, entry, max_instant, pay, run, spend_tx, state, unfrozen,
  with_outputs,
}
use brankas/types.{
  BrankasAction, BrankasState, Execute, GuardState, Instant, Pending, Prune,
  Queue,
}
use cardano/transaction.{Transaction}

fn label(ok: Bool) {
  fuzz.label_if(@"accepted", ok)
  fuzz.label_if(@"rejected", !ok)
}

// ---------------------------------------------------------------- B1

/// `(acc, amount)`: 0..=max_instant already charged, then an Instant of
/// `amount`, often exactly at or one over the remaining cap.
fn b1_case() -> Fuzzer<(Int, Int)> {
  fuzz.and_then(
    fuzz.int_between(0, max_instant),
    fn(acc) {
      fuzz.map(
        fuzz.either3(
          fuzz.constant(max_instant - acc),
          fuzz.constant(max_instant - acc + 1),
          fuzz.int_between(0, 2 * max_instant),
        ),
        fn(amount) { (acc, amount) },
      )
    },
  )
}

test prop_b1_instant_never_exceeds_cap((acc, amount) via b1_case()) {
  let tx = spend_tx(
    1_000,
    1_000 - amount,
    1_500,
    1_600,
    state(2_000, acc, [], 0),
    state(2_000, acc + amount, [], 0),
    unfrozen(),
  )
    |> with_outputs([pay(alice(), amount)])
  let ok = run(tx, Instant)
  label(ok)
  ok == ( acc + amount <= max_instant )
}

// ---------------------------------------------------------------- B2, B4

/// alice's 500 entry, created at 1_100 and releasable at 1_400.
fn queued() -> Pending {
  entry(0, alice(), 500, 1_100)
}

/// Execute `queued` over [lower, lower] under `cancel_before`.
fn execute(lower: Int, cancel_before: Int) -> Bool {
  let tx = spend_tx(
    1_000,
    500,
    lower,
    lower,
    state(2_000, 0, [queued()], 1),
    state(2_000, 0, [], 1),
    GuardState { frozen: False, cancel_before },
  )
    |> with_outputs([pay(alice(), 500)])
  run(tx, Execute { id: 0 })
}

test prop_b2_execute_before_release_rejected(
  lower via fuzz.either3(
    fuzz.constant(1_399),
    fuzz.constant(1_400),
    fuzz.int_between(1_000, 1_999),
  ),
) {
  let ok = execute(lower, 0)
  label(ok)
  ok == ( lower >= queued().release_after )
}

test prop_b4_cancelled_never_executes(
  cancel_before via fuzz.either3(
    fuzz.constant(1_100),
    fuzz.constant(1_101),
    fuzz.int_between(0, 3_000),
  ),
) {
  let ok = execute(1_500, cancel_before)
  label(ok)
  ok == ( queued().created_at >= cancel_before )
}

// ---------------------------------------------------------------- B8

/// An entry every action keeps.
fn kept() -> Pending {
  entry(1, bob(), 300, 1_200)
}

/// A valid transition for action `ix` (0 Instant, 1 Queue, 2 Execute,
/// 3 Prune) whose next state is passed through `tweak`.
fn transition(
  ix: Int,
  tweak: fn(BrankasState) -> BrankasState,
) -> (Transaction, BrankasAction) {
  let cancelled = entry(0, alice(), 500, 1_100)
  let new = Pending {
    id: 2,
    recipient: bob(),
    amount: 500,
    created_at: 1_600,
    release_after: 1_900,
  }
  let tx = fn(vault_out, current, next, cancel_before) {
    spend_tx(
      1_000,
      vault_out,
      1_500,
      1_600,
      current,
      tweak(next),
      GuardState { frozen: False, cancel_before },
    )
  }
  when ix is {
    0 ->
      (
        tx(900, state(2_000, 0, [kept()], 2), state(2_000, 100, [kept()], 2), 0)
          |> with_outputs([pay(alice(), 100)]),
        Instant,
      )
    1 ->
      (
        tx(
          1_000,
          state(2_000, 0, [kept()], 2),
          state(2_000, 0, [kept(), new], 3),
          0,
        ),
        Queue { recipient: bob(), amount: 500 },
      )
    2 ->
      (
        tx(
          500,
          state(2_000, 0, [cancelled, kept()], 2),
          state(2_000, 0, [kept()], 2),
          0,
        )
          |> with_outputs([pay(alice(), 500)]),
        Execute { id: 0 },
      )
    _ ->
      (
        tx(
          1_000,
          state(2_000, 0, [cancelled, kept()], 2),
          state(2_000, 0, [kept()], 2),
          1_150,
        ),
        Prune,
      )
  }
}

/// Shift the kept entry's `field` (0 `next_id`, 1 `amount`, 2
/// `release_after`, 3 `created_at`) by `delta`.
fn shift(field: Int, delta: Int) -> fn(BrankasState) -> BrankasState {
  fn(s: BrankasState) {
    let move = fn(p: Pending) {
      if p.id != kept().id {
        p
      } else {
        when field is {
          1 -> Pending { ..p, amount: p.amount + delta }
          2 -> Pending { ..p, release_after: p.release_after + delta }
          _ -> Pending { ..p, created_at: p.created_at + delta }
        }
      }
    }
    if field == 0 {
      BrankasState { ..s, next_id: s.next_id + delta }
    } else {
      BrankasState { ..s, pending: list.map(s.pending, move) }
    }
  }
}

test prop_b8_state_transition_only_by_action(
  (ix, field, delta) via fuzz.tuple3(
    fuzz.int_between(0, 3),
    fuzz.int_between(0, 3),
    fuzz.either(fuzz.constant(0), fuzz.int_between(-3, 3)),
  ),
) {
  let (tx, action) = transition(ix, shift(field, delta))
  let ok = run(tx, action)
  label(ok)
  ok == ( delta == 0 )
}
