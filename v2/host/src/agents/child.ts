/**
 * Child programs that the host owns.
 *
 * Each child leads its own process group, so stopping it also stops what it started. The host writes
 * down who each child is. When the host itself was killed, the next one uses that list to end the
 * agents that still run, because two agents must never write to one folder.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const HOME = homedir()
/** An app that starts from the Dock gets a bare PATH. These are the folders where agent programs live. */
const BINS = [`${HOME}/.local/bin`, `${HOME}/.bun/bin`, `${HOME}/.npm-global/bin`, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
/** Marks of an agent that runs the host. A child that sees them behaves as a nested agent. */
const NESTED = /^(CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN$|USE_)|CODEX_(?!HOME$|API_KEY$)|SMITHERS_HOST_|GIT_(DIR|WORK_TREE|INDEX_FILE)$)/

export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !NESTED.test(k)) env[k] = v
  env.PATH = [...new Set([...(env.PATH ?? "").split(":").filter(Boolean), ...BINS])].join(":")
  return { ...env, ...extra }
}
export const which = (name: string): string | null => Bun.which(name, { PATH: childEnv().PATH! })

let list: string | undefined
/** Empty when it is not known, as in a container without `ps`. */
const startOf = (pid: number): string => { try { return Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)]).stdout.toString().trim() } catch { return "" } }

/** Ends the children of a host that was killed, then keeps the list for this one. Returns how many it ended. */
export function adopt(folder: string): number {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  let ended = 0
  for (const name of readdirSync(folder)) {
    const pid = Number(name), file = join(folder, name)
    // A process number is used again after a while. The start time shows whether it is still ours.
    if (Number.isSafeInteger(pid) && pid > 1 && startOf(pid) === readFileSync(file, "utf8") && kill(pid, "SIGKILL")) ended++
    rmSync(file, { force: true })
  }
  list = folder
  return ended
}
function kill(pid: number, signal: NodeJS.Signals): boolean {
  try { process.kill(-pid, signal); return true } catch { return false }
}

export type Exit = { code: number | null; signal: string | null; error: string }
export class Child {
  readonly exited: Promise<Exit>
  #process: Bun.Subprocess<"pipe", "pipe", "pipe">
  #error = ""
  #over = false

