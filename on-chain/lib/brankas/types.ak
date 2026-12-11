//// Brankas — on-chain types (spec §4).
////
//// Constructor order is part of the on-chain encoding and is mirrored by the
//// off-chain datum encoders: do not reorder.

use cardano/address.{Address}
use cardano/assets.{Lovelace}

/// The `current` value of the Settings Guard instance (spec §4, §6).
pub type GuardState {
  /// While `True`, every `Spend` of the vault is rejected (B5).
  frozen: Bool,
  /// POSIX ms. An entry with `created_at < cancel_before` is cancelled (B4).
  cancel_before: Int,
}

/// One queued large withdrawal (spec §4, §7). Funds stay in the vault until
/// `Execute`.
pub type Pending {
  id: Int,
  recipient: Address,
  /// `> 0`.
  amount: Lovelace,
  /// The upper validity bound of the `Queue` transaction.
  created_at: Int,
  /// `created_at + delay`.
  release_after: Int,
}

/// The mutable `Data` `brankas_policy` keeps under its own hash in the wallet
/// datum's `spenders` map (spec §4).
pub type BrankasState {
  /// End (POSIX ms) of the charged period; `0` = no period started yet.
  period: Int,
  /// Instant lovelace already charged to `period`.
  acc_spend: Int,
  pending: List<Pending>,
  next_id: Int,
}

/// Redeemer of the `brankas_policy` withdraw handler (spec §5.3 to §5.6).
/// `Instant` encodes as `Constr 0 []`, the redeemer the library's generic
/// withdraw-0 invocation sends.
pub type BrankasAction {
  Instant
  Queue { recipient: Address, amount: Lovelace }
  Execute { id: Int }
  Prune
}
