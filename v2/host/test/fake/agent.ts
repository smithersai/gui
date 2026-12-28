#!/usr/bin/env bun
/**
 * A coding agent with no model. It speaks the protocol of the vendor in its first argument and does
 * what the lines of the prompt tell it:
 *
 *   @say WORDS       stream words            @think WORDS     stream reasoning
 *   @write FILE TEXT change a file           @run COMMAND     run a shell command
 *   @permit WHAT     ask for permission      @wait MS         do nothing for a while
 *   @op NAME JSON    call a host operation   @fault KIND      end with a provider error
 *   @crash           end the program         @recall          say every prompt it has heard
 *   @replay FILE     send a recorded session exactly as the vendor sent it
 *
 * A prompt with none of them is answered with "ok: " and its first line. The file
 * $FAKE_AGENTS/VENDOR.fault makes every turn of that vendor end with the fault it names.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const [vendor = "claude", ...argv] = process.argv.slice(2)
const home = process.env.FAKE_AGENTS ?? "/tmp"
if (argv.includes("--version")) { console.log(vendor === "codex" ? "codex-cli 9.9.9" : "9.9.9 (fake)"); process.exit(0) }
appendFileSync(join(home, "starts.log"), JSON.stringify({ vendor, argv, cwd: process.cwd(), pid: process.pid }) + "\n")

const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n")
const outage = () => { const f = join(home, `${vendor}.fault`); return existsSync(f) ? readFileSync(f, "utf8").trim() : "" }
const memory = (id: string) => join(home, `${vendor}-${id}.memory`)
const recall = (id: string): string[] => existsSync(memory(id)) ? JSON.parse(readFileSync(memory(id), "utf8")) : []

type Out = {
  part(): void
  text(s: string): void; think(s: string): void; tool(id: string, name: string, input: any): void; end(id: string, ok: boolean, s: string): void
  permit(what: string): Promise<boolean>; done(text: string): void; fault(kind: string): void; stopped(): void
}
let mcp: { url: string; headers: Record<string, string> } | undefined
let stop: AbortController | undefined, steered: string[] = [], tools = 0

async function callOp(name: string, args: unknown): Promise<string> {
  if (!mcp) return "no host"
  const r = await fetch(mcp.url, { method: "POST", headers: { ...mcp.headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })
  const m: any = await r.json()
  return m.error ? `error ${m.error.message}` : m.result.content.map((c: any) => c.text).join("")
}

async function act(session: string, prompt: string, out: Out): Promise<void> {
  const heard = recall(session); heard.push(prompt); writeFileSync(memory(session), JSON.stringify(heard))
  const cut = stop = new AbortController()
  const down = outage()
  if (down) return out.fault(down)
  let text = ""
  const say = async (s: string) => { out.part(); for (const word of s.match(/\S+\s*/g) ?? [s]) { if (cut.signal.aborted) return; text += word; out.text(word); await Bun.sleep(1) } }
  const lines = prompt.split("\n").filter((l) => /^@[a-z]/.test(l))
  if (lines.length === 0) { await say(`ok: ${prompt.trim().split("\n").pop()}`); return cut.signal.aborted ? out.stopped() : out.done(text) }
  for (const line of lines) {
    if (cut.signal.aborted) return out.stopped()
    const [verb = "", rest = ""] = [line.split(" ", 1)[0]!, line.slice(line.indexOf(" ") + 1)], id = `t${++tools}`
    switch (verb) {
      case "@say": text = ""; await say(rest); break
      case "@think": out.think(rest); break
      case "@write": { const [file = "", ...words] = rest.split(" "); out.tool(id, "Write", { file_path: file }); try { writeFileSync(file, words.join(" ") + "\n"); out.end(id, true, "written") } catch (e: any) { out.end(id, false, e.message) } break }
      case "@run": { out.tool(id, "Bash", { command: rest }); const p = Bun.spawnSync(["sh", "-c", rest]); out.end(id, p.exitCode === 0, p.stdout.toString() + p.stderr.toString()); break }
      case "@permit": { const yes = await out.permit(rest); if (cut.signal.aborted) return out.stopped(); text = ""; await say(yes ? "allowed" : "denied"); break }
      case "@wait": await new Promise<void>((r) => { const t = setTimeout(r, Number(rest)); cut.signal.addEventListener("abort", () => { clearTimeout(t); r() }) }); break
      case "@op": { const at = rest.indexOf(" "), name = at < 0 ? rest : rest.slice(0, at); out.tool(id, `mcp__smithers__${name}`, {}); const r = await callOp(name, at < 0 ? {} : JSON.parse(rest.slice(at + 1))); out.end(id, !r.startsWith("error"), r); break }
      case "@fault": return out.fault(rest.trim())
      case "@replay": for (const l of readFileSync(rest, "utf8").trim().split("\n")) process.stdout.write(l + "\n"); return
      case "@crash": process.stderr.write("fake agent crashed\n"); process.exit(7)
      case "@recall": text = ""; await say(heard.join(" | ").replaceAll("\n", " ")); break
    }
  }
  if (steered.length > 0) { text = ""; await say(`steered: ${steered.join("; ")}`); steered = [] }
  cut.signal.aborted ? out.stopped() : out.done(text)
}

