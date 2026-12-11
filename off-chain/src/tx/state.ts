import { deserializeAddress, type NetworkInput, slotAt, timeAt } from "@meshsdk/core";
import { addressToData } from "@contracts-library/meshjs";

import {
  addressFromData,
  type BrankasAction,
  type BrankasState,
  type GuardState,
  type NetworkId,
} from "../datum.js";
import { BrankasError } from "../errors.js";
import type { VaultParams } from "../scripts.js";

// Off-chain mirror of `brankas_policy` (on-chain lib/brankas/period.ak,
// queue.ak, policy.ak): the next BrankasState an action must write, with every
// rule pre-checked so a builder throws a BrankasError instead of producing a
// transaction the validator rejects.

/** The total lovelace supply: the largest Queue `amount` (spec §5.4 (1), mirrors queue.max_lovelace). */
export const MAX_LOVELACE = 45_000_000_000_000_000n;

/** A validity range in POSIX ms, both bounds at slot starts. */
export interface TimeRange {
  /** Lower bound: what the chain sees as `lower`. */
  from: number;
  /** Upper bound: what the chain sees as `upper` (and Queue stores as `created_at`). */
  until: number;
}

/**
 * spec §5.2 G1: end of the `[start, end)` period containing `time`. Mirrors
 * `period.period_end` (times are positive, so truncating division floors).
 */
export function periodEnd(time: bigint, interval: bigint): bigint {
  return (time / interval + 1n) * interval;
}

/**
 * spec §9: the validity range the chain will see. Mesh converts `from` to the
 * first slot starting at or after it and `until` to the slot containing it,
 * and the ledger hands the script those slots' start times. Rounding here
 * first makes the datum's `created_at`, `release_after` and `period` equal
 * what the script computes. `until` is also cut to before the end of the
 * period `from` lies in (G1); strictly before, so the range is in one period
 * whether the upper bound arrives inclusive or exclusive.
 */
export function alignedRange(
  network: NetworkInput,
  from: number,
  until: number,
  interval: bigint,
): TimeRange {
  const lower = timeAt(network, slotAt(network, from, "up"));
  const end = Number(periodEnd(BigInt(lower), interval));
  const upper = timeAt(network, slotAt(network, Math.min(until, end - 1), "down"));
  if (upper <= lower) {
    throw new BrankasError(
      "RANGE_INVALID",
      `No slot-aligned range in one period from ${from} until ${until} (period ends ${end}); retry after the period boundary`,
    );
  }
  return { from: lower, until: upper };
}

/** Everything besides the current state that fixes the next one. */
export interface StateContext {
  /** Slot-aligned validity range (see `alignedRange`). */
  range: TimeRange;
  params: Pick<VaultParams, "interval" | "maxInstant" | "delay" | "maxPending">;
  /** Settings Guard `current`, as referenced by the transaction. */
  guard: GuardState;
  /** spec §5.2 G3: vault lovelace in minus vault lovelace out. */
  outflow: bigint;
  /** Script hash of the vault (smart wallet), for spec §5.4 (2). */
  walletHash: string;
  networkId: NetworkId;
}

/**
 * spec §5.4 (2), (3): the recipient is a well-formed address on `networkId`
 * whose payment credential is not the vault. Throws RECIPIENT_INVALID.
 */
export function checkRecipient(recipient: string, walletHash: string, networkId: NetworkId): void {
  let roundTrip: string;
  try {
    roundTrip = addressFromData(addressToData(recipient), networkId);
  } catch {
    throw new BrankasError("RECIPIENT_INVALID", `Recipient ${recipient} is not a Shelley address with 28-byte hashes`);
  }
  // A different network id, a Pointer stake credential or a non-canonical
  // encoding does not survive the round trip through the on-chain encoding.
  if (roundTrip !== recipient) {
    throw new BrankasError("RECIPIENT_INVALID", `Recipient ${recipient} is not a canonical address on network ${networkId}`);
  }
  if (deserializeAddress(recipient).scriptHash === walletHash) {
    throw new BrankasError("RECIPIENT_INVALID", "Recipient is the vault itself (spec §5.4 (2), S1)");
  }
}

