/**
 * Opens the same files through each view in Chromium and measures what a reader meets.
 *
 *   node bench/run.mjs [--views current,skipped,windowed,editor,lens] [--files a,b] [--cpu 1,4] [--runs 5] [--line n] [--open-only]
 *
 * One JSON line per case, medians with [min, max], in ms from the click:
 *   text      the first frame with any of the file in it
 *   coloured  the first frame with syntax colours at the place opened
 *   whole     every line is in the page, so find in page can reach it (null: never)
 *   settled   every line is laid out, so the accessibility tree can hold it (null: never)
 *   blocked   main-thread time beyond 50 ms per task until the view is quiet; `longest` is the worst task
 * then, once per case unless `--open-only`: `find`, how many of 40 lines spread over the file the browser finds;
 * `heard`, the share of the file's text in the accessibility tree; `copied`, whether select all and copy give the
 * file back exactly; `scroll`, the worst frame gap in two seconds of wheel; `key`, the median and worst ms from an
 * arrow key to the frame that shows the next symbol.
 */
import { createRequire } from "node:module";
import { loadavg } from "node:os";
import { parseArgs } from "node:util";
import { serve } from "../scripts/serve.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const { values } = parseArgs({
  options: {
    views: { type: "string", default: "current,skipped,windowed,editor,lens" }, files: { type: "string", default: "PackageRunner.ts" },
    cpu: { type: "string", default: "1" }, runs: { type: "string", default: "5" }, line: { type: "string" }, "open-only": { type: "boolean", default: false },
    timeout: { type: "string", default: "90000" },
  },
});
const server = await serve();
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
const timeout = Number(values.timeout);

/** Runs in the page: opens the file and watches each frame until the view is quiet. */
const open = async ([view, limit]) => {
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
  const all = (selector) => document.querySelector(selector) ?? document.querySelector("diffs-container")?.shadowRoot?.querySelector(selector);
  const lens = () => document.querySelector(".lens")?.dataset;
  const reached = {
    text: () => all(".lens-row, .cm-line, [data-line], .sui-code-view pre"),
    coloured: () => (view === "lens" ? lens()?.colored : all(".cm-line span[class], [data-line] span[style]")),
    whole: () => (view === "lens" ? lens()?.complete !== undefined : all("[data-line], .sui-code-view pre")),
    settled: () => (view === "lens" ? lens()?.settled !== undefined : all("[data-line] span[style]")),
  };
  if (view === "windowed" || view === "editor") { delete reached.whole; delete reached.settled; }
  if (view === "skipped") delete reached.settled;
  if (view === "editor") delete reached.coloured;
  const at = {};
  window.show();
  while (Object.keys(at).length < Object.keys(reached).length) {
    await frame();
    const now = performance.now() - window.start;
    for (const [name, test] of Object.entries(reached)) if (at[name] === undefined && test()) at[name] = now;
    if (now > limit) break;
  }
  const quiet = performance.now();
  while (performance.now() - Math.max(quiet, ...window.tasks.map(([start, length]) => start + length)) < 1000) await frame();
  const long = window.tasks.filter(([start]) => start >= window.start - 5).map(([, length]) => length);
  return { ...at, blocked: long.reduce((sum, length) => sum + length - 50, 0), longest: Math.max(0, ...long) };
};

const squeeze = (text) => text.replace(/\s+/g, "");

const inspect = async (page, view) => {
  const find = await page.evaluate(() => {
    const lines = window.contents.split("\n").map((line) => line.trim()).filter((line) => line.length > 20 && line.length < 90 && !line.includes("\t"));
    const wanted = Array.from({ length: 40 }, (_, index) => lines[Math.floor((index + 0.5) * lines.length / 40)]);
    if (lines.length < 40) return null;
    return wanted.filter((line) => { getSelection().removeAllRanges(); return window.find(line, true, false, true); }).length;
  });
  await page.evaluate(() => getSelection().removeAllRanges());
  const session = await page.context().newCDPSession(page);
  const { nodes } = await session.send("Accessibility.getFullAXTree");
  await session.detach();
  const heard = squeeze(nodes.filter((node) => node.role?.value === "StaticText" && !node.ignored).map((node) => node.name?.value ?? "").join(""));
  const size = squeeze(await page.evaluate(() => window.contents)).length;

  await page.mouse.click(700, 401);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+c");
  const copied = await page.evaluate(async () => (await navigator.clipboard.readText()) === window.contents);
  await page.evaluate(() => getSelection().removeAllRanges());

  await page.evaluate(() => {
    window.gaps = [];
    let last = performance.now();
    const tick = () => { const now = performance.now(); window.gaps.push(now - last); last = now; window.ticking = requestAnimationFrame(tick); };
    window.ticking = requestAnimationFrame(tick);
  });
  for (let step = 0; step < 120; step++) { await page.mouse.wheel(0, 400); await page.waitForTimeout(16); }
  const scroll = await page.evaluate(() => { cancelAnimationFrame(window.ticking); return Math.max(...window.gaps); });

  let key = null;
  if (view === "current" || view === "lens") {
    key = await page.evaluate(async (view) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
      const target = document.querySelector(view === "lens" ? ".lens" : ".sui-code-view");
      target.focus();
      const waits = [];
      for (let press = 0; press < 15; press++) {
        await frame();
        const before = window.cursor;
        const start = performance.now();
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
        await frame();
        if (window.cursor !== before) waits.push(performance.now() - start);
      }
      waits.sort((a, b) => a - b);
      return waits.length === 0 ? "did not move" : { presses: waits.length, median: Math.round(waits[waits.length >> 1]), worst: Math.round(waits.at(-1)) };
    }, view);
  }
  return { find: find === null ? null : `${find}/40`, heard: +(heard.length / size).toFixed(3), copied, scroll: Math.round(scroll), key };
};

const spread = (samples) => {
  const known = samples.filter((sample) => sample !== undefined).sort((a, b) => a - b);
  if (known.length === 0) return null;
  return [known[known.length >> 1], known[0], known.at(-1)].map(Math.round);
};

for (const file of values.files.split(",")) for (const cpu of values.cpu.split(",")) for (const view of values.views.split(",")) {
  const samples = [];
  let extra = {};
  for (let run = 0; run < Number(values.runs); run++) {
    const page = await context.newPage();
    page.on("pageerror", (error) => console.error(view, file, error.message));
    page.setDefaultTimeout(timeout);
    const session = await context.newCDPSession(page);
    await page.goto(`${server.url}?${new URLSearchParams({ view, file, hold: "", follow: "", ...(values.line ? { line: values.line } : {}) })}`);
    await page.waitForFunction(() => window.loaded);
    if (cpu !== "1") await session.send("Emulation.setCPUThrottlingRate", { rate: Number(cpu) });
    samples.push(await page.evaluate(open, [view, timeout]));
    if (run === 0) {
      extra.elements = await page.evaluate(() => {
        const count = (root) => [...root.querySelectorAll("*")].reduce((sum, element) => sum + 1 + (element.shadowRoot ? count(element.shadowRoot) : 0), 0);
        return count(document);
      });
      if (!values["open-only"]) extra = { ...extra, ...await inspect(page, view) };
    }
    await page.close();
  }
  const timed = Object.fromEntries(["text", "coloured", "whole", "settled", "blocked", "longest"].map((name) => [name, spread(samples.map((sample) => sample[name]))]));
  console.log(JSON.stringify({ file, view, cpu: `${cpu}x`, ...(values.line ? { line: values.line } : {}), runs: samples.length, ...timed, ...extra, load: +loadavg()[0].toFixed(1) }));
}
await browser.close();
server.close();
