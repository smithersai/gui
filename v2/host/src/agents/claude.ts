/** Claude Code, through its stream-json mode. One warm program serves all turns of a session. */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { type AgentEvent, type AgentPort, type Open, type Session, type TurnEnd, faultOf, titleOf, untilOf } from "./port.ts"
import { Child, childEnv, jsonLines, run, which } from "./child.ts"
import type { Fault } from "../wire.ts"
import { CACHES, SECRETS, fence } from "../sandbox.ts"

const READ_TOOLS = "Bash,Read,Glob,Grep,WebFetch,WebSearch"
/** Where build tools fetch packages. Any other host asks a person. */
const REGISTRIES = ["npmjs.org", "npmjs.com", "yarnpkg.com", "jsr.io", "pypi.org", "pythonhosted.org", "crates.io", "static.rust-lang.org", "rubygems.org", "proxy.golang.org", "sum.golang.org", "repo.maven.apache.org", "repo1.maven.org", "gradle.org", "packagist.org", "hex.pm", "ziglang.org", "nodejs.org", "github.com", "codeload.github.com", "githubusercontent.com"].flatMap((d) => [d, `*.${d}`])
/** Claude's own sandbox works here. On Linux it needs socat besides bubblewrap. */
const holds = (): boolean => fence === "seatbelt" || (fence === "bubblewrap" && which("socat") !== null)
/** Claude's own sandbox keeps a shell command inside the folder. A command that needs more asks a person. */
const sandbox = (hands: Open["hands"]) => JSON.stringify({
  sandbox: {
    // Without `failIfUnavailable` Claude would run each command with no sandbox when the sandbox cannot start.
    enabled: true, failIfUnavailable: holds(), autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: hands === "write",
    filesystem: { denyRead: SECRETS, ...(hands === "read" ? { denyWrite: ["/"] } : { allowWrite: CACHES.filter(existsSync) }) },
    network: { allowLocalBinding: true, allowedDomains: REGISTRIES }
  }
})

/** Commands that the person or the project lets out of Claude's sandbox. They always ask. */
function excluded(cwd: string): string[] {
  const home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
  return [join(home, "settings.json"), join(home, "settings.local.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")].flatMap((file) => {
    try { const list = JSON.parse(readFileSync(file, "utf8"))?.sandbox?.excludedCommands; return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [] } catch { return [] }
  }).map((pattern) => pattern.split("*", 1)[0]!.trim())
}
/** Why Claude asks when it only cannot read a command ahead. Any other reason, such as a rule of the person, reaches the person. */
const HARMLESS: ReadonlySet<unknown> = new Set([undefined, "other", "subcommandResults", "workingDir"])
/** True when Claude asks about a command that its sandbox holds anyway, such as one with a variable that it cannot read ahead. */
const isHeld = (r: any, out: readonly string[]): boolean =>
  holds() && r.tool_name === "Bash" && typeof r.input?.command === "string" && r.input.dangerouslyDisableSandbox !== true &&
  HARMLESS.has(r.decision_reason_type) && !out.some((word) => r.input.command.includes(word))

