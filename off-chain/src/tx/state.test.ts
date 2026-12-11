import { customNetwork, serializeAddressObj, slotAt, timeAt } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { BrankasState, GuardState, Pending } from "../datum.js";
import { type BrankasErrorCode, isBrankasError } from "../errors.js";
import { DEVNET_PARAMS } from "../scripts.js";
import { alignedRange, MAX_LOVELACE, nextBrankasState, periodEnd, type StateContext } from "./state.js";

// A devnet-like clock whose slots start 123 ms past each second, so a
// slot-aligned time is visibly different from a round one.
const NETWORK = customNetwork({ networkId: 0, systemStart: 1_700_000_000_123, slotLengthMs: 1000, epochLength: 432_000 });
const INTERVAL = DEVNET_PARAMS.interval; // 300 000 ms
const P0 = 1_700_000_100_000; // a period boundary (multiple of INTERVAL)
const ADA = 1_000_000n;

const h = (b: string) => b.repeat(28);
const addr = (script: boolean, hash: string, net: 0 | 1 = 0) =>
  serializeAddressObj(
    {
      constructor: 0,
      fields: [{ constructor: script ? 1 : 0, fields: [{ bytes: hash }] }, { constructor: 1, fields: [] }],
    } as Parameters<typeof serializeAddressObj>[0],
    net,
  );
const WALLET = h("ee");
const ALICE = addr(false, h("aa"));

const GUARD: GuardState = { frozen: false, cancelBefore: 0n };
const EMPTY: BrankasState = { period: 0n, accSpend: 0n, pending: [], nextId: 0n };

function ctx(range: { from: number; until: number }, over: Partial<StateContext> = {}): StateContext {
  return {
    range,
    params: DEVNET_PARAMS,
    guard: GUARD,
    outflow: 0n,
    walletHash: WALLET,
    networkId: 0,
    ...over,
  };
}

function throwsCode(f: () => unknown, code: BrankasErrorCode): void {
  try {
    f();
  } catch (e) {
    expect(isBrankasError(e, code), String(e)).toBe(true);
    return;
  }
  throw new Error(`expected BrankasError ${code}`);
}

const entry = (id: bigint, createdAt: bigint): Pending => ({
  id,
  recipient: ALICE,
  amount: 10n * ADA,
  createdAt,
  releaseAfter: createdAt + DEVNET_PARAMS.delay,
});

describe("periodEnd (spec §5.2 G1)", () => {
  it("is the next multiple of interval strictly after the time", () => {
    expect(periodEnd(0n, 300n)).toBe(300n);
    expect(periodEnd(299n, 300n)).toBe(300n);
    expect(periodEnd(300n, 300n)).toBe(600n);
  });
});

describe("alignedRange (spec §9 slot alignment)", () => {
  it("rounds from up and until down to slot starts", () => {
    const r = alignedRange(NETWORK, P0 + 10_500, P0 + 70_500, INTERVAL);
    expect(r).toEqual({ from: P0 + 11_123, until: P0 + 70_123 });
    // What Mesh puts in the body (`from` up, `until` down) maps back to the same times.
    expect(timeAt(NETWORK, slotAt(NETWORK, r.from, "up"))).toBe(r.from);
    expect(timeAt(NETWORK, slotAt(NETWORK, r.until, "down"))).toBe(r.until);
  });

  it("keeps an aligned range unchanged", () => {
    const r = alignedRange(NETWORK, P0 + 1_123, P0 + 9_123, INTERVAL);
    expect(r).toEqual({ from: P0 + 1_123, until: P0 + 9_123 });
  });

  it("cuts until to before the end of the period of from", () => {
    const r = alignedRange(NETWORK, P0 + 250_000, P0 + 400_000, INTERVAL);
    expect(r.until).toBe(P0 + 299_123);
    expect(BigInt(r.until)).toBeLessThan(periodEnd(BigInt(r.from), INTERVAL));
  });

  it("refuses a range with no slot left in the period", () => {
    // The slot from P0 + 299 123 is the last one starting in the period.
    throwsCode(() => alignedRange(NETWORK, P0 + 299_000, P0 + 360_000, INTERVAL), "RANGE_INVALID");
  });
});

