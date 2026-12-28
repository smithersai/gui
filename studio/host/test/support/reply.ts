/** Writes the replies that a careful model would send. */
export type Part =
  | { readonly path: string; readonly kind: "edit"; readonly pairs: ReadonlyArray<readonly [before: string, after: string]> }
  | { readonly path: string; readonly kind: "create" | "replace"; readonly content: string }

/** Text ends in a line break, as in a file. */
const block = (text: string): string => text === "" || text.endsWith("\n") ? text : `${text}\n`

export function marksOf(prompt: string): { mark: string; brief: string } {
  const [, mark, brief] = /^@@@ ([0-9a-f]+) change ([0-9a-f]{64})$/m.exec(prompt) ?? []
  if (mark === undefined || brief === undefined) throw new Error("the prompt lacks its marker")
  return { mark, brief }
}

export function replyTo(prompt: string, parts: readonly Part[], note = ""): string {
  const { mark, brief } = marksOf(prompt)
  const line = (rest: string): string => `@@@ ${mark} ${rest}\n`
  return line(`change ${brief}`) + parts.map((part) => line(`${part.kind} ${JSON.stringify(part.path)}`) + (
    part.kind === "edit"
      ? part.pairs.map(([before, after]) => line("old") + block(before) + line("new") + block(after)).join("")
      : block(part.content))).join("") + line("end") + note
}
