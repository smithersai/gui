/**
 * Plugins.
 *
 * A plugin is an MCP server and one plugin.json. There is no other plugin API, so a server that somebody
 * wrote for another client works here. The host reads plugin.json without running anything, starts the
 * server, and turns each tool into an operation. From then on a button, a voice, the talking agent and a
 * step of a flow all reach it through the same door as everything else.
 *
 * A plugin is a guest. It gets a short list of environment names, it cannot take the name of something
 * that the app does itself, and a tool that can do harm waits for a person when an agent calls it.
 */
import { constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join, resolve, sep } from "node:path"
import { childEnv, Rpc, RpcError, which } from "./agents/child.ts"
import { Apps, type Page, PAGE_TYPE, type Shelf, type Wants } from "./apps.ts"
import { YES_NO } from "./asks.ts"
import { Repo } from "./git.ts"
import type { Op, Ops, Who } from "./ops.ts"
import { beside, packed } from "./place.ts"
import { check, type Fields, fields, type Schema, text } from "./schema.ts"
import { newId } from "./store.ts"
import { type Actor, type Args, type Json, type PluginRow, Refusal } from "./wire.ts"

// --- plugin.json

export type Manifest = {
  name: string; title: string; version: string; about: string
  /** The server: a program that speaks over its pipes, or an address that speaks streamable HTTP. */
  run?: string[]; url?: string
  on?: boolean
  /** The names of the environment that reach the plugin, besides BASE. */
  env?: string[]
  needs?: { program: string; why: string }[]
  provides?: { worktree?: { make: string; drop: string } }
}
const list = (items: Schema, maxItems: number): Schema => ({ type: "array", items, maxItems })
const MANIFEST = fields({
  name: text("", { maxLength: 32 }), title: text("", { maxLength: 60 }), version: text("", { maxLength: 40 }), about: text("", { maxLength: 500 }), run: list(text("", { maxLength: 1000 }), 32), url: text("", { maxLength: 1000 }), on: { type: "boolean" },
  env: list(text("", { maxLength: 128 }), 32), needs: list(fields({ program: text("", { maxLength: 64 }), why: text("", { maxLength: 300 }) }, ["program", "why"]), 16), provides: fields({ worktree: fields({ make: text(""), drop: text("") }, ["make", "drop"]) })
}, ["name", "title", "version", "about"])

