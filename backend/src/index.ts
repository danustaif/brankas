import { existsSync, readFileSync } from "node:fs";
import { bundledBlueprint, deployVault, type TxContext } from "@brankas/off-chain";
import {
  blueprintHash,
  createProvider,
  deploymentFromVault,
  deploymentName,
  deploymentPath,
  parseDeployment,
  resolveNetwork,
  waitForInputsSpent,
  waitForTx,
} from "@brankas/off-chain/node";
import { TxBuilder } from "@meshsdk/core";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createApp } from "./app.js";
import type { RunDeploy } from "./deploys.js";
import { openRepo } from "./db.js";
import { readEnv } from "./env.js";
import { chainReader, type Log, startWatcher } from "./watcher.js";

// Start the backend: HTTP API on 127.0.0.1 and the alert watcher.

const log: Log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));

const env = readEnv();
const chain = createProvider(env.chain.provider);
const network = await resolveNetwork(env.chain, chain);
const repo = openRepo(env.databasePath);
const readVault = chainReader(chain);

// Register the deployment records named in DEPLOYMENT_FILE (the demo vault),
// so `just frontend` shows a vault without any manual step.
// Default: this network's record, deployments/<devnet|preprod>.json.
const ownRecord = deploymentPath(deploymentName(env.chain));
const files = env.deploymentFiles.length > 0 ? env.deploymentFiles : existsSync(ownRecord) ? [ownRecord] : [];
for (const file of files) {
  try {
    const d = parseDeployment(JSON.parse(readFileSync(file, "utf8")));
    if (d.networkId !== env.chain.networkId) throw new Error("deployment is for another network");
    repo.upsertVault(
      {
        id: d.demoVault.walletPolicyId,
        label: "Demo vault",
        walletAddress: d.demoVault.walletAddress,
        deploymentJson: JSON.stringify(d),
      },
      Date.now(),
    );
    log("info", "registered vault from deployment file", { file, id: d.demoVault.walletPolicyId });
  } catch (e) {
    log("warn", "skipped deployment file", { file, error: e instanceof Error ? e.message : String(e) });
  }
}

// Web vault creation (spec §15 M2): the same deploy as the CLI, signed through
// the browser wallet the deploy session hands in.
const runDeploy: RunDeploy = async (wallet, req) => {
  if (!bundledBlueprint) throw new Error("Build the on-chain component first");
  const ctx: TxContext = {
    builder: new TxBuilder({ network, provider: chain }),
    fetcher: chain,
    wallet,
    // A yano-only devnet can list a tx under another hash (see waitForInputsSpent).
    confirm: (txHash, built) =>
      env.chain.provider.kind === "yaci" ? waitForInputsSpent(chain, built.inputs) : waitForTx(chain, txHash),
    log: (line) => log("info", line),
  };
  const deployed = await deployVault(ctx, { networkId: env.chain.networkId, owner: req.owner, params: req.params });
  return deploymentFromVault({
    network: deploymentName(env.chain),
    vault: deployed.vault,
    blueprintHash: blueprintHash(bundledBlueprint),
    refScripts: deployed.refs,
    txs: deployed.txs,
  });
};

const app = createApp({
  repo,
  chain,
  network,
  networkId: env.chain.networkId,
  networkName: deploymentName(env.chain),
  providerName: env.chain.providerName,
  readVault,
  now: Date.now,
  log,
  runDeploy,
  clientIp: (c) => {
    try {
      return getConnInfo(c).remote.address ?? "unknown";
    } catch {
      return "unknown";
    }
  },
});

const stopWatcher = startWatcher(repo, readVault, env.watchIntervalMs, log);
const server = serve({ fetch: app.fetch, hostname: env.host, port: env.port }, (info) =>
  log("info", "backend listening", { host: info.address, port: info.port, network: deploymentName(env.chain) }),
);

const shutdown = () => {
  stopWatcher();
  server.close();
  repo.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
