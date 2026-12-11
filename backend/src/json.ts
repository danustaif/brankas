// bigint over JSON. The API sends lovelace and times as decimal strings (the
// browser formats them); snapshots keep a "123n" tag so they revive exactly.

/** For API responses: every bigint as a decimal string. */
export function toApiJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

const TAGGED = /^-?\d+n$/;

/** For stored snapshots: bigints tagged, so `reviveJson` restores them. */
export function storeJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
}

export function reviveJson<T>(text: string): T {
  return JSON.parse(text, (_k, v) => (typeof v === "string" && TAGGED.test(v) ? BigInt(v.slice(0, -1)) : v)) as T;
}
