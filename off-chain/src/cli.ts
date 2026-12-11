import { deserializeAddress, MeshWallet, TxBuilder } from "@meshsdk/core";

import { addressesTable, parseAmount } from "./cli-format.js";
import { BrankasError, isBrankasError } from "./errors.js";
import {
  type BrankasEnv,
  blueprintHash,
  type ChainProvider,
  checkDeployTarget,
  createProvider,
  type Deployment,
  deploymentFromVault,
  deploymentName,
  deploymentPath,
  loadEnv,
  readDeployment,
  resolveNetwork,
  verifiedVault,
  waitForInputsSpent,
  waitForTx,
  writeDeployment,
} from "./node.js";
import { getVault, vaultRefOfScripts } from "./read.js";
import { brankasValidators, bundledBlueprint, DEVNET_PARAMS, PREPROD_PARAMS } from "./scripts.js";
import {
  cancelAll,
  deployVault,
  deposit,
  executeWithdrawal,
  freeze,
  prune,
  queueWithdrawal,
  reclaimReferenceScripts,
  refScriptsOf,
  spendInstant,
  type TxContext,
  unfreeze,
  type VaultContext,
} from "./tx/index.js";

// Command-line entry point for the `just` recipes in ../Justfile (npm start).
// Keys come from .env.local (gitignored): MNEMONIC is the owner, which pays for
// and signs vault actions; GUARDIAN_MNEMONIC is the guardian (also the vault
// admin, spec §3.1), which pays for and signs the deploy and guardian actions.
// The chain is a local devnet when INDEXER_URL is set (see config.ts).

const USAGE = `Usage: npm start -- <command> [args]

  status                         bundled validators and environment readiness
  deploy                         publish reference scripts and create the vault (guardian
                                 pays), then write deployments/<network>.json
  show                           balance, period cap, queue and guard state
  addresses [network]            markdown table from deployments/<network>.json (default preprod)
  deposit <amount>               add lovelace to the vault (owner pays)
  instant <recipient> <amount>   pay within max_instant (owner)
  queue <recipient> <amount>     queue a withdrawal released after the delay (owner)
  execute <id>                   pay a released queue entry (owner)
  prune                          drop cancelled queue entries (owner)
  freeze | unfreeze | cancel-all guardian operations (Propose, then Apply)
  reclaim-refs                   return the reference-script deposit to the guardian;
                                 the vault stops working until they are published again

Amounts are lovelace, or ADA with an "ada" suffix (40ada, 1.5ada).`;

const json = (value: unknown) =>
  JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);

