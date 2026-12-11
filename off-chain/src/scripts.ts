import { type Data, type PlutusScript, resolveScriptHash, type TxInput } from "@meshsdk/core";
import {
  ADA,
  applyScript,
  assetAllowListScript,
  assetDepositAllowListScript,
  type Credential,
  credentialToData,
  feeCapScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  type WalletDatum,
  withdrawalScriptAddress,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import { brankasStateToData, guardStateToData, INITIAL_BRANKAS_STATE } from "./datum.js";
import { BrankasError } from "./errors.js";

// Brankas validators from the bundled blueprint, with their parameters
// applied. The blueprint is inlined at build time from ../blueprint/plutus.json
// (see scripts/bundle-blueprint.mjs); it may be absent before the on-chain
// component has been built, so every lookup reports that instead of crashing.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by `aiken build`. Only the fields read
 * here are named; the index signatures tolerate the rest of plutus.json.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** A parameterised script ready for Mesh, plus its ledger script hash. */
export type AppliedScript = {
  code: string;
  version: typeof LANGUAGE_VERSION;
  hash: string;
};

/** Unapplied compiled code of the two Brankas validators. */
export type BrankasValidators = {
  brankasPolicy: string;
  freezeGuard: string;
};

/** Parameters shared by both validators: the vault and the guard Settings NFT. */
export type FreezeGuardParams = {
  /** Credential of the smart wallet (the vault script). */
  wallet: Credential;
  /** Hex asset name of the vault's identifying NFT. */
  walletTokenName: string;
  /** Policy id of the guard Settings NFT. */
  guardPolicy: string;
  /** Hex asset name of the guard Settings NFT. */
  guardToken: string;
};

/** `brankas_policy` parameters, in on-chain order after the shared ones. */
export type BrankasPolicyParams = FreezeGuardParams & {
  /** Spending period length (ms). */
  interval: bigint;
  /** Lovelace an Instant withdrawal may move per period. */
  maxInstant: bigint;
  /** Wait (ms) between Queue and Execute. */
  delay: bigint;
  /** Maximum queued withdrawals at once. */
  maxPending: bigint;
};

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * Compiled code of the validator whose title ends in `suffix`. Aiken titles
 * are `<module path>.<validator>.<handler>`, e.g.
 * "brankas/brankas_policy.brankas_policy.withdraw".
 */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new BrankasError("NO_BLUEPRINT", `Validator "${suffix}" not found in the blueprint (stale build?). Available: ${known}`);
  }
  return validator.compiledCode;
}

/**
 * Both Brankas validators, or null when no blueprint is available (golden
 * rule 2: the blueprint may be absent).
 */
export function brankasValidators(
  blueprint: Blueprint | null = bundledBlueprint,
): BrankasValidators | null {
  if (blueprint === null) return null;
  return {
    brankasPolicy: findValidator(blueprint, "brankas_policy.withdraw"),
    freezeGuard: findValidator(blueprint, "freeze_guard.withdraw"),
  };
}