const WORDS: Record<string, string> = {
  limit: "You've hit your usage limit · resets in 90 seconds", busy: "API Error: 529 Overloaded", signin: "Please run /login · 401 unauthorized",
  context: "Prompt is too long", model: "The model fake-1 does not exist", network: "fetch failed: ECONNRESET", refused: "refused"
}

const read = async (on: (m: any) => void) => { let rest = ""; for await (const c of Bun.stdin.stream()) { rest += Buffer.from(c).toString(); let i; while ((i = rest.indexOf("\n")) >= 0) { const l = rest.slice(0, i); rest = rest.slice(i + 1); if (l.trim()) on(JSON.parse(l)) } } }

if (vendor === "claude") {
  const flag = (n: string) => { const i = argv.indexOf(n); return i < 0 ? undefined : argv[i + 1] }
  const id = flag("--resume") ?? crypto.randomUUID(), asks = new Map<string, (yes: boolean) => void>()
  const file = flag("--mcp-config")
  if (file) mcp = JSON.parse(readFileSync(file, "utf8")).mcpServers.smithers
  const queue: string[] = []; let busy = false
  const result = (x: object) => send({ type: "result", session_id: id, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.001, ...x })
  const out: Out = {
    part: () => send({ type: "stream_event", parent_tool_use_id: null, session_id: id, event: { type: "message_start" } }),
    text: (s) => send({ type: "stream_event", parent_tool_use_id: null, session_id: id, event: { type: "content_block_delta", delta: { type: "text_delta", text: s } } }),
    think: (s) => send({ type: "stream_event", parent_tool_use_id: null, session_id: id, event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: s } } }),
    tool: (t, name, input) => { send({ type: "assistant", parent_tool_use_id: null, session_id: id, message: { content: [{ type: "tool_use", id: t, name, input }] } }) },
    end: (t, ok, s) => send({ type: "user", parent_tool_use_id: null, session_id: id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: t, content: s, is_error: !ok }] } }),
    permit: (what) => new Promise((r) => { const q = crypto.randomUUID(); asks.set(q, r); send({ type: "control_request", request_id: q, request: { subtype: "can_use_tool", tool_name: "Bash", ...(what.startsWith("{") ? JSON.parse(what) : { input: { command: what } }) } }) }),
    done: (text) => result({ subtype: "success", is_error: false, stop_reason: "end_turn", result: text }),
    fault: (kind) => { if (kind === "limit") send({ type: "rate_limit_event", session_id: id, rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 90, utilization: 1 } }); result({ subtype: "success", is_error: true, stop_reason: kind === "refused" ? "refusal" : null, result: WORDS[kind] ?? kind }) },
    stopped: () => result({ subtype: "error_during_execution", is_error: true, stop_reason: null })
  }
  const go = async () => { if (busy) return; busy = true; while (queue.length) { send({ type: "system", subtype: "init", session_id: id }); await act(id, queue.shift()!, out) } busy = false }
  await read((m) => {
    if (m.type === "control_request" && m.request.subtype === "initialize") send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { account: { email: "someone@example.com" }, models: [
      { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", supportedEffortLevels: ["low", "high", "xhigh"] }, { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", supportedEffortLevels: ["low"] }] } } })
    else if (m.type === "control_request" && m.request.subtype === "interrupt") { stop?.abort(); for (const [, r] of asks) r(false); asks.clear(); send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }) }
    else if (m.type === "control_response") { asks.get(m.response.request_id)?.(m.response.response?.behavior === "allow"); asks.delete(m.response.request_id) }
    else if (m.type === "user") { if (busy) steered.push(m.message.content); else { queue.push(m.message.content); void go() } }
  })
} else if (vendor === "codex") {
  let thread = "", turn = "", asks = new Map<number, (yes: boolean) => void>(), n = 1000
  const note = (method: string, params: object) => send({ method, params: { threadId: thread, turnId: turn, ...params } })
  const finish = (status: string, error: unknown = null) => note("turn/completed", { turn: { id: turn, status, error, items: [] } })
  const out: Out = {
    part: () => note("item/started", { item: { type: "agentMessage", id: "m", text: "" } }),
    text: (s) => note("item/agentMessage/delta", { itemId: "m", delta: s }), think: (s) => note("item/reasoning/summaryTextDelta", { itemId: "r", delta: s, summaryIndex: 0 }),
    tool: (t, name, input) => note("item/started", { item: { type: "commandExecution", id: t, command: input.command ?? `${name} ${input.file_path ?? ""}`, status: "inProgress" } }),
    end: (t, ok, s) => note("item/completed", { item: { type: "commandExecution", id: t, command: "", status: ok ? "completed" : "failed", exitCode: ok ? 0 : 1, aggregatedOutput: s } }),
    permit: (what) => new Promise((r) => { const q = ++n; asks.set(q, r); send({ id: q, method: "item/commandExecution/requestApproval", params: { threadId: thread, turnId: turn, itemId: "x", command: what } }) }),
    done: (text) => { note("item/completed", { item: { type: "agentMessage", id: "m", text } }); finish("completed") },
    fault: (kind) => { if (kind === "limit") send({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 90 } } } })
      finish("failed", { message: kind === "refused" ? "no" : WORDS[kind] ?? kind, codexErrorInfo: ({ limit: "usageLimitExceeded", busy: "serverOverloaded", signin: "unauthorized", context: "contextWindowExceeded", model: "modelNotFound", network: { httpConnectionFailed: { httpStatusCode: null } }, refused: "cyberPolicy" } as any)[kind] ?? "other" }) },
    stopped: () => finish("interrupted")
  }
  await read((m) => {
    const ok = (result: unknown) => send({ id: m.id, result })
    switch (m.method) {
      case "initialize": return ok({ userAgent: "fake" })
      case "account/read": return ok({ account: { type: "chatgpt", email: "someone@example.com" }, requiresOpenaiAuth: true })
      case "model/list": return ok({ data: [{ model: "gpt-6.3-astra", displayName: "Astra", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }, { model: "gpt-6.1-sol", displayName: "Sol", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] }, { model: "gpt-6-luna", displayName: "Luna", hidden: false, supportedReasoningEfforts: [] }] })
      case "thread/start": case "thread/resume": { thread = m.params.threadId ?? crypto.randomUUID(); const s = m.params.config?.mcp_servers?.smithers; if (s) mcp = { url: s.url, headers: s.http_headers }; return ok({ thread: { id: thread } }) }
      case "turn/start": turn = crypto.randomUUID(); ok({ turn: { id: turn } }); note("turn/started", { turn: { id: turn } }); void act(thread, m.params.input[0].text, out); return
      case "turn/steer": steered.push(m.params.input[0].text); return ok({ turnId: turn })
      case "turn/interrupt": stop?.abort(); for (const [, r] of asks) r(false); asks.clear(); return ok({})
      case undefined: asks.get(m.id)?.(m.result?.decision === "accept"); asks.delete(m.id)
    }
  })
} else {
  let id = "", prompt = 0, asks = new Map<number, (yes: boolean) => void>(), n = 1000
  const update = (u: object) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: id, update: u } })
  const reply = (result: unknown) => send({ jsonrpc: "2.0", id: prompt, result })
  const out: Out = {
    part: () => {},
    text: (s) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: s } }), think: (s) => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: s } }),
    tool: (t, name, input) => update({ sessionUpdate: "tool_call", toolCallId: t, title: input.command ?? `${name} ${input.file_path ?? ""}`, kind: "execute", status: "pending" }),
    end: (t, ok, s) => update({ sessionUpdate: "tool_call_update", toolCallId: t, status: ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: s } }] }),
    permit: (what) => new Promise((r) => { const q = ++n; asks.set(q, r); send({ jsonrpc: "2.0", id: q, method: "session/request_permission", params: { sessionId: id, toolCall: { toolCallId: "p", title: what, kind: "execute" }, options: [{ optionId: "y", kind: "allow_once", name: "Yes" }, { optionId: "n", kind: "reject_once", name: "No" }] } }) }),
    done: () => reply({ stopReason: "end_turn" }), stopped: () => reply({ stopReason: "cancelled" }),
    fault: (kind) => kind === "refused" ? reply({ stopReason: "refusal" }) : send({ jsonrpc: "2.0", id: prompt, error: { code: -32603, message: WORDS[kind] ?? kind } })
  }
  const settings = () => ({ configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini Neon" }, { value: "gemini-4-hydrogen", name: "Gemini Hydrogen" }] }, { id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }] })
  await read((m) => {
    const ok = (result: unknown) => send({ jsonrpc: "2.0", id: m.id, result })
    switch (m.method) {
      case "initialize": return ok({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "fake", version: "9.9.9" } })
      case "session/new": case "session/load": { id = m.params.sessionId ?? crypto.randomUUID(); const s = m.params.mcpServers?.[0]; if (s) mcp = { url: s.url, headers: Object.fromEntries(s.headers.map((h: any) => [h.name, h.value])) }; return ok({ sessionId: id, ...settings() }) }
      case "session/set_config_option": return ok(settings())
      case "session/close": return ok({})
      case "session/prompt": prompt = m.id; void act(id, m.params.prompt[0].text, out); return
      case "session/cancel": stop?.abort(); for (const [, r] of asks) r(false); asks.clear(); return
      case undefined: asks.get(m.id)?.(m.result?.outcome?.optionId === "y"); asks.delete(m.id)
    }
  })
}
