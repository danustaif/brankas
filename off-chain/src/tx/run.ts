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
import { BrankasError, isBrankasError } from "../errors.js";
import { fetchNftUtxo, fetchVaultRefUtxos, getVault, vaultRefOfScripts } from "../read.js";
import {
  type Blueprint,
  bundledBlueprint,
  type VaultParams,
  vaultScripts,
  WITHDRAWAL_SCRIPT_NAMES,
  type WithdrawalScriptName,
} from "../scripts.js";
import {
  MAX_TX_SIZE,
  type RefScripts,
  settingsUnit,
  SPENDER_NAMES,
  type VaultContext,
  walletUnit,
} from "./common.js";
import { DEFAULT_VAULT_LOVELACE, launchGuardParts, launchMembersParts, mintVaultParts } from "./create.js";
import {
  applySettingsParts,
  type GuardOp,
  pendingOf,
  proposeGuardParts,
  proposeMembersParts,
  type SettingsName,
} from "./guardian.js";
import { publishReferenceParts, reclaimReferenceParts, referenceBatches } from "./reference.js";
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
  /** Pays, signs and receives change; an address with `buildOnly` (signs elsewhere). */
  wallet: TxWallet | string;
  /** Waits until a submitted tx is on chain; default `BuiltTx.awaitInclusion()`. */
  confirm?: (txHash: string, built: BuiltTx) => Promise<void>;
  /** Receives one line per submitted transaction (label, size, fee). */
  log?: (line: string) => void;
  /**
   * Build only: `submitParts` returns the unsigned transaction (`built.tx`)
   * without signing, submitting or waiting. For a payer that signs elsewhere,
   * such as a browser wallet behind the backend (the payer is then an address).
   */
  buildOnly?: boolean;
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
  /** Return after submit instead of waiting for inclusion; default false. */
  noConfirm?: boolean;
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
  if (ctx.buildOnly) {
    const sizeBytes = built.tx.length / 2 + VKEY_WITNESS_BYTES;
    ctx.log?.(`[brankas] ${label}: built unsigned, ~${sizeBytes} bytes signed, fee ${built.fee}`);
    if (sizeBytes > MAX_TX_SIZE) {
      throw new BrankasError("TX_TOO_LARGE", `${label} is ~${sizeBytes} bytes, over ${MAX_TX_SIZE} (spec §4.6)`);
    }
    return { txHash: built.txHash, sizeBytes, built };
  }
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
  if (opts.noConfirm) return { txHash: built.txHash, sizeBytes, built };
  if (ctx.confirm) await ctx.confirm(built.txHash, built);
  else await built.awaitInclusion();
  return { txHash: built.txHash, sizeBytes, built };
}

/** Tries of a vault Spend whose vault UTxO was spent under it (BRK-AUD-03). */
export const SPEND_ATTEMPTS = 3;

/**
 * A node or evaluator error saying an input is already spent or unknown: the
 * transaction never entered the mempool, so rebuilding it is safe.
 */
export function isSpentInputError(e: unknown): boolean {
  let text: string;
  try {
    text = e instanceof Error ? `${e.message} ${JSON.stringify(e)}` : JSON.stringify(e);
  } catch {
    text = String(e);
  }
  return /BadInputsUTxO|All inputs are spent|unknown ?(transaction )?inputs?|unknownOutputReferences|ConflictingInputs/i.test(text ?? "");
}

/**
 * Run `attempt` (fetch, build, submit) again when the vault UTxO it spent is
 * already gone. Deposit is permissionless, so anyone can re-create the vault
 * UTxO under a pending owner action (spec §12 T16).
 */
export async function retryOnSpentInput<T>(
  ctx: Pick<TxContext, "log">,
  label: string,
  attempt: () => Promise<T>,
  attempts = SPEND_ATTEMPTS,
): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      if (i >= attempts || !isSpentInputError(e)) throw e;
      ctx.log?.(`[brankas] ${label}: an input was spent meanwhile (try ${i} of ${attempts}); refetching`);
    }
  }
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
  if (typeof ctx.wallet === "string") throw new BrankasError("SIGNER_MISSING", "deploy needs a signing wallet");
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
  const squatted = await registeredCredentials(ctx.fetcher, vault);
  if (squatted.length > 0) {
    throw new BrankasError(
      "CREDENTIAL_REGISTERED",
      `Already registered before the Mint: ${squatted.join(", ")} (spec §12 T17). The wallet seed ` +
        `${seeds.wallet.txHash}#${seeds.wallet.outputIndex} is unspent; deploy again with new seeds`,
    );
  }
  record(
    "mint",
    await submitParts(ctx, "mint", mintVaultParts(vaultCtx, args.lovelace === undefined ? {} : { lovelace: args.lovelace })),
  );
  return { ...vaultCtx, refs: published.refs, txs, sizes };
}

