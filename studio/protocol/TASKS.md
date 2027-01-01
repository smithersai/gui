# Studio tasks, version 1

`host/src/domain.ts` decides every change to a task. It is pure and synchronous. It does not hash, store, launch or read a clock. Frames and canonical JSON are defined in `PROTOCOL.md`. The tests decode every example below. Digests in the examples are illustrative.

## One step

`step(task, input, context)` returns `{ ok: true, task, launches, halts }` or `{ ok: false, code }`. Pass `null` as the task for `start`. A refusal changes nothing.

The host performs these actions in one write transaction.

1. Load the task and check it with `isTask`.
2. Decode the input with `readCommand`, `isPress` or `isReport`.
3. Build the context from trusted state and call `step`.
4. Store the task, add `launches` to the outbox, and mark every run in `halts` for stopping.

After the commit, execute each launch with `run` as its execution ID. A `requested` run may be delivered again under the same ID. Halting must be safe to repeat.

## Context

| Field | Trusted value |
|---|---|
| `at` | Host time in milliseconds. It labels records and decides nothing |
| `door` | `person`, `frame`, `worker` or `host`, taken from the authenticated connection |
| `actor` | Who is acting. For a worker this is the run ID its connection was issued for |
| `ids` | Fresh identifiers that were never used before. Eight are always enough |
| `plan` | Resolved plan for `start`, `revise`, `followup`, `queue`, `replace_queued` and a report that may release a queued message. Otherwise `null` |
| `subject` | Recomputed digest for `propose` and `press`, otherwise `null` |

`start` uses the first ID for the task and the second for the attempt. Other steps take IDs in launch order. `propose` uses the first for the decision. `queue` and `replace_queued` use the first for the ticket.

A plan is `{ repo, base, route, requirements }`. A route is `{ id, provider }`. A requirement is `{ kind: "check", id, spec }` or `{ kind: "review", id, spec, route }`, where `spec` is the digest of the approved definition. A plan holds up to 8 requirements, and an empty list is valid.

## Commands

A person or a delegated frame such as MCP, speech or a subapp may submit these. The `submit` frame's `expect` supplies `task` and `revision`, and the payload must not repeat them. `task.start` has no `expect`.

| Tag | Payload | Effect |
|---|---|---|
| `task.start` | `text` `repo` `base` `route` `branch` | Creates revision 1 and launches an attempt |
| `task.revise` | `text` `route` | Creates the next revision, withdraws all live runs and launches a new attempt |
| `task.followup` | `text` `route` | Add to the request and start the next revision immediately |
| `task.queue` | `text` `route` | Keep one message for the end of active work |
| `task.replace_queued` | `text` `route` `ticket` | Put a new message with a new ticket in the place of the matching one, unless that one is held |
| `task.unqueue` | `ticket` | Remove the matching message while leaving the work alone |
| `task.stop` | none | Withdraws all live runs. It works even when `revision` is old |
| `task.recheck` | `candidate` | Launches the required checks and reviews that failed or have no verdict |
| `task.propose` | `candidate` `branch` | Opens the one decision to create that local branch |
| `task.deny` | `decision` | Closes the decision |

For start and revise, `text` is the full scope. A [follow-up](FOLLOWUP.md) carries only the additional words. The combined request must fit in 16 KiB. Start, follow-up and queue also take [attached context](TRAY.md) in an optional field `tray`, which has limits of its own. `branch` holds up to 200 ASCII characters under rules stricter than Git's.

The host names every branch `smithers/<words>-<id>-r<revision>`: words of the request, the start of the task id and the revision. `task.start` sends `smithers/auto`. `task.propose` sends the task's `branch`, or `smithers/auto` for the same name.

```submit
{"payload":{"base":"0123456789abcdef0123456789abcdef01234567","branch":"smithers/slugs","repo":"orchard","route":"opus","text":"Make project slugs unique"},"req":"r1","t":"submit","tag":"task.start"}
{"expect":{"revision":1,"task":"t1"},"payload":{"route":"opus","text":"Make project slugs unique within each tenant"},"req":"r2","t":"submit","tag":"task.revise"}
{"expect":{"revision":1,"task":"t1"},"payload":{},"req":"r3","t":"submit","tag":"task.stop"}
{"expect":{"revision":1,"task":"t1"},"payload":{"branch":"smithers/slugs","candidate":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"},"req":"r4","t":"submit","tag":"task.propose"}
```

## Approval

Only the `person` door may press. The host finds the task that owns the decision and passes `{ t: "press", task, decision, subject }`.

```press
{"decision":"d1","req":"r5","subject":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210","t":"press"}
```

The subject is SHA-256 over the canonical JSON of `applySubject(task, decision, branch)`. It covers the task, revision, decision, repository, base, branch, candidate, tree, diff and evidence counts. The host computes it when the decision opens and again from stored state at the press. The stored, pressed and recomputed digests must all match. A decision never expires by time and can be pressed once.

