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

  if (vault.isLoading) return <p className="text-muted">Loading vault…</p>;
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
          Guardian panel
        </Link>
      </div>

      {view.frozen && (
        <div className="panel border-alarm p-4 text-alarm" role="alert">
          The guardian has frozen this vault. Every withdrawal is refused until the guardian unfreezes it. Deposits still work.
        </div>
      )}

      <section className="panel grid gap-6 p-6 sm:grid-cols-3">
        <Stat label="Balance" value={`${formatAda(view.balance)} ADA`} />
        <Stat
          label="Left this period"
          value={`${formatAda(view.period.remaining)} ADA`}
          sub={`of ${formatAda(max)} ADA · new period in ${countdown(periodLeft)}`}
        />
        <Stat
          label="Queue delay"
          value={countdown(BigInt(view.params.delay))}
          sub={`max ${view.params.maxPending} entries`}
        />
        <div className="sm:col-span-3">
          <div
            className="h-2 overflow-hidden rounded-full bg-ink-3"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Period limit used"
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
          <h2 className="text-xl font-semibold">Large-withdrawal queue</h2>
          {hasCancelled && (
            <button type="button" className="btn" disabled={busy} onClick={() => run({ action: "prune" })}>
              Prune cancelled entries
            </button>
          )}
        </div>
        {view.pending.length === 0 ? (
          <p className="panel p-5 text-sm text-muted">The queue is empty.</p>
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
          hint="Anyone can add ADA. Other tokens are not accepted."
          button="Deposit"
          disabled={busy}
          onSubmit={(amount) => run({ action: "deposit", amount })}
        />
        <AmountForm
          title="Small withdrawal"
          hint={`Goes out at once. ${formatAda(view.period.remaining)} ADA left this period.`}
          button="Withdraw"
          withRecipient
          disabled={busy || view.frozen}
          onSubmit={(amount, recipient) => run({ action: "instant", amount, recipient: recipient! })}
        />
        <AmountForm
          title="Queue a large withdrawal"
          hint={`Releases after a ${countdown(BigInt(view.params.delay))} delay. The guardian can cancel it.`}
          button="Queue"
          withRecipient
          disabled={busy || view.frozen}
          onSubmit={(amount, recipient) => run({ action: "queue", amount, recipient: recipient! })}
        />
      </section>

      <div aria-live="polite">
        {!connected && <Notice kind="error">Connect the owner wallet to make transactions.</Notice>}
        {action.isPending && <p className="text-sm text-muted">Building the transaction and waiting for your wallet to sign…</p>}
        {action.error && <Notice kind="error">{humanError(action.error)}</Notice>}
        {action.data && (
          <Notice kind="ok">
            Submitted: <span className="num">{shortAddress(action.data.txHash)}</span>. The view updates after the next block.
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
    waiting: ["Waiting", "text-warn border-warn"],
    ready: ["Ready", "text-ok border-ok"],
    cancelled: ["Cancelled", "text-alarm border-alarm"],
  }[status];
  return (
    <li className="panel flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="space-y-0.5">
        <p className="num text-lg font-semibold">{formatAda(entry.amount)} ADA</p>
        <p className="text-sm text-muted">
          to {name ? <span className="text-paper">{name}</span> : <span className="num">{shortAddress(entry.recipient)}</span>} ·
          #{entry.id} · releases {localTime(entry.releaseAfter)}
        </p>
      </div>
      <div className="flex items-center gap-3">
        <span className={`rounded-full border px-2.5 py-0.5 text-xs ${badge[1]}`}>
          {badge[0]}
          {status === "waiting" && <span className="num"> · {countdown(left)}</span>}
        </span>
        {status === "ready" && (
          <button type="button" className="btn btn-brass" disabled={disabled} onClick={onExecute}>
            Execute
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
        if (!lovelace) return setErr("Enter a valid ADA amount.");
        if (withRecipient && !/^addr_test1[0-9a-z]{20,}$/.test(recipient.trim())) {
          return setErr("Enter a preprod address (addr_test1…).");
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
            Recipient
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
          Amount (ADA)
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
