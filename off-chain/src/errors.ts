// Errors with a stable `code`, so callers (CLI, backend, frontend) can map a
// failure to a message without parsing text. Builders throw these when they
// pre-check an on-chain rule, before building a transaction the chain would
// reject.

export type BrankasErrorCode =
  /** Instant charge would exceed `max_instant` in this period (spec §5.2 G6). */
  | "PERIOD_CAP_EXCEEDED"
  /** `pending` already holds `max_pending` entries (spec §5.4 (4)). */
  | "QUEUE_FULL"
  /** Execute before `release_after` (spec §5.5 (2)). */
  | "NOT_RELEASED"
  /** Settings Guard says frozen (spec §5.2 G4, §6 FG3). */
  | "VAULT_FROZEN"
  /** Entry has `created_at < cancel_before` (spec §5.5 (3)). */
  | "ENTRY_CANCELLED"
  /** No entry with this id (spec §5.5 (1)). */
  | "ENTRY_NOT_FOUND"
  /** Recipient at the vault credential or malformed (spec §5.4 (2), (3)). */
  | "RECIPIENT_INVALID"
  /** Amount not > 0, or the vault cannot fund it. */
  | "AMOUNT_INVALID"
  /** Validity range not finite or not inside one period (spec §5.2 G1). */
  | "RANGE_INVALID"
  /** Settings Propose with the value already `current`, e.g. freeze while frozen (spec §7.2). */
  | "SETTINGS_UNCHANGED"
  /** Settings Apply without a pending proposal. */
  | "NO_PROPOSAL"
  /** A datum or redeemer does not match the on-chain shape (spec §4.3). */
  | "DATUM_INVALID"
  /** Vault parameters the scripts would refuse (spec §5.1, §4.5, §7.4). */
  | "PARAMS_INVALID"
  /** No blueprint bundled into this build. */
  | "NO_BLUEPRINT"
  /** A required UTxO (vault, settings, reference script) was not found. */
  | "UTXO_NOT_FOUND"
  /** Reclaim of the reference scripts while the vault still holds funds or a queue (spec §4.6, M1). */
  | "VAULT_NOT_EMPTY"
  /** Built transaction exceeds the 16 384-byte limit (spec §4.6). */
  | "TX_TOO_LARGE"
  /** The signers cannot meet the members' threshold, or the wallet cannot sign a required key. */
  | "SIGNER_MISSING"
  /** A submitted transaction, or the chain, did not get where it was awaited in time. */
  | "TX_TIMEOUT"
  /** A command-line argument is malformed. */
  | "ARG_INVALID"
  /** Environment / provider configuration is incomplete. */
  | "CONFIG_INVALID"
  /** A deployments/<network>.json file is missing or malformed. */
  | "DEPLOYMENT_INVALID"
  /** A vault script's stake credential is registered before the vault Mint (BRK-AUD-04). */
  | "CREDENTIAL_REGISTERED";

export class BrankasError extends Error {
  readonly code: BrankasErrorCode;

  constructor(code: BrankasErrorCode, message: string) {
    super(message);
    this.name = "BrankasError";
    this.code = code;
  }
}

/** Whether `e` is a BrankasError, optionally with the given code. */
export function isBrankasError(e: unknown, code?: BrankasErrorCode): e is BrankasError {
  return e instanceof BrankasError && (code === undefined || e.code === code);
}
