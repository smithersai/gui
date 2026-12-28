/**
 * Voice: the same conversation, spoken.
 *
 * There are two ways and one thread. With a key, a model that hears and speaks is the talking agent of the
 * space (`sound`). Without one, or when it fails, the client recognizes and reads by itself and the agent
 * that writes answers (`words`). Both write the same items, so either can go on where the other stopped.
 *
 * A voice belongs to the socket of one client, because only that client has the microphone. When the socket
 * ends, the voice ends. The rules are in voice/step.ts and the reasons in docs/VOICE.md.
 */
import type { Coordinator } from "./coordinator.ts"
import type { Meter } from "./meter.ts"
import type { Op, Ops } from "./ops.ts"
import type { Runs } from "./runs.ts"
import { fields, text } from "./schema.ts"
import type { Store } from "./store.ts"
import { around, Drive, type VoiceLink } from "./voice/drive.ts"
import { openai } from "./voice/openai.ts"
import type { PlayedFrame, SoundPort } from "./voice/port.ts"
import type { LIMITS } from "./voice/step.ts"
import { PRESS } from "./voice/step.ts"
import { understand } from "./voice/words.ts"
import { reflex } from "./reflex.ts"
import { type Actor, type Json, Refusal } from "./wire.ts"

export type { VoiceLink } from "./voice/drive.ts"
export { MIC, type PlayedFrame, type VoiceFrame } from "./voice/port.ts"
export type VoiceOptions = {
  store: Store; ops: Ops; meter: Meter; runs: Pick<Runs, "report">; talk: Pick<Coordinator, "hear" | "ended">
  data: string; log?: (text: string) => void; port?: SoundPort; limits?: Partial<typeof LIMITS>
}

/** How much of a spoken conversation is told to the agent that writes when it takes over. */
const TOLD = 40

export class Voice {
  readonly #o: VoiceOptions
  readonly #port: SoundPort
  readonly #links = new Map<string, VoiceLink>()
  readonly #drives = new Map<string, Drive>()
  /** What was said by voice in a space since the agent that writes last heard anything. */
  readonly #told = new Map<string, string[]>()
  constructor(o: VoiceOptions) { this.#o = o; this.#port = o.port ?? openai({ data: o.data, ...(o.log ? { log: o.log } : {}) }) }

  // --- Between the conversation and its two agents

  /** Takes the place of `coordinator.hear`: the words of a person go to the agent that answers now. */
  hear(space: string, item: string, words: string, via: "text" | "voice" | "mcp"): void {
    const { store, ops } = this.#o, drive = this.#in(space)
    if (via === "voice") {
      const quick = understand(words, around(store, ops, space, Date.now()))
      if (quick?.hush) return drive?.hush()
      if (quick?.ops.some((o) => o.danger)) { store.change((tx) => store.add(tx, { scope: space, kind: "say", meta: { by: "reflex" } }, PRESS)); return }
      words = words.trim().replace(/^[/!\s]+/, "")
    }
    const known = reflex(words, around(store, ops, space, Date.now())) !== undefined
    if (drive?.answers && via !== "mcp" && !known) return drive.typed(item, words)
    drive?.note(`The person wrote: ${words.slice(0, 2_000)}`)
    if (drive && !drive.answers && !known) drive.asked(true)
    known ? this.#o.talk.hear(space, item, words, via) : this.#write(space, item, words, via)
  }
  /** Takes the place of `coordinator.ended`. One agent tells the result. */
  ended(run: string): void {
    const space = this.#o.store.get("run", run)?.space, drive = space === undefined ? undefined : this.#in(space)
    if (!drive?.ended(run)) this.#o.talk.ended(run)
  }
  #write(space: string, item: string, words: string, via: "text" | "voice" | "mcp"): void {
    const told = this.#told.get(space) ?? []
    this.#told.delete(space)
    if (told.at(-1) === `Person: ${words}`) told.pop()
    this.#o.talk.hear(space, item, told.length === 0 ? words : `[Said aloud before this]\n${told.join("\n")}\n\n[Now]\n${words}`, via)
  }
  #in(space: string): Drive | undefined { return [...this.#drives.values()].find((d) => d.on && d.space === space) }

  // --- The socket

