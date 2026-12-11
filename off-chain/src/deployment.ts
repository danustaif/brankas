import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TxInput } from "@meshsdk/core";

import { BrankasError } from "./errors.js";
import {
  type Blueprint,
  VAULT_SCRIPT_NAMES,
  type VaultConfig,
  vaultParamsFromJson,
  type VaultParamsJson,
  vaultParamsToJson,
  type VaultScriptName,
  type VaultScripts,
  vaultScripts,
  WITHDRAWAL_SCRIPT_NAMES,
  type WithdrawalScriptName,
} from "./scripts.js";

// deployments/<network>.json at the repo root: the one source of addresses,
// hashes and reference-script UTxOs (design doc "File deployments/preprod.json",
// extended for spec §4.6). Node-only (fs); exported from "./node".

/** One deployed script. */
export interface DeployedScript {
  hash: string;
  /** Script address (Settings instances, the vault). */
  address?: string;
  /** Reward address (withdraw-0 scripts). */
  rewardAddress?: string;
  /** The UTxO carrying this script as a reference script (spec §4.6). */
  refScript?: TxInput;
  /** Size of the script's flat CBOR in bytes. */
  sizeBytes?: number;
}

export interface DeployedVault {
  walletPolicyId: string;
  walletTokenName: string;
  walletAddress: string;
  membersSettingsPolicyId: string;
  guardSettingsPolicyId: string;
  settingsTokenName: string;
  owner: string;
  guardian: string;
  seeds: { members: TxInput; guard: TxInput; wallet: TxInput };
  params: VaultParamsJson;
}

export interface Deployment {
  /** preprod | preview | mainnet | devnet */
  network: string;
  networkId: 0 | 1;
  /** `blueprintHash()` of the blueprint the scripts were built from. */
  blueprintHash: string;
  scripts: Record<VaultScriptName, DeployedScript>;
  demoVault: DeployedVault;
  /** Tx hashes of the deploy steps, by label (e.g. "refScripts", "mint"). */
  txs?: Record<string, string>;
}

/** `<repo root>/deployments`, resolved from this module (src/ or dist/). */
export const DEFAULT_DEPLOYMENTS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "deployments",
);

export function deploymentPath(network: string, dir = DEFAULT_DEPLOYMENTS_DIR): string {
  if (!/^[a-z0-9-]+$/.test(network)) {
    throw new BrankasError("DEPLOYMENT_INVALID", `Invalid network name "${network}"`);
  }
  return join(dir, `${network}.json`);
}

/**
 * SHA-256 over every validator's title and compiled code, in title order:
 * stable across JSON formatting, changes whenever a script changes.
 */
export function blueprintHash(blueprint: Blueprint): string {
  const h = createHash("sha256");
  for (const v of [...blueprint.validators].sort((a, b) => a.title.localeCompare(b.title))) {
    h.update(`${v.title}\n${v.compiledCode}\n`);
  }
  return h.digest("hex");
}

/** The VaultConfig a deployment was built from, to re-derive its scripts. */
export function vaultConfigOf(d: Deployment): VaultConfig {
  const v = d.demoVault;
  return {
    networkId: d.networkId,
    owner: v.owner,
    guardian: v.guardian,
    seeds: v.seeds,
    walletTokenName: v.walletTokenName,
    params: vaultParamsFromJson(v.params),
  };
}

/**
 * The scripts of `d` re-derived from its config and `blueprint`, after
 * checking they are the ones the record names: the same blueprint, script
 * hashes, addresses and policy ids. Transaction builders and the read view
 * then agree on which vault they mean. Throws NO_BLUEPRINT, or
 * DEPLOYMENT_INVALID on any difference (redeploy, or rebuild from the
 * recorded blueprint).
 */
