import { type Data, mConStr0, mConStr1, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import { addressToData, settingsDatumToData, walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  addressFromData,
  boolFromData,
  boolToData,
  brankasActionFromData,
  brankasActionToData,
  type BrankasAction,
  type BrankasState,
  brankasStateFromData,
  brankasStateOf,
  brankasStateToData,
  dataFromCbor,
  type GuardState,
  guardStateFromData,
  guardStateToData,
  INITIAL_BRANKAS_STATE,
  type Pending,
  pendingFromData,
  pendingToData,
  readGuardState,
  readWalletDatum,
  withBrankasState,
} from "./datum.js";
import { isBrankasError } from "./errors.js";

// Every value goes through CBOR, the way it reaches the chain and comes back.
const viaCbor = (d: Data): Data => dataFromCbor(serializeData(d, "Mesh"));

const h = (b: string) => b.repeat(28);
const addr = (pay: [0 | 1, string], stake: [0 | 1, string] | null, net: 0 | 1 = 0) =>
  serializeAddressObj(
    {
      constructor: 0,
      fields: [
        { constructor: pay[0], fields: [{ bytes: pay[1] }] },
        stake === null
          ? { constructor: 1, fields: [] }
          : { constructor: 0, fields: [{ constructor: 0, fields: [{ constructor: stake[0], fields: [{ bytes: stake[1] }] }] }] },
      ],
    } as Parameters<typeof serializeAddressObj>[0],
    net,
  );

const ADDRESSES = {
  keyNoStake: addr([0, h("aa")], null),
  keyKeyStake: addr([0, h("aa")], [0, h("dd")]),
  keyScriptStake: addr([0, h("aa")], [1, h("cc")]),
  scriptNoStake: addr([1, h("bb")], null),
  scriptScriptStake: addr([1, h("bb")], [1, h("cc")]),
  scriptKeyStake: addr([1, h("bb")], [0, h("dd")]),
};

const BIG = 2n ** 200n + 7n;
const entry = (id: bigint, recipient: string): Pending => ({
  id,
  recipient,
  amount: 75_000_000n,
  createdAt: 1_700_000_300_000n,
  releaseAfter: 1_700_000_360_000n,
});

describe("Bool (spec §4.3)", () => {
  it("encodes False = Constr0[], True = Constr1[]", () => {
    expect(boolToData(false)).toEqual(mConStr0([]));
    expect(boolToData(true)).toEqual(mConStr1([]));
    expect(boolFromData(viaCbor(boolToData(true)))).toBe(true);
    expect(boolFromData(viaCbor(boolToData(false)))).toBe(false);
  });
  it("rejects other shapes", () => {
    expect(() => boolFromData(mConStr0([1]))).toThrow(/Bool/);
    expect(() => boolFromData({ alternative: 2, fields: [] })).toThrow(/Bool/);
    expect(() => boolFromData(1n)).toThrow(/Bool/);
  });
});

describe("Address", () => {
  it.each(Object.entries(ADDRESSES))("round-trips %s", (_, a) => {
    expect(addressFromData(viaCbor(addressToData(a)), 0)).toBe(a);
  });
  it("renders on the requested network", () => {
    const main = addr([0, h("aa")], [0, h("dd")], 1);
    expect(addressFromData(addressToData(ADDRESSES.keyKeyStake), 1)).toBe(main);
    expect(main.startsWith("addr1")).toBe(true);
  });
  it("rejects a Pointer stake credential and short hashes (spec §5.4 (3))", () => {
    const pointer = mConStr0([mConStr0([h("aa")]), mConStr0([mConStr1([1, 2, 3])])]);
    expect(() => addressFromData(pointer, 0)).toThrow(/Pointer/);
    const short = mConStr0([mConStr0(["aa"]), mConStr1([])]);
    expect(() => addressFromData(short, 0)).toThrow(/hash length/);
  });
});

describe("GuardState (spec §4.3)", () => {
  const cases: GuardState[] = [
    { frozen: false, cancelBefore: 0n },
    { frozen: true, cancelBefore: 1_700_000_000_001n },
    { frozen: true, cancelBefore: BIG },
  ];
  it.each(cases)("round-trips %o", (g) => {
    expect(guardStateFromData(viaCbor(guardStateToData(g)))).toEqual(g);
  });
  it("is Constr0[Bool, Int]", () => {
    expect(guardStateToData({ frozen: true, cancelBefore: 5n })).toEqual(mConStr0([mConStr1([]), 5n]));
  });
  it("fails closed on a malformed value (spec §7.1)", () => {
    expect(() => guardStateFromData(mConStr0([mConStr1([])]))).toThrow();
    expect(() => guardStateFromData(mConStr0([1n, 0n]))).toThrow();
    let error: unknown;
    try {
      guardStateFromData(0n);
    } catch (e) {
      error = e;
    }
    expect(isBrankasError(error, "DATUM_INVALID")).toBe(true);
  });
});

describe("Pending (spec §4.3)", () => {
  it.each(Object.values(ADDRESSES))("round-trips recipient %s", (a) => {
    const p = entry(3n, a);
    expect(pendingFromData(viaCbor(pendingToData(p)), 0)).toEqual(p);
  });
  it("keeps zero and large values", () => {
    const p: Pending = { id: 0n, recipient: ADDRESSES.keyNoStake, amount: BIG, createdAt: 0n, releaseAfter: BIG };
    expect(pendingFromData(viaCbor(pendingToData(p)), 0)).toEqual(p);
  });
  it("encodes fields in on-chain order", () => {
    const p = entry(9n, ADDRESSES.keyNoStake);
    expect(pendingToData(p)).toEqual(
      mConStr0([9n, addressToData(p.recipient), p.amount, p.createdAt, p.releaseAfter]),
    );
  });
});

describe("BrankasState (spec §4.3, §4.4)", () => {
  it("initial state is Constr0[0, 0, [], 0]", () => {
    expect(serializeData(brankasStateToData(INITIAL_BRANKAS_STATE), "Mesh")).toBe(
      serializeData(mConStr0([0, 0, [], 0]), "Mesh"),
    );
    expect(brankasStateFromData(viaCbor(mConStr0([0, 0, [], 0])), 0)).toEqual(INITIAL_BRANKAS_STATE);
  });
  it("round-trips a full queue (max_pending = 8) with mixed recipients", () => {
    const recipients = Object.values(ADDRESSES);
    const s: BrankasState = {
      period: 1_700_000_400_000n,
      accSpend: 49_999_999n,
      pending: Array.from({ length: 8 }, (_, i) => entry(BigInt(i), recipients[i % recipients.length]!)),
      nextId: 8n,
    };
    expect(brankasStateFromData(viaCbor(brankasStateToData(s)), 0)).toEqual(s);
  });
  it("round-trips large values", () => {
    const s: BrankasState = { period: BIG, accSpend: BIG, pending: [], nextId: BIG };
    expect(brankasStateFromData(viaCbor(brankasStateToData(s)), 0)).toEqual(s);
  });
  it("rejects a wrong arity or a non-list queue", () => {
    expect(() => brankasStateFromData(mConStr0([0, 0, [], 0, 0]), 0)).toThrow(/BrankasState/);
    expect(() => brankasStateFromData(mConStr0([0, 0, 0, 0]), 0)).toThrow(/pending/);
  });
});

describe("BrankasAction (spec §4.3)", () => {
  const actions: BrankasAction[] = [
    { type: "Instant" },
    { type: "Queue", recipient: ADDRESSES.scriptScriptStake, amount: 1n },
    { type: "Queue", recipient: ADDRESSES.keyNoStake, amount: BIG },
    { type: "Execute", id: 0n },
    { type: "Execute", id: BIG },
    { type: "Prune" },
  ];
  it.each(actions)("round-trips %o", (a) => {
    expect(brankasActionFromData(viaCbor(brankasActionToData(a)), 0)).toEqual(a);
  });
  it("uses constructor indices 0..3; Instant equals the library's withdraw-0 redeemer", () => {
    expect(brankasActionToData({ type: "Instant" })).toEqual(mConStr0([]));
    expect(brankasActionToData({ type: "Execute", id: 4n })).toEqual({ alternative: 2, fields: [4n] });
    expect(brankasActionToData({ type: "Prune" })).toEqual({ alternative: 3, fields: [] });
    expect((brankasActionToData(actions[1]!) as { alternative: number }).alternative).toBe(1);
  });
  it("rejects an unknown constructor", () => {
    expect(() => brankasActionFromData({ alternative: 4, fields: [] }, 0)).toThrow(/BrankasAction/);
  });
});

describe("vault datum helpers", () => {
  const BP = h("bf");
  const state: BrankasState = { period: 300_000n, accSpend: 1n, pending: [entry(0n, ADDRESSES.keyNoStake)], nextId: 1n };
  const walletDatum = {
    spenders: [
      { scriptHash: h("01"), data: 0 },
      { scriptHash: BP, data: brankasStateToData(state) },
    ],
    depositors: [{ scriptHash: h("02"), data: 0 }],
  };
  const utxo = (plutusData: string | undefined): UTxO => ({
    input: { txHash: h("ee") + h("ee").slice(0, 8), outputIndex: 0 },
    output: { address: ADDRESSES.scriptNoStake, amount: [{ unit: "lovelace", quantity: "2000000" }], plutusData },
  });

  it("reads the WalletDatum and the brankas_policy state from a UTxO", () => {
    const d = readWalletDatum(utxo(serializeData(walletDatumToData(walletDatum), "Mesh")));
    expect(d.spenders.map((s) => s.scriptHash)).toEqual([h("01"), BP]);
    expect(d.depositors.map((s) => s.scriptHash)).toEqual([h("02")]);
    expect(brankasStateOf(d, BP, 0)).toEqual(state);
    expect(() => brankasStateOf(d, h("99"), 0)).toThrow(/not a spender/);
  });

  it("replaces only the brankas_policy entry, keeping order", () => {
    const next = withBrankasState(walletDatum, BP, INITIAL_BRANKAS_STATE);
    expect(next.spenders[0]).toBe(walletDatum.spenders[0]);
    expect(next.depositors).toBe(walletDatum.depositors);
    expect(brankasStateOf(next, BP, 0)).toEqual(INITIAL_BRANKAS_STATE);
    // Re-encoding the decoded datum is byte-identical, so a continuation datum
    // built from chain data does not drift.
    const cbor = serializeData(walletDatumToData(walletDatum), "Mesh");
    expect(serializeData(walletDatumToData(readWalletDatum(utxo(cbor))), "Mesh")).toBe(cbor);
  });

  it("reads GuardState from a Settings Guard UTxO", () => {
    const g: GuardState = { frozen: true, cancelBefore: 42n };
    const cbor = serializeData(
      settingsDatumToData({ current: guardStateToData(g), next: null, nextApply: null }),
      "Mesh",
    );
    expect(readGuardState(utxo(cbor))).toEqual(g);
    const malformed = serializeData(settingsDatumToData({ current: 7, next: null, nextApply: 9 }), "Mesh");
    expect(() => readGuardState(utxo(malformed))).toThrow(/GuardState/);
    expect(() => readGuardState(utxo(undefined))).toThrow(/no inline datum/);
  });
});
