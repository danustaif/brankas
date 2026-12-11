import { checkSignature, Ed25519PublicKey, getPublicKeyFromCoseKey } from "@meshsdk/core-cst";
import { z } from "zod";

// Signed guardian writes (spec §15 M3). The browser wallet signs, with CIP-30
// `signData` (CIP-8), the UTF-8 JSON message
//   {"app":"brankas","action":"<action>","vault":"<id>","time":<ms>,"data":<body>}
// and the backend takes `data` from that signed message, so what is stored is
// exactly what was signed. Valid for 5 minutes, and each signature once.

const hex = z.string().regex(/^[0-9a-f]+$/i, "hex").max(8_192);
export const SignedWrite = z.object({ payload: hex, signature: hex, key: hex });
export type SignedWrite = z.infer<typeof SignedWrite>;

const Message = z.object({
  app: z.literal("brankas"),
  action: z.string(),
  vault: z.string(),
  time: z.number().int(),
  data: z.unknown(),
});

export const SIGNED_WRITE_TTL_MS = 5 * 60_000;

export class AuthError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Payment key hash of the COSE key a CIP-8 signature carries. */
export function signerKeyHash(coseKey: string): string {
  return Ed25519PublicKey.fromBytes(getPublicKeyFromCoseKey(coseKey)).hash().hex();
}

/** Checks signed guardian writes; remembers used signatures for the TTL. */
export function signedWrites(now: () => number) {
  const used = new Map<string, number>();
  return async function verify(w: SignedWrite, expect: { action: string; vault: string; guardian: string }): Promise<unknown> {
    let msg: z.infer<typeof Message>;
    try {
      msg = Message.parse(JSON.parse(Buffer.from(w.payload, "hex").toString("utf8")));
    } catch {
      throw new AuthError("AUTH_INVALID", "Signed message is not a Brankas message");
    }
    if (msg.action !== expect.action || msg.vault !== expect.vault) {
      throw new AuthError("AUTH_INVALID", "Signed message is for another action or vault");
    }
    const t = now();
    if (Math.abs(t - msg.time) > SIGNED_WRITE_TTL_MS) throw new AuthError("AUTH_EXPIRED", "Signed message expired; sign again");
    let ok = false;
    try {
      ok = (await checkSignature(w.payload, { signature: w.signature, key: w.key })) && signerKeyHash(w.key) === expect.guardian;
    } catch {}
    if (!ok) throw new AuthError("AUTH_FORBIDDEN", "Only this vault's guardian can do this");
    for (const [sig, at] of used) if (t - at > SIGNED_WRITE_TTL_MS) used.delete(sig);
    if (used.has(w.signature)) throw new AuthError("AUTH_REPLAYED", "This signature was already used");
    used.set(w.signature, t);
    return msg.data;
  };
}