export function claudeArgs(o: Open, mcpFile?: string): string[] {
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-prompt-tool", "stdio", "--permission-mode", o.hands === "write" ? "acceptEdits" : "default",
    "--model", o.model, ...(o.effort ? ["--effort", o.effort] : []),
    // The talking agent gets only the host's tools and none of the user's settings, so its prompt stays small and quick.
    ...(o.hands === "none" ? ["--tools", "", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"] : ["--settings", sandbox(o.hands)]),
    ...(o.hands === "read" ? ["--tools", READ_TOOLS] : []),
    ...(o.system ? [o.hands === "none" ? "--system-prompt" : "--append-system-prompt", o.system] : []),
    ...(mcpFile ? ["--mcp-config", mcpFile, "--allowedTools", "mcp__smithers"] : []),
    ...(o.resume ? ["--resume", o.resume] : [])
  ]
}

const faultOfResult = (m: any, denied: boolean): { fault: Fault; until?: number } => {
  const text = String(m.result ?? (m.errors ?? []).join("\n") ?? "")
  const status = Number(m.api_error_status)
  const fault: Fault = m.stop_reason === "refusal" ? "refused" : denied || status === 429 ? "limit" : status === 401 || status === 403 ? "signin" : status >= 500 ? "busy" : status === 404 ? "model" : faultOf(text)
  const until = fault === "limit" ? untilOf(text) : undefined
  return until === undefined ? { fault } : { fault, until }
}

class ClaudeSession implements Session {
  #child: Child
  #turn: { on: (e: AgentEvent) => void; end: (e: TurnEnd) => void; text: string; signal: AbortSignal } | undefined
  #ref = ""
  #limit: number | undefined
  #steers = 0
  readonly #dir: string | undefined
  readonly #excluded: readonly string[]

  constructor(program: string, readonly options: Open) {
    let file: string | undefined
    this.#excluded = excluded(options.cwd)
    if (options.mcp) {
      // The token goes in a private file, because every user of the computer can read a command line.
      this.#dir = mkdtempSync(join(tmpdir(), "smithers-mcp-")); chmodSync(this.#dir, 0o700)
      file = join(this.#dir, "mcp.json")
      writeFileSync(file, JSON.stringify({ mcpServers: { smithers: { type: "http", url: options.mcp.url, headers: { Authorization: `Bearer ${options.mcp.token}` } } } }), { mode: 0o600 })
    }
    this.#child = new Child([program, ...claudeArgs(options, file)], { cwd: options.cwd, env: childEnv(), out: jsonLines((m) => this.#on(m)) })
    this.#send({ type: "control_request", request_id: "init", request: { subtype: "initialize" } })
    this.#child.exited.then((exit) => {
      if (this.#dir) rmSync(this.#dir, { recursive: true, force: true })
      const text = exit.error || `Claude ended with ${exit.signal ?? `code ${exit.code}`}.`
      this.#end({ ok: false, fault: this.#turn?.signal.aborted ? "stopped" : faultOf(text), text })
    })
  }
  get alive(): boolean { return this.#child.alive }
  #send(m: unknown): boolean { return this.#child.write(JSON.stringify(m) + "\n") }
  #end(end: TurnEnd): void { const t = this.#turn; this.#turn = undefined; t?.end(end) }

  #on(m: any): void {
    const t = this.#turn
    if (m.type === "control_request") { void this.#permit(m); return }
    if (typeof m.session_id === "string" && m.session_id !== this.#ref && m.type === "system" && m.subtype === "init") { this.#ref = m.session_id; t?.on({ t: "ref", ref: m.session_id }) }
    if (!t) return
    // Claude's own helpers talk inside this stream too. Their words are not the answer.
    const helper = m.parent_tool_use_id != null
    switch (m.type) {
      case "stream_event": {
        const d = m.event?.delta
        if (helper) return
        if (d?.type === "text_delta") { t.text += d.text; t.on({ t: "text", s: d.text }) }
        else if (d?.type === "thinking_delta" && d.thinking) t.on({ t: "think", s: d.thinking })
        else if (m.event?.type === "message_start") { t.text = ""; t.on({ t: "part" }) }
        return
      }
      case "assistant":
        for (const c of m.message?.content ?? []) if (c.type === "tool_use") t.on({ t: "tool", id: c.id, name: c.name, title: titleOf(c.name, c.input) })
        return
      case "user":
        for (const c of Array.isArray(m.message?.content) ? m.message.content : []) if (c.type === "tool_result") t.on({ t: "end", id: c.tool_use_id, ok: c.is_error !== true, s: textOf(c.content) })
        return
      case "rate_limit_event": {
        const r = m.rate_limit_info ?? {}, until = typeof r.resetsAt === "number" ? r.resetsAt * 1000 : undefined
        if (r.status === "rejected") this.#limit = until ?? 0
        t.on({ t: "limit", ...(typeof r.utilization === "number" ? { used: r.utilization } : {}), ...(until === undefined ? {} : { until }) })
        return
      }
      case "result": {
        const u = m.usage ?? {}
        t.on({ t: "spent", in: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), out: u.output_tokens ?? 0, ...(typeof m.total_cost_usd === "number" ? { usd: m.total_cost_usd } : {}) })
        // Words that arrived too late for the last turn start one more turn by themselves.
        if (this.#steers > 0 && m.subtype === "success" && !m.is_error && m.queued_messages > 0) { this.#steers = 0; return }
        this.#steers = 0
        if (t.signal.aborted) return this.#end({ ok: false, fault: "stopped", text: "Stopped." })
        if (m.subtype === "success" && !m.is_error && m.stop_reason !== "refusal") return this.#end({ ok: true, text: String(m.result ?? t.text) })
        const denied = this.#limit !== undefined, { fault, until } = faultOfResult(m, denied)
        const at = until ?? (this.#limit || undefined)
        return this.#end({ ok: false, fault, text: String(m.result || (m.errors ?? []).join("\n") || "Claude could not finish."), ...(fault === "limit" && at ? { until: at } : {}) })
      }
    }
  }

  async #permit(m: any): Promise<void> {
    const r = m.request ?? {}, reply = (response: unknown) => this.#send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } })
    if (r.subtype !== "can_use_tool") { this.#send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: `no ${r.subtype}` } }); return }
    const signal = this.#turn?.signal ?? AbortSignal.abort()
    const yes = !signal.aborted && await this.options.approve({ tool: r.tool_name, title: titleOf(r.tool_name, r.input), input: r.input, held: isHeld(r, this.#excluded) }, signal).catch(() => false)
    reply(yes ? { behavior: "allow", updatedInput: r.input } : { behavior: "deny", message: "The person did not allow this. Do not try it another way. Continue without it, or say what you need." })
  }

  turn(input: string, on: (e: AgentEvent) => void, signal: AbortSignal): Promise<TurnEnd> {
    if (this.#turn) throw new Error("one turn at a time")
    if (signal.aborted) return Promise.resolve({ ok: false, fault: "stopped", text: "Stopped." })
    return new Promise<TurnEnd>((resolve) => {
      const stop = () => {
        // An interrupt keeps the session. A program that ignores it for three seconds is ended.
        this.#send({ type: "control_request", request_id: crypto.randomUUID(), request: { subtype: "interrupt" } })
        setTimeout(() => { if (this.#turn?.signal === signal) { this.#child.stop(); this.#end({ ok: false, fault: "stopped", text: "Stopped." }) } }, 3000).unref()
      }
      this.#limit = undefined
      this.#turn = { on, text: "", signal, end: (e) => { signal.removeEventListener("abort", stop); resolve(e) } }
      signal.addEventListener("abort", stop, { once: true })
      if (this.#ref) on({ t: "ref", ref: this.#ref })
      if (!this.#send({ type: "user", message: { role: "user", content: input } })) this.#end({ ok: false, fault: "crash", text: "Claude is not running." })
    })
  }
  steer(text: string): boolean {
    if (!this.#turn) return false
    this.#steers++
    return this.#send({ type: "user", message: { role: "user", content: text } })
  }
  close(): void { this.#child.endInput(); this.#child.stop() }
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c?.type === "text" ? c.text : `[${c?.type}]`).join("\n") : ""

export const claude: AgentPort = {
  id: "claude", name: "Claude", fenced: false,
  async detect() {
    const program = which("claude")
    if (!program) return { name: "Claude", state: "missing", models: [], why: "Install it with `curl -fsSL https://claude.ai/install.sh | bash`, then sign in." }
    const [version, info] = await Promise.all([run([program, "--version"], { ms: 10_000 }), about(program)])
    const row = { name: "Claude", version: version.out.trim().split(" ")[0] ?? "" }
    if (!info) return { ...row, state: "missing", models: [], why: "Claude Code did not answer." }
    const seen = new Set<string>()
    const models = (info.models ?? []).flatMap((m: any) => {
      const id = m.resolvedModel ?? m.value
      if (seen.has(id)) return []
      seen.add(id)
      return [{ id, name: String(m.displayName ?? id).replace(/^Default.*/, String(m.resolvedModel ?? m.value)), efforts: m.supportedEffortLevels ?? [] }]
    })
    for (const m of models) m.name = info.models.find((x: any) => (x.resolvedModel ?? x.value) === m.id && !/^Default/.test(x.displayName))?.displayName ?? m.name
    // The account has a name and an address in it. Neither leaves this function.
    const signedIn = Boolean(info.account && Object.keys(info.account).length > 0)
    return { ...row, state: signedIn ? "ready" : "signedout", models, ...(signedIn ? {} : { why: "Sign in with `claude auth login`." }) }
  },
  async open(options) { return new ClaudeSession(which("claude") ?? "claude", options) }
}

/** The first message of the control protocol lists the models and the account. It costs nothing. */
async function about(program: string): Promise<any> {
  return new Promise((resolve) => {
    const child = new Child([program, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"], {
      cwd: tmpdir(), out: jsonLines((m) => { if (m.type === "control_response") { resolve(m.response?.response); child.stop() } })
    })
    child.write(JSON.stringify({ type: "control_request", request_id: "init", request: { subtype: "initialize" } }) + "\n")
    child.exited.then(() => resolve(undefined))
    setTimeout(() => child.stop(), 15_000).unref()
  })
}
