/**
 * Colour vision deficiency, as Chromium's own emulation paints it.
 *
 * Contrast: the audited pairs again, after simulation. Separation: the two most
 * alike status colours, by CIEDE2000, for Paper and for a cube of host brands.
 *
 *   node verify/vision.ts [culori directory]
 */
import { createRequire } from "node:module";
import { contrastRatioOf, type Rgb, workflowUiStyles } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { TINTED } from "../src/plan.ts";
import { launch, LOOKS, lookName, owed, readStrips, score, STRIP_WIDTH, stripCss, stripHtml, type Strip } from "./chromium.ts";
import { AUDITED } from "./pairs.ts";

const culori = createRequire(import.meta.url)(process.argv[2] ?? "culori");
const ciede2000 = culori.differenceCiede2000();
const apart = (a: Rgb, b: Rgb): number =>
  ciede2000({ mode: "rgb", r: a[0] / 255, g: a[1] / 255, b: a[2] / 255 }, { mode: "rgb", r: b[0] / 255, g: b[1] / 255, b: b[2] / 255 });

// Published CIEDE2000 test data (Sharma, Wu, Dalal 2005, table 1), so a wrong metric cannot pass unnoticed.
for (const [a, b, expected] of [
  [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425], [[50, 2.5, 0], [73, 25, -18], 27.1492], [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
] as const) {
  const lab = (c: readonly number[]) => ({ mode: "lab65", l: c[0], a: c[1], b: c[2] });
  if (Math.abs(ciede2000(lab(a), lab(b)) - expected) > 5e-5) throw new Error(`CIEDE2000 disagrees with its published data at ${expected}`);
}

const VISIONS = ["none", "protanopia", "deuteranopia", "tritanopia", "achromatopsia"] as const;
const closest = (strip: Strip) => {
  let low = { d: Infinity, pair: "" };
  TINTED.forEach((a, i) => TINTED.slice(i + 1).forEach((b) => {
    const d = apart(strip[a]!, strip[b]!);
    if (d < low.d) low = { d, pair: `${a}/${b}` };
  }));
  return low;
};

const browser = await launch();
const brands: string[] = [];
for (const r of [0, 64, 128, 191, 255]) for (const g of [0, 64, 128, 191, 255]) for (const b of [0, 64, 128, 191, 255]) {
  brands.push(`#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`);
}
console.log(`chromium ${browser.version()} setEmulatedVisionDeficiency; Paper, then ${brands.length} host brands`);
for (const look of LOOKS) {
  console.log(lookName(look));
  for (const vision of VISIONS) {
    const cells: string[] = [];
    for (const [name, css] of [["stock", ":root:root:root { --brand:var(--house-accent, var(--unset)); }"], ["live", brandSheet({ brand: "var(--house-accent)" })]] as const) {
      const context = await browser.newContext({ ...look, viewport: { width: STRIP_WIDTH, height: 8 } });
      const page = await context.newPage();
      await (await context.newCDPSession(page)).send("Emulation.setEmulatedVisionDeficiency", { type: vision });
      const paper = look.colorScheme === "light" ? "#0f766e" : "#45c4b2";
      const read = async (accent: string): Promise<Strip> => {
        await page.evaluate((v) => document.documentElement.style.setProperty("--house-accent", v), accent);
        return (await readStrips(page, 1, 1))[0]!;
      };
      await page.setContent(`<style>${workflowUiStyles}\n${css}\n${stripCss}</style>${stripHtml()}`);
      const own = await read(paper);
      const { worst, failing } = score(own, AUDITED, owed(look));
      const c = closest(own);
      let confused = 0;
      let low = 0;
      for (const brand of brands) {
        const strip = await read(brand);
        if (Math.min(...TINTED.slice(1).map((s) => apart(strip.brand!, strip[s]!))) < 5) confused += 1;
        if (contrastRatioOf(strip.brand!, strip["surface-2"]!) < owed(look)) low += 1;
      }
      cells.push(`${name}: ${String(failing.length).padStart(2)} pairs under, worst ${worst.toFixed(2)}, closest ${c.pair} ${c.d.toFixed(1)}; brands under ${low}, near a status ${confused}`);
      await context.close();
    }
    console.log(`  ${vision.padEnd(14)} ${cells.join("  |  ")}`);
  }
}
await browser.close();
