import {
  customNetwork,
  type Data,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  mConStr0,
  type PartEntry,
  serializeAddressObj,
  serializeData,
  TxBuilder,
  type TxInput,
  type UTxO,
} from "@meshsdk/core";
import { type SettingsDatum, settingsDatumToData, walletConfigToData, walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  type BrankasState,
  dataFromCbor,
  guardStateToData,
  readSettingsDatum,
  settingsDatumFromData,
  withBrankasState,
} from "../datum.js";
import { type BrankasErrorCode, isBrankasError } from "../errors.js";
import { DEVNET_PARAMS, hasBundledBlueprint, type VaultScripts, vaultScripts } from "../scripts.js";
import { MAX_TX_SIZE, type VaultContext } from "./common.js";
import {
  applySettingsParts,
  cancelBeforeFor,
  type GuardOp,
  nextGuardState,
  nextMembers,
  pendingOf,
  proposeGuardParts,
  proposeMembersParts,
} from "./guardian.js";

// Guardian operations (spec §7): the GuardState rules, then the Propose and
// Apply parts, then both built offline against the real settings script.

const ADA = 1_000_000n;
const NETWORK = customNetwork({ networkId: 0, systemStart: 1_700_000_000_000, slotLengthMs: 1000, epochLength: 432_000 });
const T0 = 1_700_000_100_000;

const h = (b: string) => b.repeat(28);
const txIn = (c: string, i = 0): TxInput => ({ txHash: c.repeat(64), outputIndex: i });
const keyAddress = (hash: string) =>
  serializeAddressObj(
    {
      constructor: 0,
      fields: [{ constructor: 0, fields: [{ bytes: hash }] }, { constructor: 1, fields: [] }],
    } as Parameters<typeof serializeAddressObj>[0],
    0,
  );
const OWNER = h("0a");
const GUARDIAN = h("0b");

function throwsCode(f: () => unknown, code: BrankasErrorCode): void {
  try {
    f();
  } catch (e) {
    expect(isBrankasError(e, code), String(e)).toBe(true);
    return;
  }
  throw new Error(`expected BrankasError ${code}`);
}

const settings = (current: Data, next: Data | null = null, nextApply: number | null = null): SettingsDatum => ({
  current,
  next,
  nextApply,
});
const g = (frozen: boolean, cancelBefore: bigint): Data => guardStateToData({ frozen, cancelBefore });
const freeze: GuardOp = { type: "freeze" };
const unfreeze: GuardOp = { type: "unfreeze" };
const cancelAll = (createdAt: bigint[], now: bigint): GuardOp => ({
  type: "cancelAll",
  pending: createdAt.map((c) => ({ createdAt: c })),
  now,
});

describe("cancelBeforeFor (spec §7.3, A4)", () => {
  it("is now + 1 with an empty queue", () => {
    expect(cancelBeforeFor([], 1_000n)).toBe(1_001n);
  });
  it("covers an entry whose created_at lies in the future (ADV-17)", () => {
    expect(cancelBeforeFor([{ createdAt: 500n }, { createdAt: 1_900n }], 1_000n)).toBe(1_901n);
  });
});

describe("nextGuardState (spec §7.2, §7.3)", () => {
  it("freeze and unfreeze keep cancel_before", () => {
    expect(nextGuardState(settings(g(false, 5n)), freeze)).toEqual({ frozen: true, cancelBefore: 5n });
    expect(nextGuardState(settings(g(true, 7n)), unfreeze)).toEqual({ frozen: false, cancelBefore: 7n });
  });

  it("refuses a no-op: freeze while frozen, unfreeze while not frozen", () => {
    throwsCode(() => nextGuardState(settings(g(true, 5n)), freeze), "SETTINGS_UNCHANGED");
    throwsCode(() => nextGuardState(settings(g(false, 5n)), unfreeze), "SETTINGS_UNCHANGED");
  });

  it("cancelAll uses max(now, max created_at) + 1 and keeps frozen", () => {
    expect(nextGuardState(settings(g(false, 0n)), cancelAll([10n, 2_000n], 1_000n))).toEqual({ frozen: false, cancelBefore: 2_001n });
    expect(nextGuardState(settings(g(true, 0n)), cancelAll([], 1_000n))).toEqual({ frozen: true, cancelBefore: 1_001n });
  });

  it("cancel_before never decreases", () => {
    // Already further in the future than the rule asks: nothing to change.
    throwsCode(() => nextGuardState(settings(g(false, 9_999n)), cancelAll([10n], 1_000n)), "SETTINGS_UNCHANGED");
    // A pending proposal's higher cancel_before is not overwritten by a lower one.
    const pendingCancel = settings(g(false, 5n), g(false, 8_000n), T0);
    expect(nextGuardState(pendingCancel, freeze)).toEqual({ frozen: true, cancelBefore: 8_000n });
    expect(nextGuardState(pendingCancel, cancelAll([], 1_000n))).toEqual({ frozen: false, cancelBefore: 8_000n });
  });

  it("cancelAll keeps a pending freeze", () => {
    expect(nextGuardState(settings(g(false, 0n), g(true, 0n), T0), cancelAll([], 1_000n))).toEqual({ frozen: true, cancelBefore: 1_001n });
  });

  it("a malformed current: freeze/unfreeze refuse, cancelAll repairs it frozen", () => {
    const bad = settings(mConStr0([1n]));
    throwsCode(() => nextGuardState(bad, freeze), "DATUM_INVALID");
    throwsCode(() => nextGuardState(bad, unfreeze), "DATUM_INVALID");
    expect(nextGuardState(bad, cancelAll([], 1_000n))).toEqual({ frozen: true, cancelBefore: 1_001n });
  });
});

