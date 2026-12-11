"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { shortAddress } from "@/lib/format";
import { useHealth } from "@/lib/queries";
import { type InstalledWallet, installedWallets, useWallet } from "@/lib/wallet";

export function WalletBar() {
  const { address, pkh, networkId, error, connect, disconnect } = useWallet();
  const health = useHealth();
  const [wallets, setWallets] = useState<InstalledWallet[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    // Extensions inject window.cardano after load.
    const t = setTimeout(() => {
      setWallets(installedWallets());
      const last = localStorage.getItem("brankas.wallet");
      if (last && window.cardano?.[last]) void connect(last);
    }, 300);
    return () => clearTimeout(t);
  }, [connect]);

  const wrongNetwork = networkId !== null && networkId !== 0;

  return (
    <header className="border-b border-line bg-ink/80 backdrop-blur">
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-5 py-3">
        <Link href="/" className="flex items-center gap-2.5">
          <span aria-hidden className="grid h-8 w-8 place-items-center rounded-lg border border-brass text-brass num text-sm">
            B
          </span>
          <span className="text-lg font-semibold tracking-tight">Brankas</span>
          {health.data && (
            <span className="rounded-full border border-line px-2 py-0.5 text-xs text-muted num">{health.data.network}</span>
          )}
        </Link>
        <div className="relative flex items-center gap-3">
          {address ? (
            <>
              <span className="hidden text-sm text-muted sm:inline num" title={address}>
                {shortAddress(address)}
              </span>
              <button type="button" className="btn" onClick={disconnect}>
                Disconnect
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-brass" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
              Connect wallet
            </button>
          )}
          {open && !address && (
            <div className="panel absolute right-0 top-12 z-10 w-64 p-2">
              {wallets.length === 0 ? (
                <p className="p-3 text-sm text-muted">
                  No CIP-30 wallet found. Install Lace, Eternl or another preprod wallet.
                </p>
              ) : (
                wallets.map((w) => (
                  <button
                    type="button"
                    key={w.key}
                    className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-ink-3"
                    onClick={() => {
                      setOpen(false);
                      void connect(w.key);
                    }}
                  >
                    {/* biome-ignore lint/performance/noImgElement: wallet icons are data URIs */}
                    <img src={w.icon} alt="" className="h-5 w-5" />
                    <span className="text-sm">{w.name}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>
      {(error || wrongNetwork || (address && !pkh)) && (
        <p className="mx-auto max-w-5xl px-5 pb-3 text-sm text-alarm">
          {error ?? (wrongNetwork ? "This wallet is on mainnet. Switch it to preprod." : "This wallet's address is not an ordinary key address.")}
        </p>
      )}
    </header>
  );
}
