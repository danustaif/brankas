import { isBrankasError, type VaultParams } from "@brankas/off-chain";
import type { Deployment } from "@brankas/off-chain/node";
import type { MeshFormatWallet } from "@meshsdk/core";

// Vault creation from the web (spec §15 M2). The backend runs the off-chain
// `deployVault` with a wallet whose signing waits for the browser: each deploy
// transaction becomes a `sign` state that the page polls, signs with CIP-30
// `signTx(tx, true)` and answers with the witness set. The backend holds no
// key; it builds, submits and waits for each transaction, as the CLI does.

export const DEPLOY_STEPS = 6; // seeds, two reference-script batches, Members, Guard, Mint
/** A deploy waiting this long for a signature is abandoned. */
export const SIGN_TIMEOUT_MS = 10 * 60_000;
export const MAX_LIVE_DEPLOYS = 4;

export interface DeployRequest {
  label: string;
  /** Guardian (creator, payer) address, bech32. */
  guardianAddress: string;
  /** Owner payment key hash. */
  owner: string;
  params: VaultParams;
}

/** Runs one deploy; signs through `wallet`. Injected so tests need no chain. */
export type RunDeploy = (wallet: MeshFormatWallet, req: DeployRequest) => Promise<Deployment>;

export type DeployState =
  | { status: "building"; step: number; total: number }
  | { status: "sign"; step: number; total: number; tx: string }
  | { status: "done"; step: number; total: number; vaultId: string }
  | { status: "failed"; step: number; total: number; error: { code: string; message: string } };

interface Session {
  state: DeployState;
  answer?: { resolve: (witnesses: string) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
  finishedAt?: number;
}

export function deploySessions(run: RunDeploy, onDone: (req: DeployRequest, d: Deployment) => string, now: () => number) {
  const sessions = new Map<string, Session>();

  const live = () => [...sessions.values()].filter((s) => s.finishedAt === undefined).length;
  const sweep = () => {
    for (const [id, s] of sessions) if (s.finishedAt !== undefined && now() - s.finishedAt > SIGN_TIMEOUT_MS) sessions.delete(id);
  };

  return {
    start(req: DeployRequest): string {
      sweep();
      if (live() >= MAX_LIVE_DEPLOYS) throw new Error("BUSY");
      const id = crypto.randomUUID();
      const s: Session = { state: { status: "building", step: 1, total: DEPLOY_STEPS } };
      sessions.set(id, s);
      const wallet: MeshFormatWallet = {
        getChangeAddress: async () => req.guardianAddress,
        signTxWitnesses: (tx: string) =>
          new Promise<string>((resolve, reject) => {
            const step = s.state.step;
            const timer = setTimeout(() => reject(new Error("No signature in time; start again")), SIGN_TIMEOUT_MS);
            s.answer = { resolve, reject, timer };
            s.state = { status: "sign", step, total: DEPLOY_STEPS, tx };
          }),
      };
      run(wallet, req).then(
        (d) => {
          s.state = { status: "done", step: DEPLOY_STEPS, total: DEPLOY_STEPS, vaultId: onDone(req, d) };
          s.finishedAt = now();
        },
        (e: unknown) => {
          const error = isBrankasError(e)
            ? { code: e.code, message: e.message }
            : { code: "DEPLOY_FAILED", message: e instanceof Error ? e.message.slice(0, 300) : "Deploy failed" };
          s.state = { status: "failed", step: s.state.step, total: DEPLOY_STEPS, error };
          s.finishedAt = now();
        },
      );
      return id;
    },

    state(id: string): DeployState | undefined {
      return sessions.get(id)?.state;
    },

    /** The browser's witness set for the transaction of `step`. */
    sign(id: string, step: number, witnesses: string): boolean {
      const s = sessions.get(id);
      if (!s || s.state.status !== "sign" || s.state.step !== step || !s.answer) return false;
      const { resolve, timer } = s.answer;
      clearTimeout(timer);
      s.answer = undefined;
      s.state = { status: "building", step: Math.min(step + 1, DEPLOY_STEPS), total: DEPLOY_STEPS };
      resolve(witnesses);
      return true;
    },

    /** The user declined in the wallet: stop this deploy. */
    cancel(id: string): boolean {
      const s = sessions.get(id);
      if (!s?.answer) return false;
      clearTimeout(s.answer.timer);
      s.answer.reject(new Error("Signing declined in the wallet"));
      s.answer = undefined;
      return true;
    },
  };
}
