// Reuse the browser test runner from web/apps/sh. See README for standalone checks.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { after, before, test } from "node:test"

const require = createRequire(new URL("../web/apps/sh/package.json", import.meta.url))
const { chromium } = require(process.env.SITE_PLAYWRIGHT || "@playwright/test")
const url = new URL("index.html", import.meta.url).href
let browser
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.SITE_CHROMIUM })
})
after(async () => browser?.close())

async function open(t, options) {
  const page = await browser.newPage(options)
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", error => errors.push(error.message))
  page.on("request", request => {
    if (!request.url().startsWith("file:")) errors.push(request.url())
  })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.goto(url)
  await page.evaluate(() => document.fonts.ready)
  return page
}

test("the native review leads in both themes and the paired browser matches the theme", async t => {
  const page = await open(t, { hasTouch: true })
  const preview = page.locator("figure img")
  assert.ok(await preview.isVisible())
  assert.equal(await preview.getAttribute("src"), "studio-mac.webp")
  assert.equal(await page.locator(".preview").getAttribute("href"), "studio-mac.webp")
  assert.deepEqual(await preview.evaluate(img => [img.naturalWidth, img.naturalHeight]), [2240, 1440])
  assert.ok(await page.locator("picture img").isHidden())
  await page.locator("#browser summary").press("Enter")
  // Open both disclosures so the target and layout checks include their contents.
  await page.locator("#checks summary").press("Enter")
  await page.locator("picture img").scrollIntoViewIfNeeded()
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme })
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), colorScheme)
    await page.waitForFunction(name => {
      const image = document.querySelector("picture img")
      return image.currentSrc.endsWith(name) && image.complete && image.naturalWidth === 2560 && image.naturalHeight === 2080
    }, `review-${colorScheme}.webp`)
    for (const width of [280, 310, 311, 320, 390, 480, 481, 670, 671, 768, 791, 900, 901, 1280, 1920]) {
      await page.setViewportSize({ width, height: 800 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      assert.equal(await page.locator(".wordmark").evaluate(el => el.offsetHeight), 44)
      assert.ok(await page.evaluate(() =>
        [...document.querySelectorAll("header a, main a, button, summary, footer a")].every(el =>
          el.offsetWidth >= 44 && el.offsetHeight >= 44)), `Targets at ${width}px`)
      assert.ok(await page.locator(".keys kbd").evaluateAll(keys => keys.every(key =>
        key.scrollWidth <= key.clientWidth && key.parentElement.scrollWidth <= key.parentElement.clientWidth
      )), `Shortcuts clipped at ${width}px`)
      assert.ok(await page.locator(".terminal").evaluateAll(panels => panels.every(panel => {
        const button = panel.querySelector(".copy").getBoundingClientRect()
        const commands = panel.querySelector("pre")
        return commands.scrollWidth <= commands.clientWidth && commands.getBoundingClientRect().top >= button.bottom
      })), `Commands clipped or covered at ${width}px`)
    }
  }
})

test("drafting precedes setup and project tests are opt-in even without scripts", async t => {
  const page = await open(t, { javaScriptEnabled: false, viewport: { width: 320, height: 640 } })
  const request = page.getByRole("region", { name: "Your first request" })
  const flow = await request.innerText()
  assert.match(flow, /editable local draft.*F8.*never submits.*Set up.*Git repository.*Start.*model/s)
  assert.match(flow, /Smithers, what changed\?.*files changed.*lines were added or removed/s)
  assert.match(flow, /Smithers, show evidence.*logs.*only checks for merge markers/s)
  assert.match(flow, /failed check’s log.*Add failure to request.*draft.*Remove private details before sending/s)
  const keys = request.getByRole("list", { name: "Mac shortcuts" })
  assert.deepEqual(await keys.locator("kbd").evaluateAll(caps =>
    caps.map(cap => (cap.querySelector(".sr") ?? cap).textContent)
  ), ["F8", "Shift F8", "Command O", "Command P", "Command Return", "Command K", "Shift Command D", "Shift Command E"])

  const checks = page.locator("#checks")
  const description = checks.locator("p")
  assert.ok(await description.isHidden())
  await checks.locator("summary").press("Enter")
  assert.ok(await description.isVisible())
  const guidance = await description.innerText()
  assert.match(guidance, /Opt in.*command.*source files.*cfbox.*Cloudflare.*Charges may apply/s)
  assert.match(guidance, /build file.*approve its path.*SHA-256.*committed contents/s)
  assert.ok(await page.locator("picture img").isHidden())
  await page.keyboard.press("Tab")
  const guide = checks.getByRole("link", { name: "Project check guide" })
  assert.ok(await guide.evaluate(el => el.matches(":focus-visible")))
  assert.equal(await guide.getAttribute("href"), "https://github.com/smithersai/gui/tree/main/studio#run-a-project-check")
  await page.keyboard.press("Shift+Tab")
  await page.keyboard.press("Space")
  assert.ok(await description.isHidden())
})

