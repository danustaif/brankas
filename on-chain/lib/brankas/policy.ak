//// Brankas — `brankas_policy` rules: registration (spec §5.1) and the
//// withdraw rule run on every vault `Spend` (spec §5.2 to §5.6). The
//// validator in `validators/brankas/brankas_policy.ak` only wires these in.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use brankas/guard
use brankas/period.{charge_valid, net_outflow}
use brankas/queue
use brankas/types.{BrankasAction, BrankasState, Execute, Instant, Prune, Queue}
use cardano/address.{Credential}
use cardano/assets.{AssetName, Lovelace, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/hidden_outflow_logic.{
  no_hidden_outflows,
}

/// The most entries a queue may ever hold, whatever `max_pending` is (T6).
pub const max_pending_limit = 8

/// spec §5.1: the parameters are usable: `interval > 0`, `max_instant >= 0`,
/// `delay > 0` and `0 < max_pending <= 8`.
pub fn params_valid(
  interval: Int,
  max_instant: Lovelace,
  delay: Int,
  max_pending: Int,
) -> Bool {
  and {
    interval > 0,
    max_instant >= 0,
    delay > 0,
    max_pending > 0,
    max_pending <= max_pending_limit,
  }
}

/// spec §5.1: the state a vault must store when adding the script is exactly
/// `BrankasState { period: 0, acc_spend: 0, pending: [], next_id: 0 }`.
pub fn initial_state_valid(data: Data) -> Bool {
  expect state: BrankasState = data
  and {
    state.period == 0,
    state.acc_spend == 0,
    list.is_empty(state.pending),
    state.next_id == 0,
  }
}

/// spec §5.2 and §5.3 to §5.6: validate one vault `Spend` under `action`.
/// G1 finite bounds in one period, G2 old and new state from the NFT-bearing
/// wallet input and output, G3 outflow at the NFT-bearing UTxOs only, G4 not
/// frozen, G5 no hidden outflows, G6 period roll-forward; then the per-action
/// rule, with the instant part of the outflow charged against `max_instant`
/// (B1): the whole outflow for `Instant`, `Queue` and `Prune`, and
/// `outflow - amount` for `Execute`.
pub fn validate_withdraw(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  guard_policy: PolicyId,
  guard_token: AssetName,
  interval: Int,
  max_instant: Lovelace,
  delay: Int,
  max_pending: Int,
  action: BrankasAction,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  expect current: BrankasState = withdrawal.own_withdrawal_data_in(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  expect next: BrankasState = withdrawal.own_withdrawal_data(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  let guard_state = guard.read(self, guard_policy, guard_token)
  let outflow = net_outflow(self, wallet, wallet_token_name)
  let charge = fn(instant) {
    charge_valid(
      self.validity_range,
      interval,
      max_instant,
      current,
      next,
      instant,
    )
  }
  let action_valid = when action is {
    Instant -> and {
        queue.queue_unchanged(current, next),
        charge(outflow),
      }
    Queue { recipient, amount } -> and {
        queue.queue_valid(
          current,
          next,
          wallet,
          recipient,
          amount,
          upper,
          delay,
          max_pending,
        ),
        charge(outflow),
      }
    Execute { id } -> {
      expect Some(entry) = queue.find_entry(current.pending, id)
      and {
        queue.execute_valid(
          self,
          wallet,
          wallet_token_name,
          current,
          next,
          entry,
          lower,
          guard_state.cancel_before,
          outflow,
        ),
        charge(outflow - entry.amount),
      }
    }
    Prune -> and {
        queue.prune_valid(current, next, guard_state.cancel_before),
        charge(outflow),
      }
  }
  and {
    params_valid(interval, max_instant, delay, max_pending),
    !guard_state.frozen,
    no_hidden_outflows(self),
    action_valid,
  }
}
