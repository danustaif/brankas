//// Unit tests for `brankas/period` (spec §5.2 G1, G3, G6; B1, T4, T5).

use aiken/interval.{Interval}
use brankas/period.{charge_valid, net_outflow, period_end}
use brankas/test_helpers.{
  alice, external_input, initial_state, interval_ms, max_instant, pay, state,
  wallet, wallet_input, wallet_output, wallet_token,
}
use brankas/types.{BrankasState}
use cardano/transaction.{Transaction, ValidityRange, placeholder}

fn s(period: Int, acc_spend: Int) -> BrankasState {
  state(period, acc_spend, [], 0)
}

fn charge(
  range: ValidityRange,
  current: BrankasState,
  next: BrankasState,
  instant: Int,
) -> Bool {
  charge_valid(range, interval_ms, max_instant, current, next, instant)
}

// ---------------------------------------------------------------- period_end

test g1_period_end_mid_period() {
  period_end(1_500, 1_000) == 2_000
}

test g1_period_end_at_boundary_is_next_period() {
  period_end(2_000, 1_000) == 3_000
}

test g1_period_end_zero_time() {
  period_end(0, 1_000) == 1_000
}

test g1_period_end_one_before_boundary() {
  period_end(1_999, 1_000) == 2_000
}

// ---------------------------------------------------------------- net_outflow

test g3_net_outflow_counts_vault_delta() {
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(1_000, initial_state())],
    outputs: [wallet_output(900, initial_state()), pay(alice(), 100)],
  }
  net_outflow(tx, wallet(), wallet_token) == 100
}

test g3_net_outflow_zero() {
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(1_000, initial_state())],
    outputs: [wallet_output(1_000, initial_state())],
  }
  net_outflow(tx, wallet(), wallet_token) == 0
}

test t4_net_outflow_ignores_external_funding() {
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(1_000, initial_state()), external_input(1, 500)],
    outputs: [wallet_output(900, initial_state()), pay(alice(), 600)],
  }
  net_outflow(tx, wallet(), wallet_token) == 100
}

test t4_net_outflow_ignores_nftless_wallet_output() {
  let nftless = pay(wallet_output(0, initial_state()).address, 50)
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(1_000, initial_state())],
    outputs: [wallet_output(900, initial_state()), nftless],
  }
  net_outflow(tx, wallet(), wallet_token) == 100
}

// ---------------------------------------------------------------- charge_valid

test b1_instant_at_cap_ok() {
  charge(interval.between(1_500, 1_600), s(2_000, 60), s(2_000, 100), 40)
}

test b1_instant_cap_plus_one_rejected() fail {
  charge(interval.between(1_500, 1_600), s(2_000, 60), s(2_000, 101), 41)
}

test b1_first_period_at_cap_ok() {
  charge(interval.between(1_500, 1_600), s(0, 0), s(2_000, 100), 100)
}

test b1_first_period_cap_plus_one_rejected() fail {
  charge(interval.between(1_500, 1_600), s(0, 0), s(2_000, 101), 101)
}

test b1_zero_instant_keeps_acc() {
  charge(interval.between(1_500, 1_600), s(2_000, 100), s(2_000, 100), 0)
}

test b1_negative_instant_rejected() fail {
  charge(interval.between(1_500, 1_600), s(2_000, 60), s(2_000, 59), -1)
}

test b1_zero_cap_allows_only_zero() {
  and {
    charge_valid(
      interval.between(1_500, 1_600),
      interval_ms,
      0,
      s(0, 0),
      s(2_000, 0),
      0,
    ),
    !charge_valid(
      interval.between(1_500, 1_600),
      interval_ms,
      0,
      s(0, 0),
      s(2_000, 1),
      1,
    ),
  }
}

test g6_rollover_resets_acc() {
  charge(interval.between(2_000, 2_100), s(2_000, 100), s(3_000, 30), 30)
}

test g6_rollover_keeping_old_acc_rejected() fail {
  charge(interval.between(2_000, 2_100), s(2_000, 100), s(3_000, 130), 30)
}

test g6_wrong_next_period_rejected() fail {
  charge(interval.between(1_500, 1_600), s(2_000, 0), s(3_000, 10), 10)
}

test t5_historical_period_rejected() fail {
  // Lower bound moved back into an older period to reset `acc_spend`.
  charge(interval.between(1_500, 1_600), s(3_000, 100), s(2_000, 10), 10)
}

test g1_range_across_two_periods_rejected() fail {
  charge(interval.between(1_500, 2_500), s(0, 0), s(2_000, 10), 10)
}

test g1_inclusive_upper_at_period_end_rejected() fail {
  charge(interval.between(1_500, 2_000), s(0, 0), s(2_000, 10), 10)
}

test g1_inclusive_upper_one_before_period_end_ok() {
  charge(interval.between(1_500, 1_999), s(0, 0), s(2_000, 10), 10)
}

test g1_exclusive_upper_at_period_end_ok() {
  charge(interval.entirely_between(1_500, 2_000), s(0, 0), s(2_000, 10), 10)
}

test g1_infinite_upper_fails() fail {
  charge(interval.after(1_500), s(0, 0), s(2_000, 10), 10)
}

test g1_infinite_lower_fails() fail {
  let range: Interval = interval.before(1_900)
  charge(range, s(0, 0), s(2_000, 10), 10)
}
