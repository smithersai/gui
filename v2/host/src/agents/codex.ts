/** Codex, through `codex app-server`. One program holds one thread. */
import { AgentFault, type AgentEvent, type AgentPort, type Open, type Session, type TurnEnd, faultOf, untilOf } from "./port.ts"
import { Rpc, RpcError, run, which } from "./child.ts"
import type { Fault } from "../wire.ts"

const CLIENT = { clientInfo: { name: "smithers", title: "Smithers", version: "2.0.0" }, capabilities: { experimentalApi: true } }
const FAULTS: Record<string, Fault> = {
  contextWindowExceeded: "context", sessionBudgetExceeded: "limit", usageLimitExceeded: "limit", rateLimitExceeded: "limit",
  flexUnavailable: "busy", serverOverloaded: "busy", policyCapacityUnavailable: "busy", internalServerError: "busy",
  modelNotFound: "model", cyberPolicy: "refused", misalignmentPolicyViolation: "refused", inferenceHookDenied: "refused", tooManyDenials: "refused",
  unauthorized: "signin", httpConnectionFailed: "network", responseStreamConnectionFailed: "network", responseStreamDisconnected: "network", responseTooManyFailedAttempts: "network"
}
export function codexFault(error: any): Fault {
  const info = error?.codexErrorInfo
  const key = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0]! : ""
  const status = Number(info?.[key]?.httpStatusCode)
  if (status === 401 || status === 403) return "signin"
  if (status === 429) return "limit"
  if (status >= 500) return "busy"
  return FAULTS[key] ?? faultOf(String(error?.message ?? ""))
}

class CodexSession implements Session {
  readonly rpc: Rpc
  thread = ""
  #turn: { id: string; on: (e: AgentEvent) => void; end: (e: TurnEnd) => void; text: string; signal: AbortSignal; error?: any } | undefined
  #until: number | undefined

  constructor(program: string, readonly options: Open) {
    this.rpc = new Rpc([program, "app-server", "--stdio"], { cwd: options.cwd, version: false, note: (m, p) => this.#on(m, p), ask: (m, p) => this.#ask(m, p) })
    this.rpc.child.exited.then((exit) => this.#end({ ok: false, fault: this.#turn?.signal.aborted ? "stopped" : faultOf(exit.error), text: exit.error || "Codex ended." }))
  }
  get alive(): boolean { return this.rpc.child.alive }
  #end(end: TurnEnd): void { const t = this.#turn; this.#turn = undefined; t?.end(end) }

  async start(): Promise<void> {
    const o = this.options
    await this.rpc.call("initialize", CLIENT, 20_000)
    this.rpc.note("initialized")
    const how = {
      model: o.model, cwd: o.cwd, approvalPolicy: "on-request", sandbox: o.hands === "write" ? "workspace-write" : "read-only",
      ...(o.system ? { developerInstructions: o.system } : {}),
      ...(o.mcp ? { config: { mcp_servers: { smithers: { url: o.mcp.url, http_headers: { Authorization: `Bearer ${o.mcp.token}` } } } } } : {})
    }
    const opened = o.resume
      ? await this.rpc.call("thread/resume", { ...how, threadId: o.resume, excludeTurns: true })
      : await this.rpc.call("thread/start", how)
    this.thread = opened.thread.id
  }

  #on(method: string, p: any): void {
    if (method === "account/rateLimits/updated") {
      const w = [p.rateLimits?.primary, p.rateLimits?.secondary].filter(Boolean).sort((a, b) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0))[0]
      if (!w) return
      this.#until = typeof w.resetsAt === "number" ? w.resetsAt * 1000 : undefined
      this.#turn?.on({ t: "limit", used: (w.usedPercent ?? 0) / 100, ...(this.#until ? { until: this.#until } : {}) })
      return
    }
    const t = this.#turn
    // Codex can run helpers in threads of their own. Their words are not the answer.
    if (!t || (p?.threadId !== undefined && p.threadId !== this.thread)) return
    switch (method) {
      case "turn/started": t.id = p.turn.id; return
      case "item/agentMessage/delta": t.text += p.delta; t.on({ t: "text", s: p.delta }); return
      case "item/reasoning/summaryTextDelta": case "item/reasoning/textDelta": t.on({ t: "think", s: p.delta }); return
      case "item/commandExecution/outputDelta": t.on({ t: "out", id: p.itemId, s: p.delta }); return
      case "item/started": {
        if (p.item.type === "agentMessage") { t.text = ""; t.on({ t: "part" }); return }
        const tool = toolOf(p.item)
        if (tool) t.on({ t: "tool", id: p.item.id, ...tool })
        return
      }
      case "item/completed": {
        const i = p.item
        if (i.type === "agentMessage") { t.text = i.text; return }
        if (toolOf(i)) t.on({ t: "end", id: i.id, ok: i.status !== "failed" && i.status !== "declined" && (i.exitCode ?? 0) === 0, s: i.aggregatedOutput ?? i.error?.message ?? "" })
        return
      }
      case "thread/tokenUsage/updated": { const u = p.tokenUsage?.last; if (u) t.on({ t: "spent", in: u.inputTokens ?? 0, out: u.outputTokens ?? 0 }); return }
      case "error": if (!p.willRetry) t.error = p.error; return
      case "turn/completed": {
        const { status, error } = p.turn
        if (status === "completed") return this.#end({ ok: true, text: t.text })
        if (status === "interrupted") return this.#end({ ok: false, fault: "stopped", text: "Stopped." })
        const e = error ?? t.error, fault = codexFault(e), text = String(e?.message ?? "Codex could not finish.")
        const until = fault === "limit" ? untilOf(text) ?? this.#until : undefined
        return this.#end({ ok: false, fault, text, ...(until ? { until } : {}) })
      }
    }
  }

  async #ask(method: string, p: any): Promise<unknown> {
    const signal = this.#turn?.signal ?? AbortSignal.abort()
    const ask = (tool: string, title: string) => signal.aborted ? Promise.resolve(false) : this.options.approve({ tool, title, input: p }, signal).catch(() => false)
    switch (method) {
      case "item/commandExecution/requestApproval": return { decision: await ask("shell", p.command ?? p.reason ?? "Run a command") ? "accept" : "decline" }
      case "item/fileChange/requestApproval": return { decision: await ask("patch", p.reason ?? `Change files${p.grantRoot ? ` in ${p.grantRoot}` : ""}`) ? "accept" : "decline" }
      case "mcpServer/elicitation/request": return { action: p.serverName === "smithers" ? "accept" : "decline", content: p.serverName === "smithers" ? {} : null, _meta: null }
      default: throw new RpcError(-32601, `no ${method}`)
    }
  }

