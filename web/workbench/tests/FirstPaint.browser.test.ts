import { readFileSync } from "node:fs"
import { chromium } from "@playwright/test"
import { expect, test } from "vitest"

test("the first paint covers the app only until it joins the page flow", async () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  const style = html.match(/<style>[\s\S]*?<\/style>/)![0]
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ offline: true })
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme })
      for (const theme of ["", "light", "dark"]) {
        await page.setContent(style + '<main id="first-paint">Title</main>')
        const paint = await page.locator("#first-paint").evaluate((element, theme) => {
          if (theme) document.documentElement.dataset.theme = theme
          const before = getComputedStyle(element).backgroundColor
          element.setAttribute("data-placed", "")
          return { before, after: getComputedStyle(element).backgroundColor }
        }, theme)
        expect(paint.before).not.toBe("rgba(0, 0, 0, 0)")
        expect.soft(paint.after, [colorScheme, theme || "system"].join("/")).toBe("rgba(0, 0, 0, 0)")
      }
    }
  } finally {
    await browser.close()
  }
})
