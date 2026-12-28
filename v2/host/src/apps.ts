/**
 * Subapps: pages of plugins, drawn inside the conversation.
 *
 * A subapp is an MCP App (SEP-1865), so a page that works in another client works here. The page is
 * hostile until proven otherwise. It lives in a frame without an origin, its policy denies all that its
 * plugin did not declare, and the only things that it can do are the four operations below. The host
 * keeps its result and its state, so a page that was put away comes back as it was.
 *
 * The client carries messages between the frame and these operations:
 *
 *   ui/initialize                   hostContext.viewState is `state`, hostCapabilities.viewState is {maxBytes: STATE}
 *   ui/notifications/tool-input     `input`, once
 *   ui/notifications/tool-result    `result`, and again each time that the view's result changes
 *   tools/call                      app.call
 *   ui/set-view-state               app.keep
 *   ui/message                      app.say
 */
import type { Op } from "./ops.ts"
import { fields, type Schema, text } from "./schema.ts"
import type { Store } from "./store.ts"
import { type Actor, type Args, type Json, type Place, Refusal, type View } from "./wire.ts"
import type { Views } from "./views.ts"

export const PAGE_TYPE = "text/html;profile=mcp-app"
/** A larger result stays in the host, because every client gets every row. */
const INLINE = 256 * 1024
export const STATE = 64 * 1024
/** One frame of the socket holds 8 MiB. A page and its result travel in one. */
const REPLY = 7 * 1024 * 1024
/** A page may put this many notes into the conversation in a minute. */
const NOTES = 10
/** Partial results change a row at most this often. */
const BEAT = 250

/** What a page asks for in `_meta.ui`. Everything in it comes from outside. */
export type Wants = { csp?: Record<string, unknown>; permissions?: Record<string, unknown> }
export type Page = { html: string; wants: Wants }

/** `https://cdn.example.com`, `https://*.example.com`, a port and a path. Nothing else can reach the policy, so nothing can end a directive. */
const DOMAIN = /^(?:https|wss):\/\/(?:\*\.[a-z0-9-]+\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::(?:\d{1,5}|\*))?(?:\/[\w.~%@+/-]*)?$/i

/** Builds the policy as the MCP Apps specification says. `refused` names what was asked for and is not a domain. */
export function policy(csp: Wants["csp"]): { csp: string; refused: string[] } {
  const refused: string[] = []
  const list = (x: unknown): string => [...new Set((Array.isArray(x) ? x : []).slice(0, 64).flatMap((d) => {
    const domain = typeof d !== "string" ? "" : /^[a-z0-9*][^:/]*(?:[:/]|$)/i.test(d) && !d.includes("://") ? `https://${d}` : d
    if (domain.length <= 300 && DOMAIN.test(domain)) return [domain]
    refused.push(String(d).slice(0, 80)); return []
  }))].map((d) => ` ${d}`).join("")
  const resource = list(csp?.resourceDomains), connect = list(csp?.connectDomains), frame = list(csp?.frameDomains), base = list(csp?.baseUriDomains)
  return {
    refused,
    csp: [
      "default-src 'none'", `script-src 'self' 'unsafe-inline'${resource}`, `style-src 'self' 'unsafe-inline'${resource}`, `img-src 'self' data:${resource}`, `font-src 'self'${resource}`, `media-src 'self' data:${resource}`,
      `connect-src ${connect ? `'self'${connect}` : "'none'"}`, `frame-src${frame || " 'none'"}`, "object-src 'none'", `base-uri${base || " 'self'"}`,
      // The specification leaves forms open. A form is a way out of the page, so it is closed.
      "form-action 'none'"
    ].join("; ")
  }
}
/** The names for the `allow` attribute of the frame. The browser still asks the person for each. */
const PERMISSIONS: Record<string, string> = { camera: "camera", microphone: "microphone", geolocation: "geolocation", clipboardWrite: "clipboard-write" }
export const permissions = (asked: Wants["permissions"]): string[] => Object.keys(PERMISSIONS).filter((k) => asked && typeof asked[k] === "object" && asked[k] !== null).map((k) => PERMISSIONS[k]!)

/** What the pages need from the plugins. */
export interface Shelf {
  title(plugin: string): string
  page(plugin: string, uri: string): Promise<Page>
  /** What a page may do: the tools of its own plugin that are meant for it. */
  call(view: string, tool: string, args: Args, actor: Actor, id: string, signal: AbortSignal): Promise<Json>
}
export type Opening = { space: string; plugin: string; tool: string; uri: string; key: string; title: string; input: Args; place: Place }

export class Apps {
  readonly #said = new Map<string, number[]>()
  readonly #late = new Map<string, { timer: Timer; result: Json }>()
  constructor(readonly store: Store, readonly views: Views, readonly shelf: Shelf) {
    // The calls of the last host ended with it. Their pages show what had arrived.
    store.change((tx) => { for (const [id, v] of store.all("view")) if (v.kind === "app" && v.data.live) { const { live: _, ...data } = v.data; tx.edit("view", id, { data, rev: v.rev + 1 }) } })
  }

