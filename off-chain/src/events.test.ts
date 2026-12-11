import { describe, expect, it } from "vitest";

import type { Pending } from "./datum.js";
import { diffVault, type VaultEvent } from "./events.js";
import { entryStatus, periodEnd, type VaultView } from "./read.js";
import { DEVNET_PARAMS } from "./scripts.js";

const P = DEVNET_PARAMS; // interval 300 000, max_instant 50 ADA, delay 60 000
const ADA = 1_000_000n;
const T0 = 1_700_000_100_000n; // a period start
const ALICE = "addr_test1_alice";
const MALLORY = "addr_test1_mallory";

const entry = (id: bigint, createdAt: bigint, recipient = MALLORY): Pending => ({
  id,
  recipient,
  amount: 100n * ADA,
  createdAt,
  releaseAfter: createdAt + P.delay,
});

/** A view as deriveVaultView would produce it, from the essentials. */
function view(o: {
  now?: bigint;
  pending?: Pending[];
  frozen?: boolean;
  cancelBefore?: bigint;
  used?: bigint;
  balance?: bigint;
  charged?: { period: bigint; accSpend: bigint };
}): VaultView {
  const now = o.now ?? T0;
  const cancelBefore = o.cancelBefore ?? 0n;
  const frozen = o.frozen ?? false;
  const used = o.used ?? 0n;
  const end = periodEnd(now, P.interval);
  return {
    now,
    params: P,
    walletUtxo: { txHash: "11".repeat(32), outputIndex: 0 },
    balance: o.balance ?? 1000n * ADA,
    period: { end, msUntilEnd: end - now, used, remaining: P.maxInstant - used, maxInstant: P.maxInstant },
    charged: o.charged ?? { period: end, accSpend: used },
    pending: (o.pending ?? []).map((p) => ({
      ...p,
      status: entryStatus(p, cancelBefore, now),
      msUntilRelease: p.releaseAfter > now ? p.releaseAfter - now : 0n,
    })),
    nextId: 0n,
    frozen,
    cancelBefore,
    guard: { current: { frozen, cancelBefore }, proposal: null },
    members: { current: { members: [], threshold: 1 }, proposal: null },
  };
}

const types = (es: VaultEvent[]) => es.map((e) => e.type);

describe("diffVault: no-op", () => {
  it("identical views give no events", () => {
    const v = view({ pending: [entry(0n, T0), entry(1n, T0 - 70_000n)], frozen: true, cancelBefore: 5n, used: 45n * ADA });
    expect(diffVault(v, v)).toEqual([]);
  });

  it("time passing without crossing a threshold gives no events", () => {
    const pending = [entry(0n, T0)];
    expect(diffVault(view({ pending }), view({ pending, now: T0 + 10_000n }))).toEqual([]);
  });

  it("a cap still above 80% in the same period does not repeat", () => {
    expect(diffVault(view({ used: 40n * ADA }), view({ used: 45n * ADA, now: T0 + 1n }))).toEqual([]);
  });

  it("an empty vault stays quiet", () => {
    expect(diffVault(view({}), view({ now: T0 + 299_999n }))).toEqual([]);
  });
});

describe("diffVault: queue", () => {
  it("entry_queued, with the recipient classified by the allowlist", () => {
    const next = view({ pending: [entry(0n, T0, ALICE), entry(1n, T0, MALLORY)] });
    const es = diffVault(view({}), next, { knownRecipients: [ALICE] });
    expect(es).toEqual([
      { type: "entry_queued", entry: next.pending[0], knownRecipient: true },
      { type: "entry_queued", entry: next.pending[1], knownRecipient: false },
    ]);
  });

  it("without an allowlist every recipient is unknown", () => {
    const es = diffVault(view({}), view({ pending: [entry(0n, T0, ALICE)] }));
    expect(es).toMatchObject([{ type: "entry_queued", knownRecipient: false }]);
  });

  it("entry_executed when a live entry disappears", () => {
    const pending = [entry(0n, T0 - P.delay), entry(1n, T0)];
    const prev = view({ pending });
    const es = diffVault(prev, view({ pending: [pending[1]!] }));
    expect(es).toEqual([{ type: "entry_executed", entry: prev.pending[0] }]);
  });

  it("entry_pruned when a cancelled entry disappears", () => {
    const pending = [entry(0n, T0 - 10n), entry(1n, T0 + 10n)];
    const prev = view({ pending, cancelBefore: T0 });
    const es = diffVault(prev, view({ pending: [pending[1]!], cancelBefore: T0 }));
    expect(es).toEqual([{ type: "entry_pruned", entry: prev.pending[0] }]);
  });
});

