# Follow-up messages, version 1

`task.followup` adds one message to a task. Use it for the next spoken or typed turn. It uses the `submit` frame of [PROTOCOL.md](PROTOCOL.md) and follows every rule of [TASKS.md](TASKS.md), so `proto` stays 1. `host/src/domain.ts` and `host/src/catalog.ts` decide it.

A host that takes it lists the capability `task.followup` as `proven` in `welcome`. An older host lists nothing and refuses the command with `unknown_tag`.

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

A repeat with the same `req` and content returns the first answer, also after a restart, and starts nothing. A second message for the same revision is `stale_subject`. Show the new revision and let the person send it again.

## Who may send it

A person, or a frame whose grant names follow-ups. A grant to revise, or any other earlier grant, does not include it.

## Refusals

A refusal changes nothing.

| Code | Cause |
|---|---|
| `invalid_payload` | The message is empty, the joined text exceeds 16,384 bytes of UTF-8, or the source references would change |
| `stale_subject` | The task has another revision |
| `plan_mismatch` | The route is not the one of the task, or its base or route is no longer offered |
| `outcome_unknown` | A run ended in an unknown way |
| `busy` | The branch is being created |
| `over_limit` | Too many withdrawn runs have not ended |
| `stopped` | The task was stopped |
| `decision_open` | A person is asked about the branch. Decline it first |
| `already_applied` | The current change already has a branch |

`task.revise` continues a stopped task, one with an open decision and one with a branch. A task that failed, or whose branch was declined, takes a follow-up.

## Source

A [reference](../host/CONTEXT.md) decides which files the model receives, so a follow-up never brings one. That includes a repeated reference and a damaged one. A follow-up is also refused when the request itself holds a damaged reference. Use `task.revise` to choose other source.
