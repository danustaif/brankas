import {
  type Data,
  deserializeDatum,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  serializeAddressObj,
  type UTxO,
} from "@meshsdk/core";
import {
  addressToData,
  type SettingsDatum,
  type WalletDatum,
} from "@contracts-library/meshjs";

import { BrankasError } from "./errors.js";

// Encoders and decoders for the Brankas on-chain types, mirroring spec §4.2
// and §4.3 exactly. Encoders produce Mesh `Data`; decoders read Mesh `Data`
// (use `dataFromCbor` for an inline datum fetched from the chain). Every Int
// decodes to bigint so large values survive unchanged.

/** Network id used to render decoded addresses as bech32: 0 test, 1 mainnet. */
export type NetworkId = 0 | 1;

export interface GuardState {
  frozen: boolean;
  /** POSIX ms. An entry with `createdAt < cancelBefore` is cancelled. */
  cancelBefore: bigint;
}

export interface Pending {
  id: bigint;
  /** Bech32 address. Its network id is not part of the on-chain encoding. */
  recipient: string;
  amount: bigint;
  createdAt: bigint;
  releaseAfter: bigint;
}

export interface BrankasState {
  period: bigint;
  accSpend: bigint;
  pending: Pending[];
  nextId: bigint;
}

export type BrankasAction =
  | { type: "Instant" }
  | { type: "Queue"; recipient: string; amount: bigint }
  | { type: "Execute"; id: bigint }
  | { type: "Prune" };

/** spec §4.4 / §5.1 (1): the only state `brankas_policy` accepts at register. */
export const INITIAL_BRANKAS_STATE: BrankasState = Object.freeze({
  period: 0n,
  accSpend: 0n,
  pending: [],
  nextId: 0n,
});

// ------------------------------------------------------------ encoders

/** spec §4.3: `False = Constr0[]`, `True = Constr1[]`. */
export function boolToData(b: boolean): Data {
  return b ? mConStr1([]) : mConStr0([]);
}

/** spec §4.3: `Constr0[frozen, cancel_before]`. */
export function guardStateToData(g: GuardState): Data {
  return mConStr0([boolToData(g.frozen), g.cancelBefore]);
}

/** spec §4.3: `Constr0[id, address, amount, created_at, release_after]`. */
export function pendingToData(p: Pending): Data {
  return mConStr0([
    p.id,
    addressToData(p.recipient),
    p.amount,
    p.createdAt,
    p.releaseAfter,
  ]);
}

/** spec §4.3: `Constr0[period, acc_spend, List<Pending>, next_id]`. */
export function brankasStateToData(s: BrankasState): Data {
  return mConStr0([s.period, s.accSpend, s.pending.map(pendingToData), s.nextId]);
}

/** spec §4.3: Instant 0, Queue 1, Execute 2, Prune 3. */
export function brankasActionToData(a: BrankasAction): Data {
  switch (a.type) {
    case "Instant":
      return mConStr0([]);
    case "Queue":
      return mConStr1([addressToData(a.recipient), a.amount]);
    case "Execute":
      return mConStr2([a.id]);
    case "Prune":
      return mConStr(3, []);
  }
}

// ------------------------------------------------------------ decoders

type Constr = { alternative: number; fields: Data[] };

function invalid(what: string): never {
  throw new BrankasError("DATUM_INVALID", `Malformed ${what}`);
}

function isConstr(d: Data): d is Constr {
  return typeof d === "object" && d !== null && !Array.isArray(d) && !(d instanceof Map);
}

/** The fields of `d` if it is `Constr<index>` with exactly `arity` fields. */
function constr(d: Data, index: number, arity: number, what: string): Data[] {
  if (!isConstr(d) || d.alternative !== index || d.fields.length !== arity) invalid(what);
  return d.fields;
}

function int(d: Data | undefined, what: string): bigint {
  if (typeof d === "bigint") return d;
  if (typeof d === "number" && Number.isSafeInteger(d)) return BigInt(d);
  return invalid(what);
}

function bytes(d: Data | undefined, what: string): string {
  if (typeof d !== "string" || !/^([0-9a-f]{2})*$/i.test(d)) invalid(what);
  return d.toLowerCase();
}

export function boolFromData(d: Data): boolean {
  if (isConstr(d) && d.fields.length === 0 && (d.alternative === 0 || d.alternative === 1)) {
    return d.alternative === 1;
  }
  return invalid("Bool");
}