/** Reads plugin.json. A bad one is a refusal that says what is wrong. */
export function readManifest(folder: string): Manifest {
  const file = join(folder, "plugin.json"), no = (why: string): never => { throw new Refusal("manifest", `The plugin in ${basename(folder)} cannot be used. ${why}`) }
  if (!existsSync(file)) return no("It has no plugin.json.")
  if (statSync(file).size > 64 * 1024) return no("Its plugin.json is too large.")
  let raw: Json
  try { raw = JSON.parse(readFileSync(file, "utf8")) as Json } catch { return no("Its plugin.json is not JSON.") }
  try { check(raw, MANIFEST) } catch (e) { const why = (e as Error).message; no(why.startsWith("The request") ? why.replace("The request", "Its plugin.json") : `In its plugin.json, ${why}`) }
  const m = raw as unknown as Manifest
  if (!/^[a-z][a-z0-9-]*$/.test(m.name)) no("Its name must begin with a small letter and have only small letters, digits and dashes.")
  // eslint-disable-next-line no-control-regex
  if ([m.title, m.version, m.about].some((s) => s.trim() === "" || /[\x00-\x1f\x7f]/.test(s))) no("Its title, version and about must be one line of text.")
  if ((m.run === undefined) === (m.url === undefined)) no("It needs either run or url.")
  if (m.run && (m.run.length === 0 || m.run[0] === "")) no("run must begin with a program.")
  if (m.url !== undefined && !remote(m.url)) no("url must begin with https. Only a server on this computer can use http.")
  const odd = m.env?.find((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
  if (odd !== undefined) no(`"${odd}" is not the name of an environment variable.`)
  return m
}
const remote = (url: string): boolean => { const u = URL.canParse(url) ? new URL(url) : undefined; return u !== undefined && u.username === "" && (u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) }

/** What every program needs to start. None of these is a secret. */
const BASE = ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "LANG", "SHELL"]
export function envOf(m: Manifest): Record<string, string> {
  const all = childEnv()
  return Object.fromEntries([...BASE, ...(m.env ?? [])].flatMap((k) => all[k] === undefined ? [] : [[k, all[k]]]))
}

// --- The two ways to reach a server

interface Wire {
  call(method: string, params: Args, signal?: AbortSignal, ms?: number): Promise<any>
  note(method: string, params?: Args): void
  /** Settles once, with the reason, when the server can no longer answer. */
  readonly gone: Promise<string>
  close(): void
}
type Heard = (method: string, params: any) => void
const STOPPED = () => new Refusal("stopped", "It was stopped.")

function overPipes(m: Manifest, folder: string, on: Heard): Wire {
  const [program, ...rest] = m.run!, known = program === "bun" ? process.execPath : program!.startsWith(".") ? resolve(folder, program!) : which(program!)
  if (known === null) throw new Error(`${program} is not installed`)
  // A host that ships as one program holds Bun, and this variable makes it act as Bun.
  const rpc = new Rpc([known, ...rest], { cwd: folder, env: { ...envOf(m), ...(program === "bun" && packed ? { BUN_BE_BUN: "1" } : {}) }, note: on, ask: async (method) => { if (method === "ping") return {}; throw new RpcError(-32601, `There is no method ${method}.`) } })
  // Rpc numbers its calls from one, and a cancel must name the number.
  let n = 0
  return {
    call(method, params, signal, ms = 60_000) {
      if (signal?.aborted) return Promise.reject(STOPPED())
      const id = ++n, answer = rpc.call(method, params, ms)
      if (!signal) return answer
      return new Promise((ok, no) => {
        const stop = () => { rpc.note("notifications/cancelled", { requestId: id }); no(STOPPED()) }
        signal.addEventListener("abort", stop, { once: true })
        answer.then(ok, no).finally(() => signal.removeEventListener("abort", stop))
      })
    },
    note: (method, params) => rpc.note(method, params),
    gone: rpc.child.exited.then((e) => e.error.trim().split("\n").at(-1) || (e.signal ? `it was ended by ${e.signal}` : `it ended with code ${e.code}`)),
    close: () => rpc.child.stop()
  }
}

/** Reads the messages of a server-sent event stream until it ends or `on` says that it has enough. */
async function events(body: ReadableStream<Uint8Array>, on: (message: any) => boolean | void): Promise<void> {
  const decoder = new TextDecoder()
  let rest = ""
  for await (const bytes of body) {
    rest = (rest + decoder.decode(bytes, { stream: true })).replaceAll("\r\n", "\n")
    for (let end: number; (end = rest.indexOf("\n\n")) >= 0; rest = rest.slice(end + 2)) {
      const data = rest.slice(0, end).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n")
      let message: any
      try { message = JSON.parse(data) } catch { continue }
      if (on(message)) return
    }
  }
}
function overHttp(url: string, on: Heard): Wire {
  const over = new AbortController(), gone = Promise.withResolvers<string>()
  let n = 0, session: string | undefined, version: string | undefined
  const headers = () => ({ "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}), ...(version ? { "mcp-protocol-version": version } : {}) })
  // A redirect could lead to a place that the person did not choose.
  const post = (m: object, signal: AbortSignal) => fetch(url, { method: "POST", redirect: "error", headers: headers(), body: JSON.stringify({ jsonrpc: "2.0", ...m }), signal })
  const note = (method: string, params?: Args): void => { void post({ method, ...(params ? { params } : {}) }, AbortSignal.any([over.signal, AbortSignal.timeout(10_000)])).catch(() => {}) }
  return {
    async call(method, params, signal, ms = 60_000) {
      const id = ++n, late = AbortSignal.timeout(ms)
      let answer: any
      try {
        const r = await post({ id, method, params }, AbortSignal.any([over.signal, late, ...(signal ? [signal] : [])]))
        if (r.status === 404 && session) gone.resolve("it forgot this host")
        if (!r.ok) throw new Error(`it answered ${r.status}`)
        if (r.headers.get("content-type")?.startsWith("text/event-stream")) await events(r.body!, (m) => { if (m?.id === id && !m.method) { answer = m; return true } if (m?.method && m.id === undefined) on(m.method, m.params); return false })
        else answer = await r.json()
        if (method === "initialize") { session = r.headers.get("mcp-session-id") ?? undefined; version = answer?.result?.protocolVersion }
      } catch (e) {
        if (signal?.aborted) { note("notifications/cancelled", { requestId: id }); throw STOPPED() }
        if (late.aborted) throw new Error(`${method} timed out`)
        if (e instanceof TypeError || (e as { code?: string })?.code) gone.resolve("it cannot be reached")
        throw e
      }
      if (answer?.error) throw new RpcError(answer.error.code, String(answer.error.message ?? "error"))
      if (answer?.result === undefined) throw new Error("it did not answer")
      if (method === "initialize") void fetch(url, { redirect: "error", headers: { ...headers(), accept: "text/event-stream" }, signal: over.signal }).then((r) => r.ok && r.headers.get("content-type")?.startsWith("text/event-stream") ? events(r.body!, (m) => { if (m?.method && m.id === undefined) on(m.method, m.params) }) : r.body?.cancel()).catch(() => {})
      return answer.result
    },
    note, gone: gone.promise,
    close: () => { over.abort(); gone.resolve("it was closed") }
  }
}

// --- Tools

/** What the host needs to know about a tool. */
type Tool = {
  name: string; title: string; about: string; args: Fields
  reads: boolean
  /** An agent may not call it alone. */
  risky: boolean
  /** The same, but only when an argument has one of these values. */
  asks: Record<string, readonly unknown[]>
  /** A tool that reads, whose words tell the person what this one will do. */
  before?: string
  /** It can outlive a request, so it becomes a step of a flow. */
  long: boolean
  uri?: string; key: string[]
  model: boolean; app: boolean
  folder: boolean; ownSpace: boolean
}
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)
const strings = (x: unknown): string[] => Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []
const line = (x: unknown, max: number): string => typeof x === "string" ? x.replace(/\s+/g, " ").trim().slice(0, max) : ""

/**
 * A schema that `check` can use. It checks what it knows and lets the rest pass, because the plugin checks
 * too. A model still reads the whole schema: what we cannot check stays in it.
 */
export function loose(s: unknown, depth = 0): Schema {
  if (!isRecord(s) || depth > 12) return {} as unknown as Schema
  if (s.type === "object") return { ...s, properties: Object.fromEntries(Object.entries(isRecord(s.properties) ? s.properties : {}).map(([k, v]) => [k, loose(v, depth + 1)])), required: strings(s.required), additionalProperties: s.additionalProperties !== false || s.patternProperties !== undefined } as unknown as Schema
  if (s.enum !== undefined && !Array.isArray(s.enum)) return {} as unknown as Schema
  if (s.type === "array") return { ...s, items: loose(s.items, depth + 1) } as unknown as Schema
  return s as unknown as Schema
}

const SPACE = text("The space. Leave it out for the current one.")
export function toolOf(t: any): Tool | undefined {
  if (!isRecord(t) || typeof t.name !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(t.name)) return undefined
  const meta = isRecord(t._meta) ? t._meta : {}, ui = isRecord(meta.ui) ? meta.ui : {}, ours = isRecord(meta.smithers) ? meta.smithers : {}, hints = isRecord(t.annotations) ? t.annotations : {}
  const uri = ui.resourceUri ?? meta["ui/resourceUri"], seen = Array.isArray(ui.visibility) ? ui.visibility : ["model", "app"], reads = hints.readOnlyHint === true
  const input = loose(isRecord(t.inputSchema) && t.inputSchema.type === "object" ? t.inputSchema : { type: "object" }) as Fields
  // `space` is ours. A tool that has one of its own keeps it under another name.
  const ownSpace = Object.hasOwn(input.properties, "space"), rename = (k: string) => k === "space" ? "its_space" : k
  return {
    name: t.name, title: line(t.title, 80) || line(hints.title, 80) || line(t.name.replace(/[_.-]+/g, " ").replace(/^./, (c) => c.toUpperCase()), 80), about: typeof t.description === "string" ? t.description.slice(0, 4000) : "",
    args: { ...input, properties: { space: SPACE, ...Object.fromEntries(Object.entries(input.properties).map(([k, v]) => [rename(k), v])) }, required: (input.required ?? []).filter((k) => k !== "folder").map(rename) },
    // MCP says that a tool without hints can destroy things. A tool that says nothing gets no trust.
    reads, risky: !reads && (hints.destructiveHint !== false || hints.openWorldHint === true),
    asks: isRecord(ours.ask) ? Object.fromEntries(Object.entries(ours.ask).map(([k, v]) => [k, Array.isArray(v) ? v : []])) : {}, ...(typeof ours.before === "string" ? { before: ours.before } : {}), long: ours.long === true,
    ...(typeof uri === "string" && uri.startsWith("ui://") && uri.length <= 512 ? { uri } : {}), key: strings(ours.key),
    model: seen.includes("model"), app: seen.includes("app"), folder: Object.hasOwn(input.properties, "folder"), ownSpace
  }
}
/** The words of a result, for whoever cannot see a page. */
export function wordsOf(r: any): string {
  const words = (Array.isArray(r?.content) ? r.content : []).map((c: any) => c?.type === "text" ? String(c.text) : c?.type === "resource_link" ? String(c.uri) : c?.type === "resource" && typeof c.resource?.text === "string" ? c.resource.text : `[${c?.type ?? "unknown"}]`).join("\n").trim()
  return words.length > WORDS ? `${words.slice(0, WORDS)}\n… ${words.length - WORDS} more characters` : words
}
const WORDS = 100_000

/** Seconds until a plugin that ended for the nth time starts again. */
export const rest = (fails: number): number => Math.min(2 ** (fails - 1), 60)

// --- The plugins of one host

type Plugin = { m: Manifest; folder: string; own: boolean; want: boolean; state: PluginRow["state"]; why?: string; tools: Map<string, Tool>; pages: Map<string, Promise<Page>>; wire?: Wire; starting?: Promise<void>; fails: number; up?: number; again?: Timer }
type Call = { space: string; actor: Actor; signal: AbortSignal; place: "side" | "inline" }
export type PluginsOptions = {
  data: string; version: string
  /** The folder of the plugins that ship with the app. */
  bundled?: string
  log?: (text: string) => void
  /** How many milliseconds a second of rest takes. A test makes it short. */
  second?: number
}
/** As long as the longest command of a step. */
const LONGEST = 30 * 60_000
const TOOLS = 256

export class Plugins {
  readonly #ops: Ops
  readonly #o: PluginsOptions
  readonly #plugins = new Map<string, Plugin>()
  /** Folders that hold no usable plugin, and why. */
  readonly #bad = new Map<string, string>()
  readonly #grown = new Map<string, (result: Json) => void>()
  /** Agents that wait for the result of what a person allowed. */
  readonly #owed = new Map<string, { settle: (work: Promise<Json>) => void }>()
  readonly #once = new Map<string, Promise<Json>>()
  readonly apps: Apps
  #closing = false

  constructor(ops: Ops, options: PluginsOptions) {
    this.#ops = ops; this.#o = options
    this.apps = new Apps(ops.parts.store, ops.parts.views, {
      title: (name) => this.#plugins.get(name)?.m.title ?? name,
      page: async (name, uri) => this.#page(this.#known(name), uri),
      call: (view, tool, args, actor, id, signal) => this.#fromPage(view, tool, args, actor, id, signal)
    } satisfies Shelf)
  }

  /** Finds the plugins and starts those that are on. It is over when each of them is on or has failed once. */
  async load(): Promise<void> {
    const { store } = this.#ops.parts, added = join(this.#o.data, "plugins")
    mkdirSync(added, { recursive: true, mode: 0o700 })
    for (const [root, own] of [[this.#o.bundled ?? beside("plugins", "../../plugins"), true], [added, false]] as const) {
      if (!existsSync(root)) continue
      for (const name of readdirSync(root).sort()) {
        const folder = join(root, name)
        if (name.startsWith(".") || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue
        try { this.#take(readManifest(folder), folder, own) } catch (e) { this.#refuse(name, (e as Error).message) }
      }
    }
    store.change((tx) => { for (const [id] of store.all("plugin")) if (!this.#plugins.has(id) && !this.#bad.has(id)) tx.del("plugin", id) })
    await Promise.all([...this.#plugins.values()].map((p) => p.want ? this.#start(p) : this.#say(p, "off", p.why)))
  }
  #refuse(name: string, why: string): void {
    const id = this.#plugins.has(name) ? `${name} (added)` : name
    this.#bad.set(id, why); this.#o.log?.(`plugins: ${why}`)
    this.#ops.parts.store.change((tx) => tx.put("plugin", id, { name, at: Date.now(), version: "", state: "failed", about: "", ops: [], why }))
  }
  #take(m: Manifest, folder: string, own: boolean): Plugin {
    // A plugin never replaces something that the app does itself.
    if (this.#plugins.has(m.name) || ["plugin", "app"].includes(m.name) || [...this.#ops.all.keys()].some((k) => k === m.name || k.startsWith(`${m.name}.`))) throw new Refusal("taken", `The plugin in ${basename(folder)} cannot be used. The name ${m.name} is taken.`)
    const chosen = this.#ops.parts.store.meta(`plugin:${m.name}`), lacks = m.needs?.find((n) => which(n.program) === null)
    const p: Plugin = { m, folder, own, want: chosen === undefined ? m.on === true && !lacks : chosen === "on", state: "off", tools: new Map(), pages: new Map(), fails: 0, ...(chosen === undefined && m.on && lacks ? { why: `It needs ${lacks.program}. ${lacks.why}` } : {}) }
    this.#plugins.set(m.name, p)
    return p
  }
  #known(name: string): Plugin {
    const p = this.#plugins.get(name)
    if (!p) throw new Refusal("missing", this.#bad.get(name) ?? `There is no plugin named ${name}.`)
    return p
  }

  /** The row always says what is true now. */
  #say(p: Plugin, state: PluginRow["state"], why?: string): void {
    if (this.#closing) return
    p.state = state
    if (why === undefined) delete p.why; else p.why = why
    const { store } = this.#ops.parts, row: PluginRow = { name: p.m.title, at: Date.now(), version: p.m.version, state, about: p.m.about, ops: [...p.tools.values()].map((t) => ({ name: `${p.m.name}.${t.name}`, title: t.title })), ...(why === undefined ? {} : { why }) }
    if (!Bun.deepEquals({ ...store.get("plugin", p.m.name), at: 0 }, { ...row, at: 0 })) store.change((tx) => tx.put("plugin", p.m.name, row))
  }

  // --- Life

  #start(p: Plugin): Promise<void> {
    if (p.starting) return p.starting
    const turn = (async () => {
      clearTimeout(p.again)
      const lacks = p.m.needs?.find((n) => which(n.program) === null)
      if (lacks) return this.#say(p, "failed", `It needs ${lacks.program}. ${lacks.why}`)
      this.#say(p, "starting")
      let wire: Wire | undefined
      const on: Heard = (method, params) => { if (p.wire === wire) this.#heard(p, method, params) }
      try {
        wire = p.wire = p.m.url ? overHttp(p.m.url, on) : overPipes(p.m, p.folder, on)
        const mine = wire
        void mine.gone.then((why) => { if (p.wire === mine) this.#fell(p, why) })
        await mine.call("initialize", { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [PAGE_TYPE] } } }, clientInfo: { name: "smithers", title: "Smithers", version: this.#o.version } }, undefined, 30_000)
        mine.note("notifications/initialized")
        await this.#list(p, mine)
        if (p.wire !== mine) return
        p.up = performance.now()
        const gives = p.m.provides?.worktree, no = gives && [gives.make, gives.drop].find((t) => !p.tools.has(t))
        this.#say(p, "on", no ? `It says that it makes worktrees, but it has no tool ${no}.` : undefined)
      } catch (e) {
        if (wire === undefined || p.wire === wire) this.#fell(p, String((e as Error)?.message ?? e))
      }
    })().finally(() => { if (p.starting === turn) delete p.starting })
    return p.starting = turn
  }
  /** Rests longer each time, and starts over after a minute of health. */
  #fell(p: Plugin, why: string): void {
    const second = this.#o.second ?? 1000
    p.wire?.close(); delete p.wire; p.pages.clear()
    if (this.#closing || !p.want) return
    p.fails = p.up !== undefined && performance.now() - p.up >= 60 * second ? 1 : p.fails + 1; delete p.up
    const wait = rest(p.fails)
    this.#o.log?.(`plugin ${p.m.name} ended: ${why}`)
    this.#say(p, "failed", `It stopped: ${line(why, 200).replace(/\.$/, "")}. It starts again in ${wait} s.`)
    clearTimeout(p.again); p.again = setTimeout(() => void this.#start(p), wait * second)
  }
  #stop(p: Plugin, why: string): void {
    clearTimeout(p.again)
    const { wire } = p
    delete p.wire; delete p.up; delete p.starting; wire?.close()
    p.fails = 0; p.tools.clear(); p.pages.clear(); this.#ops.drop(`${p.m.name}.`)
    const { store, asks } = this.#ops.parts
    for (const [id, a] of store.all("ask")) if (a.state === "open" && a.does?.op.startsWith(`${p.m.name}.`)) asks.withdraw(id, why)
  }

  async #list(p: Plugin, wire: Wire): Promise<void> {
    const found = new Map<string, Tool>(), names = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 20 && found.size < TOOLS; page++) {
      const r = await wire.call("tools/list", cursor ? { cursor } : {})
      for (const raw of Array.isArray(r?.tools) ? r.tools : []) {
        // Models see a dot as an underscore, so two names must differ after that too.
        const t = toolOf(raw), flat = t?.name.replaceAll(".", "_")
        if (!t || names.has(flat!) || found.size >= TOOLS) { this.#o.log?.(`plugin ${p.m.name}: a tool was left out: ${line(String(raw?.name), 80)}`); continue }
        names.add(flat!); found.set(t.name, t)
      }
      if (typeof r?.nextCursor !== "string") break
      cursor = r.nextCursor
    }
    if (p.wire !== wire) return
    p.tools = found
    this.#ops.drop(`${p.m.name}.`)
    for (const t of found.values()) this.#ops.add(this.#op(p, t))
  }
  #heard(p: Plugin, method: string, params: any): void {
    if (method === "notifications/progress") { const grown = params?._meta?.smithers?.partial; if (isRecord(grown)) this.#grown.get(String(params.progressToken))?.(grown as Json) }
    else if (method === "notifications/tools/list_changed" && p.wire && p.state === "on") void this.#list(p, p.wire).then(() => { if (p.state === "on") this.#say(p, "on", p.why) }).catch(() => {})
    else if (method === "notifications/resources/list_changed" || method === "notifications/resources/updated") p.pages.clear()
  }
  /** The server of a plugin, once it is there. */
  async #wire(p: Plugin): Promise<Wire> {
    await p.starting
    if (p.wire) return p.wire
    throw new Refusal(p.want ? "down" : "off", p.want ? `${p.m.title} does not work now. ${p.why ?? ""}`.trim() : `${p.m.title} is off.`)
  }

  // --- Calls

  #op(p: Plugin, t: Tool): Op {
    const who: Who[] = t.model ? ["person", "talk", "step", "outside"] : ["person"]
    return {
      name: `${p.m.name}.${t.name}`, title: t.title, about: t.about || t.title, who, args: t.args, ...(t.reads ? { reads: true as const } : {}), ...(t.uri ? { ui: t.uri } : {}),
      run: async (args, actor, id, signal) => {
        const space = args.space ?? this.#ops.space(actor), given = this.#fill(t, args, space, actor), begun = actor.kind === "step" ? this.#begun.get(actor.run) : undefined
        const call: Call = { space, actor, signal, place: actor.kind === "person" || actor.kind === "talk" || begun !== undefined ? "side" : "inline" }
        // `answer` performs what a person allowed, under the id of the question.
        const ask = actor.kind === "person" && id.endsWith("_does") ? id.slice(0, -5) : undefined, owed = ask === undefined ? undefined : this.#owed.get(ask)
        // A step that asked is a run already, so what it may do now belongs to that run.
        const inRun = actor.kind === "step" || (ask !== undefined && this.#ops.parts.store.get("ask", ask)?.run !== undefined)
        if (t.long && !inRun) { const r = this.#begin(p, t, given, id, actor); owed?.settle(Promise.resolve(r as Json)); return r.structuredContent }
        const alone = actor.kind === "person" || begun === "person" || !this.#mustAsk(t, given)
        const work = !alone ? this.#decide(p, t, given, call) : ask !== undefined ? this.#onlyOnce(id, p, () => this.#do(p, t, given, call)) : this.#do(p, t, given, call)
        owed?.settle(work)
        const r = await work as any, words = wordsOf(r)
        if (r?.isError === true) throw new Refusal("plugin", words || `${t.title} failed.`)
        if (actor.kind === "step") return words || JSON.stringify(r?.structuredContent ?? null)
        const view = t.uri ? this.#ops.parts.store.all("view").find(([, v]) => v.space === space && v.key === this.#key(p, t, given))?.[0] : undefined
        return view ? { view, text: words } : (r?.structuredContent ?? words) as Json
      }
    }
  }
  /** Gives a tool the folder of the space, and keeps an agent inside its own. */
  #fill(t: Tool, args: Args, space: string, actor: Actor): Args {
    if (!t.folder) return args
    const root = this.#ops.parts.store.get("space", space)?.folder
    if (args.folder === undefined) { if (root === undefined) throw new Refusal("missing", "That space does not exist."); return { ...args, folder: root } }
    // Only a full path is a folder of this computer. "INBOX" is a folder too, and it is the plugin's.
    if ((actor.kind === "talk" || actor.kind === "step") && typeof args.folder === "string" && isAbsolute(args.folder)) {
      const full = resolve(args.folder)
      if (![root, join(this.#o.data, "work")].some((r) => r !== undefined && (full === r || full.startsWith(r + sep)))) throw new Refusal("denied", "That folder is outside this space.")
    }
    return args
  }
  /** The arguments as the plugin knows them. */
  #plain(t: Tool, args: Args): Args { const { space: _, its_space: own, ...rest } = args; return t.ownSpace ? { ...rest, ...(own === undefined ? {} : { space: own }) } : args.its_space === undefined ? rest : { ...rest, its_space: own } }
  #mustAsk(t: Tool, args: Args): boolean { return t.risky || Object.entries(t.asks).some(([k, values]) => values.includes(args[k])) }

  /** The view of a call: the page and what the call is about. */
  #key(p: Plugin, t: Tool, args: Args): string {
    const about = t.key.length > 0 ? Object.fromEntries(t.key.map((k) => [k, args[k] ?? null])) : t.name
    return `app:${p.m.name}:${t.uri}:${JSON.stringify(about)}`
  }

  /** Work that can outlive a request is a step of a flow. */
  #begin(p: Plugin, t: Tool, args: Args, id: string, actor: Actor) {
    const run = `r_${id}`, note = "It runs. The person sees its progress, and you get the result when it ends. Do not wait or ask about it."
    this.#begun.set(run, actor.kind)
    this.#ops.parts.runs.start({ space: args.space as string, title: t.title, steps: [{ id: "work", title: t.title, kind: "op", op: `${p.m.name}.${t.name}`, args }], cid: id, id: run })
    return { content: [{ type: "text", text: note }], structuredContent: { run, note } }
  }
  /** Who began each of these runs. A person who began one has decided already. */
  readonly #begun = new Map<string, Actor["kind"]>()

  /** Runs a tool. Its page opens at once and fills when results arrive. */
  async #do(p: Plugin, t: Tool, args: Args, c: Call): Promise<Json> {
    const { apps } = this, wire = await this.#wire(p), input = this.#plain(t, args), token = newId("p")
    const names = t.key.filter((k) => k !== "folder").map((k) => args[k]).filter((x) => typeof x === "string" || typeof x === "number")
    const view = t.uri ? apps.open({ space: c.space, plugin: p.m.name, tool: t.name, uri: t.uri, key: this.#key(p, t, args), title: [t.title, ...names].join(" · ").slice(0, 80), input, place: c.place }) : undefined
    if (view) this.#grown.set(token, (partial) => apps.grow(view, { content: [], structuredContent: partial }))
    try {
      const r = await this.#send(p, t, wire, input, c.signal, view ? token : undefined)
      if (view) apps.settle(view, r)
      return r
    } catch (e) {
      if (view && !this.#closing) apps.settle(view, { isError: true, content: [{ type: "text", text: (e as Error).message }] })
      throw e
    } finally { this.#grown.delete(token) }
  }
  async #send(p: Plugin, t: Tool, wire: Wire, input: Args, signal: AbortSignal, token?: string): Promise<Json> {
    try { return await wire.call("tools/call", { name: t.name, arguments: input, ...(token ? { _meta: { progressToken: token } } : {}) }, signal, LONGEST) as Json } catch (e) {
      if (e instanceof Refusal) throw e
      if (e instanceof RpcError) throw new Refusal("plugin", `${p.m.title} refused: ${line(e.message, 300)}`)
      if (p.wire !== wire || !(e as Error).message.includes("timed out")) throw new Refusal("crash", `${p.m.title} stopped before it answered. ${t.reads ? "Try again." : "It is not known whether it took effect."}`)
      throw new Refusal("late", `${t.title} took longer than 30 minutes.`)
    }
  }

  /** Asks a person, and gives the agent the result of what the person allowed. The question outlives the agent. */
  async #decide(p: Plugin, t: Tool, args: Args, c: Call): Promise<Json> {
    const { asks } = this.#ops.parts, op = `${p.m.name}.${t.name}`, { space: _, ...shown } = args, before = t.before ? p.tools.get(t.before) : undefined
    const facts = before?.reads ? wordsOf(await this.#send(p, before, await this.#wire(p), this.#plain(before, args), c.signal)) : ""
    const body = [facts, Object.entries(shown).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n")].filter(Boolean).join("\n\n").slice(0, 4000)
    const [yes, no] = YES_NO as [typeof YES_NO[0] & {}, typeof YES_NO[0] & {}]
    const id = asks.open({ space: c.space, ...(c.actor.kind === "step" ? { run: c.actor.run, step: c.actor.step } : {}), title: `${p.m.title}: ${t.title}`, body, choices: [{ ...yes, style: t.risky ? "danger" : "main" }, no], subject: { op, args, body }, does: { op, args } })
    const owed = Promise.withResolvers<Json>()
    this.#owed.set(id, { settle: (work) => void work.then(owed.resolve, owed.reject) })
    owed.promise.catch(() => {})
    const stop = () => owed.reject(STOPPED())
    c.signal.addEventListener("abort", stop, { once: true })
    try {
      const answer = await asks.wait(id, c.signal)
      if (answer !== "yes") throw new Refusal("denied", answer === "no" ? "The person did not allow it." : this.#ops.parts.store.get("ask", id)?.note ?? "Nobody answered.")
      return await owed.promise
    } finally { this.#owed.delete(id); c.signal.removeEventListener("abort", stop) }
  }
  /** Does something once for each id, also when a crash hides whether it was done. */
  #onlyOnce(id: string, p: Plugin, work: () => Promise<Json>): Promise<Json> {
    const { store } = this.#ops.parts, key = `did:${id}`
    let doing = this.#once.get(key)
    if (!doing) {
      doing = (async () => {
        const kept = JSON.parse(store.meta(key) ?? "null") as { r?: Json; no?: [string, string] } | null
        if (kept?.no) throw new Refusal(...kept.no)
        if (kept) { if (kept.r !== undefined) return kept.r; throw new Refusal("unknown", "The computer restarted during this. It is not known whether it took effect.") }
        // A plugin that cannot be reached has done nothing, so another try is safe.
        await this.#wire(p)
        store.setMeta(key, "{}")
        try {
          const r = await work(), json = JSON.stringify({ r })
          store.setMeta(key, json.length > 64 * 1024 ? JSON.stringify({ r: { content: [{ type: "text", text: "It is done." }] } }) : json)
          return r
        } catch (e) { if (e instanceof Refusal && !this.#closing) store.setMeta(key, JSON.stringify({ no: [e.code, e.message] })); throw e }
      })()
      this.#once.set(key, doing)
      doing.catch(() => {}).finally(() => setTimeout(() => this.#once.delete(key), 60_000).unref())
    }
    return doing
  }

  // --- Pages

  async #fromPage(view: string, tool: string, given: Args, actor: Actor, id: string, signal: AbortSignal): Promise<Json> {
    const v = this.#ops.parts.store.get("view", view)!, p = this.#known(v.data.plugin as string)
    await this.#wire(p)
    const t = p.tools.get(tool)
    if (!t?.app) throw new Refusal("denied", t ? `The pages of ${p.m.title} may not use ${tool}.` : `${p.m.title} has no tool ${tool}.`)
    if (Object.hasOwn(given, "space") && !t.ownSpace) throw new Refusal("args", "The request does not know space.")
    const args = this.#fill(t, { ...(t.ownSpace ? Object.fromEntries(Object.entries(given).map(([k, x]) => [k === "space" ? "its_space" : k, x])) : given), space: v.space }, v.space, actor)
    check(args, t.args)
    const key = `${actor.kind === "person" ? actor.client : ""} ${id}`
    // A page is not a person. It can press its own buttons.
    if (this.#mustAsk(t, args)) return this.#decide(p, t, args, { space: v.space, actor, signal, place: "side" })
    if (t.long) return this.#begin(p, t, args, id, actor)
    const send = async (): Promise<Json> => this.#send(p, t, await this.#wire(p), this.#plain(t, args), signal)
    const r = t.reads ? await send() : await this.#onlyOnce(key, p, send)
    // A page that asks again for what it shows keeps the new answer for the next time.
    if (tool === v.data.tool && Bun.deepEquals(this.#plain(t, args), v.data.input)) this.apps.settle(view, r)
    return r
  }
  /** A page stays the same as long as its plugin runs, so it is read once. */
  #page(p: Plugin, uri: string): Promise<Page> {
    let page = p.pages.get(uri)
    if (!page) {
      p.pages.set(uri, page = (async () => {
        const wire = await this.#wire(p), r = await wire.call("resources/read", { uri }).catch((e) => { throw e instanceof RpcError ? new Refusal("missing", `${p.m.title} has no page ${uri}.`) : new Refusal("crash", `${p.m.title} stopped before it answered. Try again.`) }), found = (Array.isArray(r?.contents) ? r.contents : []).find((c: any) => c?.uri === uri)
        if (typeof found?.mimeType !== "string" || found.mimeType.replace(/\s/g, "").toLowerCase() !== PAGE_TYPE) throw new Refusal("page", `${p.m.title} gave something that is not a page.`)
        const html = typeof found.text === "string" ? found.text : typeof found.blob === "string" ? Buffer.from(found.blob, "base64").toString("utf8") : ""
        if (html === "" || Buffer.byteLength(html) > 5 * 1024 * 1024) throw new Refusal("page", html === "" ? `${p.m.title} gave an empty page.` : `The page of ${p.m.title} is too large.`)
        // The page itself says what it wants. Some servers say it only in their list.
        const wants = found._meta?.ui ?? (await wire.call("resources/list", {}).catch(() => undefined))?.resources?.find?.((x: any) => x?.uri === uri)?._meta?.ui
        return { html, wants: isRecord(wants) ? wants as Wants : {} }
      })())
      page.catch(() => p.pages.delete(uri))
    }
    return page
  }

  // --- What the host uses

  /** Makes a folder with a plugin that can do it well, and with plain Git otherwise. */
  async worktree(repo: Repo, folder: string, at: string): Promise<Repo> {
    const owner = this.#ops.parts.store.all("run").find(([id]) => basename(folder).startsWith(`${id}-`))
    if (await this.#folder("make", repo, { to: folder, at, ...(owner ? { owner: `${owner[0]}/${basename(folder).slice(owner[0].length + 1)}`, title: owner[1].title } : {}) })) {
      try { return await Repo.worktree(folder) } catch { /* it said that it made the folder, and it did not */ }
    }
    if (existsSync(folder)) await repo.dropWorktree(folder)
    return repo.addWorktree(folder, at)
  }
  async dropWorktree(repo: Repo, folder: string): Promise<void> {
    await this.#folder("drop", repo, { worktree: folder, force: true })
    if (existsSync(folder)) await repo.dropWorktree(folder)
  }
  async #folder(what: "make" | "drop", repo: Repo, args: Args): Promise<boolean> {
    const p = [...this.#plugins.values()].find((x) => x.wire && x.state === "on" && x.m.provides?.worktree && x.tools.has(x.m.provides.worktree[what]))
    // A repository that the host made beside its data is not where Git looks for one.
    if (!p || repo.own) return false
    try {
      const r = await p.wire!.call("tools/call", { name: p.m.provides!.worktree![what], arguments: { folder: repo.root, ...args } }, undefined, 10 * 60_000)
      if (r?.isError !== true) return true
      this.#o.log?.(`plugin ${p.m.name}: ${wordsOf(r)}`)
    } catch (e) { this.#o.log?.(`plugin ${p.m.name}: ${e}`) }
    return false
  }

  /** Turns a plugin on or off. The choice stays after a restart. */
  async set(name: string, on: boolean): Promise<PluginRow> {
    const p = this.#known(name), { store } = this.#ops.parts
    store.setMeta(`plugin:${name}`, on ? "on" : "off")
    if (on && (!p.want || !p.wire)) { p.want = true; p.fails = 0; await this.#start(p) }
    if (!on) { p.want = false; this.#stop(p, `${p.m.title} was turned off.`); this.#say(p, "off") }
    return store.get("plugin", name)!
  }
  /** Copies a plugin into the host's data and turns it on. What a person added is what runs, also when its folder changes later. */
  async add(folder: string): Promise<Json> {
    const from = resolve(folder.replace(/^~(?=\/|$)/, homedir())), root = join(this.#o.data, "plugins")
    if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) throw new Refusal("missing", `There is no folder ${from}.`)
    const m = readManifest(from), to = join(root, m.name), old = this.#plugins.get(m.name)
    if (`${to}${sep}`.startsWith(`${from}${sep}`)) throw new Refusal("args", "Choose the folder of the plugin itself.")
    if (old && !old.own) { this.#stop(old, `${old.m.title} was replaced.`); this.#plugins.delete(m.name) }
    try { this.#take(m, to, false) } catch (e) { if (old && !old.own) { this.#plugins.set(m.name, old); if (old.want) void this.#start(old) } throw e }
    const next = join(root, `.${m.name}.new`)
    rmSync(next, { recursive: true, force: true })
    cpSync(from, next, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, filter: (path) => basename(path) !== ".git" })
    rmSync(to, { recursive: true, force: true }); renameSync(next, to); this.#bad.delete(m.name)
    const row = await this.set(m.name, true)
    return { plugin: m.name, state: row.state, ...(row.why ? { why: row.why } : {}), runs: m.url ?? m.run!.join(" "), reads: m.env ?? [], ops: row.ops.map((o) => o.name) }
  }

  ops(): Op[] {
    return [
      { name: "plugin.set", title: "Turn a plugin on or off", about: "Turns a plugin on or off. Its operations come and go with it.", who: ["person"], args: fields({ plugin: text("The plugin."), on: { type: "boolean", description: "True for on." } }, ["plugin", "on"]), run: async ({ plugin, on }) => { const { state, why } = await this.set(plugin, on); return { state, ...(why ? { why } : {}) } } },
      { name: "plugin.add", title: "Add a plugin", about: "Adds the plugin of a folder and turns it on. It runs a program on this computer.", who: ["person"], args: fields({ folder: text("The full path of the folder with plugin.json.") }, ["folder"]), run: ({ folder }) => this.add(folder) },
      ...this.apps.ops()
    ]
  }
  async close(): Promise<void> {
    this.#closing = true; this.apps.close()
    const ends = [...this.#plugins.values()].flatMap((p) => { clearTimeout(p.again); const { wire } = p; if (!wire) return []; wire.close(); return [wire.gone] })
    await Promise.race([Promise.all(ends), Bun.sleep(2000)])
  }
}
