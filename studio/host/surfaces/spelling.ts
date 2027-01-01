/**
 * What `JSON.parse` keeps to itself about a file.
 *
 * It takes the last of two members with one name and drops the first without a word, and it reads `1.0`
 * as 1. Studio's bundle reader refuses both, so the runner has to see how the file spells them. One pass
 * over the text answers it and builds no second tree.
 */
export interface Spelling {
  /** How many members all objects of the text write down, also those that `JSON.parse` drops. */
  readonly members: number
  /** The value of the named member of the outermost object as it is written, or null without one. */
  readonly value: string | null
}

const QUOTE = 0x22
const BACKSLASH = 0x5c
const COLON = 0x3a
/** `[` and `{`, then `]` and `}`. */
const OPEN: ReadonlySet<number> = new Set([0x5b, 0x7b])
const CLOSE: ReadonlySet<number> = new Set([0x5d, 0x7d])
const VALUE = /[ \t\r\n]*([^ \t\r\n,}]*)/y

/** Reads a text that `JSON.parse` has already accepted. The answer for any other text means nothing. */
export function spellingOf(text: string, name: string): Spelling {
  let members = 0
  let value: string | null = null
  let depth = 0
  // The last text right inside the outermost object, with its quotes. Before a colon it names a member.
  let [from, to] = [0, 0]
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code === QUOTE) {
      const start = at
      for (at++; at < text.length && text.charCodeAt(at) !== QUOTE; at++) if (text.charCodeAt(at) === BACKSLASH) at++
      if (depth === 1) [from, to] = [start, at + 1]
    } else if (OPEN.has(code)) {
      depth++
    } else if (CLOSE.has(code)) {
      depth--
    } else if (code === COLON) {
      members++
      // A name may be written with escapes, so it is read like any other text.
      if (depth === 1 && JSON.parse(text.slice(from, to)) === name) {
        VALUE.lastIndex = at + 1
        value = VALUE.exec(text)?.[1] ?? null
      }
    }
  }
  return { members, value }
}
