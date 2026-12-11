import { ApiError } from "./api";

/** The one place lovelace becomes ADA text (design doc: formatAda). */
export function formatAda(lovelace: bigint | string): string {
  const v = typeof lovelace === "string" ? BigInt(lovelace) : lovelace;
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = (abs / 1_000_000n).toLocaleString("id-ID");
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `,${frac}` : ""}`;
}

/** "12,5" or "12.5" ADA -> lovelace string; null when not a positive amount. */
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
  if (d > 0) return `${d} hari ${h} jam`;
  if (h > 0) return `${h} jam ${m} mnt`;
  return m > 0 ? `${m} mnt ${s} dtk` : `${s} dtk`;
}

export function localTime(ms: string | number): string {
  return new Date(Number(ms)).toLocaleString("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

// BrankasError codes and backend codes in plain words (design doc: every
// action button shows the code as a human sentence).
const MESSAGES: Record<string, string> = {
  PERIOD_CAP_EXCEEDED: "Batas periode ini sudah habis. Ajukan lewat antrean.",
  QUEUE_FULL: "Antrean penuh. Tunggu entri cair atau minta guardian membatalkan, lalu bersihkan.",
  NOT_RELEASED: "Jeda belum habis. Entri ini belum bisa dicairkan.",
  VAULT_FROZEN: "Vault sedang dibekukan guardian. Semua penarikan ditolak.",
  ENTRY_CANCELLED: "Entri ini dibatalkan guardian dan tidak bisa dicairkan.",
  ENTRY_NOT_FOUND: "Entri tidak ada di antrean.",
  RECIPIENT_INVALID: "Alamat penerima tidak bisa dipakai. Antrean hanya menerima alamat wallet biasa.",
  AMOUNT_INVALID: "Jumlah tidak valid atau di bawah minimum UTxO.",
  SIGNER_MISSING: "Wallet yang terhubung bukan pemilik atau guardian vault ini.",
  SETTINGS_UNCHANGED: "Tidak ada yang berubah: status itu sudah berlaku.",
  NO_PROPOSAL: "Tidak ada usulan guardian yang menunggu diterapkan.",
  SUBMIT_REJECTED: "Jaringan menolak transaksi.",
  RATE_LIMITED: "Terlalu banyak permintaan. Coba lagi sebentar lagi.",
  UPSTREAM: "Provider chain sedang bermasalah. Coba lagi.",
  WALLET_REJECTED: "Tanda tangan dibatalkan di wallet.",
  NO_WALLET: "Hubungkan wallet dulu.",
};

export function humanError(e: unknown): string {
  if (e instanceof ApiError) {
    const base = MESSAGES[e.code];
    return base ? (e.code === "SUBMIT_REJECTED" ? `${base} ${e.message.slice(0, 160)}` : base) : e.message;
  }
  if (e instanceof Error) return MESSAGES[e.message] ?? e.message;
  return String(e);
}
