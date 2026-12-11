import { resolveScriptHash } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  brankasPolicyScript,
  brankasValidators,
  type BrankasPolicyParams,
  freezeGuardScript,
  hasBundledBlueprint,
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

  it("degrades gracefully without a blueprint", () => {
    expect(brankasValidators(null)).toBeNull();
    expect(() => brankasPolicyScript(PARAMS, null)).toThrow(/No blueprint/);
    expect(() => freezeGuardScript(PARAMS, null)).toThrow(/No blueprint/);
  });
});