## Reports

Reports never come from a client frame.

| `t` | Door | Fields after `t` and `task` | Meaning |
|---|---|---|---|
| `acknowledge` | worker | `revision` `run` | The worker has read this revision. Only this sets **Workers updated** |
| `progress` | worker | `revision` `run` `note` | Up to 2,048 bytes, displayed as literal text. It carries what the model says about its change, which alternate did the work, and that the repository has moved on from the base |
| `candidate` | host | `revision` `run` `candidate` | The host sealed the attempt's result. This ends the run |
| `edited` | host | `revision` `previous` `candidate` | The host sealed a person's edit. All evidence expires |
| `proved` | host | `run` `candidate` `verdict` `log` | `passed`, `consistent` or `failed`. This ends the run |
| `applied` | host | `run` `commit` | The branch exists at this commit. This ends the run |
| `settled` | host | `run` `outcome` `code` | `ended` means nothing is running and no result will come. `unknown` means the host cannot tell |

A candidate is `{ digest, tree, diff, files }`. `digest` identifies the sealed change, `diff` and `files` refer to blobs, and `tree` is a Git object ID.

A passing check is `consistent` when the change touches a file that defines the check or a file that the check did not receive. The evidence log identifies the limitation. A review may only report `passed` or `failed`.

```report
{"revision":1,"run":"a1","t":"acknowledge","task":"t1"}
{"candidate":{"diff":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210","digest":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","files":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff","tree":"89abcdef0123456789abcdef0123456789abcdef"},"revision":1,"run":"a1","t":"candidate","task":"t1"}
{"candidate":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","log":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff","run":"c1","t":"proved","task":"t1","verdict":"passed"}
{"commit":"89abcdef0123456789abcdef0123456789abcdef","run":"p1","t":"applied","task":"t1"}
{"code":"host_lost","outcome":"unknown","run":"a1","t":"settled","task":"t1"}
```

## Launches

Every launch has `flow` `run` `task` `revision` `repo` `base`.

| `flow` | Additional fields |
|---|---|
| `attempt` | `route` `text` `seed`. The seed is the last sealed candidate of an earlier revision, or `null` |
| `check` | `candidate` `tree` `requirement` `spec` |
| `review` | `candidate` `tree` `requirement` `spec` `route` `text` |
| `apply` | `candidate` `tree` `branch` `decision` `subject` `by` |

