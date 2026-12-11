"use client";

import Link from "next/link";
import { useState } from "react";
import { Notice } from "@/components/ui";
import { humanError, parseAda, shortAddress } from "@/lib/format";
import { type DeployState, useCreateVault, useHealth } from "@/lib/queries";
import { useWallet } from "@/lib/wallet";

const STEPS = [
  "Prepare the seed UTxOs",
  "Publish reference scripts (1 of 2)",
  "Publish reference scripts (2 of 2)",
  "Launch the owner settings",
  "Launch the guardian settings",
  "Mint the vault",
];

// Defaults per network (spec §4.5): a devnet runs minutes, preprod hours.
const DEFAULTS = {
  devnet: { periodMin: "5", delayMin: "1" },
  other: { periodMin: "60", delayMin: "10" },
};

export default function NewVault() {
  const address = useWallet((s) => s.address);
  const health = useHealth();
  const d = health.data?.network === "devnet" ? DEFAULTS.devnet : DEFAULTS.other;
  const [label, setLabel] = useState("");
  const [owner, setOwner] = useState("");
  const [cap, setCap] = useState("50");
  const [period, setPeriod] = useState<string | null>(null);
  const [delay, setDelay] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [progress, setProgress] = useState<DeployState | null>(null);
  const create = useCreateVault(setProgress);

  const periodMin = period ?? d.periodMin;
  const delayMin = delay ?? d.delayMin;
  const running = create.isPending;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const maxInstant = cap.trim() === "0" ? "0" : parseAda(cap);
    const minutes = (v: string) => (/^\d{1,6}$/.test(v.trim()) ? Number(v) * 60_000 : null);
    const intervalMs = minutes(periodMin);
    const delayMs = minutes(delayMin);
    if (!label.trim()) return setFormError("Give the vault a name.");
    if (!/^addr_test1[0-9a-z]{20,}$/.test(owner.trim())) return setFormError("Enter the owner's preprod address (addr_test1…).");
    if (maxInstant === null) return setFormError("Enter a valid ADA amount for the limit.");
    if (!intervalMs || !delayMs) return setFormError("Period and delay are whole minutes, at least 1.");
    setFormError(null);
    setProgress(null);
    create.mutate({ label: label.trim(), owner: owner.trim(), maxInstant, intervalMs, delayMs });
  };

  return (
    <div className="space-y-6">
      <div>
        <p className="label">New vault</p>
        <h1 className="text-3xl font-semibold tracking-tight">Create a vault for someone you guard</h1>
        <p className="mt-2 max-w-2xl text-sm text-muted">
          The connected wallet becomes the guardian: it pays, signs six transactions, and can later freeze the vault or cancel
          its queue. The owner is another wallet that spends from the vault. About 120 tADA: 3 in fees and about 117 held in
          reference scripts, which the guardian can reclaim when the vault is retired.
        </p>
      </div>

      {!address && <Notice kind="error">Connect the guardian wallet first.</Notice>}

      {create.isSuccess ? (
        <section className="panel space-y-3 p-6">
          <h2 className="text-xl font-semibold text-ok">Vault created</h2>
          <p className="text-sm text-muted">
            Share the vault page with the owner. They connect their wallet there to deposit and withdraw.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link className="btn btn-brass" href={`/vault/${create.data}/guardian`}>
              Open the guardian panel
            </Link>
            <Link className="btn" href={`/vault/${create.data}`}>
              Owner's vault page
            </Link>
          </div>
        </section>
      ) : (
        <form className="panel grid gap-4 p-6 sm:grid-cols-2" onSubmit={submit}>
          <Field id="label" label="Vault name" value={label} onChange={setLabel} placeholder="e.g. Family savings" />
          <Field id="owner" label="Owner address" value={owner} onChange={setOwner} placeholder="addr_test1…" mono />
          <Field id="cap" label="Instant limit per period (ADA)" value={cap} onChange={setCap} mono />
          <div className="grid grid-cols-2 gap-4">
            <Field id="period" label="Period (minutes)" value={periodMin} onChange={setPeriod} mono />
            <Field id="delay" label="Queue delay (minutes)" value={delayMin} onChange={setDelay} mono />
          </div>
          <div className="space-y-2 sm:col-span-2">
            {address && (
              <p className="text-xs text-muted">
                Guardian: <span className="num">{shortAddress(address)}</span> (this wallet)
              </p>
            )}
            {formError && <Notice kind="error">{formError}</Notice>}
            <button type="submit" className="btn btn-brass" disabled={!address || running}>
              {running ? "Creating…" : "Create vault"}
            </button>
          </div>
        </form>
      )}

      {(running || progress || create.error) && (
        <section className="panel space-y-3 p-6" aria-live="polite">
          <h2 className="font-semibold">Progress</h2>
          <ol className="space-y-1.5">
            {STEPS.map((name, i) => {
              const n = i + 1;
              const done = progress ? n < progress.step || progress.status === "done" : false;
              const current = progress && !done && n === progress.step && progress.status !== "failed";
              return (
                <li key={name} className={`flex items-center gap-3 text-sm ${done ? "text-ok" : current ? "text-paper" : "text-muted"}`}>
                  <span className="num w-5 text-right">{done ? "✓" : n}</span>
                  <span>{name}</span>
                  {current && (
                    <span className="text-xs text-brass">
                      {progress.status === "sign" ? "sign in your wallet" : "building and confirming…"}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
          {create.error && <Notice kind="error">{humanError(create.error)}</Notice>}
        </section>
      )}
    </div>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  placeholder,
  mono,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
}) {
  return (
    <div className="space-y-1">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className={`field ${mono ? "num" : ""}`}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}
