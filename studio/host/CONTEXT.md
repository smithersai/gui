# Source references

A request decides how much source the builder model receives.

| Request | Current files | New files |
|---|---|---|
| Without a reference | Every approved file, or nothing if they do not fit | As the settings allow |
| With one or more references | Exactly the referenced files | None |

A reference has one form. The source reader inserts it.

```
[Source src/slug.ts:1 · orchard@<full base commit>]
```

It names the path, the line, the repository id and the commit that the work starts from. Studio never chooses files by itself. [`src/context.ts`](src/context.ts) holds the rules and [`src/enact.ts`](src/enact.ts) applies them to each attempt.

## What a reference must satisfy

Studio checks these before it starts a model. One bad reference refuses the whole attempt, and the approved folders are never sent instead. [`problems.json`](../protocol/problems.json) holds the sentence for each code.

| Code | Cause |
|---|---|
| `bad_reference` | The text starts or ends like a reference and is not a whole one. `[Source ` always counts as a start |
| `reference_repository` | The repository id is not the one of this work |
| `reference_moved` | The commit is not the base of this work |
| `reference_denied` | The settings do not allow the path. The answer is the same whether or not the file exists |
| `reference_missing` | The base commit has no regular file with this exact path |
| `reference_line` | The file has fewer lines |
| `reference_incomplete` | The earlier change of this task touches a file that the correction does not reference |
| `context_too_large` | The files exceed 512 paths, 1 MiB together or 256 KiB each. This also applies without references |

- Lines count from 1. A line break at the end of a file does not start another line, and an empty file has one line.
- A reference grants nothing. The path must already be in `files` or under `folders` in the settings.
- Several references to one file send it once.
- The line check needs the private checkout, so a refusal for a line leaves an unused checkout behind. So does `context_too_large`.

## What the model receives

1. The request as it was written, with its references.
2. `CURRENT FILES` with the complete text of each referenced file. A first attempt gets the text at the base commit. A correction gets the text that the last sealed change left. Local edits are never included.
3. `REFERENCED LINES` with the text of each line at the base commit, because the files carry no line numbers. A line over 200 characters is cut there and says so.
4. On a correction, `EARLIER CHANGE` with the full sealed diff from the base commit. `CURRENT FILES` already contain it.

With references, the model can edit or [delete](../protocol/FILE-EDITS.md) only the files in step 2. An edit elsewhere or a new file ends the attempt as `out_of_scope`. A correction can also bring back a referenced file that an earlier turn deleted.

What a person attached with the [Tray](../protocol/SURFACES.md#tray) follows as [`ATTACHED CONTEXT`](../protocol/TRAY.md#what-a-model-reads). These are copies to read, also of files that the request does not reference. They add nothing to `CURRENT FILES` and never change what the model can edit. A source reference inside them is only quoted text. Each attached file must be one that the settings let a model read. Otherwise the host refuses the message as `tray_denied`.

## Corrections

A correction continues the last sealed change of its task. When the latest attempt sealed nothing, the sealed change before it counts. A task without any sealed change starts from the base commit again.

| | Follow up | Edit request |
|---|---|---|
| Request | Your message is added to it | Your text replaces all of it |
| References | Stay the same | May change |
| Model | Stays the same | May change |
| Current files | From the last sealed change | From the last sealed change |

Studio writes the sealed Git tree into a new private folder and checks that the files match it. It never reads the checkout of an earlier attempt. A missing or damaged tree ends the attempt as `workspace_damaged` before any model starts.

The model sends only new edits. Studio carries over the rest of the earlier change byte for byte and writes everything into a new checkout of the base commit. The new sealed diff is the whole difference from the base commit, so the checks, the review and the branch cover every turn.

### What a correction can reach

The sealed change must meet these conditions.

- It was sealed in this task, for this repository and base, in this revision or an earlier one.
- It was made under the same approved settings and in the same project.
- Every path in it is still inside the approved scope.

Without references, the model receives every approved file, including those that an earlier turn created. It can also create files as the settings allow.

If a request refers to only some of the files in the earlier change, Studio stops before it calls a worker. Choose **Edit references** and include every file from the earlier change. Changing a line number or sending another message leaves the missing file out.

If an earlier turn created a file, the base commit has no line to reference for it. To continue, remove every reference from the full request. Review the scope before sending. This lets the worker read all approved source files.

A reference always names a line of the base commit, also on a correction. Studio checks the line and quotes its text from that commit. An earlier turn may have moved or changed the line in `CURRENT FILES`, and the prompt tells the model so. To point at newer text, describe it in the request.

After a commit of your own, the source reader shows the new commit, and the task [keeps the one it started from](../protocol/BASE.md). A reference from the reader then ends a correction of that task as `reference_moved`. Start new work to refer to current source.

### Undoing and changing nothing

- The model can put a file back to its base text. That file then leaves the change.
- The model can delete a file that an earlier turn created. That file then leaves the change too. A deleted file of the base commit stays in the change as a deletion.
- An attempt ends as `no_change` when the answer has no edit, when one of its edits leaves the text as it was, or when nothing differs from the base commit any more. Nothing is sealed, and the next correction continues from the same sealed change. When the model sends no edit and explains why, the task shows its words.

## Sealing and review

The seal records the digest of the whole launch, including the text with its references. Before writing, Studio checks each starting file in the new checkout against the base text that it read earlier. The sealed change must contain exactly the planned files, including those carried over. The reviewer receives the request and the sealed diff. References change neither the model for a role nor its alternates.
