// The page's end of MCP Apps: messages to the client and back, and a few helpers that all pages share.
// Everything shown is set as text, because a branch or a log line can hold anything.
const Kit = (() => {
  let last = 0, data, error, state = {}, draw = () => {}, input = {}, saving, ready = false
  const waiting = new Map(), post = (m) => window.parent.postMessage({ jsonrpc: "2.0", ...m }, "*")
  const ask = (method, params) => new Promise((resolve, reject) => { const id = ++last; waiting.set(id, { resolve, reject }); post({ id, method, params }) })
  const words = (r) => (r?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n")

  function look({ theme, styles } = {}) {
    if (theme) document.documentElement.style.colorScheme = theme
    for (const [k, v] of Object.entries(styles?.variables ?? {})) if (k.startsWith("--") && typeof v === "string") document.documentElement.style.setProperty(k, v)
    if (styles?.css?.fonts) { const s = document.getElementById("fonts") ?? document.head.appendChild(Object.assign(document.createElement("style"), { id: "fonts" })); s.textContent = styles.css.fonts }
  }
  /** Draws everything again. What had the focus and how far each log was scrolled stay as they were. */
  function show() {
    if (!ready) return
    const root = document.getElementById("app"), had = document.activeElement?.dataset?.key, from = document.activeElement?.selectionStart, typed = Object.fromEntries([...root.querySelectorAll("input[data-key]")].map((i) => [i.dataset.key, i.value]))
    const scrolled = Object.fromEntries([...root.querySelectorAll("pre[data-key]")].map((p) => [p.dataset.key, p.scrollTop + p.clientHeight >= p.scrollHeight - 4 ? Infinity : p.scrollTop]))
    root.replaceChildren(...[error && h("p", { class: "error", role: "alert" }, error), data ? draw(data, state) : !error && h("p", { class: "small", role: "status" }, "It is looking.")].flat(9).filter(Boolean))
    for (const i of root.querySelectorAll("input[data-key]")) i.value = typed[i.dataset.key] ?? ""
    for (const p of root.querySelectorAll("pre[data-key]")) p.scrollTop = Math.min(scrolled[p.dataset.key] ?? Infinity, p.scrollHeight)
    const again = had && root.querySelector(`[data-key="${CSS.escape(had)}"]`)
    if (again) { again.focus({ preventScroll: true }); if (from !== null && from !== undefined && again.setSelectionRange) again.setSelectionRange(from, from) }
  }
  function take(r) {
    if (r?.structuredContent) { data = r.structuredContent; error = "" }
    // A check that failed has something to draw. A tool that could not work has only its reason.
    if (r?.isError && !r.structuredContent) error = words(r)
    show()
  }
  window.addEventListener("message", ({ source, data: m }) => {
    if (source !== window.parent && source !== null || m?.jsonrpc !== "2.0") return
    if (m.id !== undefined && m.method === undefined) { const w = waiting.get(m.id); waiting.delete(m.id); if (w) m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); return }
    switch (m.method) {
      case "ui/notifications/tool-input": input = m.params?.arguments ?? {}; return
      case "ui/notifications/tool-result": return take(m.params)
      case "ui/notifications/tool-cancelled": error = "It was stopped."; return show()
      case "ui/notifications/host-context-changed": return look(m.params)
      case "ui/resource-teardown": return post({ id: m.id, result: {} })
      case "ping": return post({ id: m.id, result: {} })
    }
  })

  /** Makes an element. Children are elements or text, never markup. */
  function h(tag, props, ...children) {
    const e = document.createElement(tag)
    for (const [k, v] of Object.entries(props ?? {})) if (typeof v === "function") e.addEventListener(k, v); else if (k === "key") e.dataset.key = v; else if (v === true) e.setAttribute(k, ""); else if (v !== false && v !== undefined && v !== null) e.setAttribute(k, v)
    e.append(...children.flat(9).filter((c) => c !== undefined && c !== null && c !== false && c !== ""))
    return e
  }
  const MARKS = { asks: ["!", "Waits for you"], working: ["◐", "Working"], queued: ["○", "Waiting"], waiting: ["○", "Not run yet"], paused: ["‖", "Paused"], done: ["✓", "Passed"], ready: ["✓", "Ready"], failed: ["✗", "Failed"], lost: ["?", "No verdict"], stopped: ["–", "Stopped"], skipped: ["–", "Not run here"], tolerated: ["✓", "Failed, and that is allowed"], unfinished: ["!", "Not finished"], missing: ["?", "Folder is gone"] }

  return {
    h, look, show, words: (s) => MARKS[s]?.[1] ?? s,
    get input() { return input }, get error() { return error }, set error(e) { error = e; show() },
    mark: (s) => h("span", { class: `mark ${s}`, role: "img", "aria-label": MARKS[s]?.[1] ?? s }, MARKS[s]?.[0] ?? "·"),
    /** Uses a tool and gives its data. `quiet` leaves the page as it is when that fails. */
    async call(name, args, quiet = false) {
      try {
        const r = await ask("tools/call", { name, arguments: args })
        if (r?.isError && !r.structuredContent) throw new Error(words(r))
        if (!quiet) error = ""
        return r?.structuredContent ?? { text: words(r) }
      } catch (e) { if (quiet) return undefined; error = e.message; show(); throw e }
    },
    set data(d) { data = d; show() },
    /** Keeps small things such as which row is open. They come back with the page. */
    keep(change) { Object.assign(state, change); show(); clearTimeout(saving); saving = setTimeout(() => ask("ui/set-view-state", { state }).catch(() => {}), 200) },
    open: (url) => ask("ui/open-link", { url }).catch((e) => { error = e.message; show() }),
    time: (ms) => ms === undefined ? "" : ms < 950 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : ms < 3600000 ? `${Math.floor(ms / 60000)} min ${Math.round(ms % 60000 / 1000)} s` : `${Math.floor(ms / 3600000)} h ${Math.round(ms % 3600000 / 60000)} min`,
    ago: (at) => { const s = Math.max(0, (Date.now() - at) / 1000); return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} days ago` },
    size: (kb) => kb === undefined ? "" : kb < 1024 ? `${kb} KB` : kb < 1048576 ? `${Math.round(kb / 1024)} MB` : `${(kb / 1048576).toFixed(1)} GB`,
    count: (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`,
    /** Looks again from time to time, but only while someone can see it. */
    every(ms, work) { setInterval(() => { if (document.visibilityState === "visible" && ready && data) void work(data) }, ms) },
    async start(d) {
      draw = d
      const r = await ask("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "smithers", version: "1.0.0" }, appCapabilities: {} })
      look(r?.hostContext); state = r?.hostContext?.viewState ?? {}; ready = true
      post({ method: "ui/notifications/initialized", params: {} }); show()
      let tall = 0
      new ResizeObserver(() => { const height = Math.ceil(document.documentElement.getBoundingClientRect().height); if (height !== tall) { tall = height; post({ method: "ui/notifications/size-changed", params: { width: innerWidth, height } }) } }).observe(document.documentElement)
    }
  }
})()
const { h, mark, time, count } = Kit
