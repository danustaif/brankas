import {
  applyGuardian,
  BrankasError,
  bundledBlueprint,
  deposit,
  executeWithdrawal,
  isBrankasError,
  prune,
  proposeGuardian,
  queueWithdrawal,
  refScriptsOf,
  spendInstant,
  type TxContext,
  type VaultContext,
  type VaultView,
} from "@brankas/off-chain";
import { type Deployment, parseDeployment, verifiedVault } from "@brankas/off-chain/node";
import { hexToBech32 } from "@meshsdk/core-cst";
import { addWitnesses, type IEvaluator, type IFetcher, type ISubmitter, type NetworkInput, TxBuilder } from "@meshsdk/core";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { z } from "zod";
import type { Repo } from "./db.js";
import { toApiJson } from "./json.js";
import type { Log, ReadVault } from "./watcher.js";

// The backend (BRK-039, BRK-040): the only process holding the provider key.
// /chain/* proxies chain reads, evaluation and submit; /vaults/* serves vault
// state and alerts; /tx/build builds an unsigned transaction with the
// off-chain package for a payer whose browser wallet signs it (CIP-30), and
// /chain/submit adds those witnesses and sends it. The backend holds no
// wallet key and cannot sign.

export type Chain = IFetcher & IEvaluator & ISubmitter;

export interface Deps {
  repo: Repo;
  chain: Chain;
  network: NetworkInput;
  networkId: 0 | 1;
  /** e.g. "preprod" or "devnet"; shown by /health. */
  networkName: string;
  providerName: string;
  readVault: ReadVault;
  now: () => number;
  log: Log;
  /** Client address for rate limiting; tests inject one. */
  clientIp: (c: Context) => string;
}

const MAX_TX_HEX = 32_768; // 16 KB
const hex = (max: number) => z.string().regex(/^[0-9a-f]+$/i, "hex").max(max);
const testnetAddress = z.string().regex(/^addr_test1[02-9ac-hj-np-z]{20,200}$/, "testnet bech32 address");
const policyId = z.string().regex(/^[0-9a-f]{56}$/, "policy id");
const unit = z.string().regex(/^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/, "policy id + asset name");
const pkh = z.string().regex(/^[0-9a-f]{56}$/, "key hash");
const lovelace = z.string().regex(/^\d{1,17}$/, "lovelace").transform(BigInt);

/** In-memory fixed-window limiter per client and bucket (design doc: 60/min chain, 10/min submit). */
function limiter(now: () => number) {
  const hits = new Map<string, { start: number; n: number }>();
  return (key: string, max: number): boolean => {
    const t = now();
    const h = hits.get(key);
    if (!h || t - h.start >= 60_000) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { start: t, n: 1 });
      return true;
    }
    h.n++;
    return h.n <= max;
  };
}

const err = (status: 400 | 404 | 413 | 429 | 502, code: string, message: string) =>
  new HTTPException(status, { message: JSON.stringify({ code, message }) });

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw err(400, "INVALID_JSON", "Body is not JSON");
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw err(400, "VALIDATION", r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

function param<T extends z.ZodType>(value: string | undefined, schema: T, what: string): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw err(400, "VALIDATION", `${what}: ${r.error.issues[0]?.message ?? "invalid"}`);
  return r.data;
}

const BuildRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("deposit"), amount: lovelace }),
  z.object({ action: z.literal("instant"), recipient: testnetAddress, amount: lovelace }),
  z.object({ action: z.literal("queue"), recipient: testnetAddress, amount: lovelace }),
  z.object({ action: z.literal("execute"), id: z.string().regex(/^\d{1,9}$/).transform(BigInt) }),
  z.object({ action: z.literal("prune") }),
  z.object({ action: z.literal("freeze") }),
  z.object({ action: z.literal("unfreeze") }),
  z.object({ action: z.literal("cancelAll") }),
  z.object({ action: z.literal("apply") }),
]);

