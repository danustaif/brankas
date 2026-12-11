import { resolve } from "node:path";
import { type BrankasEnv, deploymentName, loadEnv } from "@brankas/off-chain/node";
import { z } from "zod";

// Backend settings (design doc "Backend", ".env.example"). The chain provider
// and network come from the off-chain package's parser, so the CLI and the
// backend read the same keys: PROVIDER, PROVIDER_URL, PROVIDER_KEY, or a local
// devnet's INDEXER_URL in the root .env.

const Settings = z.object({
  BACKEND_HOST: z.string().default("127.0.0.1"),
  BACKEND_PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  /** Default: ./data/brankas-<devnet|network>.db, one database per chain. */
  DATABASE_PATH: z.string().default(""),
  WATCH_INTERVAL_MS: z.coerce.number().int().min(1_000).default(20_000),
  /** Deployment records to register at start (comma-separated paths). */
  DEPLOYMENT_FILE: z.string().default(""),
});

export interface BackendEnv {
  chain: BrankasEnv;
  host: string;
  port: number;
  databasePath: string;
  watchIntervalMs: number;
  deploymentFiles: string[];
}

/** Read the root .env and off-chain/.env.local (run from backend/). Throws listing what is missing. */
export function readEnv(): BackendEnv {
  const parsed = loadEnv(["../.env", "../off-chain/.env.local", ".env.local"], { requireMnemonic: false });
  if (!parsed.ok) throw new Error(`Missing or invalid settings: ${parsed.missing.join(", ")}`);
  const s = Settings.parse(process.env);
  return {
    chain: parsed.env,
    host: s.BACKEND_HOST,
    port: s.BACKEND_PORT,
    databasePath: resolve(s.DATABASE_PATH || `./data/brankas-${deploymentName(parsed.env)}.db`),
    watchIntervalMs: s.WATCH_INTERVAL_MS,
    deploymentFiles: s.DEPLOYMENT_FILE.split(",")
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => resolve(p)),
  };
}
