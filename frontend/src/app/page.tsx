"use client";

import Link from "next/link";
import { shortAddress } from "@/lib/format";
import { useVaults } from "@/lib/queries";
import { useWallet } from "@/lib/wallet";

const STEPS = [
  ["Small withdrawals", "Go out at once, but the total per period is capped. A leaked key can take no more than that."],
  ["Large withdrawals", "Wait in a delayed queue. The funds stay in the vault until the delay has passed."],
  ["Guardian", "A separate key that can freeze the vault or cancel the queue before anything leaves."],
];

export default function Home() {
  const pkh = useWallet((s) => s.pkh);
  const vaults = useVaults(pkh);

  return (
    <div className="space-y-10">
      <section className="space-y-4 pt-6">
        <p className="label">A Cardano vault with an emergency brake</p>
        <h1 className="max-w-2xl text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">
          A leaked key <span className="text-brass">should not mean</span> an empty wallet.
        </h1>
        <p className="max-w-xl text-muted">
          Brankas caps withdrawals per period, holds large withdrawals in a delayed queue, and gives a guardian time to
          freeze the vault or cancel.
        </p>
        <Link className="btn btn-brass inline-flex" href="/new">
          Create a vault
        </Link>
      </section>

      <section className="grid gap-3 sm:grid-cols-3">
        {STEPS.map(([title, text], i) => (
          <div key={title} className="panel p-5">
            <p className="num text-sm text-brass">0{i + 1}</p>
            <h2 className="mt-2 font-semibold">{title}</h2>
            <p className="mt-1 text-sm text-muted">{text}</p>
          </div>
        ))}
      </section>

      <section className="space-y-3">
        <div className="flex items-end justify-between">
          <h2 className="text-xl font-semibold">{pkh ? "Your vaults" : "Registered vaults"}</h2>
          {!pkh && <p className="text-sm text-muted">Connect a wallet to see your role.</p>}
        </div>
        {vaults.isLoading && <p className="text-muted">Loading…</p>}
        {vaults.error && <p className="text-alarm">Backend unreachable. Run `just frontend`.</p>}
        {vaults.data?.length === 0 && (
          <div className="panel p-6 text-sm text-muted">
            {pkh
              ? "This wallet is not the owner or guardian of any vault."
              : "No vaults yet. Create one with the button above."}
          </div>
        )}
        <ul className="space-y-2">
          {vaults.data?.map((v) => (
            <li key={v.id} className="panel flex flex-wrap items-center justify-between gap-3 p-4">
              <div>
                <p className="font-semibold">{v.label}</p>
                <p className="num text-xs text-muted">{shortAddress(v.walletAddress)}</p>
              </div>
              <div className="flex gap-2">
                {(v.roles.length === 0 || v.roles.includes("owner")) && (
                  <Link className="btn btn-brass" href={`/vault/${v.id}`}>
                    Open vault
                  </Link>
                )}
                {(v.roles.length === 0 || v.roles.includes("guardian")) && (
                  <Link className="btn" href={`/vault/${v.id}/guardian`}>
                    Guardian panel
                  </Link>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
