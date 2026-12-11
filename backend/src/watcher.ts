import { diffVault, getVault, type VaultView } from "@brankas/off-chain";
import { type Deployment, parseDeployment } from "@brankas/off-chain/node";
import { alertFor } from "./alerts.js";
import type { Repo } from "./db.js";
import { reviveJson, storeJson } from "./json.js";

// Watcher (BRK-041): read every registered vault, diff against the stored
// snapshot, write alerts. A failing vault is logged and the others still run;
// nothing here ever throws out of the loop.

export type ReadVault = (d: Deployment, now: number) => Promise<VaultView>;
export type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

/** One pass over every vault. Returns how many alerts were written. */
export async function watchOnce(repo: Repo, readVault: ReadVault, now: number, log: Log): Promise<number> {
  let written = 0;
  for (const v of repo.vaults()) {
    try {
      const next = await readVault(parseDeployment(JSON.parse(v.deploymentJson)), now);
      const stored = repo.snapshot(v.id);
      if (stored !== null) {
        const allow = repo.allowlist(v.id);
        const labels = new Map(allow.map((a) => [a.address, a.label]));
        const events = diffVault(reviveJson<VaultView>(stored), next, { knownRecipients: labels.keys() });
        for (const e of events) {
          const alert = alertFor(e, labels);
          if (alert) {
            repo.addAlert(v.id, alert, now);
            written++;
          }
        }
      }
      // The first read is the baseline: no alerts for what was already there.
      repo.saveSnapshot(v.id, storeJson(next), now);
    } catch (e) {
      log("warn", "watcher: vault read failed", { vaultId: v.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return written;
}

/** Run `watchOnce` every `intervalMs` until the returned stop function is called. */
export function startWatcher(repo: Repo, readVault: ReadVault, intervalMs: number, log: Log): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    if (stopped) return;
    await watchOnce(repo, readVault, Date.now(), log).catch((e) =>
      log("error", "watcher: pass failed", { error: e instanceof Error ? e.message : String(e) }),
    );
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/** Production reader: the vault view from chain. */
export const chainReader =
  (provider: Parameters<typeof getVault>[0]): ReadVault =>
  (d, now) =>
    getVault(provider, d, now);