  turn(input: string, on: (e: AgentEvent) => void, signal: AbortSignal): Promise<TurnEnd> {
    if (this.#turn) throw new Error("one turn at a time")
    if (signal.aborted) return Promise.resolve({ ok: false, fault: "stopped", text: "Stopped." })
    return new Promise<TurnEnd>((resolve) => {
      const turn = { id: "", on, text: "", signal, end: (e: TurnEnd) => { signal.removeEventListener("abort", stop); resolve(e) } }
      const stop = () => {
        if (turn.id) this.rpc.call("turn/interrupt", { threadId: this.thread, turnId: turn.id }, 3000).catch(() => {})
        setTimeout(() => { if (this.#turn === turn) { this.rpc.child.stop(); this.#end({ ok: false, fault: "stopped", text: "Stopped." }) } }, 3000).unref()
      }
      this.#turn = turn
      signal.addEventListener("abort", stop, { once: true })
      on({ t: "ref", ref: this.thread })
      this.rpc.call("turn/start", { threadId: this.thread, input: [{ type: "text", text: input, text_elements: [] }], ...(this.options.effort ? { effort: this.options.effort } : {}) }).then(
        (r) => { turn.id ||= r.turn.id; if (signal.aborted) stop() },
        (e) => { if (this.#turn === turn) this.#end({ ok: false, fault: faultOf(e.message), text: e.message }) })
    })
  }
  steer(text: string): boolean {
    const t = this.#turn
    if (!t?.id) return false
    this.rpc.call("turn/steer", { threadId: this.thread, expectedTurnId: t.id, input: [{ type: "text", text, text_elements: [] }] }).catch(() => {})
    return true
  }
  close(): void { this.rpc.child.endInput(); this.rpc.child.stop() }
}

function toolOf(i: any): { name: string; title: string } | undefined {
  switch (i.type) {
    case "commandExecution": return { name: "shell", title: i.command }
    case "fileChange": return { name: "patch", title: `Edit ${(i.changes ?? []).map((c: any) => c.path).join(", ")}` }
    case "mcpToolCall": return { name: `${i.server}.${i.tool}`, title: `${i.server} ${i.tool}` }
    case "webSearch": return { name: "search", title: `Search ${i.query ?? "the web"}` }
    case "collabAgentToolCall": return { name: "helper", title: `Helper: ${String(i.prompt ?? i.tool).split("\n", 1)[0]!.slice(0, 160)}` }
    case "dynamicToolCall": return { name: i.tool, title: i.tool }
    default: return undefined
  }
}

export const codex: AgentPort = {
  id: "codex", name: "Codex", fenced: false,
  async detect() {
    const program = which("codex")
    if (!program) return { name: "Codex", state: "missing", models: [], why: "Install it with `npm install -g @openai/codex`, then sign in." }
    const version = run([program, "--version"], { ms: 10_000 })
    const rpc = new Rpc([program, "app-server", "--stdio"], { cwd: process.cwd(), version: false, note: () => {}, ask: async () => { throw new RpcError(-32601, "no") } })
    try {
      await rpc.call("initialize", CLIENT, 20_000); rpc.note("initialized")
      const [account, models] = await Promise.all([rpc.call("account/read", { refreshToken: false }, 15_000), rpc.call("model/list", {}, 15_000)])
      const ready = account.account !== null || account.requiresOpenaiAuth === false
      return {
        name: "Codex", version: (await version).out.trim().split(" ").pop() ?? "", state: ready ? "ready" as const : "signedout" as const, ...(ready ? {} : { why: "Sign in with `codex login`." }),
        models: (models.data ?? []).filter((m: any) => !m.hidden).map((m: any) => ({ id: m.model, name: m.displayName, efforts: m.supportedReasoningEfforts.map((e: any) => e.reasoningEffort) }))
      }
    } catch (error) {
      return { name: "Codex", state: "missing", models: [], why: `Codex did not answer: ${(error as Error).message.slice(0, 200)}` }
    } finally { rpc.child.stop() }
  },
  async open(options) {
    const session = new CodexSession(which("codex") ?? "codex", options)
    try { await session.start(); return session } catch (error) {
      session.close()
      const text = (error as Error).message
      throw new AgentFault(faultOf(text), text, untilOf(text))
    }
  }
}
