/**
 * What a developer hosting the components gets: how many sheets a client-rendered page ends up with, what a strict
 * Content Security Policy does to each delivery, and what the sheet costs when many components mount on a slow CPU.
 *
 * Usage: node hosting.mjs [checks|mount] [samples] [rows]
 */
import { bundle, chromium, document_, fixtures, load, serve, spread } from "./lib.mjs";

const what = process.argv[2] ?? "checks", samples = Number(process.argv[3] ?? 11), rows = Number(process.argv[4] ?? 500);
const { fullSheet, exactSheet, styleHash } = await fixtures();
const script = await bundle("../fixtures/app.tsx", "app.js");
/** Classes a developer might list by hand for this page. `sui-status-pill` is a guess, and the badge's tone is missing. */
const guessed = "sui-card sui-card-header sui-card-title sui-card-content sui-button sui-button-default sui-status-pill";
const app = "<div id=\"app\"></div><script src=\"/app.js\"></script>";

/** Each host: what it puts in the HTML's head, whether React renders the sheet, and the strict policy it can set. */
const rendered = { markup: "" };
const exactHost = (markup) => ({ head: () => `<style data-smithers-ui="">${exactSheet(markup())}</style>`, styles: "host", policy: async () => `style-src 'self' ${await styleHash(exactSheet(markup()))}` });
const hosts = {
  documented: { head: () => "", styles: "react", policy: async () => "style-src 'self'" },
  "documented, hashed": { head: () => "", styles: "react", policy: async () => `style-src 'self' ${await styleHash(fullSheet)}` },
  "documented, once": { head: () => "<style data-smithers-ui=\"\"></style>", styles: "react", policy: async () => `style-src 'self' ${await styleHash(fullSheet)} ${await styleHash("")}` },
  linked: { head: () => "<link rel=\"stylesheet\" href=\"/ui.css\"><style data-smithers-ui=\"\"></style>", styles: "host", policy: async () => "style-src 'self'" },
  exact: exactHost(() => rendered.markup),
  "exact, guessed list": exactHost(() => guessed),
};

const browser = await chromium.launch();
/** Read once what the documented page renders, as a build step or a server render would. */
const scout = await serve({ "/": () => ({ type: "text/html", body: document_("", app) }), "/app.js": () => ({ type: "text/javascript", body: script }) });
const scouting = await browser.newPage();
await scouting.goto(`${scout.origin}/?rows=3`);
await scouting.evaluate("window.mount()");
rendered.markup = await scouting.evaluate(() => Array.from(document.querySelectorAll("#app > .sui-card"), (card) => card.outerHTML).join(""));
await scouting.close();
scout.close();

const { origin, close } = await serve({
  ...Object.fromEntries(await Promise.all(Object.entries(hosts).flatMap(([, host], index) => [false, true].map(async (strict) => {
    const policy = strict ? `default-src 'self'; ${await host.policy()}` : undefined;
    return [`/${index}${strict ? "/strict" : ""}`, () => ({ type: "text/html", body: document_(host.head(), app), headers: policy ? { "content-security-policy": policy } : {} })];
  })))),
  "/app.js": () => ({ type: "text/javascript", body: script }),
  "/ui.css": () => ({ type: "text/css", body: fullSheet }),
});

const open = async (path) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(origin + path);
  return page;
};
const look = "[...document.querySelectorAll('.sui-card, .sui-card *')].map((e) => { const s = getComputedStyle(e); return [s.display, s.color, s.backgroundColor, s.borderRadius, s.padding, s.minHeight].join() }).join(';')";

if (what === "checks") {
  const reference = await open("/0?rows=3");
  await reference.evaluate("window.mount()");
  const styled = await reference.evaluate(look);
  await reference.close();
  for (const [index, [name, host]] of Object.entries(hosts).entries()) for (const strict of ["", "/strict"]) {
    const page = await open(`/${index}${strict}?rows=3&styles=${host.styles}`);
    await page.evaluate("window.mount()");
    const sheets = await page.evaluate(() => Array.from(document.styleSheets).filter((sheet) => sheet.cssRules.length > 0).map((sheet) => sheet.cssRules.length));
    const same = (await page.evaluate(look)) === styled;
    console.log(`${name.padEnd(20)} ${strict ? "strict policy" : "no policy    "}  live sheets ${sheets.length} (${sheets.join(" + ") || 0} rules)  ${same ? "styled" : "NOT styled as documented"}`);
    await page.close();
  }
} else {
  const results = Object.fromEntries(["documented", "documented, once", "linked", "exact"].map((name) => [name, []]));
  const before = load();
  for (let sample = -1; sample < samples; sample++) for (const name of Object.keys(results)) {
    const page = await open(`/${Object.keys(hosts).indexOf(name)}?rows=${rows}&styles=${hosts[name].styles}`);
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const time = await page.evaluate("window.mount()");
    if (sample >= 0) results[name].push(time);
    await page.close();
  }
  console.log(`${rows} cards mounted at once, CPU 4x slower, load before ${before}, after ${load()}`);
  for (const [name, times] of Object.entries(results)) {
    const { p25, p50, p75, n } = spread(times);
    console.log(name.padEnd(16), `mount to paint ${p50} ms (${p25} to ${p75}, n=${n})`);
  }
}
await browser.close();
close();
