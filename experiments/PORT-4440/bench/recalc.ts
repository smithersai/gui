/**
 * What solving in the browser costs: the first styled frame, a brand change on a
 * page that is already up, and a page that shows many brands at once.
 *
 *   node bench/recalc.ts [rows=2000] [rounds=30]
 */
import { loadavg } from "node:os";
import { workflowUiStyles } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { staticBrandSheet } from "../src/staticPalette.ts";
import { launch } from "../verify/chromium.ts";

const rows = Number(process.argv[2] ?? 2000);
const rounds = Number(process.argv[3] ?? 30);
const states = ["ok", "running", "failed", "warn", "info"];
const list = Array.from({ length: rows }, (_, i) =>
  `<button class="workflow-run-row${i % 7 === 0 ? " active" : ""}"><span class="workflow-run-main"><span class="workflow-run-id">run-${i}</span><span class="workflow-run-meta">12 steps</span></span><span class="badge ${states[i % 5]}">state</span></button>`
).join("");

const sheets = {
  "stock override": ":root:root:root { --brand:var(--house-accent, #0f766e); }",
  "static literals": staticBrandSheet({ brand: "#0f766e" }),
  "live": brandSheet({ brand: "var(--house-accent, #0f766e)" }),
  "live, unregistered": brandSheet({ brand: "var(--house-accent, #0f766e)" }, { register: false }),
};
const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const show = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b);
  return `${median(s).toFixed(2)} ms (${s[Math.floor(s.length * 0.1)]!.toFixed(2)} to ${s[Math.floor(s.length * 0.9)]!.toFixed(2)})`;
};

const browser = await launch();
const first: Record<string, number[]> = {};
const change: Record<string, number[]> = {};
console.log(`chromium ${browser.version()}, ${rows} rows, ${rows * 6} elements, ${rounds} rounds, load ${loadavg().map((l) => l.toFixed(2)).join(" ")}`);
for (let round = 0; round < rounds; round++) {
  // Interleaved, and rotated so no sheet always runs first.
  const names = Object.keys(sheets) as (keyof typeof sheets)[];
  for (const name of [...names.slice(round % names.length), ...names.slice(0, round % names.length)]) {
    if (name === "live, unregistered" && round % 4 !== 0) continue; // A second or more each.
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.setContent(`<style>${workflowUiStyles}</style><div id="list" class="workflow-runs"></div>`);
    const [a, b] = await page.evaluate(([css, html]) => {
      const styled = () => { document.body.getBoundingClientRect(); for (const el of document.querySelectorAll("#list .badge")) getComputedStyle(el).color; };
      document.getElementById("list")!.innerHTML = html!;
      const sheet = document.createElement("style");
      sheet.textContent = css!;
      const t0 = performance.now();
      document.head.append(sheet);
      styled();
      const t1 = performance.now();
      const times: number[] = [];
      for (const brand of ["#ff3366", "#1a1aff", "#ffd400", "#00c853", "#8844ff"]) {
        const s = performance.now();
        document.documentElement.style.setProperty("--house-accent", brand);
        styled();
        times.push(performance.now() - s);
      }
      return [t1 - t0, times.sort((x, y) => x - y)[2]!] as const;
    }, [sheets[name], list] as const);
    (first[name] ??= []).push(a);
    (change[name] ??= []).push(b);
    await page.close();
  }
}
for (const name of Object.keys(sheets)) {
  console.log(`${name.padEnd(20)} n ${first[name]!.length}  sheet added to styled page ${show(first[name]!).padEnd(32)} brand changed ${name === "static literals" ? "needs a new sheet" : show(change[name]!)}`);
}

// 200 cards, each a different customer's brand, five badges on a card.
const tenants = Array.from({ length: 200 }, (_, i) => `#${((i * 7919 + 0x3366ff) & 0xffffff).toString(16).padStart(6, "0")}`);
const cards = (attributes: (brand: string, i: number) => string) =>
  tenants.map((b, i) => `<section class="card" ${attributes(b, i)}>${states.map((s) => `<span class="badge ${s}">${s}</span>`).join("")}</section>`).join("");
const wall = {
  "static literals": [
    tenants.map((brand, i) => staticBrandSheet({ brand }, `[data-tenant='${i}']`)).join("\n"),
    cards((_, i) => `data-tenant="${i}"`),
  ],
  "live": [brandSheet(), cards((b) => `data-brand style="--seed-brand:${b}"`)],
} as const;
const walls: Record<string, number[]> = {};
for (let round = 0; round < rounds; round++) {
  const entries = Object.entries(wall);
  for (const [name, [css, html]] of round % 2 === 0 ? entries : entries.reverse()) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.setContent(`<style>${workflowUiStyles}</style><main></main>`);
    (walls[name] ??= []).push(await page.evaluate(([css, html]) => {
      const t0 = performance.now();
      const sheet = document.createElement("style");
      sheet.textContent = css!;
      document.head.append(sheet);
      document.querySelector("main")!.innerHTML = html!;
      document.body.getBoundingClientRect();
      for (const el of document.querySelectorAll(".badge")) getComputedStyle(el).color;
      return performance.now() - t0;
    }, [css, html] as const));
    await page.close();
  }
}
for (const [name, times] of Object.entries(walls)) console.log(`${name.padEnd(20)} 200 brands on one page, first styled frame ${show(times)}`);
console.log(`load after ${loadavg().map((l) => l.toFixed(2)).join(" ")}`);
await browser.close();
