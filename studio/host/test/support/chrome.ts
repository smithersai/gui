/**
 * Drives a real Chrome over its DevTools protocol. Input arrives as trusted events, the way a person's
 * mouse and keyboard do. The browser has a profile of its own and can only reach this computer.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const PROGRAMS = [
  process.env.STUDIO_CHROME ?? "", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/google-chrome", "/usr/bin/chromium"
]
const FLAGS = [
  "--headless=new", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--use-mock-keychain",
  "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions", "--mute-audio",
  "--hide-scrollbars", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"
]

type Fields = Record<string, unknown>
type Call = (method: string, params?: Fields, session?: string) => Promise<Fields>

export class Chrome {
  private constructor(readonly call: Call, readonly pages: Map<string, Tab>, readonly close: () => Promise<void>) {}

  static async open(): Promise<Chrome> {
    const program = PROGRAMS.find((path) => path !== "" && existsSync(path))
    if (program === undefined) throw new Error("These tests need Google Chrome")
    const profile = mkdtempSync(join(tmpdir(), "studio-chrome-"))
    const child = spawn(program, [...FLAGS, `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] })
    const ended = new Promise<void>((done) => child.once("exit", () => done()))
    const address = await new Promise<string>((done, fail) => {
      let text = ""
      child.stderr.on("data", (chunk: Buffer) => {
        text += chunk.toString()
        const found = /DevTools listening on (ws:\S+)/.exec(text)?.[1]
        if (found !== undefined) done(found)
      })
      child.once("exit", () => fail(new Error("Chrome did not start")))
    })
    const socket = new WebSocket(address)
    await new Promise((done) => { socket.onopen = done })
    const waiting = new Map<number, PromiseWithResolvers<Fields>>()
    const pages = new Map<string, Tab>()
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data))
      if (message.id === undefined) return pages.get(message.sessionId)?.take(message.method, message.params)
      const call = waiting.get(message.id)
      waiting.delete(message.id)
      if (message.error === undefined) call?.resolve(message.result)
      else call?.reject(new Error(message.error.message))
    }
    let last = 0
    const call: Call = (method, params = {}, sessionId) => {
      const answer = Promise.withResolvers<Fields>()
      waiting.set(last += 1, answer)
      socket.send(JSON.stringify({ id: last, method, params, sessionId }))
      return answer.promise
    }
    return new Chrome(call, pages, async () => {
      socket.close()
      child.kill("SIGKILL")
      await ended
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    })
  }

  async visit(url: string, size: { width: number; height: number } = { width: 1280, height: 810 }): Promise<Tab> {
    const { targetId } = await this.call("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await this.call("Target.attachToTarget", { targetId, flatten: true })
    const tab = new Tab((method, params) => this.call(method, params, String(sessionId)))
    this.pages.set(String(sessionId), tab)
    for (const domain of ["Page", "Runtime", "Log", "Network"]) await tab.call(`${domain}.enable`)
    await tab.call("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: false })
    await tab.call("Page.navigate", { url })
    return tab
  }
}

export class Tab {
  /** Everything the page did wrong: exceptions, refused loads and console errors. */
  readonly problems: string[] = []
  constructor(readonly call: (method: string, params?: Fields) => Promise<Fields>) {}

  take(method: string, params: Record<string, any>): void {
    if (method === "Runtime.exceptionThrown") this.problems.push(String(params.exceptionDetails?.exception?.description))
    if (method === "Log.entryAdded" && params.entry?.level === "error") this.problems.push(String(params.entry.text))
  }

  async read<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
    if (exceptionDetails !== undefined) throw new Error(`The page could not run ${expression}`)
    return (result as { value: T }).value
  }

  text = (): Promise<string> => this.read("document.body?.innerText ?? ''")

  async until(what: string, expression: string, limitMs = 20_000): Promise<void> {
    for (const end = Date.now() + limitMs; !(await this.read<boolean>(`Boolean(${expression})`).catch(() => false)); await Bun.sleep(10)) {
      if (Date.now() > end) throw new Error(`Waited too long until ${what}. The page shows:\n${await this.text()}`)
    }
  }

  shows = (text: string, limitMs?: number): Promise<void> =>
    this.until(`the page shows ${text}`, `document.body.innerText.includes(${JSON.stringify(text)})`, limitMs)

  /** Clicks the only visible, enabled control with this name. */
  async click(name: string): Promise<void> {
    const find = `(() => {
      const named = [...document.querySelectorAll("button, summary, a")].filter((item) =>
        item.innerText.trim().replace(/\\s+/g, " ").startsWith(${JSON.stringify(name)}) && item.checkVisibility() && !item.disabled)
      const inside = document.querySelector("dialog[open]")
      const found = named.filter((item) => inside === null || inside.contains(item))
      if (found.length !== 1) return null
      found[0].scrollIntoView({ block: "nearest" })
      const { x, y, width, height } = found[0].getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    })()`
    await this.until(`one control is named ${name}`, find)
    const at = await this.read<{ x: number; y: number }>(find)
    await this.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...at })
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.call("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 })
    }
  }

  async type(selector: string, text: string): Promise<void> {
    await this.until(`${selector} exists`, `document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`)
    await this.read(`{ const field = document.querySelector(${JSON.stringify(selector)}); field.focus(); field.select?.() }`)
    await this.call("Input.insertText", { text })
  }

  /** The list of a native menu belongs to macOS, so this sets the value and tells the page. */
  async pick(label: string, option: string): Promise<void> {
    const menu = `document.querySelector('select[aria-label=${JSON.stringify(label)}]')`
    const value = `[...(${menu}?.options ?? [])].find((item) => item.text.includes(${JSON.stringify(option)}) && !item.disabled)?.value`
    await this.until(`${label} offers ${option}`, value)
    await this.read(`{ const menu = ${menu}; menu.value = ${value}; for (const name of ["input", "change"]) menu.dispatchEvent(new Event(name, { bubbles: true })) }`)
  }

  async picture(path: string): Promise<void> {
    const { data } = await this.call("Page.captureScreenshot", { format: "png" })
    writeFileSync(path, Buffer.from(String(data), "base64"))
  }
}
