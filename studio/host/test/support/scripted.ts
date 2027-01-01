/** A scripted model, a real repository and real protocol clients. Nothing here ships. */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TaskRow } from "../../src/domain.ts"
import { parseSettings, type Settings } from "../../src/settings.ts"
import { type ClientFrame, decodeHost, encodeClient, type HostFrame, packet, PacketReader, type Row } from "../../src/wire.ts"
import type { TextWorker, WorkerRoute } from "../../src/worker.ts"
import { marksOf, type Part, replyTo } from "./reply.ts"

const GIT_ENV = {
  PATH: "/usr/bin:/bin", HOME: "/var/empty", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid"
}
/** An independent reader and writer of the repository. It shares no code with the product. */
export const git = (cwd: string, ...args: readonly string[]): string =>
  execFileSync("/usr/bin/git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd()

export const SLUG = "export const slug = (text: string): string => text.toLowerCase()\n"
export const PRIVATE = "PRIVATE-NOTE-7f3a"

/** A repository in the middle of someone's day. It has staged, unstaged and untracked work. */
export function makeProject(): { root: string; project: string; base: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-app-")))
  const project = join(root, "orchard")
  mkdirSync(join(project, "src"), { recursive: true })
  git(project, "init", "--quiet", "--initial-branch=main")
  writeFileSync(join(project, "src/slug.ts"), SLUG)
  writeFileSync(join(project, "src/other.ts"), "export const other = 1\n")
  writeFileSync(join(project, "notes.txt"), `${PRIVATE}\n`)
  git(project, "add", "--all")
  git(project, "commit", "--quiet", "--message", "start")
  writeFileSync(join(project, "src/other.ts"), "export const other = 2\n")
  git(project, "add", "src/other.ts")
  writeFileSync(join(project, "src/slug.ts"), `${SLUG}// half finished\n`)
  writeFileSync(join(project, "scratch.txt"), "untracked\n")
  return { root, project, base: git(project, "rev-parse", "HEAD") }
}

/** Every working file plus the repository state that belongs to the person. */
export function fingerprint(project: string): Record<string, string> {
  const own = [".git/HEAD", ".git/config", ".git/index", ".git/refs/heads/main"]
  const files = readdirSync(project, { recursive: true, encoding: "utf8" })
    .filter((path) => path !== ".git" && !path.startsWith(".git/") && statSync(join(project, path)).isFile())
  return Object.fromEntries([...files, ...own].sort().map((path) => [path, readFileSync(join(project, path), "hex")]))
}

/** What a person would write to settings.json. */
export function rawSettings(project: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  const model = (id: string, role: string, kind: "claude-max" | "codex-chatgpt") => ({
    id, name: id, role, family: "scripted", model: `${id}-1`, effort: "high", account: "Fixture",
    client: kind === "claude-max"
      ? { kind, program: "/usr/bin/false", login: "fixture@example.invalid" }
      : { kind, program: "/usr/bin/false", profile: "/var/empty" },
    confirmed: kind === "claude-max"
      ? ["account-names-login", "plan-covers-use", "extra-usage-off", "single-profile"]
      : ["account-names-login", "plan-covers-use", "extra-usage-off", "profile-locked", "no-local-extensions", "no-auto-update"]
  })
  return {
    version: 1, author: { name: "Fixture Person", email: "person@example.invalid" },
    repositories: [{ id: "orchard", name: "Orchard", path: project, folders: ["src/"] }],
    models: [model("builder", "build", "claude-max"), model("second", "review", "codex-chatgpt")],
    checks: ["merge-markers"], reviewer: "second",
    agents: [{ id: "helper", name: "Helper", repository: "orchard", model: "builder", may: ["start", "stop", "propose"] }],
    ...changes
  }
}
export const makeSettings = (project: string, changes: Record<string, unknown> = {}): Settings =>
  parseSettings(rawSettings(project, changes))

function between(text: string, from: string, to: string): string {
  const start = text.indexOf(from) + from.length
  const end = text.indexOf(to, start)
  if (start < from.length || end === -1) throw new Error("the prompt lacks an expected part")
  return text.slice(start, end)
}

/** The lines that the earlier change of the task added to each file, as its diff in the prompt shows them. */
function earlierLines(prompt: string, brief: string): Map<string, string[]> {
  const at = prompt.indexOf("\nEARLIER CHANGE\n")
  if (at === -1) return new Map()
  const sections = between(prompt.slice(at), `BEGIN ${brief}\n`, `\nEND ${brief}`).split(/^diff --git /m).slice(1)
  return new Map(sections.map((section) => {
    const path = between(section, "\n+++ b/", "\n")
    const lines = section.slice(section.indexOf("\n@@ ")).split("\n")
    return [path, lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1))]
  }))
}