/**
 * The state `brankas_policy` requires in the vault's continuation datum for
 * `action` (spec §5.2 to §5.6). Throws VAULT_FROZEN, RANGE_INVALID,
 * AMOUNT_INVALID, RECIPIENT_INVALID, QUEUE_FULL, ENTRY_NOT_FOUND,
 * ENTRY_CANCELLED, NOT_RELEASED or PERIOD_CAP_EXCEEDED where the script would
 * reject.
 */
export function nextBrankasState(
  current: BrankasState,
  action: BrankasAction,
  ctx: StateContext,
): BrankasState {
  const { range, params, guard, outflow } = ctx;
  // spec §5.2 G4.
  if (guard.frozen) throw new BrankasError("VAULT_FROZEN", "The vault is frozen (spec §5.2 G4)");

  // spec §5.2 G1.
  const lower = BigInt(range.from);
  const upper = BigInt(range.until);
  const period = periodEnd(lower, params.interval);
  if (upper <= lower || upper >= period) {
    throw new BrankasError("RANGE_INVALID", `Range [${lower}, ${upper}] is not inside one period ending ${period}`);
  }
  if (outflow < 0n) throw new BrankasError("AMOUNT_INVALID", "Vault outflow is negative (spec §5.2 G3)");

  let instant = outflow;
  let pending = current.pending;
  let nextId = current.nextId;
  switch (action.type) {
    case "Instant": // spec §5.3
      break;
    case "Queue": {
      // spec §5.4
      if (action.amount <= 0n || action.amount > MAX_LOVELACE) {
        throw new BrankasError("AMOUNT_INVALID", `Queue amount must be in 1..${MAX_LOVELACE} (spec §5.4 (1))`);
      }
      checkRecipient(action.recipient, ctx.walletHash, ctx.networkId);
      if (deserializeAddress(action.recipient).pubKeyHash === "") {
        throw new BrankasError("RECIPIENT_INVALID", "Queue pays key addresses only, not scripts (spec §5.4 (2))");
      }
      if (BigInt(current.pending.length) + 1n > params.maxPending) {
        throw new BrankasError("QUEUE_FULL", `The queue already holds ${current.pending.length} of ${params.maxPending} entries (spec §5.4 (4))`);
      }
      pending = [
        ...current.pending,
        {
          id: current.nextId,
          recipient: action.recipient,
          amount: action.amount,
          createdAt: upper,
          releaseAfter: upper + params.delay,
        },
      ];
      nextId = current.nextId + 1n;
      break;
    }
    case "Execute": {
      // spec §5.5
      const entry = current.pending.find((p) => p.id === action.id);
      if (!entry) throw new BrankasError("ENTRY_NOT_FOUND", `No queue entry with id ${action.id} (spec §5.5 (1))`);
      if (entry.createdAt < guard.cancelBefore) {
        throw new BrankasError("ENTRY_CANCELLED", `Entry ${entry.id} was cancelled (spec §5.5 (3))`);
      }
      if (lower < entry.releaseAfter) {
        throw new BrankasError("NOT_RELEASED", `Entry ${entry.id} releases at ${entry.releaseAfter}, range starts ${lower} (spec §5.5 (2))`);
      }
      if (outflow < entry.amount) {
        throw new BrankasError("AMOUNT_INVALID", "The vault must fund the payout (spec §5.5 (5))");
      }
      instant = outflow - entry.amount;
      pending = current.pending.filter((p) => p !== entry);
      break;
    }
    case "Prune": // spec §5.6, S2
      pending = current.pending.filter((p) => p.createdAt >= guard.cancelBefore);
      break;
  }

  // spec §5.2 G6, mirroring period.charge_valid.
  if (period < current.period) {
    throw new BrankasError("RANGE_INVALID", `Period ${period} is before the stored period ${current.period}`);
  }
  const accSpend = (current.period === period ? current.accSpend : 0n) + instant;
  if (accSpend > params.maxInstant) {
    throw new BrankasError(
      "PERIOD_CAP_EXCEEDED",
      `Instant spend ${accSpend} would exceed ${params.maxInstant} for the period ending ${period} (spec §5.2 G6)`,
    );
  }
  return { period, accSpend, pending, nextId };
}
