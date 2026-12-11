import { resolveScriptHash, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { brankasStateFromData, guardStateFromData, INITIAL_BRANKAS_STATE } from "./datum.js";
import { isBrankasError } from "./errors.js";
import {
  brankasPolicyScript,
  brankasValidators,
  type BrankasPolicyParams,
  DEFAULT_WALLET_TOKEN_NAME,
  APPLY_MARGIN_MS,
  DEVNET_PARAMS,
  findValidator,
  freezeGuardScript,
  hasBundledBlueprint,
  PREPROD_PARAMS,
  validateVaultParams,
  VAULT_SCRIPT_NAMES,
  type VaultConfig,
  vaultScripts,
} from "./scripts.js";

// Offline: parameter application and hashing are pure. The blueprint is
// bundled before tests run (npm "pretest"), so the blueprint cases run only
// once the on-chain component has been built.
const bundled = hasBundledBlueprint();

const PARAMS: BrankasPolicyParams = {
  wallet: { kind: "script", hash: "11".repeat(28) },
  walletTokenName: "22".repeat(28),
  guardPolicy: "33".repeat(28),
  guardToken: "73657474696e6773", // "settings"
  interval: 86_400_000n,
  maxInstant: 100_000_000n,
  delay: 3_600_000n,
  maxPending: 5n,
};

describe("Brankas scripts", () => {
  it.runIf(bundled)("finds both validators in the bundled blueprint", () => {
    const validators = brankasValidators();
    expect(validators?.brankasPolicy.length).toBeGreaterThan(0);
    expect(validators?.freezeGuard.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("applies brankas_policy parameters", () => {
    const script = brankasPolicyScript(PARAMS);
    expect(script.version).toBe("V3");
    expect(script.hash).toMatch(/^[0-9a-f]{56}$/);
    expect(script.hash).toBe(resolveScriptHash(script.code, "V3"));
    // Every parameter is part of the hash.
    expect(brankasPolicyScript({ ...PARAMS, maxPending: 6n }).hash).not.toBe(script.hash);
  });

  it.runIf(bundled)("applies freeze_guard parameters", () => {
    const script = freezeGuardScript(PARAMS);
    expect(script.hash).toBe(resolveScriptHash(script.code, "V3"));
    expect(script.hash).not.toBe(brankasPolicyScript(PARAMS).hash);
    expect(freezeGuardScript({ ...PARAMS, guardToken: "00" }).hash).not.toBe(script.hash);
  });

  // Expected hashes produced by Aiken v1.1.24 from ../blueprint/plutus.json for
  // the PARAMS above, applying each parameter as CBOR in on-chain order:
  //   aiken blueprint apply -i plutus.json -o step1.json \
  //     -m brankas/freeze_guard -v freeze_guard d87a9f581c<11 x28>ff
  //   ... then 581c<22 x28>, 581c<33 x28>, 4873657474696e6773
  //   (brankas_policy also 1a05265c00, 1a05f5e100, 1a0036ee80, 05)
  //   aiken blueprint hash -i step4.json -m brankas/freeze_guard -v freeze_guard
  // Recompute after any on-chain change (the blueprint changes the hash).
  it.runIf(bundled)("matches the hashes Aiken computes for the same parameters", () => {
    expect(freezeGuardScript(PARAMS).hash).toBe(
      "30519ef3162d6593908d3d96c6135fb76570a5b86b3b28f18cb09eb5",
    );
    expect(brankasPolicyScript(PARAMS).hash).toBe(
      "f3a9bbc31c1ef71c111161c7550dfd842d9b961df73a7e9f34f60adc",
    );
  });

  it("degrades gracefully without a blueprint", () => {
    expect(brankasValidators(null)).toBeNull();
    expect(() => brankasPolicyScript(PARAMS, null)).toThrow(/No blueprint/);
    expect(() => freezeGuardScript(PARAMS, null)).toThrow(/No blueprint/);
  });

  it("a blueprint without a Brankas validator is NO_BLUEPRINT", () => {
    let err: unknown;
    try {
      findValidator({ validators: [{ title: "other.other.spend", compiledCode: "00" }] }, "brankas_policy.withdraw");
    } catch (e) {
      err = e;
    }
    expect(isBrankasError(err, "NO_BLUEPRINT")).toBe(true);
  });
});

const CONFIG: VaultConfig = {
  networkId: 0,
  owner: "a1".repeat(28),
  guardian: "b2".repeat(28),
  seeds: {
    members: { txHash: "01".repeat(32), outputIndex: 0 },
    guard: { txHash: "01".repeat(32), outputIndex: 1 },
    wallet: { txHash: "01".repeat(32), outputIndex: 2 },
  },
  params: DEVNET_PARAMS,
};

describe("vault parameters (spec §4.5, §5.1, §7.4)", () => {
  it("accepts both presets", () => {
    expect(() => validateVaultParams(PREPROD_PARAMS)).not.toThrow();
    expect(() => validateVaultParams(DEVNET_PARAMS)).not.toThrow();
    expect(DEVNET_PARAMS.interval).toBe(300_000n);
    expect(DEVNET_PARAMS.delay).toBe(60_000n);
  });
  it.each([
    [{ interval: 0n }, /interval/],
    [{ maxInstant: -1n }, /maxInstant/],
    [{ delay: 0n }, /delay/],
    [{ maxPending: 0n }, /maxPending/],
    [{ maxPending: 9n }, /maxPending/],
    [{ maxFee: 0n }, /maxFee/],
    [{ proposeTtl: 40_000n, guardDelay: 20_000n }, /spec §7.4/],
  ])("rejects %o", (patch, msg) => {
    expect(() => validateVaultParams({ ...DEVNET_PARAMS, ...patch })).toThrow(msg);
  });
  it("accepts the edges: maxPending 8, maxInstant 0, ttl + guard + Apply margin just under delay", () => {
    expect(() =>
      validateVaultParams({ ...DEVNET_PARAMS, maxPending: 8n, maxInstant: 0n, proposeTtl: 60_000n - APPLY_MARGIN_MS - 1n }),
    ).not.toThrow();
  });
  it("brk_aud_16: leaves room for the Apply after propose_ttl + guard_delay", () => {
    expect(() => validateVaultParams({ ...DEVNET_PARAMS, proposeTtl: 20_000n, delay: 20_001n })).toThrow(/spec §7.4/);
    expect(() => validateVaultParams({ ...DEVNET_PARAMS, proposeTtl: 60_000n - APPLY_MARGIN_MS })).toThrow(/spec §7.4/);
  });
  it("brk_aud_06: a public-network Propose gets about six block intervals, devnet keeps 20 s", () => {
    expect(PREPROD_PARAMS.proposeTtl).toBeGreaterThanOrEqual(120_000n);
    expect(DEVNET_PARAMS.proposeTtl).toBe(20_000n);
  });
});

describe("vaultScripts (spec §4.1, §4.4)", () => {
  it.runIf(bundled)("derives all eight scripts in deploy order", () => {
    const v = vaultScripts(CONFIG);
    expect(Object.keys(v.scripts)).toEqual([...VAULT_SCRIPT_NAMES]);
    for (const name of VAULT_SCRIPT_NAMES) {
      const s = v.scripts[name];
      expect(s.hash).toBe(resolveScriptHash(s.code, "V3"));
    }
    expect(new Set(Object.values(v.scripts).map((s) => s.hash)).size).toBe(8);
    expect(v.walletTokenName).toBe(DEFAULT_WALLET_TOKEN_NAME);
    expect(v.walletAddress.startsWith("addr_test1")).toBe(true);
    expect(v.rewardAddresses.brankas_policy.startsWith("stake_test1")).toBe(true);
  });

  it.runIf(bundled)("wires the scripts to each other", () => {
    const v = vaultScripts(CONFIG);
    const wallet = { kind: "script" as const, hash: v.scripts.smart_wallet.hash };
    const shared = { wallet, walletTokenName: v.walletTokenName, guardPolicy: v.scripts.settings_guard.hash, guardToken: v.settingsTokenName };
    expect(freezeGuardScript(shared).hash).toBe(v.scripts.freeze_guard.hash);
    expect(
      brankasPolicyScript({ ...shared, interval: 300_000n, maxInstant: 50_000_000n, delay: 60_000n, maxPending: 5n }).hash,
    ).toBe(v.scripts.brankas_policy.hash);
    // The vault hash does not depend on the spender scripts (no cycle, spec §4.1).
    const other = vaultScripts({ ...CONFIG, params: { ...DEVNET_PARAMS, maxInstant: 1n } });
    expect(other.scripts.smart_wallet.hash).toBe(v.scripts.smart_wallet.hash);
    expect(other.scripts.brankas_policy.hash).not.toBe(v.scripts.brankas_policy.hash);
    // Members and Guard differ by seed and apply delay; the vault reads Members.
    expect(vaultScripts({ ...CONFIG, params: { ...DEVNET_PARAMS, recoveryDelay: 1n } }).scripts.smart_wallet.hash).not.toBe(
      v.scripts.smart_wallet.hash,
    );
  });

  it.runIf(bundled)("builds the initial datums of spec §4.4", () => {
    const v = vaultScripts(CONFIG);
    const s = v.scripts;
    expect(v.initialWalletDatum.spenders.map((e) => e.scriptHash)).toEqual([
      s.fee_cap.hash,
      s.asset_allow_list.hash,
      s.freeze_guard.hash,
      s.brankas_policy.hash,
    ]);
    expect(v.initialWalletDatum.depositors).toEqual([{ scriptHash: s.asset_deposit_allow_list.hash, data: 0 }]);
    expect(v.initialWalletDatum.spenders.slice(0, 3).every((e) => e.data === 0)).toBe(true);
    expect(brankasStateFromData(v.initialWalletDatum.spenders[3]!.data, 0)).toEqual(INITIAL_BRANKAS_STATE);
    expect(guardStateFromData(v.initialGuardValue)).toEqual({ frozen: false, cancelBefore: 0n });
    expect(serializeData(v.initialMembersValue, "Mesh")).toBe(
      serializeData({ alternative: 0, fields: [[CONFIG.owner], 1] }, "Mesh"),
    );
  });

  it("rejects bad keys and parameters before deriving", () => {
    expect(() => vaultScripts({ ...CONFIG, owner: "zz" })).toThrow(/28-byte/);
    // spec §13: the guardian is also the admin, which can Close the vault.
    expect(() => vaultScripts({ ...CONFIG, guardian: CONFIG.owner })).toThrow(/must differ/);
    expect(() => vaultScripts({ ...CONFIG, params: { ...DEVNET_PARAMS, maxPending: 9n } })).toThrow(/maxPending/);
  });
});
