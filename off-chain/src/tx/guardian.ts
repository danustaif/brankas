import { type Data, type PartEntry, serializeData, type UTxO } from "@meshsdk/core";
import {
  applyParts,
  proposeParts,
  type SettingsDatum,
  type WalletConfig,
  walletConfigToData,
} from "@contracts-library/meshjs";

import {
  brankasStateOf,
  type GuardState,
  guardStateFromData,
  guardStateToData,
  type Pending,
  readSettingsDatum,
  readWalletDatum,
} from "../datum.js";
import { BrankasError } from "../errors.js";
import { walletConfigFromData } from "../read.js";
import { requireNft, settingsUnit, type VaultContext, walletUnit } from "./common.js";

// Guardian operations (spec §7, §9): each is a Propose then an Apply on one
// Settings instance, signed by the guardian (propose_auth = apply_auth). The
// vault is never touched. Freeze, Unfreeze and Cancel go to Settings Guard,
// member rotation to Settings Members. Pure: parts only, no network.

export type SettingsName = "settings_members" | "settings_guard";

/** What the guardian does to Settings Guard. */
export type GuardOp =
  | { type: "freeze" }
  | { type: "unfreeze" }
  /** `pending` is the vault's queue; `now` POSIX ms. */
  | { type: "cancelAll"; pending: readonly Pick<Pending, "createdAt">[]; now: bigint };

const max = (a: bigint, b: bigint) => (a > b ? a : b);
const same = (a: Data, b: Data) => serializeData(a, "Mesh") === serializeData(b, "Mesh");

function guardOrNull(d: Data | null): GuardState | null {
  if (d === null) return null;
  try {
    return guardStateFromData(d);
  } catch {
    return null;
  }
}

/**
 * spec §7.3, A4: `max(now, max created_at) + 1`. `now` alone misses an entry
 * whose `created_at` (the Queue upper bound) lies in the future.
 */
export function cancelBeforeFor(pending: readonly Pick<Pending, "createdAt">[], now: bigint): bigint {
  return pending.reduce((m, e) => max(m, e.createdAt), now) + 1n;
}

/**
 * The GuardState the guardian proposes (spec §7.2, §7.3). `cancel_before`
 * never decreases (§7.3): it is at least the current value and at least the
 * value of a pending proposal, which this Propose overwrites. Likewise a
 * pending freeze is kept by cancelAll. Throws SETTINGS_UNCHANGED when the
 * result equals `current` (the settings Propose requires a change), and
 * DATUM_INVALID for freeze/unfreeze over a malformed `current` (cancelAll
 * repairs it, staying frozen).
 */
export function nextGuardState(datum: SettingsDatum, op: GuardOp): GuardState {
  const current = guardOrNull(datum.current);
  const proposed = guardOrNull(datum.next);
  const floor = max(current?.cancelBefore ?? 0n, proposed?.cancelBefore ?? 0n);
  let next: GuardState;
  if (op.type === "cancelAll") {
    // A malformed current reads as frozen on-chain (§7.1): stay frozen.
    const frozen = (current?.frozen ?? true) || (proposed?.frozen ?? false);
    next = { frozen, cancelBefore: max(floor, cancelBeforeFor(op.pending, op.now)) };
  } else {
    if (current === null) {
      throw new BrankasError("DATUM_INVALID", `Settings Guard current is malformed; ${op.type} cannot keep cancel_before, use cancelAll`);
    }
    next = { frozen: op.type === "freeze", cancelBefore: floor };
  }
  if (same(guardStateToData(next), datum.current)) {
    const why =
      op.type === "freeze" ? "the vault is already frozen"
      : op.type === "unfreeze" ? "the vault is not frozen"
      : `every entry is already cancelled (cancel_before ${next.cancelBefore})`;
    throw new BrankasError("SETTINGS_UNCHANGED", `${op.type}: ${why}`);
  }
  return next;
}

/** spec §7.5: a valid `WalletConfig`, different from `current`. */
export function nextMembers(datum: SettingsDatum, config: WalletConfig): Data {
  checkWalletConfig(config);
  const value = walletConfigToData(config);
  if (same(value, datum.current)) throw new BrankasError("SETTINGS_UNCHANGED", "rotateMembers: members unchanged");
  return value;
}

/** A `WalletConfig` the vault's M-of-N check can be met with. Throws PARAMS_INVALID. */
export function checkWalletConfig({ members, threshold }: WalletConfig): void {
  if (
    members.length === 0 ||
    members.some((m) => !/^[0-9a-f]{56}$/.test(m)) ||
    new Set(members).size !== members.length ||
    !Number.isInteger(threshold) ||
    threshold < 1 ||
    threshold > members.length
  ) {
    throw new BrankasError("PARAMS_INVALID", "members must be distinct lowercase 28-byte key hashes, 1 <= threshold <= members");
  }
}