/**
 * Obeys lines such as `append src/slug.ts export const limit = 40`. Like a careful model it sends only what
 * the current files still lack, and it takes back an earlier line that the request no longer contains.
 */
export function build(prompt: string): string {
  const { brief } = marksOf(prompt)
  const request = between(prompt, `REQUEST\nBEGIN ${brief}\n`, `\nEND ${brief}`)
  const lines = request.split("\n").flatMap((line) => {
    const [, path = "", text = ""] = /^append (\S+) (.+)$/.exec(line) ?? []
    return path === "" ? [] : [{ path, text }]
  })
  const earlier = earlierLines(prompt, brief)
  const paths = new Set([...lines.map(({ path }) => path), ...earlier.keys()])
  return replyTo(prompt, [...paths].flatMap((path): Part[] => {
    const wanted = lines.filter((line) => line.path === path).map(({ text }) => text)
    const start = prompt.indexOf(`FILE ${JSON.stringify(path)}\n`)
    if (start === -1) return [{ path, kind: "create", content: wanted.map((text) => `${text}\n`).join("") }]
    const kept = between(prompt.slice(start), `BEGIN ${brief}\n`, `\nEND ${brief}`).split("\n")
    const missing = [...wanted]
    let taken = 0
    for (const text of earlier.get(path) ?? []) {
      const at = missing.indexOf(text)
      if (at !== -1) missing.splice(at, 1)
      else {
        kept.splice(kept.lastIndexOf(text), 1)
        taken += 1
      }
    }
    // Nobody can delete a file, so one that the earlier change created stays when nothing else would be left of it.
    if (missing.length === 0 && (taken === 0 || kept.join("") === "")) return []
    return [{ path, kind: "replace", content: kept.join("\n") + missing.map((text) => `${text}\n`).join("") }]
  }), "I added the lines that you asked for to `src/slug.ts`.")
}

export function judge(prompt: string): string {
  const candidate = /^verdict passed ([0-9a-f]{64})$/m.exec(prompt)?.[1] ?? ""
  return `I read the diff and found nothing that has to be fixed.\nverdict passed ${candidate}`
}

export type Reply = (prompt: string, signal: AbortSignal) => string | Promise<string>
export interface Scripted extends TextWorker {
  readonly prompts: string[]
  reply: Reply
  inspect: TextWorker["inspect"]
}
export function scripted(route: WorkerRoute, reply: Reply): Scripted {
  const self: Scripted = {
    route, reply, prompts: [],
    inspect: async () => {},
    answer: async (prompt, signal, admitted) => {
      await admitted()
      self.prompts.push(prompt)
      return { model: route.model, effort: route.effort, text: await self.reply(prompt, signal) }
    }
  }
  return self
}

/** Follows the protocol the way a real client does, including complete snapshots and acknowledgements. */
export class Peer {
  rows = new Map<string, Row>()
  readonly replies = new Map<string, HostFrame>()
  welcome: HostFrame | undefined
  closed = false
  #pages: Row[][] = []
  #cursor = ""
  #request = 0
  #waiting = new Set<() => void>()
  readonly #send: (text: string) => void
  readonly #end: () => void

  private constructor(readonly name: string, send: (text: string) => void, end: () => void) {
    this.#send = send
    this.#end = end
  }