  /** Shows the page of a call that begins. The same thing comes back with its state, where it is now. */
  open(o: Opening): string {
    const old = this.store.all("view").find(([, v]) => v.space === o.space && v.key === o.key)?.[1]
    const { state, result, tool } = (old?.data ?? {}) as { state?: Json; result?: Json; tool?: string }
    return this.views.open({
      space: o.space, kind: "app", title: o.title, key: o.key, place: old && old.place !== "hidden" ? old.place : o.place,
      // The last result of the same tool stays until the new one is here.
      data: { plugin: o.plugin, tool: o.tool, uri: o.uri, input: o.input, live: true, ...(result !== undefined && tool === o.tool ? { result } : {}), ...(state !== undefined ? { state } : {}) }
    })
  }
  /** Shows a result that is still growing. */
  grow(id: string, result: Json): void {
    const late = this.#late.get(id)
    if (late) { late.result = result; return }
    this.#put(id, result, true)
    this.#late.set(id, { result, timer: setTimeout(() => { const last = this.#late.get(id)!.result; this.#late.delete(id); if (last !== result) this.#put(id, last, true) }, BEAT) })
  }
  settle(id: string, result: Json): void { clearTimeout(this.#late.get(id)?.timer); this.#late.delete(id); this.#put(id, result, false) }
  #put(id: string, result: Json, live: boolean): void {
    const v = this.store.get("view", id)
    if (!v) return
    const { result: _, big: __, live: ___, ...rest } = v.data, json = JSON.stringify(result), size = Buffer.byteLength(json)
    if (size > INLINE && live) return
    if (size > INLINE) this.store.setMeta(`app:${id}`, json)
    this.views.update(id, { ...rest, ...(size > INLINE ? { big: size } : { result }), ...(live ? { live } : {}) })
  }
  close(): void { for (const l of this.#late.values()) clearTimeout(l.timer); this.#late.clear() }

  #view(id: string): View { const v = this.store.get("view", id); if (v?.kind !== "app") throw new Refusal("missing", "That page does not exist."); return v }

  ops(): Op[] {
    const view = text("The view.")
    return [
      {
        name: "app.read", title: "Read a page", about: "Gives the page of a view, its policy and what it shows.", who: ["person"], reads: true, args: fields({ view }, ["view"]),
        run: async ({ view: id }) => {
          const { plugin, uri, input = {}, result, big, state = null, live } = this.#view(id).data as Args & { plugin: string; uri: string }
          const page = await this.shelf.page(plugin, uri), { csp } = policy(page.wants.csp)
          const reply = {
            // A policy in the page also holds in a client that forgets to set it. It comes first, so nothing in the page runs before it.
            html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}">${page.html}`, csp, permissions: permissions(page.wants.permissions),
            input, result: result ?? (big ? JSON.parse(this.store.meta(`app:${id}`) ?? "null") as Json : null), state, live: live === true
          }
          if (Buffer.byteLength(JSON.stringify(reply)) > REPLY) return { ...reply, result: { isError: true, content: [{ type: "text", text: "This result is too large to show." }] } }
          return reply
        }
      },
      {
        name: "app.call", title: "Use a tool from a page", about: "Runs a tool for the page of a view.", who: ["person"],
        // A page can ask every few seconds, so the replies are not kept. What must happen once is kept by the plugins.
        reads: true, args: fields({ view, tool: text("The tool."), args: { type: "object", properties: {}, additionalProperties: true, description: "Its arguments." } }, ["view", "tool"]),
        run: ({ view: id, tool, args = {} }, actor, op, signal) => { this.#view(id); return this.shelf.call(id, tool, args, actor, op, signal) }
      },
      {
        name: "app.keep", title: "Keep the state of a page", about: "Saves what a page wants back the next time it is shown. Without a state it forgets.", who: ["person"], reads: true,
        args: fields({ view, state: { type: "object", properties: {}, additionalProperties: true, description: "The state." } satisfies Schema }, ["view"]),
        run: ({ view: id, state }) => {
          const { state: _, ...rest } = this.#view(id).data
          if (state !== undefined && Buffer.byteLength(JSON.stringify(state)) > STATE) throw new Refusal("size", "A page can keep 64 KB.")
          // `rev` stays, because the page shows the same thing as before.
          this.store.change((tx) => tx.edit("view", id, { data: { ...rest, ...(state === undefined ? {} : { state }) } }))
          return null
        }
      },
      {
        name: "app.say", title: "Say something from a page", about: "Puts the words of a page into the conversation, under the name of its plugin.", who: ["person"], args: fields({ view, text: text("The words.", { maxLength: 4000 }) }, ["view", "text"]),
        run: ({ view: id, text: words }) => {
          const v = this.#view(id), plugin = v.data.plugin as string, now = Date.now(), said = (this.#said.get(id) ?? []).filter((at) => now - at < 60_000)
          if (words.trim() === "") throw new Refusal("args", "There is nothing to say.")
          if (said.length >= NOTES) throw new Refusal("busy", `${this.shelf.title(plugin)} says too much. Try again in a minute.`)
          this.#said.set(id, [...said, now])
          // The name is part of the words, so no client can show them as the person's.
          return { item: this.store.change((tx) => this.store.add(tx, { scope: v.space, kind: "note", meta: { plugin, view: id } }, `${this.shelf.title(plugin)}: ${words}`)) }
        }
      }
    ]
  }
}
