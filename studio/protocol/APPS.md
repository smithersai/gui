# Installed views, version 1

An app adds one or more views to Studio. A view is a short list of plain blocks, such as the request, the runs and the proofs of the open task. The client draws every block itself from what it already shows. The app only chooses the blocks, their order and a few literal sentences.

Apps are personal and optional. A person installs one by copying a file, and nothing in Studio installs, downloads or suggests one. Without an app there is no sign of this feature.

An app is a [Smithers plugin manifest](https://github.com/smithersai/smithers) with `apiVersion` 1. The host reads it with the parser of `@smthrs/plugin` and then accepts only the small part listed below. [`handoff.json`](../examples/handoff.json) is a complete app. `host/src/apps.ts` implements this page.

## Install an app

Work from `studio/host`. This installs the example on a Mac.

```sh
home="$HOME/Library/Application Support/Smithers Studio"
mkdir -p -m 700 "$home/apps"
install -m 600 ../examples/handoff.json "$home/apps/handoff.json"
```

On Linux the folder is `~/.local/share/smithers-studio`. With `--home PATH` it is that path.

Restart the host after you install the first app. Use `bun src/main.ts stop` and choose **Reconnect** in the native app, or run `bun src/main.ts serve`. A host that finds no valid app at its start never shows Apps, whatever is installed later.

After that no restart is needed. The host reads the folder again each time someone opens **Apps**, so close and open Apps to see an app that you added, edited or removed. To remove an app, delete its file. An open view does not change by itself, and nothing watches the folder.

An editor that writes a file in place can be caught halfway. The app is then missing until you open Apps again. To avoid that, write the new version under a name that starts with a dot in the same folder, with mode 0600, and rename it over the old one.

| Rule | Value |
|---|---|
| Folder | `apps` in the Studio folder. A real folder that belongs to you, with mode 0700 and at most 64 entries |
| File | `*.json`, a regular file that belongs to you, with mode 0600, no second hard link and at most 65,536 bytes of UTF-8 |
| File name | 1 to 64 letters, digits, `.`, `_` or `-` before `.json`, starting with a letter or digit |
| Number | The first 8 files by name, and 8 views in total |

Names that start with a dot and files without `.json` are ignored. Links are never followed. The order of the views is the order of the file names and then the order inside each file.

## When an app is missing

No problem with an app stops the host or another app. A refused file is refused as a whole, and the log gets one line with a fixed code. The line never holds text from the file.

Every rule on this page is checked again each time. An app that breaks one after an edit is gone at the next opening, and its last good version is never shown instead. It returns once the file is repaired. The log gets a line when a problem appears and no more while it stays the same, so opening Apps again does not repeat it.

```
{"at":1767000000000,"event":"fault","where":"apps/handoff","code":"not_private"}
```

`bun src/main.ts status` prints the last lines of the log, and `logs/host.jsonl` in the Studio folder has them all.

| Code | What to do |
|---|---|
| `folder_unsafe` | Make `apps` a real folder of your own and run `chmod 700` on it |
| `folder_unreadable`, `unreadable` | Check that you can open it, then open Apps again |
| `too_many_entries` | Keep only apps in the folder |
| `loader_failed` | The host is incomplete. Install its dependencies again |
| `name_invalid` | Rename the file. The log does not repeat its name |
| `not_regular`, `linked` | Copy the file instead of linking it |
| `not_yours`, `not_private` | Own the file and run `chmod 600` on it |
| `too_large`, `not_text` | Use a smaller file, or save it as UTF-8 |
| `manifest_invalid` | The file is not JSON or not a manifest of `apiVersion` 1 |
| `id_reserved` | Choose another `id`. The core keeps this one |
| `id_conflict` | Two files have the same `id`, so neither loads. Remove one |
| `api_unsupported` | Set `requires.api` to `^1.0.0` |
| `unsupported_field`, `capability_requested`, `code_refused` | The app wants more than plain views. This host cannot run it |
| `view_invalid`, `block_invalid`, `text_invalid` | Compare the view with the next section |
| `over_limit` | Remove an app. This one no longer fits |

## What an app may contain

The manifest has exactly `apiVersion`, `id`, `version`, `title`, `description`, `requires`, `capabilities` and `contributes`.

| Field | Accepted value |
|---|---|
| `requires` | Exactly `{ "api": "^1.0.0" }` |
| `capabilities` | `[]` |
| `contributes` | Only `views`, with at least one view |

Each view has exactly these fields.

| Field | Accepted value |
|---|---|
| `id` | The app's `id`, a slash and a name, such as `handoff/project`. It matches `^[a-z][a-z0-9-]{1,39}/[a-z][a-z0-9-]{0,39}$` |
| `title` | 1 to 64 bytes of text |
| `scope`, `sizes` | `"app"` and `["full"]` |
| `path` | Different for each view of one app. Studio has no addresses and does not use it |
| `minimum` | Any role. The only reader is the owner of this host |
| `render` | `{ "kind": "blocks", "blocks": [...] }` with 1 to 8 blocks |

A block has exactly the fields shown here. The same kind may appear more than once.

| Block | What the client shows |
|---|---|
| `{ "kind": "text", "text": "..." }` | The text, 1 to 384 bytes, literally. Markup and addresses in it do nothing |
| `{ "kind": "request" }` | The text of the current request |
| `{ "kind": "branch" }` | The name of the branch and the current revision |
| `{ "kind": "runs" }` | Every run with its state, also a withdrawn one |
| `{ "kind": "proofs" }` | Every verdict, with its limits and failures |
| `{ "kind": "changes" }`, `{ "kind": "activity" }`, `{ "kind": "evidence" }` | A button that opens this part of Studio. The client writes its label |

Text and titles are valid Unicode and never only spaces. They hold no control characters (U+0000 to U+001F, U+007F to U+009F), no line separators and no marks that change the direction of text (U+061C, U+200E, U+200F, U+2028 to U+202E, U+2066 to U+2069).

## What an app cannot do

- It runs no code and holds no HTML, images, links or styles. It cannot name a file, an address or a flow.
- It cannot start, stop, approve or change anything, and it gets no permission from being installed.
- It cannot filter, count or explain the data of a task. A block shows everything of its kind.
- It cannot be installed by a project, a model, an agent or a page. Nobody can send the host a path.
- It is no evidence. A sentence in an app is a note of the person who wrote it, not a result of Studio.

Its text stays on this computer. It is never in a snapshot, a delta, a prompt, a log or an answer to an agent.

## Query

A host with at least one valid view at its start lists the capability `studio.apps` as `proven` in `welcome` until it stops, also when the last view is removed. Any other host lists nothing and refuses the query with `unknown_tag`. The query uses the `read` and `rows` frames of [PROTOCOL.md](PROTOCOL.md), so `proto` stays 1. Only an authenticated person session has `read` frames.

| Field | Value |
|---|---|
| `query` | `studio.views` |
| `args` | Exactly `{}`. No task is needed |
| `limit` | 1 |

```
{"args":{},"limit":1,"query":"studio.views","req":"r1","t":"read"}
{"req":"r1","rows":[{"id":"local","rev":1,"row":{"views":[{"blocks":[{"kind":"request"}],"id":"handoff/project","title":"Project handoff"}]},"table":"views"}],"t":"rows"}
```

The answer has exactly one row and never `next`. `views` holds 1 to 8 views with different ids, and each has only `id`, `title` and `blocks`.

Each valid query reads the folder again, and the answer never shows a state from before the query arrived. Queries that wait at the same time may share one reading. `rev` is always 1, also after a change, so it says nothing about whether the views are new. The host never announces a change. Ask again to see one.

| Answer | Meaning |
|---|---|
| `invalid_payload` | `args` or `limit` is wrong. Fix the client |
| `not_found` | The folder holds no valid view now. A later query can succeed |
| `unknown_tag` | This host had no valid view at its start |
| `over_limit` | Eight queries of this connection already wait |

## Client rules

- Ask only when `studio.apps` is `proven` and the person opens Apps. Never load the views ahead, and show no control for them otherwise.
- Check every rule of this page again. If one view, block or text breaks a rule, discard the whole answer and say that it was damaged.
- Discard a late answer when the host, the session, the task or its revision has changed. Drop the views when the person closes them, and ask again at the next opening.
- After a refusal show no earlier view. Keep the way to Apps, because the next query can succeed.
- Draw text literally. Fill the other blocks from the current task, and never leave out a failure, a limit or a withdrawn run.
- Do not call an app proof, and do not pass a view to a frame.

Both clients check this on their own and share no code with the host.

| Client | Names |
|---|---|
| Rust | `AppView { id, title, blocks }`, `AppBlock`, `Lookup::Apps` and `Found::Apps { views }` |
| Browser | `AppView`, `AppBlock`, and the optional members `Port.apps?()` and `View.apps?` |
