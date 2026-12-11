import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type Data,
  deserializeAddress,
  MeshWallet,
  type PartEntry,
  serializeData,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { proposeParts, settingsDatumToData, walletConfigToData, walletDatumToData } from "@contracts-library/meshjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type BrankasState,
  brankasStateOf,
  type GuardState,
  guardStateToData,
  readSettingsDatum,
  readWalletDatum,
  withBrankasState,
} from "./datum.js";
import { type BrankasErrorCode, isBrankasError } from "./errors.js";
import { fetchNftUtxo, getVault, type VaultView } from "./read.js";
import {
  blueprintHash,
  deploymentFromVault,
  parseDeployment,
  resolveNetwork,
  vaultConfigOf,
  waitForInputsSpent,
} from "./node.js";
import { bundledBlueprint, DEVNET_PARAMS, hasBundledBlueprint, type VaultParams, vaultScripts } from "./scripts.js";
import {
  cancelAll,
  CLOCK_SKEW_MS,
  deployVault,
  deposit,
  executeWithdrawal,
  executeWithdrawalParts,
  fetchVaultUtxos,
  freeze,
  periodEnd,
  prune,
  pruneParts,
  queueWithdrawal,
  queueWithdrawalParts,
  rotateMembers,
  settingsUnit,
  spendInstant,
  spendInstantParts,
  spendRange,
  submitParts,
  type TxContext,
  unfreeze,
  type VaultContext,
  type VaultSpendParams,
} from "./tx/index.js";

// End-to-end test of the spec §14 devnet scenario (design doc "Skenario
// devnet", steps 1 to 7) against a real local devnet (Yaci DevKit). Gated so
// it runs ONLY when a devnet is available and the on-chain blueprint has been
// built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file
// ends in `.test.ts`, so it is excluded from the library build (tsconfig).
//
// Every rejection is asserted twice: off-chain (the builder's pre-check throws
// a BrankasError with a stable code) and on-chain (the same action built with
// the pre-check bypassed, by handing the builder a forged view of the chain,
// must be refused by the scripts when evaluated or submitted).

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure, but only
// once a devnet is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Brankas on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const ADA = 1_000_000n;
const STEP_TIMEOUT = 600_000;

// spec §4.5 devnet parameters, except `recovery_delay`: 60 s instead of
// 600 s so the member rotation of step 7 completes in about a minute and a half.
const PARAMS: VaultParams = { ...DEVNET_PARAMS, recoveryDelay: 60_000n };
/** Queue validity window: `created_at` is its upper bound (spec §5.4), so a short one releases sooner. */
const QUEUE_TTL_MS = 20_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Account {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
}

/** A fresh wallet funded by the devnet faucet (amounts in ADA). */
async function fundedAccount(provider: YaciProvider, topups: string[]): Promise<Account> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const ada of topups) {
    // The faucet sometimes answers 500 under load; retry briefly.
    for (let attempt = 1; ; attempt++) {
      try {
        await provider.addressTopup(address, ada);
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        await wait(1500 * attempt);
      }
    }
  }
  for (let i = 0; (await provider.fetchAddressUTxOs(address)).length < topups.length; i++) {
    if (i > 60) throw new Error(`faucet funds never reached ${address}`);
    await wait(1000);
  }
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

async function lovelaceAt(provider: YaciProvider, address: string): Promise<bigint> {
  let sum = 0n;
  for (const u of await provider.fetchAddressUTxOs(address)) {
    sum += BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  }
  return sum;
}

/** The rejection of `attempt`, or null when it resolved. */
const rejectionOf = (attempt: Promise<unknown>): Promise<unknown> => attempt.then(() => null, (e: unknown) => e);

