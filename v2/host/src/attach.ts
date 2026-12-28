/**
 * MCP over standard input and output, for an agent that a person already uses.
 *
 * `claude mcp add smithers -- smithers-host --mcp` is all that it takes. This finds the host of the
 * computer and starts it when none runs, so there is no address and no token to copy, and a restart of
 * the host changes nothing for the agent. The folder that the agent works in is the space.
 */
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { childEnv } from "./agents/child.ts"
import type { Op } from "./ops.ts"
import { packed } from "./place.ts"
import { fields } from "./schema.ts"

/** The command that runs this program. */
export const program = (): string[] => packed ? [process.execPath] : [process.execPath, join(import.meta.dir, "main.ts")]
type Up = { url: string; token: string }

async function running(data: string): Promise<Up | undefined> {
  try {
    const { url } = JSON.parse(readFileSync(join(data, "host.json"), "utf8")) as { url: string }
    return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })).ok ? { url, token: readFileSync(join(data, "mcp-token"), "utf8").trim() } : undefined
  } catch { return undefined }
}
async function find(data: string): Promise<Up> {
  const up = await running(data)
  if (up) return up
  // It outlives this agent on purpose, like the one that the app starts.
  const [command, ...args] = [...program(), "--data", data]
  spawn(command!, args, { detached: true, stdio: "ignore", env: childEnv() }).unref()
  for (let i = 0; i < 200; i++) { await Bun.sleep(50); const up = await running(data); if (up) return up }
  throw new Error("Smithers did not start.")
}

/** One answer, from a plain reply or from the last event of a slow one. */
async function answer(r: Response): Promise<any> {
  if (!r.headers.get("content-type")?.includes("text/event-stream")) return r.status === 202 ? undefined : r.json()
  const data = (await r.text()).split("\n").filter((l) => l.startsWith("data: ")).at(-1)
  if (!data) throw new Error("Smithers ended before it answered. Ask it for its runs to see how the work goes.")
  return JSON.parse(data.slice(6))
}

export async function attach(data: string, folder: string, input: AsyncIterable<Uint8Array>, output: (line: string) => void): Promise<void> {
  let host: Promise<Up> | undefined, space: Promise<string | undefined> | undefined, takesSpace: Promise<Set<string>> | undefined
  const working = new Map<unknown, AbortController>()
  const send = async (m: object, signal?: AbortSignal): Promise<any> => {
    for (let tries = 0; ; tries++) {
      const { url, token } = await (host ??= find(data).catch((e) => { host = undefined; throw e }))
      try {
        return await answer(await fetch(`${url}/mcp`, { method: "POST", body: JSON.stringify(m), signal: signal ?? null, keepalive: false, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, timeout: false } as RequestInit))
      } catch (e) {
        // The host moved. Each call has its own connection, so a host that is gone always refuses it. Bun 1.4.4 renamed that error. Only a call that never arrived is sent again, because one that did may have worked.
        host = undefined; space = undefined
        if (tries > 0 || (e as { code?: string }).code?.match(/^(ConnectionRefused|ECONNREFUSED)$/) == null) throw e
      }
    }
  }
  const tool = async (name: string, args: object) => { const r = await send({ jsonrpc: "2.0", id: "smithers", method: "tools/call", params: { name, arguments: args } }); if (r.error || r.result.isError) throw new Error(r.error?.message ?? r.result.content[0].text); return r.result.structuredContent }
  /** The space of the agent's folder. A home folder is no project, and then the agent has to say which one. */
  const here = () => space ??= tool("space_open", { folder }).then((r) => r.space as string, () => undefined)
  const withSpace = () => takesSpace ??= send({ jsonrpc: "2.0", id: "smithers", method: "tools/list" }).then((r) => new Set<string>(r.result.tools.filter((t: any) => t.inputSchema.properties?.space).map((t: any) => t.name))).catch((e) => { takesSpace = undefined; throw e })

  const one = async (m: any): Promise<void> => {
    if (m?.method === "notifications/cancelled") return working.get(m.params?.requestId)?.abort()
    if (m?.id === undefined) return
    const stop = new AbortController()
    working.set(m.id, stop)
    try {
      const args = m.params?.arguments
      if (m.method === "tools/call" && args?.space === undefined && (await withSpace()).has(m.params.name)) { const s = await here(); if (s) m = { ...m, params: { ...m.params, arguments: { ...args, space: s } } } }
      const r = await send(m, stop.signal)
      if (r !== undefined && !stop.signal.aborted) output(JSON.stringify(r))
    } catch (e) { if (!stop.signal.aborted) output(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: (e as Error).message } })) } finally { working.delete(m.id) }
  }
  const decoder = new TextDecoder(), open = new Set<Promise<void>>()
  let rest = ""
  for await (const chunk of input) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n")
    rest = lines.pop()!
    for (const line of lines) {
      if (line.trim() === "") continue
      let m: unknown
      try { m = JSON.parse(line) } catch { output(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "That is not JSON." } })); continue }
      const p: Promise<void> = one(m).finally(() => open.delete(p)); open.add(p)
    }
  }
  // The agent left. Runs that it started go on.
  for (const s of working.values()) s.abort()
  await Promise.all(open)
}

export const attachOp: Op = {
  name: "attach", title: "Connect another agent", who: ["person", "talk"], reads: true, args: fields({}),
  about: "The commands that let Claude Code, Codex or any other MCP client start and watch work here. The person runs one of them once.",
  run: () => {
    const [command, ...args] = [...program(), "--mcp"], line = [command!, ...args].map((w) => /^[\w./:@%+=-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`).join(" ")
    return { claude: `claude mcp add --scope user smithers -- ${line}`, codex: `codex mcp add smithers -- ${line}`, other: { mcpServers: { smithers: { command: command!, args } } } }
  }
}
