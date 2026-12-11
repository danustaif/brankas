import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncT } from "node:sqlite";

// Loaded through require: Vite (Vitest 2) does not know node:sqlite as a
// built-in and would strip its "node:" prefix.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncT };

// SQLite through node:sqlite: plain SQL, bound parameters only (design doc
// "Skema SQLite"). A vault row keeps its whole deployment record, which is
// what the off-chain package needs to read it and build its transactions.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vaults (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  deployment_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
  vault_id TEXT PRIMARY KEY REFERENCES vaults(id),
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id TEXT NOT NULL REFERENCES vaults(id),
  kind TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  entry_id INTEGER,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  acknowledged_at INTEGER
);
CREATE TABLE IF NOT EXISTS allowlist (
  vault_id TEXT NOT NULL REFERENCES vaults(id),
  address TEXT NOT NULL,
  label TEXT NOT NULL,
  PRIMARY KEY (vault_id, address)
);`;

export type Severity = "info" | "warning" | "critical";

export interface VaultRow {
  id: string;
  label: string;
  walletAddress: string;
  deploymentJson: string;
  createdAt: number;
}

export interface AlertRow {
  id: number;
  vaultId: string;
  kind: string;
  severity: Severity;
  entryId: number | null;
  message: string;
  createdAt: number;
  acknowledgedAt: number | null;
}

export interface NewAlert {
  kind: string;
  severity: Severity;
  entryId?: number;
  message: string;
}

export type Repo = ReturnType<typeof openRepo>;

/** Open (and create) the database. `":memory:"` for tests. */
export function openRepo(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);

  const vaultOf = (r: Record<string, unknown>): VaultRow => ({
    id: String(r.id),
    label: String(r.label),
    walletAddress: String(r.wallet_address),
    deploymentJson: String(r.deployment_json),
    createdAt: Number(r.created_at),
  });
  const alertOf = (r: Record<string, unknown>): AlertRow => ({
    id: Number(r.id),
    vaultId: String(r.vault_id),
    kind: String(r.kind),
    severity: r.severity as Severity,
    entryId: r.entry_id === null ? null : Number(r.entry_id),
    message: String(r.message),
    createdAt: Number(r.created_at),
    acknowledgedAt: r.acknowledged_at === null ? null : Number(r.acknowledged_at),
  });

  return {
    close: () => db.close(),
    upsertVault(v: Omit<VaultRow, "createdAt">, now: number): void {
      db.prepare(
        `INSERT INTO vaults (id, label, wallet_address, deployment_json, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET label = excluded.label, wallet_address = excluded.wallet_address,
           deployment_json = excluded.deployment_json`,
      ).run(v.id, v.label, v.walletAddress, v.deploymentJson, now);
    },
    vault(id: string): VaultRow | null {
      const r = db.prepare("SELECT * FROM vaults WHERE id = ?").get(id);
      return r ? vaultOf(r) : null;
    },
    vaults(): VaultRow[] {
      return db.prepare("SELECT * FROM vaults ORDER BY created_at").all().map(vaultOf);
    },
    snapshot(vaultId: string): string | null {
      const r = db.prepare("SELECT state_json FROM snapshots WHERE vault_id = ?").get(vaultId);
      return r ? String(r.state_json) : null;
    },
    saveSnapshot(vaultId: string, stateJson: string, now: number): void {
      db.prepare(
        `INSERT INTO snapshots (vault_id, state_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(vault_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      ).run(vaultId, stateJson, now);
    },
    addAlert(vaultId: string, a: NewAlert, now: number): void {
      db.prepare(
        "INSERT INTO alerts (vault_id, kind, severity, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(vaultId, a.kind, a.severity, a.entryId ?? null, a.message, now);
    },
    alerts(vaultId: string, limit = 50): AlertRow[] {
      return db
        .prepare("SELECT * FROM alerts WHERE vault_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
        .all(vaultId, limit)
        .map(alertOf);
    },
    /** True when the alert existed (and belongs to the vault). */
    ackAlert(vaultId: string, alertId: number, now: number): boolean {
      const r = db
        .prepare("UPDATE alerts SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE id = ? AND vault_id = ?")
        .run(now, alertId, vaultId);
      return Number(r.changes) > 0;
    },
    allowlist(vaultId: string): { address: string; label: string }[] {
      return db
        .prepare("SELECT address, label FROM allowlist WHERE vault_id = ? ORDER BY label")
        .all(vaultId)
        .map((r) => ({ address: String(r.address), label: String(r.label) }));
    },
    setAllowlist(vaultId: string, entries: { address: string; label: string }[]): void {
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM allowlist WHERE vault_id = ?").run(vaultId);
        const ins = db.prepare("INSERT INTO allowlist (vault_id, address, label) VALUES (?, ?, ?)");
        for (const e of entries) ins.run(vaultId, e.address, e.label);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