function printStatus(): void {
  const validators = brankasValidators();
  if (validators === null) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }

  console.log("Bundled on-chain blueprint:");
  console.log(`  brankas_policy: ${validators.brankasPolicy.length} hex chars`);
  console.log(`  freeze_guard:   ${validators.freezeGuard.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  const guardian = (process.env.GUARDIAN_MNEMONIC ?? "").trim() !== "";
  console.log(`Environment ready: ${env.env.network} via ${env.env.providerName}.`);
  if (!guardian) console.log("GUARDIAN_MNEMONIC is unset: deploy and guardian commands need it.");
}

function requireEnv(requireMnemonic = true): BrankasEnv {
  const result = loadEnv(undefined, { requireMnemonic });
  if (!result.ok) throw new BrankasError("CONFIG_INVALID", `Set in .env.local: ${result.missing.join(", ")}`);
  return result.env;
}

async function walletOf(words: string[], env: BrankasEnv, provider?: ChainProvider): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId: env.networkId,
    ...(provider && { fetcher: provider, submitter: provider }),
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

/** The provider, a builder on its network and a TxContext for owner or guardian. */
async function chain(env: BrankasEnv, signer: "owner" | "guardian"): Promise<TxContext> {
  const words =
    signer === "owner" ? env.mnemonic : (process.env.GUARDIAN_MNEMONIC ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new BrankasError("CONFIG_INVALID", "Set GUARDIAN_MNEMONIC in .env.local");
  // One provider object for wallet and builder (see node.ts createWalletFromEnv).
  const provider = createProvider(env.provider);
  const builder = new TxBuilder({ network: await resolveNetwork(env, provider), provider });
  return {
    builder,
    fetcher: provider,
    wallet: await walletOf(words, env, provider),
    // A yano-only devnet can list a tx under another hash (see waitForInputsSpent).
    confirm: (txHash, built) =>
      env.provider.kind === "yaci" ? waitForInputsSpent(provider, built.inputs) : waitForTx(provider, txHash),
    log: (line) => console.log(line),
  };
}

async function requireDeployment(env: BrankasEnv): Promise<Deployment> {
  const d = await readDeployment(deploymentName(env));
  if (!d) throw new BrankasError("DEPLOYMENT_INVALID", `No ${deploymentPath(deploymentName(env))}; run deploy first`);
  return d;
}

/** The deployment's vault, re-derived and checked against the record (DEPLOYMENT_INVALID). */
const vaultContextOf = (d: Deployment): VaultContext => ({
  vault: verifiedVault(d, bundledBlueprint),
  refs: refScriptsOf(d),
});

/** Commands that submit a transaction (they need the keys and a deployment). */
const TX_COMMANDS = new Set(["deposit", "instant", "queue", "execute", "prune", "freeze", "unfreeze", "cancel-all", "reclaim-refs"]);

async function deploy(): Promise<void> {
  const env = requireEnv();
  checkDeployTarget(env);
  const name = deploymentName(env);
  // A devnet restarts from genesis, so its record is replaced; any other
  // network's record names a live vault and is never overwritten.
  if (name !== "devnet" && (await readDeployment(name))) {
    throw new BrankasError("DEPLOYMENT_INVALID", `${deploymentPath(name)} exists; move it away to deploy a new vault`);
  }
  if (!bundledBlueprint) throw new BrankasError("NO_BLUEPRINT", "Build the on-chain component first");
  const ctx = await chain(env, "guardian");
  const owner = deserializeAddress(await (await walletOf(env.mnemonic, env)).getChangeAddress()).pubKeyHash;
  const deployed = await deployVault(ctx, {
    networkId: env.networkId,
    owner,
    params: name === "devnet" ? DEVNET_PARAMS : PREPROD_PARAMS,
  });
  const path = await writeDeployment(
    deploymentFromVault({
      network: name,
      vault: deployed.vault,
      blueprintHash: blueprintHash(bundledBlueprint),
      refScripts: deployed.refs,
      txs: deployed.txs,
    }),
  );
  console.log(`Vault ${deployed.vault.walletAddress} deployed; wrote ${path}`);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case undefined:
    case "status":
      return printStatus();
    case "deploy":
      return deploy();
    case "addresses": {
      const name = args[0] ?? "preprod";
      const d = await readDeployment(name);
      if (!d) throw new BrankasError("DEPLOYMENT_INVALID", `No ${deploymentPath(name)}`);
      console.log(addressesTable(d));
      return;
    }
    case "show": {
      const env = requireEnv(false);
      const { vault } = vaultContextOf(await requireDeployment(env));
      console.log(json(await getVault(createProvider(env.provider), vaultRefOfScripts(vault))));
      return;
    }
    case "help":
    case "--help":
      console.log(USAGE);
      return;
  }

  if (!TX_COMMANDS.has(command)) {
    console.error(`Unknown command "${command}".\n\n${USAGE}`);
    process.exit(1);
  }
  const env = requireEnv();
  const vaultCtx = vaultContextOf(await requireDeployment(env));
  let sent: { txHash: string } | { apply: { txHash: string } };
  switch (command) {
    case "deposit":
      sent = await deposit(await chain(env, "owner"), vaultCtx, parseAmount(args[0]));
      break;
    case "instant":
      sent = await spendInstant(await chain(env, "owner"), vaultCtx, { recipient: args[0] ?? "", amount: parseAmount(args[1]) });
      break;
    case "queue":
      sent = await queueWithdrawal(await chain(env, "owner"), vaultCtx, { recipient: args[0] ?? "", amount: parseAmount(args[1]) });
      break;
    case "execute": {
      if (!/^\d+$/.test(args[0] ?? "")) throw new BrankasError("ARG_INVALID", "execute <id>: id is a queue entry number");
      sent = await executeWithdrawal(await chain(env, "owner"), vaultCtx, { id: BigInt(args[0]!) });
      break;
    }
    case "prune":
      sent = await prune(await chain(env, "owner"), vaultCtx);
      break;
    case "freeze":
      sent = await freeze(await chain(env, "guardian"), vaultCtx);
      break;
    case "unfreeze":
      sent = await unfreeze(await chain(env, "guardian"), vaultCtx);
      break;
    case "cancel-all":
      sent = await cancelAll(await chain(env, "guardian"), vaultCtx);
      break;
    case "reclaim-refs":
      sent = await reclaimReferenceScripts(await chain(env, "guardian"), vaultCtx);
      break;
    default:
      throw new BrankasError("ARG_INVALID", `Unknown command "${command}"`);
  }
  console.log(`Done: ${"apply" in sent ? sent.apply.txHash : sent.txHash}`);
}

main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(isBrankasError(e) ? `${e.code}: ${e.message}` : e);
  process.exit(1);
});
