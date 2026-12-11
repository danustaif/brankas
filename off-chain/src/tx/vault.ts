import {
  DEFAULT_PROTOCOL_PARAMETERS,
  guard,
  minCoin,
  type NetworkInput,
  output,
  type PartEntry,
  referenceInput,
  spend,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import { walletDatumToData, walletDepositRedeemer, walletSpendRedeemer } from "@contracts-library/meshjs";

import {
  type BrankasAction,
  brankasActionToData,
  type BrankasState,
  brankasStateOf,
  readGuardState,
  readSettingsDatum,
  readWalletDatum,
  withBrankasState,
} from "../datum.js";
import { BrankasError } from "../errors.js";
import { walletConfigFromData } from "../read.js";
import type { WithdrawalScriptName } from "../scripts.js";
import {
  addLovelace,
  quantityOf,
  requireNft,
  settingsUnit,
  SPENDER_NAMES,
  UNIT,
  vaultScriptInput,
  type VaultContext,
  WALLET_OUTPUT,
  walletUnit,
} from "./common.js";
import { alignedRange, checkRecipient, nextBrankasState } from "./state.js";

// Vault Deposit and the four owner actions (spec §9), as pure parts. The
// payer (Mesh TxBuilder `payer`) funds the fee and collateral, so the vault's
// outflow is exactly what leaves it for the payout (spec §5.2 G3, A5).

// ---------------------------------------------------------------- Deposit

export interface DepositParams extends VaultContext {
  /** The vault's NFT-bearing UTxO. */
  walletUtxo: UTxO;
  /** Lovelace added; native tokens cannot enter (spec §4.4, S5). */
  lovelace: bigint;
  /** Reward balance of the depositor's account, withdrawn whole (see `VaultSpendParams.rewards`). */
  rewards?: Partial<Record<WithdrawalScriptName, bigint>>;
}

/**
 * spec §9 Deposit: anyone adds lovelace. Runs the depositor
 * `asset_deposit_allow_list` as a withdraw-0; the datum is carried over.
 */
export function depositParts(p: DepositParams): PartEntry[] {
  if (p.lovelace <= 0n) throw new BrankasError("AMOUNT_INVALID", "Deposit must be > 0 lovelace");
  requireNft(p.walletUtxo, walletUnit(p), "Wallet UTxO");
  return [
    withdrawal.plutus({
      script: vaultScriptInput(p, "asset_deposit_allow_list"),
      redeemer: { data: UNIT },
      amount: p.rewards?.asset_deposit_allow_list ?? 0n,
    }),
    spend.plutus({
      utxo: p.walletUtxo,
      script: vaultScriptInput(p, "smart_wallet"),
      redeemer: { data: (tx) => walletDepositRedeemer(tx.output(WALLET_OUTPUT)) },
    }),
    output({
      label: WALLET_OUTPUT,
      address: p.walletUtxo.output.address,
      value: addLovelace(p.walletUtxo.output.amount, p.lovelace),
      datum: { type: "inline", data: walletDatumToData(readWalletDatum(p.walletUtxo)) },
    }),
  ];
}

// ------------------------------------------------------------------ Spend

export interface VaultSpendParams extends VaultContext {
  /** The vault's NFT-bearing UTxO. */
  walletUtxo: UTxO;
  /** Settings Members UTxO (reference input: the M-of-N floor). */
  membersUtxo: UTxO;
  /** Settings Guard UTxO (reference input: spec §5.2 G4). */
  guardUtxo: UTxO;
  /** Network of the builder, for slot alignment. */
  network: NetworkInput;
  /** POSIX ms; rounded up to a slot start. */
  validFrom: number;
  /** POSIX ms; rounded down to a slot start and cut to the period of `validFrom`. */
  validUntil: number;
  /**
   * Member key hashes that sign; default the first `threshold` members of
   * Settings Members `current` (see `spendSigners`).
   */
  signers?: string[];
  /** Protocol parameter for the min-UTxO checks; default Mesh's (4 310, as on mainnet and preprod). */
  coinsPerUtxoSize?: number;
  /**
   * Reward balance per spender account; default 0. The ledger only takes a
   * withdrawal of the whole balance, and a third party can credit one, so the
   * withdraw-0 must withdraw it all; it goes to the payer's change (BRK-AUD-15).
   */
  rewards?: Partial<Record<WithdrawalScriptName, bigint>>;
}

/**
 * The keys a vault Spend requires. The smart wallet checks them against
 * Settings Members `current` (spec §4.4, §7.5), not the deploy-time owner, so
 * the default follows a member rotation. Throws SIGNER_MISSING when `signers`
 * hold fewer than `threshold` members.
 */
export function spendSigners(membersUtxo: UTxO, signers?: string[]): string[] {
  const { members, threshold } = walletConfigFromData(readSettingsDatum(membersUtxo).current);
  const chosen = signers ?? members.slice(0, threshold);
  if (members.filter((m) => chosen.some((s) => s.toLowerCase() === m)).length < threshold) {
    throw new BrankasError(
      "SIGNER_MISSING",
      `Signers [${chosen.join(", ")}] hold fewer than ${threshold} of the vault members [${members.join(", ")}]`,
    );
  }
  return chosen;
}

/** What a Spend leaves the vault through. */
type Payout = { address: string; lovelace: bigint } | null;

/**
 * One vault Spend under `action` (spec §5.2 to §5.6, §9): signers, all four
 * spenders as withdraw-0 (`brankas_policy` with the action, the rest with
 * `Constr0[]`), explicit slot-aligned validity, both Settings as reference
 * inputs, the payout, and the continuation with the next BrankasState.
 */
function vaultSpendParts(p: VaultSpendParams, action: BrankasAction, payout: Payout): PartEntry[] {
  const { vault } = p;
  requireNft(p.walletUtxo, walletUnit(p), "Wallet UTxO");
  requireNft(p.membersUtxo, settingsUnit(p, "settings_members"), "Settings Members UTxO");
  requireNft(p.guardUtxo, settingsUnit(p, "settings_guard"), "Settings Guard UTxO");

  const params = vault.config.params;
  const range = alignedRange(p.network, p.validFrom, p.validUntil, params.interval);
  const datum = readWalletDatum(p.walletUtxo);
  const brankasHash = vault.scripts.brankas_policy.hash;
  const current = brankasStateOf(datum, brankasHash, vault.config.networkId);
  const outflow = payout?.lovelace ?? 0n;
  const next: BrankasState = nextBrankasState(current, action, {
    range,
    params,
    guard: readGuardState(p.guardUtxo),
    outflow,
    walletHash: vault.scripts.smart_wallet.hash,
    networkId: vault.config.networkId,
  });
  const signers = spendSigners(p.membersUtxo, p.signers);
  const coins = { coinsPerUtxoSize: p.coinsPerUtxoSize ?? DEFAULT_PROTOCOL_PARAMETERS.coinsPerUtxoSize };

  // The smart wallet requires every output at its credential to carry the NFT
  // (validate_spend_continuation), so no payout may go there (spec §5.4 (2), S1).
  if (payout !== null) checkRecipient(payout.address, vault.scripts.smart_wallet.hash, vault.config.networkId);
  // The payout holds at least its min UTxO. Below that, the payer tops it up:
  // the vault outflow stays `payout.lovelace`, which is what G3 charges and
  // what Execute needs (spec §5.5 (4) received >= amount, (5) outflow >= amount).
  const payoutPart =
    payout !== null &&
    (() => {
      const draft = output({ label: "payout", address: payout.address, value: { lovelace: payout.lovelace } });
      const need = minCoin(draft, coins);
      return need > payout.lovelace ? output({ label: "payout", address: payout.address, value: { lovelace: need } }) : draft;
    })();

  // A Spend cannot add lovelace to the vault (the payer funds only fee and
  // top-ups), so the continuation must cover its own min UTxO.
  const held = quantityOf(p.walletUtxo, "lovelace");
  if (outflow >= held) {
    throw new BrankasError("AMOUNT_INVALID", `The vault holds ${held} lovelace; paying ${outflow} leaves nothing for its continuation`);
  }
  const continuation = output({
    label: WALLET_OUTPUT,
    address: p.walletUtxo.output.address,
    value: addLovelace(p.walletUtxo.output.amount, -outflow),
    datum: { type: "inline", data: walletDatumToData(withBrankasState(datum, brankasHash, next)) },
  });
  const keep = minCoin(continuation, coins);
  if (held - outflow < keep) {
    throw new BrankasError(
      "AMOUNT_INVALID",
      `The vault holds ${held} lovelace; paying ${outflow} leaves less than the ${keep} its continuation needs`,
    );
  }

  return [
    signers.map((keyHash) => guard.pubKey({ keyHash })),
    SPENDER_NAMES.map((name) =>
      withdrawal.plutus({
        script: vaultScriptInput(p, name),
        redeemer: { data: name === "brankas_policy" ? brankasActionToData(action) : UNIT },
        amount: p.rewards?.[name] ?? 0n,
      }),
    ),
    validity({ from: range.from, until: range.until }),
    spend.plutus({
      utxo: p.walletUtxo,
      script: vaultScriptInput(p, "smart_wallet"),
      redeemer: { data: walletSpendRedeemer() },
    }),
    referenceInput({ utxo: p.membersUtxo }),
    referenceInput({ utxo: p.guardUtxo }),
    payoutPart,
    continuation,
  ];
}

/** spec §5.3 Instant: pay `amount` now, charged against `max_instant`. */
export function spendInstantParts(p: VaultSpendParams & { recipient: string; amount: bigint }): PartEntry[] {
  if (p.amount <= 0n) throw new BrankasError("AMOUNT_INVALID", "Instant amount must be > 0");
  return vaultSpendParts(p, { type: "Instant" }, { address: p.recipient, lovelace: p.amount });
}

/** spec §5.4 Queue: add an entry; nothing leaves the vault. */
export function queueWithdrawalParts(p: VaultSpendParams & { recipient: string; amount: bigint }): PartEntry[] {
  return vaultSpendParts(p, { type: "Queue", recipient: p.recipient, amount: p.amount }, null);
}

/**
 * spec §5.5 Execute: pay entry `id` exactly its `amount` from the vault to its
 * recipient, once released and not cancelled. An amount under the payout's
 * min UTxO is topped up by the payer.
 */
export function executeWithdrawalParts(p: VaultSpendParams & { id: bigint }): PartEntry[] {
  const state = brankasStateOf(readWalletDatum(p.walletUtxo), p.vault.scripts.brankas_policy.hash, p.vault.config.networkId);
  const entry = state.pending.find((e) => e.id === p.id);
  if (!entry) throw new BrankasError("ENTRY_NOT_FOUND", `No queue entry with id ${p.id} (spec §5.5 (1))`);
  return vaultSpendParts(p, { type: "Execute", id: p.id }, { address: entry.recipient, lovelace: entry.amount });
}

/** spec §5.6 Prune: drop every cancelled entry; nothing leaves the vault. */
export function pruneParts(p: VaultSpendParams): PartEntry[] {
  return vaultSpendParts(p, { type: "Prune" }, null);
}
