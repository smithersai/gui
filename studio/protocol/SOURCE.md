# Source queries, version 1

Two queries let a person browse committed source and point a request at a file and a line. They use the `read` and `rows` frames of [PROTOCOL.md](PROTOCOL.md), so `proto` stays 1. `host/src/source.ts` answers them.

A host that answers them lists the capability `repo.read` as `proven` in `welcome`. Any other host refuses both with `unknown_tag`. Only an authenticated person session has `read` frames. Agents, MCP clients and models get nothing new.

## Queries

All fields of `args` are required strings, and no other field is allowed.

| | `repo.files` | `repo.text` |
|---|---|---|
| `args` | `repo`, `base`, `filter` | `repo`, `base`, `path` |
| `limit` | 1 to 100 | 1 |
| Rows | Table `file`, `row` is `{path}` | One row, table `source`, `row` is `{path, text}` |
| `next` | `more` when matches were left out, otherwise absent | Always absent |

- `repo` is the id of a configured repository. `base` is the complete lowercase commit id in its current `repo` row, which must be ready.
- `filter` holds up to 160 bytes. It matches any part of the path and ignores case. An empty filter matches every file.
- `path` holds 1 to 512 bytes and must equal a listed path exactly.
- Each row has `rev` 1. Its `id` is the SHA-256 of the exact UTF-8 path in lowercase hex, so both tables use the same id for a file.
- Files come in the byte order of their paths. `more` is not a cursor. Narrow the filter to see the rest.
- `text` is the exact committed content, including a byte order mark and the original line endings.

```
{"args":{"base":"<commit>","filter":"slug","repo":"orchard"},"limit":100,"query":"repo.files","req":"r1","t":"read"}
{"args":{"base":"<commit>","path":"src/slug.ts","repo":"orchard"},"limit":1,"query":"repo.text","req":"r2","t":"read"}
```

## What can be read

The scope is the one that a model gets as input. It holds the regular committed files that `folders` and `files` in settings allow and that pass the path rules in `host/src/changes.ts`. Paths under `create` are not part of it.

Symbolic links, submodules, untracked files, local edits, hidden files, credentials by name and other file types are never listed or shown. Content rules that protect a model do not apply, because the reader is the person who owns the files.

The host looks up a requested path in the list of that commit and uses it for nothing else. Git receives only the scope from settings and object ids. Before text is sent, its bytes must hash to the object id in the commit.

## Limits

| Limit | Value | Beyond it |
|---|---|---|
| Text of one file | 131,072 bytes, and one frame after escaping | `over_limit`, never shortened |
| Files in scope for one commit | 100,000 | `over_limit` |
| Git's list of the scope | 16 MiB | `over_limit` |
| Waiting queries for each connection | 8, answered in order | `over_limit` |
| Queries in progress on the host | 8 | `over_limit` |
| Each Git process | 10 seconds, at most three for a query | `unavailable` |
| Lists in memory | 4 repositories, one commit each | The one used longest ago is dropped |

Nothing is read until the first query. A new base replaces the list of the earlier one.

## Refusals

| Code | Meaning | What a client does |
|---|---|---|
| `unknown_tag` | This host does not know the query | Hide browsing |
| `invalid_payload` | A field, size, limit or commit id has the wrong form | Fix the client |
| `stale_subject` | `base` is not the commit of a ready row, or it stopped being so during the read | Wait for the row, then ask with its base |
| `not_found` | The repository is not configured, or the scope has no such text | Say that the file cannot be shown |
| `over_limit` | A limit above was reached | Narrow the filter, or wait for earlier replies |
| `unavailable` | Git failed or took too long | Offer to try again |

`not_found` covers paths that are missing, unsafe, out of scope, binary or not UTF-8. The reply does not say which. A refusal never repeats a path or content, and the log holds only the fixed code of an unexpected failure.

## Client rules

- Show the pinned commit next to the source.
- Discard a reply when the row has another base than the request, or when a newer request replaced it.
- Keep the base with every line reference. A line number has no meaning without its commit.
