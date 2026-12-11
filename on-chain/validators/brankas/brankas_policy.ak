//// `brankas_policy`: the stateful spender script holding the per-period
//// instant cap and the delayed withdrawal queue in the vault datum (spec §5).
//// Logic lives in `brankas/policy`; this file only wires it in.

use brankas/policy.{initial_state_valid, params_valid, validate_withdraw}
use brankas/types.{BrankasAction}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, Lovelace, PolicyId}
use cardano/certificate.{Certificate, UnregisterCredential}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal

/// Delegated Brankas policy (withdraw-0). Registration requires valid
/// parameters and the empty initial state (spec §5.1); every spend runs one
/// `BrankasAction` (spec §5.2 to §5.6).
validator brankas_policy(
  wallet: Credential,
  wallet_token_name: AssetName,
  guard_policy: PolicyId,
  guard_token: AssetName,
  interval: Int,
  max_instant: Lovelace,
  delay: Int,
  max_pending: Int,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    when certificate is {
      // spec §5.1 (2), BRK-AUD-13: only when the script leaves the wallet
      // (admin UpdatePermissions or Close). The library also accepts a
      // re-registration in the same transaction, which a witness-free legacy
      // certificate satisfies inside any unsigned Deposit.
      UnregisterCredential { credential: Script(own_hash), .. } ->
        withdrawal.own_withdrawal_removed(
          self,
          wallet,
          wallet_token_name,
          own_hash,
        )
      _ ->
        withdrawal.reference_publish(
          certificate,
          self,
          wallet,
          wallet_token_name,
          withdrawal.Spender,
          fn(d) {
            params_valid(interval, max_instant, delay, max_pending) && initial_state_valid(
              d,
            )
          },
        )
    }
  }

  withdraw(action: BrankasAction, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    validate_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      guard_policy,
      guard_token,
      interval,
      max_instant,
      delay,
      max_pending,
      action,
    )
  }

  else(_) {
    fail
  }
}
