"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Notice, Stat, useNow } from "@/components/ui";
import type { BuildRequest, PendingEntry } from "@/lib/api";
import { countdown, formatAda, humanError, localTime, parseAda, shortAddress } from "@/lib/format";
import { useVault, useVaultAction } from "@/lib/queries";
import { useWallet } from "@/lib/wallet";

export default function VaultPage() {
  const { id } = useParams<{ id: string }>();
  const vault = useVault(id);
  const action = useVaultAction(id);
  const connected = useWallet((s) => s.address !== null);
  const now = useNow();

  if (vault.isLoading) return <p className="text-muted">Memuat vault…</p>;
  if (vault.error || !vault.data) return <Notice kind="error">{humanError(vault.error)}</Notice>;
  const { view, label, allowlist } = vault.data;
  const names = new Map(allowlist.map((a) => [a.address, a.label]));

  const max = BigInt(view.period.maxInstant);
  const used = BigInt(view.period.used);
  const pct = max > 0n ? Number((used * 1000n) / max) / 10 : 0;
  const periodLeft = Number(view.period.end) - now;
  const hasCancelled = view.pending.some((p) => p.status === "cancelled");
  const run = (r: BuildRequest) => action.mutate(r);
  const busy = action.isPending || !connected;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="label">Vault</p>
          <h1 className="text-3xl font-semibold tracking-tight">{label}</h1>
        </div>
        <Link href={`/vault/${id}/guardian`} className="btn">
          Panel guardian
        </Link>
      </div>

      {view.frozen && (
        <div className="panel border-alarm p-4 text-alarm" role="alert">
          Vault dibekukan guardian. Semua penarikan ditolak sampai guardian mencairkannya. Deposit tetap bisa.
        </div>
      )}

      <section className="panel grid gap-6 p-6 sm:grid-cols-3">
        <Stat label="Saldo" value={`${formatAda(view.balance)} ADA`} />
        <Stat
          label="Sisa batas periode ini"
          value={`${formatAda(view.period.remaining)} ADA`}
          sub={`dari ${formatAda(max)} ADA · periode baru dalam ${countdown(periodLeft)}`}
        />
        <Stat
          label="Jeda antrean"
          value={countdown(BigInt(view.params.delay))}
          sub={`maks ${view.params.maxPending} entri`}
        />
        <div className="sm:col-span-3">
          <div
            className="h-2 overflow-hidden rounded-full bg-ink-3"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Pemakaian batas periode"
          >
            <div
              className={`h-full rounded-full ${pct >= 80 ? "bg-warn" : "bg-brass"}`}
              style={{ width: `${Math.min(100, pct)}%` }}
            />
          </div>
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-semibold">Antrean penarikan besar</h2>
          {hasCancelled && (
            <button type="button" className="btn" disabled={busy} onClick={() => run({ action: "prune" })}>
              Bersihkan entri batal
            </button>
          )}
        </div>
        {view.pending.length === 0 ? (
          <p className="panel p-5 text-sm text-muted">Antrean kosong.</p>
        ) : (
          <ul className="space-y-2">
            {view.pending.map((p) => (
              <QueueRow
                key={p.id}
                entry={p}
                now={now}
                name={names.get(p.recipient)}
                disabled={busy || view.frozen}
                onExecute={() => run({ action: "execute", id: p.id })}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="grid gap-4 md:grid-cols-3">
        <AmountForm
          title="Deposit"
          hint="Siapa saja boleh menambah lovelace. Token tidak diterima."
          button="Deposit"
          disabled={busy}
          onSubmit={(amount) => run({ action: "deposit", amount })}
        />
        <AmountForm
          title="Tarik kecil"
          hint={`Langsung cair. Sisa ${formatAda(view.period.remaining)} ADA periode ini.`}
          button="Tarik"
          withRecipient
          disabled={busy || view.frozen}
          onSubmit={(amount, recipient) => run({ action: "instant", amount, recipient: recipient! })}
        />
        <AmountForm
          title="Ajukan tarik besar"
          hint={`Cair setelah jeda ${countdown(BigInt(view.params.delay))}. Guardian bisa membatalkan.`}
          button="Ajukan"
          withRecipient
          disabled={busy || view.frozen}
          onSubmit={(amount, recipient) => run({ action: "queue", amount, recipient: recipient! })}
        />
      </section>

      <div aria-live="polite">
        {!connected && <Notice kind="error">Hubungkan wallet pemilik untuk bertransaksi.</Notice>}
        {action.isPending && <p className="text-sm text-muted">Membangun transaksi dan menunggu tanda tangan di wallet…</p>}
        {action.error && <Notice kind="error">{humanError(action.error)}</Notice>}
        {action.data && (
          <Notice kind="ok">
            Terkirim: <span className="num">{shortAddress(action.data.txHash)}</span>. Tampilan diperbarui setelah blok berikutnya.
          </Notice>
        )}
      </div>
    </div>
  );
}

function QueueRow({
  entry,
  now,
  name,
  disabled,
  onExecute,
}: {
  entry: PendingEntry;
  now: number;
  name?: string;
  disabled: boolean;
  onExecute: () => void;
}) {
  const left = Number(entry.releaseAfter) - now;
  const status = entry.status === "cancelled" ? "cancelled" : left <= 0 ? "ready" : "waiting";
  const badge = {
    waiting: ["Menunggu", "text-warn border-warn"],
    ready: ["Siap cair", "text-ok border-ok"],
    cancelled: ["Dibatalkan", "text-alarm border-alarm"],
  }[status];
  return (
    <li className="panel flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="space-y-0.5">
        <p className="num text-lg font-semibold">{formatAda(entry.amount)} ADA</p>
        <p className="text-sm text-muted">
          ke {name ? <span className="text-paper">{name}</span> : <span className="num">{shortAddress(entry.recipient)}</span>} ·
          #{entry.id} · cair {localTime(entry.releaseAfter)}
        </p>
      </div>
      <div className="flex items-center gap-3">
        <span className={`rounded-full border px-2.5 py-0.5 text-xs ${badge[1]}`}>
          {badge[0]}
          {status === "waiting" && <span className="num"> · {countdown(left)}</span>}
        </span>
        {status === "ready" && (
          <button type="button" className="btn btn-brass" disabled={disabled} onClick={onExecute}>
            Cairkan
          </button>
        )}
      </div>
    </li>
  );
}

function AmountForm({
  title,
  hint,
  button,
  withRecipient,
  disabled,
  onSubmit,
}: {
  title: string;
  hint: string;
  button: string;
  withRecipient?: boolean;
  disabled: boolean;
  onSubmit: (lovelace: string, recipient?: string) => void;
}) {
  const [amount, setAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const fieldId = title.replace(/\s+/g, "-").toLowerCase();
  return (
    <form
      className="panel space-y-3 p-5"
      onSubmit={(e) => {
        e.preventDefault();
        const lovelace = parseAda(amount);
        if (!lovelace) return setErr("Masukkan jumlah ADA yang valid.");
        if (withRecipient && !/^addr_test1[0-9a-z]{20,}$/.test(recipient.trim())) {
          return setErr("Masukkan alamat preprod (addr_test1…).");
        }
        setErr(null);
        onSubmit(lovelace, withRecipient ? recipient.trim() : undefined);
      }}
    >
      <h3 className="font-semibold">{title}</h3>
      <p className="text-xs text-muted">{hint}</p>
      {withRecipient && (
        <div className="space-y-1">
          <label className="label" htmlFor={`${fieldId}-to`}>
            Penerima
          </label>
          <input
            id={`${fieldId}-to`}
            className="field num"
            placeholder="addr_test1…"
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
          />
        </div>
      )}
      <div className="space-y-1">
        <label className="label" htmlFor={`${fieldId}-amt`}>
          Jumlah (ADA)
        </label>
        <input
          id={`${fieldId}-amt`}
          className="field num"
          inputMode="decimal"
          placeholder="0"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </div>
      {err && <Notice kind="error">{err}</Notice>}
      <button type="submit" className="btn btn-brass w-full" disabled={disabled}>
        {button}
      </button>
    </form>
  );
}