export function verifiedVault(d: Deployment, blueprint: Blueprint | null): VaultScripts {
  if (blueprint === null) throw new BrankasError("NO_BLUEPRINT", "Build the on-chain component first");
  if (blueprintHash(blueprint) !== d.blueprintHash) {
    throw new BrankasError("DEPLOYMENT_INVALID", `${d.network} was deployed from a different blueprint; redeploy`);
  }
  const vault = vaultScripts(vaultConfigOf(d), blueprint);
  const expected = deploymentFromVault({ network: d.network, vault, blueprintHash: d.blueprintHash });
  const differ: string[] = [];
  for (const name of VAULT_SCRIPT_NAMES) {
    for (const k of ["hash", "address", "rewardAddress"] as const) {
      if (expected.scripts[name][k] !== d.scripts[name][k]) differ.push(`scripts.${name}.${k}`);
    }
  }
  for (const k of [
    "walletPolicyId",
    "walletTokenName",
    "walletAddress",
    "membersSettingsPolicyId",
    "guardSettingsPolicyId",
    "settingsTokenName",
  ] as const) {
    if (expected.demoVault[k] !== d.demoVault[k]) differ.push(`demoVault.${k}`);
  }
  if (differ.length > 0) {
    throw new BrankasError("DEPLOYMENT_INVALID", `${d.network}: recorded ${differ.join(", ")} differ from the derived scripts`);
  }
  return vault;
}

/** A Deployment from derived scripts plus optional reference-script UTxOs. */
export function deploymentFromVault(args: {
  network: string;
  vault: VaultScripts;
  blueprintHash: string;
  refScripts?: Partial<Record<VaultScriptName, TxInput>>;
  txs?: Record<string, string>;
}): Deployment {
  const { vault } = args;
  const withdrawal = new Set<string>(WITHDRAWAL_SCRIPT_NAMES);
  const addresses: Partial<Record<VaultScriptName, string>> = {
    settings_members: vault.membersAddress,
    settings_guard: vault.guardAddress,
    smart_wallet: vault.walletAddress,
  };
  const scripts = Object.fromEntries(
    VAULT_SCRIPT_NAMES.map((name) => {
      const s = vault.scripts[name];
      const entry: DeployedScript = { hash: s.hash, sizeBytes: s.code.length / 2 };
      const address = addresses[name];
      if (address) entry.address = address;
      if (withdrawal.has(name)) entry.rewardAddress = vault.rewardAddresses[name as WithdrawalScriptName];
      const ref = args.refScripts?.[name];
      if (ref) entry.refScript = { txHash: ref.txHash, outputIndex: ref.outputIndex };
      return [name, entry];
    }),
  ) as Record<VaultScriptName, DeployedScript>;
  const c = vault.config;
  return {
    network: args.network,
    networkId: c.networkId,
    blueprintHash: args.blueprintHash,
    scripts,
    demoVault: {
      walletPolicyId: vault.scripts.smart_wallet.hash,
      walletTokenName: vault.walletTokenName,
      walletAddress: vault.walletAddress,
      membersSettingsPolicyId: vault.scripts.settings_members.hash,
      guardSettingsPolicyId: vault.scripts.settings_guard.hash,
      settingsTokenName: vault.settingsTokenName,
      owner: c.owner,
      guardian: c.guardian,
      seeds: c.seeds,
      params: vaultParamsToJson(c.params),
    },
    ...(args.txs ? { txs: args.txs } : {}),
  };
}

// ------------------------------------------------------------ validation

type Json = unknown;

