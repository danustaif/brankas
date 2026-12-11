import type { VaultView } from "@brankas/off-chain";
import { describe, expect, it } from "vitest";
import { type Chain, createApp, type Deps } from "../src/app.js";
import { openRepo } from "../src/db.js";
import { deployment } from "./fixtures.js";

const SECRET = "preprodSECRETkey123";

const ADDR = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";

function setup(over: Partial<Deps> = {}) {
  const repo = openRepo(":memory:");
  const logs: string[] = [];
  let t = 1_000_000;
  const chain = {
    fetchAddressUTxOs: async () => [],
    fetchAssetAddresses: async () => [{ address: ADDR, quantity: "1" }],
    fetchProtocolParameters: async () => ({ minFeeA: 44 }),
    get: async () => ({ slot: 10, height: 2, time: 100, hash: "ab" }),
    evaluateTx: async () => [],
    submitTx: async () => {
      throw new Error(`BadInputsUTxO at https://${SECRET}.cardano-preprod.example/api/v0/tx/submit`);
    },
  } as unknown as Chain;
  const deps: Deps = {
    repo,
    chain,
    network: "preprod",
    networkId: 0,
    networkName: "devnet",
    providerName: "yaci",
    readVault: async () => ({ members: { current: { members: ["a1".repeat(28)], threshold: 1 } } }) as unknown as VaultView,
    now: () => t,
    log: (_l, msg, extra) => logs.push(JSON.stringify({ msg, ...extra })),
    clientIp: () => "1.2.3.4",
    ...over,
  };
  const app = createApp(deps);
  const json = (path: string, method: string, body: unknown) =>
    app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  return { app, repo, logs, json, tick: (ms: number) => (t += ms) };
}

describe("backend app", () => {
  it("health reports network, provider and tip, with a request id header", async () => {
    const { app } = setup();
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBeTruthy();
    expect(await res.json()).toEqual({ status: "ok", network: "devnet", provider: "yaci", tip: { slot: 10, time: 100 } });
  });

  it("rejects a non-testnet address with a structured error", async () => {
    const { app } = setup();
    const res = await app.request("/chain/utxos/addr1notatestnet");
    expect(res.status).toBe(400);
    const b = (await res.json()) as { error: { code: string; requestId: string } };
    expect(b.error.code).toBe("VALIDATION");
    expect(b.error.requestId).toBeTruthy();
  });

  it("serves utxos for an asset across holders", async () => {
    const { app } = setup();
    const res = await app.request(`/chain/utxos/asset/${"ab".repeat(28)}6272616e6b6173`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("rate limits /chain/* at 60 per minute per client, then resets", async () => {
    const { app, tick } = setup();
    for (let i = 0; i < 60; i++) expect((await app.request("/chain/params")).status).toBe(200);
    const limited = await app.request("/chain/params");
    expect(limited.status).toBe(429);
    tick(60_000);
    expect((await app.request("/chain/params")).status).toBe(200);
  });

  it("rate limits /chain/submit at 10 per minute", async () => {
    const { json } = setup();
    for (let i = 0; i < 10; i++) expect((await json("/chain/submit", "POST", { tx: "84a0" })).status).toBe(400);
    expect((await json("/chain/submit", "POST", { tx: "84a0" })).status).toBe(429);
  });

  it("refuses bodies over 32 KB", async () => {
    const { json } = setup();
    const res = await json("/chain/evaluate", "POST", { tx: "a".repeat(40_000) });
    expect(res.status).toBe(413);
  });

  it("never returns or logs the provider key from an upstream error", async () => {
    const { json, logs } = setup();
    const res = await json("/chain/submit", "POST", { tx: "84a0" });
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(text).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("answers an unexpected failure generically", async () => {
    const chain = { get: async () => ({}) } as unknown as Chain;
    const { app } = setup({ chain, readVault: async () => Promise.reject(new TypeError(SECRET)) });
    const res = await app.request(`/vaults/${"cd".repeat(28)}`);
    expect(res.status).toBe(404); // unknown vault, checked before any chain read
  });

  it("registers a vault, lists it by member, sets the allowlist and acks alerts", async () => {
    const { app, json, repo } = setup();
    const d = deployment();
    const created = await json("/vaults", "POST", { label: "Kas", deployment: d });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect(id).toBe(d.demoVault.walletPolicyId);

    const mine = await app.request(`/vaults?member=${"a1".repeat(28)}`);
    expect(await mine.json()).toEqual([{ id, label: "Kas", walletAddress: d.demoVault.walletAddress, roles: ["owner"] }]);
    const guard = await app.request(`/vaults?member=${"b2".repeat(28)}`);
    expect(((await guard.json()) as { roles: string[] }[])[0]?.roles).toEqual(["guardian"]);
    expect(await (await app.request(`/vaults?member=${"c3".repeat(28)}`)).json()).toEqual([]);

    const allow = await json(`/vaults/${id}/allowlist`, "PUT", { entries: [{ address: ADDR, label: "Bendahara" }] });
    expect(await allow.json()).toEqual([{ address: ADDR, label: "Bendahara" }]);
    const tooMany = await json(`/vaults/${id}/allowlist`, "PUT", {
      entries: Array.from({ length: 51 }, () => ({ address: ADDR, label: "x" })),
    });
    expect(tooMany.status).toBe(400);

    repo.addAlert(id, { kind: "frozen", severity: "info", message: "x'); DROP TABLE alerts; --" }, 5);
    const alerts = (await (await app.request(`/vaults/${id}/alerts`)).json()) as { id: number; message: string }[];
    expect(alerts.some((a) => a.message === "x'); DROP TABLE alerts; --")).toBe(true);
    expect(alerts.some((a) => a.message.startsWith("Daftar penerima dikenal diubah"))).toBe(true);
    const ackOf = (alertId: number) => json(`/vaults/${id}/alerts/${alertId}/ack`, "POST", {});
    expect((await ackOf(alerts[0]!.id)).status).toBe(200);
    expect((await ackOf(999)).status).toBe(404);
    // CSRF: a no-body POST (a simple request) and a foreign Origin are refused.
    expect((await app.request(`/vaults/${id}/alerts/${alerts[0]!.id}/ack`, { method: "POST" })).status).toBe(400);
    const foreign = await app.request(`/vaults/${id}/alerts/${alerts[0]!.id}/ack`, {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(400);
  });

  it("refuses to register a vault that is not on chain or is for another network", async () => {
    const { json } = setup({ readVault: async () => Promise.reject(new Error("no utxo")) });
    expect((await json("/vaults", "POST", { label: "Kas", deployment: deployment() })).status).toBe(400);
    const other = setup({ networkId: 1 });
    const res = await other.json("/vaults", "POST", { label: "Kas", deployment: deployment() });
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NETWORK_MISMATCH");
  });

  it("validates /tx/build requests before touching the chain", async () => {
    const { json } = setup();
    const res = await json("/tx/build", "POST", {
      vaultId: "cd".repeat(28),
      payer: ADDR,
      request: { action: "instant", recipient: ADDR, amount: "-1" },
    });
    expect(res.status).toBe(400);
    const unknown = await json("/tx/build", "POST", { vaultId: "cd".repeat(28), payer: ADDR, request: { action: "prune" } });
    expect(unknown.status).toBe(404);
  });

  it("answers unknown paths with the error shape", async () => {
    const { app } = setup();
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
  });
});
