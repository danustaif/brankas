import { resolveScriptHash } from "@meshsdk/core";
import {
  applyScript,
  type Credential,
  credentialToData,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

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
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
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
    throw new Error(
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