/** A vault holding no more than a new one counts as emptied for `reclaimReferenceScripts`. */
export const RETIRED_MAX_LOVELACE = DEFAULT_VAULT_LOVELACE;

/**
 * Return the reference-script deposit to the guardian (spec §4.6, M1). The
 * vault's transactions stop working until the scripts are published again,
 * so this is for a retired vault. `ctx.wallet` must be the guardian's.
 */
export async function reclaimReferenceScripts(ctx: TxContext, vaultCtx: VaultContext): Promise<Submitted> {
  if (!vaultCtx.refs) throw new BrankasError("DEPLOYMENT_INVALID", "No reference scripts recorded");
  // Guard against an accident: only a retired vault (closed, or emptied with
  // no queue) gives up its scripts. Not a protocol rule; the guardian's key
  // can always spend `sig(guardian)` (spec §13).
  const view = await getVault(ctx.fetcher, vaultRefOfScripts(vaultCtx.vault)).catch((e: unknown) => {
    if (isBrankasError(e) && e.code === "UTXO_NOT_FOUND") return null; // closed
    throw e;
  });
  if (view && (view.balance > RETIRED_MAX_LOVELACE || view.pending.length > 0)) {
    throw new BrankasError("VAULT_NOT_EMPTY", "The vault still holds funds or queued withdrawals; empty it first");
  }
  return submitParts(ctx, "reclaimRefs", reclaimReferenceParts(vaultCtx.vault.config.guardian, vaultCtx.refs));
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
    rewards: await rewardBalances(ctx.fetcher, vaultCtx, SPENDER_NAMES),
    ...(t.signers && { signers: t.signers }),
  };
}

/**
 * Reward balance of each script in `names`. The ledger takes a withdrawal only
 * of the whole balance, and anyone can credit one (a retiring pool's deposit
 * refund, a governance deposit return), so a hard-coded 0 would stop every
 * Spend (BRK-AUD-15). A provider that cannot tell counts as 0.
 */
export async function rewardBalances(
  fetcher: Partial<Pick<IFetcher, "fetchAccountInfo">>,
  vaultCtx: VaultContext,
  names: readonly WithdrawalScriptName[],
): Promise<Partial<Record<WithdrawalScriptName, bigint>>> {
  const out: Partial<Record<WithdrawalScriptName, bigint>> = {};
  for (const name of names) {
    try {
      const rewards = BigInt((await fetcher.fetchAccountInfo?.(vaultCtx.vault.rewardAddresses[name]))?.rewards ?? "0");
      if (rewards > 0n) out[name] = rewards;
    } catch {
      // unregistered, or the provider has no account endpoint
    }
  }
  return out;
}

/**
 * Names of the vault's withdraw-0 scripts whose stake credential is already
 * registered. Before the Mint that can only be a third party's witness-free
 * legacy registration, which would make the Mint fail (BRK-AUD-04). A
 * provider that cannot tell counts as unregistered.
 */
export async function registeredCredentials(
  fetcher: Pick<IFetcher, "get">,
  vault: VaultContext["vault"],
): Promise<WithdrawalScriptName[]> {
  const found: WithdrawalScriptName[] = [];
  for (const name of WITHDRAWAL_SCRIPT_NAMES) {
    try {
      // Blockfrost-shaped `accounts/{stake}`: `active` is the registration state.
      if ((await fetcher.get(`accounts/${vault.rewardAddresses[name]}`))?.active === true) found.push(name);
    } catch {
      // not registered (404), or no account endpoint
    }
  }
  return found;
}

/** spec §9 Deposit (lovelace only). Anyone may pay. */
export function deposit(ctx: TxContext, vaultCtx: VaultContext, lovelace: bigint): Promise<Submitted> {
  return retryOnSpentInput(ctx, "deposit", async () => {
    const walletUtxo = await fetchNftUtxo(ctx.fetcher, vaultCtx.vault.walletAddress, walletUnit(vaultCtx));
    const rewards = await rewardBalances(ctx.fetcher, vaultCtx, ["asset_deposit_allow_list"]);
    return submitParts(ctx, "deposit", depositParts({ ...vaultCtx, walletUtxo, lovelace, rewards }));
  });
}

