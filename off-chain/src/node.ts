import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  customNetwork,
  type IFetcher,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { type BrankasEnv, type ChainProvider, createProvider, type EnvResult, parseConfig } from "./config.js";
import { BrankasError } from "./errors.js";

// Node-only helpers: reading configuration from dotenv files and wiring up a
// provider + wallet. Importing this in a browser bundle would pull in
// `node:fs` (via dotenv); frontends import the package root ("."), which
// already carries the bundled blueprint, and build their own BrowserWallet.
// Provider selection itself lives in config.ts (pure, tested).

export * from "./config.js";
export * from "./deployment.js";

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the devnet connection details, and
 * the gitignored `.env.local` for secrets) without overriding anything already
 * set in `process.env`, then applies `parseConfig` (see config.ts for the
 * provider precedence).
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
  options: { requireMnemonic?: boolean } = {},
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  return parseConfig(process.env, options);
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: BrankasEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new BrankasError("CONFIG_INVALID", "The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Wire up a provider (Yaci devnet or Demeter, per the environment) and a
 * mnemonic-backed MeshWallet. The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: BrankasEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the contracts share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/** The chain's current time (POSIX ms): the latest block's timestamp. */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new BrankasError("TX_TIMEOUT", `tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until every input of a submitted tx is spent: none is still listed at
 * its address. On a Yaci DevKit devnet in yano-only mode, the node lists some
 * transactions (the vault Spends among them) under a different hash than the
 * one of the body that was signed and submitted, so `waitForTx` never finds
 * them; their inputs are spent all the same.
 */
export async function waitForInputsSpent(
  provider: ChainProvider,
  inputs: readonly { txHash: string; outputIndex: number; address: string }[],
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const addresses = [...new Set(inputs.map((i) => i.address))];
  while (Date.now() < deadline) {
    try {
      const unspent = (await Promise.all(addresses.map((a) => provider.fetchAddressUTxOs(a)))).flat();
      if (!inputs.some((i) => unspent.some((u) => u.input.txHash === i.txHash && u.input.outputIndex === i.outputIndex)))
        return;
    } catch {
      // the indexer is catching up
    }
    await wait(2000);
  }
  throw new BrankasError("TX_TIMEOUT", `inputs of the tx spending ${inputs[0]?.txHash}#${inputs[0]?.outputIndex} were not spent in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new BrankasError("TX_TIMEOUT", "the chain did not advance in time");
    await wait(2000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on Demeter (use a pre-funded wallet
 * there). Requires YACI_ADMIN_URL to have been published to ../.env by the
 * devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
