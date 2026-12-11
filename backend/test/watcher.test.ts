import type { PendingView, VaultView } from "@brankas/off-chain";
import { describe, expect, it } from "vitest";
import { alertFor, formatAda, shortAddress } from "../src/alerts.js";
import { openRepo } from "../src/db.js";
import { reviveJson, storeJson, toApiJson } from "../src/json.js";
import { watchOnce } from "../src/watcher.js";
import { deployment } from "./fixtures.js";

const ATTACKER = "addr_test1vzattackerattackerattackerattackerattackerattackerx9";
const TREASURY = "addr_test1vztreasurytreasurytreasurytreasurytreasurytreasury01";

const entry = (id: bigint, recipient: string, over: Partial<PendingView> = {}): PendingView => ({
  id,
  recipient,
  amount: 500_000_000n,
  createdAt: 1_000n,
  releaseAfter: 601_000n,
  status: "waiting",
  msUntilRelease: 500_000n,
  ...over,
});

const view = (over: Partial<VaultView> = {}): VaultView =>
  ({
    balance: 1_000_000_000n,
    frozen: false,
    cancelBefore: 0n,
    pending: [],
    charged: { period: 3_600_000n, accSpend: 0n },
    period: { maxInstant: 50_000_000n },
    params: { delay: 600_000n },
    ...over,
  }) as VaultView;

const DEPLOYMENT = JSON.stringify(deployment());

function repoWithVault() {
  const repo = openRepo(":memory:");
  repo.upsertVault({ id: "v1", label: "Kas", walletAddress: "addr", deploymentJson: DEPLOYMENT }, 0);
  return repo;
}

describe("alert rules (design doc 'Aturan alert')", () => {
  it("formats ADA from lovelace without floats", () => {
    expect(formatAda(500_000_000n)).toBe("500");
    expect(formatAda(1_500_000n)).toBe("1,5");
    expect(formatAda(1n)).toBe("0,000001");
    expect(formatAda(12_345_000_000n)).toBe("12.345");
  });

  it("shortens long addresses", () => {
    expect(shortAddress(ATTACKER)).toBe("addr_test1vz...erx9");
  });

  it("queue to an unknown recipient is critical, to a known one is info", () => {
    const unknown = alertFor({ type: "entry_queued", entry: entry(0n, ATTACKER), knownRecipient: false }, new Map());
    expect(unknown?.severity).toBe("critical");
    expect(unknown?.message).toMatch(/^500 ADA diajukan ke addr_test1vz\.\.\.erx9 \(tidak dikenal\), cair /);
    const known = alertFor(
      { type: "entry_queued", entry: entry(1n, TREASURY), knownRecipient: true },
      new Map([[TREASURY, "Bendahara"]]),
    );
    expect(known).toEqual({ kind: "entry_queued", severity: "info", entryId: 1, message: "500 ADA diajukan ke Bendahara" });
  });

  it("near release, cap, executed, freeze and cancel messages", () => {
    const m = new Map<string, string>();
    expect(alertFor({ type: "entry_near_release_unknown", entry: entry(0n, ATTACKER, { msUntilRelease: 90_000n }) }, m)?.message).toMatch(
      /^Sisa 2 menit/,
    );
    expect(alertFor({ type: "cap_warning", used: 42_000_000n, maxInstant: 50_000_000n, periodEnd: 1n }, m)).toMatchObject({
      severity: "warning",
      message: "42 dari 50 ADA terpakai di periode ini",
    });
    expect(alertFor({ type: "entry_executed", entry: entry(0n, TREASURY) }, new Map([[TREASURY, "Bendahara"]]))?.message).toBe(
      "500 ADA dicairkan ke Bendahara",
    );
    expect(alertFor({ type: "frozen" }, m)?.message).toBe("Vault dibekukan oleh guardian");
    expect(alertFor({ type: "cancel_before_raised", from: 0n, to: 5n, count: 2 }, m)?.message).toBe("2 entri dibatalkan");
    expect(alertFor({ type: "entry_cancelled", entry: entry(0n, ATTACKER) }, m)).toBeNull();
  });
});

describe("json", () => {
  it("API json turns bigints into strings; snapshots revive them exactly", () => {
    expect(toApiJson({ a: 2n ** 70n })).toEqual({ a: "1180591620717411303424" });
    const v = { a: 5n, b: ["7n", 9n], c: "addr_test1qn" };
    expect(reviveJson(storeJson(v))).toEqual({ a: 5n, b: [7n, 9n], c: "addr_test1qn" });
  });
});

describe("watcher", () => {
  it("first pass is a baseline, then a queue to an unknown address raises a critical alert", async () => {
    const repo = repoWithVault();
    const states = [view(), view({ pending: [entry(0n, ATTACKER)] })];
    let i = 0;
    const read = async () => states[Math.min(i++, states.length - 1)]!;
    const log = () => {};
    expect(await watchOnce(repo, read, 1, log)).toBe(0);
    expect(await watchOnce(repo, read, 2, log)).toBe(1);
    expect(repo.alerts("v1")[0]).toMatchObject({ severity: "critical", kind: "entry_queued", entryId: 0 });
    // No repeat on the same state.
    expect(await watchOnce(repo, read, 3, log)).toBe(0);
  });

  it("allowlisted recipients alert as info", async () => {
    const repo = repoWithVault();
    repo.setAllowlist("v1", [{ address: TREASURY, label: "Bendahara" }]);
    const states = [view(), view({ pending: [entry(0n, TREASURY)] })];
    let i = 0;
    await watchOnce(repo, async () => states[i++]!, 1, () => {});
    await watchOnce(repo, async () => states[i++]!, 2, () => {});
    expect(repo.alerts("v1")[0]).toMatchObject({ severity: "info", message: "500 ADA diajukan ke Bendahara" });
  });

  it("a failing vault is logged and does not stop the others", async () => {
    const repo = repoWithVault();
    repo.upsertVault({ id: "v2", label: "B", walletAddress: "addr", deploymentJson: "not json" }, 0);
    const warnings: string[] = [];
    await watchOnce(repo, async () => view(), 1, (_l, msg) => warnings.push(msg));
    expect(warnings).toEqual(["watcher: vault read failed"]);
    expect(repo.snapshot("v1")).not.toBeNull();
  });
});
