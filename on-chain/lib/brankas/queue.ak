//// Brankas — queue transitions: `Instant`, `Queue`, `Execute`, `Prune`
//// (spec §5.3 to §5.6, §7).
////
//// Each predicate fixes `next.pending` and `next.next_id` exactly; together
//// with `period.charge_valid`, which fixes `next.period` and
//// `next.acc_spend`, the whole next state is determined by the action (B8).

use aiken/collection/list
use aiken/collection/pairs
use aiken/primitive/bytearray
use brankas/types.{BrankasState, Pending}
use cardano/address.{
  Address, Credential, Inline, Pointer, Script, VerificationKey,
}
use cardano/assets.{AssetName, Lovelace, has_nft}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types

/// spec §5.3 Instant (and the queue part of every action that does not touch
/// it): `pending` and `next_id` are carried over unchanged (B8).
pub fn queue_unchanged(current: BrankasState, next: BrankasState) -> Bool {
  and {
    next.pending == current.pending,
    next.next_id == current.next_id,
  }
}

/// The total lovelace supply (45 billion ADA). No entry can pay more, so a
/// larger `amount` could only bloat the datum (spec §5.4 (1), BRK-AUD-02).
pub const max_lovelace = 45_000_000_000_000_000

/// spec §5.4 Queue: append one entry for `0 < amount <= max_lovelace` to
/// `recipient`, with `id = next_id`, `created_at = upper` and
/// `release_after = upper + delay` (B3); the queue length after the append is
/// at most `max_pending` (B6), and `next_id` advances by one. The recipient
/// must have a key payment credential (spec §5.4 (2), BRK-AUD-14: who owns
/// funds at a script address is decided by a datum the Execute builder would
/// choose), which also excludes the vault itself (S1), and must be a
/// well-formed address (S3).
pub fn queue_valid(
  current: BrankasState,
  next: BrankasState,
  wallet: Credential,
  recipient: Address,
  amount: Lovelace,
  upper: Int,
  delay: Int,
  max_pending: Int,
) -> Bool {
  let entry = Pending {
    id: current.next_id,
    recipient,
    amount,
    created_at: upper,
    release_after: upper + delay,
  }
  and {
    amount > 0,
    amount <= max_lovelace,
    key_recipient(recipient, wallet),
    recipient_well_formed(recipient),
    list.length(current.pending) + 1 <= max_pending,
    next.pending == list.concat(current.pending, [entry]),
    next.next_id == current.next_id + 1,
  }
}

/// spec §5.4 Queue (2): the payment credential is a key, never a script and so
/// never the vault `wallet` (S1).
fn key_recipient(recipient: Address, wallet: Credential) -> Bool {
  when recipient.payment_credential is {
    VerificationKey(_) -> True
    Script(_) -> False
  } && recipient.payment_credential != wallet
}

/// spec §5.4 Queue (3), S3: `recipient` is an address a ledger output can
/// carry: a 28-byte payment hash and either no stake credential or an
/// `Inline` one with a 28-byte hash. `Pointer` stake credentials are rejected,
/// so no entry can carry unbounded integers or hashes in the datum.
pub fn recipient_well_formed(recipient: Address) -> Bool {
  and {
    credential_well_formed(recipient.payment_credential),
    when recipient.stake_credential is {
      None -> True
      Some(Inline(stake)) -> credential_well_formed(stake)
      Some(Pointer { .. }) -> False
    },
  }
}

fn credential_well_formed(credential: Credential) -> Bool {
  when credential is {
    VerificationKey(hash) -> bytearray.length(hash) == 28
    Script(hash) -> bytearray.length(hash) == 28
  }
}

/// spec §5.5 Execute: the entry with `id`, if queued.
pub fn find_entry(pending: List<Pending>, id: Int) -> Option<Pending> {
  list.find(pending, fn(p) { p.id == id })
}

/// spec §5.5 Execute: release one queued `entry`. The lower bound is at or
/// after `release_after` (B2), the entry is not cancelled (B4), the
/// recipient's net gain in the transaction is at least `amount` (B7, see
/// `received_by`), the vault itself funds at least
/// `amount` of that (`outflow >= amount`), and only the vault's own spender
/// scripts run as script withdrawals, so no second vault can share the
/// recipient output. The entry is removed and the order of the others is kept
/// (B8). The caller charges `outflow - amount` as instant.
pub fn execute_valid(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  current: BrankasState,
  next: BrankasState,
  entry: Pending,
  lower: Int,
  cancel_before: Int,
  outflow: Lovelace,
) -> Bool {
  and {
    lower >= entry.release_after,
    entry.created_at >= cancel_before,
    received_by(self, entry.recipient) >= entry.amount,
    outflow >= entry.amount,
    withdrawals_own(self, wallet, wallet_token_name),
    next.pending == list.delete(current.pending, entry),
    next.next_id == current.next_id,
  }
}

/// spec §5.6 Prune (S2): drop exactly the cancelled entries
/// (`created_at < cancel_before`) and keep every other entry unchanged and in
/// order (B8).
pub fn prune_valid(
  current: BrankasState,
  next: BrankasState,
  cancel_before: Int,
) -> Bool {
  and {
    next.pending == list.filter(
      current.pending,
      fn(p) { p.created_at >= cancel_before },
    ),
    next.next_id == current.next_id,
  }
}

/// spec §5.5 Execute (B7): total lovelace the outputs pay to exactly
/// `recipient`, in one pass.
pub fn paid_to(outputs: List<Output>, recipient: Address) -> Lovelace {
  list.foldl(
    outputs,
    0,
    fn(output, acc) {
      if output.address == recipient {
        acc + assets.lovelace_of(output.value)
      } else {
        acc
      }
    },
  )
}

/// spec §5.5 Execute (4), B7: the recipient's net lovelace gain. That is
/// `paid_to(outputs, recipient)` minus the lovelace of every input at the
/// recipient's payment credential when that credential is a `Script`. A
/// re-created recipient UTxO (for example another vault spent with the
/// permissionless `Deposit`) therefore adds nothing. A `VerificationKey`
/// recipient's UTxOs can only be spent with its own signature, so nothing is
/// subtracted and the recipient may fund the fee from its own wallet. One pass
/// over the inputs and one over the outputs; the result may be negative.
pub fn received_by(self: Transaction, recipient: Address) -> Int {
  let spent = when recipient.payment_credential is {
    VerificationKey(_) -> 0
    Script(_) ->
      list.foldl(
        self.inputs,
        0,
        fn(input, acc) {
          if input.output.address.payment_credential == recipient.payment_credential {
            acc + assets.lovelace_of(input.output.value)
          } else {
            acc
          }
        },
      )
  }
  paid_to(self.outputs, recipient) - spent
}

/// spec §5.5 Execute (T3 across vaults): every script withdrawal in the
/// transaction is a key of the vault's own `spenders` map, read from the
/// NFT-bearing wallet input. Key-hash withdrawals are allowed. Fails when the
/// wallet input or its inline `WalletDatum` is missing.
pub fn withdrawals_own(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Bool {
  expect Script(wallet_hash) = wallet
  expect Some(wallet_input) = list.find(
    self.inputs,
    fn(input) {
      input.output.address.payment_credential == wallet && has_nft(
        input.output.value,
        wallet_hash,
        wallet_token_name,
      )
    },
  )
  expect InlineDatum(raw) = wallet_input.output.datum
  expect datum: WalletDatum = raw
  list.all(
    self.withdrawals,
    fn(withdrawal) {
      when withdrawal.1st is {
        Script(hash) -> pairs.has_key(datum.spenders, hash)
        VerificationKey(_) -> True
      }
    },
  )
}
