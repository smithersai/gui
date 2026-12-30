# Request history, version 1

One query lets a person read what they asked for in an earlier revision of a task. It uses the `read` and `rows` frames of [PROTOCOL.md](PROTOCOL.md), so `proto` stays 1. `host/src/history.ts` answers it.

A host that answers it lists the capability `task.history` as `proven` in `welcome`. An older host lists nothing and refuses the query with `unknown_tag`. Only an authenticated person session has `read` frames. Agents, MCP clients and models get nothing new.

Queuing a [follow-up](FOLLOWUP.md) leaves the current revision alone. The message becomes part of the request only when the next attempt starts. Removing a waiting message creates no history entry.

## Query

| Field | Value |
|---|---|
| `query` | `task.request` |
| `args` | Exactly `task`, a task identifier, and `revision`, a whole number from 1 |
| `limit` | 1 |

```
{"args":{"revision":2,"task":"t1"},"limit":1,"query":"task.request","req":"r1","t":"read"}
{"req":"r1","rows":[{"id":"t1","rev":2,"row":{"revision":2,"text":"Make slugs unique"},"table":"request"}],"t":"rows"}
```

A task has the revisions 1 to the `revision` in its row, so a client asks for one of them. There is no list query, and `next` is always absent.

## Answers

| Answer | Meaning | What a client shows |
|---|---|---|
| One row | The exact text of that revision | The text, literally |
| No rows | The revision existed and its text was not kept | That this request was not kept |
| `not_found` | The task is not here, or it has no such revision yet | That it is not available |
| `invalid_payload` | A field, its type or `limit` is wrong | Nothing. Fix the client |
| `unknown_tag` | This host has no history | Hide earlier requests |
| `over_limit` | Eight queries of this connection already wait | Wait for earlier replies |
| `unavailable` | The host could not read the stored text | Offer to try again |

Never show a gap as an error or as an empty request. A refusal never repeats a task or a text, and the log holds only the fixed code of an unexpected failure.

A text holds 1 to 16,384 bytes of UTF-8 and is not blank. The text of a task and revision never changes, and it can leave the history.

## What is kept

- The host keeps the last 32 requests of each task. The current one counts.
- Revision `n` drops revision `n - 32` in the same transaction. Nothing else removes a request, and there is no time limit.
- The text commits together with its `task.start` or `task.revise`. If it cannot be stored, the whole command is refused and nothing changes.
- One stored text is below 64 KiB with its escapes, so a task holds less than 2 MiB. Ordinary text needs at most 512 KiB.
- Files, diffs and checks of an earlier revision are not part of the history. A source reference in an old request is only text.

The texts are in the private database of the workspace, in the table `studio_history`. They are never in a snapshot, a delta, a log, a prompt for a later revision or an answer to an agent. Changed permissions open another workspace, which cannot read them.

**Privacy.** Before this version, the text of an earlier revision left the live tables once its work had ended. Now it stays until 32 newer requests exist. A secret in a corrected request therefore stays on this computer longer. Dropping a row is not a secure erase, because SQLite can leave its bytes in the file until it uses the space again. There is no command to erase one request.

## Upgrade

The first start of this version adds the table and two triggers in one transaction.

| Text at that moment | Afterwards |
|---|---|
| Current request of each task | Kept |
| Earlier request whose attempt or review has not left the outbox | Kept, if it is among the last 32 |
| Any other earlier request | Already gone. The answer has no rows |

A later start finds the table and changes nothing. The schema number of the database stays 1, so an older host still opens it. That host cannot answer the query, but the trigger keeps recording under it.

The number 32 is part of the stored trigger. A version that changes it has to replace the trigger.

## Client rules

- Ask only when the capability `task.history` is `proven`, and only when the person opens an earlier request. Never load them ahead.
- Use an answer only if it has no `next` and at most one row, and that row has the table `request`, the `id` of the task, the `rev` that was asked for, and a `row` with exactly the same `revision` and a valid `text`. Otherwise discard all of it and say that the answer was damaged.
- Discard a reply when the person has moved to another task or revision or closed the view. A newer revision alone does not make an answer wrong.
- Show the text as plain text. Never run it, treat it as markup, put it into the request field or send it by itself.

Both clients check this on their own and share no code with the host.

| Client | Names |
|---|---|
| Rust | `Lookup::Request { task: String, revision: u64 }` and `Found::Request { task: String, revision: u64, text: Option<String> }`. `None` is a gap |
| Browser | Optional `Port` member `request?(task: string, revision: number): Promise<string \| null>`. `null` is a gap |
