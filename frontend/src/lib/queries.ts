"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type Alert, api, type BuildRequest, type VaultDetail, type VaultSummary } from "./api";
import { useWallet } from "./wallet";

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
    mutationFn: (alertId: number) => api(`/vaults/${id}/alerts/${alertId}/ack`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["alerts", id] }),
  });
}

export function useAllowlist(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (entries: { address: string; label: string }[]) =>
      api(`/vaults/${id}/allowlist`, { method: "PUT", body: JSON.stringify({ entries }) }),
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