  static async native(socket: string, token: string, name = "native"): Promise<Peer> {
    const stream = connect(socket)
    const peer = new Peer(name, (text) => stream.write(packet("json", text)), () => stream.destroy())
    const reader = new PacketReader()
    stream.on("data", (chunk: Buffer) => {
      reader.push(chunk, ({ body }) => peer.#take(decodeHost(body)))
    })
    stream.on("close", () => peer.#over())
    stream.on("error", () => peer.#over())
    await new Promise<void>((done) => stream.once("connect", done))
    return peer.#greet(token)
  }

  static async web(url: string, token: string, name = "web"): Promise<Peer> {
    const socket = new WebSocket(`${url.replace("http", "ws")}/ws`, { headers: { origin: url } } as never)
    const peer = new Peer(name, (text) => socket.send(text), () => socket.close())
    socket.onmessage = ({ data }) => peer.#take(decodeHost(String(data)))
    socket.onclose = () => peer.#over()
    await new Promise<void>((done, fail) => {
      socket.onopen = () => done()
      socket.onerror = () => fail(new Error("the socket did not open"))
    })
    return peer.#greet(token)
  }

  async #greet(token: string): Promise<Peer> {
    this.send({ t: "hello", proto: 1, build: "test", client: this.name, token })
    await this.until(() => this.closed || this.#cursor !== "")
    return this
  }
  #over(): void {
    this.closed = true
    this.#wake()
  }
  #wake(): void {
    for (const check of [...this.#waiting]) check()
  }
  #take(frame: HostFrame): void {
    if (frame.t === "welcome") this.welcome = frame
    if (frame.t === "snapshot") {
      this.#pages[frame.part] = frame.rows
      if (frame.part === frame.parts - 1) {
        this.rows = new Map(this.#pages.flat().map((row) => [`${row.table}/${row.id}`, row]))
        this.#pages = []
        this.#hold(frame.cursor)
      }
    }
    if (frame.t === "delta") {
      if (frame.from !== this.#cursor) throw new Error("a delta does not continue the view")
      for (const { id, rev, row, table } of frame.changes) {
        const key = `${table}/${id}`
        if ((this.rows.get(key)?.rev ?? 0) > rev) throw new Error("a row went back")
        if (row === null) this.rows.delete(key)
        else this.rows.set(key, { table, id, rev, row })
      }
      this.#hold(frame.to)
    }
    if ("req" in frame) this.replies.set(frame.req, frame)
    this.#wake()
  }
  #hold(cursor: string): void {
    this.#cursor = cursor
    this.send({ t: "ack", cursor })
  }

  send(frame: ClientFrame): void {
    this.#send(encodeClient(frame))
  }
  close(): void {
    this.#end()
  }
  until(holds: () => boolean, limitMs = 20_000): Promise<void> {
    return new Promise((done, fail) => {
      // The condition may also depend on something that sends no frame, such as a scripted model.
      const poll = setInterval(() => check(), 10)
      const timer = setTimeout(() => {
        clearInterval(poll)
        this.#waiting.delete(check)
        fail(new Error(`${this.name} waited too long. Tasks are ${JSON.stringify(this.tasks().map(({ phase, problem, note }) => ({ phase, problem, note })))}`))
      }, limitMs)
      const check = (): void => {
        if (!holds()) return
        clearTimeout(timer)
        clearInterval(poll)
        this.#waiting.delete(check)
        done()
      }
      this.#waiting.add(check)
      check()
    })
  }
  row(table: string, id: string): Record<string, unknown> | undefined {
    return this.rows.get(`${table}/${id}`)?.row
  }
  tasks(): TaskRow[] {
    return [...this.rows.values()].filter(({ table }) => table === "task").map(({ row }) => row as unknown as TaskRow)
  }
  task(id: string): TaskRow {
    const found = this.tasks().find((task) => task.id === id)
    if (found === undefined) throw new Error("the task is not listed")
    return found
  }
  async ask(frame: Record<string, unknown>): Promise<HostFrame> {
    const req = `${this.name}-${++this.#request}-${Math.random().toString(36).slice(2)}`
    const name = String(frame.req ?? req)
    // A repeated request waits for its own answer, not for the one before.
    this.replies.delete(name)
    this.send({ req, ...frame } as unknown as ClientFrame)
    await this.until(() => this.replies.has(name) || this.closed)
    const reply = this.replies.get(name)
    if (reply === undefined) throw new Error("the connection closed before the reply")
    return reply
  }
  async start(text: string, base: string): Promise<string> {
    const reply = await this.ask({
      t: "submit", tag: "task.start", payload: { text, repo: "orchard", base, route: "builder", branch: "smithers/auto" }
    })
    if (reply.t !== "accepted") throw new Error(`refused ${JSON.stringify(reply)}`)
    return reply.run
  }
  async blob(digest: string): Promise<string> {
    const parts: Buffer[] = []
    for (let offset = 0;;) {
      const reply = await this.ask({ t: "blob", digest, offset, length: 65_536 })
      if (reply.t !== "blobPart") throw new Error(`refused ${JSON.stringify(reply)}`)
      const bytes = Buffer.from(reply.bytes, "base64")
      parts.push(bytes)
      offset += bytes.length
      if (reply.last) return Buffer.concat(parts).toString()
    }
  }
  /**
   * Presses the decision that the task shows, after the pause that the host requires. The host counts the
   * pause from when it reads the acknowledgement, and it refuses a press on a view that has just moved.
   * Both happen on a busy computer. A person who is told so presses again.
   */
  async press(frame: { readonly req?: string; readonly decision: string; readonly subject: string }): Promise<HostFrame> {
    for (let tries = 0;; tries++) {
      await Bun.sleep(450)
      const reply = await this.ask({ t: "press", ...frame })
      if (tries === 20 || reply.t !== "refused" || !["too_soon", "stale_subject"].includes(reply.code)) return reply
    }
  }
  /** Opens the decision and presses it. */
  async approve(id: string): Promise<HostFrame> {
    const { branch, candidate, revision } = this.task(id)
    const opened = await this.ask({
      t: "submit", tag: "task.propose", payload: { candidate: candidate?.digest ?? "", branch }, expect: { task: id, revision }
    })
    if (opened.t !== "accepted") return opened
    await this.until(() => this.task(id).decision !== null)
    const { decision } = this.task(id)
    return this.press({ decision: decision?.id ?? "", subject: decision?.subject ?? "" })
  }
}