/** A Plutus `Credential` as `[isScript, hash]`. */
function credentialFromData(d: Data, what: string): { script: boolean; hash: string } {
  if (!isConstr(d) || d.fields.length !== 1 || (d.alternative !== 0 && d.alternative !== 1)) {
    invalid(what);
  }
  return { script: d.alternative === 1, hash: bytes(d.fields[0], what) };
}

/**
 * Plutus `Address` -> bech32 on `networkId`. A `Pointer` stake credential is
 * rejected (spec §5.4 (3)); hashes must be 28 bytes.
 */
export function addressFromData(d: Data, networkId: NetworkId): string {
  const [paymentD, stakeD] = constr(d, 0, 2, "Address");
  const payment = credentialFromData(paymentD!, "Address payment credential");
  // Option<StakeCredential>: None = Constr1[], Some(Inline(c)) = Constr0[Constr0[c]].
  let stake: { script: boolean; hash: string } | null = null;
  if (isConstr(stakeD!) && stakeD.alternative === 0) {
    const [inline] = constr(stakeD.fields[0] ?? invalid("Address stake"), 0, 1, "Address stake (Pointer?)");
    stake = credentialFromData(inline!, "Address stake credential");
  } else {
    constr(stakeD!, 1, 0, "Address stake");
  }
  if (payment.hash.length !== 56 || (stake && stake.hash.length !== 56)) invalid("Address hash length");

  const cred = (c: { script: boolean; hash: string }) => ({
    constructor: c.script ? 1 : 0,
    fields: [{ bytes: c.hash }],
  });
  const obj = {
    constructor: 0,
    fields: [
      cred(payment),
      stake === null
        ? { constructor: 1, fields: [] }
        : { constructor: 0, fields: [{ constructor: 0, fields: [cred(stake)] }] },
    ],
  };
  return serializeAddressObj(obj as Parameters<typeof serializeAddressObj>[0], networkId);
}

export function guardStateFromData(d: Data): GuardState {
  const [frozen, cancelBefore] = constr(d, 0, 2, "GuardState");
  return { frozen: boolFromData(frozen!), cancelBefore: int(cancelBefore, "GuardState.cancel_before") };
}

export function pendingFromData(d: Data, networkId: NetworkId): Pending {
  const [id, recipient, amount, createdAt, releaseAfter] = constr(d, 0, 5, "Pending");
  return {
    id: int(id, "Pending.id"),
    recipient: addressFromData(recipient!, networkId),
    amount: int(amount, "Pending.amount"),
    createdAt: int(createdAt, "Pending.created_at"),
    releaseAfter: int(releaseAfter, "Pending.release_after"),
  };
}

export function brankasStateFromData(d: Data, networkId: NetworkId): BrankasState {
  const [period, accSpend, pending, nextId] = constr(d, 0, 4, "BrankasState");
  if (!Array.isArray(pending)) invalid("BrankasState.pending");
  return {
    period: int(period, "BrankasState.period"),
    accSpend: int(accSpend, "BrankasState.acc_spend"),
    pending: pending.map((p) => pendingFromData(p, networkId)),
    nextId: int(nextId, "BrankasState.next_id"),
  };
}

export function brankasActionFromData(d: Data, networkId: NetworkId): BrankasAction {
  if (!isConstr(d)) invalid("BrankasAction");
  switch (d.alternative) {
    case 0:
      constr(d, 0, 0, "BrankasAction.Instant");
      return { type: "Instant" };
    case 1: {
      const [recipient, amount] = constr(d, 1, 2, "BrankasAction.Queue");
      return {
        type: "Queue",
        recipient: addressFromData(recipient!, networkId),
        amount: int(amount, "Queue.amount"),
      };
    }
    case 2:
      return { type: "Execute", id: int(constr(d, 2, 1, "BrankasAction.Execute")[0], "Execute.id") };
    case 3:
      constr(d, 3, 0, "BrankasAction.Prune");
      return { type: "Prune" };
    default:
      return invalid("BrankasAction");
  }
}

// ------------------------------------------------------------ chain data

/** JSON shape returned by Mesh `deserializeDatum`. */
type PlutusJson =
  | { int: bigint | number }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] }
  | { constructor: bigint | number; fields: PlutusJson[] };

