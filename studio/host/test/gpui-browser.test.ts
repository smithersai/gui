/**
 * The GPUI client in a real Chrome, with its real WebAssembly, a real canvas and a real host. The model is
 * scripted, and nothing here asks it anything. Build the client first, so that the host serves it.
 *
 *   STUDIO_TEST_GPUI=1 bun --no-install test ./test/gpui-browser.test.ts
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { Chrome, type Tab } from "./support/chrome.ts"
import { launch, makePlace } from "./support/hosts.ts"

const ENABLED = process.env.STUDIO_TEST_GPUI === "1"
/** The page gives up by itself after 30 seconds, and then it says why. */
const OPENING_MS = 40_000
setDefaultTimeout(120_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Everything on the page that outlives it, leaves it or can be read from it. */
const PLACES = `({
  storage: JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, history.state, window.name]),
  address: location.href,
  document: document.documentElement.outerHTML,
  fields: [...document.querySelectorAll("input, textarea")].map((field) => field.value).join("\\n")
})`

async function open() {
  const place = makePlace()
  cleanups.push(place.remove)
  const host = await launch(place.home, place.project, 0)
  cleanups.push(host.kill)
  const built = await fetch(`${host.url}/gpui/studio_browser.js`)
  if (!built.ok) throw new Error("The host does not serve /gpui/studio_browser.js. Build the GPUI client first")
  const chrome = await Chrome.open()
  cleanups.push(chrome.close)
  // Chrome itself keeps the microphone off, whatever the page asks for.
  await chrome.call("Browser.setPermission", { permission: { name: "microphone" }, setting: "denied", origin: host.url })

  const tab = await chrome.visit("about:blank")
  const events: string[] = []
  const take = tab.take.bind(tab)
  tab.take = (method, params) => {
    take(method, params)
    // Rust reports its errors and panics through the console.
    if (method === "Runtime.consoleAPICalled" && params.type === "error") tab.problems.push(JSON.stringify(params.args))
    // The greeting has to carry the code, so the frames of the socket are the one place where it belongs.
    if (!method.startsWith("Network.webSocketFrame")) events.push(JSON.stringify([method, params]))
  }
  await tab.call("Emulation.setFocusEmulationEnabled", { enabled: true })
  await tab.call("Page.navigate", { url: `${host.url}/gpui/index.html` })

  return {
    tab, code: host.tokens.web,
    /** Whether the page has opened a socket yet. */
    dialled: () => events.some((event) => event.startsWith(`["Network.webSocketCreated"`)),
    /** The code stayed private, the browser reported nothing, and neither the microphone nor a model was used. */
    settled: async (): Promise<void> => {
      const places = { ...await tab.read<Record<string, string>>(PLACES), events: events.join("\n") }
      // Only the names of the places are compared, because a failure prints what it compares. This also comes
      // first, so that the problems are printed only once they are known to be free of the code.
      const leaks = Object.entries(places).filter(([, text]) => text.includes(host.tokens.web)).map(([name]) => name)
      expect(leaks).toEqual([])
      expect(tab.problems).toEqual([])
      expect(await tab.read<string>(`navigator.permissions.query({ name: "microphone" }).then(({ state }) => state)`)).toBe("denied")
      expect(place.prompts()).toEqual([])
    }
  }
}

async function connect(tab: Tab, code: string): Promise<void> {
  await tab.type("#pairing-token", code)
  await tab.click("Connect")
}

/** The page hides its gate after the host's first snapshot. The title of the document comes from the GPUI window. */
const ready = (tab: Tab): Promise<void> =>
  tab.until("GPUI owns the window", `document.querySelector("#gate").hidden && ["Smithers", "Smithers Studio"].includes(document.title)`, OPENING_MS)

/**
 * The size of the canvas in device pixels, from the same observer that GPUI asks. It is measured, because an
 * emulated scale changes `devicePixelRatio` but does not reach this box in every Chrome.
 */
const DEVICE_PIXELS = `new Promise((done) => new ResizeObserver(([entry], observer) => {
  observer.disconnect()
  const [{ inlineSize, blockSize }] = entry.devicePixelContentBoxSize
  done([inlineSize, blockSize])
}).observe(document.querySelector("canvas"), { box: "device-pixel-content-box" }))`

/**
 * Waits for a frame that fills the canvas, and returns its size. The style sheet stretches the canvas, but only
 * a frame that GPUI draws changes how many pixels it holds. The text area has the focus even before the first
 * one, when the composer does not take keys yet, so nothing may be typed until this returns.
 */
async function drawn(tab: Tab): Promise<number[]> {
  const size = await tab.read<number[]>(DEVICE_PIXELS)
  await tab.until(`GPUI draws ${size.join(" × ")} pixels`,
    `(({ width, height }) => [width, height].join() === "${size.join()}")(document.querySelector("canvas"))`)
  return size
}

/** The text of every new request that this tab keeps. Each name holds a digest of the code, never the code. */
const DRAFTS = `Object.entries(sessionStorage)
  .filter(([name]) => /^studio\\.gpui\\.draft\\.v1\\/[0-9a-f]{64}\\/new$/.test(name))
  .map(([, draft]) => JSON.parse(draft).text)`

/** Presses real keys, and waits until the composer holds the whole draft and the tab keeps it as its only one. */
async function write(tab: Tab, keys: string, draft: string): Promise<void> {
  for (const key of keys) {
    await tab.call("Input.dispatchKeyEvent", { type: "keyDown", key, code: `Key${key.toUpperCase()}`, text: key })
    await tab.call("Input.dispatchKeyEvent", { type: "keyUp", key, code: `Key${key.toUpperCase()}` })
  }
  // GPUI cancels each key press and later copies its own draft into the text area. The words are there only
  // if the composer took them.
  await tab.until(`the composer holds ${draft}`, `document.querySelector("textarea").value === "${draft}"`)
  // The page stores an edit a moment later, so this waits as well.
  await tab.until(`the tab keeps ${draft}`, `JSON.stringify(${DRAFTS}) === '["${draft}"]'`)
}

/** How many colours the window shows. An empty canvas has one, and the soft edges of text have many. */
async function colours(tab: Tab): Promise<number> {
  const { data } = await tab.call("Page.captureScreenshot", { format: "png" })
  return tab.read<number>(`(async () => {
    const bytes = Uint8Array.from(atob("${data}"), (letter) => letter.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }))
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d")
    context.drawImage(image, 0, 0)
    return new Set(new Uint32Array(context.getImageData(0, 0, image.width, image.height).data.buffer)).size
  })()`)
}

test.if(ENABLED)("a wrong code never opens Studio, and a retry with the right one does", async () => {
  const { code, dialled, settled, tab } = await open()
  // The page can tell that this is no code, so it asks nobody.
  await connect(tab, "not a pairing code")
  await tab.shows("Copy just the pairing code and try again.")
  expect(await tab.read<string>(`document.querySelector("#pairing-token").getAttribute("aria-invalid")`)).toBe("true")
  expect(dialled()).toBe(false)

  // This one could be right, so only the host can refuse it. Had the page been ready for even a moment, its
  // heading would be "Studio stopped".
  await connect(tab, "x".repeat(code.length))
  await tab.shows("Studio couldn’t open", OPENING_MS)
  await tab.shows("copy the pairing code for")
  expect(dialled()).toBe(true)

  await tab.click("Try again")
  await connect(tab, code)
  await ready(tab)
  await settled()
})

test.if(ENABLED)("GPUI draws the window, follows its size, takes the keyboard and keeps a draft across a reload", async () => {
  const { code, settled, tab } = await open()
  await connect(tab, code)
  await ready(tab)
  // The hidden text area is how GPUI receives keys. Its invisible probes for the safe area do not count.
  const visible = `[...document.body.children].filter((item) => item.checkVisibility({ visibilityProperty: true })).map((item) => item.localName)`
  expect(await tab.read<string[]>(visible)).toEqual(["canvas", "textarea"])

  const [width, height] = await drawn(tab)
  await tab.call("Emulation.setDeviceMetricsOverride", { width: 1024, height: 720, deviceScaleFactor: 2, mobile: false })
  await tab.until("Chrome has the new size", `innerWidth === 1024 && innerHeight === 720 && devicePixelRatio === 2`)
  const resized = await drawn(tab)
  expect(resized[0]).not.toBe(width)
  expect(resized[1]).not.toBe(height)

  await write(tab, "slug", "slug")
  expect(await colours(tab)).toBeGreaterThan(16)
  await settled()

  // The code was only ever in memory, so a reload asks for it again.
  await tab.call("Page.reload")
  await tab.shows("Connect to your host")
  await settled()

  // The same code finds the same draft. GPUI leaves the text area empty until the next edit, so more typing is
  // what proves that the composer restored the first word, with the caret at its end.
  await connect(tab, code)
  await ready(tab)
  expect(await drawn(tab)).toEqual(resized)
  await write(tab, "gish", "sluggish")
  expect(await colours(tab)).toBeGreaterThan(16)
  await settled()
})
