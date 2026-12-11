//// Unit tests for `brankas/guard` (spec §5.2 G4, §6).

use brankas/guard.{not_frozen, read}
use brankas/test_helpers.{
  guard_input, guard_policy, members_input, output_reference, settings_input,
  settings_token, unfrozen,
}
use brankas/types.{GuardState}
use cardano/address.{from_script}
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use contracts_library/settings/types.{SettingsDatum} as settings_types

fn with_refs(refs: List<Input>) -> Transaction {
  Transaction { ..placeholder, reference_inputs: refs }
}

test g4_read_guard_state() {
  let g = GuardState { frozen: False, cancel_before: 1_234 }
  read(
    with_refs([members_input(), guard_input(g)]),
    guard_policy,
    settings_token,
  ) == g
}

test b5_not_frozen_when_unfrozen() {
  not_frozen(with_refs([guard_input(unfrozen())]), guard_policy, settings_token)
}

test b5_frozen_rejected() {
  !not_frozen(
    with_refs([guard_input(GuardState { frozen: True, cancel_before: 0 })]),
    guard_policy,
    settings_token,
  )
}

test t9_guard_missing_fails() fail {
  not_frozen(with_refs([members_input()]), guard_policy, settings_token)
}

test t9_guard_without_nft_fails() fail {
  let current: Data = unfrozen()
  let fake = Input {
    output_reference: output_reference(9),
    output: Output {
      address: from_script(guard_policy),
      value: assets.from_lovelace(2_000_000),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
  not_frozen(with_refs([fake]), guard_policy, settings_token)
}

test t9_guard_with_extra_token_fails() fail {
  let Input { output_reference, output } = guard_input(unfrozen())
  let polluted = Input {
    output_reference,
    output: Output {
      ..output,
      value: assets.add(output.value, guard_policy, "other", 1),
    },
  }
  not_frozen(with_refs([polluted]), guard_policy, settings_token)
}

test a6_malformed_guard_state_fails_closed() fail {
  let malformed: Data = 0
  not_frozen(
    with_refs([settings_input(9, guard_policy, malformed)]),
    guard_policy,
    settings_token,
  )
}
