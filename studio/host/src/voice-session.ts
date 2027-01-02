/**
 * Temporary access for one ChatGPT voice conversation. A person opens it for one repository, one commit and
 * one model. It ends after the time that the person chose, an hour at most. It ends earlier on request, with this
 * host, or as soon as one of the three changes. This host cannot tell when a conversation is over, so that ends
 * nothing.
 * The person can put one task there in focus. Then no other task is in reach and none can be started. Access
 * follows that task through later revisions and ends when the task moves to another model. Only a focus lets
 * ChatGPT suggest a view of the task, which changes nothing until the person uses it, and tells it how many files
 * the current change touches, or an earlier one while the current revision has none.
 *
 *   const voice = await openVoice({ control, socket, now, monitor, refresh, problem, frame, view })
 *   workspace.onCommit(voice.check)
 *   await voice.close()
 *
 * Two sockets in the private `run` folder, which only this user can open
 * - `voice.ctl`  takes one command as a line of JSON and answers with one line. The command line uses it.
 *                ["status"]   ["open", repository, model, base]   ["close"]
 *                ["focus", repository, model, base, task, revision]
 *                `base` may end in a time such as `+15m`, from 1 to 60 minutes. Without one it is the whole hour.
 *                ["inspect"] answers like ["status"] and adds `statusChecked` while access is open
 *                ["preview-cloud", task, revision, confirmation, expiresAt] answers like ["status"] and adds
 *                `preview`, which holds one saved Cloud exit code and a ticket for it. It shares nothing.
 *                `expiresAt` is the end of the access that the person looked at, as text.
 *                ["share-cloud", task, revision, confirmation, expiresAt, ticket] lets the open focus read that
 *                exit code and answers like ["status"]. Two grants can end at the same millisecond, so
 *                `expiresAt` alone does not name one. The ticket does. It is a digest of the grant, the change,
 *                the confirmation and the code, so only what the person saw on this very access is shared.
 *                Neither command opens, extends or widens access. See cloud-check.ts.
 * - `voice.sock` carries MCP for ChatGPT and nothing else. See attachment.ts.
 *
 * They are separate because ChatGPT chooses every byte that reaches `voice.sock`. No such byte can open,
 * extend or widen access. The grant lives only in the memory of this host, so no file can bring it back.
 * CHATGPT.md explains the use.
 *
 * `statusChecked` is true once this host answered a `task__status` call through the access that is open now. It
 * does not tell who called, whether the answer arrived or whether anybody is still connected.
 */
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, lstatSync, unlinkSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { type AttachmentOptions, isCloudExit, openAttachment, type Permission, scopedTasks } from "./attachment.ts"
import type { FrameClient } from "./catalog.ts"
import { isCommand, type TaskRow } from "./domain.ts"
import type { Monitor } from "./monitor.ts"
import type { Row, Subject } from "./wire.ts"

/** Neither name is longer than `native.sock`, so a folder whose path fits that socket also fits these. */
export const VOICE_CONTROL = "voice.ctl"
export const VOICE_SOCKET = "voice.sock"
/** Recorded as the one who acted. It never equals the person or an agent from settings. */
export const VOICE_ACTOR = "voice"
/** The longest that access lasts, and how long it lasts if nobody names a shorter time. */
export const VOICE_MS = 60 * 60_000
/** One control connection may take this long. The caller gives up after the same time. */
export const CONTROL_MS = 20_000
export const MAX_CONTROL_BYTES = 1_024
/** Shorter than CONTROL_MS, so a slow repository or model check still gets an answer. */
const REFRESH_MS = 15_000
const MAX_CONNECTIONS = 4
/** In addition to status and wait. It cannot read task text, change a scope or ask for a branch. */
const MAY_IN_FOCUS: readonly Permission[] = ["followup", "queue", "unqueue", "stop"]
const MAY: readonly Permission[] = ["start", ...MAY_IN_FOCUS]
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const DECIMAL = /^[1-9][0-9]*$/
const DIGEST = /^[0-9a-f]{64}$/
/**
 * A commit and the minutes that the person chose. They share one word because a host from before this refuses such
 * a commit. It would never open a whole hour for somebody who asked for less.
 */
