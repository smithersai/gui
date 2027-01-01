# Attached context, version 1

A person can send context beside the words of a message. It comes from the [Tray](SURFACES.md#tray) and holds files, rules, review notes and gathered items. It travels in a field of its own, so the words keep their whole 16 KiB and a quoted source reference stays a quotation. `proto` stays 1 and every rule of [TASKS.md](TASKS.md) and [FOLLOWUP.md](FOLLOWUP.md) holds for the words alone.

`host/src/tray.ts` decides the rules, `host/src/catalog.ts` applies them in the transaction of the command and `host/src/enact.ts` shows the text to a model. `crates/model/src/tray.rs` is the same contract for the Mac app. Digests and sizes in the examples are illustrative, and the tests of both decode every one.

## Which host takes it

A host that takes it lists the capability `task.tray` as `proven` in `welcome`. Send `tray` to no other host. An older one refuses the whole command with `invalid_payload`, because it knows no such field.

Without the capability the Mac app adds the Tray to the words, as it did before. Both then share 16 KiB, and a Tray that holds `[Source ` cannot go.

## Command

`tray` is an optional field in the payload of three commands. Without it each command is exactly what it was.

| Command | The attachment belongs to |
|---|---|
| `task.start` | Revision 1 |
| `task.followup` | The next revision |
| `task.queue` | The waiting message. It goes out with that message |

Every other command refuses the field with `invalid_payload`.

```submit
{"payload":{"base":"0123456789abcdef0123456789abcdef01234567","branch":"smithers/auto","repo":"orchard","route":"opus","text":"Make project slugs unique","tray":{"entries":[{"kind":"rule","label":"Slugs","text":"A slug never changes once it is public."},{"kind":"file","path":"src/slug.ts","role":"editable","text":"export const slug = 1\n"},{"kind":"file","path":"src/other.ts","role":"reference","text":"export const other = 1\n"}],"version":1}},"req":"r1","t":"submit","tag":"task.start"}
{"expect":{"revision":1,"task":"t1"},"payload":{"route":"opus","text":"Please address this","tray":{"entries":[{"kind":"note","label":"Review notes","text":"src/slug.ts:3-4\nRename this. It was copied from [Source src/other.ts:1"}],"version":1}},"req":"r2","t":"submit","tag":"task.followup"}
{"expect":{"revision":2,"task":"t1"},"payload":{"route":"opus","text":"Then document it","tray":{"entries":[{"kind":"item","label":"Failing test","text":"slug.test.ts line 12"}],"version":1}},"req":"r3","t":"submit","tag":"task.queue"}
```

`tray` is `{ version, entries }`, where `version` is 1. A model reads the entries in their order. Each is one of two shapes with exactly these fields.

| Shape | Fields |
|---|---|
| A file | `kind` is `file`, `role`, `path` and `text` |
| A text | `kind` is `rule`, `note`, `item` or `other`, `label` and `text` |

| `role` | Meaning |
|---|---|
| `editable` | The person expects changes here. It grants nothing |
| `reference` | To read |
| `signatures` | To read, with only the declaration lines |

- A `path` is relative to the repository, with `/` between its parts. No part is empty or starts with a dot. Each path appears once.
- A `label` is one line without spaces around it.
- Neither holds a control character or an invisible mark that changes the direction of text.
- A `text` can be empty. It holds no NUL.

A client sends text and never a digest. Nobody can name a stored text that they did not send.

## Limits

They are independent of each other. A client checks them before it sends, and the host checks them again.

| What | Limit |
|---|---|
| The words, joined with the request | 16 KiB, as without an attachment |
| One attachment, as canonical JSON | 128 KiB |
| Entries of one attachment | 320 |
| A path, a label | 512 bytes, 160 bytes |
| Attachments of one task, including one that waits | 16 |
| All attachments of one task together | 512 KiB |

The longest words and the largest attachment together still fit in one frame.

## What the host does

1. It takes `tray` out of the payload and checks it. The rest is read as it always was.
2. It stores the attachment as one text and names it by SHA-256.
3. One transaction takes the command, adds the attachment to its row and launches the attempt with the digests.

Step 2 is durable before step 3. After a refusal the stored text stays behind, no row names it and no model gets it. A repeat with the same `req`, words and attachment returns the first answer, also after a restart. The same `req` with another attachment is `identity_conflict`.

An attachment is context and never scope.

- Nothing in it is read as a [source reference](../host/CONTEXT.md). It opens no file, narrows nothing and refuses nothing. In the words the rules for references stay as they are.
- What a model may edit still comes from the settings and the references of the request.
- Each file must be one that the settings let a model read, under the same path and content rules as a file that the host reads itself. The host checks this when it takes the command and again before any model starts.
- The host does not compare the text of a file with the repository. The model is told that `CURRENT FILES` are right wherever a copy differs.

## What a model reads

The builder and every model review get a section `ATTACHED CONTEXT` with every attachment of the task so far, oldest first. The Mac app shows the same form before a send.

````text
Attachment 1 of 2

Rule: Slugs
```
A slug never changes once it is public.
```

Editable: src/slug.ts
```
export const slug = 1
```
````

A fence is always longer than every run of backticks in its text. Checks run without attachments, because they never read the request.

Attempts and reviews name the attachments in the optional field `tray` of their launch. It holds 1 to 16 digests with a comma between them, oldest first. It is absent without any.

```launch
{"base":"0123456789abcdef0123456789abcdef01234567","flow":"attempt","repo":"orchard","revision":2,"route":"opus","run":"a2","seed":null,"task":"t1","text":"Make project slugs unique\n\nFollow-up:\nPlease address this","tray":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef,fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"}
```

## Row

Each task with an attachment has one row in the table `trays`, with the `id` of the task. A task without any has none. The task row, its `rev` and its history stay as they were.

| Field | Meaning |
|---|---|
| `id` | The task |
| `rev` | Counts the changes of this row and says nothing about the task |
| `sent` | What went out, oldest first. Each has the `revision` that it came with |
| `queued` | What waits with a message, with the `ticket` of that message, or `null` |

Each attachment has these fields too.

| Field | Meaning |
|---|---|
| `digest` | Names the stored text. Read it with `blob`, like a diff or a log |
| `bytes` | Its size |
| `files` `blocks` | How many files and how many texts |
| `names` | The first 8 paths and labels. A long one starts with `…` |

```row
{"id":"t1","queued":{"blocks":1,"bytes":99,"digest":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff","files":0,"names":["Failing test"],"ticket":"q1"},"rev":3,"sent":[{"blocks":1,"bytes":296,"digest":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","files":2,"names":["Slugs","src/slug.ts","src/other.ts"],"revision":1},{"blocks":1,"bytes":154,"digest":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210","files":0,"names":["Review notes"],"revision":2}]}
```

Only the person's own clients get these rows. An agent or voice gets neither the rows nor the text.

### How it changes

- The list only grows. Every later revision reads what came before, also after `task.revise`, which replaces only the words. To work without it, start new work.
- A correction that names fewer files narrows `CURRENT FILES` and nothing else. A copy of a file that an earlier message attached is still in `ATTACHED CONTEXT`, even when no reference names that file any more.
- `task.replace_queued` keeps the waiting attachment and gives it the new ticket.
- `task.unqueue` drops it.
- When the message goes out, its attachment moves to `sent` in the same transaction.
- A message that is held keeps its attachment until a person removes the message.

## What a person sees

Nothing that a model reads is hidden from the person who approves its work. A decision names one revision, and the attachments of a revision never change.

| Where | What |
|---|---|
| **Tray**, before a send | The exact text and its size |
| The conversation and **Activity** | Every attachment with its names, size and revision. **View** opens the stored text |
| The queued message | What waits with it |
| The approval bar and its confirmation | One line with how many attachments the models read |
| **Review correction**, in the Mac app and the paired browser | Everything that goes along besides the new words, before the words themselves |
| The paired browser | The same list with the text on request, and the line in its confirmation |

### Before a correction goes out

Comparing the old words with the new ones cannot show what travels beside them. So **Review correction** has a part named **Goes along with this correction**. It is absent when nothing goes along.

- It names every attachment with its revision and its names, and says that removing a file reference does not remove an attachment.
- It names the earlier change too. The host continues a correction from the latest change of the task, or from an older one when the last revision made none.
- In the Mac app **View** opens the exact text. It leaves the sheet, and the correction stays as an unsent draft. In the browser **Keep editing** leads back to the same list under the request.
- **Open New work** goes to the draft of new work, which carries none of this. It sends nothing, copies nothing and discards nothing. The correction stays with its task. The new draft still needs its own repository, model and Send.

**Send correction** sends the words alone. When the attachments or the change are no longer the ones that the sheet named, it sends nothing and asks for another review. A correction closes an open decision, and the approval of an earlier revision never counts for a later one.

## Refusals

A refusal changes nothing, and the Tray keeps what it held. The refusals of the command itself come first.

| Code | Cause |
|---|---|
| `invalid_payload` | The attachment is empty, damaged or over a limit of its own, or the command does not take one |
| `forbidden` | An agent or voice sent it. Only a person attaches context |
| `tray_denied` | The settings do not let a model read one of its files |
| `tray_full` | The task has 16 attachments, or they would exceed 512 KiB together |

`not_found`, `stale_subject`, `queue_pending` and the others mean what they mean without an attachment. An agent's grant does not change this, because no grant includes attachments.

When the host cannot read a stored attachment any more, the attempt or review ends before any model starts. It never goes on without it.

## Older versions

- **An older client** ignores the table `trays`, like every table that it does not know. Its tasks look and work as before, without the list.
- **An older host on the same state** keeps the rows and does not read them. It refuses a launch that names an attachment and never runs it without one. A waiting message goes out with its words alone there, so let it finish or remove it before you go back.
- **State from before** needs no migration. A Tray that an older version added to a request stays part of that request.

## What does not work yet

- The paired browser shows attachments and cannot send any.
- **Use in draft** and **Copy** on a held message take its words alone. The message says so, and **View** still opens the rest.
- An attachment cannot be taken out of a task again. **Review correction** says so and points to new work.
- **Retry work** sends the unchanged request again without that sheet. What goes along is in the conversation above it.
- The browser shows the exact text under the request, and not inside **Review correction**.
- A Tray that was not sent is gone when the app quits. Notes, rules and named presets stay.

## Try it

1. Open a repository in the Mac app and choose **New work**.
2. Press ⌥⌘T, add a file as **Reference** and type a request.
3. Press Send. The conversation shows the request exactly as you typed it, and the attachment below it.
4. Choose **View** to read what the models get.
5. Write a review note that contains `[Source src/slug.ts:1`, gather it with ⌥⌘↩ and send a follow-up. The note goes along and changes nothing about the files that the model can edit.
6. While the work runs, gather something else and choose **After this**. The queued message shows what waits with it.
7. Quit and reopen Studio. Everything above is still there.
8. Choose **Edit request**, remove a file reference and choose **Review correction**. The sheet names each attachment and the earlier change that still go along. Choose **View** to read one, then review again.
9. Choose **Open New work** in that sheet. The new draft is empty or as you left it, nothing was sent, and the correction still waits in its task.
10. Pair a browser, edit the same request there and choose **Review correction**. It names the same things.
