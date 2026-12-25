/**
 * First paint of a server-rendered page on a slow phone: 1.6 Mbit/s down, 150 ms per request, CPU four times slower.
 *
 *   today   the whole sheet inline in the HTML, as `<SmithersUiStyles withTheme />` renders it
 *   linked  the same string as a content-hashed file; `again` has it cached
 *   parts   the exported fragments of the components this page uses, inline: the current stack at its best on a first visit
 *   exact   only the rules the page can match, inline
 *
 * Variants take turns, so background load reaches all of them. Usage: node first-paint.mjs [samples]
 */
import { gzipSync } from "node:zlib";
import { chromium, document_, fixtures, load, serve, spread } from "./lib.mjs";

const samples = Number(process.argv[2] ?? 11);
const name = "short";
const { pages, fullSheet, reportSheet, exactSheet } = await fixtures();
const html = pages[name];
const zipped = (type, body, headers = {}) => ({ type, body: gzipSync(body), headers: { "content-encoding": "gzip", ...headers } });
const { origin, close } = await serve({
  "/today": () => zipped("text/html", document_(`<style data-smithers-ui="">${fullSheet}</style>`, html)),
  "/linked": () => zipped("text/html", document_("<link rel=\"stylesheet\" href=\"/ui.hash.css\">", html)),
  "/parts": () => zipped("text/html", document_(`<style data-smithers-ui="">${reportSheet}</style>`, html)),
  "/exact": () => zipped("text/html", document_(`<style data-smithers-ui="">${exactSheet(html)}</style>`, html)),
  "/ui.hash.css": () => zipped("text/css", fullSheet, { "cache-control": "public, max-age=31536000, immutable" }),
  "/empty": () => ({ type: "text/html", body: "<!doctype html><title>empty</title>" }),
});

const browser = await chromium.launch();
const visit = async (variant) => {
  const context = await browser.newContext({ viewport: { width: 412, height: 823 } });
  const page = await context.newPage();
  const path = variant === "again" ? "/linked" : `/${variant}`;
  if (variant === "again") { await page.goto(origin + path); await page.goto(`${origin}/empty`); }
  const session = await context.newCDPSession(page);
  await session.send("Network.enable");
  await session.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 1_600_000 / 8, uploadThroughput: 750_000 / 8 });
  await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  let bytes = 0;
  session.on("Network.loadingFinished", (event) => { bytes += event.encodedDataLength; });
  await page.goto(origin + path, { waitUntil: "load" });
  const paint = await page.evaluate(() => new Promise((resolve) => {
    new PerformanceObserver((list) => resolve(list.getEntriesByName("first-contentful-paint")[0].startTime)).observe({ type: "paint", buffered: true });
  }));
  await context.close();
  return { paint, bytes };
};

const results = { today: [], linked: [], again: [], parts: [], exact: [] };
const before = load();
for (let sample = -1; sample < samples; sample++) {
  for (const variant of Object.keys(results)) {
    const result = await visit(variant);
    if (sample >= 0) results[variant].push(result);
  }
}
console.log(`page ${name}, load before ${before}, after ${load()}`);
for (const [variant, runs] of Object.entries(results)) {
  const { p25, p50, p75, n } = spread(runs.map((run) => run.paint));
  console.log(variant.padEnd(7), `first contentful paint ${p50} ms (${p25} to ${p75}, n=${n}), ${spread(runs.map((run) => run.bytes)).p50} bytes`);
}
await browser.close();
close();
