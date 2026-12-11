import { type Data, resolveDataHash, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import { type SettingsDatum, settingsDatumToData, walletConfigToData, walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { type BrankasState, guardStateToData, type Pending, brankasStateToData, readSettingsDatum } from "./datum.js";
import { isBrankasError } from "./errors.js";
import { deploymentFromVault } from "./deployment.js";
import {
  deriveVaultView,
  entryStatus,
  getVault,
  periodEnd,
  type VaultRef,
  vaultRefOf,
  walletConfigFromData,
  withConsistentDatum,
} from "./read.js";
import { DEVNET_PARAMS, hasBundledBlueprint, vaultScripts } from "./scripts.js";

const P = DEVNET_PARAMS; // interval 300 000, max_instant 50 ADA, delay 60 000
const ADA = 1_000_000n;
const T0 = 1_700_000_100_000n; // a period start: multiple of 300 000
const END = T0 + 300_000n;
const POLICY = "ab".repeat(28);
const OWNER = "01".repeat(28);
const RECIPIENT = serializeAddressObj(
  { constructor: 0, fields: [{ constructor: 0, fields: [{ bytes: "aa".repeat(28) }] }, { constructor: 1, fields: [] }] } as Parameters<
    typeof serializeAddressObj
  >[0],
  0,
);
const VP = { params: P, brankasPolicyHash: POLICY, networkId: 0 as const };

const entry = (id: bigint, createdAt: bigint): Pending => ({
  id,
  recipient: RECIPIENT,
  amount: 75n * ADA,
  createdAt,
  releaseAfter: createdAt + P.delay,
});

const walletUtxo = (state: BrankasState, lovelace = 500n * ADA): UTxO => ({
  input: { txHash: "11".repeat(32), outputIndex: 0 },
  output: {
    address: RECIPIENT,
    amount: [
      { unit: "lovelace", quantity: lovelace.toString() },
      { unit: "cd".repeat(28) + "6272616e6b6173", quantity: "1" },
    ],
    plutusData: serializeData(
      walletDatumToData({
        spenders: [
          { scriptHash: "fe".repeat(28), data: 0 },
          { scriptHash: POLICY, data: brankasStateToData(state) },
        ],
        depositors: [{ scriptHash: "dd".repeat(28), data: 0 }],
      }),
      "Mesh",
    ),
  },
});

const guard = (frozen: boolean, cancelBefore: bigint, next: SettingsDatum["next"] = null, nextApply: number | null = null) =>
  ({ current: guardStateToData({ frozen, cancelBefore }), next, nextApply }) as SettingsDatum;
const members: SettingsDatum = { current: walletConfigToData({ members: [OWNER], threshold: 1 }), next: null, nextApply: null };

const state = (s: Partial<BrankasState>): BrankasState => ({ period: 0n, accSpend: 0n, pending: [], nextId: 0n, ...s });

describe("periodEnd (spec §5.2 G1, mirrors period.ak)", () => {
  it("is the next multiple of interval strictly after time", () => {
    expect(periodEnd(T0, P.interval)).toBe(END);
    expect(periodEnd(END - 1n, P.interval)).toBe(END);
    expect(periodEnd(END, P.interval)).toBe(END + P.interval);
  });
});

describe("deriveVaultView: balance and period", () => {
  it("reads the vault lovelace", () => {
    const v = deriveVaultView(walletUtxo(state({}), 123n * ADA), guard(false, 0n), members, VP, T0);
    expect(v.balance).toBe(123n * ADA);
    expect(v.walletUtxo).toEqual({ txHash: "11".repeat(32), outputIndex: 0 });
  });

  it("charges the stored period when now is inside it", () => {
    const v = deriveVaultView(walletUtxo(state({ period: END, accSpend: 20n * ADA })), guard(false, 0n), members, VP, T0 + 1000n);
    expect(v.period).toEqual({ end: END, msUntilEnd: 299_000n, used: 20n * ADA, remaining: 30n * ADA, maxInstant: 50n * ADA });
  });

  it("resets to 0 in a later period (G6 roll-over)", () => {
    const v = deriveVaultView(walletUtxo(state({ period: END, accSpend: 50n * ADA })), guard(false, 0n), members, VP, END);
    expect(v.period.end).toBe(END + P.interval);
    expect(v.period.used).toBe(0n);
    expect(v.period.remaining).toBe(50n * ADA);
  });

  it("a fresh vault (period 0) has the full cap", () => {
    const v = deriveVaultView(walletUtxo(state({})), guard(false, 0n), members, VP, T0);
    expect(v.period.used).toBe(0n);
    expect(v.period.remaining).toBe(P.maxInstant);
  });

  it("keeps a stored period ahead of now (clock skew) and never goes negative", () => {
    const v = deriveVaultView(
      walletUtxo(state({ period: END + P.interval, accSpend: 60n * ADA })),
      guard(false, 0n),
      members,
      VP,
      T0,
    );
    expect(v.period.end).toBe(END + P.interval);
    expect(v.period.used).toBe(60n * ADA);
    expect(v.period.remaining).toBe(0n);
  });

  it("accepts now as a number", () => {
    expect(deriveVaultView(walletUtxo(state({})), guard(false, 0n), members, VP, Number(T0)).now).toBe(T0);
  });
});

describe("deriveVaultView: queue status (spec §10)", () => {
  const pending = [entry(0n, T0), entry(1n, T0 + 30_000n), entry(2n, T0 + 50_000n)];
  const utxo = walletUtxo(state({ pending, nextId: 3n }));

  it("waiting before release_after, ready at it, order kept", () => {
    const v = deriveVaultView(utxo, guard(false, 0n), members, VP, T0 + 60_000n);
    expect(v.pending.map((e) => [e.id, e.status, e.msUntilRelease])).toEqual([
      [0n, "ready", 0n],
      [1n, "waiting", 30_000n],
      [2n, "waiting", 50_000n],
    ]);
    expect(v.nextId).toBe(3n);
  });

  it("cancelled when created_at < cancel_before, even after release", () => {
    const v = deriveVaultView(utxo, guard(false, T0 + 30_001n), members, VP, T0 + 200_000n);
    expect(v.pending.map((e) => e.status)).toEqual(["cancelled", "cancelled", "ready"]);
    expect(v.cancelBefore).toBe(T0 + 30_001n);
  });

  it("created_at == cancel_before is not cancelled (Execute (3) uses >=)", () => {
    expect(entryStatus(entry(0n, T0), T0, T0)).toBe("waiting");
    expect(entryStatus(entry(0n, T0), T0 + 1n, T0)).toBe("cancelled");
    expect(entryStatus(entry(0n, T0), 0n, T0 + P.delay - 1n)).toBe("waiting");
    expect(entryStatus(entry(0n, T0), 0n, T0 + P.delay)).toBe("ready");
  });

  it("status follows time while frozen", () => {
    const v = deriveVaultView(utxo, guard(true, 0n), members, VP, T0 + 60_000n);
    expect(v.frozen).toBe(true);
    expect(v.pending[0]!.status).toBe("ready");
  });
});

describe("deriveVaultView: settings", () => {
  it("shows current guard and members", () => {
    const v = deriveVaultView(walletUtxo(state({})), guard(false, 5n), members, VP, T0);
    expect(v.guard).toEqual({ current: { frozen: false, cancelBefore: 5n }, proposal: null });
    expect(v.members).toEqual({ current: { members: [OWNER], threshold: 1 }, proposal: null });
  });

  it("shows a pending guard proposal with its apply time", () => {
    const next = guardStateToData({ frozen: true, cancelBefore: 5n });
    const g = guard(false, 5n, next, Number(T0 + 20_000n));
    const before = deriveVaultView(walletUtxo(state({})), g, members, VP, T0);
    expect(before.guard.proposal).toEqual({
      value: { frozen: true, cancelBefore: 5n },
      raw: next,
      applyAfter: T0 + 20_000n,
      msUntilApply: 20_000n,
      applicable: false,
    });
    expect(before.frozen).toBe(false); // a proposal changes nothing until Apply
    const after = deriveVaultView(walletUtxo(state({})), g, members, VP, T0 + 20_000n);
    expect(after.guard.proposal?.applicable).toBe(true);
    expect(after.guard.proposal?.msUntilApply).toBe(0n);
  });

  it("shows a pending members rotation (spec §7.5)", () => {
    const newOwner = "02".repeat(28);
    const m: SettingsDatum = {
      ...members,
      next: walletConfigToData({ members: [newOwner], threshold: 1 }),
      nextApply: Number(T0 + P.recoveryDelay),
    };
    const v = deriveVaultView(walletUtxo(state({})), guard(false, 0n), m, VP, T0);
    expect(v.members.proposal?.value).toEqual({ members: [newOwner], threshold: 1 });
    expect(v.members.proposal?.msUntilApply).toBe(P.recoveryDelay);
  });

  it("a malformed guard value reads as frozen (fails closed, spec §7.1)", () => {
    const g: SettingsDatum = { current: 7n, next: 8n, nextApply: 0 };
    const v = deriveVaultView(walletUtxo(state({ pending: [entry(0n, T0)] })), g, members, VP, T0);
    expect(v.guard.current).toBeNull();
    expect(v.guard.proposal?.value).toBeNull();
    expect(v.frozen).toBe(true);
  });

  it("walletConfigFromData rejects bad shapes", () => {
    const bad: Data[] = [7n, { alternative: 0, fields: [["00"], 1n] }, { alternative: 1, fields: [[], 1n] }];
    for (const d of bad) expect(() => walletConfigFromData(d)).toThrow(/WalletConfig/);
  });

  it("a malformed vault datum throws DATUM_INVALID", () => {
    const u = walletUtxo(state({}));
    u.output.plutusData = serializeData(7n, "Mesh");
    try {
      deriveVaultView(u, guard(false, 0n), members, VP, T0);
      expect.unreachable();
    } catch (e) {
      expect(isBrankasError(e, "DATUM_INVALID")).toBe(true);
    }
  });
});

describe("getVault", () => {
  const ref: VaultRef = {
    networkId: 0,
    walletAddress: "addr_wallet",
    walletPolicyId: "cd".repeat(28),
    walletTokenName: "6272616e6b6173",
    guardAddress: "addr_guard",
    guardSettingsPolicyId: "e1".repeat(28),
    membersAddress: "addr_members",
    membersSettingsPolicyId: "e2".repeat(28),
    settingsTokenName: "73657474696e6773",
    brankasPolicyHash: POLICY,
    params: P,
  };
  const settingsUtxo = (policy: string, d: SettingsDatum): UTxO => ({
    input: { txHash: "22".repeat(32), outputIndex: 1 },
    output: {
      address: "x",
      amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: policy + ref.settingsTokenName, quantity: "1" }],
      plutusData: serializeData(settingsDatumToData(d), "Mesh"),
    },
  });
  const chain: Record<string, UTxO[]> = {
    addr_wallet: [walletUtxo(state({ period: END, accSpend: 10n * ADA }))],
    addr_guard: [settingsUtxo(ref.guardSettingsPolicyId, guard(false, 0n))],
    addr_members: [settingsUtxo(ref.membersSettingsPolicyId, members)],
  };
  const provider = {
    fetchAddressUTxOs: async (address: string, asset?: string) =>
      (chain[address] ?? []).filter((u) => !asset || u.output.amount.some((a) => a.unit === asset)),
  };

  it("fetches the three NFT UTxOs and derives the view", async () => {
    const v = await getVault(provider, ref, T0);
    expect(v.period.used).toBe(10n * ADA);
    expect(v.frozen).toBe(false);
    expect(v.members.current?.members).toEqual([OWNER]);
    expect(readSettingsDatum(chain.addr_guard![0]!).nextApply).toBeNull();
  });

  it.skipIf(!hasBundledBlueprint())("vaultRefOf maps a deployment to the derived addresses and params", () => {
    const vault = vaultScripts({
      networkId: 0,
      owner: OWNER,
      guardian: "b2".repeat(28),
      seeds: {
        members: { txHash: "01".repeat(32), outputIndex: 0 },
        guard: { txHash: "01".repeat(32), outputIndex: 1 },
        wallet: { txHash: "02".repeat(32), outputIndex: 0 },
      },
      params: P,
    });
    const r = vaultRefOf(deploymentFromVault({ network: "devnet", vault, blueprintHash: "00" }));
    expect(r).toEqual({
      networkId: 0,
      walletAddress: vault.walletAddress,
      walletPolicyId: vault.scripts.smart_wallet.hash,
      walletTokenName: vault.walletTokenName,
      guardAddress: vault.guardAddress,
      guardSettingsPolicyId: vault.scripts.settings_guard.hash,
      membersAddress: vault.membersAddress,
      membersSettingsPolicyId: vault.scripts.settings_members.hash,
      settingsTokenName: vault.settingsTokenName,
      brankasPolicyHash: vault.scripts.brankas_policy.hash,
      params: P,
    });
  });

  it("throws UTXO_NOT_FOUND when the vault NFT is missing", async () => {
    await expect(getVault(provider, { ...ref, walletPolicyId: "00".repeat(28) }, T0)).rejects.toSatisfy((e) =>
      isBrankasError(e, "UTXO_NOT_FOUND"),
    );
  });
});

describe("withConsistentDatum", () => {
  const datum = serializeData(brankasStateToData({ period: 0n, accSpend: 0n, pending: [], nextId: 0n }), "Mesh");
  const at = (dataHash?: string): UTxO => ({
    input: { txHash: "c".repeat(64), outputIndex: 0 },
    output: { address: RECIPIENT, amount: [{ unit: "lovelace", quantity: "2000000" }], plutusData: datum, ...(dataHash && { dataHash }) },
  });

  it("drops a dataHash that is not the hash of the inline datum (Yaci Store)", () => {
    expect(withConsistentDatum(at("00".repeat(32))).output).not.toHaveProperty("dataHash");
    expect(withConsistentDatum(at("00".repeat(32))).output.plutusData).toBe(datum);
  });

  it("keeps a matching dataHash and a UTxO without one", () => {
    const hash = resolveDataHash(datum, "CBOR");
    expect(withConsistentDatum(at(hash)).output.dataHash).toBe(hash);
    expect(withConsistentDatum(at())).toEqual(at());
  });
});
