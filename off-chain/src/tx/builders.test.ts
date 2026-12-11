import {
  applyCborEncoding,
  customNetwork,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  minCoin,
  output,
  type PartEntry,
  serializeAddressObj,
  serializeData,
  TxBuilder,
  type TxInput,
  type UTxO,
} from "@meshsdk/core";
import { settingsDatumToData, walletConfigToData, walletDatumToData, type WalletDatum } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  brankasActionFromData,
  type BrankasState,
  brankasStateOf,
  dataFromCbor,
  type GuardState,
  guardStateToData,
  INITIAL_BRANKAS_STATE,
  type Pending,
  walletDatumFromData,
  withBrankasState,
} from "../datum.js";
import type { Deployment } from "../deployment.js";
import { type BrankasErrorCode, isBrankasError } from "../errors.js";
import {
  DEVNET_PARAMS,
  hasBundledBlueprint,
  VAULT_SCRIPT_NAMES,
  type VaultScriptName,
  type VaultScripts,
  vaultScripts,
} from "../scripts.js";
import { MAX_TX_SIZE, type RefScripts, SPENDER_NAMES, type VaultContext } from "./common.js";
import { launchGuardParts, launchMembersParts, mintVaultParts } from "./create.js";
import {
  publishReferenceParts,
  reclaimReferenceParts,
  REFERENCE_BATCH_BYTES,
  referenceBatches,
  referenceLockAddress,
  refScriptsOf,
  withRefScripts,
} from "./reference.js";
import {
  buildParts,
  CLOCK_SKEW_MS,
  FEE_MARGIN,
  freeze,
  minFee,
  registeredCredentials,
  spendInstant,
  type TxContext,
  VKEY_WITNESS_BYTES,
} from "./run.js";
import { alignedRange } from "./state.js";
import {
  depositParts,
  executeWithdrawalParts,
  pruneParts,
  queueWithdrawalParts,
  spendInstantParts,
  spendSigners,
  type VaultSpendParams,
} from "./vault.js";

// The pure builders' parts, read back field by field: signers, withdraw-0
// redeemers, reference inputs, validity, outputs and the continuation datum.
// Needs the bundled blueprint (the two Brankas validators).

const bundled = hasBundledBlueprint();

const ADA = 1_000_000n;
// Slots start 123 ms past each second, so alignment is visible.
const NETWORK = customNetwork({ networkId: 0, systemStart: 1_700_000_000_123, slotLengthMs: 1000, epochLength: 432_000 });
const P0 = 1_700_000_100_000; // a devnet period boundary (interval 300 000 ms)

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
const ALICE = keyAddress(h("aa"));

function devnetVault(): VaultScripts {
  return vaultScripts({
    networkId: 0,
    owner: OWNER,
    guardian: GUARDIAN,
    seeds: { members: txIn("1"), guard: txIn("2"), wallet: txIn("3") },
    params: DEVNET_PARAMS,
  });
}

/** Every script at its own (made-up) reference UTxO. */
const fakeRefs = (): RefScripts =>
  Object.fromEntries(VAULT_SCRIPT_NAMES.map((n, i) => [n, txIn("f", i)])) as RefScripts;

function utxo(input: TxInput, address: string, amount: Record<string, bigint>, datum?: Parameters<typeof serializeData>[0]): UTxO {
  return {
    input,
    output: {
      address,
      amount: Object.entries(amount).map(([unit, q]) => ({ unit, quantity: q.toString() })),
      ...(datum !== undefined && { plutusData: serializeData(datum, "Mesh") }),
    },
  };
}

/** The vault UTxO holding `state`, and both Settings UTxOs, as the chain returns them. */
function vaultUtxos(ctx: VaultContext, state: BrankasState, opts: { lovelace?: bigint; guard?: GuardState } = {}) {
  const { vault } = ctx;
  const datum = withBrankasState(vault.initialWalletDatum, vault.scripts.brankas_policy.hash, state);
  const settings = (current: Parameters<typeof settingsDatumToData>[0]["current"]) =>
    settingsDatumToData({ current, next: null, nextApply: null });
  return {
    walletUtxo: utxo(txIn("c"), vault.walletAddress, {
      lovelace: opts.lovelace ?? 200n * ADA,
      [vault.scripts.smart_wallet.hash + vault.walletTokenName]: 1n,
    }, walletDatumToData(datum)),
    membersUtxo: utxo(txIn("d"), vault.membersAddress, {
      lovelace: 2n * ADA,
      [vault.scripts.settings_members.hash + vault.settingsTokenName]: 1n,
    }, settings(vault.initialMembersValue)),
    guardUtxo: utxo(txIn("e"), vault.guardAddress, {
      lovelace: 2n * ADA,
      [vault.scripts.settings_guard.hash + vault.settingsTokenName]: 1n,
    }, settings(guardStateToData(opts.guard ?? { frozen: false, cancelBefore: 0n }))),
  };
}

// ---------------------------------------------------------- part readers

type Part = { kind: string; [key: string]: unknown };

const flatParts = (parts: PartEntry[]): Part[] =>
  (parts as unknown[]).flat(Infinity).filter((p): p is Part => typeof p === "object" && p !== null);
