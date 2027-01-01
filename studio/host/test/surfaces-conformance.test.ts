/**
 * The cases that the runner and Studio must read alike. `protocol/surfaces-v1.json` holds them, and
 * `crates/ui/src/surface/conformance.rs` runs the same file against Studio.
 */
import { expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { canonicalHash, executionId, type FlowSpec, fits, parseFlow, plain, safePath, validCommand } from "../surfaces/runner.ts"

setDefaultTimeout(60_000)

/** What stands for each `@` of a case: `open` and `close` as often as `times`, around `inner`. */
interface Repeat {
  readonly open: string
  readonly inner?: string
  readonly close?: string
  readonly times: number
}
interface Text {
  readonly text: string
  readonly repeat?: Repeat
}
interface Command {
  readonly words: unknown
  readonly repeat?: Repeat
}
type Bytes = string | { readonly hex: string }
type Ranges = ReadonlyArray<readonly [number, number]>
interface Split<T> {
  readonly accepted: readonly T[]
  readonly refused: readonly T[]
}
/** One flow file: `base` with some members changed, or a whole `text`. */
interface FlowCase {
  readonly why: string
  readonly members?: Readonly<Record<string, unknown>>
  /** Members as the file spells them, for what a JSON value cannot hold. */
  readonly raw?: Readonly<Record<string, string>>
  readonly without?: readonly string[]
  readonly text?: string
  readonly repeat?: Repeat
  /** One byte in place of each `@`. */
  readonly byte?: number
  readonly reads?: unknown
}
interface Cases {
  readonly version: number
  readonly characters: { readonly hidden: Ranges; readonly blank: Ranges; readonly unseen: Ranges }
  readonly plain: Split<Text> & { readonly max: number }
  readonly paths: Split<Text>
  readonly commands: Split<Command>
  readonly bundles: ReadonlyArray<{
    readonly why: string
    readonly files: ReadonlyArray<readonly [string, Bytes]>
    readonly preimage: readonly Bytes[]
    readonly sha256?: string
  }>
  readonly executions: ReadonlyArray<{
    readonly instance: string
    readonly base: number
    readonly seq: number
    readonly preimage: string
  }>
  readonly flows: Split<FlowCase> & { readonly base: Readonly<Record<string, unknown>> }
  readonly schemas: ReadonlyArray<{
    readonly why: string
    readonly schema: unknown
    readonly refused?: boolean
    readonly fits?: readonly unknown[]
    readonly misfits?: readonly unknown[]
  }>
}

// `JSON.parse` keeps a member named `__proto__` as an ordinary one, as the runner sees it.
const cases = JSON.parse(readFileSync(new URL("../../protocol/surfaces-v1.json", import.meta.url), "utf8")) as Cases
const { base } = cases.flows

const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
const bytesOf = (bytes: Bytes): Buffer => typeof bytes === "string" ? Buffer.from(bytes) : Buffer.from(bytes.hex, "hex")
const within = (ranges: Ranges, code: number): boolean => ranges.some(([from, to]) => code >= from && code <= to)

function filled(text: string, repeat: Repeat | undefined): string {
  if (repeat === undefined) return text
  if (!text.includes("@")) throw new Error(`nothing to repeat in ${text}`)
  const { close = "", inner = "", open, times } = repeat
  return text.replaceAll("@", () => `${open.repeat(times)}${inner}${close.repeat(times)}`)
}

function sourceOf({ byte, members = {}, raw = {}, repeat, text, without = [] }: FlowCase): Uint8Array {
  const found = new Map(Object.entries(base).map(([name, value]) => [name, JSON.stringify(value)]))
  for (const [name, value] of Object.entries(members)) found.set(name, JSON.stringify(value))
  for (const [name, spelled] of Object.entries(raw)) found.set(name, spelled)
  for (const name of without) found.delete(name)
  const listed = [...found].map(([name, value]) => `${JSON.stringify(name)}: ${value}`).join(", ")
  const source = Buffer.from(filled(text ?? `{${listed}}`, repeat))
  return byte === undefined ? source : source.map((b) => b === 0x40 ? byte : b)
}

/** Whether a flow with one step, or with one title, reads. */
const reads = (title: string, step: Readonly<Record<string, unknown>>): boolean =>
  parseFlow("checks", Buffer.from(JSON.stringify({ flow: 1, id: "checks", title, steps: [step], success: [] }))) !== null

/** What a person is shown of a flow, in the form of `reads` in the cases. */
const described = ({ steps, title }: FlowSpec): unknown => ({
  title,
  steps: steps.map((step) => {
    const { id, run, title } = step
    if (step.run === "terminal.run") return { id, run, title, command: step.command }
    return step.run === "files.read" ? { id, run, title, path: step.path } : { id, run, title }
  })
})

test("titles, paths and commands of the shared cases read alike alone and in a flow", () => {
  expect(cases.version).toBe(1)
  for (const [expected, texts] of [[true, cases.plain.accepted], [false, cases.plain.refused]] as const) {
    for (const { repeat, text } of texts) {
      const title = filled(text, repeat)
      expect([title, plain(title, cases.plain.max)]).toEqual([title, expected])
      expect([title, reads(title, { id: "a", run: "task.read", title: "Read" })]).toEqual([title, expected])
    }
  }
  for (const [expected, paths] of [[true, cases.paths.accepted], [false, cases.paths.refused]] as const) {
    for (const { repeat, text } of paths) {
      const path = filled(text, repeat)
      expect([path, safePath(path)]).toEqual([path, expected])
      expect([path, reads("Read", { id: "a", run: "files.read", title: "Read", path })]).toEqual([path, expected])
    }
  }
  for (const [expected, commands] of [[true, cases.commands.accepted], [false, cases.commands.refused]] as const) {
    for (const { repeat, words } of commands) {
      const command: unknown = JSON.parse(filled(JSON.stringify(words), repeat))
      expect([command, validCommand(command)]).toEqual([command, expected])
      expect([command, reads("Run", { id: "a", run: "terminal.run", title: "Run", command })]).toEqual([command, expected])
    }
  }
})

test("characters of the shared cases are hidden, blank or unseen alike", () => {
  const { blank, hidden, unseen } = cases.characters
  const wrong: string[] = []
  // Every character of the first plane, a sample of the others, and both sides of every end of a range.
  // Half a surrogate pair is no character.
  const codes = new Set<number>()
  for (let code = 0; code <= 0x10ffff; code += code < 0xffff ? 1 : 257) codes.add(code)
  for (const [from, to] of [...hidden, ...blank, ...unseen]) for (const code of [from - 1, from, to, to + 1]) codes.add(code)
  for (const code of codes) {
    if (code < 0 || (code >= 0xd800 && code <= 0xdfff)) continue
    const char = String.fromCodePoint(code)
    const seen = !within(hidden, code)
    const found = [
      plain(`a${char}b`, 64), plain(char, 64), validCommand(["bun", `a${char}b`]), safePath(`docs/a${char}b`)
    ]
    const expected = [seen, seen && !within(blank, code), seen && !within(unseen, code), seen && char !== "\\"]
    if (!Bun.deepEquals(found, expected)) wrong.push(`U+${code.toString(16)} ${JSON.stringify(found)}`)
  }
  expect(wrong).toEqual([])
})

test("bundles and executions of the shared cases hash exactly what the cases spell out", () => {
  for (const { files, preimage, sha256: known, why } of cases.bundles) {
    const hash = canonicalHash(new Map(files.map(([name, bytes]) => [name, bytesOf(bytes)])))
    expect([why, hash]).toEqual([why, sha256(Buffer.concat(preimage.map(bytesOf)))])
    if (known !== undefined) expect([why, hash]).toEqual([why, known])
  }
  for (const { base, instance, preimage, seq } of cases.executions) {
    expect([preimage, executionId(instance, base, seq)]).toEqual([preimage, sha256(preimage)])
  }
})

test("flows of the shared cases are accepted and refused alike", () => {
  for (const flow of cases.flows.accepted) {
    const found = parseFlow("checks", sourceOf(flow))
    expect([flow.why, found === null]).toEqual([flow.why, false])
    if (found !== null && flow.reads !== undefined) expect([flow.why, described(found)]).toEqual([flow.why, flow.reads])
  }
  for (const flow of cases.flows.refused) {
    expect([flow.why, parseFlow("checks", sourceOf(flow))]).toEqual([flow.why, null])
  }
})

test("schemas of the shared cases fit the same values", () => {
  for (const { fits: good = [], misfits: bad = [], refused = false, schema, why } of cases.schemas) {
    const flow = parseFlow("checks", sourceOf({ why, members: { input: schema } }))
    expect([why, flow === null]).toEqual([why, refused])
    if (flow === null) continue
    for (const value of good) expect([why, value, fits(flow.input, value)]).toEqual([why, value, true])
    for (const value of bad) expect([why, value, fits(flow.input, value)]).toEqual([why, value, false])
  }
})
