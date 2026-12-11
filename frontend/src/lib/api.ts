// The backend's JSON as the browser sees it: lovelace and times are decimal
// strings (bigint over JSON), parsed with BigInt where arithmetic is needed.

export interface PendingEntry {
  id: string;
  recipient: string;
  amount: string;
  createdAt: string;
  releaseAfter: string;
  status: "waiting" | "ready" | "cancelled";
  msUntilRelease: string;
}

export interface Proposal<T> {
  value: T | null;
  applyAfter: string;
  msUntilApply: string;
  applicable: boolean;
}

export interface VaultView {
  now: string;
  params: { interval: string; maxInstant: string; delay: string; maxPending: string; proposeTtl: string };
  balance: string;
  period: { end: string; msUntilEnd: string; used: string; remaining: string; maxInstant: string };
  pending: PendingEntry[];
  frozen: boolean;
  cancelBefore: string;
  guard: { current: { frozen: boolean; cancelBefore: string } | null; proposal: Proposal<{ frozen: boolean; cancelBefore: string }> | null };
  members: { current: { members: string[]; threshold: number } | null; proposal: Proposal<{ members: string[]; threshold: number }> | null };
}

export interface VaultDetail {
  id: string;
  label: string;
  owner: string;
  guardian: string;
  allowlist: { address: string; label: string }[];
  view: VaultView;
}

export interface VaultSummary {
  id: string;
  label: string;
  walletAddress: string;
  roles: ("owner" | "guardian")[];
}

export interface Alert {
  id: number;
  kind: string;
  severity: "info" | "warning" | "critical";
  entryId: number | null;
  message: string;
  createdAt: number;
  acknowledgedAt: number | null;
}

export type BuildRequest =
  | { action: "deposit"; amount: string }
  | { action: "instant" | "queue"; recipient: string; amount: string }
  | { action: "execute"; id: string }
  | { action: "prune" | "freeze" | "unfreeze" | "cancelAll" | "apply" };

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // Every write is JSON: the backend refuses other writes (CSRF guard).
  const write = init?.method !== undefined && init.method !== "GET";
  const res = await fetch(`/api${path}`, {
    ...init,
    ...(write && { body: init.body ?? "{}", headers: { "Content-Type": "application/json" } }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = (body as { error?: { code?: string; message?: string } }).error;
    throw new ApiError(e?.code ?? `HTTP_${res.status}`, e?.message ?? res.statusText);
  }
  return body as T;
}
