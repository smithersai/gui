import { expect, test } from "bun:test"
import { chromium } from "playwright"
import { workflowUiStyles } from "../src/index.ts"

test("primitive fields use a distinct edge and a solid keyboard outline", async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const colorScheme of ["light", "dark"] as const) {
      for (const forcedColors of ["none", "active"] as const) {
        const page = await browser.newPage({ colorScheme, forcedColors, reducedMotion: "reduce" })
        await page.setContent(`<!doctype html><style>${workflowUiStyles}</style>
          <main class="panel" style="color:var(--text-faint)">
            <input type="search" aria-label="Search">
            <textarea class="textarea" aria-label="Note"></textarea>
            <select aria-label="Sort"><option>Updated</option></select>
          </main>`)
        const edge = await page.locator("main").evaluate((panel) => getComputedStyle(panel).color)
        for (const selector of ["input", "textarea", "select"]) {
          const field = page.locator(selector)
          if (forcedColors === "none") {
            expect(await field.evaluate((el) => getComputedStyle(el).borderTopColor), selector).toBe(edge)
          }
          await page.keyboard.press("Tab")
          const focus = await field.evaluate((el) => {
            const style = getComputedStyle(el)
            return {
              visible: el.matches(":focus-visible"),
              outline: [style.outlineStyle, style.outlineWidth, style.outlineOffset],
              color: style.outlineColor,
              shadow: style.boxShadow
            }
          })
          expect(focus.visible, selector).toBe(true)
          expect(focus.outline, selector).toEqual(["solid", "2px", "2px"])
          expect(focus.color, selector).not.toBe("rgba(0, 0, 0, 0)")
          expect(focus.shadow === "none", selector).toBe(forcedColors === "active")
        }
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
}, 60_000)
