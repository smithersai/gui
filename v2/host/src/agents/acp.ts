/** Every agent that speaks the Agent Client Protocol: Antigravity (Gemini), OpenCode, Cursor. */
import { mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { AgentFault, type AgentEvent, type AgentPort, type Open, type Session, type TurnEnd, faultOf, titleOf, untilOf } from "./port.ts"
import { Rpc, RpcError, which } from "./child.ts"
import { fenced } from "../sandbox.ts"

type Maker = { id: string; name: string; program: string; args: string[]; signIn: string; install: string; /** The folders under home where it keeps its own state. */ state: string[] }
const HELLO = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "smithers", title: "Smithers", version: "2.0.0" } }

type Setting = { id: string; category?: string; currentValue?: string; options?: { value?: string; name?: string; options?: { value: string; name: string }[] }[] }
const optionsOf = (s: Setting | undefined) => (s?.options ?? []).flatMap((o) => o.options ?? (o.value === undefined ? [] : [{ value: o.value, name: o.name ?? o.value }]))
const settingOf = (made: any, kind: "model" | "thought_level" | "mode"): Setting | undefined => (made?.configOptions ?? []).find((s: Setting) => s.category === kind || s.id === kind)

class AcpSession implements Session {
  readonly rpc: Rpc
  #id = ""
  #turn: { on: (e: AgentEvent) => void; text: string; signal: AbortSignal; tools: Map<string, string> } | undefined
  /** Words that open a session have already been heard when an old session is loaded. */
  #loading = false
  #brief = ""

