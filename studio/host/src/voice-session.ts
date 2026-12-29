/**
 * Temporary access for one ChatGPT voice conversation. A person opens it for one repository, one commit and
 * one model. It ends after an hour, on request, with this host, or as soon as one of the three changes.
 *
 *   const voice = await openVoice({ control, socket, now, monitor, refresh, problem, frame, view })
 *   workspace.onCommit(voice.check)
 *   await voice.close()
 *
 * Two sockets in the private `run` folder, which only this user can open
 * - `voice.ctl`  takes one command as a line of JSON and answers with one line. The command line uses it.
 *                ["status"]   ["open", repository, model, base]   ["close"]
 * - `voice.sock` carries MCP for ChatGPT and nothing else. See attachment.ts.
 *
 * They are separate because ChatGPT chooses every byte that reaches `voice.sock`. No such byte can open,
 * extend or widen access. The grant lives only in the memory of this host, so no file can bring it back.
 * CHATGPT.md explains the use.
 */
import { randomUUID } from "node:crypto"
import { chmodSync, lstatSync, unlinkSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { openAttachment, type Permission, type PublicView, scopedTasks } from "./attachment.ts"
import type { FrameClient } from "./catalog.ts"
import type { Monitor } from "./monitor.ts"

/** Neither name is longer than `native.sock`, so a folder whose path fits that socket also fits these. */
export const VOICE_CONTROL = "voice.ctl"
export const VOICE_SOCKET = "voice.sock"
/** Recorded as the one who acted. It never equals the person or an agent from settings. */
export const VOICE_ACTOR = "voice"
export const VOICE_MS = 60 * 60_000
/** One control connection may take this long. The caller gives up after the same time. */
export const CONTROL_MS = 20_000
export const MAX_CONTROL_BYTES = 1_024
/** Shorter than CONTROL_MS, so a slow repository still gets an answer. */
const REFRESH_MS = 15_000
const MAX_CONNECTIONS = 4
/** In addition to status and wait. It cannot read task text, change a scope or ask for a branch. */
const MAY: readonly Permission[] = ["start", "followup", "stop"]
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** The only sentences that a caller ever gets. None of them repeats an argument. */
export const VOICE_PROBLEMS = {
  invalid: "Name a repository, a model and the full base commit exactly as Studio lists them.",
  repository_unavailable: "That repository is not ready in Studio.",
  head_moved: "That is not the current commit of the repository. Look again before you open voice access.",
  model_unavailable: "That model is not ready in Studio.",
  already_open: "Voice access is already open. Close it before you open it again.",
  unavailable: "Studio did not confirm this. Check voice-status before you try again.",
  unsupported: "The running host does not offer voice access. Stop it and start it again.",
  not_open: "Voice access is not open. Open it in Studio first.",
  ended: "Voice access has ended. Open it in Studio again."
} as const
export type VoiceProblem = keyof typeof VOICE_PROBLEMS

export class VoiceError extends Error {
  override readonly name = "VoiceError"
  constructor(code: VoiceProblem) {
    super(VOICE_PROBLEMS[code])
  }
}

export interface VoiceScope {
  /** The ids from settings. `model` is what the protocol calls a route. */
  readonly repository: string
  readonly model: string
  readonly base: string
}
export type VoiceState =
  | (VoiceScope & { readonly active: true; readonly expiresAt: number })
  | { readonly active: false; readonly repository: null; readonly model: null; readonly base: null; readonly expiresAt: null }
export type VoiceReply = { readonly ok: true; readonly state: VoiceState } | { readonly ok: false; readonly code: VoiceProblem }

export interface VoiceOptions {
  /** Absolute paths in a folder that only this user can open. Nothing may exist there. */
  readonly control: string
  readonly socket: string
  readonly now: () => number
  readonly monitor: Pick<Monitor, "fault" | "record">
  /** Reads the current commit of every repository again. */
  readonly refresh: () => Promise<void>
  /** Why this scope cannot be used at this moment, or null. It is asked again before every use. */
  readonly problem: (scope: VoiceScope) => VoiceProblem | null
  /** A client that acts as VOICE_ACTOR and has no way to press. */
  readonly frame: (grant: string) => FrameClient
  readonly view: () => PublicView
  /** Tests use a shorter one and the product never does. */
  readonly lifetimeMs?: number
}

export interface Voice {
  /** Ends access that no longer holds. Call it after every change, so an idle connection ends too. */
  readonly check: () => void
  /** Ends access, drops every connection and removes both sockets. */
  readonly close: () => Promise<void>
}

interface Session {
  readonly id: string
  readonly scope: VoiceScope
  readonly expiresAt: number
  readonly revoked: AbortController
  readonly timer: ReturnType<typeof setTimeout>
}

const refuse = (code: VoiceProblem): VoiceReply => ({ ok: false, code })

/** The words of a command, or none when the line is anything else. */
function read(line: string): readonly string[] {
  try {
    const words: unknown = JSON.parse(line)
    return Array.isArray(words) && words.every((word) => typeof word === "string") ? words : []
  } catch {
    return []
  }
}

/** False when the work failed or took too long. */
function finishes(work: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => resolve(false), ms)
  work.then(() => resolve(true), () => resolve(false))
  return promise.finally(() => clearTimeout(timer))
}

