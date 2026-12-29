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
2. The complete text of each referenced file at the base commit. Local edits are not included.
3. `REFERENCED LINES` with the text of each line, because the files carry no line numbers. A line over 200 characters is cut there and says so.
4. On a correction, the earlier sealed diff in full.

It can edit only the files in step 2. An edit elsewhere or a new file ends the attempt as `out_of_scope`.

## Corrections

Each revision starts from the base commit again. The earlier change comes back only through its sealed diff, and that diff still has to pass every check it passed before.

- It was sealed in this task, for this repository and base, and not in a later revision.
- It was made under the same approved settings and in the same project.
- Every path in it is still inside the approved scope.

A correction with references adds one check. Every path in the diff must also be referenced, because the model could not repeat the other edits and they would be lost. A file that the earlier change created is not in the base commit and cannot be referenced. Remove every reference to correct such a change.

The rest is as before. The seal records the digest of the whole launch, including the text with its references. Before writing, Studio checks each file in the prompt against the bytes that the model saw. The sealed change must contain exactly the planned files. The reviewer receives the request and the sealed diff. References change neither the model for a role nor its alternates.
