import { type Data, type IFetcher, resolveDataHash, type TxInput, type UTxO } from "@meshsdk/core";
import type { SettingsDatum, WalletConfig } from "@contracts-library/meshjs";

import {
  brankasStateOf,
  type GuardState,
  guardStateFromData,
  type NetworkId,
  type Pending,
  readSettingsDatum,
  readWalletDatum,
} from "./datum.js";
import type { Deployment } from "./deployment.js";
import { BrankasError } from "./errors.js";
import { periodEnd } from "./tx/state.js";
import { type VaultParams, vaultParamsFromJson, type VaultScripts } from "./scripts.js";

// Read-only view of one vault (design doc "read.ts"): balance, the instant cap
// left in the current period, the queue with derived statuses (spec §10) and
// both Settings instances. `deriveVaultView` is pure; `getVault` fetches.

/** spec §10: derived, never stored. Executed and Pruned entries are gone from the datum. */
export type EntryStatus = "waiting" | "ready" | "cancelled";

export interface PendingView extends Pending {
  status: EntryStatus;
  /** ms until `releaseAfter`, 0 once released. */
  msUntilRelease: bigint;
}

export interface PeriodView {
  /** End of the `[start, end)` period containing `now` (spec §5.2 G1). */
  end: bigint;
  msUntilEnd: bigint;
  /** Instant lovelace charged in this period; 0 when the datum holds an older period (G6 roll-over). */
  used: bigint;
  /** `max_instant - used`, never below 0. */
  remaining: bigint;
  maxInstant: bigint;
}

export interface Proposal<T> {
  /** Decoded value, or null when it does not decode (Apply would install a malformed value). */
  value: T | null;
  raw: Data;
  /** Earliest Apply time (POSIX ms): Apply needs its lower bound >= this. */
  applyAfter: bigint;
  msUntilApply: bigint;
  applicable: boolean;
}

export interface SettingsView<T> {
  /** null when `current` does not decode. */
  current: T | null;
  proposal: Proposal<T> | null;
}

export interface VaultView {
  now: bigint;
  params: VaultParams;
  walletUtxo: TxInput;
  /** Lovelace in the NFT-bearing vault UTxO. */
  balance: bigint;
  period: PeriodView;
  /**
   * The datum's own charge: the period it was last charged to and the instant
   * lovelace in it, whatever period `now` is in (spec §5.2 G6). A watcher reads
   * the cap from here, since a spend at the end of a period is already in the
   * past period by the next poll.
   */
  charged: { period: bigint; accSpend: bigint };
  /** Same order as the datum (queue order). */
  pending: PendingView[];
  nextId: bigint;
  /** True also when the guard value is malformed: every Spend fails closed (spec §7.1). */
  frozen: boolean;
  cancelBefore: bigint;
  guard: SettingsView<GuardState>;
  members: SettingsView<WalletConfig>;
}

/** What `deriveVaultView` needs besides the three datums. */
export interface VaultViewParams {
  params: VaultParams;
  brankasPolicyHash: string;
  networkId: NetworkId;
}

// spec §5.2 G1: one `periodEnd` (mirrors period.ak), shared with the builders.
export { periodEnd };

const nonNeg = (x: bigint): bigint => (x > 0n ? x : 0n);

function decodeOrNull<T>(decode: (d: Data) => T, d: Data): T | null {
  try {
    return decode(d);
  } catch {
    return null;
  }
}

/** Library `WalletConfig = Constr0[members: List<ByteArray>, threshold: Int]`. */
export function walletConfigFromData(d: Data): WalletConfig {
  if (typeof d === "object" && d !== null && !Array.isArray(d) && !(d instanceof Map) && d.alternative === 0) {
    const [members, threshold] = d.fields;
    if (
      d.fields.length === 2 &&
      Array.isArray(members) &&
      members.every((m) => typeof m === "string" && /^[0-9a-f]{56}$/i.test(m)) &&
      (typeof threshold === "bigint" || typeof threshold === "number")
    ) {
      return { members: (members as string[]).map((m) => m.toLowerCase()), threshold: Number(threshold) };
    }
  }
  throw new BrankasError("DATUM_INVALID", "Malformed WalletConfig");
}