describe("nextMembers (spec §7.5)", () => {
  const current = settings(walletConfigToData({ members: [OWNER], threshold: 1 }));
  it("encodes a new WalletConfig", () => {
    expect(nextMembers(current, { members: [h("0c")], threshold: 1 })).toEqual(walletConfigToData({ members: [h("0c")], threshold: 1 }));
  });
  it("refuses the same members and bad configs", () => {
    throwsCode(() => nextMembers(current, { members: [OWNER], threshold: 1 }), "SETTINGS_UNCHANGED");
    throwsCode(() => nextMembers(current, { members: [], threshold: 1 }), "PARAMS_INVALID");
    throwsCode(() => nextMembers(current, { members: [h("0c")], threshold: 2 }), "PARAMS_INVALID");
    throwsCode(() => nextMembers(current, { members: [h("0c"), h("0c")], threshold: 1 }), "PARAMS_INVALID");
    throwsCode(() => nextMembers(current, { members: ["abc"], threshold: 1 }), "PARAMS_INVALID");
  });
});

// ------------------------------------------------------------ the parts

const bundled = hasBundledBlueprint();

type Part = { kind: string; [key: string]: unknown };
const flatParts = (parts: PartEntry[]): Part[] =>
  (parts as unknown[]).flat(Infinity).filter((p): p is Part => typeof p === "object" && p !== null);
const ofKind = (parts: PartEntry[], kind: string): Part[] => flatParts(parts).filter((p) => p.kind === kind);
const at = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined), value);
const outDatum = (parts: PartEntry[]): SettingsDatum =>
  settingsDatumFromData(dataFromCbor(at(ofKind(parts, "output")[0], "output", "plutus_data", "value", "hex") as string));

function utxo(input: TxInput, address: string, amount: Record<string, bigint>, datum?: Data): UTxO {
  return {
    input,
    output: {
      address,
      amount: Object.entries(amount).map(([unit, q]) => ({ unit, quantity: q.toString() })),
      ...(datum !== undefined && { plutusData: serializeData(datum, "Mesh") }),
    },
  };
}

