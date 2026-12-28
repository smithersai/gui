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

test("the page fits both themes from phone to desktop and shows the picture of its theme", async t => {
  const page = await open(t, { hasTouch: true })
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme })
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), colorScheme)
    await page.waitForFunction(name => {
      const image = document.querySelector("figure img")
      return image.currentSrc.endsWith(name) && image.complete && image.naturalWidth === 2560 && image.naturalHeight === 2080
    }, `review-${colorScheme}.webp`)
    for (const width of [280, 320, 390, 768, 791, 900, 1280, 1920]) {
      await page.setViewportSize({ width, height: 800 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      assert.equal(await page.locator(".wordmark").evaluate(el => el.offsetHeight), 44)
      assert.ok(await page.evaluate(() =>
        [...document.querySelectorAll("header a, main a, button")].every(el =>
          el.offsetWidth >= 44 && el.offsetHeight >= 44)), `Targets at ${width}px`)
      assert.ok(await page.evaluate(() => {
        const button = document.querySelector(".copy").getBoundingClientRect()
        const text = document.createRange()
        text.selectNodeContents(document.querySelector("#commands code"))
        return [...text.getClientRects()].every(line => line.top >= button.bottom || line.bottom <= button.top ||
          line.left + 160 <= button.left)
      }), `The button covers the start of a command at ${width}px`)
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

test("the button copies exactly the commands of the Studio readme", async t => {
  const page = await open(t)
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.getByRole("button", { name: "Copy" }).press("Enter")
  await page.getByRole("button", { name: "Copied" }).waitFor()
  const lines = (await page.evaluate(() => navigator.clipboard.readText())).trim().split("\n")
  assert.deepEqual(lines.slice(0, 2), ["git clone https://github.com/smithersai/gui", "cd gui/studio/host"])
  const readme = await readFile(new URL("../studio/README.md", import.meta.url), "utf8")
  assert.equal(lines.length, 4)
  for (const line of lines.slice(2)) assert.ok(readme.split("\n").includes(line), line)
})

test("without JavaScript the commands, links and limits are readable", async t => {
  const page = await open(t, { javaScriptEnabled: false, viewport: { width: 320, height: 640 } })
  for (const selector of ["#commands", "nav a", "figure img", ".facts", ".limits"]) {
    assert.ok(await page.locator(selector).first().isVisible())
  }
  assert.equal(await page.getByRole("button").count(), 0)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
})