const TIMED = /^([0-9a-f]+)\+([1-9]|[1-5][0-9]|60)m$/

/** The only sentences that a caller ever gets. None of them repeats an argument. */
export const VOICE_PROBLEMS = {
  invalid: "Name a repository, a model and the full base commit exactly as Studio lists them.",
  repository_unavailable: "That repository is not ready in Studio.",
  head_moved: "That is not the current commit of the repository. Look again before you open voice access.",
  model_unavailable: "That model is not ready in Studio.",
  invalid_task: "Name the task and its current revision exactly as Studio lists them.",
  task_unavailable: "That task is not available on this repository, commit and model.",
  task_changed: "That task changed. Look at it again before you open voice access.",
  already_open: "Voice access is already open. Close it before you open it again.",
  unavailable: "Studio did not confirm this. Check voice-status before you try again.",
  unsupported: "The running host does not offer voice access. Stop it and start it again.",
  not_inspectable: "The running host is too old for voice-inspect. Use voice-status, or stop the host and start it again.",
  cloud_unavailable: "That Cloud result cannot be shared. Nothing new was shared. It needs voice-focus open on exactly this task and its current revision, with the same expiresAt that you looked at, and a usable saved result of this exact change. Sharing also needs the ticket of a new voice-preview-cloud.",
  not_open: "Voice access is not open. Open it in Studio first.",
  ended: "Voice access has ended. Open it in Studio again."
} as const
export type VoiceProblem = keyof typeof VOICE_PROBLEMS

export class VoiceError extends Error {
  override readonly name = "VoiceError"
  readonly code: VoiceProblem
  constructor(code: VoiceProblem) {
    super(VOICE_PROBLEMS[code])
    this.code = code
  }
}

export interface VoiceScope {
  /** The ids from settings. `model` is what the protocol calls a route. */
  readonly repository: string
  readonly model: string
  readonly base: string
  /** The only task in reach, at the revision that the person saw. Without it every task of the scope is. */
  readonly focus?: Subject
}
export type VoiceState =
  | (VoiceScope & {
    readonly active: true; readonly expiresAt: number
    /** Always there in the answer to `inspect` and never in any other. */
    readonly statusChecked?: boolean
  })
  | {
    readonly active: false; readonly repository: null; readonly model: null; readonly base: null
    readonly focus?: undefined; readonly expiresAt: null; readonly statusChecked?: undefined
  }
/** What the person sees before they share a Cloud result. Only `preview-cloud` answers with it, never an attachment. */
export interface CloudPreview {
  /** Shares exactly this code on exactly this access. Nothing stores it. */
  readonly ticket: string
  readonly code: number
}
export type VoiceReply =
  | { readonly ok: true; readonly state: VoiceState; readonly preview?: CloudPreview }
  | { readonly ok: false; readonly code: VoiceProblem }

export interface VoiceOptions {
  /** Absolute paths in a folder that only this user can open. Nothing may exist there. */
  readonly control: string
  readonly socket: string
  readonly now: () => number
  readonly monitor: Pick<Monitor, "fault" | "record">
  /** Waits for the first check of this model if it still runs. Then reads the current commit of every repository again. */
  readonly refresh: (scope: VoiceScope) => Promise<void>
  /** Why the repository, commit or model cannot be used at this moment, or null. Asked again before every use. */
  readonly problem: (scope: VoiceScope) => VoiceProblem | null
  /** A client that acts as VOICE_ACTOR and has no way to press. */
  readonly frame: (grant: string) => FrameClient
  readonly view: () => { readonly rows: readonly Row[] }
  /** All three are handed to every attachment as they are. Only one with a focus ever asks the last two. */
  readonly limits?: AttachmentOptions["limits"]
  readonly fileCounts?: AttachmentOptions["fileCounts"]
  readonly priorChange?: AttachmentOptions["priorChange"]
  /** Also handed on as it is, for both kinds of access. It lets ChatGPT tell what became of a queued message. */
  readonly receipts?: AttachmentOptions["receipts"]
  /** Handed on in the same way. It lets ChatGPT tell the person that a task is paused and waits for their retry. */
  readonly cloudPaused?: AttachmentOptions["cloudPaused"]
  /**
   * The saved exit code of a manual Cloud command if it belongs to exactly the change of this row, or null. Asked when the
   * person previews or shares it and again for every status that shows it. Without it, nothing can be shared.
   */
  readonly cloudExit?: (row: TaskRow, confirmation: string) => number | null
  /** Tests use a shorter one and the product never does. */
  readonly lifetimeMs?: number
}

