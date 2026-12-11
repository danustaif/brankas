import { customNetwork, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { isBrankasError } from "../errors.js";
import { DEVNET_PARAMS } from "../scripts.js";
import { CLOCK_SKEW_MS, settingsAfter, spendLowerBound, spendRange } from "./run.js";

// The deterministic parts of the network layer: the Spend validity range
// (spec §5.2 G1, §5.5 (2), §9) and the wait for a Propose's output (spec §7.4).

// Slots start 123 ms past each second, so alignment is visible.
const NETWORK = customNetwork({ networkId: 0, systemStart: 1_700_000_000_123, slotLengthMs: 1000, epochLength: 432_000 });
const P0 = 1_700_000_100_000; // a devnet period boundary (interval 300 000 ms)
const END = P0 + Number(DEVNET_PARAMS.interval);

describe("Spend validity range", () => {
  it("starts CLOCK_SKEW_MS before now, or at a passed release_after (spec §5.5 (2))", () => {
    const now = P0 + 50_000;
    expect(spendLowerBound(now)).toBe(now - CLOCK_SKEW_MS);
    expect(spendLowerBound(now, now - 1_000)).toBe(now - 1_000); // ready 1 s ago: not NOT_RELEASED
    expect(spendLowerBound(now, now - 60_000)).toBe(now - CLOCK_SKEW_MS);
    expect(spendLowerBound(now, now + 1_000)).toBe(now - CLOCK_SKEW_MS); // not released: the builder says so
  });

  it("is slot aligned and, near a period end, cut before it without waiting when `now` is given", async () => {
    expect(await spendRange(NETWORK, DEVNET_PARAMS.interval, { now: P0 + 15_000 })).toEqual({
      from: P0 + 10_123,
      until: P0 + 69_123,
    });
    expect(await spendRange(NETWORK, DEVNET_PARAMS.interval, { now: END - 10_000 })).toEqual({
      from: END - 15_000 + 123,
      until: END - 1_000 + 123,
    });
    const releaseAfter = P0 + 20_123;
    expect((await spendRange(NETWORK, DEVNET_PARAMS.interval, { now: releaseAfter + 1_000 }, releaseAfter)).from).toBe(releaseAfter);
  });
});

describe("settingsAfter (the Settings UTxO a Propose created)", () => {
  const UNIT = "ab".repeat(28) + "73657474696e6773";
  const at = (txHash: string): UTxO => ({
    input: { txHash, outputIndex: 0 },
    output: { address: "addr_test", amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: UNIT, quantity: "1" }] },
  });
  const spent = { txHash: "01".repeat(32), outputIndex: 0 };

  it("skips a stale read of the spent UTxO", async () => {
    const reads = [at(spent.txHash), at(spent.txHash), at("02".repeat(32))];
    const fetcher = { fetchAddressUTxOs: async () => [reads.shift() ?? at("02".repeat(32))] };
    expect((await settingsAfter(fetcher, "addr_test", UNIT, spent, 1_000, 1)).input.txHash).toBe("02".repeat(32));
    expect(reads).toHaveLength(0);
  });

  it("gives up with TX_TIMEOUT", async () => {
    const fetcher = { fetchAddressUTxOs: async () => [at(spent.txHash)] };
    const err = await settingsAfter(fetcher, "addr_test", UNIT, spent, 20, 5).catch((e: unknown) => e);
    expect(isBrankasError(err, "TX_TIMEOUT")).toBe(true);
  });
});