  constructor(command: string[], options: { cwd: string; env?: Record<string, string>; out: (bytes: Uint8Array) => void }) {
    const p = this.#process = Bun.spawn(command, {
      cwd: options.cwd, env: options.env ?? childEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true
    })
    const file = list === undefined ? undefined : join(list, String(p.pid))
    if (file !== undefined) {
      const start = startOf(p.pid)
      if (start !== "") writeFileSync(file, start, { mode: 0o600 })
    }
    const error = new TextDecoder()
    const reading = Promise.all([
      (async () => { for await (const bytes of p.stdout) options.out(bytes) })(),
      (async () => { for await (const bytes of p.stderr) this.#error = (this.#error + error.decode(bytes, { stream: true })).slice(-8192) })()
    ]).catch(() => undefined)
    this.exited = p.exited.then(async () => {
      this.#over = true
      kill(p.pid, "SIGTERM")
      // Something that the child started can hold the pipe open. Its output is not worth a wait.
      await Promise.race([reading, Bun.sleep(500)])
      if (file !== undefined) rmSync(file, { force: true })
      return { code: p.exitCode, signal: p.signalCode, error: this.#error.trim() }
    })
  }
  get alive(): boolean { return !this.#over }
  get pid(): number { return this.#process.pid }
  write(s: string): boolean {
    if (this.#over) return false
    try { this.#process.stdin.write(s); this.#process.stdin.flush(); return true } catch { return false }
  }
  endInput(): void { try { this.#process.stdin.end() } catch { /* it is closed already */ } }
  /** Asks the whole group to stop, and makes it stop after a second. */
  stop(): void {
    if (this.#over) return
    kill(this.pid, "SIGTERM")
    setTimeout(() => { if (!this.#over) kill(this.pid, "SIGKILL") }, 1000).unref()
  }
}

/** Splits bytes into JSON values, one for each line. A line that is not JSON goes to `odd`. */
export function jsonLines(on: (value: any) => void, odd: (line: string) => void = () => {}): (bytes: Uint8Array) => void {
  const decoder = new TextDecoder()
  let rest = ""
  return (bytes) => {
    rest += decoder.decode(bytes, { stream: true })
    let end: number, from = 0
    while ((end = rest.indexOf("\n", from)) >= 0) {
      const line = rest.slice(from, end).trim()
      from = end + 1
      if (line === "") continue
      let value: unknown
      try { value = JSON.parse(line) } catch { odd(line); continue }
      on(value)
    }
    rest = rest.slice(from)
  }
}

/** JSON-RPC 2.0 over one line for each message. Codex and every ACP agent speak it. */
export class Rpc {
  readonly child: Child
  #id = 0
  readonly #waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  #last = ""

  constructor(command: string[], options: {
    cwd: string; env?: Record<string, string>; version?: boolean
    note: (method: string, params: any) => void
    /** Answers a request from the agent. A throw becomes an error reply. */
    ask: (method: string, params: any) => Promise<unknown>
  }) {
    this.child = new Child(command, {
      cwd: options.cwd, ...(options.env ? { env: options.env } : {}),
      out: jsonLines((m) => {
        if (m?.method !== undefined && m.id !== undefined) {
          options.ask(m.method, m.params).then(
            (result) => this.#send({ id: m.id, result }),
            (error) => this.#send({ id: m.id, error: { code: error instanceof RpcError ? error.code : -32603, message: String(error?.message ?? error) } }))
        } else if (m?.method !== undefined) options.note(m.method, m.params)
        else if (typeof m?.id === "number") {
          const w = this.#waiting.get(m.id)
          this.#waiting.delete(m.id)
          m.error ? w?.reject(new RpcError(m.error.code, m.error.message ?? "error", m.error.data)) : w?.resolve(m.result)
        }
      }, (line) => { this.#last = line })
    })
    this.#extra = options.version === false ? {} : { jsonrpc: "2.0" }
    this.child.exited.then((exit) => {
      const why = new Error(exit.error || this.#last || `the program ended with ${exit.signal ?? `code ${exit.code}`}`)
      for (const w of this.#waiting.values()) w.reject(why)
      this.#waiting.clear()
    })
  }
  readonly #extra: object
  #send(m: object): boolean { return this.child.write(JSON.stringify({ ...this.#extra, ...m }) + "\n") }
  call<T = any>(method: string, params: unknown, ms = 60_000): Promise<T> {
    const id = ++this.#id
    return new Promise<T>((resolve, reject) => {
      const timer = ms > 0 ? setTimeout(() => { this.#waiting.delete(id); reject(new Error(`${method} timed out`)) }, ms) : undefined
      this.#waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } })
      if (!this.#send({ id, method, params })) { this.#waiting.delete(id); clearTimeout(timer); reject(new Error(this.#last || "the program is not running")) }
    })
  }
  note(method: string, params?: unknown): void { this.#send(params === undefined ? { method } : { method, params }) }
}
export class RpcError extends Error {
  constructor(readonly code: number, text: string, readonly data?: unknown) { super(text) }
}

/** Runs a short program to its end. */
export async function run(command: string[], options: { cwd?: string; env?: Record<string, string>; ms?: number; input?: string } = {}): Promise<{ code: number; out: string; error: string }> {
  const p = Bun.spawn(command, { cwd: options.cwd ?? HOME, env: options.env ?? childEnv(), stdin: options.input === undefined ? "ignore" : new Blob([options.input]), stdout: "pipe", stderr: "pipe", ...(options.ms ? { timeout: options.ms } : {}) })
  const [out, error, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out, error }
}
export const exists = existsSync
