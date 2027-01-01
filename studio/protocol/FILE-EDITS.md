# File edits, version 3

A builder model has no tools. It answers with plain text, and the host turns that text into edits. This page defines the answer. [`host/src/changes.ts`](../host/src/changes.ts) decides it and [`host/src/enact.ts`](../host/src/enact.ts) uses it for every attempt.

Clients never see this form. They show the sealed diff.

## The answer

Every marker line starts with `@@@` and a mark from the prompt. The host picks the mark so that neither the request nor any current file contains it.

```
@@@ 1f0c9a7e change <brief from the prompt>
@@@ 1f0c9a7e edit "src/slug.ts"
@@@ 1f0c9a7e old
whole lines of the current file
@@@ 1f0c9a7e new
the lines that replace them
@@@ 1f0c9a7e create "src/trim.ts"
the whole file
@@@ 1f0c9a7e replace "src/title.ts"
the whole new file
@@@ 1f0c9a7e delete "src/old.ts" <SHA-256 of the current file>
@@@ 1f0c9a7e end
One or two sentences for the person.
```

| Part | Path | What follows |
|---|---|---|
| `edit` | A current file | Pairs of `old` and `new`. Each `old` occurs exactly once in the file |
| `replace` | A current file | The whole new text |
| `create` | A new file that the settings allow, or one that an earlier turn deleted | The whole text |
| `delete` | A current file, then one space and its digest | Nothing |

One answer holds at most 64 parts, and each path occurs once. An answer that breaks any rule is refused as a whole, and nothing is written.

## Deleting a file

### What can be deleted

Only a file under `CURRENT FILES` in the prompt. Such a file meets all of these conditions.

- It is in `files` or under `folders` in the settings. With [source references](../host/CONTEXT.md), the request also has to name it.
- It passes the path rules for source. Hidden, reserved, credential, control, config, data, lock and excluded files do not.
- It is an ordinary file with one name, not a link or a special file, and no folder above it is a link.
- It is UTF-8 text of at most 256 KiB, without NUL, a private key or excluded source.

There is no form for a folder or a pattern. Every other path ends the attempt as `out_of_scope`, whether or not the file exists.

### The digest

The prompt ends its list of files with `DIGESTS`, which gives the SHA-256 of each current file. A delete line repeats the one of its file in full and in lowercase. On a follow-up that is the digest of the text after the last turn.

A missing or different digest ends the attempt as `bad_reply`. The brief already binds the answer to all files that the model read. The digest also proves that the model means this one of them.

### Where it happens

Only in the private checkout of the attempt. The person's checkout is never written, so their copy stays there with any local edits, also after the branch exists.

1. Before the first write the host proves that this is the checkout that it made. It then reads every approved file again and compares its type, mode and digest with what the model read. Any difference refuses the whole answer.
2. The file moves out of the checkout into the private state folder. It is not removed yet.
3. The host compares the moved file with the digest and the mode of the starting commit.
4. When every file of the answer is in place, the moved copies are removed. The starting commit still holds each of them.

If a write or a move fails, the attempt ends as `incomplete_write`. Everything stays where it is then, including the moved files, and nothing is sealed.

Git records no folders. An empty one stays in the private checkout and is absent from the branch.

## Follow-ups

Each turn starts from the last sealed change, and the new change is again the whole difference from the starting commit. See [follow-up messages](FOLLOWUP.md).

| The file before this turn | The turn deletes it | The turn says nothing about it | The turn creates it |
|---|---|---|---|
| A file of the starting commit | The change shows it as deleted | Stays as the last turn left it | Ends as `out_of_scope`, because it exists |
| Created by an earlier turn | Leaves the change, as if it never existed | Stays as the last turn left it | Ends as `out_of_scope`, because it exists |
| A file of the starting commit that an earlier turn deleted | Ends as `out_of_scope` | Stays deleted | Returns with its old mode and line breaks. With its old lines it leaves the change |

A file that one turn created and another one deleted leaves no trace. Creating it again makes a new file.

The prompt lists each deleted file of the starting commit under `NEW FILES` and says that creating it brings it back. Its old text is in `EARLIER CHANGE`.

The sealed file list has to equal the plan, including every deletion. The reviewer, the person and the branch get that same change.

## Limits

- A turn that leaves no difference from the starting commit ends as `no_change`. That happens when the only file of a task is deleted again. An empty change cannot be reviewed or applied, so the last sealed change, which still has the file, stays on record and the next message continues from it.
- A file is moved by creating the new path and deleting the old one. The diff shows both in full. The new file is never executable.
- On a disk that ignores case, such as the default one of a Mac, a name cannot change only its case. The attempt ends as `unsafe_file`, and nothing is written.
- A [command check](../host/CHECKS.md) that lists a deleted file cannot run and ends as `check_input_missing`. Remove the file from the check in the settings first. When a check does not list the deleted file, its pass is only `consistent`.
- A model decides from the request whether a deletion is wanted. The host does not judge that. Review the deleted files in **Changes** before you approve a branch.

## Tests

`host/test/delete-file.test.ts` covers the refusals, random turns against an independent oracle, real Git turns and one task from its request to the branch. `host/test/changes.test.ts` and `host/test/continue-source.test.ts` cover the other parts.

```sh
cd studio/host
bun --no-install test ./test/delete-file.test.ts ./test/changes.test.ts ./test/continue-source.test.ts
```
