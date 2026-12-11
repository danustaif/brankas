import { ApiError } from "./api";

/** The one place lovelace becomes ADA text (design doc: formatAda). */
export function formatAda(lovelace: bigint | string): string {
  const v = typeof lovelace === "string" ? BigInt(lovelace) : lovelace;
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = (abs / 1_000_000n).toLocaleString("en-US");
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** "12.5" (or "12,5") ADA -> lovelace string; null when not a positive amount. */
export function parseAda(text: string): string | null {
  const m = text.trim().replace(",", ".").match(/^(\d{1,11})(?:\.(\d{1,6}))?$/);
  if (!m) return null;
  const lovelace = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  return lovelace > 0n ? lovelace.toString() : null;
}

export function shortAddress(a: string): string {
  return a.length <= 22 ? a : `${a.slice(0, 14)}…${a.slice(-6)}`;
}

export function countdown(ms: bigint | number): string {
  const t = Math.max(0, Math.ceil(Number(ms) / 1000));
  const [d, h, m, s] = [Math.floor(t / 86400), Math.floor(t / 3600) % 24, Math.floor(t / 60) % 60, t % 60];
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export function localTime(ms: string | number): string {
  return new Date(Number(ms)).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

// BrankasError codes and backend codes in plain words (design doc: every
// action button shows the code as a human sentence).
const MESSAGES: Record<string, string> = {
  PERIOD_CAP_EXCEEDED: "This period's limit is used up. Queue the withdrawal instead.",
  QUEUE_FULL: "The queue is full. Wait for an entry to release, or have the guardian cancel and then prune.",
  NOT_RELEASED: "The delay has not passed yet. This entry cannot be executed.",
  VAULT_FROZEN: "The guardian has frozen this vault. All withdrawals are refused.",
  ENTRY_CANCELLED: "The guardian cancelled this entry; it cannot be executed.",
  ENTRY_NOT_FOUND: "That entry is not in the queue.",
  RECIPIENT_INVALID: "This recipient cannot be used. The queue only accepts ordinary wallet (key) addresses.",
  AMOUNT_INVALID: "Invalid amount, or below the minimum UTxO.",
  SIGNER_MISSING: "The connected wallet is not this vault's owner or guardian.",
  SETTINGS_UNCHANGED: "Nothing to change: that state is already in effect.",
  NO_PROPOSAL: "No guardian proposal is waiting to be applied.",
  SUBMIT_REJECTED: "The network rejected the transaction.",
  RATE_LIMITED: "Too many requests. Try again in a moment.",
  UPSTREAM: "The chain provider is having trouble. Try again.",
  WALLET_REJECTED: "Signing was cancelled in the wallet.",
  NO_WALLET: "Connect a wallet first.",
  AUTH_FORBIDDEN: "Only this vault's guardian can do this. Connect the guardian wallet.",
  AUTH_EXPIRED: "The signature expired. Try again.",
  AUTH_REPLAYED: "That signature was already used. Try again.",
  AUTH_INVALID: "The signed message did not match. Try again.",
  BUSY: "Too many vaults are being created right now. Try again in a few minutes.",
  PARAMS_INVALID: "These vault settings are not allowed.",
};

export function humanError(e: unknown): string {
  if (e instanceof ApiError) {
    const base = MESSAGES[e.code];
    const detailed = e.code === "SUBMIT_REJECTED" || e.code === "PARAMS_INVALID";
    return base ? (detailed ? `${base} ${e.message.slice(0, 160)}` : base) : e.message;
  }
  if (e instanceof Error) return MESSAGES[e.message] ?? e.message;
  return String(e);
}
