import {
  type BuildOptions,
  type BuiltTx,
  type BuiltTxData,
  deserializeAddress,
  type IFetcher,
  type NetworkInput,
  output,
  type PartEntry,
  type Payer,
  type Protocol,
  type TxBuilder,
  type TxInput,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import type { WalletConfig } from "@contracts-library/meshjs";

import { readSettingsDatum } from "../datum.js";
import { BrankasError } from "../errors.js";
import { fetchNftUtxo, fetchVaultRefUtxos, vaultRefOfScripts } from "../read.js";
import { type Blueprint, bundledBlueprint, type VaultParams, vaultScripts } from "../scripts.js";
import {
  MAX_TX_SIZE,
  type RefScripts,
  settingsUnit,
  type VaultContext,
  walletUnit,
} from "./common.js";
import { launchGuardParts, launchMembersParts, mintVaultParts } from "./create.js";
import {
  applySettingsParts,
  type GuardOp,
  pendingOf,
  proposeGuardParts,
  proposeMembersParts,
  type SettingsName,
} from "./guardian.js";
import { publishReferenceParts, referenceBatches } from "./reference.js";
import { alignedRange, periodEnd, type TimeRange } from "./state.js";
import {
  depositParts,
  executeWithdrawalParts,
  pruneParts,
  queueWithdrawalParts,
  spendInstantParts,
  type VaultSpendParams,
} from "./vault.js";

// The network layer over the pure builders: fetch UTxOs, build with a Mesh
// TxBuilder (the signer wallet pays fee and collateral), sign, check the size,
// submit, wait. Nothing here decides what a transaction contains.

/** Where and as whom transactions are built, signed and sent. */
export interface TxContext {
  /** Builder on the target network, with a provider. */
  builder: TxBuilder;
  /** Reads UTxOs (the builder's provider). */
  fetcher: IFetcher;
  /** Pays, signs and receives change. */
  wallet: TxWallet;
  /** Waits until a submitted tx is on chain; default `BuiltTx.awaitInclusion()`. */
  confirm?: (txHash: string, built: BuiltTx) => Promise<void>;
  /** Receives one line per submitted transaction (label, size, fee). */
  log?: (line: string) => void;
}

/** A submitted transaction. */
export interface Submitted {
  txHash: string;
  /** Size of the signed transaction in bytes (spec §4.6). */
  sizeBytes: number;
  built: BuiltTx;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Bytes a vkey witness adds to a signed transaction (rounded up). */
export const VKEY_WITNESS_BYTES = 110;
/** Slack over the computed minimum fee for the second build. */
export const FEE_MARGIN = 10_000n;

/**
 * The ledger's minimum fee of `built` once signed: size, execution units and
 * reference scripts (tiered: each 25 600 bytes costs 1.2 times the previous
 * ones). Reference scripts are counted in their double CBOR wrapping, a few
 * bytes over what the ledger counts.
 */
export function minFee(built: Pick<BuiltTxData, "tx" | "exUnits" | "inputs" | "referenceInputs" | "signers">, params: Protocol): bigint {
  const size = built.tx.length / 2 + VKEY_WITNESS_BYTES * built.signers.keyHashes.length;
  let refBytes = 0;
  for (const u of [...built.inputs, ...built.referenceInputs]) {
    if (u.script?.type === "plutus") refBytes += u.script.code.length / 2;
  }
  let refFee = 0;
  for (let price = params.minFeeRefScriptCostPerByte; refBytes > 0; price *= 1.2) {
    refFee += Math.min(refBytes, 25_600) * price;
    refBytes -= 25_600;
  }
  const exFee = params.priceMem * Number(built.exUnits.mem) + params.priceStep * Number(built.exUnits.steps);
  return BigInt(params.minFeeA * size + params.minFeeB) + BigInt(Math.ceil(exFee)) + BigInt(Math.ceil(refFee));
}

export interface SubmitOptions {
  /** Keep UTxOs out of coin selection and collateral. */
  canSelect?: (utxo: { txHash: string; outputIndex: number }) => boolean;
  /**
   * The transaction runs `fee_cap` with this cap. Mesh prices its first
   * evaluation round with the whole per-transaction budget, a fee over a
   * 2 ADA cap, so `fee_cap` would fail there. Build once with the fee fixed at
   * the cap, then again with the minimum fee that build measures.
   */
  feeCap?: bigint;
  /** UTxOs the build may resolve without a provider (offline builds). */
  knownUtxos?: BuildOptions["knownUtxos"];
}

/** Build `parts` paid by `ctx.wallet` (see `SubmitOptions.feeCap`). */
export async function buildParts(
  ctx: { builder: TxBuilder; wallet: Payer },
  parts: PartEntry[],
  opts: SubmitOptions = {},
): Promise<BuiltTx> {
  const base = {
    payer: ctx.wallet,
    ...(opts.canSelect && { canSelect: opts.canSelect }),
    ...(opts.knownUtxos && { knownUtxos: opts.knownUtxos }),
  };
  if (opts.feeCap === undefined) return ctx.builder.build(parts, base);
  const capped = await ctx.builder.build(parts, { ...base, fee: opts.feeCap });
  const fee = minFee(capped, (await ctx.builder.chain()).params) + FEE_MARGIN;
  if (fee >= opts.feeCap) return capped;
  return ctx.builder.build(parts, { ...base, fee });
}

/**
 * Build (see `buildParts`), sign, refuse anything over 16 384 bytes
 * (TX_TOO_LARGE), submit and wait for inclusion. Logs the size of every tx.
 */
export async function submitParts(
  ctx: TxContext,
  label: string,
  parts: PartEntry[],
  opts: SubmitOptions = {},
): Promise<Submitted> {
  const built = await buildParts(ctx, parts, opts);
  await built.sign();
  // Fully signed only when the wallet holds every required key (the owner
  // for a Spend, the guardian for the deploy steps).
  const signed = built.signedTx;
  if (signed === undefined) throw new BrankasError("SIGNER_MISSING", `${label}: the wallet cannot sign every required key`);
  const sizeBytes = signed.length / 2;
  ctx.log?.(
    `[brankas] ${label}: ${sizeBytes} bytes, fee ${built.fee}, ex ${built.exUnits.mem}/${built.exUnits.steps}, tx ${built.txHash}`,
  );
  if (sizeBytes > MAX_TX_SIZE) {
    throw new BrankasError("TX_TOO_LARGE", `${label} is ${sizeBytes} bytes, over ${MAX_TX_SIZE} (spec §4.6)`);
  }
  await built.submit();
  if (ctx.confirm) await ctx.confirm(built.txHash, built);
  else await built.awaitInclusion();
  return { txHash: built.txHash, sizeBytes, built };
}

/** The UTxO at `input`. Throws UTXO_NOT_FOUND. */
export async function fetchUtxo(fetcher: IFetcher, input: TxInput): Promise<UTxO> {
  const found = (await fetcher.fetchUTxOs(input.txHash, input.outputIndex)).find(
    (u) => u.input.outputIndex === input.outputIndex,
  );
  if (!found) throw new BrankasError("UTXO_NOT_FOUND", `No UTxO ${input.txHash}#${input.outputIndex}`);
  return found;
}

/** The vault UTxO and both Settings UTxOs, located by their NFTs. */
export function fetchVaultUtxos(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  ctx: VaultContext,
): Promise<{ walletUtxo: UTxO; membersUtxo: UTxO; guardUtxo: UTxO }> {
  return fetchVaultRefUtxos(fetcher, vaultRefOfScripts(ctx.vault));
}

// ------------------------------------------------------------------ deploy

/** Lovelace of each seed output made by the first deploy transaction. */
const SEED_LOVELACE = 5_000_000n;

const isInput = (inputs: TxInput[]) => (u: { txHash: string; outputIndex: number }) =>
  inputs.some((i) => i.txHash === u.txHash && i.outputIndex === u.outputIndex);

/**
 * Publish reference scripts for `names` (default all eight), one transaction
 * per `referenceBatches` batch. `exclude` keeps those UTxOs out of coin
 * selection (the deploy seeds).
 */
export async function publishReferenceScripts(
  ctx: TxContext,
  vaultCtx: VaultContext,
  opts: { names?: Parameters<typeof referenceBatches>[1]; address?: string; exclude?: TxInput[] } = {},
): Promise<{ refs: RefScripts; txs: Submitted[] }> {
  const refs: RefScripts = {};
  const txs: Submitted[] = [];
  const exclude = isInput(opts.exclude ?? []);
  for (const [i, batch] of referenceBatches(vaultCtx.vault, opts.names).entries()) {
    const sent = await submitParts(
      ctx,
      `refScripts${i + 1} [${batch.join(", ")}]`,
      publishReferenceParts(vaultCtx.vault, batch, opts.address),
      { canSelect: (u) => !exclude(u) },
    );
    for (const out of sent.built.outputs) {
      if (out.label && (batch as string[]).includes(out.label)) {
        refs[out.label as keyof RefScripts] = { txHash: out.txHash, outputIndex: out.outputIndex };
      }
    }
    txs.push(sent);
  }
  return { refs, txs };
}

export interface DeployVaultArgs {
  networkId: 0 | 1;
  /** Owner payment key hash. */
  owner: string;
  params: VaultParams;
  walletTokenName?: string;
  /** Lovelace the vault starts with. */
  lovelace?: bigint;
  blueprint?: Blueprint | null;
}

export interface DeployedVaultResult extends VaultContext {
  refs: RefScripts;
  /** Tx hash per deploy step. */
  txs: Record<string, string>;
  /** Signed size in bytes per deploy step. */
  sizes: Record<string, number>;
}

/**
 * Deploy one vault (spec §4.1), signed and paid by the guardian wallet
 * (`ctx.wallet`): make three seed UTxOs, publish the reference scripts, launch
 * Settings Members and Settings Guard, then Mint the vault through the
 * reference scripts. Record the result with `deploymentFromVault`.
 */
export async function deployVault(ctx: TxContext, args: DeployVaultArgs): Promise<DeployedVaultResult> {
  const changeAddress = await ctx.wallet.getChangeAddress();
  const guardian = deserializeAddress(changeAddress).pubKeyHash;
  // Checked again in vaultScripts; here before the seeds cost anything.
  if (guardian === args.owner) {
    throw new BrankasError("PARAMS_INVALID", "guardian (admin) key must differ from the owner key (spec §13)");
  }
  const txs: Record<string, string> = {};
  const sizes: Record<string, number> = {};
  const record = (step: string, s: Submitted) => {
    txs[step] = s.txHash;
    sizes[step] = s.sizeBytes;
  };

  // Three fresh outputs whose references make the three NFTs unique.
  const seedNames = ["members", "guard", "wallet"] as const;
  const split = await submitParts(
    ctx,
    "seeds",
    seedNames.map((n) => output({ label: `seed-${n}`, address: changeAddress, value: { lovelace: SEED_LOVELACE } })),
  );
  record("seeds", split);
  const seedOf = (n: (typeof seedNames)[number]): TxInput => {
    const o = split.built.outputs.find((x) => x.label === `seed-${n}`);
    if (!o) throw new BrankasError("UTXO_NOT_FOUND", `Seed output ${n} missing`);
    return { txHash: o.txHash, outputIndex: o.outputIndex };
  };
  const seeds = { members: seedOf("members"), guard: seedOf("guard"), wallet: seedOf("wallet") };

  const vault = vaultScripts(
    {
      networkId: args.networkId,
      owner: args.owner,
      guardian,
      seeds,
      ...(args.walletTokenName !== undefined && { walletTokenName: args.walletTokenName }),
      params: args.params,
    },
    args.blueprint === undefined ? bundledBlueprint : args.blueprint,
  );

  const unspent = [seeds.members, seeds.guard, seeds.wallet];
  const notSeed = (u: { txHash: string; outputIndex: number }) => !isInput(unspent)(u);
  const published = await publishReferenceScripts(ctx, { vault }, { exclude: unspent });
  published.txs.forEach((s, i) => record(`refScripts${i + 1}`, s));
  const vaultCtx: VaultContext = { vault, refs: published.refs };

  unspent.shift();
  record("launchMembers", await submitParts(ctx, "launchMembers", launchMembersParts(vaultCtx, await fetchUtxo(ctx.fetcher, seeds.members)), { canSelect: notSeed }));
  unspent.shift();
  record("launchGuard", await submitParts(ctx, "launchGuard", launchGuardParts(vaultCtx, await fetchUtxo(ctx.fetcher, seeds.guard)), { canSelect: notSeed }));
  unspent.shift();
  record(
    "mint",
    await submitParts(ctx, "mint", mintVaultParts(vaultCtx, args.lovelace === undefined ? {} : { lovelace: args.lovelace })),
  );
  return { ...vaultCtx, refs: published.refs, txs, sizes };
}

// ------------------------------------------------------------------- vault

/** Lower bound slack under the local clock, so a slightly late node clock still accepts it. */
export const CLOCK_SKEW_MS = 5_000;
/** Default validity window of a vault Spend. */
export const DEFAULT_TTL_MS = 60_000;
/** A window shorter than this (near a period end) waits for the next period. */
export const MIN_WINDOW_MS = 20_000;

export interface SpendTiming {
  /** POSIX ms taken as "now"; default `Date.now()`. Given, the runner never waits. */
  now?: number;
  /** Validity window length; default DEFAULT_TTL_MS. */
  ttlMs?: number;
  /** Member key hashes that sign; default the first `threshold` members (see `spendSigners`). */
  signers?: string[];
}

/**
 * Lower bound for a Spend at `now`: CLOCK_SKEW_MS before it, so a slightly
 * late node clock still accepts it, but never before `notBefore` once that
 * has passed. Execute passes `release_after` (spec §5.5 (2)), so an entry
 * shown as ready (`now >= release_after`) builds at once.
 */
export function spendLowerBound(now: number, notBefore?: number): number {
  const from = now - CLOCK_SKEW_MS;
  return notBefore !== undefined && notBefore <= now ? Math.max(from, notBefore) : from;
}

/**
 * A slot-aligned range starting at `spendLowerBound` (spec §9). Within
 * MIN_WINDOW_MS of a period end, it waits for the next period, unless `now`
 * was given.
 */
export async function spendRange(
  network: NetworkInput,
  interval: bigint,
  t: SpendTiming = {},
  notBefore?: number,
): Promise<TimeRange> {
  const ttl = t.ttlMs ?? DEFAULT_TTL_MS;
  let from = spendLowerBound(t.now ?? Date.now(), notBefore);
  const end = Number(periodEnd(BigInt(from), interval));
  if (t.now === undefined && end - from < MIN_WINDOW_MS) {
    await wait(end - from + CLOCK_SKEW_MS);
    from = spendLowerBound(Date.now(), notBefore);
  }
  return alignedRange(network, from, from + ttl, interval);
}

/** Every vault Spend runs `fee_cap` (spec §9, T8). */
const feeCapOf = (vaultCtx: VaultContext): SubmitOptions => ({ feeCap: vaultCtx.vault.config.params.maxFee });

async function spendInput(
  ctx: TxContext,
  vaultCtx: VaultContext,
  t: SpendTiming,
  notBefore?: number,
): Promise<VaultSpendParams> {
  const range = await spendRange(ctx.builder.network, vaultCtx.vault.config.params.interval, t, notBefore);
  return {
    ...vaultCtx,
    ...(await fetchVaultUtxos(ctx.fetcher, vaultCtx)),
    network: ctx.builder.network,
    validFrom: range.from,
    validUntil: range.until,
    coinsPerUtxoSize: (await ctx.builder.chain()).params.coinsPerUtxoSize,
    ...(t.signers && { signers: t.signers }),
  };
}

/** spec §9 Deposit (lovelace only). Anyone may pay. */
export async function deposit(ctx: TxContext, vaultCtx: VaultContext, lovelace: bigint): Promise<Submitted> {
  const walletUtxo = await fetchNftUtxo(ctx.fetcher, vaultCtx.vault.walletAddress, walletUnit(vaultCtx));
  return submitParts(ctx, "deposit", depositParts({ ...vaultCtx, walletUtxo, lovelace }));
}

/** spec §5.3 Instant, signed by the owner (`ctx.wallet`). */
export async function spendInstant(
  ctx: TxContext,
  vaultCtx: VaultContext,
  args: { recipient: string; amount: bigint } & SpendTiming,
): Promise<Submitted> {
  return submitParts(ctx, "instant", spendInstantParts({ ...(await spendInput(ctx, vaultCtx, args)), ...args }), feeCapOf(vaultCtx));
}

/** spec §5.4 Queue, signed by the owner. */
export async function queueWithdrawal(
  ctx: TxContext,
  vaultCtx: VaultContext,
  args: { recipient: string; amount: bigint } & SpendTiming,
): Promise<Submitted> {
  return submitParts(ctx, "queue", queueWithdrawalParts({ ...(await spendInput(ctx, vaultCtx, args)), ...args }), feeCapOf(vaultCtx));
}

/** spec §5.5 Execute, signed by the owner. Throws NOT_RELEASED before `release_after`. */
export async function executeWithdrawal(
  ctx: TxContext,
  vaultCtx: VaultContext,
  args: { id: bigint } & SpendTiming,
): Promise<Submitted> {
  // spec §5.5 (2): start the range at release_after once it has passed.
  const walletUtxo = await fetchNftUtxo(ctx.fetcher, vaultCtx.vault.walletAddress, walletUnit(vaultCtx));
  const entry = pendingOf(vaultCtx, walletUtxo).find((e) => e.id === args.id);
  const notBefore = entry === undefined ? undefined : Number(entry.releaseAfter);
  return submitParts(
    ctx,
    "execute",
    executeWithdrawalParts({ ...(await spendInput(ctx, vaultCtx, args, notBefore)), id: args.id }),
    feeCapOf(vaultCtx),
  );
}

/** spec §5.6 Prune, signed by the owner. */
export async function prune(ctx: TxContext, vaultCtx: VaultContext, t: SpendTiming = {}): Promise<Submitted> {
  return submitParts(ctx, "prune", pruneParts(await spendInput(ctx, vaultCtx, t)), feeCapOf(vaultCtx));
}

// ---------------------------------------------------------------- guardian

export interface GuardianTiming {
  /** POSIX ms taken as "now" for the Propose (and cancelAll's rule); default `Date.now()`. */
  now?: number;
  /** Propose validity window; default the vault's `proposeTtl` (spec §7.4). */
  ttlMs?: number;
}

/** Both transactions of a guardian operation. */
export interface GuardianSubmitted {
  propose: Submitted;
  apply: Submitted;
}

const settingsAddress = (vaultCtx: VaultContext, which: SettingsName) =>
  which === "settings_guard" ? vaultCtx.vault.guardAddress : vaultCtx.vault.membersAddress;

/**
 * Propose then Apply on `which`, signed by the guardian (`ctx.wallet`). Waits
 * from the Propose until `next_apply` has passed on chain (spec §7.4:
 * propose_ttl + apply_delay), then applies.
 */
async function proposeThenApply(
  ctx: TxContext,
  vaultCtx: VaultContext,
  which: SettingsName,
  label: string,
  proposeOf: (settingsUtxo: UTxO, validFrom: number) => PartEntry[],
  t: GuardianTiming,
): Promise<GuardianSubmitted> {
  const unit = settingsUnit(vaultCtx, which);
  const settingsUtxo = await fetchNftUtxo(ctx.fetcher, settingsAddress(vaultCtx, which), unit);
  const propose = await submitParts(ctx, `${label}:propose`, proposeOf(settingsUtxo, (t.now ?? Date.now()) - CLOCK_SKEW_MS));
  const proposed = await settingsAfter(ctx.fetcher, settingsAddress(vaultCtx, which), unit, settingsUtxo.input);
  const nextApply = readSettingsDatum(proposed).nextApply ?? 0;
  // Mesh rounds the lower bound up to a slot; the node must have reached it.
  await wait(Math.max(0, nextApply + CLOCK_SKEW_MS - Date.now()));
  const validFrom = Math.max(nextApply, Date.now() - CLOCK_SKEW_MS);
  const apply = await submitParts(ctx, `${label}:apply`, applySettingsParts({ ...vaultCtx, which, settingsUtxo: proposed, validFrom }));
  return { propose, apply };
}

/** How long `settingsAfter` polls for the Propose output. */
export const SETTINGS_POLL_TIMEOUT_MS = 120_000;

/**
 * The Settings UTxO that replaced `spent` (the one a Propose consumed). A
 * public indexer can serve the tx before its address index catches up and
 * still return `spent`; applying that would fail (NO_PROPOSAL, or a spent
 * input). Compared by input rather than by the Propose's hash, since a
 * yano-only devnet can list a tx under another hash (see node.ts
 * waitForInputsSpent). Throws TX_TIMEOUT.
 */
export async function settingsAfter(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  address: string,
  unit: string,
  spent: TxInput,
  timeoutMs = SETTINGS_POLL_TIMEOUT_MS,
  pollMs = 2_000,
): Promise<UTxO> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const u = await fetchNftUtxo(fetcher, address, unit);
      if (u.input.txHash !== spent.txHash || u.input.outputIndex !== spent.outputIndex) return u;
    } catch {
      // the indexer is catching up
    }
    if (Date.now() >= deadline) {
      throw new BrankasError("TX_TIMEOUT", `no Settings UTxO replacing ${spent.txHash}#${spent.outputIndex} appeared at ${address} in time`);
    }
    await wait(pollMs);
  }
}