function jsonToData(j: PlutusJson): Data {
  if ("int" in j) return BigInt(j.int);
  if ("bytes" in j) return j.bytes;
  if ("list" in j) return j.list.map(jsonToData);
  if ("map" in j) return new Map(j.map.map(({ k, v }) => [jsonToData(k), jsonToData(v)]));
  return { alternative: Number(j.constructor), fields: j.fields.map(jsonToData) };
}

/** Decode CBOR hex (e.g. `utxo.output.plutusData`) into Mesh `Data`. */
export function dataFromCbor(cbor: string): Data {
  try {
    return jsonToData(deserializeDatum<PlutusJson>(cbor));
  } catch (e) {
    throw new BrankasError("DATUM_INVALID", `Undecodable CBOR datum: ${(e as Error).message}`);
  }
}

function inlineDatum(utxo: UTxO, what: string): Data {
  const cbor = utxo.output.plutusData;
  if (!cbor) {
    throw new BrankasError(
      "DATUM_INVALID",
      `${what} ${utxo.input.txHash}#${utxo.input.outputIndex} has no inline datum`,
    );
  }
  return dataFromCbor(cbor);
}

function pairs(d: Data | undefined, what: string): { scriptHash: string; data: Data }[] {
  if (!(d instanceof Map)) invalid(what);
  return [...d].map(([k, v]) => ({ scriptHash: bytes(k, `${what} key`), data: v }));
}

/** Library `WalletDatum = Constr0[spenders, depositors]` (both `Pairs<ScriptHash, Data>`). */
export function walletDatumFromData(d: Data): WalletDatum {
  const [spenders, depositors] = constr(d, 0, 2, "WalletDatum");
  return { spenders: pairs(spenders, "WalletDatum.spenders"), depositors: pairs(depositors, "WalletDatum.depositors") };
}

/** Library `SettingsDatum = Constr0[current, Option<Data>, Option<Int>]`. */
export function settingsDatumFromData(d: Data): SettingsDatum {
  const [current, next, nextApply] = constr(d, 0, 3, "SettingsDatum");
  const option = (o: Data, what: string): Data | null =>
    isConstr(o) && o.alternative === 1 && o.fields.length === 0
      ? null
      : constr(o, 0, 1, what)[0]!;
  const apply = option(nextApply!, "SettingsDatum.next_apply");
  return {
    current: current!,
    next: option(next!, "SettingsDatum.next"),
    nextApply: apply === null ? null : Number(int(apply, "SettingsDatum.next_apply")),
  };
}

/** The vault's `WalletDatum` from its NFT-bearing UTxO. */
export function readWalletDatum(walletUtxo: UTxO): WalletDatum {
  return walletDatumFromData(inlineDatum(walletUtxo, "Wallet UTxO"));
}

/** The `SettingsDatum` of a Settings UTxO. */
export function readSettingsDatum(settingsUtxo: UTxO): SettingsDatum {
  return settingsDatumFromData(inlineDatum(settingsUtxo, "Settings UTxO"));
}

/**
 * `GuardState` from the Settings Guard UTxO's `current` (spec §5.2 G4). A
 * malformed value throws, matching the on-chain fail-closed cast (§7.1).
 */
export function readGuardState(guardUtxo: UTxO): GuardState {
  return guardStateFromData(readSettingsDatum(guardUtxo).current);
}

/** The `brankas_policy` state in the vault datum's `spenders` (spec §4.2). */
export function brankasStateOf(
  datum: WalletDatum,
  brankasPolicyHash: string,
  networkId: NetworkId,
): BrankasState {
  const entry = datum.spenders.find((s) => s.scriptHash === brankasPolicyHash);
  if (!entry) {
    throw new BrankasError("DATUM_INVALID", `brankas_policy ${brankasPolicyHash} is not a spender of this vault`);
  }
  return brankasStateFromData(entry.data, networkId);
}

/** A copy of `datum` with the `brankas_policy` entry set to `state`, order kept. */
export function withBrankasState(
  datum: WalletDatum,
  brankasPolicyHash: string,
  state: BrankasState,
): WalletDatum {
  if (!datum.spenders.some((s) => s.scriptHash === brankasPolicyHash)) {
    throw new BrankasError("DATUM_INVALID", `brankas_policy ${brankasPolicyHash} is not a spender of this vault`);
  }
  return {
    spenders: datum.spenders.map((s) =>
      s.scriptHash === brankasPolicyHash ? { scriptHash: s.scriptHash, data: brankasStateToData(state) } : s,
    ),
    depositors: datum.depositors,
  };
}
