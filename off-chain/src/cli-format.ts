import { BrankasError } from "./errors.js";
import type { Deployment } from "./deployment.js";
import { VAULT_SCRIPT_NAMES } from "./scripts.js";

// Pure helpers of the command line (cli.ts), kept apart so they can be tested
// without running the CLI.

/** Lovelace from "1500000" or "1.5ada" (no floating point). Throws AMOUNT_INVALID. */
export function parseAmount(text: string | undefined): bigint {
  const t = text ?? "";
  if (/^\d+$/.test(t)) return BigInt(t);
  const ada = /^(\d+)(?:\.(\d{1,6}))?ada$/i.exec(t);
  if (!ada) throw new BrankasError("AMOUNT_INVALID", `"${t}" is not lovelace or <n>ada`);
  return BigInt(ada[1]!) * 1_000_000n + BigInt((ada[2] ?? "").padEnd(6, "0"));
}

/** Markdown table of the deployment's addresses, policy ids and reference scripts. */
export function addressesTable(d: Deployment): string {
  const v = d.demoVault;
  const ref = (name: (typeof VAULT_SCRIPT_NAMES)[number]) => {
    const r = d.scripts[name].refScript;
    return r ? `\`${r.txHash}#${r.outputIndex}\`` : "";
  };
  const rows = VAULT_SCRIPT_NAMES.map((name) => {
    const s = d.scripts[name];
    return `| \`${name}\` | \`${s.hash}\` | \`${s.address ?? s.rewardAddress ?? ""}\` | ${ref(name)} |`;
  });
  return [
    `Network: ${d.network}. Vault: \`${v.walletAddress}\`, wallet policy \`${v.walletPolicyId}\`, ` +
      `token \`${v.walletTokenName}\`.`,
    "",
    "| Script | Hash (policy ID) | Address or reward address | Reference script UTxO |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
}
