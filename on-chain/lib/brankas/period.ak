//// Brankas — period bucketing, vault outflow and the instant charge
//// (spec §5.2 G1, G3, G6).
////
//// Periods are `[start, end)` buckets anchored to multiples of `interval`,
//// exactly as the library's `lovelace_spending_period_limit`.

use aiken/collection/list
use aiken/interval.{Finite}
use brankas/types.{BrankasState}
use cardano/address.{Credential}
use cardano/assets.{AssetName, Lovelace}
use cardano/transaction.{Transaction, ValidityRange}
use contracts_library/smart_wallet/checks.{sum_at_credential}

/// spec §5.2 G1: the end of the `[start, end)` period containing `time`, the
/// next multiple of `interval` strictly greater than `time`.
///
/// Mirrors `period_end` in
/// `lovelace_spending_period_limit_logic.ak` (private in
/// contracts-library-aiken v0.2.0).
pub fn period_end(time: Int, interval: Int) -> Int {
  ( time / interval + 1 ) * interval
}

/// spec §5.2 G3: the vault's net lovelace outflow, input minus output summed
/// over the NFT-bearing UTxOs at `wallet` (T4). Lovelace paid in by other
/// inputs is not counted.
///
/// Mirrors `net_outflow` in
/// `lovelace_spending_period_limit_logic.ak` (private in
/// contracts-library-aiken v0.2.0).
pub fn net_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Lovelace {
  let input = sum_at_credential(
    list.map(self.inputs, fn(input) { input.output }),
    wallet,
    wallet_token_name,
  )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.lovelace_of(input) - assets.lovelace_of(output)
}

/// spec §5.2 G1 and G6, B1: charge `instant` lovelace to the period that
/// contains the whole validity range. Both bounds must be finite and lie in
/// one period; that period must not be older than `current.period`. Within
/// the stored period `acc_spend` accumulates, a later period starts from `0`,
/// and the result must stay within `max_instant`. `next.period` and
/// `next.acc_spend` must equal the rolled-forward values.
///
/// Same-period, rollover and history rules match
/// `lovelace_spending_period_limit_logic.validate_withdraw`.
pub fn charge_valid(
  validity_range: ValidityRange,
  interval: Int,
  max_instant: Lovelace,
  current: BrankasState,
  next: BrankasState,
  instant: Lovelace,
) -> Bool {
  expect Finite(lower) = validity_range.lower_bound.bound_type
  expect Finite(upper) = validity_range.upper_bound.bound_type
  let period = period_end(lower, interval)
  let same_period = if validity_range.upper_bound.is_inclusive {
    upper < period
  } else {
    upper <= period
  }
  let base = if current.period == period {
    current.acc_spend
  } else {
    0
  }
  let acc_spend = base + instant
  and {
    instant >= 0,
    same_period,
    period > 0,
    period >= current.period,
    acc_spend <= max_instant,
    next.period == period,
    next.acc_spend == acc_spend,
  }
}