export function createApp(deps: Deps) {
  const { repo, chain, log } = deps;
  const allow = limiter(deps.now);
  const contexts = new Map<string, VaultContext>();

  const deploymentOf = (id: string): Deployment => {
    const row = repo.vault(id);
    if (!row) throw err(404, "VAULT_NOT_FOUND", `No vault ${id}`);
    return parseDeployment(JSON.parse(row.deploymentJson));
  };
  const contextOf = (id: string): VaultContext => {
    let ctx = contexts.get(id);
    if (!ctx) {
      const d = deploymentOf(id);
      ctx = { vault: verifiedVault(d, bundledBlueprint), refs: refScriptsOf(d) };
      contexts.set(id, ctx);
    }
    return ctx;
  };
  /** A payer given as a CIP-30 hex address or bech32. */
  const payerAddress = (payer: string): string => {
    if (/^[0-9a-f]{58,}$/i.test(payer)) return hexToBech32(deps.networkId === 1 ? "addr" : "addr_test", payer);
    return testnetAddress.parse(payer);
  };

  const app = new Hono();

  app.use("*", requestId());
  app.use("*", async (c, next) => {
    const start = deps.now();
    await next();
    log("info", "request", {
      requestId: c.get("requestId"),
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: deps.now() - start,
    });
  });
  // Writes need a JSON content type (a cross-site form or no-body POST cannot
  // send one without a CORS preflight, which this API never answers) and no
  // foreign Origin. The API binds to 127.0.0.1 and its writes change display
  // data only, never funds; signed (CIP-8) writes are on the roadmap.
  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      if (!(c.req.header("content-type") ?? "").startsWith("application/json")) {
        throw err(400, "CONTENT_TYPE", "Writes must be application/json");
      }
      const origin = c.req.header("origin");
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        throw err(400, "ORIGIN", "Cross-site request refused");
      }
    }
    await next();
  });
  app.use("/chain/*", async (c, next) => {
    const ip = deps.clientIp(c);
    const submit = c.req.path === "/chain/submit";
    if (!allow(`chain:${ip}`, 60) || (submit && !allow(`submit:${ip}`, 10))) {
      throw err(429, "RATE_LIMITED", "Too many requests, try again in a minute");
    }
    await next();
  });
  app.use(
    "*",
    bodyLimit({
      maxSize: 32 * 1024,
      onError: () => {
        throw err(413, "BODY_TOO_LARGE", "Body over 32 KB");
      },
    }),
  );

  app.onError((e, c) => {
    const rid = c.get("requestId");
    if (e instanceof HTTPException) {
      let parsed: { code: string; message: string } = { code: "HTTP_ERROR", message: e.message };
      try {
        parsed = JSON.parse(e.message);
      } catch {}
      return c.json({ error: { ...parsed, requestId: rid } }, e.status);
    }
    if (isBrankasError(e)) {
      return c.json({ error: { code: e.code, message: e.message, requestId: rid } }, 400);
    }
    // Provider errors can echo the request URL, which holds the key for
    // Demeter: log the type only, answer generically.
    log("error", "unhandled", { requestId: rid, error: e instanceof Error ? e.name : typeof e });
    return c.json({ error: { code: "INTERNAL", message: "Internal error", requestId: rid } }, 500);
  });

  // ---------------------------------------------------------------- health

  app.get("/health", async (c) => {
    let tip: { slot: number | null; time: number | null } | null = null;
    try {
      const b = await chain.get("blocks/latest");
      tip = { slot: b.slot ?? null, time: b.time ?? null };
    } catch {}
    return c.json({ status: "ok", network: deps.networkName, provider: deps.providerName, tip });
  });

  // ----------------------------------------------------------------- chain

  const upstream = async <T>(what: string, f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      if (e instanceof HTTPException) throw e;
      log("warn", "upstream failed", { what, error: e instanceof Error ? e.name : typeof e });
      throw err(502, "UPSTREAM", `${what} failed at the chain provider`);
    }
  };

  app.get("/chain/utxos/:address", async (c) => {
    const address = param(c.req.param("address"), testnetAddress, "address");
    return c.json(await upstream("utxos", () => chain.fetchAddressUTxOs(address)));
  });
  app.get("/chain/utxos/asset/:unit", async (c) => {
    const u = param(c.req.param("unit"), unit, "unit");
    const holders = (await upstream("asset", () => chain.fetchAssetAddresses(u))).slice(0, 20);
    const utxos = await Promise.all(holders.map((h) => upstream("utxos", () => chain.fetchAddressUTxOs(h.address, u))));
    return c.json(utxos.flat());
  });
  app.get("/chain/params", async (c) => c.json(await upstream("params", () => chain.fetchProtocolParameters(Number.NaN))));
  app.get("/chain/tip", async (c) => {
    const b = await upstream("tip", () => chain.get("blocks/latest"));
    return c.json({ slot: b.slot, height: b.height, time: b.time, hash: b.hash });
  });
  app.post("/chain/evaluate", async (c) => {
    const { tx } = await body(c, z.object({ tx: hex(MAX_TX_HEX) }));
    return c.json(toApiJson(await upstream("evaluate", () => chain.evaluateTx(tx))));
  });
  app.post("/chain/submit", async (c) => {
    const { tx, witnesses } = await body(
      c,
      z.object({ tx: hex(MAX_TX_HEX), witnesses: z.array(hex(MAX_TX_HEX)).max(4).default([]) }),
    );
    const signed = witnesses.length > 0 ? await addWitnesses(tx, ...witnesses) : tx;
    try {
      return c.json({ txHash: await chain.submitTx(signed) });
    } catch (e) {
      // The node's reason (script failure, spent input) is what the user needs,
      // but a provider error can quote its URL, which holds the Demeter key.
      const reason = (e instanceof Error ? e.message : JSON.stringify(e)).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<provider>");
      throw err(400, "SUBMIT_REJECTED", reason.slice(0, 2_000));
    }
  });

  // ---------------------------------------------------------------- vaults

  app.post("/vaults", async (c) => {
    const { label, deployment } = await body(
      c,
      z.object({ label: z.string().trim().min(1).max(64), deployment: z.record(z.string(), z.unknown()) }),
    );
    const d = parseDeployment(deployment as never);
    if (d.networkId !== deps.networkId) throw err(400, "NETWORK_MISMATCH", "Deployment is for another network");
    verifiedVault(d, bundledBlueprint);
    // The vault NFT must exist on chain (design doc: reject otherwise).
    await deps.readVault(d, deps.now()).catch((e) => {
      throw err(400, "VAULT_NOT_ON_CHAIN", isBrankasError(e) ? e.message : "Vault not found on chain");
    });
    const id = d.demoVault.walletPolicyId;
    repo.upsertVault({ id, label, walletAddress: d.demoVault.walletAddress, deploymentJson: JSON.stringify(deployment) }, deps.now());
    contexts.delete(id);
    return c.json({ id }, 201);
  });

  app.get("/vaults", (c) => {
    const member = c.req.query("member");
    const key = member === undefined ? undefined : param(member, pkh, "member");
    const out = repo.vaults().flatMap((v) => {
      const d = parseDeployment(JSON.parse(v.deploymentJson));
      const roles: string[] = [];
      const snap = repo.snapshot(v.id);
      const members = snap ? ((JSON.parse(snap) as VaultView).members.current?.members ?? []) : [d.demoVault.owner];
      if (key === undefined || members.includes(key)) roles.push("owner");
      if (key === undefined || d.demoVault.guardian === key) roles.push("guardian");
      if (key !== undefined && roles.length === 0) return [];
      return [{ id: v.id, label: v.label, walletAddress: v.walletAddress, roles: key === undefined ? [] : roles }];
    });
    return c.json(out);
  });

  app.get("/vaults/:id", async (c) => {
    const id = param(c.req.param("id"), policyId, "id");
    const d = deploymentOf(id);
    const view = await deps.readVault(d, deps.now());
    return c.json(
      toApiJson({
        id,
        label: repo.vault(id)?.label,
        owner: d.demoVault.owner,
        guardian: d.demoVault.guardian,
        allowlist: repo.allowlist(id),
        view,
      }),
    );
  });

  app.get("/vaults/:id/alerts", (c) => {
    const id = param(c.req.param("id"), policyId, "id");
    deploymentOf(id);
    return c.json(repo.alerts(id, 50));
  });

  app.post("/vaults/:id/alerts/:alertId/ack", (c) => {
    const id = param(c.req.param("id"), policyId, "id");
    const alertId = param(c.req.param("alertId"), z.coerce.number().int().positive(), "alertId");
    if (!repo.ackAlert(id, alertId, deps.now())) throw err(404, "ALERT_NOT_FOUND", `No alert ${alertId}`);
    return c.json({ ok: true });
  });

  app.put("/vaults/:id/allowlist", async (c) => {
    const id = param(c.req.param("id"), policyId, "id");
    deploymentOf(id);
    const { entries } = await body(
      c,
      z.object({
        entries: z.array(z.object({ address: testnetAddress, label: z.string().trim().min(1).max(64) })).max(50),
      }),
    );
    repo.setAllowlist(id, entries);
    // An allowlisted recipient only raises an info alert, so a change to the
    // list is itself worth the guardian's attention.
    repo.addAlert(
      id,
      { kind: "allowlist_changed", severity: "warning", message: `Known recipients list changed (${entries.length} ${entries.length === 1 ? "address" : "addresses"})` },
      deps.now(),
    );
    return c.json(repo.allowlist(id));
  });

  // -------------------------------------------------------------------- tx

  app.post("/tx/build", async (c) => {
    const { vaultId, payer, request } = await body(
      c,
      z.object({ vaultId: policyId, payer: z.string().min(20).max(400), request: BuildRequest }),
    );
    const vaultCtx = contextOf(vaultId);
    const ctx: TxContext = {
      builder: new TxBuilder({ network: deps.network, provider: chain }),
      fetcher: chain,
      wallet: payerAddress(payer),
      buildOnly: true,
      log: (line) => log("info", line),
    };
    const r = request;
    const built = await (async () => {
      switch (r.action) {
        case "deposit":
          return deposit(ctx, vaultCtx, r.amount);
        case "instant":
          return spendInstant(ctx, vaultCtx, { recipient: r.recipient, amount: r.amount });
        case "queue":
          return queueWithdrawal(ctx, vaultCtx, { recipient: r.recipient, amount: r.amount });
        case "execute":
          return executeWithdrawal(ctx, vaultCtx, { id: r.id });
        case "prune":
          return prune(ctx, vaultCtx);
        case "freeze":
        case "unfreeze":
        case "cancelAll":
          return proposeGuardian(ctx, vaultCtx, r.action);
        case "apply":
          return applyGuardian(ctx, vaultCtx, "settings_guard", deps.now());
      }
    })();
    return c.json({ tx: built.built.tx, txHash: built.txHash, fee: String(built.built.fee), sizeBytes: built.sizeBytes });
  });

  app.notFound(() => {
    throw err(404, "NOT_FOUND", "No such endpoint");
  });

  return app;
}

export { BrankasError };