test("the keyboard reaches both setup sections without motion", async t => {
  const page = await open(t, { reducedMotion: "reduce", viewport: { width: 390, height: 700 } })
  await page.keyboard.press("Tab")
  await page.keyboard.press("Enter")
  assert.ok(await page.locator("main").evaluate(el => el.matches(":focus")))
  await page.keyboard.press("Tab")
  assert.ok(await page.locator('a[href="#mac"]').evaluate(el => el.matches(":focus-visible")))
  for (const id of ["mac", "browser"]) {
    await page.locator(`a[href="#${id}"]`).press("Enter")
    assert.ok(await page.locator(`#${id}`).evaluate(el => el.matches(":focus-visible")))
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0)
  }
})

test("keyboard navigation opens the product menu and returns focus", async t => {
  const page = await open(t, { viewport: { width: 320, height: 480 } })
  await page.keyboard.press("Tab")
  assert.ok(await page.locator(".skip").evaluate(el => el.matches(":focus-visible")))
  const opener = page.getByRole("button", { name: "Smithers products" })
  await opener.press("ArrowDown")
  const links = page.getByRole("navigation", { name: "Smithers products" }).getByRole("link")
  assert.equal(await links.count(), 10)
  for (const [i, link] of (await links.all()).entries()) {
    if (i > 0) await page.keyboard.press("Tab")
    assert.ok(await link.evaluate(el => el.matches(":focus-visible")))
    assert.match(await link.getAttribute("href"), /^https:\/\//)
  }
  await page.keyboard.press("Escape")
  assert.ok(await opener.evaluate(el => el.matches(":focus-visible")))
  assert.equal(await links.count(), 0)
})

test("each button copies just its own commands, even when they wrap", async t => {
  const page = await open(t, { viewport: { width: 320, height: 640 } })
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  async function copy(id) {
    const section = page.locator(id)
    await section.getByRole("button", { name: "Copy" }).press("Enter")
    await section.getByRole("button", { name: "Copied" }).waitFor()
    const commands = await page.evaluate(() => navigator.clipboard.readText())
    assert.equal(commands, await section.locator("code").textContent())
    return commands.split(" &&\n")
  }
  const mac = page.locator("#mac")
  assert.match(await mac.locator(".bar").innerText(), /macOS 27/)
  assert.match(await mac.innerText(), /macOS 26.*guide.*SQLite 3\.51\.3 or newer/s)
  const build = await copy("#mac")
  assert.deepEqual(build, [
    "git clone https://github.com/smithersai/gui",
    "cd gui/studio/host",
    "bun install --frozen-lockfile --ignore-scripts",
    "cd ..",
    "mac/bundle.sh ~/Applications",
    'open ~/Applications/"Smithers Studio.app"',
  ])
  const readme = await readFile(new URL("../studio/README.md", import.meta.url), "utf8")
  for (const line of [build[2], build[4]]) assert.ok(readme.split("\n").includes(line), line)
  assert.deepEqual(await copy("#browser"), [
    '(cd ~/Applications/"Smithers Studio.app"/Contents',
    "  Helpers/bun --no-install Resources/studio/host/src/main.js pair)",
  ])
})

test("if the clipboard refuses, only the requested commands are selected", async t => {
  const page = await open(t)
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError") }
  })
  for (const id of ["mac", "browser"]) {
    const section = page.locator(`#${id}`)
    await section.getByRole("button", { name: "Copy" }).press("Enter")
    await section.getByRole("button", { name: "Press ⌘C" }).waitFor()
    assert.equal(await page.evaluate(() => getSelection().toString()), await section.locator("code").textContent())
  }
})

test("without JavaScript the commands, links and limits are readable", async t => {
  const page = await open(t, { javaScriptEnabled: false, viewport: { width: 320, height: 640 } })
  for (const selector of ["#commands", "#pair", "nav a", "figure img", ".keys", ".limits", "footer a"]) {
    assert.ok(await page.locator(selector).first().isVisible())
  }
  const limits = await page.locator(".limits").innerText()
  assert.match(limits, /Opus runs used a temporary test bridge.*haven’t tested Set up end to end with a real account/s)
  assert.match(limits, /microphone and speech recognition access.*untested with a live microphone/s)
  assert.match(limits, /ad hoc signature.*isn’t notarized/s)
  await page.locator("#browser summary").press("Enter")
  assert.ok(await page.locator("picture img").isVisible())
  assert.equal(await page.getByRole("button").count(), 0)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
})
