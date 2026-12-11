import type { PendingView, VaultView } from "./read.js";

// Pure diff of two vault views into watcher events (design doc "events.ts",
// alert table under "Backend"). Each condition fires once, on the transition
// into it, so a watcher polling the same state emits nothing.

export type VaultEvent =
  | { type: "entry_queued"; entry: PendingView; knownRecipient: boolean }
  | { type: "entry_executed"; entry: PendingView }
  | { type: "entry_cancelled"; entry: PendingView }
  | { type: "entry_pruned"; entry: PendingView }
  | { type: "frozen" }
  | { type: "unfrozen" }
  | { type: "cancel_before_raised"; from: bigint; to: bigint; count: number }
  | { type: "cap_warning"; used: bigint; maxInstant: bigint; periodEnd: bigint }
  | { type: "entry_near_release_unknown"; entry: PendingView };

export interface DiffOptions {
  /** Recipients the guardian recognises; any other recipient is unknown. */
  knownRecipients?: Iterable<string>;
}

/**
 * Instant use at or above 80% of `max_instant` in the period the datum last
 * charged. Read from the datum, not from the poll time's period, so a spend
 * in the last seconds of a period still warns (BRK-AUD-17).
 */
const capHot = (v: VaultView): boolean =>
  v.period.maxInstant > 0n && v.charged.accSpend * 5n >= v.period.maxInstant * 4n;

/** Not cancelled and less than 25% of `delay` left before release (ready counts). */
const nearRelease = (e: PendingView, delay: bigint): boolean =>
  e.status !== "cancelled" && e.msUntilRelease * 4n < delay;

export function diffVault(prev: VaultView, next: VaultView, opts: DiffOptions = {}): VaultEvent[] {
  const known = new Set(opts.knownRecipients ?? []);
  const events: VaultEvent[] = [];

  if (!prev.frozen && next.frozen) events.push({ type: "frozen" });
  if (prev.frozen && !next.frozen) events.push({ type: "unfrozen" });

  const before = new Map(prev.pending.map((e) => [e.id, e]));
  const after = new Map(next.pending.map((e) => [e.id, e]));

  // A removed entry that was live in `prev` was executed when `cancel_before`
  // did not reach it, or when the balance fell by at least its amount. A
  // raise and an Execute between two polls look like a cancel and a Prune
  // otherwise (BRK-AUD-10). Hiding an Execute that way needs a deposit of the
  // amount taken, which leaves the vault whole.
  const balanceDrop = prev.balance - next.balance;
  const executed = (e: PendingView): boolean =>
    !after.has(e.id) &&
    e.status !== "cancelled" &&
    (e.createdAt >= next.cancelBefore || balanceDrop >= e.amount);

  // spec §7.3: entries that were live in `prev`, fall under the new
  // cancel_before and were not executed.
  const newlyCancelled = prev.pending.filter(
    (e) => e.status !== "cancelled" && e.createdAt < next.cancelBefore && !executed(e),
  );
  if (next.cancelBefore > prev.cancelBefore) {
    events.push({
      type: "cancel_before_raised",
      from: prev.cancelBefore,
      to: next.cancelBefore,
      count: newlyCancelled.length,
    });
  }
  for (const e of newlyCancelled) events.push({ type: "entry_cancelled", entry: after.get(e.id) ?? e });

  // Removed entries: executed (above) or pruned (spec §10).
  for (const e of prev.pending) {
    if (after.has(e.id)) continue;
    events.push({ type: executed(e) ? "entry_executed" : "entry_pruned", entry: e });
  }

  for (const e of next.pending) {
    const old = before.get(e.id);
    if (!old) events.push({ type: "entry_queued", entry: e, knownRecipient: known.has(e.recipient) });
    if (
      !known.has(e.recipient) &&
      nearRelease(e, next.params.delay) &&
      !(old && nearRelease(old, prev.params.delay))
    ) {
      events.push({ type: "entry_near_release_unknown", entry: e });
    }
  }

  if (capHot(next) && !(capHot(prev) && prev.charged.period === next.charged.period)) {
    events.push({
      type: "cap_warning",
      used: next.charged.accSpend,
      maxInstant: next.period.maxInstant,
      periodEnd: next.charged.period,
    });
  }
  return events;
}
