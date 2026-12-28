/** The protocol of docs/PROTOCOL.md as types, and the one place that checks what a client sends. */

import type { PlayedFrame, VoiceFrame } from "./voice/port.ts"

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json | undefined }
export type Args = { readonly [key: string]: Json | undefined }

export type State = "queued" | "working" | "waiting" | "done" | "failed" | "stopped" | "unknown"
export const isOver = (state: State): boolean => state !== "queued" && state !== "working" && state !== "waiting"

export type Space = { name: string; folder: string; branch: string; at: number }
export type ItemKind = "you" | "say" | "run" | "view" | "ask" | "note" | "tool"
export type Item = {
  scope: string; n: number; kind: ItemKind; len: number; live: boolean; at: number
  /** The run, view or ask that this item draws. */
  ref?: string
  via?: "text" | "voice" | "mcp"
  /** The id of the operation that made it, so a client can replace what it drew early. */
  cid?: string
  meta?: Args
}
export type StepKind = "agent" | "command" | "op" | "ask"
export type Step = {
  id: string; title: string; kind: StepKind; state: State; needs: string[]
  role?: string; agent?: string; model?: string; effort?: string
  /** One sentence about what is happening or how it ended. */
  note?: string
  add?: number; del?: number; at?: number; end?: number
}
export type Run = { space: string; item: string; title: string; state: State; at: number; end?: number; steps: Step[]; note?: string; /** Its changes to the folder can be taken back. */ undo?: boolean }
export type Place = "hidden" | "inline" | "side" | "full"
export type ViewKind = "diff" | "file" | "term" | "app" | "web" | "watch"
export type View = { space: string; kind: ViewKind; title: string; key: string; place: Place; rev: number; at: number; data: Args }
export type Choice = { id: string; label: string; style?: "main" | "plain" | "danger" }
export type Ask = {
  space: string; run?: string; step?: string; title: string; body: string; choices: Choice[]
  /** A digest of exactly what a choice will do. An answer must repeat it. */
  subject: string
  state: "open" | "answered" | "stale"; answer?: string; note?: string; at: number
  /** When a client drew it. An answer counts only some time after this. */
  seen?: number
  /** When it was answered or withdrawn. */
  done?: number
  /** The operation that the first choice performs. The host reads it. Clients do not send it. */
  does?: { op: string; args: Args }
}
export type Fault = "limit" | "busy" | "signin" | "missing" | "network" | "context" | "model" | "refused" | "stopped" | "crash"
export type AgentRow = {
  name: string; at: number; state: "ready" | "cooling" | "signedout" | "missing" | "checking"
  /** `used` is the part of the plan's limit that is gone, from 0 to 1. `until` is when a rest or a limit ends. */
  used?: number; until?: number; models: { id: string; name: string; efforts: string[] }[]; why?: string; version?: string
}
export type Use = { agent: string; model: string; effort?: string }
export type Route = { title: string; at: number; use: Use[]; pinned: boolean }
export type PluginRow = { name: string; at: number; version: string; state: "on" | "off" | "failed" | "starting"; about: string; ops: { name: string; title: string }[]; why?: string }

export type Tables = { space: Space; item: Item; run: Run; view: View; ask: Ask; agent: AgentRow; route: Route; plugin: PluginRow }
export type Table = keyof Tables
export const TABLES: readonly Table[] = ["space", "item", "run", "view", "ask", "agent", "route", "plugin"]

export type Put = readonly [table: Table, id: string, rev: number, row: unknown]
export type Del = readonly [table: Table, id: string]
export type HostFrame =
  | { t: "welcome"; v: 1; epoch: string; cursor: number; host: { name: string; version: string; cloud: boolean }; ops: readonly unknown[] }
  | { t: "rows"; cursor: number; full: boolean; put: readonly Put[]; del: readonly Del[] }
  | { t: "page"; scope: string; items: readonly (readonly [string, number, Item, string])[]; more: boolean }
  | { t: "text"; item: string; at: number; s: string }
  | { t: "done"; id: string; ok: true; value: Json }
  | { t: "done"; id: string; ok: false; code: string; text: string }
  | { t: "pong"; n: number }
  | VoiceFrame

export type ClientFrame =
  | { t: "hello"; v: number; client: string; token: string; resume?: { epoch: string; cursor: number } }
  | { t: "op"; id: string; name: string; args: Args }
  | { t: "watch"; scope: string; before?: number; limit: number }
  | { t: "unwatch"; scope: string }
  | { t: "need"; item: string; at: number }
  | { t: "ping"; n: number }
  | PlayedFrame

export const MAX_FRAME = 8 * 1024 * 1024
export const PAGE = 200

/** Who asks the host to do something. The host sets it. A caller cannot claim it. */
export type Actor =
  | { kind: "person"; client: string }
  | { kind: "talk"; space: string }
  | { kind: "step"; space: string; run: string; step: string }
  | { kind: "outside"; name: string }

/** A refusal that a person can read. `code` is for programs. */
export class Refusal extends Error {
  override readonly name = "Refusal"
  constructor(readonly code: string, text: string) { super(text) }
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)
const text = (x: unknown, max = 256): x is string => typeof x === "string" && x.length > 0 && x.length <= max
const count = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0

/** Returns null for anything that is not exactly a frame of the protocol. */
export function parseClientFrame(raw: string): ClientFrame | null {
  let x: unknown
  try { x = JSON.parse(raw) } catch { return null }
  if (!isRecord(x)) return null
  switch (x.t) {
    case "hello": {
      if (!count(x.v) || !text(x.client) || typeof x.token !== "string" || x.token.length > 4096) return null
      const frame = { t: "hello" as const, v: x.v, client: x.client, token: x.token }
      if (x.resume === undefined) return frame
      const r = x.resume
      return isRecord(r) && text(r.epoch) && count(r.cursor) ? { ...frame, resume: { epoch: r.epoch, cursor: r.cursor } } : null
    }
    case "op": {
      const args = x.args ?? {}
      return text(x.id) && text(x.name) && isRecord(args) ? { t: "op", id: x.id, name: x.name, args: args as Args } : null
    }
    case "watch": {
      if (!text(x.scope) || (x.before !== undefined && !count(x.before))) return null
      const limit = count(x.limit) ? Math.min(Math.max(x.limit, 1), PAGE) : PAGE
      return x.before === undefined ? { t: "watch", scope: x.scope, limit } : { t: "watch", scope: x.scope, before: x.before as number, limit }
    }
    case "unwatch": return text(x.scope) ? { t: "unwatch", scope: x.scope } : null
    case "need": return text(x.item) && count(x.at) ? { t: "need", item: x.item, at: x.at } : null
    case "ping": return count(x.n) ? { t: "ping", n: x.n } : null
    case "played": return count(x.item) && count(x.at) && typeof x.cut === "boolean" ? { t: "played", item: x.item, at: x.at, cut: x.cut } : null
    default: return null
  }
}

export const TERM_IN = 0x01, TERM_OUT = 0x02
export function termOut(terminal: number, offset: number, bytes: Uint8Array): Uint8Array {
  const frame = new Uint8Array(13 + bytes.length), view = new DataView(frame.buffer)
  view.setUint8(0, TERM_OUT); view.setUint32(1, terminal, true); view.setBigUint64(5, BigInt(offset), true)
  frame.set(bytes, 13)
  return frame
}
export function parseTermIn(frame: Uint8Array): { terminal: number; bytes: Uint8Array } | null {
  if (frame.length < 5 || frame[0] !== TERM_IN) return null
  return { terminal: new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1, true), bytes: frame.subarray(5) }
}