function settingsView<T>(s: SettingsDatum, decode: (d: Data) => T, now: bigint): SettingsView<T> {
  let proposal: Proposal<T> | null = null;
  if (s.next !== null) {
    const applyAfter = BigInt(s.nextApply ?? 0);
    proposal = {
      value: decodeOrNull(decode, s.next),
      raw: s.next,
      applyAfter,
      msUntilApply: nonNeg(applyAfter - now),
      applicable: now >= applyAfter,
    };
  }
  return { current: decodeOrNull(decode, s.current), proposal };
}

/** spec §10 status of one entry at `now`. */
export function entryStatus(p: Pending, cancelBefore: bigint, now: bigint): EntryStatus {
  if (p.createdAt < cancelBefore) return "cancelled"; // spec §5.5 Execute (3)
  return now >= p.releaseAfter ? "ready" : "waiting"; // spec §5.5 Execute (2)
}

/**
 * Pure view of a vault at `now` (POSIX ms). `walletUtxo` is the NFT-bearing
 * vault UTxO; `guardDatum` and `membersDatum` are the Settings datums. A
 * malformed vault datum throws DATUM_INVALID; a malformed guard value is shown
 * as frozen with `guard.current = null`, as the chain sees it.
 */
export function deriveVaultView(
  walletUtxo: UTxO,
  guardDatum: SettingsDatum,
  membersDatum: SettingsDatum,
  vp: VaultViewParams,
  now: bigint | number,
): VaultView {
  const t = BigInt(now);
  const { params } = vp;
  const state = brankasStateOf(readWalletDatum(walletUtxo), vp.brankasPolicyHash, vp.networkId);
  const guard = settingsView(guardDatum, guardStateFromData, t);
  const members = settingsView(membersDatum, walletConfigFromData, t);
  const frozen = guard.current?.frozen ?? true;
  const cancelBefore = guard.current?.cancelBefore ?? 0n;

  // spec §5.2 G6: a later period starts from 0. A datum period ahead of `now`
  // (clock skew) is kept, since the chain rejects charging an older period.
  const computedEnd = periodEnd(t, params.interval);
  const end = state.period > computedEnd ? state.period : computedEnd;
  const used = state.period === end ? state.accSpend : 0n;

  const lovelace = walletUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0";
  return {
    now: t,
    params,
    walletUtxo: { txHash: walletUtxo.input.txHash, outputIndex: walletUtxo.input.outputIndex },
    balance: BigInt(lovelace),
    period: {
      end,
      msUntilEnd: nonNeg(end - t),
      used,
      remaining: nonNeg(params.maxInstant - used),
      maxInstant: params.maxInstant,
    },
    charged: { period: state.period, accSpend: state.accSpend },
    pending: state.pending.map((p) => ({
      ...p,
      status: entryStatus(p, cancelBefore, t),
      msUntilRelease: nonNeg(p.releaseAfter - t),
    })),
    nextId: state.nextId,
    frozen,
    cancelBefore,
    guard,
    members,
  };
}

// ------------------------------------------------------------ fetching

/** Everything needed to locate and decode one vault on chain. */
export interface VaultRef {
  networkId: NetworkId;
  walletAddress: string;
  walletPolicyId: string;
  walletTokenName: string;
  guardAddress: string;
  guardSettingsPolicyId: string;
  membersAddress: string;
  membersSettingsPolicyId: string;
  settingsTokenName: string;
  brankasPolicyHash: string;
  params: VaultParams;
}

/** The demo vault of a deployment as a VaultRef. */
export function vaultRefOf(d: Deployment): VaultRef {
  const v = d.demoVault;
  const { settings_guard, settings_members, brankas_policy } = d.scripts;
  if (!settings_guard.address || !settings_members.address) {
    throw new BrankasError("DEPLOYMENT_INVALID", "deployment lacks Settings addresses");
  }
  return {
    networkId: d.networkId,
    walletAddress: v.walletAddress,
    walletPolicyId: v.walletPolicyId,
    walletTokenName: v.walletTokenName,
    guardAddress: settings_guard.address,
    guardSettingsPolicyId: v.guardSettingsPolicyId,
    membersAddress: settings_members.address,
    membersSettingsPolicyId: v.membersSettingsPolicyId,
    settingsTokenName: v.settingsTokenName,
    brankasPolicyHash: brankas_policy.hash,
    params: vaultParamsFromJson(v.params),
  };
}

