// Reuse the browser test runner from web/apps/sh. See README for standalone checks.
import assert from "node:assert/strict"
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

test("the request, diff and local result fit both themes without shifting", async t => {
  const page = await open(t, { hasTouch: true })
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme })
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), colorScheme)
    for (const width of [280, 320, 390, 768, 791, 900, 1280, 1920]) {
      await page.setViewportSize({ width, height: 800 })
      const review = page.locator(".review")
      const initial = await review.boundingBox()
      const run = page.getByRole("button", { name: "Run test" })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      assert.equal(await page.locator(".wordmark").evaluate(el => el.offsetHeight), 44)
      assert.ok(await page.evaluate(() =>
        [...document.querySelectorAll("header a, main a, button")].every(el =>
          el.offsetWidth >= 44 && el.offsetHeight >= 44)))
      await run.press("Enter")
      const verdict = await page.locator(".review [role=status]").textContent()
      assert.match(verdict, /Before\s+Failed\s+09:10 → 09:45/)
      assert.match(verdict, /After\s+Passed\s+09:45 → 09:10/)
      assert.equal((await review.boundingBox()).height, initial.height, `Review height at ${width}px`)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      await page.getByRole("button", { name: "Show diff" }).press("Space")
      assert.ok(await page.locator("#diff").isVisible())
      assert.ok(await run.evaluate(el => el === document.activeElement))
    }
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

test("the bundled audio plays only on request, pauses and resumes with reduced motion", async t => {
  const page = await open(t, { reducedMotion: "reduce" })
  assert.equal(await page.locator("audio").evaluate(el => el.paused && el.readyState === 0), true)
  await page.getByRole("button", { name: "Play example" }).press("Enter")
  await page.waitForFunction(() => document.querySelector("audio").currentTime > 0)
  assert.deepEqual(await page.evaluate(() => document.getAnimations().map(a => a.animationName)), [])
  await page.getByRole("button", { name: "Pause example" }).press("Space")
  assert.ok(await page.locator("audio").evaluate(el => el.paused))
  await page.getByRole("button", { name: "Resume" }).press("Enter")
  await page.getByRole("button", { name: "Play again" }).waitFor()
  assert.ok(await page.locator("audio").evaluate(el => el.ended))
})

test("playback failure leaves a transcript and a working test", async t => {
  const page = await open(t)
  await page.locator("audio").evaluate(el => { el.src = "missing.mp3" })
  await page.locator(".play").click()
  await page.getByText(/Audio unavailable/).waitFor()
  assert.ok(await page.locator("blockquote").isVisible())
  await page.locator(".run").click()
  assert.ok(await page.locator("#results").isVisible())
})

test("without JavaScript the recording, transcript, docs and diff are accessible", async t => {
  const page = await open(t, { javaScriptEnabled: false, viewport: { width: 320, height: 640 } })
  for (const selector of ["audio[controls]", "blockquote", "nav a", "#diff"]) {
    assert.ok(await page.locator(selector).first().isVisible())
  }
  assert.equal(await page.getByRole("button").count(), 0)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
})