/** spec §5.3 Instant, signed by the owner (`ctx.wallet`). */
export function spendInstant(
  ctx: TxContext,
  vaultCtx: VaultContext,
  args: { recipient: string; amount: bigint } & SpendTiming,
): Promise<Submitted> {
  return retryOnSpentInput(ctx, "instant", async () =>
    submitParts(ctx, "instant", spendInstantParts({ ...(await spendInput(ctx, vaultCtx, args)), ...args }), feeCapOf(vaultCtx)),
  );
}

/** spec §5.4 Queue, signed by the owner. */
export function queueWithdrawal(
  ctx: TxContext,
  vaultCtx: VaultContext,
  args: { recipient: string; amount: bigint } & SpendTiming,
): Promise<Submitted> {
  return retryOnSpentInput(ctx, "queue", async () =>
    submitParts(ctx, "queue", queueWithdrawalParts({ ...(await spendInput(ctx, vaultCtx, args)), ...args }), feeCapOf(vaultCtx)),
  );
}

/** spec §5.5 Execute, signed by the owner. Throws NOT_RELEASED before `release_after`. */
export function executeWithdrawal(
  ctx: TxContext,
  vaultCtx: VaultContext,
  args: { id: bigint } & SpendTiming,
): Promise<Submitted> {
  return retryOnSpentInput(ctx, "execute", async () => {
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
  });
}

/** spec §5.6 Prune, signed by the owner. */
export function prune(ctx: TxContext, vaultCtx: VaultContext, t: SpendTiming = {}): Promise<Submitted> {
  return retryOnSpentInput(ctx, "prune", async () =>
    submitParts(ctx, "prune", pruneParts(await spendInput(ctx, vaultCtx, t)), feeCapOf(vaultCtx)),
  );
}

// ---------------------------------------------------------------- guardian

export interface GuardianTiming {
  /** POSIX ms taken as "now" for the first Propose (and cancelAll's rule); default `Date.now()`. */
  now?: number;
  /** Propose validity counted from now; default the vault's `proposeTtl` (spec §7.4). */
  ttlMs?: number;
  /**
   * How long past a Propose's upper bound to look for its output before
   * treating it as expired and proposing again; default PROPOSE_EXPIRY_GRACE_MS.
   * Covers the provider's indexing lag.
   */
  expiryGraceMs?: number;
  /** Settings poll step; default 2 s. */
  pollMs?: number;
}

/** Both transactions of a guardian operation. */
export interface GuardianSubmitted {
  propose: Submitted;
  apply: Submitted;
}

/** Proposes before giving up (spec §7.4, BRK-AUD-06). */
export const PROPOSE_ATTEMPTS = 4;
/** Default `GuardianTiming.expiryGraceMs`. */
export const PROPOSE_EXPIRY_GRACE_MS = 30_000;

const settingsAddress = (vaultCtx: VaultContext, which: SettingsName) =>
  which === "settings_guard" ? vaultCtx.vault.guardAddress : vaultCtx.vault.membersAddress;

/**
 * Propose then Apply on `which`, signed by the guardian (`ctx.wallet`). The
 * Propose is valid from CLOCK_SKEW_MS before now until `ttlMs` after it. On a
 * public network a block may not come within that window, and an expired
 * Propose never lands: once its upper bound plus `expiryGraceMs` has passed
 * without its output, it is built and sent again, up to PROPOSE_ATTEMPTS
 * times. Then waits until `next_apply` has passed on chain (spec §7.4:
 * propose_ttl + apply_delay) and applies.
 */
