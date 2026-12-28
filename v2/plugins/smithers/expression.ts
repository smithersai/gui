/**
 * Reads the expressions of GitHub Actions, the text between `${{` and `}}`.
 *
 * What cannot be known on this computer, such as a secret or the output of an earlier step, throws
 * `Unknown` with the reason. A guess would run the wrong commands and call the result a verdict.
 */
export class Unknown extends Error { override readonly name = "Unknown" }
export type Facts = Record<string, unknown>
type Get = () => unknown

const TOKEN = /\s*(?:'((?:[^']|'')*)'|(0x[\da-f]+|-?\d+(?:\.\d+)?)|(&&|\|\||==|!=|<=|>=|[!<>()[\],.*])|([a-z_][\w-]*))/iy
const LITERALS: Record<string, unknown> = { true: true, false: false, null: null }
/** Contexts whose value is somewhere else. */
const ELSEWHERE: Record<string, string> = { secrets: "It needs a secret.", steps: "It depends on what an earlier step found out.", needs: "It depends on what another job found out.", inputs: "It needs an input that a person gives." }

const number = (v: unknown): number => v === null || v === undefined || v === "" ? 0 : typeof v === "boolean" ? Number(v) : typeof v === "object" ? NaN : Number(v)
const words = (v: unknown): string => v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)
const yes = (v: unknown): boolean => !(v === null || v === undefined || v === false || v === 0 || v === "")
/** GitHub compares text without its case, and turns values of different kinds into numbers. */
const same = (a: unknown, b: unknown): boolean => typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : (a ?? null) === (b ?? null) || number(a) === number(b)
const FUNCTIONS: Record<string, (...a: any[]) => unknown> = {
  contains: (all, one) => Array.isArray(all) ? all.some((x) => same(x, one)) : words(all).toLowerCase().includes(words(one).toLowerCase()),
  startswith: (s, x) => words(s).toLowerCase().startsWith(words(x).toLowerCase()),
  endswith: (s, x) => words(s).toLowerCase().endsWith(words(x).toLowerCase()),
  format: (s, ...a) => words(s).replace(/\{(\d+)\}/g, (_, n) => words(a[Number(n)])),
  join: (all, by = ",") => Array.isArray(all) ? all.map(words).join(by) : words(all),
  tojson: (v) => JSON.stringify(v, null, 2), fromjson: (s) => { try { return JSON.parse(words(s)) } catch { throw new Unknown("It reads a value that is not JSON.") } },
  // A job starts here with nothing that failed before it.
  success: () => true, always: () => true, failure: () => false, cancelled: () => false,
  hashfiles: () => { throw new Unknown("It depends on a hash of files.") }
}

export function evaluate(text: string, facts: Facts): unknown {
  const tokens: { kind: "text" | "number" | "sign" | "name"; is: string }[] = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < text.trimEnd().length) {
    const m = TOKEN.exec(text)
    if (!m) throw new Unknown(`This expression cannot be read: ${text.trim().slice(0, 80)}`)
    tokens.push(m[1] !== undefined ? { kind: "text", is: m[1].replaceAll("''", "'") } : m[2] !== undefined ? { kind: "number", is: m[2] } : m[3] !== undefined ? { kind: "sign", is: m[3] } : { kind: "name", is: m[4]! })
  }
  let i = 0
  const at = (sign: string): boolean => tokens[i]?.kind === "sign" && tokens[i]!.is === sign && (i++, true)
  const must = (sign: string) => { if (!at(sign)) throw new Unknown(`This expression cannot be read: ${text.trim().slice(0, 80)}`) }
  // Each part becomes a function, so the side of && or || that does not matter is never asked for.
  const any = (): Get => { let a = all(); while (at("||")) { const l = a, r = all(); a = () => { const v = l(); return yes(v) ? v : r() } } return a }
  const all = (): Get => { let a = equal(); while (at("&&")) { const l = a, r = equal(); a = () => { const v = l(); return yes(v) ? r() : v } } return a }
  const equal = (): Get => { let a = order(); for (;;) { const no = at("!="); if (!no && !at("==")) return a; const l = a, r = order(); a = () => same(l(), r()) !== no } }
  const order = (): Get => {
    const l = not()
    for (const [sign, is] of [["<=", (a: number, b: number) => a <= b], [">=", (a: number, b: number) => a >= b], ["<", (a: number, b: number) => a < b], [">", (a: number, b: number) => a > b]] as const) if (at(sign)) { const r = not(); return () => is(number(l()), number(r())) }
    return l
  }
  const not = (): Get => { if (!at("!")) return value(); const v = not(); return () => !yes(v()) }
  function value(): Get {
    if (at("(")) { const v = any(); must(")"); return path(v) }
    const t = tokens[i++]
    if (!t || t.kind === "sign") throw new Unknown(`This expression cannot be read: ${text.trim().slice(0, 80)}`)
    if (t.kind === "text") return () => t.is
    if (t.kind === "number") return () => Number(t.is)
    const name = t.is.toLowerCase()
    if (at("(")) {
      const args: Get[] = [], call = FUNCTIONS[name]
      while (!at(")")) { args.push(any()); if (!at(",")) { must(")"); break } }
      if (!call) throw new Unknown(`There is no function ${t.is}.`)
      return path(() => call(...args.map((a) => a())))
    }
    if (name in LITERALS) return () => LITERALS[name]
    return path(() => { if (ELSEWHERE[name] && !(name in facts)) throw new Unknown(ELSEWHERE[name]); return facts[name] })
  }
  function path(from: Get): Get {
    let get = from
    for (;;) {
      if (at(".")) {
        const star = at("*"), key = star ? "" : tokens[i++]?.is ?? "", last = get
        get = star ? () => Object.values((last() ?? {}) as object) : () => pick(last(), key)
      } else if (at("[")) { const key = any(), last = get; must("]"); get = () => pick(last(), words(key())) } else return get
    }
  }
  const result = any()
  if (i < tokens.length) throw new Unknown(`This expression cannot be read: ${text.trim().slice(0, 80)}`)
  return result()
}
function pick(from: unknown, key: string): unknown {
  if (from === null || typeof from !== "object") return null
  if (Array.isArray(from)) return /^\d+$/.test(key) ? from[Number(key)] : from.map((x) => pick(x, key))
  const real = Object.keys(from).find((k) => k.toLowerCase() === key.toLowerCase()), found = real === undefined ? null : (from as Record<string, unknown>)[real]
  // The token of the run is a key like any other.
  if (found instanceof Unknown) throw found
  return found
}
/** Puts the value of each expression into a text. A text that is one expression keeps the kind of its value. */
export function fill(text: unknown, facts: Facts): unknown {
  if (typeof text !== "string") return text
  const whole = /^\s*\$\{\{((?:(?!\}\}).)*)\}\}\s*$/s.exec(text)
  return whole ? evaluate(whole[1]!, facts) : text.replace(/\$\{\{(.*?)\}\}/gs, (_, e) => words(evaluate(e, facts)))
}
export const text = (v: unknown, facts: Facts): string => words(fill(v, facts))
/** Says if an `if:` lets a job or a step run. */
export function allows(condition: unknown, facts: Facts): boolean {
  if (condition === undefined || condition === null) return true
  if (typeof condition !== "string") return yes(condition)
  return yes(condition.includes("${{") ? fill(condition, facts) : evaluate(condition, facts))
}
