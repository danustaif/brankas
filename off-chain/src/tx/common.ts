import { type Asset, type Data, mConStr0, type PlutusScriptInput, type TxInput, type UTxO } from "@meshsdk/core";

import { BrankasError } from "../errors.js";
import type { AppliedScript, VaultScriptName, VaultScripts } from "../scripts.js";

// Shared pieces of the pure builders in src/tx/. Nothing here touches the
// network.

/** spec §4.6: the ledger's maximum transaction size (protocol parameter). */
export const MAX_TX_SIZE = 16_384;

/** Label of the vault's continuation output; wallet redeemers point at it. */
export const WALLET_OUTPUT = "wallet";

/** Unit redeemer `Constr0[]`: publish, and withdraw-0 of the stateless scripts. */
export const UNIT: Data = mConStr0([]);

/** The four `spenders` in datum order (spec §4.4), matching `VaultScripts.spenders`. */
export const SPENDER_NAMES = ["fee_cap", "asset_allow_list", "freeze_guard", "brankas_policy"] as const;

/** Reference-script UTxO of each published script (spec §4.6). */
export type RefScripts = Partial<Record<VaultScriptName, TxInput>>;

/** One vault's scripts and, when deployed, where their reference scripts live. */
export interface VaultContext {
  vault: VaultScripts;
  /** Without an entry the script is attached inline (only small txs fit). */
  refs?: RefScripts;
}

/** The script as Mesh takes it: by reference when published, else inline. */
export function scriptInput(script: AppliedScript, ref?: TxInput): PlutusScriptInput {
  return ref
    ? { reference: ref, scriptHash: script.hash, version: script.version }
    : { code: script.code, version: script.version };
}

/** `scriptInput` of the vault script `name`. */
export function vaultScriptInput(ctx: VaultContext, name: VaultScriptName): PlutusScriptInput {
  return scriptInput(ctx.vault.scripts[name], ctx.refs?.[name]);
}

/** Quantity of `unit` held by `utxo`. */
export function quantityOf(utxo: UTxO, unit: string): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
}

/** Throws UTXO_NOT_FOUND unless `utxo` holds exactly one `unit` (the NFT check). */
export function requireNft(utxo: UTxO, unit: string, what: string): void {
  if (quantityOf(utxo, unit) !== 1n) {
    throw new BrankasError(
      "UTXO_NOT_FOUND",
      `${what} ${utxo.input.txHash}#${utxo.input.outputIndex} does not hold the NFT ${unit}`,
    );
  }
}

/** `amount` with `delta` lovelace added (negative to remove); other assets kept. */
export function addLovelace(amount: Asset[], delta: bigint): Asset[] {
  const lovelace = BigInt(amount.find((a) => a.unit === "lovelace")?.quantity ?? "0") + delta;
  return [
    { unit: "lovelace", quantity: lovelace.toString() },
    ...amount.filter((a) => a.unit !== "lovelace"),
  ];
}

/** Settings NFT unit (policy id + "settings"). */
export function settingsUnit(ctx: VaultContext, which: "settings_members" | "settings_guard"): string {
  return ctx.vault.scripts[which].hash + ctx.vault.settingsTokenName;
}

/** Vault NFT unit (wallet policy id + wallet token name). */
export function walletUnit(ctx: VaultContext): string {
  return ctx.vault.scripts.smart_wallet.hash + ctx.vault.walletTokenName;
}