function errorText(e: unknown): string {
  if (e instanceof Error) return `${e.message}${e.cause === undefined ? "" : ` (cause: ${errorText(e.cause)})`}`;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** `output.plutusData` replaced by `data`: what a forged chain read returns. */
function withDatum(utxo: UTxO, data: Data): UTxO {
  const output = { ...utxo.output, plutusData: serializeData(data, "Mesh") };
  delete output.dataHash;
  return { input: utxo.input, output };
}

(canRun ? describe : describe.skip)("Brankas on a Yaci devnet (spec §14 scenario)", () => {
  let provider: YaciProvider;
  let builder: TxBuilder;
  let owner: Account;
  let guardian: Account;
  let attacker: Account;
  let newOwner: Account;
  let alice: Account; // "A"
  let bob: Account; // "B"
  let vaultCtx: VaultContext;
  let ownerCtx: TxContext;
  let guardianCtx: TxContext;
  let view: () => Promise<VaultView>;

  /** One row per submitted tx (label, size, fee, ex-units) and per rejection. */
  const logLines: string[] = [];
  const contextOf = (account: Account): TxContext => ({
    builder,
    fetcher: provider,
    wallet: account.wallet,
    // By inputs, not by hash: see waitForInputsSpent.
    confirm: (_txHash, built) => waitForInputsSpent(provider, built.inputs),
    log: (line) => {
      logLines.push(line);
      console.log(line);
    },
  });

  /** Throws unless `attempt` fails with a BrankasError `code` (the off-chain pre-check). */
  async function rejectedOffChain(attempt: Promise<unknown>, code: BrankasErrorCode): Promise<void> {
    const err = await rejectionOf(attempt);
    expect(isBrankasError(err, code), `expected ${code}, got ${errorText(err)}`).toBe(true);
  }

  /**
   * Throws unless `attempt` (built with the pre-check bypassed) is refused by
   * the scripts: by the evaluator at build time or by the node at submit. A
   * BrankasError would mean the pre-check still caught it.
   */
  async function rejectedOnChain(label: string, attempt: Promise<unknown>): Promise<void> {
    const err = await rejectionOf(attempt);
    expect(err, `${label} must be rejected`).not.toBeNull();
    expect(isBrankasError(err), `${label}: pre-check not bypassed: ${errorText(err)}`).toBe(false);
    // The evaluator running the real scripts at build time, or the node's
    // phase-2 validation at submit (Mesh reports the node's refusal as REJECTED).
    expect(errorText(err)).toMatch(/script evaluation failed|ledger refused the transaction/);
    const line = `[reject] ${label}: ${errorText(err).replace(/\s+/g, " ").slice(0, 300)}`;
    logLines.push(line);
    console.log(line);
  }

  /**
   * A vault Spend from the parts of `make`, with the chain view forged so the
   * builder's pre-check passes where the scripts must not.
   */
  async function bypassSpend(
    label: string,
    make: (p: VaultSpendParams) => PartEntry[],
    forge: {
      ctx?: VaultContext;
      wallet?: (u: UTxO) => UTxO;
      guard?: (u: UTxO) => UTxO;
      members?: (u: UTxO) => UTxO;
      /** Who builds, pays and signs; default the owner. */
      as?: TxContext;
      /** Start the range here once passed, as executeWithdrawal does (release_after). */
      notBefore?: bigint;
    } = {},
  ): Promise<void> {
    const ctx = forge.ctx ?? vaultCtx;
    const notBefore = forge.notBefore === undefined ? undefined : Number(forge.notBefore);
    const range = await spendRange(builder.network, PARAMS.interval, {}, notBefore);
    const utxos = await fetchVaultUtxos(provider, vaultCtx);
    const parts = make({
      ...ctx,
      walletUtxo: forge.wallet ? forge.wallet(utxos.walletUtxo) : utxos.walletUtxo,
      membersUtxo: forge.members ? forge.members(utxos.membersUtxo) : utxos.membersUtxo,
      guardUtxo: forge.guard ? forge.guard(utxos.guardUtxo) : utxos.guardUtxo,
      network: builder.network,
      validFrom: range.from,
      validUntil: range.until,
    });
    await rejectedOnChain(label, submitParts(forge.as ?? ownerCtx, `${label} (bypass)`, parts, { feeCap: PARAMS.maxFee }));
  }

  /** The guard UTxO as if Settings Guard held `g`. */
  const forgedGuard = (g: GuardState) => (u: UTxO) =>
    withDatum(u, settingsDatumToData({ ...readSettingsDatum(u), current: guardStateToData(g) }));

  /** The vault UTxO as if its brankas_policy state were `edit(state)`. */
  const forgedState = (edit: (s: BrankasState) => BrankasState) => (u: UTxO) => {
    const hash = vaultCtx.vault.scripts.brankas_policy.hash;
    const datum = readWalletDatum(u);
    return withDatum(u, walletDatumToData(withBrankasState(datum, hash, edit(brankasStateOf(datum, hash, 0)))));
  };

  /** Wait until at least `ms` remain in the current period (spec §5.2 G1). */
  async function roomInPeriod(ms: number): Promise<void> {
    const now = Date.now();
    const end = Number(periodEnd(BigInt(now), PARAMS.interval));
    if (end - now < ms) await wait(end - now + CLOCK_SKEW_MS + 1000);
  }

  /**
   * Wait until `releaseAfter` has passed (with 2 s for the node to reach it):
   * Execute then starts its range at `releaseAfter` (spendLowerBound).
   */
  async function untilReleased(releaseAfter: bigint): Promise<void> {
    await wait(Math.max(0, Number(releaseAfter) + 2000 - Date.now()));
  }

  /** The members UTxO as if Settings Members held `members` (threshold 1). */
  const forgedMembers = (members: string[]) => (u: UTxO) =>
    withDatum(u, settingsDatumToData({ ...readSettingsDatum(u), current: walletConfigToData({ members, threshold: 1 }) }));

  beforeAll(async () => {
    provider = new YaciProvider(indexerUrl, adminUrl);
    const network = await resolveNetwork(
      { network: "preview", networkId: 0, providerName: "yaci", provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [], devnet: true },
      provider,
    );
    builder = new TxBuilder({ network, provider });
    // Sequential: the faucet serialises its transactions anyway.
    owner = await fundedAccount(provider, ["10", "5000", "5000"]);
    guardian = await fundedAccount(provider, ["10", "1000"]);
    attacker = await fundedAccount(provider, ["10", "100"]);
    newOwner = await fundedAccount(provider, ["10", "100"]);
    alice = await fundedAccount(provider, ["10"]);
    bob = await fundedAccount(provider, ["10"]);
    ownerCtx = contextOf(owner);
    guardianCtx = contextOf(guardian);
  }, STEP_TIMEOUT);

  afterAll(() => {
    // The per-action size and execution-unit report (spec §4.6).
    const rows = logLines
      .map((l) => /^\[brankas\] (.+): (\d+) bytes, fee (\d+), ex (\d+)\/(\d+)/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => `| ${m[1]} | ${m[2]} | ${m[3]} | ${m[4]} | ${m[5]} |`);
    console.log(["| tx | bytes | fee | mem | steps |", "|---|---|---|---|---|", ...rows].join("\n"));
  });

  it("1. deploys a vault through reference scripts and takes a 1 000 ADA deposit", async () => {
    const deployed = await deployVault(guardianCtx, { networkId: 0, owner: owner.keyHash, params: PARAMS });
    vaultCtx = { vault: deployed.vault, refs: deployed.refs };
    expect(Object.keys(deployed.refs).sort()).toEqual(Object.keys(deployed.vault.scripts).sort());

    // The deployment record rebuilds the same scripts (what the CLI relies on).
    const record = parseDeployment(
      JSON.parse(
        JSON.stringify(
          deploymentFromVault({
            network: "devnet",
            vault: deployed.vault,
            blueprintHash: blueprintHash(bundledBlueprint!),
            refScripts: deployed.refs,
            txs: deployed.txs,
          }),
        ),
      ),
    );
    const rebuilt = vaultScripts(vaultConfigOf(record));
    expect(rebuilt.walletAddress).toBe(deployed.vault.walletAddress);
    expect(rebuilt.scripts.brankas_policy.hash).toBe(deployed.vault.scripts.brankas_policy.hash);
    view = () => getVault(provider, record);

    const before = (await view()).balance;
    await deposit(ownerCtx, vaultCtx, 1_000n * ADA);
    const v = await view();
    expect(v.balance - before).toBe(1_000n * ADA);
    expect(v.frozen).toBe(false);
    expect(v.pending).toEqual([]);
  }, STEP_TIMEOUT);

  it("2. Instant 40 ADA passes; a further 20 ADA in the period is over max_instant (B1, ADV-02)", async () => {
    await roomInPeriod(150_000);
    await spendInstant(ownerCtx, vaultCtx, { recipient: alice.address, amount: 40n * ADA });
    expect((await view()).period.used).toBe(40n * ADA);

    await rejectedOffChain(
      spendInstant(ownerCtx, vaultCtx, { recipient: alice.address, amount: 20n * ADA }),
      "PERIOD_CAP_EXCEEDED",
    );
    // Bypass: the builder believes the cap is 1 000 ADA and writes the honest
    // next state (acc_spend 60 ADA); only brankas_policy's G6 objects.
    const vault = vaultCtx.vault;
    const lax: VaultContext = {
      ...vaultCtx,
      vault: { ...vault, config: { ...vault.config, params: { ...PARAMS, maxInstant: 1_000n * ADA } } },
    };
    await bypassSpend(
      "instant over cap",
      (p) => spendInstantParts({ ...p, recipient: alice.address, amount: 20n * ADA }),
      { ctx: lax },
    );
    expect((await view()).period.used).toBe(40n * ADA);
  }, STEP_TIMEOUT);

  let releaseA = 0n;

  it("3. Queue 500 ADA to A; Execute before the delay is rejected (B2, ADV-05)", async () => {
    await queueWithdrawal(ownerCtx, vaultCtx, { recipient: alice.address, amount: 500n * ADA, ttlMs: QUEUE_TTL_MS });
    const v = await view();
    expect(v.pending).toHaveLength(1);
    const entry = v.pending[0]!;
    expect(entry).toMatchObject({ id: 0n, recipient: alice.address, amount: 500n * ADA, status: "waiting" });
    expect(entry.releaseAfter - entry.createdAt).toBe(PARAMS.delay);
    releaseA = entry.releaseAfter;

    await rejectedOffChain(executeWithdrawal(ownerCtx, vaultCtx, { id: 0n }), "NOT_RELEASED");
    // Bypass: the builder reads the entry as already released.
    await bypassSpend("execute before release", (p) => executeWithdrawalParts({ ...p, id: 0n }), {
      wallet: forgedState((s) => ({ ...s, pending: s.pending.map((e) => ({ ...e, releaseAfter: 0n })) })),
    });
  }, STEP_TIMEOUT);

  it("4. after the delay Execute pays A exactly 500 ADA", async () => {
    await untilReleased(releaseA);
    const aBefore = await lovelaceAt(provider, alice.address);
    const vBefore = (await view()).balance;
    await executeWithdrawal(ownerCtx, vaultCtx, { id: 0n });
    expect((await lovelaceAt(provider, alice.address)) - aBefore).toBe(500n * ADA);
    const v = await view();
    expect(vBefore - v.balance).toBe(500n * ADA);
    expect(v.pending).toEqual([]);
  }, STEP_TIMEOUT);

  it("5. guardian cancels a queued 300 ADA to B; Execute is rejected (B4, ADV-07); Prune clears it", async () => {
    // The leaked owner key queues a withdrawal to the attacker's address B.
    await queueWithdrawal(ownerCtx, vaultCtx, { recipient: bob.address, amount: 300n * ADA, ttlMs: QUEUE_TTL_MS });
    const queued = (await view()).pending.find((e) => e.recipient === bob.address);
    expect(queued?.status).toBe("waiting");

    await cancelAll(guardianCtx, vaultCtx);
    const v = await view();
    expect(v.cancelBefore).toBeGreaterThan(queued!.createdAt);
    expect(v.pending.find((e) => e.id === queued!.id)?.status).toBe("cancelled");

    // Past release_after, so cancellation is the only obstacle.
    await untilReleased(queued!.releaseAfter);
    await rejectedOffChain(executeWithdrawal(ownerCtx, vaultCtx, { id: queued!.id }), "ENTRY_CANCELLED");
    // Bypass: the builder reads Settings Guard with cancel_before 0.
    await bypassSpend("execute after cancel", (p) => executeWithdrawalParts({ ...p, id: queued!.id }), {
      guard: forgedGuard({ frozen: false, cancelBefore: 0n }),
      notBefore: queued!.releaseAfter,
    });

    const bBefore = await lovelaceAt(provider, bob.address);
    await prune(ownerCtx, vaultCtx);
    expect((await view()).pending).toEqual([]);
    expect(await lovelaceAt(provider, bob.address)).toBe(bBefore);
  }, STEP_TIMEOUT);

  it("6. while frozen every Spend is rejected (B5, ADV-08); after Unfreeze Instant 1 ADA passes", async () => {
    await freeze(guardianCtx, vaultCtx);
    expect((await view()).frozen).toBe(true);

    const instant = { recipient: alice.address, amount: 1n * ADA };
    await rejectedOffChain(spendInstant(ownerCtx, vaultCtx, instant), "VAULT_FROZEN");
    await rejectedOffChain(queueWithdrawal(ownerCtx, vaultCtx, instant), "VAULT_FROZEN");
    await rejectedOffChain(prune(ownerCtx, vaultCtx), "VAULT_FROZEN");
    // Bypass: the builder reads Settings Guard as not frozen.
    const thawed = forgedGuard({ frozen: false, cancelBefore: (await view()).cancelBefore });
    await bypassSpend("instant while frozen", (p) => spendInstantParts({ ...p, ...instant }), { guard: thawed });
    await bypassSpend("queue while frozen", (p) => queueWithdrawalParts({ ...p, ...instant }), { guard: thawed });
    await bypassSpend("prune while frozen", (p) => pruneParts(p), { guard: thawed });

    // B10: only the guardian changes GuardState. The owner proposing an
    // Unfreeze under its own key is refused by the settings script.
    const guardUtxo = await fetchNftUtxo(provider, vaultCtx.vault.guardAddress, settingsUnit(vaultCtx, "settings_guard"));
    await rejectedOnChain(
      "owner propose on Settings Guard",
      submitParts(
        ownerCtx,
        "owner propose (bypass)",
        proposeParts({
          script: vaultCtx.vault.scripts.settings_guard,
          settingsUtxo: guardUtxo,
          datum: readSettingsDatum(guardUtxo),
          newValue: guardStateToData({ frozen: false, cancelBefore: (await view()).cancelBefore }),
          validFrom: Date.now() - CLOCK_SKEW_MS,
          proposeAuth: { kind: "key", hash: owner.keyHash },
          applyDelay: Number(PARAMS.guardDelay),
          ttlMs: Number(PARAMS.proposeTtl),
        }),
      ),
    );

    await unfreeze(guardianCtx, vaultCtx);
    expect((await view()).frozen).toBe(false);
    const aBefore = await lovelaceAt(provider, alice.address);
    await spendInstant(ownerCtx, vaultCtx, instant);
    expect((await lovelaceAt(provider, alice.address)) - aBefore).toBe(1n * ADA);
  }, STEP_TIMEOUT);

  it("7. guardian rotates members; the old key is rejected, the new key spends (spec §7.5)", async () => {
    await rotateMembers(guardianCtx, vaultCtx, { members: [newOwner.keyHash], threshold: 1 });
    expect((await view()).members.current?.members).toEqual([newOwner.keyHash]);

    // The builder signs with the members Settings Members holds now, so the
    // old key's wallet cannot provide the signature it asks for.
    const instant = { recipient: alice.address, amount: 1n * ADA };
    await rejectedOffChain(spendInstant(ownerCtx, vaultCtx, instant), "SIGNER_MISSING");
    await rejectedOffChain(spendInstant(ownerCtx, vaultCtx, { ...instant, signers: [owner.keyHash] }), "SIGNER_MISSING");
    // Bypass: the builder reads the old members; the smart wallet's M-of-N refuses it.
    await bypassSpend("spend with the rotated-out key", (p) => spendInstantParts({ ...p, ...instant }), {
      members: forgedMembers([owner.keyHash]),
    });
    // A key outside the vault entirely fares no better.
    const outsider = { recipient: attacker.address, amount: 1n * ADA, signers: [attacker.keyHash] };
    await rejectedOffChain(spendInstant(contextOf(attacker), vaultCtx, outsider), "SIGNER_MISSING");
    await bypassSpend("spend with an outside key", (p) => spendInstantParts({ ...p, ...outsider }), {
      members: forgedMembers([attacker.keyHash]),
      as: contextOf(attacker),
    });

    // No signers given: the default is the new member (spec §7.5).
    const aBefore = await lovelaceAt(provider, alice.address);
    await spendInstant(contextOf(newOwner), vaultCtx, instant);
    expect((await lovelaceAt(provider, alice.address)) - aBefore).toBe(1n * ADA);
  }, STEP_TIMEOUT);
});
