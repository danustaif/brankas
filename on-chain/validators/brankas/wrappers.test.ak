//// Wiring tests for the two validator wrappers: each handler reaches the
//// intended rule with the parameters in spec order (spec §3, §5.1, §6).

use brankas/brankas_policy
use brankas/freeze_guard
use brankas/test_helpers.{
  alice, brankas_hash, delay, freeze_guard_hash, guard_policy, initial_state,
  interval_ms, max_instant, max_pending, pay, settings_token, spend_tx, state,
  unfrozen, wallet, wallet_input, wallet_output, wallet_token, with_outputs,
}
use brankas/types.{GuardState, Instant}
use cardano/address.{Script}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{Transaction, placeholder}

fn register_tx(
  hash: ByteArray,
  brankas: types.BrankasState,
) -> (Transaction, certificate.Certificate) {
  let cert = RegisterCredential { credential: Script(hash), deposit: Never }
  (
    Transaction {
      ..placeholder,
      outputs: [wallet_output(2_000_000, brankas)],
      certificates: [cert],
    },
    cert,
  )
}

fn publish_brankas(brankas: types.BrankasState, max_pending_param: Int) -> Bool {
  let (tx, cert) = register_tx(brankas_hash, brankas)
  brankas_policy.brankas_policy.publish(
    wallet(),
    wallet_token,
    guard_policy,
    settings_token,
    interval_ms,
    max_instant,
    delay,
    max_pending_param,
    Void,
    cert,
    tx,
  )
}

test publish_brankas_policy_initial_state_ok() {
  publish_brankas(initial_state(), max_pending)
}

test publish_brankas_policy_non_empty_state_rejected() fail {
  publish_brankas(state(0, 1, [], 0), max_pending)
}

test publish_brankas_policy_bad_params_rejected() fail {
  publish_brankas(initial_state(), 9)
}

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

test withdraw_brankas_policy_instant_ok() {
  brankas_policy.brankas_policy.withdraw(
    wallet(),
    wallet_token,
    guard_policy,
    settings_token,
    interval_ms,
    max_instant,
    delay,
    max_pending,
    Instant,
    Script(brankas_hash),
    instant_tx(unfrozen()),
  )
}

fn freeze_withdraw(guard: GuardState) -> Bool {
  freeze_guard.freeze_guard.withdraw(
    wallet(),
    wallet_token,
    guard_policy,
    settings_token,
    Void,
    Script(freeze_guard_hash),
    instant_tx(guard),
  )
}

test publish_freeze_guard_stateless_ok() {
  let (tx, cert) = register_tx(freeze_guard_hash, initial_state())
  freeze_guard.freeze_guard.publish(
    wallet(),
    wallet_token,
    guard_policy,
    settings_token,
    Void,
    cert,
    tx,
  )
}

test b5_freeze_guard_unfrozen_ok() {
  freeze_withdraw(unfrozen())
}

test b5_freeze_guard_frozen_rejected() fail {
  freeze_withdraw(GuardState { frozen: True, cancel_before: 0 })
}

// ------------------------------- BRK-AUD-13 unregistration outside the admin

/// An unsigned Deposit-shaped tx: the vault input and output (same non-initial
/// state), with `certs`. No signer, no spender withdrawal.
fn churn_tx(
  certs: List<certificate.Certificate>,
  keep_wallet: Bool,
) -> Transaction {
  let s = state(2_000, 100, [], 1)
  Transaction {
    ..placeholder,
    inputs: [wallet_input(1_000, s)],
    outputs: if keep_wallet {
      [wallet_output(2_000, s)]
    } else {
      []
    },
    certificates: certs,
  }
}

fn unreg(hash: ByteArray) -> certificate.Certificate {
  UnregisterCredential { credential: Script(hash), refund: Never }
}

fn legacy_reg(hash: ByteArray) -> certificate.Certificate {
  RegisterCredential { credential: Script(hash), deposit: Never }
}

fn publish_brankas_cert(cert: certificate.Certificate, tx: Transaction) -> Bool {
  brankas_policy.brankas_policy.publish(
    wallet(),
    wallet_token,
    guard_policy,
    settings_token,
    interval_ms,
    max_instant,
    delay,
    max_pending,
    Void,
    cert,
    tx,
  )
}

fn publish_freeze_cert(cert: certificate.Certificate, tx: Transaction) -> Bool {
  freeze_guard.freeze_guard.publish(
    wallet(),
    wallet_token,
    guard_policy,
    settings_token,
    Void,
    cert,
    tx,
  )
}

test brk_aud_13_brankas_churned_by_deposit_rejected() fail {
  let certs = [unreg(brankas_hash), legacy_reg(brankas_hash)]
  publish_brankas_cert(unreg(brankas_hash), churn_tx(certs, True))
}

test brk_aud_13_freeze_guard_churned_by_deposit_rejected() fail {
  let certs = [unreg(freeze_guard_hash), legacy_reg(freeze_guard_hash)]
  publish_freeze_cert(unreg(freeze_guard_hash), churn_tx(certs, True))
}

test control_brk_aud_13_brankas_unregistered_at_close() {
  // Close: the wallet input is spent and no wallet output remains.
  publish_brankas_cert(
    unreg(brankas_hash),
    churn_tx([unreg(brankas_hash)], False),
  )
}

test control_brk_aud_13_freeze_guard_unregistered_at_close() {
  publish_freeze_cert(
    unreg(freeze_guard_hash),
    churn_tx([unreg(freeze_guard_hash)], False),
  )
}
