"use client";

import { create } from "zustand";

// CIP-30 straight from window.cardano: the browser only reads the address and
// signs. Transactions are built by the backend; no keys leave the wallet.

interface Cip30Api {
  getNetworkId(): Promise<number>;
  getChangeAddress(): Promise<string>;
  signTx(tx: string, partialSign: boolean): Promise<string>;
  signData(address: string, payload: string): Promise<{ signature: string; key: string }>;
}
interface Cip30Wallet {
  name: string;
  icon: string;
  enable(): Promise<Cip30Api>;
}
declare global {
  interface Window {
    cardano?: Record<string, Cip30Wallet | undefined>;
  }
}

export interface InstalledWallet {
  key: string;
  name: string;
  icon: string;
}

export function installedWallets(): InstalledWallet[] {
  if (typeof window === "undefined" || !window.cardano) return [];
  return Object.entries(window.cardano)
    .filter(([, w]) => w && typeof w.enable === "function" && w.name)
    .map(([key, w]) => ({ key, name: w!.name, icon: w!.icon }));
}

/**
 * Payment key hash of a CIP-30 hex address: bytes 1..29 for base (types 0-3)
 * and enterprise (6, 7) addresses; null for a script payment credential.
 */
export function paymentKeyHash(hexAddress: string): string | null {
  const type = Number.parseInt(hexAddress[0] ?? "f", 16);
  const scriptPayment = type === 1 || type === 3 || type === 7;
  if (scriptPayment || ![0, 2, 6].includes(type) || hexAddress.length < 58) return null;
  return hexAddress.slice(2, 58).toLowerCase();
}

interface WalletState {
  key: string | null;
  api: Cip30Api | null;
  address: string | null;
  pkh: string | null;
  networkId: number | null;
  error: string | null;
  connect(key: string): Promise<void>;
  disconnect(): void;
}

export const useWallet = create<WalletState>((set) => ({
  key: null,
  api: null,
  address: null,
  pkh: null,
  networkId: null,
  error: null,
  async connect(key) {
    try {
      const w = window.cardano?.[key];
      if (!w) throw new Error("Wallet not found");
      const api = await w.enable();
      const [address, networkId] = await Promise.all([api.getChangeAddress(), api.getNetworkId()]);
      set({ key, api, address, pkh: paymentKeyHash(address), networkId, error: null });
      localStorage.setItem("brankas.wallet", key);
    } catch (e) {
      set({ error: e instanceof Error ? e.message : "Could not connect the wallet" });
    }
  },
  disconnect() {
    localStorage.removeItem("brankas.wallet");
    set({ key: null, api: null, address: null, pkh: null, networkId: null });
  },
}));

/**
 * A guardian write signed in the wallet (CIP-8, spec §15 M3): the backend
 * stores the `data` of exactly this message, if the vault's guardian signed it.
 */
export async function signedBody(action: string, vault: string, data: unknown) {
  const { api, address } = useWallet.getState();
  if (!api || !address) throw new Error("NO_WALLET");
  const message = JSON.stringify({ app: "brankas", action, vault, time: Date.now(), data });
  const payload = Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    const { signature, key } = await api.signData(address, payload);
    return JSON.stringify({ payload, signature, key });
  } catch {
    throw new Error("WALLET_REJECTED");
  }
}
