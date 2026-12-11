"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Notice, Stat, useNow } from "@/components/ui";
import { countdown, formatAda, humanError, localTime, shortAddress } from "@/lib/format";
import { useAck, useAlerts, useAllowlist, useVault, useVaultAction } from "@/lib/queries";
import { useWallet } from "@/lib/wallet";

const SEVERITY = {
  critical: ["Kritis", "border-alarm text-alarm"],
  warning: ["Perhatian", "border-warn text-warn"],
  info: ["Info", "border-line text-muted"],
} as const;

export default function GuardianPage() {
  const { id } = useParams<{ id: string }>();
  const vault = useVault(id);
  const alerts = useAlerts(id);
  const ack = useAck(id);
  const action = useVaultAction(id);
  const pkh = useWallet((s) => s.pkh);
  const now = useNow();

  if (vault.isLoading) return <p className="text-muted">Memuat…</p>;
  if (vault.error || !vault.data) return <Notice kind="error">{humanError(vault.error)}</Notice>;
  const { view, label, guardian } = vault.data;
  const isGuardian = pkh === guardian;
  const proposal = view.guard.proposal;
  const applyIn = proposal ? Number(proposal.applyAfter) - now : 0;
  const live = view.pending.filter((p) => p.status !== "cancelled");
  const busy = action.isPending || !isGuardian;
  const open = alerts.data?.filter((a) => a.acknowledgedAt === null) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="label">Panel guardian</p>
          <h1 className="text-3xl font-semibold tracking-tight">{label}</h1>
        </div>
        <Link href={`/vault/${id}`} className="btn">
          Ke vault
        </Link>
      </div>

      {!isGuardian && (
        <Notice kind="error">
          Hubungkan wallet guardian ({shortAddress(guardian)}) untuk membekukan atau membatalkan. Tampilan ini tetap bisa dibaca.
        </Notice>
      )}

      <section className="panel grid gap-6 p-6 sm:grid-cols-3">
        <Stat
          label="Status"
          value={<span className={view.frozen ? "text-alarm" : "text-ok"}>{view.frozen ? "Beku" : "Aktif"}</span>}
        />
        <Stat label="Antrean aktif" value={live.length} sub={`${formatAda(view.balance)} ADA di vault`} />
        <Stat
          label="Batalkan sebelum"
          value={view.cancelBefore === "0" ? "—" : localTime(view.cancelBefore)}
          sub="Entri yang dibuat sebelum waktu ini tidak bisa dicairkan"
        />
      </section>

      <section className="panel space-y-4 p-6">
        <h2 className="text-xl font-semibold">Tindakan darurat</h2>
        <p className="text-sm text-muted">
          Setiap tindakan diusulkan lalu diterapkan di Settings Guard. Vault tidak disentuh; aturan berlaku di penarikan berikutnya.
        </p>
        {proposal ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brass p-4">
            <p className="text-sm">
              Usulan menunggu:{" "}
              <strong>
                {proposal.value?.frozen ? "bekukan" : "aktifkan"}
                {proposal.value && proposal.value.cancelBefore !== view.cancelBefore ? " + batalkan antrean" : ""}
              </strong>
              {applyIn > 0 && <span className="num text-muted"> · bisa diterapkan dalam {countdown(applyIn)}</span>}
            </p>
            <button
              type="button"
              className="btn btn-brass"
              disabled={busy || applyIn > 0}
              onClick={() => action.mutate({ action: "apply" })}
            >
              Terapkan
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {view.frozen ? (
              <button type="button" className="btn" disabled={busy} onClick={() => action.mutate({ action: "unfreeze" })}>
                Cairkan dari beku
              </button>
            ) : (
              <button type="button" className="btn btn-alarm" disabled={busy} onClick={() => action.mutate({ action: "freeze" })}>
                Bekukan vault
              </button>
            )}
            <button
              type="button"
              className="btn btn-alarm"
              disabled={busy || live.length === 0}
              onClick={() => action.mutate({ action: "cancelAll" })}
            >
              Batalkan semua antrean ({live.length})
            </button>
          </div>
        )}
        <div aria-live="polite">
          {action.isPending && <p className="text-sm text-muted">Membangun transaksi dan menunggu tanda tangan…</p>}
          {action.error && <Notice kind="error">{humanError(action.error)}</Notice>}
          {action.data && <Notice kind="ok">Terkirim: {shortAddress(action.data.txHash)}</Notice>}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">
          Peringatan {open.length > 0 && <span className="num text-alarm">({open.length})</span>}
        </h2>
        {alerts.data?.length === 0 && <p className="panel p-5 text-sm text-muted">Belum ada kejadian.</p>}
        <ul className="space-y-2">
          {alerts.data?.map((a) => (
            <li
              key={a.id}
              className={`panel flex items-start justify-between gap-3 p-4 ${a.acknowledgedAt ? "opacity-60" : ""}`}
            >
              <div className="space-y-1">
                <span className={`inline-block rounded-full border px-2 py-0.5 text-xs ${SEVERITY[a.severity][1]}`}>
                  {SEVERITY[a.severity][0]}
                </span>
                <p className="text-sm text-paper">{a.message}</p>
                <p className="num text-xs text-muted">{localTime(a.createdAt)}</p>
              </div>
              {a.acknowledgedAt === null && (
                <button type="button" className="btn" onClick={() => ack.mutate(a.id)}>
                  Tandai dibaca
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>

      <Allowlist id={id} current={vault.data.allowlist} />
    </div>
  );
}

function Allowlist({ id, current }: { id: string; current: { address: string; label: string }[] }) {
  const save = useAllowlist(id);
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const set = (entries: typeof current) => save.mutate(entries);
  return (
    <section className="panel space-y-3 p-6">
      <h2 className="text-xl font-semibold">Penerima dikenal</h2>
      <p className="text-sm text-muted">Antrean ke alamat di luar daftar ini memicu peringatan kritis.</p>
      <ul className="space-y-1">
        {current.map((e) => (
          <li key={e.address} className="flex items-center justify-between gap-3 text-sm">
            <span>
              {e.label} <span className="num text-muted">{shortAddress(e.address)}</span>
            </span>
            <button type="button" className="text-xs text-alarm hover:underline" onClick={() => set(current.filter((x) => x !== e))}>
              Hapus
            </button>
          </li>
        ))}
      </ul>
      <form
        className="grid gap-2 sm:grid-cols-[1fr_12rem_auto]"
        onSubmit={(e) => {
          e.preventDefault();
          if (!address.trim() || !name.trim()) return;
          set([...current.filter((x) => x.address !== address.trim()), { address: address.trim(), label: name.trim() }]);
          setAddress("");
          setName("");
        }}
      >
        <input className="field num" aria-label="Alamat" placeholder="addr_test1…" value={address} onChange={(e) => setAddress(e.target.value)} />
        <input className="field" aria-label="Nama" placeholder="Nama, mis. Bendahara" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="btn">
          Tambah
        </button>
      </form>
      {save.error && <Notice kind="error">{humanError(save.error)}</Notice>}
    </section>
  );
}