async function proposeThenApply(
  ctx: TxContext,
  vaultCtx: VaultContext,
  which: SettingsName,
  label: string,
  proposeOf: (settingsUtxo: UTxO, validFrom: number, ttlMs: number) => PartEntry[],
  t: GuardianTiming,
): Promise<GuardianSubmitted> {
  const unit = settingsUnit(vaultCtx, which);
  const address = settingsAddress(vaultCtx, which);
  const ttl = t.ttlMs ?? Number(vaultCtx.vault.config.params.proposeTtl);
  const grace = t.expiryGraceMs ?? PROPOSE_EXPIRY_GRACE_MS;
  let propose: Submitted;
  let proposed: UTxO;
  for (let attempt = 1; ; attempt++) {
    const settingsUtxo = await fetchNftUtxo(ctx.fetcher, address, unit);
    const now = attempt === 1 ? (t.now ?? Date.now()) : Date.now();
    propose = await submitParts(ctx, `${label}:propose`, proposeOf(settingsUtxo, now - CLOCK_SKEW_MS, ttl + CLOCK_SKEW_MS), {
      noConfirm: true,
    });
    try {
      proposed = await settingsAfter(ctx.fetcher, address, unit, settingsUtxo.input, Math.max(0, now + ttl - Date.now()) + grace, t.pollMs);
      break;
    } catch (e) {
      if (attempt >= PROPOSE_ATTEMPTS || !isBrankasError(e, "TX_TIMEOUT")) throw e;
      ctx.log?.(`[brankas] ${label}:propose expired unconfirmed (try ${attempt} of ${PROPOSE_ATTEMPTS}); proposing again`);
    }
  }
  const nextApply = readSettingsDatum(proposed).nextApply ?? 0;
  // Mesh rounds the lower bound up to a slot; the node must have reached it.
  await wait(Math.max(0, nextApply + CLOCK_SKEW_MS - Date.now()));
  const validFrom = Math.max(nextApply, Date.now() - CLOCK_SKEW_MS);
  const apply = await submitParts(ctx, `${label}:apply`, applySettingsParts({ ...vaultCtx, which, settingsUtxo: proposed, validFrom }));
  return { propose, apply };
}

/**
 * One guardian Propose on Settings Guard (spec §7.2, §7.3), without waiting or
 * applying: for a guardian that signs elsewhere (`ctx.buildOnly`). Apply it
 * with `applyGuardian` once `next_apply` has passed.
 */
export async function proposeGuardian(
  ctx: TxContext,
  vaultCtx: VaultContext,
  type: "freeze" | "unfreeze" | "cancelAll",
  t: Pick<GuardianTiming, "now" | "ttlMs"> = {},
): Promise<Submitted> {
  const now = t.now ?? Date.now();
  const ttl = t.ttlMs ?? Number(vaultCtx.vault.config.params.proposeTtl);
  let op: GuardOp = { type: type === "freeze" ? "freeze" : "unfreeze" };
  if (type === "cancelAll") {
    const walletUtxo = await fetchNftUtxo(ctx.fetcher, vaultCtx.vault.walletAddress, walletUnit(vaultCtx));
    op = { type: "cancelAll", pending: pendingOf(vaultCtx, walletUtxo), now: BigInt(now) };
  }
  const settingsUtxo = await fetchNftUtxo(ctx.fetcher, vaultCtx.vault.guardAddress, settingsUnit(vaultCtx, "settings_guard"));
  return submitParts(
    ctx,
    `${type}:propose`,
    proposeGuardParts({ ...vaultCtx, settingsUtxo, validFrom: now - CLOCK_SKEW_MS, op, ttlMs: ttl + CLOCK_SKEW_MS }),
    { noConfirm: true },
  );
}

/** Apply the pending proposal on `which` (spec §7). NO_PROPOSAL before a Propose. */
export async function applyGuardian(
  ctx: TxContext,
  vaultCtx: VaultContext,
  which: SettingsName = "settings_guard",
  now: number = Date.now(),
): Promise<Submitted> {
  const settingsUtxo = await fetchNftUtxo(ctx.fetcher, settingsAddress(vaultCtx, which), settingsUnit(vaultCtx, which));
  const nextApply = readSettingsDatum(settingsUtxo).nextApply ?? 0;
  const validFrom = Math.max(nextApply, now - CLOCK_SKEW_MS);
  return submitParts(ctx, `${which}:apply`, applySettingsParts({ ...vaultCtx, which, settingsUtxo, validFrom }), {
    noConfirm: true,
  });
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
  proposeThenApply(ctx, vaultCtx, "settings_guard", op.type, (settingsUtxo, validFrom, ttlMs) =>
    proposeGuardParts({ ...vaultCtx, settingsUtxo, validFrom, op, ttlMs }), t);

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
  return proposeThenApply(ctx, vaultCtx, "settings_members", "rotateMembers", (settingsUtxo, validFrom, ttlMs) =>
    proposeMembersParts({ ...vaultCtx, settingsUtxo, validFrom, members, ttlMs }), t);
}
