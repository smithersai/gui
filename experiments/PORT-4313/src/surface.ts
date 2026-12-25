/** A drop-in for apps/sh's TerminalSurfaceFactory, with a searchable timeline below the screen. */
import { Flag, type Hit, Mode, Reel, type ReelOptions, type Screen } from "./reel.ts"

/** Same shape as TerminalSurface in web/apps/sh/src/ui/TerminalMount.ts. */
export interface TerminalSurface {
  readonly replace: (data: string) => void
  readonly write: (data: string) => void
  readonly setReadOnly: (readOnly: boolean) => void
  readonly focus: () => void
  readonly onInput: (listener: (data: string) => void) => () => void
  readonly onResize: (listener: (cols: number, rows: number) => void) => () => void
  readonly dispose: () => void
}
export interface ReelSurface extends TerminalSurface {
  readonly reel: Reel
  /** Show the screen at a stream position, or the live screen for null. */
  readonly show: (pos: number | null, row?: number) => void
  readonly find: (query: string) => readonly Hit[]
}

const BASE = ["#484f58", "#ff7b72", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4", "#6e7681", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#ffffff"]
const FG = "#e6edf3", BG = "#0b0d10"
const css = (c: number, fallback: string): string => {
  const v = c & 0xffffff
  if (c >>> 24 === 0) return fallback
  if (c >>> 24 === 2) return `#${v.toString(16).padStart(6, "0")}`
  if (v < 16) return BASE[v]!
  if (v >= 232) return `rgb(${Array(3).fill(8 + (v - 232) * 10)})`
  const n = v - 16, level = (k: number) => (k ? 55 + k * 40 : 0)
  return `rgb(${level(Math.floor(n / 36))},${level(Math.floor(n / 6) % 6)},${level(n % 6)})`
}

const STYLE = `
.reel{display:flex;flex-direction:column;width:100%;height:100%;background:${BG};color:${FG};font:13px/18px var(--font-mono,ui-monospace,Menlo,Consolas,"DejaVu Sans Mono",monospace);position:relative}
.reel-screen{flex:1;min-height:0;overflow:auto;position:relative}
.reel-row{height:18px;white-space:pre}.reel-row i{font-style:normal;display:inline-block;width:2ch;overflow:hidden;vertical-align:top;height:18px}
.reel-row.hit{outline:1px solid #e3b341;background:#e3b34122}
.reel-cursor{outline:1px solid #58a6ff;outline-offset:-1px}.reel:focus-within .reel-screen.live .reel-cursor{background:#58a6ff;color:${BG}}
.reel textarea{position:absolute;left:0;bottom:40px;width:1px;height:18px;opacity:0;border:0;padding:0;resize:none}
.reel-bar{display:flex;gap:8px;align-items:center;padding:4px 8px;border-top:1px solid #30363d;font:12px system-ui,sans-serif}
.reel-bar input[type=range]{flex:1;min-width:80px}.reel-bar input[type=search]{width:16em}.reel-bar :is(button,input){font:inherit;color:inherit;background:#161b22;border:1px solid #30363d;border-radius:4px;padding:3px 8px}
.reel-bar :focus-visible{outline:2px solid #58a6ff}.reel-said{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}`

/** Paints a Screen as real text, touching only the rows that changed. */
class Painter {
  readonly #host: HTMLElement
  #rows: HTMLDivElement[] = []
  #seen: string[] = []
  constructor(host: HTMLElement) { this.#host = host }
  forget(): void { this.#seen = [] }
  paint(s: Screen, live: boolean, hit = -1): void {
    const { rows, cursor } = s, showCursor = (s.modes & Mode.cursor) !== 0
    while (this.#rows.length < rows) { const d = document.createElement("div"); d.className = "reel-row"; this.#rows.push(d); this.#host.append(d) }
    while (this.#rows.length > rows) { this.#rows.pop()!.remove(); this.#seen.length = Math.min(this.#seen.length, rows) }
    for (let y = 0; y < rows; y++) {
      const at = showCursor && cursor.y === y ? cursor.x : -1
      const key = `${live} ${s.x.row_version(y)} ${at} ${hit === y} ${s.cols}`
      if (this.#seen[y] === key) continue
      this.#seen[y] = key
      const div = this.#rows[y]!
      div.classList.toggle("hit", hit === y)
      div.replaceChildren(...this.#spans(s.cells(y), at))
    }
  }
  #spans(c: Uint32Array, cursor: number): Node[] {
    const out: Node[] = []
    let end = c.length
    while (end > 0 && !c[end - 5] && !c[end - 2] && !(c[end - 1]! & Flag.inverse) && end / 5 - 1 !== cursor) end -= 5
    for (let i = 0; i < end;) {
      const fg = c[i + 2]!, bg = c[i + 3]!, fl = c[i + 4]!, here = i / 5 === cursor
      let text = "", j = i
      // One node per run of equal style. Anything whose glyph might not be exactly one cell gets its own fixed box.
      const boxed = (fl & Flag.wide) !== 0
      do {
        if (!(c[j + 4]! & Flag.spacer)) { text += c[j] ? String.fromCodePoint(c[j]!) : " "; if (c[j + 1]) text += String.fromCodePoint(c[j + 1]!) }
        j += 5
      } while (j < end && !here && j / 5 !== cursor && (boxed ? c[j + 4]! & Flag.spacer : c[j + 2] === fg && c[j + 3] === bg && c[j + 4] === fl))
      if (here && boxed) j += 5
      i = j
      if (!fg && !bg && !fl && !here) { out.push(document.createTextNode(text)); continue }
      const e = document.createElement(boxed ? "i" : "span")
      e.textContent = fl & Flag.hidden ? " ".repeat(text.length) : text
      const ink = css(fl & Flag.bold && fg >>> 24 === 1 && (fg & 255) < 8 ? fg + 8 : fg, FG), paper = css(bg, BG), inv = fl & Flag.inverse
      if (fg || inv) e.style.color = inv ? paper : ink
      if (bg || inv) e.style.background = inv ? ink : paper
      if (fl & Flag.bold) e.style.fontWeight = "700"
      if (fl & Flag.dim) e.style.opacity = "0.6"
      if (fl & Flag.italic) e.style.fontStyle = "italic"
      if (fl & (Flag.underline | Flag.strike)) e.style.textDecoration = `${fl & Flag.underline ? "underline" : ""} ${fl & Flag.strike ? "line-through" : ""}`
      if (here) e.className = "reel-cursor"
      out.push(e)
    }
    return out
  }
}

const KEYS: Readonly<Record<string, string>> = {
  Enter: "\r", Tab: "\t", Backspace: "\x7f", Escape: "\x1b", Delete: "\x1b[3~", Insert: "\x1b[2~", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
  F1: "\x1bOP", F2: "\x1bOQ", F3: "\x1bOR", F4: "\x1bOS", F5: "\x1b[15~", F6: "\x1b[17~", F7: "\x1b[18~", F8: "\x1b[19~", F9: "\x1b[20~", F10: "\x1b[21~", F11: "\x1b[23~", F12: "\x1b[24~",
}
const ARROWS: Readonly<Record<string, string>> = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F" }

/** Terminal bytes for a key press, or undefined to let the browser handle it. */
export const encodeKey = (e: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">, modes: number): string | undefined => {
  if (e.metaKey) return undefined
  const arrow = ARROWS[e.key], mod = 1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0)
  if (arrow) return mod > 1 ? `\x1b[1;${mod}${arrow}` : `\x1b${modes & Mode.appCursor ? "O" : "["}${arrow}`
  if (e.key === "Tab" && e.shiftKey) return "\x1b[Z"
  const alt = e.altKey ? "\x1b" : ""
  if (KEYS[e.key]) return e.ctrlKey ? undefined : alt + KEYS[e.key]
  if (e.ctrlKey) {
    if (/^[vVC]$/.test(e.key) || e.key.length !== 1) return undefined // paste, and Ctrl+Shift+C to copy
    const code = e.key === " " ? 0 : e.key.toUpperCase().charCodeAt(0) - 64
    return code >= 0 && code < 32 ? alt + String.fromCharCode(code) : undefined
  }
  return e.altKey && Array.from(e.key).length === 1 ? alt + e.key : undefined // plain text arrives as input, which also serves IMEs and phones
}

export const makeReelSurfaceFactory = (module: WebAssembly.Module, options: ReelOptions = {}) =>
  (container: HTMLElement, { readOnly: startReadOnly }: { readonly readOnly: boolean }): ReelSurface => {
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", label = "") => {
      const e = document.createElement(tag)
      if (cls) e.className = cls
      if (label) e.setAttribute("aria-label", label)
      return e
    }
    const reel = new Reel(module, 120, 36, options)
    const root = el("div", "reel"), style = el("style"), view = el("div", "reel-screen live", "Terminal screen")
    view.setAttribute("role", "region")
    view.tabIndex = -1
    style.textContent = STYLE
    const probe = el("span"); probe.textContent = "M".repeat(100); probe.style.cssText = "position:absolute;visibility:hidden"
    const keys = el("textarea", "", "Terminal input")
    for (const [k, v] of [["autocapitalize", "off"], ["autocomplete", "off"], ["autocorrect", "off"], ["spellcheck", "false"]] as const) keys.setAttribute(k, v)
    const said = el("div", "reel-said"); said.setAttribute("role", "log"); said.setAttribute("aria-live", "polite")
    const bar = el("div", "reel-bar"); bar.setAttribute("role", "group"); bar.setAttribute("aria-label", "Terminal history")
    const slider = el("input", "", "Position in terminal history"); slider.type = "range"
    const query = el("input", "", "Find anything that was on screen"); query.type = "search"; query.placeholder = "Find anything shown"
    const prev = el("button", "", "Earlier match"), next = el("button", "", "Later match"), live = el("button"), status = el("span")
    prev.textContent = "◀"; next.textContent = "▶"; live.textContent = "Live"; status.setAttribute("role", "status")
    bar.append(slider, query, prev, next, status, live)
    root.append(style, view, keys, said, bar)
    view.append(probe)
    container.replaceChildren(root)

    const painter = new Painter(view)
    const inputs = new Set<(data: string) => void>(), sizes = new Set<(cols: number, rows: number) => void>()
    let readOnly = startReadOnly, at: number | null = null, hitRow = -1, hits: readonly Hit[] = [], cursor = -1, frame = 0, syncSince = 0, disposed = false
    let size: { cols: number; rows: number } | undefined

    const schedule = () => { if (!frame && !disposed) frame = requestAnimationFrame(paint) }
    const paint = () => {
      frame = 0
      if (at === null && reel.live.modes & Mode.sync) { // the program asked us not to show a half-drawn frame
        syncSince ||= performance.now()
        if (performance.now() - syncSince < 150) return schedule()
      } else syncSince = 0
      painter.paint(at === null ? reel.live : reel.at(at), at === null, hitRow)
      view.classList.toggle("live", at === null)
      slider.min = String(reel.start); slider.max = String(reel.end); slider.value = String(at ?? reel.end)
      const when = at === null ? "live" : new Date(reel.timeAt(at)).toLocaleTimeString()
      slider.setAttribute("aria-valuetext", when)
      const text = cursor >= 0 ? `${cursor + 1} of ${hits.length}, ${when}` : query.value && !hits.length ? "No matches" : at === null ? "" : when
      if (status.textContent !== text) status.textContent = text
      live.disabled = at === null
      speak()
    }
    const show = (pos: number | null, row = -1) => {
      if ((pos === null) !== (at === null)) painter.forget()
      at = pos; hitRow = row
      if (pos === null) cursor = -1
      schedule()
    }
    const go = (i: number) => {
      const hit = hits[i]
      if (!hit) return
      cursor = i
      show(Math.max(hit.pos, reel.start), hit.row)
    }
    const find = (q: string) => { hits = reel.search(q).hits; cursor = -1; schedule(); return hits }

    // Speech: settled lines only, and a line that changes only in digits or spinner glyphs is spoken once.
    const recent: string[] = []
    let speech: string[] = [], spokeAt = 0
    const speak = () => {
      if (!speech.length || performance.now() - spokeAt < 500) return
      spokeAt = performance.now()
      const p = el("p"); p.textContent = speech.slice(-20).join("\n"); speech = []
      said.append(p)
      while (said.childElementCount > 10) said.firstElementChild!.remove()
    }
    const speakLater = setInterval(speak, 500)
    reel.onText = (text) => {
      const shape = text.replace(/[^\p{L}]+/gu, " ").trim()
      if (shape.length < 2 || recent.includes(shape)) return
      recent.push(shape); if (recent.length > 200) recent.shift()
      speech.push(text.trim()); if (speech.length > 40) speech.shift()
    }

    const send = (data: string) => { if (!readOnly && data) { if (at !== null) show(null); for (const fn of inputs) fn(data) } }
    keys.addEventListener("keydown", (e) => {
      if (e.isComposing || readOnly) return
      const data = encodeKey(e, reel.live.modes)
      if (data !== undefined) { e.preventDefault(); send(data) }
    })
    const flush = () => { const v = keys.value; keys.value = ""; send(v.replace(/\n/g, "\r")) }
    keys.addEventListener("input", (e) => { if (!(e as InputEvent).isComposing) flush() })
    keys.addEventListener("compositionend", flush)
    keys.addEventListener("paste", (e) => {
      e.preventDefault()
      const text = (e.clipboardData?.getData("text/plain") ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\r?\n/g, "\r")
      send(text && reel.live.modes & Mode.paste ? `\x1b[200~${text}\x1b[201~` : text)
    })
    view.addEventListener("mouseup", () => { if (getSelection()?.isCollapsed !== false) keys.focus() })
    let wheel = 0
    view.addEventListener("wheel", (e) => {
      wheel += e.deltaMode === 1 ? e.deltaY : e.deltaY / 18
      const lines = Math.trunc(wheel)
      if (!lines || (at === null && lines > 0)) { if (lines) wheel = 0; return }
      e.preventDefault()
      wheel -= lines
      const to = reel.step(at ?? reel.end, lines)
      cursor = -1
      show(to >= reel.end ? null : to)
    }, { passive: false })
    slider.addEventListener("input", () => { cursor = -1; show(+slider.value >= reel.end ? null : +slider.value) })
    query.addEventListener("input", () => find(query.value))
    query.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return
      if (cursor < 0) find(query.value)
      go(e.shiftKey ? cursor + 1 : cursor < 0 ? hits.length - 1 : cursor - 1) // newest first, like shell history search
    })
    prev.addEventListener("click", () => go(cursor < 0 ? hits.length - 1 : cursor - 1))
    next.addEventListener("click", () => go(cursor + 1))
    live.addEventListener("click", () => { show(null); keys.focus() })

    const measure = () => {
      const w = probe.getBoundingClientRect().width / 100
      if (!w || !view.clientHeight) return
      const now = { cols: Math.max(1, Math.min(500, Math.floor(view.clientWidth / w))), rows: Math.max(1, Math.min(200, Math.floor(view.clientHeight / 18))) }
      if (now.cols === size?.cols && now.rows === size.rows) return
      size = now
      reel.resize(now.cols, now.rows)
      schedule()
      for (const fn of sizes) fn(now.cols, now.rows)
    }
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure)
    observer?.observe(view)
    measure()
    schedule()

    return {
      reel, show, find,
      replace: (data) => { reel.attach(); if (data) reel.write(data); schedule() },
      write: (data) => { reel.write(data); schedule() },
      setReadOnly: (v) => { readOnly = v; keys.readOnly = v },
      focus: () => keys.focus(),
      onInput: (fn) => { inputs.add(fn); return () => inputs.delete(fn) },
      onResize: (fn) => { sizes.add(fn); if (size) fn(size.cols, size.rows); return () => sizes.delete(fn) },
      dispose: () => { disposed = true; cancelAnimationFrame(frame); clearInterval(speakLater); observer?.disconnect(); inputs.clear(); sizes.clear(); root.remove() },
    }
  }
