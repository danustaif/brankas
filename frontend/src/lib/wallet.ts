"use client";

import { create } from "zustand";

// CIP-30 straight from window.cardano: the browser only reads the address and
// signs. Transactions are built by the backend; no keys leave the wallet.

interface Cip30Api {
  getNetworkId(): Promise<number>;
  getChangeAddress(): Promise<string>;
  signTx(tx: string, partialSign: boolean): Promise<string>;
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
      if (!w) throw new Error("Wallet tidak ditemukan");
      const api = await w.enable();
      const [address, networkId] = await Promise.all([api.getChangeAddress(), api.getNetworkId()]);
      set({ key, api, address, pkh: paymentKeyHash(address), networkId, error: null });
      localStorage.setItem("brankas.wallet", key);
    } catch (e) {
      set({ error: e instanceof Error ? e.message : "Gagal menghubungkan wallet" });
    }
  },
  disconnect() {
    localStorage.removeItem("brankas.wallet");
    set({ key: null, api: null, address: null, pkh: null, networkId: null });
  },
}));
