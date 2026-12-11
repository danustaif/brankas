//// Pins the on-chain encoding of the Brankas types (spec §4), which the
//// off-chain datum encoders mirror.

use aiken/builtin
use brankas/test_helpers.{alice, initial_state}
use brankas/types.{Execute, GuardState, Instant, Prune, Queue}

test encoding_instant_is_constr_0() {
  let d: Data = Instant
  d == builtin.constr_data(0, [])
}

test encoding_queue_is_constr_1() {
  let d: Data = Queue { recipient: alice(), amount: 5 }
  let recipient: Data = alice()
  d == builtin.constr_data(1, [recipient, builtin.i_data(5)])
}

test encoding_execute_is_constr_2() {
  let d: Data = Execute { id: 7 }
  d == builtin.constr_data(2, [builtin.i_data(7)])
}

test encoding_prune_is_constr_3() {
  let d: Data = Prune
  d == builtin.constr_data(3, [])
}

test encoding_guard_state() {
  let d: Data = GuardState { frozen: True, cancel_before: 42 }
  d == builtin.constr_data(0, [builtin.constr_data(1, []), builtin.i_data(42)])
}

test encoding_initial_state() {
  let d: Data = initial_state()
  d == builtin.constr_data(
    0,
    [
      builtin.i_data(0),
      builtin.i_data(0),
      builtin.list_data([]),
      builtin.i_data(0),
    ],
  )
}
