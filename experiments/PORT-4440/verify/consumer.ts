/**
 * The people this reaches: the component library's own rules, under host brands.
 *
 * `@smthrs/ui-css` resolves workspace imports, so dump its sheet first, from a
 * directory where both packages are installed:
 *
 *   bun -e 'import { uiCss } from "@smthrs/ui-css"; await Bun.write("/path/ui.css", uiCss)'
 *   node verify/consumer.ts /path/ui.css [steps=5]
 */
import { readFileSync } from "node:fs";
import { contrastRatioOf, type Rgb, workflowUiStyles } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { launch, LOOKS, lookName, owed } from "./chromium.ts";
import { readPng } from "./png.ts";

const [path, stepsArgument] = process.argv.slice(2);
if (path === undefined) throw new Error("usage: node verify/consumer.ts <ui.css> [steps=5]");
const uiCss = readFileSync(path, "utf8");
const steps = Number(stepsArgument ?? 5);

/** Components whose text or fill is a semantic colour, as the library marks them up. */
const PARTS: readonly (readonly [name: string, tag: "button" | "span" | "a", attributes: string])[] = [
  ["Button", "button", 'class="sui-button sui-button-default"'],
  ["Button solid", "button", 'class="sui-button sui-button-solid"'],
  ["Button destructive", "button", 'class="sui-button sui-button-destructive"'],
  ["Button link", "button", 'class="sui-button sui-button-link"'],
  ["Badge", "span", 'class="sui-badge sui-badge-default"'],
  ["Badge success", "span", 'class="sui-badge sui-badge-success"'],
  ["Badge warning", "span", 'class="sui-badge sui-badge-warning"'],
  ["Badge destructive", "span", 'class="sui-badge sui-badge-destructive"'],
  ["Notification count", "span", 'class="sui-notification-count" style="position:static"'],
  ["File tree, open file", "button", 'class="sui-file-tree-file" data-active="true"'],
  ["Approval risk, high", "span", 'class="sui-approval-risk" data-level="high"'],
  ["Approval risk, critical", "span", 'class="sui-approval-risk" data-level="critical"'],
  ["Breadcrumb link", "a", 'class="sui-breadcrumbs-link"'],
  ["Model badge", "span", 'class="sui-model-badge"'],
];
for (const [name, , markup] of PARTS) {
  for (const cls of /class="([^"]+)"/.exec(markup)![1]!.split(" ")) if (!uiCss.includes(`.${cls}`)) throw new Error(`${name}: the library has no .${cls}`);
}
const HEIGHT = 44;
const body = PARTS.map(([, tag, markup]) => `<div class="row"><${tag} ${markup}>Aa</${tag}></div>`).join("");
const harness = `body{min-width:0;min-height:0;background:var(--surface)}.row{height:${HEIGHT}px;padding:6px 10px;display:flex;align-items:center}*{transition:none!important}.ground .row *{-webkit-text-fill-color:transparent!important}`;

const at = (i: number) => Math.round((i * 255) / (steps - 1)).toString(16).padStart(2, "0");
const brands: string[] = [];
for (let r = 0; r < steps; r++) for (let g = 0; g < steps; g++) for (let b = 0; b < steps; b++) brands.push(`#${at(r)}${at(g)}${at(b)}`);

const browser = await launch();
console.log(`chromium ${browser.version()}, ${brands.length} brands, ${PARTS.length} component parts on --surface`);
for (const look of LOOKS) {
  for (const [name, css] of [["stock", ":root:root:root { --brand:var(--house-accent); }"], ["live", brandSheet({ brand: "var(--house-accent)" })]] as const) {
    const context = await browser.newContext({ ...look, viewport: { width: 220, height: HEIGHT * PARTS.length } });
    const page = await context.newPage();
    await page.setContent(`<html class="ground"><style>${workflowUiStyles}\n${uiCss}\n${css}\n${harness}</style><body>${body}</body></html>`);
    const under = new Map<string, { n: number; worst: number }>();
    let failing = 0;
    for (const brand of brands) {
      // Text goes transparent so the pixel at its middle is the ground; its colour is read computed.
      const parts = await page.evaluate((v) => {
        document.documentElement.style.setProperty("--house-accent", v);
        const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
        return [...document.querySelectorAll(".row > *")].map((el) => {
          const box = el.getBoundingClientRect();
          probe.fillStyle = getComputedStyle(el).color;
          probe.fillRect(0, 0, 1, 1);
          return { x: box.x + box.width / 2, y: box.y + box.height / 2, text: [...probe.getImageData(0, 0, 1, 1).data].slice(0, 3) };
        });
      }, brand);
      const shot = readPng(await page.screenshot());
      parts.forEach((p, i) => {
        const r = contrastRatioOf(p.text as unknown as Rgb, shot.at(Math.floor(p.x), Math.floor(p.y)));
        if (r >= owed(look)) return;
        failing += 1;
        const u = under.get(PARTS[i]![0]) ?? { n: 0, worst: Infinity };
        under.set(PARTS[i]![0], { n: u.n + 1, worst: Math.min(u.worst, r) });
      });
    }
    await context.close();
    const most = [...under].sort((a, b) => b[1].n - a[1].n).slice(0, 5).map(([part, u]) => `${part} ${u.n} (worst ${u.worst.toFixed(2)})`);
    console.log(`${lookName(look).padEnd(22)} ${name.padEnd(5)} ${failing}/${brands.length * PARTS.length} under ${owed(look)}:1${most.length ? `: ${most.join(", ")}` : ""}`);
  }
}
await browser.close();
