"use client";

import Link from "next/link";
import { shortAddress } from "@/lib/format";
import { useVaults } from "@/lib/queries";
import { useWallet } from "@/lib/wallet";

const STEPS = [
  ["Tarik kecil", "Langsung cair, tapi total per periode dibatasi. Key bocor hanya bisa mengambil sebatas itu."],
  ["Tarik besar", "Masuk antrean dengan jeda. Dana tetap di vault sampai jeda habis."],
  ["Guardian", "Key terpisah yang bisa membekukan vault atau membatalkan antrean sebelum cair."],
];

export default function Home() {
  const pkh = useWallet((s) => s.pkh);
  const vaults = useVaults(pkh);

  return (
    <div className="space-y-10">
      <section className="space-y-4 pt-6">
        <p className="label">Vault Cardano dengan rem darurat</p>
        <h1 className="max-w-2xl text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">
          Key bocor <span className="text-brass">tidak sama dengan</span> saldo habis.
        </h1>
        <p className="max-w-xl text-muted">
          Brankas membatasi penarikan per periode, menahan penarikan besar di antrean berjeda, dan memberi guardian waktu
          untuk membekukan atau membatalkan.
        </p>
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
          <h2 className="text-xl font-semibold">{pkh ? "Vault kamu" : "Vault terdaftar"}</h2>
          {!pkh && <p className="text-sm text-muted">Hubungkan wallet untuk melihat peranmu.</p>}
        </div>
        {vaults.isLoading && <p className="text-muted">Memuat…</p>}
        {vaults.error && <p className="text-alarm">Backend tidak terjangkau. Jalankan `just frontend`.</p>}
        {vaults.data?.length === 0 && (
          <div className="panel p-6 text-sm text-muted">
            {pkh
              ? "Wallet ini bukan pemilik atau guardian vault mana pun."
              : "Belum ada vault. Buat vault demo dengan `just deploy-preprod`."}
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
                    Buka vault
                  </Link>
                )}
                {(v.roles.length === 0 || v.roles.includes("guardian")) && (
                  <Link className="btn" href={`/vault/${v.id}/guardian`}>
                    Panel guardian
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
