import { certificate, guard, mint, output, type PartEntry, spend, type TxInput, type UTxO } from "@meshsdk/core";
import { launchParts, walletDatumToData, walletMintRedeemer } from "@contracts-library/meshjs";

import { BrankasError } from "../errors.js";
import {
  UNIT,
  vaultScriptInput,
  type VaultContext,
  WALLET_OUTPUT,
} from "./common.js";

// Vault creation (spec §4.1, §4.4, §9 "Create vault"), as pure parts. Order:
// launch Settings Members, launch Settings Guard, then Mint the vault. The
// guardian signs all three: it is `apply_auth` of both Settings instances and
// the vault's `admin` (spec §3.1).

const sameInput = (a: TxInput, b: TxInput) => a.txHash === b.txHash && a.outputIndex === b.outputIndex;

function requireSeed(seed: UTxO, expected: TxInput, what: string): void {
  if (!sameInput(seed.input, expected)) {
    throw new BrankasError("PARAMS_INVALID", `${what} seed ${seed.input.txHash}#${seed.input.outputIndex} is not the configured one`);
  }
}

function launch(ctx: VaultContext, which: "settings_members" | "settings_guard", seedUtxo: UTxO): PartEntry[] {
  const { vault } = ctx;
  const members = which === "settings_members";
  requireSeed(seedUtxo, members ? vault.config.seeds.members : vault.config.seeds.guard, which);
  // The settings script is attached inline (about 2.6 KB): the launch spends
  // nothing else, so the transaction stays small.
  return launchParts({
    script: vault.scripts[which],
    seedUtxo,
    datum: {
      current: members ? vault.initialMembersValue : vault.initialGuardValue,
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: vault.config.guardian },
    networkId: vault.config.networkId,
  });
}

/** spec §4.1 #1: launch Settings Members with `WalletConfig { [owner], 1 }`. Guardian signs. */
export function launchMembersParts(ctx: VaultContext, seedUtxo: UTxO): PartEntry[] {
  return launch(ctx, "settings_members", seedUtxo);
}

/** spec §4.1 #2: launch Settings Guard with `GuardState { False, 0 }`. Guardian signs. */
export function launchGuardParts(ctx: VaultContext, seedUtxo: UTxO): PartEntry[] {
  return launch(ctx, "settings_guard", seedUtxo);
}

/**
 * Lovelace the vault output starts with. The library's 1.5 ADA is below the
 * minimum for this datum (four spenders and a depositor, measured 1.79 ADA),
 * and a Spend cannot add lovelace while the queue grows the datum (up to 8
 * entries, spec §5.1), so the vault starts with room for a full queue.
 */
export const DEFAULT_VAULT_LOVELACE = 10_000_000n;

/**
 * spec §4.1, §4.4: the vault `Mint`. Mints the wallet NFT, spends the wallet
 * seed, writes the initial datum, and registers (publishes) the four spenders
 * and the depositor, one stake deposit each. Every script is used through
 * its reference script when `ctx.refs` has it (spec §4.6: inline, this
 * transaction is about 20 KB). Signed by the admin (guardian).
 */
export function mintVaultParts(
  ctx: VaultContext,
  opts: { lovelace?: bigint } = {},
): PartEntry[] {
  const { vault } = ctx;
  const lovelace = opts.lovelace ?? DEFAULT_VAULT_LOVELACE;
  if (lovelace <= 0n) throw new BrankasError("AMOUNT_INVALID", "Vault lovelace must be > 0");
  const policyId = vault.scripts.smart_wallet.hash;
  const published = ["fee_cap", "asset_allow_list", "freeze_guard", "brankas_policy", "asset_deposit_allow_list"] as const;
  return [
    guard.pubKey({ keyHash: vault.config.guardian }),
    published.map((name) =>
      certificate.stakeRegistration({
        stake: { type: "SCRIPT", value: vault.scripts[name].hash },
        witness: { plutus: vaultScriptInput(ctx, name), redeemer: { data: UNIT } },
      }),
    ),
    mint.plutus({
      script: vaultScriptInput(ctx, "smart_wallet"),
      policyId,
      redeemer: { data: (tx) => walletMintRedeemer(tx.output(WALLET_OUTPUT)) },
      assets: { [vault.walletTokenName]: 1n },
    }),
    spend.pubKey({ utxo: vault.config.seeds.wallet }),
    output({
      label: WALLET_OUTPUT,
      address: vault.walletAddress,
      value: { lovelace, [policyId + vault.walletTokenName]: 1n },
      datum: { type: "inline", data: walletDatumToData(vault.initialWalletDatum) },
    }),
  ];
}
