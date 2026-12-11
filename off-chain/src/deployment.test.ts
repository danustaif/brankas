import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  blueprintHash,
  DEFAULT_DEPLOYMENTS_DIR,
  type Deployment,
  deploymentFromVault,
  deploymentPath,
  parseDeployment,
  readDeployment,
  vaultConfigOf,
  verifiedVault,
  writeDeployment,
} from "./deployment.js";
import { isBrankasError } from "./errors.js";
import { vaultRefOf, vaultRefOfScripts } from "./read.js";
import { bundledBlueprint, DEVNET_PARAMS, hasBundledBlueprint, type VaultConfig, vaultScripts } from "./scripts.js";

const bundled = hasBundledBlueprint();

const CONFIG: VaultConfig = {
  networkId: 0,
  owner: "a1".repeat(28),
  guardian: "b2".repeat(28),
  seeds: {
    members: { txHash: "01".repeat(32), outputIndex: 0 },
    guard: { txHash: "01".repeat(32), outputIndex: 1 },
    wallet: { txHash: "02".repeat(32), outputIndex: 0 },
  },
  params: DEVNET_PARAMS,
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "brankas-deploy-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function sample(): Deployment {
  return deploymentFromVault({
    network: "devnet",
    vault: vaultScripts(CONFIG),
    blueprintHash: blueprintHash(bundledBlueprint!),
    refScripts: {
      smart_wallet: { txHash: "0f".repeat(32), outputIndex: 0 },
      brankas_policy: { txHash: "0f".repeat(32), outputIndex: 1 },
    },
    txs: { mint: "0e".repeat(32) },
  });
}

describe("deployments/<network>.json", () => {
  it("resolves to <repo>/deployments", () => {
    expect(DEFAULT_DEPLOYMENTS_DIR.endsWith("/brankas/deployments")).toBe(true);
    expect(deploymentPath("preprod", dir)).toBe(join(dir, "preprod.json"));
    expect(() => deploymentPath("../x", dir)).toThrow(/network name/);
  });

  it("returns null when the file does not exist", async () => {
    expect(await readDeployment("preprod", dir)).toBeNull();
  });

  it.runIf(bundled)("writes and reads back a deployment", async () => {
    const d = sample();
    const path = await writeDeployment(d, dir);
    expect(path).toBe(join(dir, "devnet.json"));
    expect(await readDeployment("devnet", dir)).toEqual(d);
    const json = JSON.parse(await readFile(path, "utf-8"));
    expect(json.demoVault.params).toEqual({
      interval: 300_000,
      maxInstant: "50000000",
      delay: 60_000,
      maxPending: 5,
      guardDelay: 0,
      recoveryDelay: 600_000,
      maxFee: "2000000",
      proposeTtl: 20_000,
    });
  });

  it.runIf(bundled)("records every script, reward addresses and reference UTxOs", () => {
    const d = sample();
    const v = vaultScripts(CONFIG);
    expect(d.scripts.brankas_policy).toEqual({
      hash: v.scripts.brankas_policy.hash,
      sizeBytes: v.scripts.brankas_policy.code.length / 2,
      rewardAddress: v.rewardAddresses.brankas_policy,
      refScript: { txHash: "0f".repeat(32), outputIndex: 1 },
    });
    expect(d.scripts.smart_wallet.address).toBe(v.walletAddress);
    expect(d.scripts.settings_guard.address).toBe(v.guardAddress);
    expect(d.scripts.fee_cap.refScript).toBeUndefined();
    expect(d.demoVault.walletPolicyId).toBe(v.scripts.smart_wallet.hash);
    expect(d.demoVault.guardSettingsPolicyId).toBe(v.scripts.settings_guard.hash);
  });

  it.runIf(bundled)("re-derives the same scripts from a stored deployment", () => {
    const d = sample();
    const again = vaultScripts(vaultConfigOf(d));
    for (const [name, s] of Object.entries(d.scripts)) {
      expect(again.scripts[name as keyof typeof again.scripts].hash).toBe(s.hash);
    }
  });

  it.runIf(bundled)("rejects malformed files", async () => {
    const d = sample();
    expect(() => parseDeployment({ ...d, networkId: 2 })).toThrow(/networkId/);
    expect(() => parseDeployment({ ...d, scripts: { ...d.scripts, fee_cap: { hash: "ab" } } })).toThrow(
      /scripts\.fee_cap\.hash/,
    );
    expect(() =>
      parseDeployment({ ...d, demoVault: { ...d.demoVault, params: { ...d.demoVault.params, maxInstant: 5 } } }),
    ).toThrow(/maxInstant/);
    await writeFile(join(dir, "preprod.json"), "{ not json");
    await expect(readDeployment("preprod", dir)).rejects.toThrow(/preprod\.json/);
  });

  it("hashes the blueprint independently of formatting and order", () => {
    const a = { validators: [{ title: "a", compiledCode: "01" }, { title: "b", compiledCode: "02" }] };
    const b = { preamble: {}, validators: [{ title: "b", compiledCode: "02" }, { title: "a", compiledCode: "01" }] };
    expect(blueprintHash(a)).toBe(blueprintHash(b));
    expect(blueprintHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(blueprintHash({ validators: [{ title: "a", compiledCode: "03" }] })).not.toBe(blueprintHash(a));
  });
});

describe.runIf(bundled)("verifiedVault: the record matches the derived scripts", () => {
  const code = (f: () => unknown): string | undefined => {
    try {
      f();
    } catch (e) {
      return isBrankasError(e) ? e.code : String(e);
    }
    return undefined;
  };

  it("re-derives the recorded vault, and read and write paths agree", () => {
    const d = sample();
    const vault = verifiedVault(d, bundledBlueprint);
    expect(vault.walletAddress).toBe(d.demoVault.walletAddress);
    expect(vaultRefOfScripts(vault)).toEqual(vaultRefOf(d));
  });

  it("refuses another blueprint, a tampered hash or a tampered vault address", () => {
    const d = sample();
    expect(code(() => verifiedVault({ ...d, blueprintHash: "00".repeat(32) }, bundledBlueprint))).toBe("DEPLOYMENT_INVALID");
    const hash = { ...d, scripts: { ...d.scripts, brankas_policy: { ...d.scripts.brankas_policy, hash: "cc".repeat(28) } } };
    expect(code(() => verifiedVault(hash, bundledBlueprint))).toBe("DEPLOYMENT_INVALID");
    const other = vaultScripts({ ...CONFIG, seeds: { ...CONFIG.seeds, wallet: { txHash: "03".repeat(32), outputIndex: 0 } } });
    const moved = { ...d, demoVault: { ...d.demoVault, walletAddress: other.walletAddress, walletPolicyId: other.scripts.smart_wallet.hash } };
    expect(code(() => verifiedVault(moved, bundledBlueprint))).toBe("DEPLOYMENT_INVALID");
    expect(code(() => verifiedVault(d, null))).toBe("NO_BLUEPRINT");
  });
});
