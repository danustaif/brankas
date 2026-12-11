import { describe, expect, it } from "vitest";

import { addressesTable, parseAmount } from "./cli-format.js";
import type { Deployment } from "./deployment.js";
import { isBrankasError } from "./errors.js";
import { VAULT_SCRIPT_NAMES } from "./scripts.js";

describe("parseAmount", () => {
  it("reads lovelace and ADA without floating point", () => {
    expect(parseAmount("1500000")).toBe(1_500_000n);
    expect(parseAmount("1.5ada")).toBe(1_500_000n);
    expect(parseAmount("40ADA")).toBe(40_000_000n);
    expect(parseAmount("0.000001ada")).toBe(1n);
  });

  it("refuses anything else with AMOUNT_INVALID", () => {
    for (const bad of ["1.1234567ada", ".5ada", "", undefined, "1.5", "-1", "1e6", "1 ada"]) {
      let err: unknown;
      try {
        parseAmount(bad);
      } catch (e) {
        err = e;
      }
      expect(isBrankasError(err, "AMOUNT_INVALID"), String(bad)).toBe(true);
    }
  });
});

describe("addressesTable", () => {
  it("lists every script with its address or reward address and reference UTxO", () => {
    const scripts = Object.fromEntries(
      VAULT_SCRIPT_NAMES.map((n, i) => [
        n,
        { hash: String(i).repeat(56), ...(i < 3 ? { address: `addr_${n}` } : { rewardAddress: `stake_${n}` }) },
      ]),
    ) as Deployment["scripts"];
    scripts.brankas_policy.refScript = { txHash: "ab".repeat(32), outputIndex: 2 };
    const d = {
      network: "devnet",
      scripts,
      demoVault: { walletAddress: "addr_vault", walletPolicyId: "2".repeat(56), walletTokenName: "6272616e6b6173" },
    } as unknown as Deployment;
    const lines = addressesTable(d).split("\n");
    expect(lines[0]).toBe(`Network: devnet. Vault: \`addr_vault\`, wallet policy \`${"2".repeat(56)}\`, token \`6272616e6b6173\`.`);
    expect(lines).toHaveLength(4 + VAULT_SCRIPT_NAMES.length);
    expect(lines).toContain(`| \`settings_members\` | \`${"0".repeat(56)}\` | \`addr_settings_members\` |  |`);
    expect(lines).toContain(`| \`brankas_policy\` | \`${"7".repeat(56)}\` | \`stake_brankas_policy\` | \`${"ab".repeat(32)}#2\` |`);
  });
});
