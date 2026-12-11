# Protocol specification

This folder holds the **specification** of brankas: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `brankas.md`). Add new ones next
  to it and list them below.
- Sections are numbered so code and tests can cite them, e.g.
  `// spec §5.5 Execute (4)`.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`brankas.md`](brankas.md): the Brankas vault: `brankas_policy` and
  `freeze_guard` on top of the ContractsLibrary smart wallet and settings, with
  rules G1 to G6, invariants B1 to B10, threat model T1 to T15 and the
  amendments to the design doc.