/** A vault's derived scripts as a VaultRef (what the transaction builders use). */
export function vaultRefOfScripts(vault: VaultScripts): VaultRef {
  return {
    networkId: vault.config.networkId,
    walletAddress: vault.walletAddress,
    walletPolicyId: vault.scripts.smart_wallet.hash,
    walletTokenName: vault.walletTokenName,
    guardAddress: vault.guardAddress,
    guardSettingsPolicyId: vault.scripts.settings_guard.hash,
    membersAddress: vault.membersAddress,
    membersSettingsPolicyId: vault.scripts.settings_members.hash,
    settingsTokenName: vault.settingsTokenName,
    brankasPolicyHash: vault.scripts.brankas_policy.hash,
    params: vault.config.params,
  };
}

/**
 * The single UTxO at `address` holding the NFT `unit` (policy id + name).
 * Throws UTXO_NOT_FOUND unless exactly one UTxO holds exactly one.
 */
export async function fetchNftUtxo(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  address: string,
  unit: string,
): Promise<UTxO> {
  const found = (await fetcher.fetchAddressUTxOs(address, unit)).filter((u) =>
    u.output.amount.some((a) => a.unit === unit && BigInt(a.quantity) > 0n),
  );
  if (found.length !== 1 || !found[0]!.output.amount.some((a) => a.unit === unit && a.quantity === "1")) {
    throw new BrankasError("UTXO_NOT_FOUND", `expected one UTxO with one ${unit} at ${address}, found ${found.length}`);
  }
  return withConsistentDatum(found[0]!);
}

/**
 * `utxo` without a `dataHash` that is not the hash of its `plutusData`. Yaci
 * Store reports such a `data_hash` next to an inline datum, and Mesh refuses
 * to spend or reference the UTxO then. An inline datum has no hash on chain,
 * so the datum is kept as inline; a real hash datum (matching) is untouched.
 */
export function withConsistentDatum(utxo: UTxO): UTxO {
  const { dataHash, plutusData } = utxo.output;
  if (dataHash === undefined || plutusData === undefined || resolveDataHash(plutusData, "CBOR") === dataHash) return utxo;
  const output = { ...utxo.output };
  delete output.dataHash;
  return { input: utxo.input, output };
}

/** The vault UTxO and both Settings UTxOs, located by their NFTs. */
export async function fetchVaultRefUtxos(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  ref: VaultRef,
): Promise<{ walletUtxo: UTxO; membersUtxo: UTxO; guardUtxo: UTxO }> {
  const [walletUtxo, membersUtxo, guardUtxo] = await Promise.all([
    fetchNftUtxo(fetcher, ref.walletAddress, ref.walletPolicyId + ref.walletTokenName),
    fetchNftUtxo(fetcher, ref.membersAddress, ref.membersSettingsPolicyId + ref.settingsTokenName),
    fetchNftUtxo(fetcher, ref.guardAddress, ref.guardSettingsPolicyId + ref.settingsTokenName),
  ]);
  return { walletUtxo, membersUtxo, guardUtxo };
}

/** Fetch the vault, Settings Guard and Settings Members UTxOs and derive the view. */
export async function getVault(
  provider: Pick<IFetcher, "fetchAddressUTxOs">,
  vault: Deployment | VaultRef,
  now: bigint | number = Date.now(),
): Promise<VaultView> {
  const ref = "demoVault" in vault ? vaultRefOf(vault) : vault;
  const { walletUtxo, membersUtxo, guardUtxo } = await fetchVaultRefUtxos(provider, ref);
  return deriveVaultView(
    walletUtxo,
    readSettingsDatum(guardUtxo),
    readSettingsDatum(membersUtxo),
    { params: ref.params, brankasPolicyHash: ref.brankasPolicyHash, networkId: ref.networkId },
    now,
  );
}
