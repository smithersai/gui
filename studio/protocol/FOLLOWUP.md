# Follow-up messages, version 1

`task.followup` adds one message to a task. Use it for the next spoken or typed turn. It uses the `submit` frame of [PROTOCOL.md](PROTOCOL.md) and follows every rule of [TASKS.md](TASKS.md), so `proto` stays 1. `host/src/domain.ts` and `host/src/catalog.ts` decide it.

A host that takes it lists the capability `task.followup` as `proven` in `welcome`. An older host lists nothing and refuses the command with `unknown_tag`.

A follow-up replaces the work in progress. When somebody says "after that", they want to keep that work and build on its result. Use `task.queue` for this. It is described under [A message that waits](#a-message-that-waits).

## Command

The payload and `expect` have the same fields as those of `task.revise`.

| Field | Value |
|---|---|
| `text` | Only the new message |
| `route` | The route that the task already has |
| `expect` | The task and the revision that the sender saw |

```submit
{"expect":{"revision":1,"task":"t1"},"payload":{"route":"opus","text":"Also keep old slugs valid"},"req":"r2","t":"submit","tag":"task.followup"}
```

| Command | `text` | Route | Source references |
|---|---|---|---|
| `task.followup` | Added to the request | Stays | Stay |
| `task.revise` | Replaces the request | May change | May change |

## What it does

The host appends `\n\nFollow-up:\n` and the message to the current `text` of the task. Everything before that stays exactly as it was. The host reads only the current text and never the [request history](HISTORY.md).

The rest is the same as for `task.revise`, in one transaction.

- The task gets its next revision and the branch name that belongs to it.
- Every run so far is withdrawn, and a result that still arrives from one is never used.
- One new attempt starts with the whole joined text. Its seed is the last sealed change. When the interrupted attempt sealed nothing, the seed before it stays.
- The candidate and its evidence leave the row.

### How it builds on the last change

The seed decides what the model reads as the current files. This holds for `task.followup`, `task.revise` and a message that waited.

- The host writes the sealed Git tree of the seed into a new private folder and checks that the files match it. It never reads the checkout of an earlier attempt.
- The model edits those files and sends only what is new. The host carries over every other part of the last change byte for byte, including files that an earlier turn created or deleted.
- Checks, reviews and the person still get the whole difference from the starting commit, and so does the branch.
- The model can edit an earlier change again or put the original text of a file back. A file without a difference leaves the change.
- When the answer adds nothing, or takes everything back, the attempt ends with `no_change`. The last sealed change stays the seed of the next message.
- When the sealed tree is missing or damaged, the attempt ends with `workspace_damaged` before any model is asked. The host never continues from the starting commit instead.

The model can also delete a file that an earlier turn created, or an approved source file of the starting commit. A created file then leaves the change, and a starting file shows as deleted until a later turn brings it back. [File edits](FILE-EDITS.md) holds the rules and limits.

### Repeats

A repeat with the same `req` and content returns the first answer, also after a restart, and starts nothing. A second message for the same revision is `stale_subject`. Show the new revision and let the person send it again.

## Who may send it

A person, or a frame whose grant names follow-ups. A grant to revise, or any other earlier grant, does not include it.

## Refusals

A refusal changes nothing.

| Code | Cause |
|---|---|
| `invalid_payload` | The message is empty, the joined text exceeds 16,384 bytes of UTF-8, or the source references would change |
| `stale_subject` | The task has another revision |
| `plan_mismatch` | The route is not the one of the task, or the repository or route is not ready. For a frame also when the repository has moved on from the base of the task. A person [can continue it then](BASE.md) |
| `outcome_unknown` | A run ended in an unknown way |
| `busy` | The branch is being created |
| `over_limit` | Too many withdrawn runs have not ended |
| `stopped` | The task was stopped |
| `decision_open` | A person is asked about the branch. Decline it first |
| `already_applied` | The current change already has a branch |
| `queue_pending` | Another message already waits. Remove it first |

`task.revise` continues a stopped task, one with an open decision and one with a branch. A task that failed, or whose branch was declined, takes a follow-up.

## Source

A [reference](../host/CONTEXT.md) decides which files the model receives, so a follow-up never brings one. That includes a repeated reference and a damaged one. A follow-up is also refused when the request itself holds a damaged reference. Use `task.revise` to choose other source.

A person can send [attached context](TRAY.md) beside the words of a follow-up or of a message that waits. It has limits of its own, and a reference inside it is only quoted text.

## A message that waits

`task.queue` leaves the current work alone and stores one message for the time after it. `task.unqueue` removes that message. A host that takes both lists the one capability `task.queue` as `proven`. `task.replace_queued` puts a new message in the place of the waiting one. No capability speaks of it, and [Replacing it](#replacing-it) says what that means for a client.

| Command | Payload | `expect` |
|---|---|---|
| `task.queue` | `text` and `route`, as for `task.followup` | The task and the revision that the sender saw |
| `task.unqueue` | `ticket`, the `id` of the waiting message | The same |
| `task.replace_queued` | `text` and `route` of the new message, and `ticket` of the one that it replaces | The same |

```submit
{"expect":{"revision":1,"task":"t1"},"payload":{"route":"opus","text":"Then document it"},"req":"r3","t":"submit","tag":"task.queue"}
```

```submit
{"expect":{"revision":1,"task":"t1"},"payload":{"ticket":"q1"},"req":"r4","t":"submit","tag":"task.unqueue"}
```

```submit
{"expect":{"revision":1,"task":"t1"},"payload":{"route":"opus","text":"Then add a test","ticket":"q1"},"req":"r5","t":"submit","tag":"task.replace_queued"}
```

None of them changes the request, the revision, the branch name or any run. A repeat with the same `req` and content returns the first answer.

### The row

While a message waits, the task and its row have one more field. Without one the field is absent and never `null`, so every other task keeps the exact shape it had before.

| Field of `queued` | Value |
|---|---|
| `id` | The ticket. The host makes a new one for each message, also for one that replaces another |
| `text` | Only the waiting message |
| `held` | `false` while it goes out by itself, `true` once only a person can decide about it |

A task holds at most one. Until it is gone, a second `task.queue`, `task.followup`, `task.revise`, `task.recheck`, `task.propose` and a manual edit are refused with `queue_pending`. `task.stop` works as always. When nothing else prevents Apply, `blocked` is `queue_pending`.

### Replacing it

Send `task.replace_queued` only when a person asks to replace exactly this message. `text` is the complete new message. The host never joins it with the old one, and a client must not guess how to.

One transaction takes the old message out and puts the new one in, with a new ticket and `held` as `false`. The task counts one more step and nothing else about it changes. A removal followed by a second `task.queue` can lose the old message without keeping the new one. This command cannot. After a refusal, a failed write or a host that died, either the old message waits or the new one does.

- It works only while `held` is `false`. A held message stays until a person removes it.
- The old ticket names nothing afterwards. No old screen can remove or replace the new message.
- When it meets the last result, exactly one of the two messages goes out. If the old one was faster, the answer is `stale_subject`.
- After a lost reply, send the same `req` and content again. That gives the first answer, also when the new message has gone out since.
- After `stale_subject`, read the task and tell the person what waits now, if anything. Do not send the replacement again with the new ticket by yourself, because nobody asked to replace that message. Do not remove it either.

A host from before this command refuses it with `unknown_tag` and keeps the old message, although it lists `task.queue`. Do not remove the message then to queue another one. An agent sees the support of its host in the input schema of its tools.

### When it goes out

It goes out in the same transaction as the report that completes the work. All of this must hold at that moment.

- The current revision has a sealed change, and every required check and review of it passed. A check that is only `consistent` does not count.
- No run is left. A withdrawn run of an earlier revision delays the message until its end is confirmed.
- There was no stop, no problem and no unknown outcome, and no decision is open.
- The host resolves exactly the same plan again, including the definition of every check.

The rest is the same as for a follow-up. The text is joined in the same way, the revision goes up by one, the completed change is the seed and one attempt starts. `queued` leaves the row in that step, so no repeated report and no restart can send the message again. It needs no open window and no voice connection.

### When it is held

In every other case `held` becomes `true` and the message stays. That covers a stop, a failed or interrupted attempt, an unknown outcome, a check that failed, was limited or gave no result, and a changed plan. A commit of the person counts as a changed plan here, because the message would [run on the earlier commit](BASE.md) without anybody being asked. Nothing sets `held` back, not even a late report that everything ended well. A person removes the message and then sends what they want now.

Two cases hold a message although the work itself is complete.

- The next attempt cannot be recorded, for example because the outbox is full. The report is then recorded alone and the host logs a fault.
- A host that has just started records a stored result before it has read its repositories and models again, so it finds no plan.

### Refusals of `task.queue`

A refusal changes nothing. The first cause in this order is named.

| Code | Cause |
|---|---|
| `stale_subject` | The task has another revision |
| `queue_pending` | A message already waits |
| `outcome_unknown` | A run ended in an unknown way |
| `stopped` | The task was stopped |
| `nothing_running` | The work ended before the message came, or it never ran. Ask whether to send it as a follow-up |
| `busy` | The branch is being created |
| `proof_failed` | A check or review of this change has already failed |
| `proof_missing` | A check of this change was already limited, or ended without a result |
| `plan_mismatch` | The route is not the one of the task, the plan changed since the task started, or the repository has moved on from its base |
| `invalid_payload` | The same causes as for `task.followup`. The message is judged with the request that it will join |

A client must not turn `nothing_running` into a follow-up by itself, because the person has not seen the finished change.

### Refusals of `task.replace_queued`

The rules and their order are those of `task.queue`, with `stale_subject` in the place of `queue_pending`. A refusal changes nothing, so the old message waits as before. A message that is not held waits only for clean work, which leaves these causes.

| Code | Cause |
|---|---|
| `stale_subject` | The task has another revision, no message waits, the ticket is not the current one, or the message is held |
| `nothing_running` | This revision is complete, and only a withdrawn run of an earlier one has not ended. The old message still goes out by itself after that. To prevent it, remove it |
| `plan_mismatch` | The same causes as for `task.queue`. The old message is held if the plan is still another one when the work ends |
| `invalid_payload` | The same causes as for `task.queue`, or `ticket` is missing or is not an identifier. The size of the old message does not count |

### Refusals of `task.unqueue`

`task.unqueue` is refused with `stale_subject` when the revision or the ticket is not the current one. That includes a message that has just gone out. An old screen can therefore never remove a newer message.

### Who may send and read it

A person, or a frame whose grant names the action. `queue` and `unqueue` are two permissions. No other grant includes either, also not the one for follow-ups. A replacement takes one message away and lets another one wait, so it needs both. It has no permission of its own.

The words of a waiting message are for the person. An agent may learn the `id` and `held` and nothing else about it. The words are in no log and no refusal. The model and the [request history](HISTORY.md) get them only when the message goes out as part of the next revision. Words that were replaced leave the row and never reach either.