  constructor(readonly maker: Maker, program: string, readonly options: Open) {
    const own = maker.state.map((p) => join(homedir(), p))
    const command = fenced([program, ...maker.args], { write: options.hands === "write" ? [options.cwd, ...own] : own })
    this.rpc = new Rpc(command, { cwd: options.cwd, note: (m, p) => { if (m === "session/update" && p?.sessionId === this.#id) this.#on(p.update) }, ask: (m, p) => this.#ask(m, p) })
  }
  get alive(): boolean { return this.rpc.child.alive }

  async start(): Promise<void> {
    const o = this.options, hello = await this.rpc.call("initialize", HELLO, 30_000)
    const where = { cwd: o.cwd, mcpServers: o.mcp ? [{ type: "http", name: "smithers", url: o.mcp.url, headers: [{ name: "Authorization", value: `Bearer ${o.mcp.token}` }] }] : [] }
    let made: any
    if (o.resume && hello.agentCapabilities?.loadSession) {
      this.#loading = true; this.#id = o.resume
      try { made = await this.rpc.call("session/load", { ...where, sessionId: o.resume }) ?? {} } finally { this.#loading = false }
    } else { made = await this.rpc.call("session/new", where); this.#id = made.sessionId }
    await this.#set(made, "model", o.model)
    if (o.effort) await this.#set(made, "thought_level", o.effort)
    // ACP has no place for standing instructions, so they lead the first turn.
    this.#brief = o.system && !o.resume ? `${o.system}\n\n---\n\n` : ""
  }
  async #set(made: any, kind: "model" | "thought_level", value: string): Promise<void> {
    const setting = settingOf(made, kind)
    if (setting) {
      const match = optionsOf(setting).find((x) => x.value === value)
      if (match && setting.currentValue !== match.value) { Object.assign(made, await this.rpc.call("session/set_config_option", { sessionId: this.#id, configId: setting.id, value: match.value })) }
      else if (!match && kind === "model") throw new AgentFault("model", `${this.maker.name} does not have the model ${value}.`)
    } else if (kind === "model" && made?.models?.availableModels) {
      if (!made.models.availableModels.some((m: any) => m.modelId === value)) throw new AgentFault("model", `${this.maker.name} does not have the model ${value}.`)
      if (made.models.currentModelId !== value) await this.rpc.call("session/set_model", { sessionId: this.#id, modelId: value })
    }
  }

  #on(u: any): void {
    const t = this.#turn
    if (!t || this.#loading) return
    switch (u?.sessionUpdate) {
      case "agent_message_chunk": if (u.content?.type === "text") { t.text += u.content.text; t.on({ t: "text", s: u.content.text }) } return
      case "agent_thought_chunk": if (u.content?.type === "text") t.on({ t: "think", s: u.content.text }); return
      case "tool_call": case "tool_call_update": {
        const id = u.toolCallId
        if (!t.tools.has(id)) { t.tools.set(id, ""); t.text = ""; t.on({ t: "tool", id, name: u.kind ?? "tool", title: String(u.title ?? titleOf(u.kind ?? "tool", u.rawInput)).split("\n", 1)[0]!.slice(0, 200) }) }
        const words = (u.content ?? []).map((c: any) => c.type === "content" && c.content?.type === "text" ? c.content.text : c.type === "diff" ? `${c.path}\n` : "").join("")
        if (words) t.tools.set(id, words)
        if (u.status === "completed" || u.status === "failed") t.on({ t: "end", id, ok: u.status === "completed", s: t.tools.get(id)! })
      }
    }
  }
  async #ask(method: string, p: any): Promise<unknown> {
    if (method !== "session/request_permission") throw new RpcError(-32601, `no ${method}`)
    const kind = (k: string) => (p.options ?? []).find((o: any) => o.kind === k)?.optionId, signal = this.#turn?.signal
    if (!signal || signal.aborted) return { outcome: { outcome: "cancelled" } }
    const call = p.toolCall ?? {}
    const yes = await this.options.approve({ tool: call.kind ?? "tool", title: String(call.title ?? "Use a tool"), input: call.rawInput ?? call }, signal).catch(() => false)
    if (signal.aborted) return { outcome: { outcome: "cancelled" } }
    const optionId = yes ? kind("allow_once") ?? kind("allow_always") : kind("reject_once") ?? kind("reject_always")
    return { outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId } }
  }

  async turn(input: string, on: (e: AgentEvent) => void, signal: AbortSignal): Promise<TurnEnd> {
    if (this.#turn) throw new Error("one turn at a time")
    if (signal.aborted) return { ok: false, fault: "stopped", text: "Stopped." }
    const t = this.#turn = { on, text: "", signal, tools: new Map<string, string>() }
    const stop = () => { this.rpc.note("session/cancel", { sessionId: this.#id }); setTimeout(() => { if (this.#turn === t) this.rpc.child.stop() }, 3000).unref() }
    signal.addEventListener("abort", stop, { once: true })
    on({ t: "ref", ref: this.#id })
    try {
      const text = this.#brief + input
      const r = await this.rpc.call("session/prompt", { sessionId: this.#id, prompt: [{ type: "text", text }] }, 0)
      this.#brief = ""
      const u = r.usage ?? r._meta?.usage
      if (u) on({ t: "spent", in: u.inputTokens ?? 0, out: u.outputTokens ?? 0 })
      switch (r.stopReason) {
        case "cancelled": return { ok: false, fault: "stopped", text: "Stopped." }
        case "refusal": return { ok: false, fault: "refused", text: t.text || `${this.maker.name} refused.` }
        case "max_tokens": return { ok: false, fault: "context", text: `${this.maker.name} ran out of room.` }
        default: return { ok: true, text: t.text.trim() }
      }
    } catch (error) {
      if (signal.aborted) return { ok: false, fault: "stopped", text: "Stopped." }
      const text = said(error), fault = faultOf(text), until = fault === "limit" ? untilOf(text) : undefined
      return { ok: false, fault, text, ...(until === undefined ? {} : { until }) }
    } finally { signal.removeEventListener("abort", stop); this.#turn = undefined }
  }
  steer(): boolean { return false }
  close(): void { this.rpc.child.endInput(); this.rpc.child.stop() }
}

const said = (error: unknown): string => {
  const e = error as RpcError, data = e.data as any
  return [e.message, typeof data === "string" ? data : data?.details ?? data?.message].filter(Boolean).join(": ")
}

function acp(maker: Maker): AgentPort {
  return {
    id: maker.id, name: maker.name, fenced: true,
    async detect() {
      const program = which(maker.program)
      if (!program) return { name: maker.name, state: "missing", models: [], why: maker.install }
      const cwd = mkdtempSync(join(tmpdir(), "smithers-look-"))
      const rpc = new Rpc([program, ...maker.args], { cwd, note: () => {}, ask: async () => { throw new RpcError(-32601, "no") } })
      try {
        const hello = await rpc.call("initialize", HELLO, 30_000), version = String(hello.agentInfo?.version ?? "")
        try {
          const made = await rpc.call("session/new", { cwd, mcpServers: [] }, 30_000)
          const efforts = optionsOf(settingOf(made, "thought_level")).map((o) => o.value)
          const set = optionsOf(settingOf(made, "model")).map((o) => ({ id: o.value, name: o.name, efforts }))
          const models = set.length > 0 ? set : (made.models?.availableModels ?? []).map((m: any) => ({ id: m.modelId, name: m.name ?? m.modelId, efforts: [] }))
          await rpc.call("session/close", { sessionId: made.sessionId }, 3000).catch(() => {})
          return { name: maker.name, version, state: "ready", models }
        } catch (error) {
          return { name: maker.name, version, state: "signedout", models: [], why: `${maker.signIn} ${said(error).split("\n", 1)[0]!.slice(0, 200)}` }
        }
      } catch { return { name: maker.name, state: "signedout", models: [], why: maker.signIn } } finally { rpc.child.stop(); rmSync(cwd, { recursive: true, force: true }) }
    },
    async open(options) {
      const session = new AcpSession(maker, which(maker.program) ?? maker.program, options)
      try { await session.start(); return session } catch (error) {
        session.close()
        if (error instanceof AgentFault) throw error
        const text = said(error), fault = error instanceof RpcError && error.code === -32000 ? "signin" as const : faultOf(text)
        throw new AgentFault(fault, text, untilOf(text))
      }
    }
  }
}

export const gemini = acp({ id: "gemini", name: "Gemini", program: "agy", args: ["acp"], state: [".gemini", ".antigravity", "Library/Caches", "Library/Application Support/Antigravity"], install: "Install Antigravity, then sign in.", signIn: "Run `agy` once and sign in." })
export const opencode = acp({ id: "opencode", name: "OpenCode", program: "opencode", args: ["acp"], state: [".local/share/opencode", ".local/state/opencode", ".cache/opencode", ".config/opencode"], install: "Install OpenCode, then sign in.", signIn: "Run `opencode auth login`." })
export const cursor = acp({ id: "cursor", name: "Cursor", program: "cursor-agent", args: ["acp"], state: [".cursor", ".local/share/cursor-agent"], install: "Install Cursor's agent, then sign in.", signIn: "Run `cursor-agent login`." })
export { acp }
