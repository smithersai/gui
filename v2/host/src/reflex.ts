/**
 * What the host understands without a model.
 *
 * The words that people say most often to steer work are few. Answering them here takes less than a
 * millisecond, costs nothing and works when every provider is down. Anything that is not exactly one of
 * them goes to the talking agent, because a wrong guess is worse than a wait of one second.
 */
import { type Fields, read } from "./schema.ts"
import type { Args, Ask, Run, View } from "./wire.ts"
import { isOver } from "./wire.ts"

export type Around = {
  space: string; now: number
  runs: readonly (readonly [string, Run])[]
  asks: readonly (readonly [string, Ask])[]
  views: readonly (readonly [string, View])[]
  /** Every operation with what it takes. */
  ops: ReadonlyMap<string, Fields>
}
export type Reflex = { ops: { op: string; args: Args }[]; say?: string } | { say: string }

/** A spoken "yes" that comes sooner than this after the question appeared was meant for something else. */
const TOO_SOON = 700
const clean = (s: string): string => s.toLowerCase().replace(/[.!?,]+/g, " ").replace(/\b(please|hey|ok|okay|smithers|can you|could you|just|now)\b/g, " ").replace(/\s+/g, " ").trim()
const list = (lines: string[]): string => lines.length === 1 ? lines[0]! : lines.map((l) => `- ${l}`).join("\n")

export function reflex(words: string, around: Around): Reflex | undefined {
  const raw = words.trim()
  if (raw.startsWith("/")) return command(raw, around)
  if (raw.startsWith("!") && raw.length > 1) return { ops: [{ op: "check", args: { space: around.space, command: raw.slice(1).trim() } }] }
  if (raw.length > 80) return undefined
  const s = clean(raw), open = around.asks.filter(([, a]) => a.state === "open"), active = around.runs.filter(([, r]) => !isOver(r.state)).sort((a, b) => b[1].at - a[1].at)

  if (/^(stop|cancel|halt|abort)( (it|that|this|everything|all|all of it|the run))?$/.test(s)) {
    if (active.length === 0) return { say: "Nothing is running." }
    const all = /everything|all/.test(s), stop = all ? active : active.slice(0, 1)
    return { ops: stop.map(([run]) => ({ op: "stop", args: { run } })), say: all && stop.length > 1 ? `Stopped ${stop.length} runs.` : `Stopped "${stop[0]![1].title}".` }
  }
  if (/^(yes|yep|yeah|allow( it)?|approve( it)?|do it|go ahead|no|nope|don't|deny|reject( it)?)$/.test(s) && open.length > 0) {
    if (open.length > 1) return { say: `${open.length} questions are open. Answer them one at a time:\n${list(open.map(([, a]) => a.title))}` }
    const [ask, a] = open[0]!, no = /^(no|nope|don't|deny|reject)/.test(s)
    const choice = no ? a.choices.find((c) => c.id === "no") : a.choices.find((c) => c.style === "main") ?? a.choices.find((c) => c.id === "yes")
    if (!choice) return undefined
    if (around.now - (a.seen ?? around.now) < TOO_SOON) return { say: `This question just appeared: ${a.title}. Read it, then answer.` }
    if (choice.style === "danger") return { say: `This one needs a press: ${a.title}.` }
    return { ops: [{ op: "answer", args: { ask, choice: choice.id, subject: a.subject } }] }
  }
  if (/^(what('s| is| do you)? )?(needs me|need from me|waiting( for me| on me)?|waits for me)$/.test(s) || s === "what do i need to do") return { say: open.length === 0 ? "Nothing waits for you." : list(open.map(([, a]) => a.title)) }
  if (/^(status|what('s| is)? (going on|running|happening|up)|what are you (doing|working on)|how('s| is) it going)$/.test(s)) {
    if (active.length === 0) return { say: "Nothing is running." }
    return { say: list(active.map(([, r]) => { const w = r.steps.filter((x) => x.state === "working" || x.state === "waiting"), done = r.steps.filter((x) => isOver(x.state)).length; return `${r.title}: ${r.steps.length > 1 ? `${done} of ${r.steps.length} steps are done. ` : ""}${w.map((x) => x.note ?? x.title).slice(0, 2).join("; ") || "It starts."}` })) }
  }
  if (/^(show|open|see|view)( me)?( the| my)? (changes|diff|what changed)$|^what changed$/.test(s)) {
    const last = around.views.filter(([, v]) => v.kind === "diff").sort((a, b) => b[1].at - a[1].at)[0]
    return last ? { ops: [{ op: "place", args: { view: last[0], place: "side" } }] } : { say: "No run has changed a file yet." }
  }
  if (/^(open|show)( me)?( the)? (monitor|monitoring|watch|dashboard|activity)$|^show me (what('s| is) going on|everything)$/.test(s)) return { ops: [{ op: "open", args: { space: around.space, kind: "watch" } }] }
  if (/^(why (was|is|did) (it|that|this)( (so|take so))? (slow|long)|where did the time go|show( me)? the (trace|timeline))$/.test(s)) {
    const last = [...around.runs].sort((a, b) => b[1].at - a[1].at)[0]
    return last ? { ops: [{ op: "open", args: { space: around.space, kind: "watch", run: last[0] } }] } : { say: "No run has started yet." }
  }
  if (/^(open|show|new|give me)( me)?( a| the| my)?( new)? (terminal|shell|console)$/.test(s)) return { ops: [{ op: "open", args: { space: around.space, kind: "term", ...(/\bnew\b/.test(s) ? { fresh: true } : {}) } }] }
  if (/^undo( (it|that|this|the last (run|change|changes)))?$/.test(s)) {
    const last = around.views.filter(([, v]) => v.kind === "diff" && typeof v.data.run === "string").map(([, v]) => around.runs.find(([id]) => id === v.data.run)).filter((r) => r !== undefined && r[1].note !== "Undone").sort((a, b) => (b![1].end ?? 0) - (a![1].end ?? 0))[0]
    return last ? { ops: [{ op: "undo", args: { run: last[0] } }], say: `Took back "${last[1].title}".` } : { say: "There is nothing to undo." }
  }
  if (/^(close|hide|put away)( (it|that|this|everything|all|the (terminal|diff|changes)))?$/.test(s)) {
    const visible = around.views.filter(([, v]) => v.place === "side" || v.place === "full")
    return visible.length === 0 ? { say: "Nothing is open." } : { ops: visible.map(([view]) => ({ op: "place", args: { view, place: "hidden" } })) }
  }
  return undefined
}

/** `/name {"json": true}` or `/name key=value key="two words"` calls any operation. */
function command(raw: string, around: Around): Reflex | undefined {
  const m = /^\/([a-z][a-z0-9_.-]*)\s*([\s\S]*)$/i.exec(raw)
  if (!m || !around.ops.has(m[1]!)) return undefined
  const rest = m[2]!.trim()
  if (rest.startsWith("{")) { try { return { ops: [{ op: m[1]!, args: JSON.parse(rest) }] } } catch { return { say: "That is not valid JSON." } } }
  const args: Record<string, string> = {}
  for (const p of rest.matchAll(/([a-z][\w.]*)=(?:"((?:[^"\\]|\\.)*)"|(\S+))/gi)) args[p[1]!] = p[2]?.replace(/\\(.)/g, "$1") ?? p[3]!
  return { ops: [{ op: m[1]!, args: read(args, around.ops.get(m[1]!)!) }] }
}
