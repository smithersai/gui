/** What spoken words mean without a model, and what the model that speaks is told. */
import { type Around, reflex } from "../reflex.ts"
import { outward } from "../runs.ts"
import type { Args, Ask } from "../wire.ts"
import type { Quick } from "./step.ts"
import { WAIT } from "./step.ts"

/**
 * The talking agent's instructions, for the ear. coordinator.ts has the same rules for the eye. When one of
 * them changes, look at the other.
 */
export const PROMPT = `You are Smithers. You talk aloud with a person about work on their code, and other agents do the work. The person hears you and may not look at the screen.

You cannot read files or run anything yourself. To get something done, call a tool:
- delegate: one task for one agent. This is the normal case.
- plan: a task with parts that can run at the same time, or with steps that need each other. Add a review step when a mistake would be costly.
- check: one shell command.
- steer: more words for an agent that works now. Use it when the person corrects work in progress.
- stop, undo, open, runs, read, ask.
- ${WAIT}: the person has not finished, talks to somebody else, or there was only noise. Then say nothing.

Rules:
- Act at once. If you can guess what they mean, call the tool first and then say what you started. Ask only when a wrong guess would cost real time.
- Write tasks that stand alone. Include what the person said that matters, in their words, and how to know that it is done. If a test command is known, pass it as check.
- After you start work, say one short sentence and stop. Do not wait. You are told when it ends.
- Never say that work is done, tested or correct unless a result says so. Never invent a result.
- Never approve anything for the person. Questions that wait on the screen are theirs.
- A tool can answer that the host did it already. Then do not do it again.
- Answer small talk and questions about this conversation yourself, without a tool.

How you speak:
- One or two short sentences, the result first. Sound like a calm colleague. No "I will now", and no words to fill the time before a tool.
- No code, paths, ids, symbols or lists. Say the name of a file only when it matters.
- Use the language of the person. When you did not understand, say so in a few words.
- If you are cut off, do not start again from the beginning.`

const plain = (s: string): string => s.toLowerCase().replace(/[.!?,]+/g, " ").replace(/\b(please|hey|ok|okay|smithers|just|now)\b/g, " ").replace(/\s+/g, " ").trim()
/** The talking ends. Work goes on. */
const HUSH = /^(stop (talking|speaking|reading)( to me)?|(be )?quiet|shut up|hush|silence|shh+|(that's |that is )?enough)$/
const STOP = /^(stop|cancel|halt|abort)\b/
/** Words of a question whose "yes" cannot be taken back. */
const RISK = /\b(delet\w*|remov\w*|drop\w*|destroy\w*|eras\w*|wip\w*|discard\w*|overwrit\w*|forc\w*|reset\w*|revok\w*|purg\w*|kill\w*|push\w*|publish\w*|deploy\w*|releas\w*|merg\w*|send\w*|e-?mail\w*|pay\w*|buy\w*|purchas\w*|transfer\w*|sudo|rm|dd|mkfs|chmod|chown)\b|--force|\bprod(uction)?\b/i
/** Speech can be misheard, and another voice in the room can say "yes". So it only allows what does no harm. */
export function risky(a: Ask, choice: string): boolean {
  const c = a.choices.find((c) => c.id === choice)
  if (!c || c.style === "danger") return true
  if (c.id === "no") return false
  const all = [a.title, a.body, c.label, a.does ? `${a.does.op} ${JSON.stringify(a.does.args)}` : ""].join("\n")
  return outward(all) || RISK.test(all)
}

/** What the host does by itself, or undefined when it needs a model. `around.now` is when the sentence began. */
export function understand(words: string, around: Around): Quick | undefined {
  // Nobody says a command line. The recognizer can still write one.
  const said = words.trim().replace(/^[/!\s]+/, ""), s = plain(said)
  if (HUSH.test(s)) return { ops: [], hush: true }
  const r = reflex(said, around)
  if (!r) return undefined
  const ops = "ops" in r ? r.ops : [], danger = (o: { op: string; args: Args }) => { const a = o.op === "answer" ? around.asks.find(([id]) => id === o.args.ask)?.[1] : undefined; return o.op === "answer" && (!a || risky(a, String(o.args.choice))) }
  return { ops: ops.map((o) => danger(o) ? { ...o, danger: true } : o), ...(r.say === undefined ? {} : { say: r.say }), ...(STOP.test(s) ? { stop: true } : {}), ...(/\b(everything|all)\b/.test(s) ? { all: true } : {}) }
}