describe.runIf(bundled)("guardian Propose and Apply parts (spec §7, §9)", () => {
  const vault: VaultScripts = bundled
    ? vaultScripts({
        networkId: 0,
        owner: OWNER,
        guardian: GUARDIAN,
        seeds: { members: txIn("1"), guard: txIn("2"), wallet: txIn("3") },
        params: { ...DEVNET_PARAMS, recoveryDelay: 60_000n },
      })
    : (null as unknown as VaultScripts);
  const ctx: VaultContext = { vault };
  const guardUnit = () => vault.scripts.settings_guard.hash + vault.settingsTokenName;
  const membersUnit = () => vault.scripts.settings_members.hash + vault.settingsTokenName;
  const guardUtxo = (d: SettingsDatum) =>
    utxo(txIn("e"), vault.guardAddress, { lovelace: 2n * ADA, [guardUnit()]: 1n }, settingsDatumToData(d));
  const membersUtxo = (d: SettingsDatum) =>
    utxo(txIn("d"), vault.membersAddress, { lovelace: 2n * ADA, [membersUnit()]: 1n }, settingsDatumToData(d));
  const ttl = Number(DEVNET_PARAMS.proposeTtl);

  it("Propose writes next and next_apply = validFrom + proposeTtl + guard_delay, guardian signs", () => {
    const parts = proposeGuardParts({ ...ctx, settingsUtxo: guardUtxo(settings(g(false, 3n))), validFrom: T0, op: freeze });
    expect(ofKind(parts, "guard").map((p) => at(p, "credential", "value"))).toEqual([GUARDIAN]);
    const d = outDatum(parts);
    expect(d.current).toEqual(g(false, 3n));
    expect(d.next).toEqual(g(true, 3n));
    expect(d.nextApply).toBe(T0 + ttl + Number(DEVNET_PARAMS.guardDelay));
  });

  it("Propose needs the Settings Guard NFT", () => {
    const noNft = utxo(txIn("e"), vault.guardAddress, { lovelace: 2n * ADA }, settingsDatumToData(settings(g(false, 0n))));
    throwsCode(() => proposeGuardParts({ ...ctx, settingsUtxo: noNft, validFrom: T0, op: freeze }), "UTXO_NOT_FOUND");
  });

  it("cancelAll reads the queue from the vault datum", () => {
    const state: BrankasState = {
      period: 0n,
      accSpend: 0n,
      pending: [{ id: 0n, recipient: keyAddress(h("aa")), amount: ADA, createdAt: BigInt(T0 + 250_000), releaseAfter: 0n }],
      nextId: 1n,
    };
    const datum = withBrankasState(vault.initialWalletDatum, vault.scripts.brankas_policy.hash, state);
    const walletUtxo = utxo(txIn("c"), vault.walletAddress, {
      lovelace: 10n * ADA,
      [vault.scripts.smart_wallet.hash + vault.walletTokenName]: 1n,
    }, walletDatumToData(datum));
    const op: GuardOp = { type: "cancelAll", pending: pendingOf(ctx, walletUtxo), now: BigInt(T0) };
    const parts = proposeGuardParts({ ...ctx, settingsUtxo: guardUtxo(settings(g(false, 0n))), validFrom: T0, op });
    expect(outDatum(parts).next).toEqual(g(false, BigInt(T0 + 250_001)));
  });

  it("rotateMembers uses recovery_delay", () => {
    const parts = proposeMembersParts({
      ...ctx,
      settingsUtxo: membersUtxo(settings(vault.initialMembersValue)),
      validFrom: T0,
      members: { members: [h("0c")], threshold: 1 },
    });
    expect(outDatum(parts).nextApply).toBe(T0 + ttl + 60_000);
  });

  it("Apply pre-checks: a proposal, its time, a readable value, cancel_before not lowered", () => {
    const apply = (d: SettingsDatum, validFrom = T0 + 100_000, which: "settings_guard" | "settings_members" = "settings_guard") =>
      applySettingsParts({ ...ctx, which, settingsUtxo: which === "settings_guard" ? guardUtxo(d) : membersUtxo(d), validFrom });
    throwsCode(() => apply(settings(g(false, 0n))), "NO_PROPOSAL");
    throwsCode(() => apply(settings(g(false, 0n), g(true, 0n), T0 + 100_001)), "RANGE_INVALID");
    throwsCode(() => apply(settings(g(false, 0n), mConStr0([]), T0)), "DATUM_INVALID");
    throwsCode(() => apply(settings(g(false, 9n), g(true, 8n), T0)), "DATUM_INVALID");
    throwsCode(() => apply(settings(vault.initialMembersValue, mConStr0([[], 1n]), T0), undefined, "settings_members"), "PARAMS_INVALID");
    const parts = apply(settings(g(false, 0n), g(true, 0n), T0));
    expect(outDatum(parts)).toEqual(settings(g(true, 0n)));
  });

  it("Propose and Apply evaluate against the settings script and fit 16 384 bytes", async () => {
    const builder = new TxBuilder({
      network: NETWORK,
      params: DEFAULT_PROTOCOL_PARAMETERS,
      costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
    });
    const payerAddress = keyAddress(GUARDIAN);
    const build = (parts: PartEntry[], known: UTxO) =>
      builder.build(parts, {
        payer: { changeAddress: payerAddress, utxos: [utxo(txIn("9"), payerAddress, { lovelace: 1_000n * ADA })] },
        knownUtxos: [known],
      });
    const before = guardUtxo(settings(g(false, 0n)));
    const proposeP = proposeGuardParts({ ...ctx, settingsUtxo: before, validFrom: T0, op: freeze });
    const proposed = await build(proposeP, before);
    const out = proposed.outputs.find((o) => o.label === "settings")!;
    const after = utxo({ txHash: out.txHash, outputIndex: out.outputIndex }, vault.guardAddress, { lovelace: 2n * ADA, [guardUnit()]: 1n }, settingsDatumToData(outDatum(proposeP)));
    const nextApply = readSettingsDatum(after).nextApply!;
    const applied = await build(applySettingsParts({ ...ctx, which: "settings_guard", settingsUtxo: after, validFrom: nextApply }), after);
    const size = (b: { tx: string }) => b.tx.length / 2 + 110;
    console.log(`[brankas] guardian offline builds: propose ${size(proposed)} bytes fee ${proposed.fee}, apply ${size(applied)} bytes fee ${applied.fee}`);
    for (const b of [proposed, applied]) expect(size(b)).toBeLessThan(MAX_TX_SIZE);
    expect(proposed.validity).toMatchObject({ from: T0, until: T0 + ttl });
    expect(applied.validity).toMatchObject({ from: nextApply });
  });
});