export interface Voice {
  /** Ends access that no longer holds. Call it after every change, so an idle connection ends too. */
  readonly check: () => void
  /** Ends access, drops every connection and removes both sockets. */
  readonly close: () => Promise<void>
}

/** The one Cloud result that the person shares. It never enters a scope, and only its code ever leaves this host. */
interface CloudShare {
  readonly confirmation: string
  /** From `sealOf`. The share holds for this exact change alone. */
  readonly sealed: string
  /** The code that the person saw in the preview. A status shows this one or none. */
  readonly code: number
}

interface Session {
  readonly id: string
  readonly scope: VoiceScope
  readonly expiresAt: number
  readonly revoked: AbortController
  readonly timer: ReturnType<typeof setTimeout>
  /** Belongs to this grant alone, so a late call on an old connection never marks a newer grant. */
  statusChecked: boolean
  /** Null until the person shares one, and again for good once the change in focus is another one. */
  cloud: CloudShare | null
}

/** One fresh read of a saved Cloud result on the grant that is open. The read alone shares nothing. */
interface CloudLook {
  readonly granted: Session
  readonly cloud: CloudShare
  readonly ticket: string
  /** The usual answer, from after the read. */
  readonly state: VoiceState
}

const refuse = (code: VoiceProblem): VoiceReply => ({ ok: false, code })

/** Names the exact sealed change of a task, or null while there is none. */
function sealOf(row: TaskRow | undefined): string | null {
  if (row === undefined) return null
  const { candidate, id, plan: { base, repo }, revision } = row
  return candidate === null ? null : JSON.stringify([repo, id, revision, base, candidate.digest, candidate.tree])
}

/**
 * Names one result on one grant. The end of a grant cannot do that, because two of them can end at the same millisecond.
 * The id of a grant is random and no answer holds it, so only a preview on that grant tells its ticket.
 */
function ticketOf({ expiresAt, id }: Session, { code, confirmation, sealed }: CloudShare): string {
  const named = JSON.stringify(["cloud-preview-v1", id, expiresAt, sealed, confirmation, code])
  return createHash("sha256").update(named).digest("hex")
}

/** The words of a command, or none when the line is anything else. */
function read(line: string): readonly string[] {
  try {
    const words: unknown = JSON.parse(line)
    return Array.isArray(words) && words.every((word) => typeof word === "string") ? words : []
  } catch {
    return []
  }
}

