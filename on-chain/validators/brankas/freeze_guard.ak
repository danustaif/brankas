//// `freeze_guard`: a stateless spender script that rejects every vault
//// `Spend` while the guardian's Settings Guard says `frozen` (spec §6, B5).
//// Logic lives in `brankas/guard`; this file only wires it in.

use brankas/guard
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, UnregisterCredential}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal

/// Delegated freeze guard (withdraw-0). Registration requires the canonical
/// stateless `Data` (`0`); every spend requires the Settings Guard reference
/// input to hold `frozen == False`.
validator freeze_guard(
  wallet: Credential,
  wallet_token_name: AssetName,
  guard_policy: PolicyId,
  guard_token: AssetName,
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
          withdrawal.stateless_data_valid,
        )
    }
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      fn(t) { guard.not_frozen(t, guard_policy, guard_token) },
    )
  }

  else(_) {
    fail
  }
}