/** The vault's queue, for `cancelAll`. */
export function pendingOf(ctx: VaultContext, walletUtxo: UTxO): Pending[] {
  requireNft(walletUtxo, walletUnit(ctx), "Wallet UTxO");
  const { vault } = ctx;
  return brankasStateOf(readWalletDatum(walletUtxo), vault.scripts.brankas_policy.hash, vault.config.networkId).pending;
}

export interface SettingsProposeParams extends VaultContext {
  /** The Settings UTxO (holds the NFT). */
  settingsUtxo: UTxO;
  /** POSIX ms. `next_apply = validFrom + ttlMs + apply_delay`. */
  validFrom: number;
  /** Validity window; default the vault's `proposeTtl` (spec §7.4). */
  ttlMs?: number;
}

const applyDelayOf = (ctx: VaultContext, which: SettingsName) =>
  Number(which === "settings_guard" ? ctx.vault.config.params.guardDelay : ctx.vault.config.params.recoveryDelay);

function propose(p: SettingsProposeParams, which: SettingsName, datum: SettingsDatum, newValue: Data): PartEntry[] {
  const { vault } = p;
  // Inline settings script (about 2.6 KB): the transaction stays small.
  return proposeParts({
    script: vault.scripts[which],
    settingsUtxo: p.settingsUtxo,
    datum,
    newValue,
    validFrom: p.validFrom,
    proposeAuth: { kind: "key", hash: vault.config.guardian },
    applyDelay: applyDelayOf(p, which),
    ttlMs: p.ttlMs ?? Number(vault.config.params.proposeTtl),
  });
}

/** spec §7.2, §7.3: Propose `nextGuardState(op)` on Settings Guard. Guardian signs. */
export function proposeGuardParts(p: SettingsProposeParams & { op: GuardOp }): PartEntry[] {
  requireNft(p.settingsUtxo, settingsUnit(p, "settings_guard"), "Settings Guard UTxO");
  const datum = readSettingsDatum(p.settingsUtxo);
  return propose(p, "settings_guard", datum, guardStateToData(nextGuardState(datum, p.op)));
}

/** spec §7.5: Propose a new `WalletConfig` on Settings Members. Guardian signs. */
export function proposeMembersParts(p: SettingsProposeParams & { members: WalletConfig }): PartEntry[] {
  requireNft(p.settingsUtxo, settingsUnit(p, "settings_members"), "Settings Members UTxO");
  const datum = readSettingsDatum(p.settingsUtxo);
  return propose(p, "settings_members", datum, nextMembers(datum, p.members));
}

export interface SettingsApplyParams extends VaultContext {
  which: SettingsName;
  settingsUtxo: UTxO;
  /** POSIX ms, at or after `next_apply` (Mesh rounds it up to a slot). */
  validFrom: number;
}

/**
 * Apply the pending proposal. Refuses (DATUM_INVALID) a value the vault could
 * not read, and on Settings Guard one that lowers `cancel_before` (§7.3).
 */
export function applySettingsParts(p: SettingsApplyParams): PartEntry[] {
  const { vault } = p;
  requireNft(p.settingsUtxo, settingsUnit(p, p.which), `${p.which} UTxO`);
  const datum = readSettingsDatum(p.settingsUtxo);
  if (datum.next === null || datum.nextApply === null) {
    throw new BrankasError("NO_PROPOSAL", `${p.which} has no pending proposal`);
  }
  if (p.validFrom < datum.nextApply) {
    throw new BrankasError("RANGE_INVALID", `${p.which} applies from ${datum.nextApply}, not ${p.validFrom}`);
  }
  if (p.which === "settings_guard") {
    const next = guardOrNull(datum.next);
    if (next === null) throw new BrankasError("DATUM_INVALID", "Proposed GuardState is malformed");
    const current = guardOrNull(datum.current);
    if (current !== null && next.cancelBefore < current.cancelBefore) {
      throw new BrankasError("DATUM_INVALID", "Proposed cancel_before is lower than the current one (spec §7.3)");
    }
  } else {
    checkWalletConfig(walletConfigFromData(datum.next));
  }
  return applyParts({
    script: vault.scripts[p.which],
    settingsUtxo: p.settingsUtxo,
    datum,
    validFrom: p.validFrom,
    applyAuth: { kind: "key", hash: vault.config.guardian },
  });
}
