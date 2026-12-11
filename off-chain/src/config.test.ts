import { BlockfrostProvider, KoiosProvider, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { checkDeployTarget, createProvider, demeterUrl, deploymentName, parseConfig } from "./config.js";

const M = { MNEMONIC: "word ".repeat(24).trim() };

function ok(env: Record<string, string>, opts?: { requireMnemonic?: boolean }) {
  const r = parseConfig(env, opts);
  if (!r.ok) throw new Error(`expected ok, missing ${r.missing.join(", ")}`);
  return r.env;
}

describe("parseConfig", () => {
  it("defaults to preprod via Demeter, key in the host", () => {
    const env = ok({ ...M, PROVIDER_KEY: "dmtr_key" });
    expect(env.network).toBe("preprod");
    expect(env.networkId).toBe(0);
    expect(env.providerName).toBe("demeter");
    expect(env.provider).toEqual({
      kind: "blockfrost",
      url: "https://dmtr_key.cardano-preprod.blockfrost-m1.dmtr.host/api/v0",
    });
    expect(env.mnemonic).toHaveLength(24);
  });

  it("accepts the legacy DEMETER_API_KEY and a Demeter PROVIDER_URL", () => {
    const env = ok({
      ...M,
      CARDANO_NETWORK: "mainnet",
      PROVIDER: "demeter",
      DEMETER_API_KEY: "k",
      PROVIDER_URL: "https://cardano-mainnet.blockfrost-m1.dmtr.host",
    });
    expect(env.networkId).toBe(1);
    expect(env.provider).toEqual({ kind: "blockfrost", url: "https://k.cardano-mainnet.blockfrost-m1.dmtr.host/api/v0" });
  });

  it("INDEXER_URL wins over PROVIDER (devnet seam)", () => {
    const env = ok({
      ...M,
      PROVIDER: "blockfrost",
      PROVIDER_KEY: "preprodabc",
      INDEXER_URL: "http://localhost:8080/api/v1/",
      YACI_ADMIN_URL: "http://localhost:10000",
    });
    expect(env.providerName).toBe("yaci");
    expect(env.provider).toEqual({ kind: "yaci", url: "http://localhost:8080/api/v1/", adminUrl: "http://localhost:10000" });
  });

  it("PROVIDER=yaci uses PROVIDER_URL when INDEXER_URL is blank", () => {
    expect(ok({ ...M, PROVIDER: "yaci", PROVIDER_URL: "http://y/api/v1/", INDEXER_URL: " " }).provider).toEqual({
      kind: "yaci",
      url: "http://y/api/v1/",
    });
    const r = parseConfig({ ...M, PROVIDER: "yaci" });
    expect(r.ok).toBe(false);
  });

  it("brk_aud_12: only INDEXER_URL makes a devnet; PROVIDER=yaci on mainnet cannot deploy", () => {
    const store = ok({ ...M, CARDANO_NETWORK: "mainnet", PROVIDER: "yaci", PROVIDER_URL: "http://y/api/v1/" });
    expect(store.devnet).toBe(false);
    expect(deploymentName(store)).toBe("mainnet");
    expect(() => checkDeployTarget(store)).toThrow(/testnets and devnets only/);
    const preprodStore = ok({ ...M, PROVIDER: "yaci", PROVIDER_URL: "http://y/api/v1/" });
    expect(deploymentName(preprodStore)).toBe("preprod");
    expect(() => checkDeployTarget(preprodStore)).not.toThrow();
    const local = ok({ ...M, INDEXER_URL: "http://localhost:8080/api/v1/" });
    expect(local.devnet).toBe(true);
    expect(deploymentName(local)).toBe("devnet");
  });

  it("blockfrost: project id, or a keyless self-hosted URL", () => {
    expect(ok({ ...M, PROVIDER: "Blockfrost", PROVIDER_KEY: "preprodXYZ" }).provider).toEqual({
      kind: "blockfrost",
      url: "https://cardano-preprod.blockfrost.io/api/v0",
      projectId: "preprodXYZ",
    });
    expect(ok({ ...M, PROVIDER: "blockfrost", PROVIDER_URL: "http://bf.local/api/v0" }).provider).toEqual({
      kind: "blockfrost",
      url: "http://bf.local/api/v0",
    });
  });

  it("koios: key optional", () => {
    expect(ok({ ...M, PROVIDER: "koios", CARDANO_NETWORK: "preview" }).provider).toEqual({
      kind: "koios",
      url: "https://preview.koios.rest/api/v1",
      network: "preview",
    });
    expect(ok({ ...M, PROVIDER: "koios", CARDANO_NETWORK: "mainnet", PROVIDER_KEY: "t" }).provider).toMatchObject({
      network: "api",
      token: "t",
    });
  });

  it("reports everything missing at once", () => {
    const r = parseConfig({ CARDANO_NETWORK: "testnet", PROVIDER: "nope" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.missing.some((m) => m.startsWith("CARDANO_NETWORK"))).toBe(true);
      expect(r.missing.some((m) => m.startsWith("PROVIDER ("))).toBe(true);
      expect(r.missing).toContain("MNEMONIC");
    }
    const noKey = parseConfig({ ...M });
    expect(noKey.ok).toBe(false);
    if (!noKey.ok) expect(noKey.missing[0]).toMatch(/PROVIDER_KEY/);
  });

  it("MNEMONIC is optional for read-only callers", () => {
    expect(ok({ PROVIDER_KEY: "k" }, { requireMnemonic: false }).mnemonic).toEqual([]);
  });
});

describe("demeterUrl", () => {
  it("does not double the /api/v0 suffix", () => {
    expect(demeterUrl("preview", "k", "https://cardano-preview.blockfrost-m1.dmtr.host/api/v0/")).toBe(
      "https://k.cardano-preview.blockfrost-m1.dmtr.host/api/v0",
    );
  });
});

describe("createProvider", () => {
  it("builds the matching Mesh provider", () => {
    expect(createProvider({ kind: "yaci", url: "http://localhost:8080/api/v1/" })).toBeInstanceOf(YaciProvider);
    expect(createProvider({ kind: "blockfrost", url: "https://x/api/v0" })).toBeInstanceOf(BlockfrostProvider);
    expect(createProvider({ kind: "blockfrost", url: "", projectId: "preprodX" })).toBeInstanceOf(BlockfrostProvider);
    expect(createProvider({ kind: "koios", url: "https://preprod.koios.rest/api/v1", network: "preprod" })).toBeInstanceOf(
      KoiosProvider,
    );
  });
});
