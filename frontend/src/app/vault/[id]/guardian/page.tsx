"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Notice, Stat, useNow } from "@/components/ui";
import { countdown, formatAda, humanError, localTime, shortAddress } from "@/lib/format";
import { useAck, useAlerts, useAllowlist, useVault, useVaultAction } from "@/lib/queries";
import { useWallet } from "@/lib/wallet";

const SEVERITY = {
  critical: ["Critical", "border-alarm text-alarm"],
  warning: ["Warning", "border-warn text-warn"],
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

  if (vault.isLoading) return <p className="text-muted">Loading…</p>;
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
          <p className="label">Guardian panel</p>
          <h1 className="text-3xl font-semibold tracking-tight">{label}</h1>
        </div>
        <Link href={`/vault/${id}`} className="btn">
          To vault
        </Link>
      </div>

      {!isGuardian && (
        <Notice kind="error">
          Connect the guardian wallet ({shortAddress(guardian)}) to freeze, cancel, edit known recipients or mark alerts read. You can still read this page.
        </Notice>
      )}

      <section className="panel grid gap-6 p-6 sm:grid-cols-3">
        <Stat
          label="Status"
          value={<span className={view.frozen ? "text-alarm" : "text-ok"}>{view.frozen ? "Frozen" : "Active"}</span>}
        />
        <Stat label="Live queue entries" value={live.length} sub={`${formatAda(view.balance)} ADA in the vault`} />
        <Stat
          label="Cancel before"
          value={view.cancelBefore === "0" ? "—" : localTime(view.cancelBefore)}
          sub="Entries created before this time can never be executed"
        />
      </section>

      <section className="panel space-y-4 p-6">
        <h2 className="text-xl font-semibold">Emergency actions</h2>
        <p className="text-sm text-muted">
          Each action is proposed, then applied in Settings Guard. The vault itself is not touched; the rule applies to the next withdrawal.
        </p>
        {proposal ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brass p-4">
            <p className="text-sm">
              Pending proposal:{" "}
              <strong>
                {proposal.value?.frozen ? "freeze" : "unfreeze"}
                {proposal.value && proposal.value.cancelBefore !== view.cancelBefore ? " + cancel the queue" : ""}
              </strong>
              {applyIn > 0 && <span className="num text-muted"> · can be applied in {countdown(applyIn)}</span>}
            </p>
            <button
              type="button"
              className="btn btn-brass"
              disabled={busy || applyIn > 0}
              onClick={() => action.mutate({ action: "apply" })}
            >
              Apply
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {view.frozen ? (
              <button type="button" className="btn" disabled={busy} onClick={() => action.mutate({ action: "unfreeze" })}>
                Unfreeze
              </button>
            ) : (
              <button type="button" className="btn btn-alarm" disabled={busy} onClick={() => action.mutate({ action: "freeze" })}>
                Freeze vault
              </button>
            )}
            <button
              type="button"
              className="btn btn-alarm"
              disabled={busy || live.length === 0}
              onClick={() => action.mutate({ action: "cancelAll" })}
            >
              Cancel all queued ({live.length})
            </button>
          </div>
        )}
        <div aria-live="polite">
          {action.isPending && <p className="text-sm text-muted">Building the transaction and waiting for the signature…</p>}
          {action.error && <Notice kind="error">{humanError(action.error)}</Notice>}
          {action.data && <Notice kind="ok">Submitted: {shortAddress(action.data.txHash)}</Notice>}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">
          Alerts {open.length > 0 && <span className="num text-alarm">({open.length})</span>}
        </h2>
        {alerts.data?.length === 0 && <p className="panel p-5 text-sm text-muted">Nothing has happened yet.</p>}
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
                <button type="button" className="btn" disabled={!isGuardian || ack.isPending} onClick={() => ack.mutate(a.id)}>
                  Mark as read
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>

      {ack.error && <Notice kind="error">{humanError(ack.error)}</Notice>}
      <Allowlist id={id} current={vault.data.allowlist} canEdit={isGuardian} />
    </div>
  );
}

function Allowlist({ id, current, canEdit }: { id: string; current: { address: string; label: string }[]; canEdit: boolean }) {
  const save = useAllowlist(id);
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const set = (entries: typeof current) => save.mutate(entries);
  return (
    <section className="panel space-y-3 p-6">
      <h2 className="text-xl font-semibold">Known recipients</h2>
      <p className="text-sm text-muted">
        Queueing to an address outside this list raises a critical alert. Changes are signed by the guardian wallet.
      </p>
      <ul className="space-y-1">
        {current.map((e) => (
          <li key={e.address} className="flex items-center justify-between gap-3 text-sm">
            <span>
              {e.label} <span className="num text-muted">{shortAddress(e.address)}</span>
            </span>
            <button
              type="button"
              className="text-xs text-alarm hover:underline disabled:opacity-40"
              disabled={!canEdit || save.isPending}
              onClick={() => set(current.filter((x) => x !== e))}
            >
              Remove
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
        <input className="field num" aria-label="Address" placeholder="addr_test1…" value={address} onChange={(e) => setAddress(e.target.value)} />
        <input className="field" aria-label="Name" placeholder="Name, e.g. Treasury" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="btn" disabled={!canEdit || save.isPending}>
          Add
        </button>
      </form>
      {save.error && <Notice kind="error">{humanError(save.error)}</Notice>}
    </section>
  );
}
