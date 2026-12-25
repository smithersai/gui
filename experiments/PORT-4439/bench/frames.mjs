/**
 * The cost of the sheet in sandboxed frames that cannot share or cache one.
 *
 * GeneratedView writes the theme and the whole sheet into each view's `srcdoc`. This page is a model of that, not the
 * component: it makes the same kind of frame (`sandbox="allow-scripts"`, inline style only) around the same markup, and
 * leaves out the bridge, the sanitizer and the runtime, whose cost is the same for every sheet. So the differences
 * between the sheets carry over, and the totals do not.
 *
 *   today      theme and whole sheet    fragments  the exported fragments of the components a view may import
 *   exact      only the rules this view can match
 *
 * Usage: node frames.mjs [samples] [frames] [cpu slowdown]
 */
import { chromium, document_, fixtures, load, serve, spread } from "./lib.mjs";

const samples = Number(process.argv[2] ?? 11), count = Number(process.argv[3] ?? 8), slowdown = Number(process.argv[4] ?? 4);
const { generatedViews, fullSheet, presentationSheet, exactSheet } = await fixtures();
const report = "requestAnimationFrame(()=>requestAnimationFrame(()=>parent.postMessage(document.body.scrollHeight,'*')))";
const frame = (css, html) => document_(
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><style>${css}</style>`,
  `${html}<script>${report}</script>`, "data-theme=\"light\"");
const views = Array.from({ length: count }, (_, index) => generatedViews[index % generatedViews.length][1]);
const documents = { today: views.map((html) => frame(fullSheet, html)), fragments: views.map((html) => frame(presentationSheet, html)), exact: views.map((html) => frame(exactSheet(html), html)) };

const { origin, close } = await serve({ "/": () => ({ type: "text/html", body: document_("", "<main style=\"display:grid;grid-template-columns:repeat(4,1fr)\"></main>") }) });
// One process for the page and its frames, so the slowdown reaches the frames too.
const browser = await chromium.launch({ args: slowdown > 1 ? ["--disable-features=IsolateSandboxedIframes", "--disable-site-isolation-trials"] : [] });
const show = async (srcdocs) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 2400 } });
  await page.goto(origin);
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate: slowdown });
  const time = await page.evaluate((srcdocs) => new Promise((resolve) => {
    let drawn = 0, first = 0;
    const start = performance.now();
    addEventListener("message", () => { drawn++; first ||= performance.now() - start; if (drawn === srcdocs.length) resolve({ first, all: performance.now() - start }); });
    for (const srcdoc of srcdocs) document.querySelector("main").append(Object.assign(document.createElement("iframe"), { srcdoc, sandbox: "allow-scripts" }));
  }), srcdocs);
  await page.close();
  return time;
};

const results = { today: [], fragments: [], exact: [] };
const before = load();
for (let sample = -1; sample < samples; sample++) for (const arm of Object.keys(results)) {
  const time = await show(documents[arm]);
  if (sample >= 0) results[arm].push(time);
}
console.log(`${count} frames, CPU ${slowdown}x slower, load before ${before}, after ${load()}`);
for (const [arm, runs] of Object.entries(results)) {
  const all = spread(runs.map((run) => run.all)), first = spread(runs.map((run) => run.first));
  console.log(arm.padEnd(10), `all drawn ${all.p50} ms (${all.p25} to ${all.p75}, n=${all.n}), first ${first.p50} ms, ${documents[arm].reduce((sum, text) => sum + text.length, 0)} characters`);
}
await browser.close();
close();