async function listen(path: string, accept: (peer: Socket) => void): Promise<Server> {
  const server = createServer((peer) => {
    peer.on("error", () => {}) // A close event always follows.
    accept(peer)
  })
  server.maxConnections = MAX_CONNECTIONS
  await new Promise<void>((done, fail) => {
    server.once("error", fail)
    server.listen(path, done)
  })
  chmodSync(path, 0o600)
  return server
}

/** Resolves once both sockets accept connections. Access starts closed. */
export async function openVoice(options: VoiceOptions): Promise<Voice> {
  const { monitor, now, problem } = options
  const lifetime = options.lifetimeMs ?? VOICE_MS
  const connected = new Set<Promise<unknown>>()
  const servers: Server[] = []
  let session: Session | null = null
  let closes = 0
  let closed = false

  function end(code: string): void {
    if (session === null) return
    const { revoked, timer } = session
    session = null
    clearTimeout(timer)
    revoked.abort()
    monitor.record("voice.ended", { code })
  }

  /** The grant if all of it still holds. Otherwise it ends for good, even if the change is undone later. */
  function current(): Session | null {
    if (session === null) return null
    const lapse = now() < session.expiresAt ? problem(session.scope) : "expired"
    if (lapse !== null) end(lapse)
    return session
  }

  function state(): VoiceState {
    const found = current()
    return found === null
      ? { active: false, repository: null, model: null, base: null, expiresAt: null }
      : { active: true, ...found.scope, expiresAt: found.expiresAt }
  }

  async function open(peer: Socket, scope: VoiceScope): Promise<VoiceReply> {
    if (!ID.test(scope.repository) || !ID.test(scope.model) || !COMMIT.test(scope.base)) return refuse("invalid")
    if (current() !== null) return refuse("already_open")
    const before = closes
    // The person chose this commit on a screen that can be old.
    const isFresh = await finishes(options.refresh(), REFRESH_MS)
    // A close in the meantime wins, and nobody would learn of access whose caller has left.
    if (!isFresh || closed || closes !== before || peer.destroyed) return refuse("unavailable")
    if (current() !== null) return refuse("already_open")
    const found = problem(scope)
    if (found !== null) return refuse(found)
    session = {
      id: `voice-${randomUUID()}`, scope, expiresAt: now() + lifetime, revoked: new AbortController(),
      timer: setTimeout(() => end("expired"), lifetime)
    }
    monitor.record("voice.opened")
    return { ok: true, state: state() }
  }

  async function answer(peer: Socket, line: string): Promise<VoiceReply> {
    const [action, ...words] = read(line)
    const [repository = "", model = "", base = ""] = words
    if (action === "open" && words.length === 3) return open(peer, { repository, model, base })
    if (words.length > 0 || (action !== "status" && action !== "close")) return refuse("invalid")
    if (action === "close") {
      closes += 1
      end("closed")
    }
    return { ok: true, state: state() }
  }

  /** One command per connection. The one timer covers a silent caller, a slow answer and one that never leaves. */
  function command(peer: Socket): void {
    let line = ""
    let asked = false
    const timer = setTimeout(() => peer.destroy(), CONTROL_MS)
    peer.on("close", () => clearTimeout(timer))
    peer.on("data", (chunk: Buffer) => {
      line += chunk.toString("latin1")
      if (asked || line.length > MAX_CONTROL_BYTES) return void peer.destroy()
      if (!line.endsWith("\n")) return
      asked = true
      answer(peer, line).then((reply) => void peer.end(`${JSON.stringify(reply)}\n`), () => void peer.destroy())
    })
  }

  function attach(peer: Socket): void {
    const granted = current()
    if (granted === null) return void peer.destroy()
    const { expiresAt, id, revoked, scope: { base, model, repository } } = granted
    const scope = { repo: repository, base, route: model }
    // Asked on every call, because a commit can move between two looks at the repository.
    const holds = (): boolean => current() === granted
    const client = options.frame(id)
    const tasks = scopedTasks(options.view, scope)
    const attachment = openAttachment({
      grant: { id, caller: VOICE_ACTOR, ...scope, may: MAY, expiresAt },
      client: {
        submit: async (frame) => holds() ? client.submit(frame)
          : { t: "refused", req: frame.req, code: "forbidden", detail: VOICE_PROBLEMS.ended }
      },
      tasks: () => (holds() ? tasks() : []),
      signal: revoked.signal, now,
      onFault: (where) => monitor.fault(where, "voice")
    })
    monitor.record("voice.connected")
    const served = attachment.serve(peer, peer).then((code) => monitor.record("voice.disconnected", { code }))
    const forget = (): void => void connected.delete(served)
    connected.add(served)
    served.then(forget, forget)
  }

  async function close(): Promise<void> {
    closed = true
    end("host_stopped")
    for (const server of servers) server.close()
    await Promise.allSettled([...connected])
    for (const path of [options.control, options.socket]) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() === true) unlinkSync(path)
    }
  }

  try {
    servers.push(await listen(options.socket, attach))
    servers.push(await listen(options.control, command))
  } catch (error) {
    await close()
    throw error
  }
  return { check: () => void current(), close }
}
