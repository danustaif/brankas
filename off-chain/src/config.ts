import {
  BlockfrostProvider,
  KoiosProvider,
  type KoiosSupportedNetworks,
  YaciProvider,
} from "@meshsdk/core";

import { BrankasError } from "./errors.js";

// Environment -> network and chain provider (design doc "Provider dan
// .env.example"). Pure: takes an env record, never reads files. node.ts loads
// the dotenv files and calls `parseConfig(process.env)`.
//
// Precedence (cardano-init golden rule 3, the .env seam):
//   1. INDEXER_URL set (a local devnet wrote it into the root .env)
//        -> Yaci, with YACI_ADMIN_URL for the faucet. Wins over PROVIDER.
//   2. PROVIDER = blockfrost | koios | demeter | yaci, with PROVIDER_URL and
//      PROVIDER_KEY.
//   3. PROVIDER unset -> demeter (needs PROVIDER_KEY, or legacy DEMETER_API_KEY).

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

export const PROVIDER_NAMES = ["blockfrost", "koios", "demeter", "yaci"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  /** Blockfrost API: `projectId` selects blockfrost.io; else `url` as-is (key in host for Demeter). */
  | { kind: "blockfrost"; url: string; projectId?: string }
  /** Koios: with `token`, the public koios.rest host for the network; else `url`. */
  | { kind: "koios"; url: string; token?: string; network: KoiosSupportedNetworks };

export type ChainProvider = BlockfrostProvider | KoiosProvider | YaciProvider;

export type BrankasEnv = {
  network: Network;
  networkId: 0 | 1;
  /** Which PROVIDER was selected (yaci when INDEXER_URL is set). */
  providerName: ProviderName;
  provider: ProviderConfig;
  /** Empty when MNEMONIC is unset and not required. */
  mnemonic: string[];
  /**
   * A local devnet: INDEXER_URL is set (the devnet component wrote it). Not
   * PROVIDER=yaci alone, which can point at a Yaci Store on a public network.
   */
  devnet: boolean;
};

export type EnvResult = { ok: true; env: BrankasEnv } | { ok: false; missing: string[] };

export type EnvRecord = Record<string, string | undefined>;

/**
 * Demeter's Blockfrost-compatible host for `network`, with the key as the
 * host's first label (Mesh's BlockfrostProvider cannot set a header). Format
 * per demeter.run/docs/blockfrost: https://{key}.cardano-{network}.blockfrost-m1.dmtr.host/api/v0
 */
export function demeterUrl(network: Network, apiKey: string, base?: string): string {
  const url = new URL(base || `https://cardano-${network}.blockfrost-m1.dmtr.host`);
  url.hostname = `${apiKey}.${url.hostname}`;
  if (!url.pathname.replace(/\/$/, "").endsWith("/api/v0")) {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/api/v0`;
  }
  return url.toString().replace(/\/$/, "");
}

const KOIOS_NETWORK: Record<Network, KoiosSupportedNetworks> = {
  mainnet: "api",
  preprod: "preprod",
  preview: "preview",
};

const BLOCKFROST_URL = (n: Network) => `https://cardano-${n}.blockfrost.io/api/v0`;
const KOIOS_URL = (n: Network) => `https://${KOIOS_NETWORK[n]}.koios.rest/api/v1`;

/**
 * Parse configuration from an env record. MNEMONIC is required unless
 * `requireMnemonic` is false (read-only callers such as a watcher).
 */
export function parseConfig(
  env: EnvRecord,
  { requireMnemonic = true }: { requireMnemonic?: boolean } = {},
): EnvResult {
  const get = (k: string) => (env[k] ?? "").trim();
  const missing: string[] = [];

  const networkRaw = get("CARDANO_NETWORK") || "preprod";
  const networkOk = networkRaw in NETWORK_IDS;
  if (!networkOk) missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");
  const network = (networkOk ? networkRaw : "preprod") as Network;

  const indexerUrl = get("INDEXER_URL");
  const providerRaw = (get("PROVIDER") || "demeter").toLowerCase();
  const url = get("PROVIDER_URL");
  const key = get("PROVIDER_KEY") || get("DEMETER_API_KEY");

  let providerName: ProviderName;
  let provider: ProviderConfig;
  if (indexerUrl || providerRaw === "yaci") {
    providerName = "yaci";
    const yaciUrl = indexerUrl || url;
    if (!yaciUrl) missing.push("INDEXER_URL or PROVIDER_URL (PROVIDER=yaci)");
    const adminUrl = get("YACI_ADMIN_URL");
    provider = { kind: "yaci", url: yaciUrl, ...(adminUrl ? { adminUrl } : {}) };
  } else if (providerRaw === "blockfrost") {
    providerName = "blockfrost";
    if (key) {
      provider = { kind: "blockfrost", url: url || BLOCKFROST_URL(network), projectId: key };
    } else if (url) {
      // A self-hosted Blockfrost-compatible endpoint that needs no key.
      provider = { kind: "blockfrost", url };
    } else {
      missing.push("PROVIDER_KEY (Blockfrost project id)");
      provider = { kind: "blockfrost", url: BLOCKFROST_URL(network) };
    }
  } else if (providerRaw === "koios") {
    providerName = "koios";
    provider = {
      kind: "koios",
      url: url || KOIOS_URL(network),
      network: KOIOS_NETWORK[network],
      ...(key ? { token: key } : {}),
    };
  } else if (providerRaw === "demeter") {
    providerName = "demeter";
    if (!key) missing.push("PROVIDER_KEY (Demeter API key), or start a local devnet (INDEXER_URL)");
    provider = { kind: "blockfrost", url: key ? demeterUrl(network, key, url) : url };
  } else {
    missing.push(`PROVIDER (one of ${PROVIDER_NAMES.join("|")})`);
    providerName = "demeter";
    provider = { kind: "blockfrost", url };
  }

  const mnemonicRaw = get("MNEMONIC");
  if (requireMnemonic && !mnemonicRaw) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      providerName,
      provider,
      mnemonic: mnemonicRaw ? mnemonicRaw.split(/\s+/) : [],
      devnet: indexerUrl !== "",
    },
  };
}

/** deployments/<name>.json: "devnet" on a local devnet, else the network name (BRK-AUD-12). */
export function deploymentName(env: Pick<BrankasEnv, "devnet" | "network">): string {
  return env.devnet ? "devnet" : env.network;
}

/** `deploy` uses demo parameters: refuse mainnet whatever the provider (BRK-AUD-12). */
export function checkDeployTarget(env: Pick<BrankasEnv, "networkId">): void {
  if (env.networkId === 1) {
    throw new BrankasError("CONFIG_INVALID", "deploy uses demo parameters; it is for testnets and devnets only");
  }
}

/** Construct the chain provider described by the configuration. */
export function createProvider(config: ProviderConfig): ChainProvider {
  switch (config.kind) {
    case "yaci":
      // Two-arg form wires up the faucet/topup admin API when available.
      return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
    case "blockfrost":
      // A URL (not a project id) selects Mesh's custom-endpoint mode.
      return config.projectId ? new BlockfrostProvider(config.projectId) : new BlockfrostProvider(config.url);
    case "koios":
      return config.token ? new KoiosProvider(config.network, config.token) : new KoiosProvider(config.url);
  }
}