describe("nextBrankasState (spec §5.2 to §5.6)", () => {
  const range = alignedRange(NETWORK, P0 + 10_000, P0 + 70_000, INTERVAL);
  const period = BigInt(P0) + INTERVAL;

  it("Instant charges the outflow and starts the period", () => {
    const next = nextBrankasState(EMPTY, { type: "Instant" }, ctx(range, { outflow: 5n * ADA }));
    expect(next).toEqual({ period, accSpend: 5n * ADA, pending: [], nextId: 0n });
  });

  it("Instant accumulates within a period, up to the cap exactly", () => {
    const current = { ...EMPTY, period, accSpend: 45n * ADA };
    const next = nextBrankasState(current, { type: "Instant" }, ctx(range, { outflow: 5n * ADA }));
    expect(next.accSpend).toBe(50n * ADA);
    throwsCode(
      () => nextBrankasState(current, { type: "Instant" }, ctx(range, { outflow: 5n * ADA + 1n })),
      "PERIOD_CAP_EXCEEDED",
    );
  });

  it("rolls over: a later period starts from zero", () => {
    const current = { ...EMPTY, period: period - INTERVAL, accSpend: 50n * ADA };
    const next = nextBrankasState(current, { type: "Instant" }, ctx(range, { outflow: 50n * ADA }));
    expect(next).toEqual({ period, accSpend: 50n * ADA, pending: [], nextId: 0n });
    throwsCode(() => nextBrankasState(current, { type: "Instant" }, ctx(range, { outflow: 50n * ADA + 1n })), "PERIOD_CAP_EXCEEDED");
  });

  it("rejects a range in a period before the stored one", () => {
    throwsCode(
      () => nextBrankasState({ ...EMPTY, period: period + INTERVAL }, { type: "Instant" }, ctx(range)),
      "RANGE_INVALID",
    );
  });

  it("rejects a range spanning two periods", () => {
    throwsCode(
      () => nextBrankasState(EMPTY, { type: "Instant" }, ctx({ from: P0 + 250_123, until: P0 + 300_123 })),
      "RANGE_INVALID",
    );
  });

  it("rejects every action while frozen", () => {
    const frozen = { guard: { frozen: true, cancelBefore: 0n } };
    for (const action of [
      { type: "Instant" },
      { type: "Queue", recipient: ALICE, amount: ADA },
      { type: "Execute", id: 0n },
      { type: "Prune" },
    ] as const) {
      throwsCode(() => nextBrankasState({ ...EMPTY, pending: [entry(0n, 0n)] }, action, ctx(range, frozen)), "VAULT_FROZEN");
    }
  });

  it("Queue appends an entry at the upper bound and advances next_id", () => {
    const current = { ...EMPTY, pending: [entry(3n, 1n)], nextId: 4n };
    const next = nextBrankasState(current, { type: "Queue", recipient: ALICE, amount: 70n * ADA }, ctx(range));
    expect(next.pending).toEqual([
      entry(3n, 1n),
      {
        id: 4n,
        recipient: ALICE,
        amount: 70n * ADA,
        createdAt: BigInt(range.until),
        releaseAfter: BigInt(range.until) + DEVNET_PARAMS.delay,
      },
    ]);
    expect(next.nextId).toBe(5n);
    expect(next.accSpend).toBe(0n);
    // created_at is a slot start, as the chain sees the upper bound.
    expect(timeAt(NETWORK, slotAt(NETWORK, Number(next.pending[1]!.createdAt)))).toBe(range.until);
  });

  it("Queue refuses a full queue, a zero amount and bad recipients", () => {
    const full = { ...EMPTY, pending: [0n, 1n, 2n, 3n, 4n].map((i) => entry(i, 1n)), nextId: 5n };
    throwsCode(() => nextBrankasState(full, { type: "Queue", recipient: ALICE, amount: ADA }, ctx(range)), "QUEUE_FULL");
    const four = { ...full, pending: full.pending.slice(0, 4) };
    expect(nextBrankasState(four, { type: "Queue", recipient: ALICE, amount: ADA }, ctx(range)).pending).toHaveLength(5);
    throwsCode(() => nextBrankasState(EMPTY, { type: "Queue", recipient: ALICE, amount: 0n }, ctx(range)), "AMOUNT_INVALID");
    throwsCode(
      () => nextBrankasState(EMPTY, { type: "Queue", recipient: addr(true, WALLET), amount: ADA }, ctx(range)),
      "RECIPIENT_INVALID",
    );
    throwsCode(
      () => nextBrankasState(EMPTY, { type: "Queue", recipient: addr(false, h("aa"), 1), amount: ADA }, ctx(range)),
      "RECIPIENT_INVALID",
    );
    throwsCode(() => nextBrankasState(EMPTY, { type: "Queue", recipient: "not an address", amount: ADA }, ctx(range)), "RECIPIENT_INVALID");
  });

  it("brk_aud_02 / brk_aud_05: Queue refuses an amount over the total lovelace supply", () => {
    expect(nextBrankasState(EMPTY, { type: "Queue", recipient: ALICE, amount: MAX_LOVELACE }, ctx(range)).pending[0]!.amount).toBe(MAX_LOVELACE);
    throwsCode(() => nextBrankasState(EMPTY, { type: "Queue", recipient: ALICE, amount: MAX_LOVELACE + 1n }, ctx(range)), "AMOUNT_INVALID");
    throwsCode(() => nextBrankasState(EMPTY, { type: "Queue", recipient: ALICE, amount: 2n ** 60_000n }, ctx(range)), "AMOUNT_INVALID");
  });

  it("brk_aud_14: Queue refuses a script recipient (its datum would be chosen at Execute)", () => {
    throwsCode(
      () => nextBrankasState(EMPTY, { type: "Queue", recipient: addr(true, h("e5")), amount: ADA }, ctx(range)),
      "RECIPIENT_INVALID",
    );
    // Instant may still pay a script: it is immediate and capped.
    expect(nextBrankasState(EMPTY, { type: "Instant" }, ctx(range, { outflow: ADA })).accSpend).toBe(ADA);
  });

  it("Execute removes the released entry, keeps the others in order and charges outflow - amount", () => {
    const releaseAt = BigInt(range.from);
    const e1 = { ...entry(1n, 5n), releaseAfter: releaseAt };
    const current = { ...EMPTY, pending: [entry(0n, 5n), e1, entry(2n, 5n)], nextId: 3n };
    const next = nextBrankasState(current, { type: "Execute", id: 1n }, ctx(range, { outflow: e1.amount }));
    expect(next).toEqual({ period, accSpend: 0n, pending: [entry(0n, 5n), entry(2n, 5n)], nextId: 3n });
    // The lower bound one millisecond before release is rejected (spec §5.5 (2), ADV-05).
    throwsCode(
      () =>
        nextBrankasState(
          { ...current, pending: [{ ...e1, releaseAfter: releaseAt + 1n }] },
          { type: "Execute", id: 1n },
          ctx(range, { outflow: e1.amount }),
        ),
      "NOT_RELEASED",
    );
  });

  it("Execute refuses missing, cancelled and externally funded entries", () => {
    const e = { ...entry(0n, 100n), releaseAfter: 0n };
    const current = { ...EMPTY, pending: [e], nextId: 1n };
    throwsCode(() => nextBrankasState(current, { type: "Execute", id: 9n }, ctx(range, { outflow: e.amount })), "ENTRY_NOT_FOUND");
    throwsCode(
      () => nextBrankasState(current, { type: "Execute", id: 0n }, ctx(range, { outflow: e.amount, guard: { frozen: false, cancelBefore: 101n } })),
      "ENTRY_CANCELLED",
    );
    expect(
      nextBrankasState(current, { type: "Execute", id: 0n }, ctx(range, { outflow: e.amount, guard: { frozen: false, cancelBefore: 100n } })).pending,
    ).toEqual([]);
    throwsCode(() => nextBrankasState(current, { type: "Execute", id: 0n }, ctx(range, { outflow: e.amount - 1n })), "AMOUNT_INVALID");
  });

  it("Prune drops exactly the cancelled entries (spec §5.6, S2)", () => {
    const current = { ...EMPTY, pending: [entry(0n, 10n), entry(1n, 30n), entry(2n, 19n), entry(3n, 20n)], nextId: 4n };
    const next = nextBrankasState(current, { type: "Prune" }, ctx(range, { guard: { frozen: false, cancelBefore: 20n } }));
    expect(next.pending).toEqual([entry(1n, 30n), entry(3n, 20n)]);
    expect(next.nextId).toBe(4n);
  });
});