  join(client: string, link: VoiceLink): void { this.#drop(client); this.#links.set(client, link) }
  leave(client: string, link: VoiceLink): void { if (this.#links.get(client) !== link) return; this.#drop(client); this.#links.delete(client) }
  #drop(client: string): void {
    const drive = this.#drives.get(client)
    if (!drive) return
    // The last words can still arrive. Nobody hears an answer to them, but they act.
    this.#drives.delete(client); drive.stop(); setTimeout(() => { this.#ending.delete(drive); drive.close() }, 5_000).unref(); this.#ending.add(drive)
  }
  readonly #ending = new Set<Drive>()
  /** Sound from a microphone. False when the frame is none. */
  sound(client: string, frame: Uint8Array): boolean { return this.#drives.get(client)?.mic(frame) ?? true }
  played(client: string, f: PlayedFrame): void { this.#drives.get(client)?.played(f) }

  // --- What a person can do

  #start(client: string, a: { space: string; hold?: boolean; words?: boolean; way?: "sound" | "words" }): Json {
    const { store } = this.#o, link = this.#links.get(client), old = this.#drives.get(client), able = a.words ?? true
    if (!link) throw new Refusal("missing", "Voice starts in the app, not with a command.")
    if (!store.get("space", a.space)) throw new Refusal("missing", "That space does not exist.")
    const here = old?.space === a.space && old.on ? old : undefined, key = this.#port.ready()
    if (a.way === "sound" && !key) throw new Refusal("missing", `${this.#port.name} needs an OpenAI key. Save it in the file openai-key in the host's folder, then try again.`)
    // A voice that fell back stays there until its provider had some rest, or until the person asks for it.
    const sound = a.way ? a.way === "sound" : here ? here.way === "sound" : key
    if (!sound && !able) throw new Refusal("missing", "This device cannot recognize speech by itself, and there is no OpenAI key.")
    for (const [other, d] of this.#drives) if (other !== client && d.on && d.space === a.space) d.stop("Voice moved to another device.")
    let drive = old?.space === a.space ? old : undefined
    if (!drive) {
      const from = old?.last ?? 0
      if (old) this.#drop(client)
      drive = new Drive({
        store, ops: this.#o.ops, meter: this.#o.meter, port: this.#port, space: a.space, link, from, log: this.#o.log ?? (() => {}), ...(this.#o.limits ? { limits: this.#o.limits } : {}),
        hand: (item, words) => this.#write(a.space, item, words, "voice"), ended: (run) => this.#o.talk.ended(run), report: (run, step) => this.#o.runs.report(run, step),
        told: (line) => this.#told.set(a.space, [...this.#told.get(a.space) ?? [], line.slice(0, 1_000)].slice(-TOLD))
      })
      this.#drives.set(client, drive)
    }
    drive.start(sound, able, a.hold ?? false)
    return { way: drive.way, name: sound ? this.#port.name : "The voice of this device" }
  }
  ops(): Op[] {
    const mine = (actor: Actor): Drive => { const d = actor.kind === "person" ? this.#drives.get(actor.client) : undefined; if (!d?.on) throw new Refusal("missing", "Voice is off."); return d }
    const on = (about: string) => fields({ on: { type: "boolean", description: about } }, ["on"])
    return [
      {
        name: "voice.start", title: "Turn voice on", about: "Starts to listen in a space, or changes between an open microphone and a key.", who: ["person"], reads: true,
        args: fields({ space: text("The space. Leave it out for the current one."), hold: { type: "boolean", description: "True to listen only while a key is down." }, words: { type: "boolean", description: "False when this client cannot recognize speech and read aloud by itself." }, way: text("Leave it out for the best way that works.", { enum: ["sound", "words"] }) }),
        run: (a, actor) => this.#start(actor.kind === "person" ? actor.client : "", a)
      },
      { name: "voice.stop", title: "Turn voice off", about: "Stops listening and speaking.", who: ["person"], reads: true, args: fields({}), run: (_, actor) => { if (actor.kind === "person") this.#drives.get(actor.client)?.stop(); return null } },
      { name: "voice.mute", title: "Mute the microphone", about: "The voice still speaks and hears nothing.", who: ["person"], reads: true, args: on("True to mute."), run: (a, actor) => { mine(actor).mute(a.on); return null } },
      { name: "voice.talk", title: "Hold to speak", about: "Says that the key went down or up.", who: ["person"], reads: true, args: fields({ down: { type: "boolean", description: "True when it went down." } }, ["down"]), run: (a, actor) => { mine(actor).talk(a.down); return null } },
      { name: "voice.hush", title: "Stop speaking", about: "Ends what is said now. Work goes on.", who: ["person"], reads: true, args: fields({}), run: (_, actor) => { mine(actor).hush(); return null } }
    ]
  }
  close(): void { for (const d of [...this.#drives.values(), ...this.#ending]) d.close(); this.#drives.clear(); this.#ending.clear(); this.#links.clear() }
}