const guardOp = (ctx: TxContext, vaultCtx: VaultContext, op: GuardOp, t: GuardianTiming) =>
  proposeThenApply(ctx, vaultCtx, "settings_guard", op.type, (settingsUtxo, validFrom) =>
    proposeGuardParts({ ...vaultCtx, settingsUtxo, validFrom, op, ...(t.ttlMs !== undefined && { ttlMs: t.ttlMs }) }), t);

/** spec §7.2 Freeze; keeps `cancel_before`. SETTINGS_UNCHANGED if already frozen. */
export function freeze(ctx: TxContext, vaultCtx: VaultContext, t: GuardianTiming = {}): Promise<GuardianSubmitted> {
  return guardOp(ctx, vaultCtx, { type: "freeze" }, t);
}

/** spec §7.2 Unfreeze; keeps `cancel_before`. SETTINGS_UNCHANGED if not frozen. */
export function unfreeze(ctx: TxContext, vaultCtx: VaultContext, t: GuardianTiming = {}): Promise<GuardianSubmitted> {
  return guardOp(ctx, vaultCtx, { type: "unfreeze" }, t);
}

/**
 * spec §7.3 Cancel: `cancel_before = max(now, max created_at) + 1` over the
 * vault's current queue, never lower than before.
 */
export async function cancelAll(ctx: TxContext, vaultCtx: VaultContext, t: GuardianTiming = {}): Promise<GuardianSubmitted> {
  const walletUtxo = await fetchNftUtxo(ctx.fetcher, vaultCtx.vault.walletAddress, walletUnit(vaultCtx));
  const now = BigInt(t.now ?? Date.now());
  return guardOp(ctx, vaultCtx, { type: "cancelAll", pending: pendingOf(vaultCtx, walletUtxo), now }, t);
}

/** spec §7.5: replace the vault's members; applies after `recovery_delay`. */
export function rotateMembers(
  ctx: TxContext,
  vaultCtx: VaultContext,
  members: WalletConfig,
  t: GuardianTiming = {},
): Promise<GuardianSubmitted> {
  return proposeThenApply(ctx, vaultCtx, "settings_members", "rotateMembers", (settingsUtxo, validFrom) =>
    proposeMembersParts({ ...vaultCtx, settingsUtxo, validFrom, members, ...(t.ttlMs !== undefined && { ttlMs: t.ttlMs }) }), t);
}