An attempt and a review also name the [attached context](TRAY.md#what-a-model-reads) of the task in `tray`. Without any the field is absent.

```launch
{"base":"0123456789abcdef0123456789abcdef01234567","flow":"attempt","repo":"orchard","revision":1,"route":"opus","run":"a1","seed":null,"task":"t1","text":"Make project slugs unique"}
{"base":"0123456789abcdef0123456789abcdef01234567","branch":"smithers/slugs","by":"person-1","candidate":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","decision":"d1","flow":"apply","repo":"orchard","revision":1,"run":"p1","subject":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210","task":"t1","tree":"89abcdef0123456789abcdef0123456789abcdef"}
```

## Row

`taskRow(task)` is the row of table `task`, and `task.rev` is its wire `rev`. Only `queued` may be absent.

| Field | Type and meaning |
|---|---|
| `id` `rev` `at` | Task ID, accepted steps, time of the last one |
| `revision` `updated` | Current scope revision and the newest one a worker acknowledged |
| `text` `plan` `branch` | Current scope, resolved plan, latest target branch |
| `seed` | Digest or `null` |
| `stopRequested` | Stop applies until the next revision |
| `problem` `note` | Latest failure code and progress note, or `null`. A report that closes an unknown outcome keeps the earlier code. [`problems.json`](problems.json) holds a sentence and a next action for each code. Show the code itself only when it is not listed |
| `runs` | Up to 32 of `{ id, flow, revision, candidate, ref, status, withdrawn, at }`. Ended runs are removed |
| `candidate` | Candidate or `null` |
| `proofs` | One `{ id, kind, independent, verdict, log, failures }` per requirement once a candidate exists |
| `decision` | `{ id, subject, by, at }` or `null` |
| `applied` | `{ revision, candidate, branch, commit, decision }` or `null` |
| `phase` | `starting` `working` `checking` `review` `deciding` `applying` `applied` `stopping` `stopped` `failed` `unknown` |
| `blocked` | Refusal code that prevents Apply now, or `null` |
| `queued` | Optional `{ id, text, held }` for the waiting follow-up. Held messages never start automatically |
| `workersUpdated` | `updated` equals `revision` |
| `evidence` | Counts for the current candidate |

A run's `status` is `requested`, `acknowledged` or `unknown`. Only attempts are acknowledged. `ref` names the requirement or the decision, and is `null` for an attempt. The result of a withdrawn run is never used, except that a created branch is always recorded.

In `evidence`, `checks` is the number required, while `passed` and `consistent` count verdicts. `reviews` counts passing reviews, and `independent` counts those from a provider other than the worker's. `failures` keeps earlier failed verdicts after a later pass. The label is `verified` only when at least one check is required and all of them passed unchanged. With no required check it is `unchecked`, and Apply is still allowed.

```row
{"applied":null,"at":1767000000000,"blocked":null,"branch":"smithers/slugs","candidate":{"diff":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210","digest":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","files":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff","tree":"89abcdef0123456789abcdef0123456789abcdef"},"decision":{"at":1767000000000,"by":"person-1","id":"d1","subject":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"},"evidence":{"checks":1,"consistent":0,"failures":0,"independent":0,"label":"verified","passed":1,"reviews":0},"id":"t1","note":null,"phase":"deciding","plan":{"base":"0123456789abcdef0123456789abcdef01234567","repo":"orchard","requirements":[{"id":"unit","kind":"check","spec":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}],"route":{"id":"opus","provider":"anthropic"}},"problem":null,"proofs":[{"failures":0,"id":"unit","independent":false,"kind":"check","log":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff","verdict":"passed"}],"rev":5,"revision":1,"runs":[],"seed":null,"stopRequested":false,"text":"Make project slugs unique","updated":1,"workersUpdated":true}
```

## Refusals

| Code | Meaning |
|---|---|
| `forbidden` | This door or worker may not send this input |
| `not_found` `task_exists` | The input names another task, or the task already exists |
| `stale_subject` | The revision, candidate or approved subject has changed, or the ticket does not name a message that this command may touch |
| `plan_mismatch` | The host did not resolve the named repository, base and route |
| `queue_pending` | Remove the waiting follow-up before queuing another, editing the task, rerunning checks or proposing a branch |
| `outcome_unknown` | A run's outcome is unknown, so new work and Apply wait for evidence |
| `busy` | Live runs must end first. This includes withdrawn workers |
| `over_limit` | Too many withdrawn runs have not ended |
| `stopped` | Stop was requested, so a new revision is needed |
| `nothing_running` `nothing_to_check` | There is nothing to stop or recheck |
| `no_candidate` `already_applied` | There is no sealed change, or this one already has a branch |
| `proof_failed` `proof_missing` | A required check or review failed or has no verdict |
| `proposal_testing` `proposal_unresolved` `proposal_unreadable` | A [test of this proposal](PROPOSAL-UI.md#when-a-branch-has-to-wait) on the host's Mac runs or was interrupted, is unresolved, or left a record that cannot be read. The host adds these to `propose` and `press`. `step` never returns them, so `blocked` does not name them |
| `decision_open` `decision_closed` | Another decision is open, or the named one is not |
| `stale_run` | The run has ended, was withdrawn, or cannot send this report now |
| `not_acknowledged` | The worker has not acknowledged this revision |
| `invalid_verdict` | A review reported `consistent` |
| `bad_context` | The host supplied invalid, reused or too few trusted values |

The last four concern the host and its workers. Log them and do not show them as a person's mistake.

## What the host must guarantee

- **Identity.** Authenticate the door. Never derive it from a payload. Replay stored replies for repeated requests before calling `step`.
- **Consent.** Resolve only known repositories and routes with standing consent. Take requirements from settings a person approved.
- **Press.** Confirm through the app-core person control. Refuse a press from a client that has not acknowledged the decision's cursor, and enforce the focus lockout.
- **Bytes.** Seal candidates from a private index and compute every digest. Verify the exact candidate again before Apply. End an attempt that changed nothing with `settled`.
- **Route.** If the served model is wrong or unproven, report `settled` and never `candidate`. The same applies when a worker cannot continue without an answer. The person replies with a revision.
- **Stopping.** Drop an undelivered launch when its run is halted, then report `ended`. Otherwise report `ended` only after the process group is confirmed empty, or `unknown` when it cannot be confirmed.
- **Late results.** Archive evidence refused as `stale_run` or `stale_subject`, then settle its run.
- **Unknown.** Leave this state only with evidence. Compare the branch with the journaled commit, then report `applied` when it matches or `ended` when it is absent. There is no manual override. A person can start another task.
- **Base.** Resolve `start` only for the commit at `HEAD`. Keep every later attempt, check and review on `plan.base`, also when `HEAD` moves. Only a person may continue a task whose base `HEAD` has left. See [BASE.md](BASE.md).
- **Apply.** Create a new branch from `plan.base` with an expected-absent update. When `HEAD` has moved on, report `settled` with `base_unconfirmed` first and create the branch only after another press. Never create it while `HEAD` does not contain the base. Look for a [proposal test](PROPOSAL-UI.md#when-a-branch-has-to-wait) that holds it right before the branch, and report `settled` with its code when there is one. Never write to the user's checkout.

History, logs, findings and diffs stay in host storage and are referenced by digest.