function requireValidators(blueprint: Blueprint | null): BrankasValidators {
  const validators = brankasValidators(blueprint);
  if (validators === null) {
    throw new BrankasError(
      "NO_BLUEPRINT",
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return validators;
}

function applied(code: string, params: Parameters<typeof applyScript>[1]): AppliedScript {
  const script = applyScript(code, params);
  return {
    code: script.code,
    version: LANGUAGE_VERSION,
    hash: resolveScriptHash(script.code, LANGUAGE_VERSION),
  };
}

/** `freeze_guard(wallet, wallet_token_name, guard_policy, guard_token)`. */
export function freezeGuardScript(
  params: FreezeGuardParams,
  blueprint: Blueprint | null = bundledBlueprint,
): AppliedScript {
  return applied(requireValidators(blueprint).freezeGuard, [
    credentialToData(params.wallet),
    params.walletTokenName,
    params.guardPolicy,
    params.guardToken,
  ]);
}

/**
 * `brankas_policy(wallet, wallet_token_name, guard_policy, guard_token,
 * interval, max_instant, delay, max_pending)`.
 */
export function brankasPolicyScript(
  params: BrankasPolicyParams,
  blueprint: Blueprint | null = bundledBlueprint,
): AppliedScript {
  return applied(requireValidators(blueprint).brankasPolicy, [
    credentialToData(params.wallet),
    params.walletTokenName,
    params.guardPolicy,
    params.guardToken,
    params.interval,
    params.maxInstant,
    params.delay,
    params.maxPending,
  ]);
}

// ---------------------------------------------------------------- vault

/** Hex of "brankas": the default asset name of a vault's identifying NFT. */
export const DEFAULT_WALLET_TOKEN_NAME = "6272616e6b6173";

/** Vault parameters (spec §4.5). Times in POSIX ms, amounts in lovelace. */
export interface VaultParams {
  interval: bigint;
  maxInstant: bigint;
  delay: bigint;
  maxPending: bigint;
  /** Settings Guard `apply_delay`. */
  guardDelay: bigint;
  /** Settings Members `apply_delay`. */
  recoveryDelay: bigint;
  /** `fee_cap` parameter. */
  maxFee: bigint;
  /** Off-chain: validity window of a guardian Propose (spec §7.4). */
  proposeTtl: bigint;
}

/** spec §4.5, "Preprod demo" column. */
export const PREPROD_PARAMS: Readonly<VaultParams> = Object.freeze({
  interval: 3_600_000n,
  maxInstant: 50n * ADA,
  delay: 600_000n,
  maxPending: 5n,
  guardDelay: 0n,
  recoveryDelay: 600_000n,
  maxFee: 2n * ADA,
  // One block every 20 s on average: 120 s leaves P(no block) near 0.3%
  // (a 20 s window expires about half the time, BRK-AUD-06).
  proposeTtl: 120_000n,
});

/** spec §4.5, "Devnet (e2e)" column (blocks every second or so). */
export const DEVNET_PARAMS: Readonly<VaultParams> = Object.freeze({
  ...PREPROD_PARAMS,
  interval: 300_000n,
  delay: 60_000n,
  proposeTtl: 20_000n,
});

/**
 * spec §7.4: what the reaction-time rule adds for Apply inclusion beyond
 * `proposeTtl + guardDelay`: the runner's clock-skew wait (5 s), the Settings
 * poll (2 s steps) and at least one public-network block (20 s on average)
 * (BRK-AUD-16).
 */
export const APPLY_MARGIN_MS = 30_000n;

/** VaultParams as JSON: times as numbers, lovelace as decimal strings. */
export interface VaultParamsJson {
  interval: number;
  maxInstant: string;
  delay: number;
  maxPending: number;
  guardDelay: number;
  recoveryDelay: number;
  maxFee: string;
  proposeTtl: number;
}

export function vaultParamsToJson(p: VaultParams): VaultParamsJson {
  return {
    interval: Number(p.interval),
    maxInstant: p.maxInstant.toString(),
    delay: Number(p.delay),
    maxPending: Number(p.maxPending),
    guardDelay: Number(p.guardDelay),
    recoveryDelay: Number(p.recoveryDelay),
    maxFee: p.maxFee.toString(),
    proposeTtl: Number(p.proposeTtl),
  };
}

export function vaultParamsFromJson(j: VaultParamsJson): VaultParams {
  return {
    interval: BigInt(j.interval),
    maxInstant: BigInt(j.maxInstant),
    delay: BigInt(j.delay),
    maxPending: BigInt(j.maxPending),
    guardDelay: BigInt(j.guardDelay),
    recoveryDelay: BigInt(j.recoveryDelay),
    maxFee: BigInt(j.maxFee),
    proposeTtl: BigInt(j.proposeTtl),
  };
}

/** Everything that fixes the eight script hashes of one vault (spec §4.1). */
export interface VaultConfig {
  /** 0 for test networks, 1 for mainnet. */
  networkId: 0 | 1;
  /** Owner payment key hash: the single `members` entry (threshold 1). */
  owner: string;
  /** Guardian key hash: Settings propose/apply auth and smart wallet `admin`. */
  guardian: string;
  /** Distinct UTxOs consumed by the three launches (each makes one NFT unique). */
  seeds: { members: TxInput; guard: TxInput; wallet: TxInput };
  /** Defaults to DEFAULT_WALLET_TOKEN_NAME. */
  walletTokenName?: string;
  params: VaultParams;
}

/** Script names, in deploy order (spec §4.1). */
export const VAULT_SCRIPT_NAMES = [
  "settings_members",
  "settings_guard",
  "smart_wallet",
  "fee_cap",
  "asset_allow_list",
  "asset_deposit_allow_list",
  "freeze_guard",
  "brankas_policy",
] as const;
export type VaultScriptName = (typeof VAULT_SCRIPT_NAMES)[number];

/** The withdraw-0 scripts (they have a reward address). */
export const WITHDRAWAL_SCRIPT_NAMES = [
  "fee_cap",
  "asset_allow_list",
  "asset_deposit_allow_list",
  "freeze_guard",
  "brankas_policy",
] as const;
export type WithdrawalScriptName = (typeof WITHDRAWAL_SCRIPT_NAMES)[number];

export interface VaultScripts {
  config: VaultConfig;
  walletTokenName: string;
  /** Asset name of both Settings NFTs (library default "settings"). */
  settingsTokenName: string;
  /** Every script keyed by name; iterate VAULT_SCRIPT_NAMES for deploy order. */
  scripts: Record<VaultScriptName, AppliedScript>;
  membersAddress: string;
  guardAddress: string;
  walletAddress: string;
  rewardAddresses: Record<WithdrawalScriptName, string>;
  /** Order of `spenders` in the initial datum (spec §4.4). */
  spenders: AppliedScript[];
  depositors: AppliedScript[];
  /** spec §4.4: the datum the vault `Mint` writes. */
  initialWalletDatum: WalletDatum;
  /** Settings Members `current`: `WalletConfig { [owner], 1 }`. */
  initialMembersValue: Data;
  /** Settings Guard `current`: `GuardState { False, 0 }`. */
  initialGuardValue: Data;
}

const HASH28 = /^[0-9a-f]{56}$/;

/**
 * Reject parameters the scripts would refuse at register (spec §5.1 (1)),
 * the library would refuse (`fee_cap` needs `max_fee > 0`), or that break the
 * reaction-time rule `propose_ttl + guard_delay + APPLY_MARGIN_MS < delay`
 * (spec §7.4).
 */
export function validateVaultParams(p: VaultParams): void {
  const problems: string[] = [];
  if (p.interval <= 0n) problems.push("interval must be > 0");
  if (p.maxInstant < 0n) problems.push("maxInstant must be >= 0");
  if (p.delay <= 0n) problems.push("delay must be > 0");
  if (p.maxPending <= 0n || p.maxPending > 8n) problems.push("maxPending must be in 1..8");
  if (p.maxFee <= 0n) problems.push("maxFee must be > 0");
  if (p.guardDelay < 0n || p.recoveryDelay < 0n) problems.push("apply delays must be >= 0");
  if (p.proposeTtl <= 0n) problems.push("proposeTtl must be > 0");
  if (p.proposeTtl + p.guardDelay + APPLY_MARGIN_MS >= p.delay) {
    problems.push(`proposeTtl + guardDelay + ${APPLY_MARGIN_MS} ms (Apply inclusion) must be < delay (spec §7.4)`);
  }
  for (const [k, v] of Object.entries(p)) {
    if (typeof v !== "bigint" || v > BigInt(Number.MAX_SAFE_INTEGER)) problems.push(`${k} out of range`);
  }
  if (problems.length > 0) throw new BrankasError("PARAMS_INVALID", problems.join("; "));
}

function withHash(script: PlutusScript): AppliedScript {
  if (script.version !== LANGUAGE_VERSION) {
    throw new BrankasError("NO_BLUEPRINT", `Expected a Plutus ${LANGUAGE_VERSION} script, got ${script.version}`);
  }
  return { code: script.code, version: LANGUAGE_VERSION, hash: resolveScriptHash(script.code, script.version) };
}

/**
 * Derive all eight scripts of one vault, in deploy order (spec §4.1), with
 * their addresses and the initial datums. Pure: no network access.
 */
export function vaultScripts(
  config: VaultConfig,
  blueprint: Blueprint | null = bundledBlueprint,
): VaultScripts {
  const { params, networkId } = config;
  validateVaultParams(params);
  if (!HASH28.test(config.owner) || !HASH28.test(config.guardian)) {
    throw new BrankasError("PARAMS_INVALID", "owner and guardian must be 28-byte key hashes (hex)");
  }
  // The guardian is also the admin, which can Close the vault (spec §13).
  if (config.owner === config.guardian) {
    throw new BrankasError("PARAMS_INVALID", "guardian (admin) key must differ from the owner key (spec §13)");
  }
  const walletTokenName = config.walletTokenName ?? DEFAULT_WALLET_TOKEN_NAME;
  const settingsTokenName = SETTINGS_TOKEN_NAME;
  const guardian: Credential = { kind: "key", hash: config.guardian };

  // 1, 2: untyped Settings instances owned by the guardian (spec §7.1).
  const settings = (seedUtxo: TxInput, applyDelay: bigint) =>
    settingsScript({
      seedUtxo,
      proposeAuth: guardian,
      applyAuth: guardian,
      applyDelay: Number(applyDelay),
      settingsTokenName,
    });
  const membersScript = settings(config.seeds.members, params.recoveryDelay);
  const guardScript = settings(config.seeds.guard, params.guardDelay);
  const settings_members = withHash(membersScript);
  const settings_guard = withHash(guardScript);

  // 3: the vault; admin = guardian key in the MVP (spec §3.1).
  const walletScript = smartWalletScript({
    seedUtxo: config.seeds.wallet,
    settingsPolicy: settings_members.hash,
    settingsTokenName,
    walletTokenName,
    admin: guardian,
  });
  const smart_wallet = withHash(walletScript);
  const wallet: Credential = { kind: "script", hash: smart_wallet.hash };

  // 4 to 8: wallet-pinned withdraw-0 scripts.
  const fee_cap = withHash(feeCapScript({ wallet, walletTokenName, maxFee: Number(params.maxFee) }));
  const asset_allow_list = withHash(assetAllowListScript({ wallet, walletTokenName, allowed: [] }));
  const asset_deposit_allow_list = withHash(
    assetDepositAllowListScript({ wallet, walletTokenName, allowed: [] }),
  );
  const guardParams: FreezeGuardParams = {
    wallet,
    walletTokenName,
    guardPolicy: settings_guard.hash,
    guardToken: settingsTokenName,
  };
  const freeze_guard = freezeGuardScript(guardParams, blueprint);
  const brankas_policy = brankasPolicyScript(
    {
      ...guardParams,
      interval: params.interval,
      maxInstant: params.maxInstant,
      delay: params.delay,
      maxPending: params.maxPending,
    },
    blueprint,
  );

  const scripts: Record<VaultScriptName, AppliedScript> = {
    settings_members,
    settings_guard,
    smart_wallet,
    fee_cap,
    asset_allow_list,
    asset_deposit_allow_list,
    freeze_guard,
    brankas_policy,
  };
  const rewardAddresses = Object.fromEntries(
    WITHDRAWAL_SCRIPT_NAMES.map((n) => [n, withdrawalScriptAddress(scripts[n], networkId)]),
  ) as Record<WithdrawalScriptName, string>;

  const spenders = [fee_cap, asset_allow_list, freeze_guard, brankas_policy];
  const depositors = [asset_deposit_allow_list];
  // spec §4.4: stateless scripts start at 0, brankas_policy at Constr0[0, 0, [], 0].
  const initialWalletDatum: WalletDatum = {
    spenders: spenders.map((s) => ({
      scriptHash: s.hash,
      data: s === brankas_policy ? brankasStateToData(INITIAL_BRANKAS_STATE) : 0,
    })),
    depositors: depositors.map((s) => ({ scriptHash: s.hash, data: 0 })),
  };

  return {
    config,
    walletTokenName,
    settingsTokenName,
    scripts,
    membersAddress: settingsScriptAddress(membersScript, networkId),
    guardAddress: settingsScriptAddress(guardScript, networkId),
    walletAddress: smartWalletScriptAddress(walletScript, networkId),
    rewardAddresses,
    spenders,
    depositors,
    initialWalletDatum,
    initialMembersValue: walletConfigToData({ members: [config.owner], threshold: 1 }),
    initialGuardValue: guardStateToData({ frozen: false, cancelBefore: 0n }),
  };
}
