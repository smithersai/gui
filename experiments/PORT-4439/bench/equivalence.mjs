/**
 * Does a page styled by its exact sheet look the same as one styled by the whole sheet?
 *
 * Every computed property of every element and of its ::before, ::after and ::placeholder is compared between fresh
 * documents, for each page under each condition (names sorted: Chromium lists custom properties in no fixed order); the plain condition also compares screenshots byte for byte.
 * The broken sheets at the end must be caught, or the check proves nothing.
 */
import { chromium, document_, fixtures } from "./lib.mjs";

const { pages, generatedViews, fullSheet, presentationSheet, reportSheet, exactSheet } = await fixtures();
const hostCss = `*{box-sizing:content-box}#root a{color:purple}.host button{border-radius:0;padding:4px;text-transform:uppercase}.host .sui-card{gap:0}table{border-spacing:3px}`;

const conditions = {
  plain: {},
  phone: { width: 375 },
  dark: { theme: "dark" },
  states: { states: ["hover", "active", "focus", "focus-visible", "focus-within"] },
  "forced colours": { context: { forcedColors: "active" }, states: ["focus", "focus-visible"] },
  "reduced motion": { context: { reducedMotion: "reduce" } },
  "host styles": { host: hostCss, states: ["hover", "focus-visible"] },
};

const browser = await chromium.launch();

/** One string per element, holding every computed value, plus a screenshot. */
const picture = async (html, css, { width = 1280, theme = "light", states = [], host = "", context = {} }) => {
  const page = await browser.newPage({ viewport: { width, height: 900 }, ...context });
  await page.setContent(document_(`<style>${css}</style><style>${host}</style>`, `<div id="root" class="host">${html}</div>`, `data-theme="${theme}"`));
  if (states.length > 0) {
    const session = await page.context().newCDPSession(page);
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument", { depth: 0 });
    const { nodeIds } = await session.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "#root *" });
    await Promise.all(nodeIds.map((nodeId) => session.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: states })));
  }
  const elements = await page.evaluate(() => {
    // Compare where things end up: a forced state starts transitions, and a message fades in. Endless animations stop at their start.
    for (const animation of document.getAnimations()) {
      if (Number.isFinite(animation.effect.getComputedTiming().endTime)) animation.finish();
      else { animation.pause(); animation.currentTime = 0; }
    }
    const values = (element, pseudo) => { const style = getComputedStyle(element, pseudo); return Array.from(style).sort().map((name) => `${name}:${style.getPropertyValue(name)}`).join(";"); };
    return Array.from(document.querySelectorAll("body, #root *"), (element) =>
      [null, "::before", "::after", ...(element.matches("input, textarea") ? ["::placeholder"] : [])].map((pseudo) => values(element, pseudo)).join("|"));
  });
  const shot = states.length === 0 ? (await page.screenshot()).toString("base64") : "";
  await page.close();
  return { elements, shot };
};

/** Counts elements whose values differ, plus one for a differing screenshot, and notes what differed first. */
let note = "";
const differences = (a, b) => {
  const at = a.elements.flatMap((value, index) => value === b.elements[index] ? [] : [index]);
  if (at.length > 0) {
    const [one, two] = [a.elements[at[0]].split(/[;|]/), b.elements[at[0]].split(/[;|]/)];
    note ||= `element ${at[0]}: ${one.filter((value, index) => value !== two[index]).slice(0, 4)}`;
  }
  if (a.shot !== b.shot) note ||= "screenshot only";
  return at.length + (a.shot === b.shot ? 0 : 1);
};

let compared = 0, failures = 0;
const markup = [["null (whole twice)", generatedViews[0][1], fullSheet], ["short (fragments)", pages.short, reportSheet], ...Object.entries(pages).map(([name, html]) => [name, html, exactSheet(html)]),
  ...generatedViews.flatMap(([name, html]) => [[`view ${name}`, html, exactSheet(html)], [`view ${name} (fragments)`, html, presentationSheet]])];
const only = process.argv[2];
for (const [name, html, css] of markup.filter(([name]) => !only || name.startsWith(only))) {
  const counts = [];
  for (const [condition, options] of Object.entries(conditions)) {
    const [whole, part] = [await picture(html, fullSheet, options), await picture(html, css, options)];
    const count = differences(whole, part);
    compared += whole.elements.length;
    failures += count;
    counts.push(`${condition} ${count}/${whole.elements.length}${count > 0 ? ` [${note}]` : ""}`);
    note = "";
  }
  console.log(name.padEnd(26), counts.join(", "));
}

/** Rules one per line, so a broken sheet can be made by taking lines out or turning them round. */
const broken = {
  "a hover rule removed": (css) => css.replace(/^\.sui-button:hover \{.*$/m, ""),
  "rules with :not() dropped": (css) => css.split("\n").filter((line) => !line.includes(":not(")).join("\n"),
  "rules in reverse order": (css) => css.split(/\n(?=\.sui-)/).reverse().join("\n"),
  "phone rules dropped": (css) => css.replaceAll("(max-width:960px)", "(max-width:1px)"),
};
let missed = 0;
if (!only || only === "controls") for (const [name, breakIt] of Object.entries(broken)) {
  const html = pages.short, css = exactSheet(html), changed = breakIt(css);
  let caught = 0;
  for (const options of Object.values(conditions)) caught += differences(await picture(html, fullSheet, options), await picture(html, changed, options));
  if (caught === 0 || changed === css) missed++;
  console.log(`control: ${name.padEnd(28)} ${caught} differences ${caught > 0 && changed !== css ? "(caught)" : "(MISSED)"}`);
}
await browser.close();
console.log(`${compared} element comparisons, ${failures} differences, ${missed} broken sheets missed`);
process.exit(failures + missed > 0 ? 1 : 0);
