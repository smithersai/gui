/**
 * Decisions that wait for a person.
 *
 * An answer names the digest of what it allows. When the thing changed after the person saw it, the
 * digests differ and the answer is refused, so nobody can approve something that they did not read.
 */
import { createHash } from "node:crypto"
import { newId, type Store } from "./store.ts"
import { type Args, type Ask, type Choice, type Json, Refusal } from "./wire.ts"

const sorted = (x: Json | undefined): string =>
  x === null || typeof x !== "object" ? JSON.stringify(x ?? null) : Array.isArray(x) ? `[${x.map(sorted).join(",")}]` : `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${sorted((x as Args)[k])}`).join(",")}}`
/** The digest of a value. The order of keys does not change it. */
export const digest = (x: Json): string => createHash("sha256").update(sorted(x)).digest("hex").slice(0, 32)

export const SOON = 400
export const YES_NO: Choice[] = [{ id: "yes", label: "Allow", style: "main" }, { id: "no", label: "Don't allow", style: "plain" }]
/** For what nothing can take back, such as a push. A typed or spoken "yes" is not enough, it needs a press. */
export const PRESS_NO: Choice[] = [{ id: "yes", label: "Allow", style: "danger" }, { id: "no", label: "Don't allow", style: "plain" }]
export type Question = { id?: string; space: string; run?: string; step?: string; title: string; body?: string; choices?: Choice[]; subject: Json; does?: Ask["does"]; /** The scope that shows it. */ scope?: string }

export class Asks {
  readonly #waiting = new Map<string, Set<(answer: string) => void>>()
  constructor(readonly store: Store) {
    // The agent that asked was a program of the last host. It is gone, so nothing would hear the answer.
    store.change((tx) => { for (const [id, a] of store.all("ask")) if (a.state === "open" && !a.does && !id.startsWith("step_")) tx.edit("ask", id, { state: "stale", note: "The computer restarted." }) })
  }

  /** Shows a question. The same id shows the same question again and keeps an answer that it has. */
  open(q: Question): string {
    const id = q.id ?? newId("a")
    if (this.store.get("ask", id)) return id
    this.store.change((tx) => {
      tx.put("ask", id, {
        space: q.space, title: q.title, body: q.body ?? "", choices: q.choices ?? YES_NO, subject: digest(q.subject), state: "open", at: Date.now(),
        ...(q.run ? { run: q.run } : {}), ...(q.step ? { step: q.step } : {}), ...(q.does ? { does: q.does } : {})
      })
      this.store.add(tx, { scope: q.scope ?? q.space, kind: "ask", ref: id }, q.title)
    })
    return id
  }

  /** Waits for the answer. An abort withdraws the question and gives "". */
  wait(id: string, signal: AbortSignal): Promise<string> {
    const ask = this.store.get("ask", id)
    if (!ask || ask.state === "stale") return Promise.resolve("")
    if (ask.state === "answered") return Promise.resolve(ask.answer!)
    if (signal.aborted) { this.withdraw(id); return Promise.resolve("") }
    return new Promise((resolve) => {
      const set = this.#waiting.get(id) ?? new Set()
      this.#waiting.set(id, set)
      const stop = () => { this.withdraw(id) }
      const done = (answer: string) => { signal.removeEventListener("abort", stop); resolve(answer) }
      set.add(done); signal.addEventListener("abort", stop, { once: true })
    })
  }
  #tell(id: string, answer: string): void { const set = this.#waiting.get(id); this.#waiting.delete(id); for (const f of set ?? []) f(answer) }

  withdraw(id: string, note = "It is no longer needed."): void {
    if (this.store.get("ask", id)?.state === "open") this.store.change((tx) => tx.edit("ask", id, { state: "stale", note }))
    this.#tell(id, "")
  }

  /** A client drew this version of the question. */
  seen(id: string, subject: string): void {
    const ask = this.store.get("ask", id)
    if (ask?.state === "open" && ask.subject === subject && ask.seen === undefined) this.store.change((tx) => tx.edit("ask", id, { seen: Date.now() }))
  }
  /** Records one answer. The first one counts. The caller performs `does` when the answer allows it. */
  answer(id: string, choice: string, subject: string): Ask {
    const ask = this.store.get("ask", id)
    if (!ask) throw new Refusal("missing", "That question does not exist.")
    if (ask.state === "answered") { if (ask.answer === choice) return ask; throw new Refusal("answered", `The answer was already ${ask.choices.find((c) => c.id === ask.answer)?.label ?? ask.answer}.`) }
    if (ask.state === "stale") throw new Refusal("stale", ask.note ?? "That question is no longer open.")
    if (ask.subject !== subject) throw new Refusal("stale", "The question changed after you read it. Read it again.")
    if (!ask.choices.some((c) => c.id === choice)) throw new Refusal("args", "That is not one of the choices.")
    // A press that lands within this time was meant for what was under the pointer before.
    if (ask.seen === undefined || Date.now() - ask.seen < SOON) throw new Refusal("soon", "The question just appeared. Read it, then answer.")
    const next: Ask = { ...ask, state: "answered", answer: choice, done: Date.now() }
    this.store.change((tx) => tx.put("ask", id, next))
    this.#tell(id, choice)
    return next
  }
}
