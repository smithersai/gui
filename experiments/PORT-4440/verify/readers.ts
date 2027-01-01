/**
 * What particular readers see on a real page, read from pixels.
 *
 *   node verify/readers.ts [axe-core path]
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Page } from "playwright";
import { contrastRatioOf, type Rgb, workflowUiStyles } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { launch, LOOKS, lookName, owed } from "./chromium.ts";
import { FOCUS_IDS, galleryHtml, SELECTED_IDS, TEXT_IDS } from "./gallery.ts";
import { type Pixels, readPng } from "./png.ts";

const require = createRequire(import.meta.url);
const browser = await launch();
const still = "*{transition:none!important;caret-color:transparent!important}";
const VIEW = { width: 1100, height: 760 };
const page = async (css: string, options: object): Promise<Page> => {
  const p = await (await browser.newContext({ viewport: VIEW, ...options })).newPage();
  await p.setContent(`<!doctype html><html lang="en"><head><title>Runs</title><style>${workflowUiStyles}</style><style>${css}</style><style>${still}</style></head><body>${galleryHtml}</body></html>`);
  return p;
};
const stockWith = (brand: string) => `:root:root:root { --brand:${brand}; }`;
const differing = (a: Pixels, b: Pixels): number => {
  let n = 0;
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) if (a.at(x, y).some((c, i) => c !== b.at(x, y)[i])) n += 1;
  return n;
};

/** Pixels a reader can see change: WCAG 2.2, 2.4.13 asks for 3:1 between the same pixel's two states. */
const visible = (a: Pixels, b: Pixels): number => {
  let n = 0;
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) if (contrastRatioOf(a.at(x, y), b.at(x, y)) >= 3) n += 1;
  return n;
};

console.log(`chromium ${browser.version()}`);
console.log("\n1. Adding the sheet with no brand: pixels that change on a stock Paper page");
for (const colorScheme of ["light", "dark"] as const) {
  const [a, b] = await Promise.all(["", brandSheet()].map(async (css) => readPng(await (await page(css, { colorScheme })).screenshot())));
  console.log(`   ${colorScheme}: ${differing(a!, b!)} of ${VIEW.width * VIEW.height}`);
}

console.log("\n2. Forced colours: pixels that change by 3:1 or more when a control takes keyboard focus, or a row is selected");
for (const [name, css] of [["stock", ""], ["live", brandSheet()]] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    const p = await page(css, { colorScheme, forcedColors: "active" });
    const around = async (id: string) => {
      const box = (await p.locator(`#${id}`).boundingBox())!;
      return readPng(await p.screenshot({ clip: { x: Math.floor(box.x) - 6, y: Math.floor(box.y) - 6, width: Math.ceil(box.width) + 12, height: Math.ceil(box.height) + 12 } }));
    };
    const changes: string[] = [];
    for (const id of FOCUS_IDS) {
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const before = await around(id);
      for (let i = 0; i < 20; i++) {
        await p.keyboard.press("Tab");
        if (await p.evaluate((want) => document.activeElement?.id === want, id)) break;
      }
      if (!(await p.evaluate((want) => document.activeElement?.id === want, id))) throw new Error(`Tab never reached ${id}`);
      changes.push(`${id} ${visible(before, await around(id))}`);
    }
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (const id of SELECTED_IDS) {
      const before = await around(id);
      await p.evaluate((i) => document.getElementById(i)!.classList.remove("active"), id);
      changes.push(`| ${id} selected ${visible(before, await around(id))}`);
    }
    console.log(`   ${name} ${colorScheme}: ${changes.join("  ")}`);
    await p.context().close();
  }
}

console.log("\n3. Real text at its real size, drawn at 8x: worst contrast between the glyph core and its ground");
const SCALE = 8;
/** The ground is the commonest colour in the box; the glyph core is the pixel furthest from it. */
async function textRatios(p: Page): Promise<[string, number][]> {
  const shot = readPng(await p.screenshot());
  const boxes = await p.evaluate((ids) =>
    ids.map((id) => {
      const element = document.getElementById(id)!;
      const range = document.createRange();
      const text = [...element.childNodes].find((n) => n.nodeType === 3 && n.textContent!.trim()) ?? element;
      range.selectNodeContents(text);
      const r = range.getBoundingClientRect();
      return [id, r.x, r.y, r.width, r.height] as const;
    }), TEXT_IDS);
  return boxes.map(([id, x, y, w, h]) => {
    const counts = new Map<number, number>();
    const pixels: Rgb[] = [];
    for (let j = Math.ceil(y * SCALE); j < Math.floor((y + h) * SCALE); j += 1) {
      for (let i = Math.ceil(x * SCALE); i < Math.floor((x + w) * SCALE); i += 1) {
        const c = shot.at(i, j);
        const key = (c[0] << 16) | (c[1] << 8) | c[2];
        if (!counts.has(key)) pixels.push(c);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const ground = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
    const under: Rgb = [ground >> 16, (ground >> 8) & 255, ground & 255];
    return [id, Math.max(...pixels.map((c) => contrastRatioOf(c, under)))];
  });
}
for (const brand of ["#ff3366", "#ffd400", "#1a1aff", "#00c853"]) {
  for (const look of LOOKS) {
    const cells: string[] = [];
    for (const [name, css] of [["stock", stockWith(brand)], ["live", brandSheet({ brand })]] as const) {
      const p = await page(css, { ...look, deviceScaleFactor: SCALE, viewport: { width: 1100, height: 560 } });
      const all = (await textRatios(p)).sort((a, b) => a[1] - b[1]);
      const low = all.filter(([, r]) => r < owed(look));
      cells.push(`${name} ${low.length}/${all.length} under ${owed(look)}, worst ${all[0]![1].toFixed(2)} (${all[0]![0]})`);
      await p.context().close();
    }
    console.log(`   ${brand} ${lookName(look).padEnd(21)} ${cells.join("   ")}`);
  }
}

const axePath = process.argv[2] ?? (() => { try { return require.resolve("axe-core/axe.min.js"); } catch { return undefined; } })();
console.log(`\n4. axe-core on the same page${axePath === undefined ? ": skipped, axe-core is not installed" : ""}`);
if (axePath !== undefined) {
  const axe = readFileSync(axePath, "utf8");
  for (const brand of ["#ff3366", "#ffd400", "#1a1aff"]) {
    for (const look of LOOKS) {
      const rule = look.contrast === "more" ? "color-contrast-enhanced" : "color-contrast";
      const cells: string[] = [];
      for (const [name, css] of [["stock", stockWith(brand)], ["live", brandSheet({ brand })]] as const) {
        const p = await page(css, look);
        await p.addScriptTag({ content: axe });
        const result = await p.evaluate(async (id) => {
          const r = await (globalThis as any).axe.run(document, { runOnly: { type: "rule", values: [id] }, rules: { [id]: { enabled: true } } });
          const count = (list: any[]) => list.reduce((n, v) => n + v.nodes.length, 0);
          return [count(r.violations), count(r.passes), count(r.incomplete), (globalThis as any).axe.version,
            r.violations.flatMap((v: any) => v.nodes.map((n: any) => n.target.join(" "))).slice(0, 3).join(", ")];
        }, rule);
        cells.push(`${name}: ${result[0]} violations, ${result[1]} passes, ${result[2]} undecided${result[0] ? ` (${result[4]})` : ""}`);
        await p.context().close();
      }
      console.log(`   ${brand} ${lookName(look).padEnd(21)} ${rule}  ${cells.join("  |  ")}`);
    }
  }
}
await browser.close();
