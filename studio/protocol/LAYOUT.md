# My view, version 1

My view shows the parts of one task in the order you choose. You can arrange it yourself. ChatGPT can suggest an order when its access is limited to that task, and you decide whether to use it.

A view holds block names and nothing else. Studio fills each block from the live task. Changing a view never starts, stops or changes work.

## Use it

Open a task and choose **My view**. Without a saved view you see Checks, Changes, Evidence, Runs and Request, in that order.

Choose **Edit view** to add, remove or move a block. The preview shows live data. Nothing is saved until you choose **Save view**. **Cancel** or Escape discards the preview.

When ChatGPT has suggested a view, **My view** is marked. Studio does not open it, move your focus or change what you see. Open the suggestion's preview, then choose **Use view** or **Dismiss**. You can also edit the suggestion before you save it.

| Action | What Studio saves | What Undo restores next |
|---|---|---|
| **Save view** | The order in the preview | The view you replaced |
| **Use view** | The suggested order | The view you replaced |
| **Dismiss** | The current view again, without the suggestion | The same view as before |
| **Undo** | The previous view | The view you just left |
| **Reset** | The default | The view you replaced |

- If an action saves the order you already have, Undo keeps its earlier target.
- Saving any view clears a waiting suggestion.
- Undo and Reset are hidden while a suggestion waits. Use or dismiss it first.
- **Reset** saves the default at once, in the browser and in the Mac app.

## Where a view applies

A view belongs to one task in one workspace. Every window and browser tab paired with that host shows the same saved view, and a save in one reaches the others. An unsaved preview stays in the window where you made it.

The saved view and a waiting suggestion survive later revisions, a lost connection, a host restart and the end of ChatGPT access. Another task, host or workspace has its own views.

If the connection ends, My view closes. The saved view and a waiting suggestion are kept. Do not rely on an unsaved preview to survive a reconnect or a reload.

## When a preview is out of date

A preview is tied to the task revision and the view version it started from. If either changes, Studio keeps the preview on screen and disables saving it. **Reload view** discards the preview and shows the current view.

The host checks both numbers again. When two windows save from the same version, the first save wins and the second is refused. A suggestion also raises the version, so a preview that you opened before it arrived needs a reload.

## Who can do what

| Connection | Save, use, dismiss, undo or reset | Suggest | Read the saved view |
|---|---|---|---|
| Your paired windows and tabs | Yes | No | Yes |
| ChatGPT limited to this task | No | Yes | No |
| ChatGPT with access to the repository | No | No | No |
| Agents from `settings.json` and [installed apps](APPS.md) | No | No | No |

Limited access covers every local client that uses that connection. All of them share the one waiting suggestion. [Limit access to one task](../host/CHATGPT.md#limit-access-to-one-task)

The host takes the sender from the authenticated connection. A name in a payload has no effect.

## Protocol

`task.layout` and `task.suggest` use the `submit` frame of [PROTOCOL.md](PROTOCOL.md), so `proto` stays 1. `host/src/layout.ts` decides both commands and `host/src/catalog.ts` stores the result.

A host with this feature lists the capability `task.layout` as `proven` in `welcome`. It does not depend on `studio.apps`. An older host refuses both commands with `unknown_tag`. An older client ignores the `layouts` table.

### Blocks

A nonempty value holds 1 to 7 different names with one comma between them. Spaces, uppercase letters, repeated names and unknown names are refused. Each view has one spelling.

```
blocks = name *( "," name )
```

| Name | Label |
|---|---|
| `request` | Request |
| `branch` | Branch |
| `runs` | Runs |
| `proofs` | Checks |
| `changes` | Changes |
| `evidence` | Evidence |
| `activity` | Activity |

The empty string is the default. A client draws it as `proofs,changes,evidence,runs,request`. Writing out that same order is a separate saved value that looks the same.

### Row

The table is `layouts`. The envelope's `id` and `rev` equal those in the row. All five fields are present and no others.

| Field | Value |
|---|---|
| `id` | The task |
| `rev` | A whole number from 1. Every accepted save or suggestion adds one |
| `blocks` | The saved view. It can be empty |
| `previous` | The view before the last change, or `null` if it never changed. It can be empty |
| `suggestion` | The waiting suggestion, or `null`. It is never empty |

Without a row the version is 0, `blocks` is empty, and `previous` and `suggestion` are `null`. A row is never removed, so a tombstone in this table is damaged data.

The row has its own `rev`. The task row, its `rev` and its `revision` stay the same.

### Save

Only a person can send `task.layout`. `version` is the `rev` of the row on screen, or 0 without a row. `blocks` can be empty.

```submit
{"expect":{"revision":2,"task":"t1"},"payload":{"blocks":"changes,proofs","version":0},"req":"r5","t":"submit","tag":"task.layout"}
```

This first save produces the following change.

```delta
{"changes":[{"id":"t1","rev":1,"row":{"blocks":"changes,proofs","id":"t1","previous":"","rev":1,"suggestion":null},"table":"layouts"}],"epoch":"e1","from":"c1","t":"delta","to":"c2"}
```

An accepted save raises `rev`, stores `blocks` and clears `suggestion`. If `blocks` changed, `previous` gets the old value. Otherwise `previous` stays as it is.

Undo sends `previous`. Reset sends the empty string. Dismiss sends the current `blocks`.

### Suggest

Only ChatGPT access limited to this task can send `task.suggest`. `blocks` cannot be empty. There is no `version`, because the sender cannot read the saved view.

```submit
{"expect":{"revision":2,"task":"t1"},"payload":{"blocks":"proofs,changes"},"req":"r6","t":"submit","tag":"task.suggest"}
```

An accepted suggestion raises `rev` and sets `suggestion`. `blocks` and `previous` stay as they are. One suggestion can wait at a time.

ChatGPT uses the tool `task__suggest_view`, which exists only while access is limited to one task.

| Argument | Value |
|---|---|
| `key` | A new key for each new suggestion, as for the other tools |
| `task` | The name from the status, such as `t1@2` |
| `blocks` | The whole view from top to bottom |

The answer says that the suggestion was accepted. It does not include the saved view.

### Answers

`accepted.run` is the task id. A repeat with the same `req` and content returns the first answer, also after a restart. It does not bring back a suggestion that was already dismissed.

A refusal changes nothing and never repeats the saved view.

| Code | Cause |
|---|---|
| `invalid_payload` | A field is missing, extra or not allowed |
| `not_found` | The task does not exist, or it is outside the access of the sender |
| `forbidden` | This connection cannot send the command, or its access has ended |
| `stale_subject` | The task has another revision, or a save names another version |
| `busy` | A suggestion already waits. Only `task.suggest` gets this |
| `unavailable` | The outcome is not known. Repeat the same request, or look at the current row |

The general codes of [PROTOCOL.md](PROTOCOL.md) also apply. `stale_subject` for an old revision comes before `busy`.

### Client rules

- Show My view only to a person connected to a host with the proven capability.
- Refuse a row that breaks any rule on this page, together with the update it came in.
- Keep the version and revision from the moment the person started the preview. Never replace them with newer ones to make a save pass.
- Treat a save as finished once the receipt and the new row have both arrived. They can come in either order.
- Keep failures, limits, required warnings, Stop and the branch decision available, whatever the view leaves out.
- Never open My view, move the focus or use a suggestion without the person.

### Upgrade

The database schema stays the same and there is nothing to migrate. Existing tasks start without a row. An older host leaves stored rows alone and does not show them.
