/** @jsxImportSource react */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright";
import { renderToStaticMarkup } from "react-dom/server";
import { Button } from "../src/button";
import { SmithersUiStyles } from "../src/styles";

const markup = renderToStaticMarkup(
  <>
    <SmithersUiStyles withTheme />
    <Button variant="solid">New TODO</Button>
    <Button variant="link">History</Button>
    <Button variant="solid" disabled>Submit</Button>
    <Button asChild variant="solid"><a href="#new">New issue</a></Button>
    <Button asChild variant="ghost" disabled><a href="#back">Back to chat</a></Button>
  </>,
);

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

for (const colorScheme of ["light", "dark"] as const) {
  for (const forcedColors of ["none", "active"] as const) {
    test(`Button keyboard focus in ${colorScheme} mode with forced colors ${forcedColors}`, async () => {
      const page = await browser.newPage({ colorScheme, forcedColors, reducedMotion: "reduce", offline: true });
      try {
        const color = forcedColors === "active" ? "Highlight" : "var(--ring-border)";
        await page.setContent(`<!doctype html>${markup}<span id="ring" style="outline-color:${color}"></span>`);
        const expected = await page.locator("#ring").evaluate((element) => getComputedStyle(element).outlineColor);
        // Native disabled buttons are skipped. An aria-disabled link remains focusable.
        for (const label of ["New TODO", "History", "New issue", "Back to chat"]) {
          await page.keyboard.press("Tab");
          const focus = await page.getByText(label, { exact: true }).evaluate((element) => {
            const style = getComputedStyle(element);
            return {
              visible: element.matches(":focus-visible"),
              outline: style.outlineStyle,
              width: style.outlineWidth,
              offset: style.outlineOffset,
              color: style.outlineColor,
              shadow: style.boxShadow,
            };
          });
          expect(focus.visible, label).toBe(true);
          expect(focus.outline, label).toBe("solid");
          expect(focus.width, label).toBe("2px");
          expect(focus.offset, label).toBe("2px");
          expect(focus.color, label).toBe(expected);
          if (forcedColors === "none") expect(focus.shadow, label).not.toBe("none");
        }
      } finally { await page.close(); }
    });
  }
}

test("disabled buttons and slotted links keep their resting fill on hover and press", async () => {
  const page = await browser.newPage({ reducedMotion: "reduce", offline: true });
  try {
    await page.setContent(`<!doctype html>${markup}`);
    for (const label of ["Submit", "Back to chat"]) {
      const target = page.getByText(label, { exact: true });
      const fill = () => target.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
        return getComputedStyle(element).backgroundColor;
      });
      const rest = await fill();
      await target.hover();
      expect(await fill(), label).toBe(rest);
      await page.mouse.down();
      expect(await fill(), label).toBe(rest);
      await page.mouse.up();
    }
  } finally { await page.close(); }
});