function fail(path: string, what: string): never {
  throw new BrankasError("DEPLOYMENT_INVALID", `deployment${path}: ${what}`);
}
const isObj = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);
const hex = (v: Json, len: number | null, path: string): string => {
  if (typeof v !== "string" || !/^([0-9a-f]{2})*$/.test(v) || (len !== null && v.length !== len * 2)) {
    fail(path, len === null ? "expected hex" : `expected ${len}-byte hex`);
  }
  return v;
};
const str = (v: Json, path: string): string => (typeof v === "string" && v !== "" ? v : fail(path, "expected string"));
const num = (v: Json, path: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail(path, "expected non-negative integer");
const lovelace = (v: Json, path: string): string =>
  typeof v === "string" && /^\d+$/.test(v) ? v : fail(path, "expected lovelace as a decimal string");
const txIn = (v: Json, path: string): TxInput => {
  if (!isObj(v)) fail(path, "expected { txHash, outputIndex }");
  return { txHash: hex(v.txHash, 32, `${path}.txHash`), outputIndex: num(v.outputIndex, `${path}.outputIndex`) };
};

/** Validate parsed JSON as a Deployment (throws DEPLOYMENT_INVALID). */
export function parseDeployment(json: Json): Deployment {
  if (!isObj(json)) fail("", "expected an object");
  if (json.networkId !== 0 && json.networkId !== 1) fail(".networkId", "expected 0 or 1");
  const scriptsJson = isObj(json.scripts) ? json.scripts : fail(".scripts", "expected an object");
  const scripts = Object.fromEntries(
    VAULT_SCRIPT_NAMES.map((name) => {
      const p = `.scripts.${name}`;
      const s = scriptsJson[name];
      if (!isObj(s)) fail(p, "missing");
      const entry: DeployedScript = { hash: hex(s.hash, 28, `${p}.hash`) };
      if (s.address !== undefined) entry.address = str(s.address, `${p}.address`);
      if (s.rewardAddress !== undefined) entry.rewardAddress = str(s.rewardAddress, `${p}.rewardAddress`);
      if (s.refScript !== undefined) entry.refScript = txIn(s.refScript, `${p}.refScript`);
      if (s.sizeBytes !== undefined) entry.sizeBytes = num(s.sizeBytes, `${p}.sizeBytes`);
      return [name, entry];
    }),
  ) as Record<VaultScriptName, DeployedScript>;

  const v = isObj(json.demoVault) ? json.demoVault : fail(".demoVault", "expected an object");
  const pj = isObj(v.params) ? v.params : fail(".demoVault.params", "expected an object");
  const seeds = isObj(v.seeds) ? v.seeds : fail(".demoVault.seeds", "expected an object");
  const pp = ".demoVault.params";
  const deployment: Deployment = {
    network: str(json.network, ".network"),
    networkId: json.networkId,
    blueprintHash: hex(json.blueprintHash, 32, ".blueprintHash"),
    scripts,
    demoVault: {
      walletPolicyId: hex(v.walletPolicyId, 28, ".demoVault.walletPolicyId"),
      walletTokenName: hex(v.walletTokenName, null, ".demoVault.walletTokenName"),
      walletAddress: str(v.walletAddress, ".demoVault.walletAddress"),
      membersSettingsPolicyId: hex(v.membersSettingsPolicyId, 28, ".demoVault.membersSettingsPolicyId"),
      guardSettingsPolicyId: hex(v.guardSettingsPolicyId, 28, ".demoVault.guardSettingsPolicyId"),
      settingsTokenName: hex(v.settingsTokenName, null, ".demoVault.settingsTokenName"),
      owner: hex(v.owner, 28, ".demoVault.owner"),
      guardian: hex(v.guardian, 28, ".demoVault.guardian"),
      seeds: {
        members: txIn(seeds.members, ".demoVault.seeds.members"),
        guard: txIn(seeds.guard, ".demoVault.seeds.guard"),
        wallet: txIn(seeds.wallet, ".demoVault.seeds.wallet"),
      },
      params: {
        interval: num(pj.interval, `${pp}.interval`),
        maxInstant: lovelace(pj.maxInstant, `${pp}.maxInstant`),
        delay: num(pj.delay, `${pp}.delay`),
        maxPending: num(pj.maxPending, `${pp}.maxPending`),
        guardDelay: num(pj.guardDelay, `${pp}.guardDelay`),
        recoveryDelay: num(pj.recoveryDelay, `${pp}.recoveryDelay`),
        maxFee: lovelace(pj.maxFee, `${pp}.maxFee`),
        proposeTtl: num(pj.proposeTtl, `${pp}.proposeTtl`),
      },
    },
  };
  if (json.txs !== undefined) {
    if (!isObj(json.txs)) fail(".txs", "expected an object");
    deployment.txs = Object.fromEntries(
      Object.entries(json.txs).map(([k, h]) => [k, hex(h, 32, `.txs.${k}`)]),
    );
  }
  return deployment;
}

// ------------------------------------------------------------ file IO

/** Read deployments/<network>.json, or null when it does not exist. */
export async function readDeployment(
  network: string,
  dir = DEFAULT_DEPLOYMENTS_DIR,
): Promise<Deployment | null> {
  const path = deploymentPath(network, dir);
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  let json: Json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new BrankasError("DEPLOYMENT_INVALID", `${path}: ${(e as Error).message}`);
  }
  return parseDeployment(json);
}

/** Write deployments/<network>.json atomically (temp file, then rename). */
export async function writeDeployment(
  deployment: Deployment,
  dir = DEFAULT_DEPLOYMENTS_DIR,
): Promise<string> {
  const valid = parseDeployment(deployment);
  const path = deploymentPath(valid.network, dir);
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(valid, null, 2)}\n`);
  await rename(tmp, path);
  return path;
}
