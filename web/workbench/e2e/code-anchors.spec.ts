import { expect, test } from "./fixtures"
import { requires } from "./target"

requires("codeStorage")

test("GitHub line anchors: scroll to a line and highlight a range", async ({ page }) => {
  const path = "/smithersai/smithers/blob/main/apps/mvp/PACKAGE.ts"
  await page.goto(`${path}#L72`)
  const selected = (n: number) => page.locator(`[data-line="${n}"][data-selected-line]`).first()
  await expect(selected(72)).toBeInViewport({ timeout: 60_000 })
  await page.goto(`${path}#L5-L12`)
  for (let n = 5; n <= 12; n++) await expect(selected(n)).toBeVisible({ timeout: 30_000 })
  await expect(selected(5)).toBeInViewport()
  await expect(selected(4)).toHaveCount(0)
  await expect(selected(13)).toHaveCount(0)
})

test("Markdown line links open the source and reveal the requested range", async ({ page }) => {
  const path = "/smithersai/smithers/blob/main/README.md"
  await page.goto(`${path}#L72-L75`)
  const file = page.locator('article[aria-label="README.md"]')
  const selected = (n: number) => file.locator(`[data-line="${n}"][data-selected-line]`).first()
  await expect(selected(72)).toBeInViewport({ timeout: 60_000 })
  for (let n = 73; n <= 75; n++) await expect(selected(n)).toBeVisible()
  await expect(selected(71)).toHaveCount(0)
  await expect(selected(76)).toHaveCount(0)

  await file.getByRole("button", { name: "Preview", exact: true }).click()
  await expect(file.locator(".sui-markdown-editor")).toBeVisible()
  await page.goto(`${path}#L5`)
  await expect(selected(5)).toBeInViewport()
  await expect(selected(72)).toHaveCount(0)
})