/** Any other spelling of a time stays in the commit, which `open` then refuses. No time is ever longer than `most`. */
function timed(word: string, most: number): { readonly base: string; readonly lasts: number } {
  const found: readonly string[] = TIMED.exec(word) ?? []
  const [, base = word, minutes] = found
  return { base, lasts: minutes === undefined ? most : Math.min(most, Number(minutes) * 60_000) }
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
  const { monitor, now } = options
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

  /** The tasks in reach of a scope. A focus drops every other one before anything else reads them. */
  const tasksIn = ({ base, focus, model, repository }: VoiceScope): (() => TaskRow[]) => scopedTasks(() => {
    const { rows } = options.view()
    return { rows: focus === undefined ? rows : rows.filter(({ id }) => id === focus.task) }
  }, { repo: repository, base, route: model })

  /** The task in focus, or undefined once it is out of reach. A workspace that cannot be read proves no task. */
  function focused(scope: VoiceScope): TaskRow | undefined {
    try {
      return tasksIn(scope)()[0]
    } catch {
      monitor.fault("voice/focus", "unreadable")
      return undefined
    }
  }

  const problem = (scope: VoiceScope): VoiceProblem | null => options.problem(scope) ??
    (scope.focus === undefined || focused(scope) !== undefined ? null : "task_unavailable")

  /** The grant if all of it still holds. Otherwise it ends for good, even if the change is undone later. */
  function current(): Session | null {
    if (session === null) return null
    const lapse = now() < session.expiresAt ? problem(session.scope) : "expired"
    if (lapse !== null) {
      end(lapse)
      return null
    }
    // The same holds for a shared Cloud result once the task has another change, but access itself goes on.
    const { cloud, scope } = session
    if (cloud !== null && sealOf(focused(scope)) !== cloud.sealed) session.cloud = null
    return session
  }

  /**
   * The saved exit code for exactly this change, or null. A result that cannot be read proves nothing. A preview asks
   * quietly, because it leaves nothing in the log.
   */
  function cloudCode(row: TaskRow, confirmation: string, isQuiet = false): number | null {
    try {
      const code = options.cloudExit?.(row, confirmation)
      return isCloudExit(code) ? code : null
    } catch {
      if (!isQuiet) monitor.fault("voice/cloud", "unreadable")
      return null
    }
  }

  function state(isInspected = false): VoiceState {
    const found = current()
    if (found === null) return { active: false, repository: null, model: null, base: null, expiresAt: null }
    const { expiresAt, scope, statusChecked } = found
    return { active: true, ...scope, expiresAt, ...(isInspected ? { statusChecked } : {}) }
  }

  async function open(peer: Socket, scope: VoiceScope, lasts: number): Promise<VoiceReply> {
    const { focus } = scope
    if (!ID.test(scope.repository) || !ID.test(scope.model) || !COMMIT.test(scope.base)) return refuse("invalid")
    if (focus !== undefined && !isCommand({ t: "stop", ...focus })) return refuse("invalid_task")
    if (current() !== null) return refuse("already_open")
    const before = closes
    // The person chose this commit on a screen that can be old.
    const isFresh = await finishes(options.refresh(scope), REFRESH_MS)
    // A close in the meantime wins, and nobody would learn of access whose caller has left.
    if (!isFresh || closed || closes !== before || peer.destroyed) return refuse("unavailable")
    if (current() !== null) return refuse("already_open")
    const found = problem(scope)
    if (found !== null) return refuse(found)
    // Only here. Once access is open, it stays with the task through every later revision.
    if (focus !== undefined && focused(scope)?.revision !== focus.revision) return refuse("task_changed")
    session = {
      id: `voice-${randomUUID()}`, scope, expiresAt: now() + lasts, revoked: new AbortController(),
      timer: setTimeout(() => end("expired"), lasts), statusChecked: false, cloud: null
    }
    monitor.record("voice.opened")
    return { ok: true, state: state() }
  }

  /**
   * Reads one saved Cloud exit code for the focus that is open now. Every doubt gives the same null, so no refusal tells
   * anything about another task. Preview and share both use it, so they hold a result to the same checks.
   */
  function lookUpCloud(words: readonly string[], isQuiet: boolean): CloudLook | null {
    const [task, revision, confirmation = "", expiresAt] = words
    if (!DIGEST.test(confirmation)) return null
    const granted = current()
    const focus = granted?.scope.focus
    if (granted === null || focus === undefined || focus.task !== task) return null
    // Another command can have replaced the access that the person looked at, even for the same task and revision. Its
    // end is one more check of the scope and no unique name. Compared as text, so any other spelling is refused.
    if (String(granted.expiresAt) !== expiresAt) return null
    const row = focused(granted.scope)
    // Compared as text, so any other spelling of the number is refused.
    if (row === undefined || String(row.revision) !== revision) return null
    const sealed = sealOf(row)
    if (sealed === null) return null
    const code = cloudCode(row, confirmation, isQuiet)
    if (code === null) return null
    // Access can lapse and the task can change during the read, so both are looked at again.
    const after = state()
    if (session !== granted || sealOf(focused(granted.scope)) !== sealed) return null
    const cloud: CloudShare = { confirmation, sealed, code }
    return { granted, cloud, ticket: ticketOf(granted, cloud), state: after }
  }

  /** Shows the person one saved Cloud exit code and the ticket that shares it. It shares and logs nothing. */
  function previewCloud(words: readonly string[]): VoiceReply {
    const found = words.length === 4 ? lookUpCloud(words, true) : null
    if (found === null) return refuse("cloud_unavailable")
    return { ok: true, state: found.state, preview: { ticket: found.ticket, code: found.cloud.code } }
  }

  /**
   * Shares one saved Cloud exit code with the focus that is open now, which keeps its task and its time. The result is read
   * again, and its ticket must be the one from the preview. So the person saw this very code on this very access. An earlier
   * share stays after a refusal for as long as it holds.
   */
  function shareCloud(words: readonly string[]): VoiceReply {
    const found = words.length === 5 ? lookUpCloud(words, false) : null
    if (found === null || found.ticket !== words[4]) return refuse("cloud_unavailable")
    found.granted.cloud = found.cloud
    return { ok: true, state: found.state }
  }

  async function answer(peer: Socket, line: string): Promise<VoiceReply> {
    const [action, ...words] = read(line)
    if (action === "preview-cloud") return previewCloud(words)
    if (action === "share-cloud") return shareCloud(words)
    const [repository = "", model = "", commit = "", task = "", revision = ""] = words
    const { base, lasts } = timed(commit, lifetime)
    if (action === "open" && words.length === 3) return open(peer, { repository, model, base }, lasts)
    if (action === "focus" && words.length === 5) {
      // Any other spelling of a number becomes 0. No task has that revision, so `open` refuses it.
      const focus = { task, revision: DECIMAL.test(revision) ? Number(revision) : 0 }
      return open(peer, { repository, model, base, focus }, lasts)
    }
    if (words.length > 0 || (action !== "status" && action !== "inspect" && action !== "close")) return refuse("invalid")
    if (action === "close") {
      closes += 1
      end("closed")
    }
    return { ok: true, state: state(action === "inspect") }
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
    const { expiresAt, id, revoked, scope } = granted
    const { base, focus, model, repository } = scope
    // Asked on every call, because a commit can move between two looks at the repository.
    const holds = (): boolean => current() === granted
    const client = options.frame(id)
    const tasks = tasksIn(scope)
    const attachment = openAttachment({
      grant: {
        id, caller: VOICE_ACTOR, repo: repository, base, route: model, expiresAt, focus: focus?.task,
        may: focus === undefined ? MAY : MAY_IN_FOCUS
      },
      client: {
        submit: async (frame) => holds() ? client.submit(frame)
          : { t: "refused", req: frame.req, code: "forbidden", detail: VOICE_PROBLEMS.ended }
      },
      tasks: () => (holds() ? tasks() : []), limits: options.limits, fileCounts: options.fileCounts,
      priorChange: options.priorChange, receipts: options.receipts, cloudPaused: options.cloudPaused,
      signal: revoked.signal, now,
      // The person waits for every answer, so ChatGPT waits for work only when they ask for that.
      isConversation: true,
      onFault: (where) => monitor.fault(where, "voice"),
      cloudExit: (row) => {
        // Looked up on every call, so a share also reaches a connection from before it and ends there at once.
        const cloud = holds() ? granted.cloud : null
        if (cloud === null || sealOf(row) !== cloud.sealed) return null
        const code = cloudCode(row, cloud.confirmation)
        // Access can lapse and the share can end during the read. `holds` looks at both again, and an old code stays here.
        // So does any code but the one that the person saw.
        return holds() && granted.cloud === cloud && code === cloud.code ? code : null
      },
      onStatus: () => { granted.statusChecked = true }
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