const ofKind = (parts: PartEntry[], kind: string): Part[] => flatParts(parts).filter((p) => p.kind === kind);
const at = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined), value);
const one = (parts: PartEntry[], kind: string): Part => {
  const found = ofKind(parts, kind);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const redeemerOf = (p: Part) => dataFromCbor(at(p, "witness", "redeemer", "data", "hex") as string);
const outputLabelled = (parts: PartEntry[], label: string) => ofKind(parts, "output").find((o) => o.label === label);
const outputDatum = (o: Part | undefined): WalletDatum =>
  walletDatumFromData(dataFromCbor(at(o, "output", "plutus_data", "value", "hex") as string));
const datumHex = (d: WalletDatum) => serializeData(walletDatumToData(d), "Mesh");
const refOf = (p: Part) => at(p, "witness", "script", "input");
const refInput = (input: TxInput) => ({ transaction_id: input.txHash, index: input.outputIndex });
const inputIds = (ps: Part[]) => ps.map((p) => at(p, "input"));

function throwsCode(f: () => unknown, code: BrankasErrorCode): void {
  try {
    f();
  } catch (e) {
    expect(isBrankasError(e, code), String(e)).toBe(true);
    return;
  }
  throw new Error(`expected BrankasError ${code}`);
}

const entry = (id: bigint, createdAt: bigint, releaseAfter: bigint): Pending => ({
  id,
  recipient: ALICE,
  amount: 70n * ADA,
  createdAt,
  releaseAfter,
});

describe.runIf(bundled)("vault Spend builders (spec §5, §9)", () => {
  const vault = bundled ? devnetVault() : (null as unknown as VaultScripts);
  const refs = fakeRefs();
  const ctx: VaultContext = { vault, refs };
  const brankas = () => vault.scripts.brankas_policy.hash;
  const spendInput = (state: BrankasState, opts: Parameters<typeof vaultUtxos>[2] = {}): VaultSpendParams => ({
    ...ctx,
    ...vaultUtxos(ctx, state, opts),
    network: NETWORK,
    validFrom: P0 + 10_000,
    validUntil: P0 + 70_000,
  });
  const range = { from: P0 + 10_123, until: P0 + 69_123 };
  const period = BigInt(P0) + DEVNET_PARAMS.interval;

  function commonChecks(parts: PartEntry[], action: string): void {
    // The owner signs (Settings Members holds [owner], threshold 1).
    expect(ofKind(parts, "guard").map((g) => at(g, "credential", "value"))).toEqual([OWNER]);
    // Every spender runs as withdraw-0 through its reference script.
    const ws = ofKind(parts, "withdrawal");
    expect(ws.map((w) => at(w, "witness", "script", "scriptHash"))).toEqual(SPENDER_NAMES.map((n) => vault.scripts[n].hash));
    expect(ws.map(refOf)).toEqual(SPENDER_NAMES.map((n) => refInput(refs[n]!)));
    expect(ws.map((w) => at(w, "amount"))).toEqual(["0", "0", "0", "0"]);
    // fee_cap, asset_allow_list, freeze_guard: Constr0[]; brankas_policy: the action.
    for (const w of ws.slice(0, 3)) expect(redeemerOf(w)).toEqual({ alternative: 0, fields: [] });
    expect(brankasActionFromData(redeemerOf(ws[3]!), 0).type).toBe(action);
    // Explicit, slot-aligned validity.
    expect(one(parts, "validity")).toMatchObject(range);
    // The vault is spent through its reference script with the Spend redeemer.
    const s = one(parts, "spend");
    expect(refOf(s)).toEqual(refInput(refs.smart_wallet!));
    expect(redeemerOf(s)).toEqual({ alternative: 0, fields: [] });
    // Both Settings as reference inputs.
    expect(inputIds(ofKind(parts, "referenceInput"))).toEqual([refInput(txIn("d")), refInput(txIn("e"))]);
  }

  it("Instant pays the recipient and charges the period", () => {
    const parts = spendInstantParts({ ...spendInput(INITIAL_BRANKAS_STATE), recipient: ALICE, amount: 5n * ADA });
    commonChecks(parts, "Instant");
    expect(at(outputLabelled(parts, "payout"), "output")).toEqual({ address: ALICE, amount: { coin: String(5n * ADA) } });
    const cont = outputLabelled(parts, "wallet");
    expect(at(cont, "output", "address")).toBe(vault.walletAddress);
    expect(at(cont, "output", "amount", "coin")).toBe(String(195n * ADA));
    expect(at(cont, "output", "amount", "multiasset", vault.scripts.smart_wallet.hash, vault.walletTokenName)).toBe("1");
    const datum = outputDatum(cont);
    expect(brankasStateOf(datum, brankas(), 0)).toEqual({ period, accSpend: 5n * ADA, pending: [], nextId: 0n });
    // Only the brankas_policy entry changes.
    expect(datum.spenders.map((s) => s.scriptHash)).toEqual(vault.initialWalletDatum.spenders.map((s) => s.scriptHash));
    expect(datumHex({ spenders: [], depositors: datum.depositors })).toBe(datumHex({ spenders: [], depositors: vault.initialWalletDatum.depositors }));
    expect(ofKind(parts, "output")).toHaveLength(2);
  });

  it("Instant over the period cap is refused before building", () => {
    const state = { ...INITIAL_BRANKAS_STATE, period, accSpend: 46n * ADA };
    throwsCode(() => spendInstantParts({ ...spendInput(state), recipient: ALICE, amount: 5n * ADA }), "PERIOD_CAP_EXCEEDED");
    expect(() => spendInstantParts({ ...spendInput(state), recipient: ALICE, amount: 4n * ADA })).not.toThrow();
  });

  it("Queue adds the entry at the aligned upper bound and moves no value", () => {
    const parts = queueWithdrawalParts({ ...spendInput(INITIAL_BRANKAS_STATE), recipient: ALICE, amount: 70n * ADA });
    commonChecks(parts, "Queue");
    expect(brankasActionFromData(redeemerOf(ofKind(parts, "withdrawal")[3]!), 0)).toEqual({
      type: "Queue",
      recipient: ALICE,
      amount: 70n * ADA,
    });
    expect(outputLabelled(parts, "payout")).toBeUndefined();
    const cont = outputLabelled(parts, "wallet");
    expect(at(cont, "output", "amount", "coin")).toBe(String(200n * ADA));
    expect(brankasStateOf(outputDatum(cont), brankas(), 0)).toEqual({
      period,
      accSpend: 0n,
      pending: [entry(0n, BigInt(range.until), BigInt(range.until) + DEVNET_PARAMS.delay)],
      nextId: 1n,
    });
  });

  it("Queue refuses a full queue and the vault as recipient", () => {
    const full = { ...INITIAL_BRANKAS_STATE, pending: [0n, 1n, 2n, 3n, 4n].map((i) => entry(i, 1n, 2n)), nextId: 5n };
    throwsCode(() => queueWithdrawalParts({ ...spendInput(full), recipient: ALICE, amount: ADA }), "QUEUE_FULL");
    throwsCode(
      () => queueWithdrawalParts({ ...spendInput(INITIAL_BRANKAS_STATE), recipient: vault.walletAddress, amount: ADA }),
      "RECIPIENT_INVALID",
    );
  });

  it("Execute pays exactly the amount to the recipient and removes the entry", () => {
    const released = entry(7n, 1n, BigInt(range.from));
    const other = entry(8n, 2n, BigInt(range.from) + 1n);
    const state = { period, accSpend: 3n * ADA, pending: [released, other], nextId: 9n };
    const parts = executeWithdrawalParts({ ...spendInput(state), id: 7n });
    commonChecks(parts, "Execute");
    expect(brankasActionFromData(redeemerOf(ofKind(parts, "withdrawal")[3]!), 0)).toEqual({ type: "Execute", id: 7n });
    expect(at(outputLabelled(parts, "payout"), "output")).toEqual({ address: ALICE, amount: { coin: String(70n * ADA) } });
    const cont = outputLabelled(parts, "wallet");
    expect(at(cont, "output", "amount", "coin")).toBe(String(130n * ADA));
    expect(brankasStateOf(outputDatum(cont), brankas(), 0)).toEqual({ period, accSpend: 3n * ADA, pending: [other], nextId: 9n });
    // Only the payout and the continuation: nothing else leaves the vault.
    expect(ofKind(parts, "output")).toHaveLength(2);
  });

  it("Execute refuses unreleased, cancelled and unknown entries", () => {
    const early = entry(0n, 1n, BigInt(range.from) + 1n);
    throwsCode(() => executeWithdrawalParts({ ...spendInput({ ...INITIAL_BRANKAS_STATE, pending: [early], nextId: 1n }), id: 0n }), "NOT_RELEASED");
    const due = entry(0n, 10n, 0n);
    throwsCode(
      () =>
        executeWithdrawalParts({
          ...spendInput({ ...INITIAL_BRANKAS_STATE, pending: [due], nextId: 1n }, { guard: { frozen: false, cancelBefore: 11n } }),
          id: 0n,
        }),
      "ENTRY_CANCELLED",
    );
    throwsCode(() => executeWithdrawalParts({ ...spendInput(INITIAL_BRANKAS_STATE), id: 0n }), "ENTRY_NOT_FOUND");
  });

  it("Prune removes the cancelled entries only", () => {
    const keep = entry(1n, 50n, 60n);
    const state = { ...INITIAL_BRANKAS_STATE, pending: [entry(0n, 49n, 60n), keep], nextId: 2n };
    const parts = pruneParts(spendInput(state, { guard: { frozen: false, cancelBefore: 50n } }));
    commonChecks(parts, "Prune");
    expect(outputLabelled(parts, "payout")).toBeUndefined();
    expect(brankasStateOf(outputDatum(outputLabelled(parts, "wallet")), brankas(), 0)).toEqual({
      period,
      accSpend: 0n,
      pending: [keep],
      nextId: 2n,
    });
  });

  it("Instant refuses the vault as recipient (smart wallet continuation rule)", () => {
    throwsCode(
      () => spendInstantParts({ ...spendInput(INITIAL_BRANKAS_STATE), recipient: vault.walletAddress, amount: 5n * ADA }),
      "RECIPIENT_INVALID",
    );
  });

  it("refuses a Spend that leaves the vault under its min UTxO", () => {
    const ten = spendInput(INITIAL_BRANKAS_STATE, { lovelace: 10n * ADA });
    throwsCode(() => spendInstantParts({ ...ten, recipient: ALICE, amount: 9_900_000n }), "AMOUNT_INVALID");
    throwsCode(() => spendInstantParts({ ...ten, recipient: ALICE, amount: 11n * ADA }), "AMOUNT_INVALID");
    expect(() => spendInstantParts({ ...ten, recipient: ALICE, amount: 5n * ADA })).not.toThrow();
    // Queue moves nothing, but its larger datum raises the continuation's min UTxO.
    const thin = spendInput(INITIAL_BRANKAS_STATE, { lovelace: 1_000_000n });
    throwsCode(() => queueWithdrawalParts({ ...thin, recipient: ALICE, amount: ADA }), "AMOUNT_INVALID");
    const released = { ...INITIAL_BRANKAS_STATE, pending: [entry(0n, 1n, 0n)], nextId: 1n };
    throwsCode(() => executeWithdrawalParts({ ...spendInput(released, { lovelace: 70n * ADA }), id: 0n }), "AMOUNT_INVALID");
  });

  it("signers follow Settings Members current, not the deploy-time owner (spec §7.5)", () => {
    const NEW = h("0c");
    const base = spendInput(INITIAL_BRANKAS_STATE);
    const membersUtxo = utxo(base.membersUtxo.input, base.membersUtxo.output.address, {
      lovelace: 2n * ADA,
      [vault.scripts.settings_members.hash + vault.settingsTokenName]: 1n,
    }, settingsDatumToData({ current: walletConfigToData({ members: [NEW], threshold: 1 }), next: null, nextApply: null }));
    const parts = pruneParts({ ...base, membersUtxo });
    expect(ofKind(parts, "guard").map((g) => at(g, "credential", "value"))).toEqual([NEW]);
    throwsCode(() => pruneParts({ ...base, membersUtxo, signers: [OWNER] }), "SIGNER_MISSING");
    expect(spendSigners(base.membersUtxo)).toEqual([OWNER]);
    throwsCode(() => spendSigners(base.membersUtxo, [GUARDIAN]), "SIGNER_MISSING");
  });

  it("every action is refused while frozen", () => {
    const frozen = { guard: { frozen: true, cancelBefore: 0n } };
    const state = { ...INITIAL_BRANKAS_STATE, pending: [entry(0n, 1n, 0n)], nextId: 1n };
    throwsCode(() => spendInstantParts({ ...spendInput(state, frozen), recipient: ALICE, amount: ADA }), "VAULT_FROZEN");
    throwsCode(() => queueWithdrawalParts({ ...spendInput(state, frozen), recipient: ALICE, amount: ADA }), "VAULT_FROZEN");
    throwsCode(() => executeWithdrawalParts({ ...spendInput(state, frozen), id: 0n }), "VAULT_FROZEN");
    throwsCode(() => pruneParts(spendInput(state, frozen)), "VAULT_FROZEN");
  });

  it("refuses a wallet UTxO without the vault NFT", () => {
    const input = spendInput(INITIAL_BRANKAS_STATE);
    const fake = { ...input.walletUtxo, output: { ...input.walletUtxo.output, amount: [{ unit: "lovelace", quantity: "1" }] } };
    throwsCode(() => pruneParts({ ...input, walletUtxo: fake }), "UTXO_NOT_FOUND");
  });

  it("attaches scripts inline when no reference is known", () => {
    const parts = pruneParts({ ...spendInput(INITIAL_BRANKAS_STATE), refs: {} });
    expect(ofKind(parts, "withdrawal").map((w) => at(w, "witness", "script", "type"))).toEqual(["attached", "attached", "attached", "attached"]);
  });
});

describe.runIf(bundled)("Deposit builder (spec §9, S5)", () => {
  it("runs the depositor and adds lovelace, datum unchanged", () => {
    const vault = devnetVault();
    const ctx: VaultContext = { vault, refs: fakeRefs() };
    const { walletUtxo } = vaultUtxos(ctx, INITIAL_BRANKAS_STATE);
    const parts = depositParts({ ...ctx, walletUtxo, lovelace: 25n * ADA });
    const w = one(parts, "withdrawal");
    expect(at(w, "witness", "script", "scriptHash")).toBe(vault.scripts.asset_deposit_allow_list.hash);
    expect(redeemerOf(w)).toEqual({ alternative: 0, fields: [] });
    expect(refOf(one(parts, "spend"))).toEqual(refInput(fakeRefs().smart_wallet!));
    const cont = outputLabelled(parts, "wallet");
    expect(at(cont, "output", "amount", "coin")).toBe(String(225n * ADA));
    expect(datumHex(outputDatum(cont))).toBe(datumHex(vault.initialWalletDatum));
    expect(ofKind(parts, "validity")).toHaveLength(0);
    expect(ofKind(parts, "referenceInput")).toHaveLength(0);
    throwsCode(() => depositParts({ ...ctx, walletUtxo, lovelace: 0n }), "AMOUNT_INVALID");
  });
});

describe.runIf(bundled)("vault creation builders (spec §4.1, §4.4)", () => {
  const vault = bundled ? devnetVault() : (null as unknown as VaultScripts);
  const refs = fakeRefs();
  const ctx: VaultContext = { vault, refs };

  it("Mint registers the four spenders and the depositor through reference scripts", () => {
    const parts = mintVaultParts(ctx);
    expect(ofKind(parts, "guard").map((g) => at(g, "credential", "value"))).toEqual([GUARDIAN]);
    const certs = ofKind(parts, "certificate");
    const names: VaultScriptName[] = ["fee_cap", "asset_allow_list", "freeze_guard", "brankas_policy", "asset_deposit_allow_list"];
    expect(certs.map((c) => at(c, "certificate", "type"))).toEqual(names.map(() => "STAKE_REGISTRATION"));
    expect(certs.map((c) => at(c, "certificate", "value", "stake_credential", "value"))).toEqual(names.map((n) => vault.scripts[n].hash));
    expect(certs.map(refOf)).toEqual(names.map((n) => refInput(refs[n]!)));
    const m = one(parts, "mint");
    expect(at(m, "policyId")).toBe(vault.scripts.smart_wallet.hash);
    expect(at(m, "assets")).toEqual({ [vault.walletTokenName]: "1" });
    expect(refOf(m)).toEqual(refInput(refs.smart_wallet!));
    expect(inputIds(ofKind(parts, "spend"))).toEqual([refInput(vault.config.seeds.wallet)]);
    const out = outputLabelled(parts, "wallet");
    expect(at(out, "output", "address")).toBe(vault.walletAddress);
    const datum = outputDatum(out);
    expect(datumHex(datum)).toBe(datumHex(vault.initialWalletDatum));
    expect(brankasStateOf(datum, vault.scripts.brankas_policy.hash, 0)).toEqual(INITIAL_BRANKAS_STATE);
  });

  it("launches both Settings from their configured seeds", () => {
    const seed = (input: TxInput) => utxo(input, keyAddress(GUARDIAN), { lovelace: 5n * ADA });
    for (const [parts, address, value] of [
      [launchMembersParts(ctx, seed(vault.config.seeds.members)), vault.membersAddress, vault.initialMembersValue],
      [launchGuardParts(ctx, seed(vault.config.seeds.guard)), vault.guardAddress, vault.initialGuardValue],
    ] as const) {
      expect(ofKind(parts, "guard").map((g) => at(g, "credential", "value"))).toEqual([GUARDIAN]);
      const out = outputLabelled(parts, "settings");
      expect(at(out, "output", "address")).toBe(address);
      expect(at(out, "output", "plutus_data", "value", "hex")).toBe(
        serializeData(settingsDatumToData({ current: value, next: null, nextApply: null }), "Mesh"),
      );
    }
    throwsCode(() => launchMembersParts(ctx, seed(vault.config.seeds.guard)), "PARAMS_INVALID");
  });
});

describe.runIf(bundled)("reference scripts (spec §4.6, A8)", () => {
  const vault = bundled ? devnetVault() : (null as unknown as VaultScripts);

  it("batches all eight scripts in deploy order under the byte budget", () => {
    const batches = referenceBatches(vault);
    expect(batches.flat()).toEqual([...VAULT_SCRIPT_NAMES]);
    for (const b of batches) {
      expect(b.reduce((n, name) => n + vault.scripts[name].code.length / 2, 0)).toBeLessThanOrEqual(REFERENCE_BATCH_BYTES);
    }
  });

  it("publishes each script as a reference script at the guardian's lock address", () => {
    const parts = publishReferenceParts(vault, ["fee_cap", "brankas_policy"]);
    const outs = ofKind(parts, "output");
    expect(outs.map((o) => o.label)).toEqual(["fee_cap", "brankas_policy"]);
    for (const o of outs) expect(at(o, "output", "address")).toBe(referenceLockAddress(0, vault.config.guardian));
    expect(outs.every((o) => at(o, "output", "script_ref") !== undefined)).toBe(true);
  });

  it("locks reference scripts away from the guardian's wallet address (M1)", () => {
    const lock = referenceLockAddress(0, vault.config.guardian);
    expect(lock).not.toBe(keyAddress(vault.config.guardian));
    expect(lock).not.toBe(referenceLockAddress(0, vault.config.owner));
  });

  it("reclaims every recorded reference script with the guardian's native script (M1)", async () => {
    const refs = fakeRefs();
    const parts = reclaimReferenceParts(vault.config.guardian, refs);
    expect(ofKind(parts, "spend")).toHaveLength(VAULT_SCRIPT_NAMES.length);
    const lock = referenceLockAddress(0, vault.config.guardian);
    const known = VAULT_SCRIPT_NAMES.map((n) => utxo(refs[n]!, lock, { lovelace: 15n * ADA }));
    const guardianAddress = keyAddress(vault.config.guardian);
    const built = await buildParts(
      { builder: offlineBuilder(), wallet: { changeAddress: guardianAddress, utxos: [utxo(txIn("8"), guardianAddress, { lovelace: 10n * ADA })] } },
      parts,
      { knownUtxos: known },
    );
    expect(built.signers.keyHashes).toContain(vault.config.guardian);
    expect(() => reclaimReferenceParts(vault.config.guardian, {})).toThrow(/No reference scripts/);
  });

  it("records and reads back reference UTxOs in a deployment", () => {
    const d = {
      scripts: Object.fromEntries(VAULT_SCRIPT_NAMES.map((n) => [n, { hash: vault.scripts[n].hash }])),
    } as unknown as Deployment;
    const refs = fakeRefs();
    expect(refScriptsOf(withRefScripts(d, refs))).toEqual(refs);
    expect(refScriptsOf(d)).toEqual({});
  });
});

// ------------------------------------------------------- transaction size

const offlineBuilder = () =>
  new TxBuilder({
    network: NETWORK,
    params: DEFAULT_PROTOCOL_PARAMETERS,
    costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
  });

/**
 * Build offline: no provider, the scripts evaluated by Mesh's local
 * evaluator against these UTxOs, the reference scripts given as known UTxOs.
 * With `feeCap`, the two builds of `buildParts` (fee fixed at the cap, then
 * at the measured minimum), so `fee_cap` passes at the real fee.
 */
async function offlineBuild(ctx: VaultContext, parts: PartEntry[], extra: UTxO[], feeCap?: bigint) {
  const lock = referenceLockAddress(0, ctx.vault.config.guardian);
  const refUtxos = VAULT_SCRIPT_NAMES.map((n) => ({
    txHash: ctx.refs![n]!.txHash,
    outputIndex: ctx.refs![n]!.outputIndex,
    address: lock,
    value: { lovelace: 30n * ADA },
    script: {
      type: "plutus" as const,
      version: "V3" as const,
      code: applyCborEncoding(ctx.vault.scripts[n].code),
      hash: ctx.vault.scripts[n].hash,
    },
  }));
  const payerAddress = keyAddress(OWNER);
  const wallet = { changeAddress: payerAddress, utxos: [utxo(txIn("9"), payerAddress, { lovelace: 1_000n * ADA })] };
  return buildParts({ builder: offlineBuilder(), wallet }, parts, {
    knownUtxos: [...refUtxos, ...extra],
    ...(feeCap !== undefined && { feeCap }),
  });
}

/** Signed size: the unsigned body plus one vkey witness per required key. */
const signedSize = (built: { tx: string; signers: { keyHashes: string[] } }) =>
  built.tx.length / 2 + VKEY_WITNESS_BYTES * built.signers.keyHashes.length;

describe.runIf(bundled)("offline build: scripts pass, sizes fit (spec §4.6)", () => {
  const vault = bundled ? devnetVault() : (null as unknown as VaultScripts);
  const ctx: VaultContext = { vault, refs: fakeRefs() };

  it("Mint and every action evaluate and fit 16 384 bytes; Spends pay under max_fee", async () => {
    const seed = utxo(vault.config.seeds.wallet, keyAddress(OWNER), { lovelace: 5n * ADA });
    const state: BrankasState = {
      period: 0n,
      accSpend: 0n,
      pending: [0n, 1n, 2n, 3n].map((i) => entry(i, 1n, 0n)),
      nextId: 4n,
    };
    const u = vaultUtxos(ctx, state);
    const extra = [u.walletUtxo, u.membersUtxo, u.guardUtxo];
    const spend: VaultSpendParams = { ...ctx, ...u, network: NETWORK, validFrom: P0 + 10_000, validUntil: P0 + 70_000 };
    const cap = DEVNET_PARAMS.maxFee;
    const builds = {
      mint: await offlineBuild(ctx, mintVaultParts(ctx), [seed]),
      deposit: await offlineBuild(ctx, depositParts({ ...ctx, walletUtxo: u.walletUtxo, lovelace: ADA }), extra),
      instant: await offlineBuild(ctx, spendInstantParts({ ...spend, recipient: ALICE, amount: ADA }), extra, cap),
      queue: await offlineBuild(ctx, queueWithdrawalParts({ ...spend, recipient: ALICE, amount: ADA }), extra, cap),
      execute: await offlineBuild(ctx, executeWithdrawalParts({ ...spend, id: 0n }), extra, cap),
      prune: await offlineBuild(ctx, pruneParts(spend), extra, cap),
    };
    const report = Object.fromEntries(
      Object.entries(builds).map(([k, b]) => [k, { bytes: signedSize(b), fee: b.fee, mem: b.exUnits.mem, steps: b.exUnits.steps }]),
    );
    console.log("[brankas] offline builds:", report);
    for (const b of Object.values(builds)) expect(signedSize(b)).toBeLessThan(MAX_TX_SIZE);
    for (const k of ["instant", "queue", "execute", "prune"] as const) expect(builds[k].fee).toBeLessThan(cap);
    // The validity range in the body is the aligned one the datum used.
    expect(builds.queue.validity).toMatchObject({ from: P0 + 10_123, until: P0 + 69_123 });
  });

  it("Execute of an entry under the min UTxO: the payer tops the payout up, the vault pays the amount (F1)", async () => {
    const small: Pending = { ...entry(0n, 1n, 0n), amount: 500_000n };
    const u = vaultUtxos(ctx, { ...INITIAL_BRANKAS_STATE, pending: [small], nextId: 1n });
    const spend: VaultSpendParams = { ...ctx, ...u, network: NETWORK, validFrom: P0 + 10_000, validUntil: P0 + 70_000 };
    const parts = executeWithdrawalParts({ ...spend, id: 0n });
    const need = minCoin(output({ address: ALICE, value: { lovelace: 1n } }), DEFAULT_PROTOCOL_PARAMETERS);
    expect(need).toBeGreaterThan(500_000n);
    expect(at(outputLabelled(parts, "payout"), "output", "amount", "coin")).toBe(String(need));
    expect(at(outputLabelled(parts, "wallet"), "output", "amount", "coin")).toBe(String(200n * ADA - 500_000n));
    const built = await offlineBuild(ctx, parts, [u.walletUtxo, u.membersUtxo, u.guardUtxo], DEVNET_PARAMS.maxFee);
    expect(built.fee).toBeLessThan(DEVNET_PARAMS.maxFee);
  });

  it("buildParts keeps the build at the cap when the measured fee reaches it", async () => {
    const u = vaultUtxos(ctx, INITIAL_BRANKAS_STATE);
    const parts = depositParts({ ...ctx, walletUtxo: u.walletUtxo, lovelace: ADA });
    const free = await offlineBuild(ctx, parts, [u.walletUtxo]);
    // A cap under min fee + FEE_MARGIN: the second build is skipped.
    const cap = free.fee + FEE_MARGIN / 2n;
    expect((await offlineBuild(ctx, parts, [u.walletUtxo], cap)).fee).toBe(cap);
    // A roomy cap: rebuilt at the measured minimum plus FEE_MARGIN.
    const rebuilt = await offlineBuild(ctx, parts, [u.walletUtxo], 2n * ADA);
    expect(rebuilt.fee).toBeLessThan(2n * ADA);
    expect(rebuilt.fee - free.fee).toBeGreaterThanOrEqual(FEE_MARGIN);
    expect(rebuilt.fee - free.fee).toBeLessThan(FEE_MARGIN + 5_000n);
  });

  it("minFee matches the fee Mesh computes", async () => {
    const u = vaultUtxos(ctx, INITIAL_BRANKAS_STATE);
    const parts = depositParts({ ...ctx, walletUtxo: u.walletUtxo, lovelace: ADA });
    const free = await offlineBuild(ctx, parts, [u.walletUtxo]);
    const fixed = await offlineBuild(ctx, parts, [u.walletUtxo], 2n * ADA);
    const estimate = minFee(fixed, DEFAULT_PROTOCOL_PARAMETERS);
    expect(estimate).toBeGreaterThanOrEqual(free.fee);
    expect(estimate - free.fee).toBeLessThan(5_000n);
  });

  it("the reference-script batches fit 16 384 bytes", async () => {
    const payerAddress = keyAddress(GUARDIAN);
    for (const batch of referenceBatches(vault)) {
      const built = await offlineBuilder().build(publishReferenceParts(vault, batch), {
        payer: { changeAddress: payerAddress, utxos: [utxo(txIn("8"), payerAddress, { lovelace: 1_000n * ADA })] },
      });
      console.log(`[brankas] refScripts [${batch.join(", ")}]: ${signedSize(built)} bytes`);
      expect(signedSize(built)).toBeLessThan(MAX_TX_SIZE);
    }
  });
});

// The aligned range used above, spelled out.
describe("fixture range", () => {
  it("is slot aligned", () => {
    expect(alignedRange(NETWORK, P0 + 10_000, P0 + 70_000, DEVNET_PARAMS.interval)).toEqual({ from: P0 + 10_123, until: P0 + 69_123 });
  });
});

// ------------------------------------------------ network layer with a fake chain

/** A built transaction that only records its parts and runs `onSubmit`. */
function fakeBuilt(parts: PartEntry[], onSubmit: () => Promise<void>) {
  return {
    parts,
    tx: "00",
    exUnits: { mem: 0n, steps: 0n },
    inputs: [],
    referenceInputs: [],
    signers: { keyHashes: [] },
    outputs: [],
    fee: 0n,
    txHash: "ab".repeat(32),
    signedTx: "00",
    sign: async () => {},
    submit: onSubmit,
    awaitInclusion: async () => {},
  };
}

/** A TxContext whose builder records every built part list; `submit` decides each submit. */
function fakeChain(fetchAddressUTxOs: (address: string) => UTxO[], submit: (n: number) => Promise<void>, extra: object = {}) {
  const builds: PartEntry[][] = [];
  let submits = 0;
  const builder = {
    network: NETWORK,
    chain: async () => ({ params: DEFAULT_PROTOCOL_PARAMETERS }),
    build: async (parts: PartEntry[]) => {
      builds.push(parts);
      return fakeBuilt(parts, () => submit(++submits));
    },
  };
  const ctx = {
    builder,
    fetcher: { fetchAddressUTxOs: async (a: string) => fetchAddressUTxOs(a), ...extra },
    wallet: {},
    confirm: async () => {},
  } as unknown as TxContext;
  return { ctx, builds, submits: () => submits };
}

describe.runIf(bundled)("owner actions against a busy vault UTxO", () => {
  it("brk_aud_03 / brk_aud_07: a Deposit that spent the vault UTxO first makes the owner action rebuild on the new one", async () => {
    const vault = devnetVault();
    const vctx: VaultContext = { vault, refs: fakeRefs() };
    const first = vaultUtxos(vctx, INITIAL_BRANKAS_STATE);
    const moved = { ...first.walletUtxo, input: txIn("9") };
    let current = first.walletUtxo;
    const { ctx, builds, submits } = fakeChain(
      (a) => [a === vault.walletAddress ? current : a === vault.membersAddress ? first.membersUtxo : first.guardUtxo],
      async (n) => {
        if (n === 1) {
          current = moved; // a third party's zero-value Deposit landed first
          throw new Error('{"BadInputsUTxO":[{"txId":"cccc","index":0}]}');
        }
      },
    );
    const sent = await spendInstant(ctx, vctx, { recipient: ALICE, amount: 5n * ADA, now: P0 + 15_000 });
    expect(sent.txHash).toBe("ab".repeat(32));
    expect(submits()).toBe(2);
    const spent = (parts: PartEntry[]) => inputIds(ofKind(parts, "spend"));
    expect(spent(builds[0]!)).toEqual([refInput(txIn("c"))]);
    expect(spent(builds[builds.length - 1]!)).toEqual([refInput(txIn("9"))]);
  });

  it("brk_aud_03: any other submit error is not retried", async () => {
    const vault = devnetVault();
    const vctx: VaultContext = { vault, refs: fakeRefs() };
    const u = vaultUtxos(vctx, INITIAL_BRANKAS_STATE);
    const { ctx, submits } = fakeChain(
      (a) => [a === vault.walletAddress ? u.walletUtxo : a === vault.membersAddress ? u.membersUtxo : u.guardUtxo],
      async () => {
        throw new Error("FeeTooSmallUTxO");
      },
    );
    await expect(spendInstant(ctx, vctx, { recipient: ALICE, amount: 5n * ADA, now: P0 + 15_000 })).rejects.toThrow(/FeeTooSmall/);
    expect(submits()).toBe(1);
  });

  it("brk_aud_15: a credited spender reward account is withdrawn whole, not with 0", async () => {
    const vault = devnetVault();
    const vctx: VaultContext = { vault, refs: fakeRefs() };
    const u = vaultUtxos(vctx, INITIAL_BRANKAS_STATE);
    const credited = vault.rewardAddresses.fee_cap;
    const { ctx, builds } = fakeChain(
      (a) => [a === vault.walletAddress ? u.walletUtxo : a === vault.membersAddress ? u.membersUtxo : u.guardUtxo],
      async () => {},
      {
        fetchAccountInfo: async (a: string) => {
          if (a === credited) return { active: true, balance: "0", rewards: String(500n * ADA), withdrawals: "0" };
          throw new Error("404");
        },
      },
    );
    await spendInstant(ctx, vctx, { recipient: ALICE, amount: 5n * ADA, now: P0 + 15_000 });
    expect(ofKind(builds[0]!, "withdrawal").map((w) => at(w, "amount"))).toEqual([String(500n * ADA), "0", "0", "0"]);
    const deposit = depositParts({ ...vctx, walletUtxo: u.walletUtxo, lovelace: ADA, rewards: { asset_deposit_allow_list: 7n } });
    expect(at(one(deposit, "withdrawal"), "amount")).toBe("7");
  });

  it("brk_aud_04 / brk_aud_08: a spender credential registered before the Mint is found", async () => {
    const vault = devnetVault();
    const squatted = vault.rewardAddresses.brankas_policy;
    const fetcher = {
      get: async (url: string) => {
        if (url === `accounts/${squatted}`) return { active: true };
        throw new Error("404");
      },
    };
    expect(await registeredCredentials(fetcher, vault)).toEqual(["brankas_policy"]);
    expect(await registeredCredentials({ get: async () => ({ active: false }) }, vault)).toEqual([]);
  });
});

describe.runIf(bundled)("guardian Propose on a public network (spec §7.4)", () => {
  it("brk_aud_06 / brk_aud_11: an expired Propose is built and sent again, valid for ttl from now", async () => {
    const vault = devnetVault();
    const vctx: VaultContext = { vault, refs: fakeRefs() };
    const { guardUtxo } = vaultUtxos(vctx, INITIAL_BRANKAS_STATE);
    const unit = vault.scripts.settings_guard.hash + vault.settingsTokenName;
    const proposed = utxo(txIn("8"), vault.guardAddress, { lovelace: 2n * ADA, [unit]: 1n }, settingsDatumToData({
      current: guardStateToData({ frozen: false, cancelBefore: 0n }),
      next: guardStateToData({ frozen: true, cancelBefore: 0n }),
      nextApply: Date.now() - 10_000,
    }));
    let current = guardUtxo;
    const { ctx, builds, submits } = fakeChain(
      () => [current],
      async (n) => {
        if (n === 2) current = proposed; // the first Propose expired; the second lands
      },
    );
    const now = Date.now();
    const ttlMs = 50;
    const sent = await freeze(ctx, vctx, { now, ttlMs, expiryGraceMs: 0, pollMs: 1 });
    expect(sent.apply.txHash).toBe("ab".repeat(32));
    expect(submits()).toBe(3); // propose, propose again, apply
    expect(one(builds[0]!, "validity")).toMatchObject({ from: now - CLOCK_SKEW_MS, until: now + ttlMs });
  });
});