describe("diffVault: guard", () => {
  it("frozen and unfrozen", () => {
    expect(types(diffVault(view({}), view({ frozen: true })))).toEqual(["frozen"]);
    expect(types(diffVault(view({ frozen: true }), view({})))).toEqual(["unfrozen"]);
  });

  it("cancel_before_raised with the count, and entry_cancelled per entry (spec §7.3)", () => {
    const pending = [entry(0n, T0), entry(1n, T0 + 300_000n), entry(2n, T0 + 400_000n)];
    const next = view({ pending, cancelBefore: T0 + 300_001n });
    const es = diffVault(view({ pending }), next);
    expect(es).toEqual([
      { type: "cancel_before_raised", from: 0n, to: T0 + 300_001n, count: 2 },
      { type: "entry_cancelled", entry: next.pending[0] },
      { type: "entry_cancelled", entry: next.pending[1] },
    ]);
  });

  it("already-cancelled entries are not counted again", () => {
    const pending = [entry(0n, T0), entry(1n, T0 + 100n)];
    const es = diffVault(view({ pending, cancelBefore: T0 + 1n }), view({ pending, cancelBefore: T0 + 200n }));
    expect(es).toMatchObject([
      { type: "cancel_before_raised", count: 1 },
      { type: "entry_cancelled", entry: { id: 1n } },
    ]);
  });

  it("a raise with nothing to cancel still reports count 0", () => {
    expect(diffVault(view({}), view({ cancelBefore: T0 }))).toEqual([
      { type: "cancel_before_raised", from: 0n, to: T0, count: 0 },
    ]);
  });

  it("cancelled and pruned between two polls gives both events", () => {
    const pending = [entry(0n, T0)];
    const prev = view({ pending });
    expect(types(diffVault(prev, view({ cancelBefore: T0 + 1n })))).toEqual([
      "cancel_before_raised",
      "entry_cancelled",
      "entry_pruned",
    ]);
  });

  it("brk_aud_10: an Execute and a cancel_before raise between two polls is an execution", () => {
    const pending = [entry(0n, T0)];
    const prev = view({ pending, now: T0 + P.delay + 1n });
    const next = view({ now: T0 + P.delay + 30_000n, cancelBefore: T0 + 1n, balance: 900n * ADA });
    expect(diffVault(prev, next)).toEqual([
      { type: "cancel_before_raised", from: 0n, to: T0 + 1n, count: 0 },
      { type: "entry_executed", entry: prev.pending[0] },
    ]);
  });

  it("freeze and cancel in one step", () => {
    const pending = [entry(0n, T0)];
    expect(types(diffVault(view({ pending }), view({ pending, frozen: true, cancelBefore: T0 + 1n })))).toEqual([
      "frozen",
      "cancel_before_raised",
      "entry_cancelled",
    ]);
  });
});

describe("diffVault: cap_warning (>= 80% of max_instant)", () => {
  it("fires when crossing 80% in the current period", () => {
    const next = view({ used: 40n * ADA });
    expect(diffVault(view({ used: 39n * ADA }), next)).toEqual([
      { type: "cap_warning", used: 40n * ADA, maxInstant: P.maxInstant, periodEnd: next.period.end },
    ]);
  });

  it("does not fire below 80%", () => {
    expect(diffVault(view({}), view({ used: 40n * ADA - 1n }))).toEqual([]);
  });

  it("fires again in a new period", () => {
    const prev = view({ used: 50n * ADA });
    expect(types(diffVault(prev, view({ used: 45n * ADA, now: prev.period.end })))).toEqual(["cap_warning"]);
  });

  it("brk_aud_17: fires for a spend in the last poll interval of a period, seen after it ends", () => {
    const end = periodEnd(T0, P.interval);
    const prev = view({ now: end - 15_000n });
    const next = view({ now: end + 5_000n, charged: { period: end, accSpend: P.maxInstant } });
    expect(next.period.used).toBe(0n);
    expect(diffVault(prev, next)).toEqual([
      { type: "cap_warning", used: P.maxInstant, maxInstant: P.maxInstant, periodEnd: end },
    ]);
  });

  it("never fires with max_instant 0", () => {
    const zero = (v: VaultView): VaultView => ({ ...v, period: { ...v.period, maxInstant: 0n, remaining: 0n } });
    expect(diffVault(zero(view({})), zero(view({ now: T0 + 1n })))).toEqual([]);
  });
});

describe("diffVault: entry_near_release_unknown (< 25% of delay left)", () => {
  const e = entry(0n, T0); // release at T0 + 60 000; window opens after T0 + 45 000

  it("fires when an unknown entry enters the last quarter of its delay", () => {
    const prev = view({ pending: [e], now: T0 + 45_000n }); // exactly 25% left: not yet
    const next = view({ pending: [e], now: T0 + 45_001n });
    expect(diffVault(prev, prev)).toEqual([]);
    expect(diffVault(prev, next)).toEqual([{ type: "entry_near_release_unknown", entry: next.pending[0] }]);
  });

  it("does not repeat once inside the window, ready included", () => {
    const a = view({ pending: [e], now: T0 + 50_000n });
    expect(diffVault(a, view({ pending: [e], now: T0 + 55_000n }))).toEqual([]);
    expect(diffVault(a, view({ pending: [e], now: T0 + 90_000n }))).toEqual([]);
  });

  it("fires with entry_queued when first seen inside the window", () => {
    expect(types(diffVault(view({}), view({ pending: [e], now: T0 + 59_000n })))).toEqual([
      "entry_queued",
      "entry_near_release_unknown",
    ]);
  });

  it("ignores allowlisted recipients and cancelled entries", () => {
    const known = entry(1n, T0, ALICE);
    const prev = view({ pending: [known, e], now: T0, cancelBefore: 0n });
    const next = view({ pending: [known, e], now: T0 + 50_000n, cancelBefore: 0n });
    expect(types(diffVault(prev, next, { knownRecipients: [ALICE] }))).toEqual(["entry_near_release_unknown"]);
    const cancelled = view({ pending: [known, e], now: T0 + 50_000n, cancelBefore: T0 + 1n });
    expect(types(diffVault(prev, cancelled, { knownRecipients: [ALICE, MALLORY] }))).toEqual([
      "cancel_before_raised",
      "entry_cancelled",
      "entry_cancelled",
    ]);
    expect(types(diffVault(prev, cancelled))).not.toContain("entry_near_release_unknown");
  });
});
