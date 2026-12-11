import type { VaultEvent } from "@brankas/off-chain";
import type { NewAlert } from "./db.js";

// Watcher events to alerts, per the design doc's "Aturan alert" table. Pure,
// so the messages and severities are unit-tested without a chain.

/** Lovelace as ADA without floating point: 500000000n -> "500", 1500000n -> "1,5". */
export function formatAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = (abs / 1_000_000n).toLocaleString("id-ID");
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `,${frac}` : ""}`;
}

/** addr_test1qz...k9x4: enough to recognise, short enough for a line. */
export function shortAddress(address: string): string {
  return address.length <= 20 ? address : `${address.slice(0, 12)}...${address.slice(-4)}`;
}

const when = (ms: bigint) =>
  new Intl.DateTimeFormat("id-ID", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Jakarta",
  }).format(new Date(Number(ms)));

/** One alert per event that the table lists; other events produce none. */
export function alertFor(e: VaultEvent, labels: ReadonlyMap<string, string>): NewAlert | null {
  const who = (address: string) => labels.get(address) ?? shortAddress(address);
  switch (e.type) {
    case "entry_queued":
      return e.knownRecipient
        ? {
            kind: e.type,
            severity: "info",
            entryId: Number(e.entry.id),
            message: `${formatAda(e.entry.amount)} ADA diajukan ke ${who(e.entry.recipient)}`,
          }
        : {
            kind: e.type,
            severity: "critical",
            entryId: Number(e.entry.id),
            message: `${formatAda(e.entry.amount)} ADA diajukan ke ${shortAddress(e.entry.recipient)} (tidak dikenal), cair ${when(e.entry.releaseAfter)} WIB`,
          };
    case "entry_near_release_unknown": {
      const minutes = (e.entry.msUntilRelease + 59_999n) / 60_000n;
      return {
        kind: e.type,
        severity: "critical",
        entryId: Number(e.entry.id),
        message:
          minutes > 0n
            ? `Sisa ${minutes} menit sebelum ${formatAda(e.entry.amount)} ADA ke ${shortAddress(e.entry.recipient)} bisa dicairkan`
            : `${formatAda(e.entry.amount)} ADA ke ${shortAddress(e.entry.recipient)} sudah bisa dicairkan`,
      };
    }
    case "cap_warning":
      return {
        kind: e.type,
        severity: "warning",
        message: `${formatAda(e.used)} dari ${formatAda(e.maxInstant)} ADA terpakai di periode ini`,
      };
    case "entry_executed":
      return {
        kind: e.type,
        severity: "info",
        entryId: Number(e.entry.id),
        message: `${formatAda(e.entry.amount)} ADA dicairkan ke ${who(e.entry.recipient)}`,
      };
    case "frozen":
      return { kind: e.type, severity: "info", message: "Vault dibekukan oleh guardian" };
    case "unfrozen":
      return { kind: e.type, severity: "info", message: "Vault dicairkan dari beku oleh guardian" };
    case "cancel_before_raised":
      return { kind: e.type, severity: "info", message: `${e.count} entri dibatalkan` };
    case "entry_pruned":
      return {
        kind: e.type,
        severity: "info",
        entryId: Number(e.entry.id),
        message: `Entri #${e.entry.id} (${formatAda(e.entry.amount)} ADA) dihapus dari antrean`,
      };
    case "entry_cancelled":
      // Counted in cancel_before_raised; one line per raise, not per entry.
      return null;
  }
}
