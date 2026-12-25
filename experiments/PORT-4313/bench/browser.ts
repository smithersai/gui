/** Real Chromium: the shipped surface, xterm.js and this one doing the same work, plus the end-user task by keyboard.
 *  bun bench/browser.ts GUI_ROOT SDK_ROOT CMP_DIR CHROME [SCREENSHOT_DIR] */
import { readFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { serve } from "../demo/serve.ts"
import { originalSurfaceScript } from "./original.ts"

const [gui, sdk, cmp, chrome, shots] = process.argv.slice(2) as [string, string, string, string, string?]
const { chromium } = require(`${cmp}/node_modules/playwright-core`)
const server = await serve(), url = `http://127.0.0.1:${server.port}/`
const browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox"] })
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`) }
const open = async (path: string, options = {}) => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, ...options })
  page.on("pageerror", (e: Error) => check("no page errors", false, e.message))
  await page.goto(url + path)
  await page.waitForFunction("globalThis.surface")
  return page
}
try {
  // The optional renderer is imported by bare name, which no browser can resolve and the build does not bundle.
  {
    const page = await open("?frames=1&idle")
    const why = await page.evaluate(`import("ghostty-effect").then(() => "loaded", (e) => e.message)`)
    check("shipped main.ts can never load its full terminal (same import, real browser)", why !== "loaded", why)
    await page.close()
  }

  // The job: find a failure that was on screen for 0.64 s, long ago, using only the keyboard.
  {
    const page = await open("?frames=20000&idle")
    const needle = (await page.evaluate("planted"))[0] as string
    check("the failure is no longer on screen", !(await page.locator(".reel-screen").innerText()).includes(needle))
    await page.getByRole("searchbox", { name: "Find anything that was on screen" }).focus()
    await page.keyboard.type(needle.slice(0, 26))
    await page.keyboard.press("Enter")
    await page.locator(".reel-row.hit").waitFor()
    const hit = await page.locator(".reel-row.hit").innerText()
    check("keyboard search shows the exact screen it was on", hit.includes(needle), hit.trim())
    check("the whole frame came back, not just the line", (await page.locator(".reel-screen").innerText()).includes("Working…"))
    if (shots) await page.screenshot({ path: `${shots}/found.png` })
    const took = await page.evaluate(`(async () => {
      const out = [], slider = document.querySelector("input[type=range]")
      for (let i = 0; i < 200; i++) {
        const t = performance.now()
        slider.value = String(Math.floor(surface.reel.end * ((i * 0.618034) % 1))); slider.dispatchEvent(new Event("input"))
        await new Promise((r) => requestAnimationFrame(r)); document.body.offsetHeight
        out.push(performance.now() - t)
      }
      return out.sort((a, b) => a - b) })()`)
    check("dragging the timeline, slider to laid-out screen, p50/p95/max ms", took[190] < 50, `${took[100].toFixed(1)}/${took[190].toFixed(1)}/${took[199].toFixed(1)}`)
    await page.getByRole("button", { name: "Live" }).click()
    await page.waitForFunction(`document.querySelector(".reel-screen.live")`)
    await page.evaluate("surface.onInput((d) => (globalThis.sent = (globalThis.sent ?? '') + d))")
    await page.keyboard.type("ls é")
    await page.keyboard.press("ArrowUp"); await page.keyboard.press("Control+c"); await page.keyboard.press("Enter")
    check("typing reaches the program", (await page.evaluate("sent")) === "ls é\x1b[A\x03\r", JSON.stringify(await page.evaluate("sent")))
    await page.evaluate("surface.setReadOnly(true)"); await page.keyboard.type("nope"); await page.keyboard.press("Enter")
    check("a viewer cannot type", (await page.evaluate("sent")) === "ls é\x1b[A\x03\r")
    await page.locator(".reel-screen").hover(); await page.mouse.wheel(0, -400)
    await page.waitForFunction(`!document.querySelector(".reel-screen.live")`)
    check("the wheel scrolls back through a full-screen program", true)
    const tree = await page.locator("#t").ariaSnapshot()
    check("assistive technology sees text, history controls and a log", ["Terminal screen", "Working…", "Position in terminal history", "log"].every((s) => tree.includes(s)))
    await page.close()
  }
  // A phone: tapping must focus something that raises a keyboard.
  {
    const page = await open("?frames=50&idle", { viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true })
    await page.locator(".reel-screen").tap()
    const reelEl = await page.evaluate("document.activeElement.tagName")
    await page.addScriptTag({ content: originalSurfaceScript(gui, sdk) })
    const old = await page.evaluate(`(() => { const d = document.createElement("div"); d.style.height = "300px"; document.body.prepend(d); const s = originalSurface(d, { readOnly: false }); s.focus(); return document.activeElement.tagName + (document.activeElement.isContentEditable ? "+editable" : "") })()`)
    check("tapping focuses an editable element, so a phone keyboard opens", reelEl === "TEXTAREA", `reel ${reelEl}, shipped ${old}`)
    await page.close()
  }

  // Same flood into each surface in a page: does the page stay usable?
  const xjs = readFileSync(`${cmp}/node_modules/@xterm/xterm/lib/xterm.js`), xcss = readFileSync(`${cmp}/node_modules/@xterm/xterm/css/xterm.css`, "utf8")
  for (const [name, make] of [
    ["shipped", `originalSurface(host, { readOnly: true })`],
    ["xterm.js", `(() => { const t = new Terminal({ cols: 120, rows: 36, scrollback: 1000 }); t.open(host); return { write: (d) => t.write(d), flushed: () => new Promise((r) => t.write("", r)) } })()`],
    ["reel", `surface`],
  ] as const) {
    const page = await open("?frames=1&idle")
    if (name === "shipped") await page.addScriptTag({ content: originalSurfaceScript(gui, sdk) })
    if (name === "xterm.js") { await page.addStyleTag({ content: xcss }); await page.addScriptTag({ content: xjs.toString() }) }
    const got = await page.evaluate(`(async () => {
      if (${name !== "reel"}) document.querySelector(".reel").remove()
      const host = document.getElementById("t"), s = ${make}
      const chunk = (n) => { let c = ""; for (let i = 0; c.length < 4096; i++) c += "\\x1b[2m[" + (n * 50 + i) + "]\\x1b[0m compiling \\x1b[32mpackage-" + i + "\\x1b[0m module ok\\r\\n"; return c }
      const chunks = Array.from({ length: 1500 }, (_, n) => chunk(n)), gaps = []
      let last = performance.now(), on = true
      const tick = () => { const n = performance.now(); gaps.push(n - last); last = n; if (on) requestAnimationFrame(tick) }
      requestAnimationFrame(tick)
      const t0 = performance.now()
      for (const c of chunks) { s.write(c); await new Promise((r) => { const m = new MessageChannel(); m.port1.onmessage = r; m.port2.postMessage(0) }) } // one socket message per task
      await s.flushed?.()
      const total = performance.now() - t0
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); on = false
      gaps.sort((a, b) => a - b)
      return { mb: chunks.join("").length / 1e6, total, p95: gaps[Math.floor(gaps.length * 0.95)], max: gaps.at(-1) } })()`)
    console.log(`     flood ${name.padEnd(9)} ${got.mb.toFixed(1)} MB in ${got.total.toFixed(0)} ms (${(got.mb / got.total * 1e3).toFixed(1)} MB/s), frame gap p95 ${got.p95.toFixed(0)} ms, max ${got.max.toFixed(0)} ms`)
    await page.close()
  }
  const kb = (b: Uint8Array | string) => `${(gzipSync(b, { level: 9 }).length / 1024).toFixed(1)} KB`
  const js = await (await fetch(url + "demo.js")).text()
  console.log(`     download, gzipped: reel ${kb(readFileSync(new URL("../build/reel.wasm", import.meta.url)))} wasm + ${kb(js)} script; xterm.js ${kb(xjs)} script + ${kb(xcss)} css, before any history feature`)
} finally { await browser.close(); server.stop(true) }
console.log(failed ? `${failed} checks failed` : "all browser checks passed")
process.exitCode = failed ? 1 : 0
