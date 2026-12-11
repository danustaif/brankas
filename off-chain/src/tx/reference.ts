import { type NativeScript, output, type PartEntry, serializeNativeScript } from "@meshsdk/core";

import type { Deployment } from "../deployment.js";
import { BrankasError } from "../errors.js";
import { VAULT_SCRIPT_NAMES, type VaultScriptName, type VaultScripts } from "../scripts.js";
import type { RefScripts } from "./common.js";

// spec §4.6, A8: every vault script is published once as a reference script,
// so the Mint, Spend and Deposit transactions stay under 16 KB.

/**
 * Lock of the reference-script outputs: a native script valid only before
 * slot 0, so it can never be satisfied and the reference scripts can never be
 * spent (or swept up by a wallet's coin selection).
 */
export const REFERENCE_LOCK_SCRIPT: NativeScript = { type: "before", slot: "0" };

/** Address of `REFERENCE_LOCK_SCRIPT` on `networkId`. */
export function referenceLockAddress(networkId: 0 | 1): string {
  return serializeNativeScript(REFERENCE_LOCK_SCRIPT, undefined, networkId).address;
}

/**
 * Script bytes per publishing transaction. The rest of the 16 384-byte limit
 * is left for inputs, outputs and the witness.
 */
export const REFERENCE_BATCH_BYTES = 14_000;

/** Size in bytes of a vault script (its single-CBOR code). */
export function scriptSize(vault: VaultScripts, name: VaultScriptName): number {
  return vault.scripts[name].code.length / 2;
}

/**
 * `names` (deploy order kept) split greedily into batches of at most
 * `maxBytes` of script each, one publishing transaction per batch.
 */
export function referenceBatches(
  vault: VaultScripts,
  names: readonly VaultScriptName[] = VAULT_SCRIPT_NAMES,
  maxBytes = REFERENCE_BATCH_BYTES,
): VaultScriptName[][] {
  const batches: VaultScriptName[][] = [];
  let size = 0;
  for (const name of names) {
    const s = scriptSize(vault, name);
    if (s > maxBytes) throw new BrankasError("TX_TOO_LARGE", `${name} (${s} bytes) does not fit one transaction`);
    const last = batches.at(-1);
    if (last && size + s <= maxBytes) {
      last.push(name);
      size += s;
    } else {
      batches.push([name]);
      size = s;
    }
  }
  return batches;
}

/**
 * One output per script, holding it as a reference script at `address`
 * (default: the unspendable `referenceLockAddress`) with the minimum lovelace.
 * Each output is labelled with the script name.
 */
export function publishReferenceParts(
  vault: VaultScripts,
  names: readonly VaultScriptName[],
  address: string = referenceLockAddress(vault.config.networkId),
): PartEntry[] {
  return names.map((name) =>
    output({
      label: name,
      address,
      value: {},
      scriptRef: { code: vault.scripts[name].code, version: vault.scripts[name].version },
    }),
  );
}

/** The reference-script UTxOs recorded in a deployment. */
export function refScriptsOf(d: Deployment): RefScripts {
  const refs: RefScripts = {};
  for (const name of VAULT_SCRIPT_NAMES) {
    const ref = d.scripts[name].refScript;
    if (ref) refs[name] = ref;
  }
  return refs;
}

/** A copy of `d` with `refs` recorded (`deploymentFromVault` takes them up front too). */
export function withRefScripts(d: Deployment, refs: RefScripts): Deployment {
  const scripts = { ...d.scripts };
  for (const name of VAULT_SCRIPT_NAMES) {
    const ref = refs[name];
    if (ref) scripts[name] = { ...scripts[name], refScript: { txHash: ref.txHash, outputIndex: ref.outputIndex } };
  }
  return { ...d, scripts };
}
