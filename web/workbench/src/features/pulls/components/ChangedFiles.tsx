import { Button, Card, DiffHunks, hideWhitespaceChanges, parseUnifiedFile } from "@smthrs/ui"
import { type KeyboardEvent, useMemo } from "react"
import { changedFileAnchorId, reviewShortcutAction, stepChangedFile } from "../reviewNav"
import type { ChangedFile } from "../schema"
import { fileStatusOf, unifiedOf } from "../view"
import "./changes.css"

// Each file two commits differ by, a card each: its name in a header that stays while its diff scrolls, then the
// diff. Supports keyboard j/k file traversal across changed files without stealing editor focus. Hide whitespace leaves
// out the lines that changed only in whitespace; a file with no other change says so, and never looks unchanged.
export function ChangedFiles({ files, hideWhitespace, onHideWhitespace }: {
  readonly files: ReadonlyArray<ChangedFile>
  readonly hideWhitespace: boolean
  readonly onHideWhitespace: (hidden: boolean) => void
}) {
  const diffs = useMemo(() => files.map((file) => {
    const diff = parseUnifiedFile(unifiedOf(file), { path: file.filename, status: fileStatusOf(file.status) })
    return { filename: file.filename, ...(hideWhitespace ? hideWhitespaceChanges(diff) : { file: diff, whitespaceOnly: false }) }
  }), [files, hideWhitespace])
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target instanceof HTMLElement ? event.target : null
    const action = reviewShortcutAction({
      key: event.key,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      repeat: event.repeat,
      defaultPrevented: event.defaultPrevented,
      isComposing: event.nativeEvent.isComposing,
      ...(target !== null ? { targetTag: target.tagName, targetEditable: target.isContentEditable } : {}),
    })
    if (action === null || action.type === "focusSearch") return
    const currentCard = target?.closest("[data-filename]")
    const activeFilename = currentCard instanceof HTMLElement ? currentCard.getAttribute("data-filename") : null
    const nextFilename = stepChangedFile(files, activeFilename, action.type === "nextFile" ? "next" : "prev")
    if (nextFilename === null) return
    const nextEl = event.currentTarget.querySelector<HTMLElement>(`#${changedFileAnchorId(nextFilename)}`)
    if (nextEl !== null) {
      event.preventDefault()
      nextEl.focus()
      nextEl.scrollIntoView({ block: "nearest" })
    }
  }

  return (
    <div className="changed-files" aria-label="Changed files" onKeyDown={handleKeyDown}>
      {files.length === 0 ? null : (
        <Button
          className="changed-files-whitespace"
          variant={hideWhitespace ? "secondary" : "ghost"}
          size="sm"
          aria-pressed={hideWhitespace}
          onClick={() => onHideWhitespace(!hideWhitespace)}
        >
          Hide whitespace
        </Button>
      )}
      {diffs.map(({ filename, file, whitespaceOnly }) => (
        <Card
          key={filename}
          id={changedFileAnchorId(filename)}
          data-filename={filename}
          tabIndex={0}
          className="changed-file"
        >
          <h3 className="changed-file-name">{filename}</h3>
          {whitespaceOnly ? <p className="changed-file-whitespace">Whitespace changes only</p> : <DiffHunks file={file} />}
        </Card>
      ))}
    </div>
  )
}
