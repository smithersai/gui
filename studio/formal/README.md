# Operation ledger verification

This directory checks the promise behind `host/src/operations.ts`. Once an operation is prepared, its dispatch is granted at most once, whatever happens afterwards.

There are two parts.

- `Operation.lean` models one operation and proves safety for call sequences of any length.
- `check-operation.ts` replays the model's bounded traces through the real `Operations` class and compares every answer and stored row.

## Run

Install the toolchain once, with `elan` on your `PATH`. This is the only step that uses the network.

    elan toolchain install leanprover/lean4:v4.35.0

Then run both commands from `studio/`.

    lean +leanprover/lean4:v4.35.0 formal/Operation.lean
    bun --no-install formal/check-operation.ts

The first command checks the proofs and prints the axioms behind each theorem. The second checks them again, runs the oracle and replays its traces. Either command exits with a nonzero code on failure.

The default depth is 4 calls after `prepare`. A deeper run covers more recoveries and more combinations.

    bun --no-install formal/check-operation.ts --depth 7

Depth can be 4 to 7. Lower values are refused because they cannot reach every required case.

## What is proved

These theorems hold for the model with no bound on the number of calls, owners or recoveries.

| Theorem | Meaning |
|---|---|
| `grant_once` | At most one grant commits across accepted, refused, lost and rolled back calls. |
| `stale_refused` | A claim that the row does not hold changes nothing and is refused as stale. |
| `fenced_forever` | After a recovery commits, every earlier claim stays refused through any later history. |
| `settlement_final` | A terminal outcome keeps its state, receipt, evidence and delivery mark. |
| `delivery_follows_settlement` | Nothing is marked as delivered before it has a result. |
| `unknown_needs_evidence` | Only the current holder can end an unknown outcome, through `reconcile` with evidence. |
| `silence_is_ambiguous` | A caller without an answer cannot tell a commit from a rollback. |

Three witness theorems show that the interesting histories exist. They cover normal progress, a lost acknowledgement with a late first owner, and repeated recovery by the same owner.

Claims in the model are arbitrary values, so the theorems also cover forged claims and claims presented in any order.

## What is compared with production

The oracle finds every model state within the chosen depth and one shortest path to each. From each state it tries every call in a small alphabet with three fates.

| Fate | What the runner does |
|---|---|
| `returned` | Makes the call and compares the answer. |
| `lost` | Makes the call and discards the answer after the commit. |
| `rolled_back` | Makes the call inside an outer transaction and rolls that back. |

After each call the runner compares the answer, state, owner, fence, provider reference, receipt, evidence, delivery and grant count. It also checks that a call without effect leaves every stored column alone, timestamps included, and that the returned operation equals the stored one.

Bounded traces use one in-memory database that is emptied between traces. The four witness traces use a file database in a temporary directory. It is closed and reopened after every call and removed at the end.

## When the check fails

A disagreement prints the shortest known path to it, the differing fields and the calls as JSON. Traces run in order of path length, so the first failure is usually easy to read.

The check also fails in these cases.

- `host/src/operations.ts` differs from the reviewed SHA-256.
- Lean is missing, reports another version, exits with an error, is killed or runs longer than 180 seconds.
- A theorem depends on anything beyond `propext`, `Quot.sound` and `Classical.choice`.
- The oracle's output is empty, incomplete or larger than 64 MiB.
- A required answer, state or fate never occurs.
- A deliberately altered expectation goes unnoticed. The runner alters each compared field once.

The runner points proxy variables at a closed local port, so `elan` cannot download a missing toolchain during a check. It passes only `PATH`, `HOME`, `ELAN_HOME` and `TMPDIR` to Lean.

## When the source changes

1. Read the change next to `act` and `finish` in `Operation.lean`. Each branch there matches one branch in production.
2. Update the model and the proofs if behavior changed.
3. Extend the call alphabet and the `REQUIRED` table if there is a new call or answer.
4. Update `REVIEWED_SHA256` in `check-operation.ts` and run both commands.

To test the proofs themselves, weaken a guard in a disposable copy. For example, change `fence := r.fence + 1` to `fence := r.fence` in the `recover` branch of `act`. Lean should then reject the file.

## Assumptions

- Each production call is atomic. SQLite and Bun's transaction handling provide this, and it is not proved here.
- The ledger only compares owners, references, receipts and evidence for equality, so numbers can stand in for them.
- Fences are natural numbers in the model. Production stores 64-bit integers and reads them as JavaScript numbers.
- The Lean kernel and the three standard axioms are trusted for the proofs. The Lean compiler and interpreter are trusted for the oracle's output.

## Limits

- The link to production is a bounded test. The proofs are about the model, and agreement beyond the tested depth is an inference.
- A grant is permission to dispatch. The number of external effects also depends on callers that dispatch only on `granted` and only after the outer commit.
- The theorems say nothing about what a provider did or whether evidence is true.
- Safety is proved and liveness is not. An operation can stay unknown forever.
- The model covers one operation. It leaves out paging, input digests, text validation, identity and intent conflicts, schema installation and timestamp values.
- Competing processes and forced process exits are tested in `host/test/operations.test.ts`. Power loss is not covered in either place.
