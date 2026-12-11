//// Brankas — fixtures shared by the unit, property and adversarial tests.
////
//// A vault is one NFT-bearing UTxO at `wallet_hash` whose inline
//// `WalletDatum` lists the four spender scripts (`fee_cap`,
//// `asset_allow_list`, `freeze_guard`, `brankas_policy`) and the one depositor
//// script (`asset_deposit_allow_list`, spec §4.4). Settings Members and
//// Settings Guard are reference inputs holding 2 ADA plus exactly their NFT,
//// as `has_nft_strict` requires.

use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use brankas/policy
use brankas/types.{BrankasAction, BrankasState, GuardState, Pending}
use cardano/address.{Address, Credential, Script, from_script}
use cardano/assets.{Lovelace, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletConfig,
  WalletDatum} as wallet_types

// ---------------------------------------------------------------- constants

pub const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

/// The vault (smart wallet) script hash, which is also its NFT policy.
pub const wallet_hash =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

pub const wallet_token = "wallet"

/// Spender script hashes stored in the vault datum.
pub const fee_cap_hash =
  #"56565656565656565656565656565656565656565656565656565656"

pub const allow_list_hash =
  #"55555555555555555555555555555555555555555555555555555555"

pub const freeze_guard_hash =
  #"f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"

pub const brankas_hash =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

/// The vault's depositor script (`asset_deposit_allow_list`, `allowed = []`).
pub const deposit_allow_hash =
  #"57575757575757575757575757575757575757575757575757575757"

/// A script that is not one of the vault's spenders.
pub const foreign_hash =
  #"e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"

pub const members_policy =
  #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

pub const guard_policy =
  #"c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2"

pub const settings_token = "settings"

pub const owner = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

pub const alice_key =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

pub const bob_key = #"a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3"

/// `brankas_policy` parameters used by the tests: 1 s periods, 100 lovelace
/// per period, 300 ms delay, at most 3 entries.
pub const interval_ms = 1_000

pub const max_instant = 100

pub const delay = 300

pub const max_pending = 3

// ---------------------------------------------------------------- values

pub fn wallet() -> Credential {
  Script(wallet_hash)
}

pub fn alice() -> Address {
  address.from_verification_key(alice_key)
}

pub fn bob() -> Address {
  address.from_verification_key(bob_key)
}

pub fn state(
  period: Int,
  acc_spend: Int,
  pending: List<Pending>,
  next_id: Int,
) -> BrankasState {
  BrankasState { period, acc_spend, pending, next_id }
}

pub fn initial_state() -> BrankasState {
  state(0, 0, [], 0)
}

/// A queued entry created at `created_at`, releasable `delay` later.
pub fn entry(
  id: Int,
  recipient: Address,
  amount: Lovelace,
  created_at: Int,
) -> Pending {
  Pending {
    id,
    recipient,
    amount,
    created_at,
    release_after: created_at + delay,
  }
}

pub fn unfrozen() -> GuardState {
  GuardState { frozen: False, cancel_before: 0 }
}

pub fn output_reference(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

// ---------------------------------------------------------------- vault UTxO

/// The vault's `spenders` map holding `brankas` as the policy's state.
pub fn spenders(brankas: BrankasState) -> Pairs<ScriptHash, Data> {
  let stateless: Data = 0
  let brankas_data: Data = brankas
  [
    Pair(fee_cap_hash, stateless), Pair(allow_list_hash, stateless),
    Pair(freeze_guard_hash, stateless), Pair(brankas_hash, brankas_data),
  ]
}

/// The vault's `depositors` map (spec §4.4): the deposit allow-list only.
pub fn depositors() -> Pairs<ScriptHash, Data> {
  let stateless: Data = 0
  [Pair(deposit_allow_hash, stateless)]
}

/// An NFT-bearing smart wallet UTxO at `hash` holding `lovelace`.
pub fn vault_output(
  hash: ScriptHash,
  lovelace: Lovelace,
  datum: WalletDatum,
) -> Output {
  Output {
    address: from_script(hash),
    value: assets.from_lovelace(lovelace) |> assets.add(hash, wallet_token, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// The NFT-bearing vault UTxO with `lovelace` and `brankas` as policy state.
pub fn wallet_output(lovelace: Lovelace, brankas: BrankasState) -> Output {
  vault_output(
    wallet_hash,
    lovelace,
    WalletDatum { spenders: spenders(brankas), depositors: depositors() },
  )
}

pub fn wallet_input(lovelace: Lovelace, brankas: BrankasState) -> Input {
  Input {
    output_reference: output_reference(0),
    output: wallet_output(lovelace, brankas),
  }
}

/// A plain payment of `lovelace` to `address`.
pub fn pay(address: Address, lovelace: Lovelace) -> Output {
  Output {
    address,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// An outside input (not the vault) holding `lovelace`.
pub fn external_input(index: Int, lovelace: Lovelace) -> Input {
  Input {
    output_reference: output_reference(index),
    output: pay(bob(), lovelace),
  }
}

// ---------------------------------------------------------------- settings

/// A settings UTxO: 2 ADA plus exactly the NFT `policy.settings_token`, with
/// `current` as the active value.
pub fn settings_input(index: Int, policy: PolicyId, current: Data) -> Input {
  Input {
    output_reference: output_reference(index),
    output: Output {
      address: from_script(policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(policy, settings_token, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

/// Settings Members: the owner alone, threshold 1.
pub fn members_input() -> Input {
  let members: List<VerificationKeyHash> = [owner]
  let config: Data = WalletConfig { members, threshold: 1 }
  settings_input(8, members_policy, config)
}

/// Settings Guard holding `guard`.
pub fn guard_input(guard: GuardState) -> Input {
  let current: Data = guard
  settings_input(9, guard_policy, current)
}

// ---------------------------------------------------------------- transactions

/// One withdraw-0 per spender script, as the vault's `Spend` requires.
pub fn spender_withdrawals() -> Pairs<Credential, Lovelace> {
  [
    Pair(Script(fee_cap_hash), 0),
    Pair(Script(allow_list_hash), 0),
    Pair(Script(freeze_guard_hash), 0),
    Pair(Script(brankas_hash), 0),
  ]
}

/// A vault `Spend` over `[lower, upper]` that moves the vault from
/// `in_lovelace` with state `current` to `out_lovelace` with state `next`,
/// signed by the owner and reading Settings Members and Settings Guard.
pub fn spend_tx(
  in_lovelace: Lovelace,
  out_lovelace: Lovelace,
  lower: Int,
  upper: Int,
  current: BrankasState,
  next: BrankasState,
  guard: GuardState,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(in_lovelace, current)],
    reference_inputs: [members_input(), guard_input(guard)],
    outputs: [wallet_output(out_lovelace, next)],
    withdrawals: spender_withdrawals(),
    validity_range: interval.between(lower, upper),
    extra_signatories: [owner],
  }
}

/// `tx` with `extra` appended to its outputs.
pub fn with_outputs(tx: Transaction, extra: List<Output>) -> Transaction {
  Transaction { ..tx, outputs: list.concat(tx.outputs, extra) }
}

/// Run the `brankas_policy` withdraw rule with the test parameters.
pub fn run(tx: Transaction, action: BrankasAction) -> Bool {
  policy.validate_withdraw(
    tx,
    wallet(),
    wallet_token,
    brankas_hash,
    guard_policy,
    settings_token,
    interval_ms,
    max_instant,
    delay,
    max_pending,
    action,
  )
}
