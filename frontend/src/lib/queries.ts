"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type Alert, ApiError, api, type BuildRequest, type VaultDetail, type VaultSummary } from "./api";
import { signedBody, useWallet } from "./wallet";

// All data access goes through these hooks (design doc: components never
// call fetch). Vault state and alerts poll every 10 s (Providers default).

export const useHealth = () =>
  useQuery({ queryKey: ["health"], queryFn: () => api<{ network: string; provider: string }>("/health") });

export const useVaults = (pkh: string | null) =>
  useQuery({
    queryKey: ["vaults", pkh],
    queryFn: () => api<VaultSummary[]>(pkh ? `/vaults?member=${pkh}` : "/vaults"),
  });

export const useVault = (id: string) => useQuery({ queryKey: ["vault", id], queryFn: () => api<VaultDetail>(`/vaults/${id}`) });

export const useAlerts = (id: string) => useQuery({ queryKey: ["alerts", id], queryFn: () => api<Alert[]>(`/vaults/${id}/alerts`) });

export function useAck(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (alertId: number) =>
      api(`/vaults/${id}/alerts/${alertId}/ack`, { method: "POST", body: await signedBody("ack", id, { alertId }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["alerts", id] }),
  });
}

export function useAllowlist(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (entries: { address: string; label: string }[]) =>
      api(`/vaults/${id}/allowlist`, { method: "PUT", body: await signedBody("allowlist", id, { entries }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vault", id] }),
  });
}

/** Build on the backend, sign in the wallet (CIP-30, partial), submit through the backend. */
export function useVaultAction(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (request: BuildRequest) => {
      const { api: wallet, address } = useWallet.getState();
      if (!wallet || !address) throw new Error("NO_WALLET");
      const built = await api<{ tx: string; txHash: string }>("/tx/build", {
        method: "POST",
        body: JSON.stringify({ vaultId: id, payer: address, request }),
      });
      let witness: string;
      try {
        witness = await wallet.signTx(built.tx, true);
      } catch {
        throw new Error("WALLET_REJECTED");
      }
      return api<{ txHash: string }>("/chain/submit", {
        method: "POST",
        body: JSON.stringify({ tx: built.tx, witnesses: [witness] }),
      });
    },
    onSuccess: () => {
      // The indexer needs a block; refresh now and again shortly.
      for (const delay of [0, 8_000, 20_000]) {
        setTimeout(() => {
          qc.invalidateQueries({ queryKey: ["vault", id] });
          qc.invalidateQueries({ queryKey: ["alerts", id] });
        }, delay);
      }
    },
  });
}

export type DeployState =
  | { status: "building"; step: number; total: number }
  | { status: "sign"; step: number; total: number; tx: string }
  | { status: "done"; step: number; total: number; vaultId: string }
  | { status: "failed"; step: number; total: number; error: { code: string; message: string } };

export interface NewVault {
  label: string;
  owner: string;
  maxInstant: string;
  intervalMs: number;
  delayMs: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Create a vault (spec §15 M2): the backend builds each of the six deploy
 * transactions in turn; the connected wallet (the guardian) signs each one.
 */
export function useCreateVault(onProgress: (s: DeployState) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: NewVault): Promise<string> => {
      const { api: wallet, address } = useWallet.getState();
      if (!wallet || !address) throw new Error("NO_WALLET");
      const { id } = await api<{ id: string }>("/deploys", {
        method: "POST",
        body: JSON.stringify({ ...input, guardian: address }),
      });
      let signed = 0;
      for (;;) {
        const st = await api<DeployState>(`/deploys/${id}`);
        onProgress(st);
        if (st.status === "done") return st.vaultId;
        if (st.status === "failed") throw new ApiError(st.error.code, st.error.message);
        if (st.status === "sign" && st.step > signed) {
          let witnesses: string;
          try {
            witnesses = await wallet.signTx(st.tx, true);
          } catch {
            await api(`/deploys/${id}/cancel`, { method: "POST" }).catch(() => {});
            throw new Error("WALLET_REJECTED");
          }
          await api(`/deploys/${id}/sign`, { method: "POST", body: JSON.stringify({ step: st.step, witnesses }) });
          signed = st.step;
          continue;
        }
        await sleep(2_000);
      }
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vaults"] }),
  });
}
