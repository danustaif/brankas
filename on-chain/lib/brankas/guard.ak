//// Brankas — read the guardian's `GuardState` (spec §5.2 G4, §6).

use brankas/types.{GuardState}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

/// spec §5.2 G4: the `GuardState` held by the Settings Guard reference input,
/// located by its NFT (`has_nft_strict`, T9). Fails when that reference input
/// is missing, or when its `current` does not decode to `GuardState` (a
/// malformed guard fails closed).
pub fn read(
  self: Transaction,
  guard_policy: PolicyId,
  guard_token: AssetName,
) -> GuardState {
  let datum = get_settings_datum(self, guard_policy, guard_token)
  expect guard_state: GuardState = datum.current
  guard_state
}

/// spec §6 and §5.2 G4: the guardian has not frozen the vault (B5).
pub fn not_frozen(
  self: Transaction,
  guard_policy: PolicyId,
  guard_token: AssetName,
) -> Bool {
  !read(self, guard_policy, guard_token).frozen
}
