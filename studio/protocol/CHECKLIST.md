# Checklists, version 1

A repository can commit a checklist as a `*.flow.md` file. A person opens it like any other file, selects steps and adds them to the request on screen as plain text. The file runs nothing, and the host has no code for it.

```
# Improve checkout

- [ ] Test cancel
- [ ] Review the diff
```

[`examples/checkout.flow.md`](../examples/checkout.flow.md) is a complete file.

## Format

| Part | Rule |
|---|---|
| Path | A path that [`repo.text`](SOURCE.md) can name, up to 512 bytes. It ends in lowercase `.flow.md` with a name before it |
| File | Up to 16,384 bytes of UTF-8. Lines end in LF or CRLF |
| Title | The first line that is not empty. `# `, then 1 to 100 bytes |
| Steps | 1 to 32 lines after the title. `- [ ] `, then 1 to 240 bytes |
| Empty lines | Allowed anywhere. They can hold spaces |

- Markers start their line and are spelled exactly as above. A checked box, an indented step, another title or any other line makes the file something else.
- Spaces around a title or step are removed before its bytes are counted. Nothing else is changed or normalized.
- One broken rule refuses the whole file. Clients then show it as ordinary source and never offer a part of it.

## Text that is refused

A title or step must read the same in the file, in the preview and in the request. These refuse the file:

| Text | Reason |
|---|---|
| Control characters, including tabs | They hide or move text |
| Bidirectional controls, characters that show nothing and unpaired surrogates | A person cannot review them |
| A second marker at the start, such as `- `, `# `, `> ` or `[x]` | It could pass for another step or for finished work |
| Number signs as the last word of a title | Markdown leaves them out |
| `](`, or `<` before a letter, `/`, `!` or `?` | Markdown hides a part of links and tags |
| `[Source`, or `@` before 40 lowercase hexadecimal digits | These belong to a [source reference](../host/CONTEXT.md), which changes what the model receives |

- `hidden` in [`checklist-v1.json`](checklist-v1.json) lists every refused character, also for empty lines. A byte order mark is one of them.
- Joiners and variation selectors are refused too. Some emoji and some Persian and Indic words need them.
- Hebrew and Arabic letters are allowed.
- Everything else is literal text, including backticks, asterisks, shell commands and web addresses. Clients never format it, link it or act on it.

## API

| | Native, `studio_model::checklist` | Browser, `web/checklist.ts` |
|---|---|---|
| Read a file | `parse(path, text) -> Option<Checklist>` | `parse(path, text): Checklist \| null` |
| Build the text | `draft(&list, &selected) -> Option<String>` | `draft(list, selected): string \| null` |

`draft` joins the title and the selected steps in file order. It has no line break at either end and at most 7,876 bytes.

```
Improve checkout
- Test cancel
- Review the diff
```

It returns nothing when no step is selected, when `selected` has another length than the steps, or when the list breaks a rule above.

## Client rules

- Offer the checklist only when `parse` accepts the file. Show the path and the short commit from the lookup, never a source named by the file.
- Select nothing at first. Show the exact result of `draft` as the preview.
- Add that text only when the person asks, and only to the draft on screen. Put a line break between it and any text beside it, because joined text could form a source reference.
- Check that the draft stays within 16 KiB first. If it does not fit, add nothing and say so.
- Adding text never starts work, approves anything or changes the model, the target or the source references.
- Drop the selection when the person leaves the file, the target changes or the connection is no longer live.

## Tests

[`checklist-v1.json`](checklist-v1.json) holds the limits and shared cases. The tests in `crates/model/src/checklist.rs` and `web/test/checklist.test.ts` both read it. Change the format in this order: this page, the cases, then both parsers.
