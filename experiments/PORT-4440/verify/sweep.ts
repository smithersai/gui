/**
 * Rendered-pixel sweeps in Chromium.
 *
 *   node verify/sweep.ts brands [steps=33]   one live sheet, steps^3 nested brands per look
 *   node verify/sweep.ts compare [steps=9]   stock, static and live on the same brands, on :root
 *   node verify/sweep.ts palettes [look]     stock and live on the same whole-house palettes
 *   node verify/sweep.ts controls            broken sheets this sweep has to catch
 */
import { workflowUiStyles } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { topbar } from "../src/cssSolver.ts";
import { type BrandSeeds, paperSeed } from "../src/plan.ts";
import { solvePalette, staticBrandSheet } from "../src/staticPalette.ts";
import { launch, type Look, lookName, LOOKS, owed, readStrips, score, STRIP_WIDTH, stripCss, stripHtml } from "./chromium.ts";
import { AUDITED, UNLISTED } from "./pairs.ts";

/** The bridge the host guide documents, as seeds. Its border token is not text, so it has none. */
const hostSeeds: BrandSeeds = {
  bg: "var(--house-bg)", surface: "var(--house-surface)", text: "var(--house-text)", brand: "var(--house-accent)",
  success: "var(--house-success)", danger: "var(--house-danger)",
};

const [command = "compare", argument] = process.argv.slice(2);
const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;

/** An even grid over the sRGB cube, corners included. */
export function cube(steps: number): string[] {
  const at = (i: number) => (i * 255) / (steps - 1);
  const out: string[] = [];
  for (let r = 0; r < steps; r++) for (let g = 0; g < steps; g++) for (let b = 0; b < steps; b++) out.push(hex(at(r), at(g), at(b)));
  return out;
}

type Tally = { cases: number; failingCases: number; pairs: number; failingPairs: number; unlisted: number; worst: number; example: string; labels: Map<string, number> };
const tally = (): Tally => ({ cases: 0, failingCases: 0, pairs: 0, failingPairs: 0, unlisted: 0, worst: Infinity, example: "", labels: new Map() });
function add(t: Tally, name: string, strip: Parameters<typeof score>[0], look: Look): void {
  const a = score(strip, AUDITED, owed(look));
  const u = score(strip, UNLISTED, owed(look));
  t.cases += 1;
  t.pairs += AUDITED.length;
  t.failingPairs += a.failing.length;
  t.unlisted += u.failing.length;
  if (a.failing.length > 0) t.failingCases += 1;
  for (const label of [...a.failing, ...u.failing]) t.labels.set(label, (t.labels.get(label) ?? 0) + 1);
  if (a.worst < t.worst) [t.worst, t.example] = [a.worst, name];
}
const line = (label: string, t: Tally) => {
  console.log(
    `${label.padEnd(34)} cases failing ${t.failingCases}/${t.cases}  audited pairs failing ${t.failingPairs}/${t.pairs}  `
      + `unlisted pairs failing ${t.unlisted}/${t.cases * UNLISTED.length}  worst ${t.worst.toFixed(4)}:1 at ${t.example}`,
  );
  const most = [...t.labels].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l, n]) => `${l} (${n})`);
  if (most.length > 0) console.log(`${"".padEnd(34)} most often: ${most.join(", ")}`);
};

const browser = await launch();

/** Nested scopes under one sheet: many brands per screenshot. */
async function nested(sheet: string, seeds: readonly string[], look: Look): Promise<{ t: Tally; mismatches: number; furthest: number }> {
  const columns = 10;
  const perPage = 1000;
  const context = await browser.newContext({ ...look, viewport: { width: columns * STRIP_WIDTH, height: 420 } });
  const page = await context.newPage();
  const t = tally();
  let mismatches = 0;
  let furthest = 0;
  for (let at = 0; at < seeds.length; at += perPage) {
    const batch = seeds.slice(at, at + perPage);
    await page.setContent(
      `<style>${workflowUiStyles}\n${sheet}\n${stripCss}\nbody{display:flex;flex-wrap:wrap;align-content:flex-start;width:${columns * STRIP_WIDTH}px}</style>`
        + batch.map((s) => stripHtml(`data-brand style="--seed-brand:${s}"`)).join(""),
    );
    const strips = await readStrips(page, batch.length, columns);
    strips.forEach((strip, i) => {
      add(t, batch[i]!, strip, look);
      const expected = solvePalette({ brand: batch[i]! }, look.colorScheme, owed(look), look.contrast === "more" ? 3 : 1);
      const off = Math.max(...(["brand", "text-placeholder"] as const).flatMap((n) => strip[n]!.map((c, k) => Math.abs(c - expected[n][k]!))));
      if (off > 0) mismatches += 1;
      furthest = Math.max(furthest, off);
    });
  }
  await context.close();
  return { t, mismatches, furthest };
}

/** The same inputs through each sheet, set on the root element as a host would. */
async function rooted(
  look: Look,
  sheets: Readonly<Record<string, string | ((c: Readonly<Record<string, string>>) => string)>>,
  cases: readonly Readonly<Record<string, string>>[],
): Promise<Record<string, Tally>> {
  const out: Record<string, Tally> = {};
  for (const [name, sheet] of Object.entries(sheets)) {
    const context = await browser.newContext({ ...look, viewport: { width: STRIP_WIDTH, height: 8 } });
    const page = await context.newPage();
    await page.setContent(`<style>${workflowUiStyles}</style><style id="host"></style><style>${stripCss}</style>${stripHtml()}`);
    const t = tally();
    if (typeof sheet === "string") await page.evaluate((css) => { document.getElementById("host")!.textContent = css; }, sheet);
    for (const one of cases) {
      await page.evaluate(([vars, css]) => {
        for (const [k, v] of Object.entries(vars!)) document.documentElement.style.setProperty(`--house-${k}`, v as string);
        if (css) document.getElementById("host")!.textContent = css as string;
      }, [one, typeof sheet === "string" ? "" : sheet(one)] as const);
      const [strip] = await readStrips(page, 1, 1);
      add(t, Object.values(one).join(" "), strip!, look);
    }
    await context.close();
    out[name] = t;
  }
  return out;
}

const hsl = (h: number, s: number, l: number): string => {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => { const k = (n + h / 30) % 12; return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
  return hex(f(0), f(8), f(4));
};

/** Whole house palettes: pages across the usable lightness range, tinted and grey, with brands of every hue. */
export function palettes(scheme: "light" | "dark"): Record<string, string>[] {
  const pages = scheme === "light" ? [1, 0.97, 0.92, 0.85, 0.75] : [0, 0.08, 0.14, 0.2, 0.3];
  const out: Record<string, string>[] = [];
  for (const l of pages) {
    for (const [hue, s] of [[0, 0], [0, 0.3], [60, 0.3], [120, 0.3], [180, 0.3], [240, 0.3], [300, 0.3]] as const) {
      for (let brandHue = 0; brandHue < 360; brandHue += 60) {
        for (const brandLight of [0.25, 0.45, 0.65, 0.85]) {
          out.push({
            bg: hsl(hue, s, l),
            surface: hsl(hue, s, scheme === "light" ? Math.min(1, l + 0.03) : l + 0.04),
            text: hsl(hue, s / 2, scheme === "light" ? 0.1 : 0.93),
            border: scheme === "light" ? "rgba(0,0,0,.1)" : "rgba(255,255,255,.1)",
            accent: hsl(brandHue, 0.85, brandLight),
            // Status colours that already work on Paper, so stock is not marked down for a choice made here.
            success: paperSeed("success", scheme),
            danger: paperSeed("danger", scheme),
          });
        }
      }
    }
  }
  return out;
}

if (command === "brands") {
  const seeds = cube(Number(argument ?? 33));
  console.log(`${seeds.length} brands, chromium ${browser.version()}, live sheet, one declaration per brand`);
  for (const look of LOOKS) {
    const { t, mismatches, furthest } = await nested(brandSheet(), seeds, look);
    line(lookName(look), t);
    console.log(`${"".padEnd(34)} brand or placeholder pixel differing from the float64 reference: ${mismatches}/${seeds.length}, by at most ${furthest} of 255`);
  }
} else if (command === "compare") {
  const seeds = cube(Number(argument ?? 9)).map((accent) => ({ accent }));
  console.log(`${seeds.length} brands on :root, chromium ${browser.version()}`);
  for (const look of LOOKS) {
    const result = await rooted(look, {
      "stock, documented override": ":root:root:root { --brand:var(--house-accent); }",
      "static, solved ahead of time": ({ accent }) => staticBrandSheet({ brand: accent! }),
      "live, solved by the browser": brandSheet({ brand: "var(--house-accent)" }),
    }, seeds);
    console.log(lookName(look));
    for (const [name, t] of Object.entries(result)) line(`  ${name}`, t);
  }
} else if (command === "palettes") {
  // The seven-token bridge from docs/guides/style-a-host-application.md, verbatim in shape.
  const bridge = `:root, :root[data-theme='light'], :root[data-theme='dark'] { --bg:var(--house-bg); --text:var(--house-text); --surface:var(--house-surface); --border:var(--house-border); --brand:var(--house-accent); --success:var(--house-success); --danger:var(--house-danger); }
@media (prefers-color-scheme: dark) { :root:not([data-theme='light']) { --bg:var(--house-bg); --text:var(--house-text); --surface:var(--house-surface); --border:var(--house-border); --brand:var(--house-accent); --success:var(--house-success); --danger:var(--house-danger); } }`;
  for (const look of LOOKS.filter((l) => argument === undefined || lookName(l) === argument)) {
    const cases = palettes(look.colorScheme);
    const result = await rooted(look, { "stock, documented bridge": bridge, "live, solved by the browser": brandSheet(hostSeeds) }, cases);
    console.log(`${lookName(look)}: ${cases.length} palettes`);
    for (const [name, t] of Object.entries(result)) line(`  ${name}`, t);
  }
} else if (command === "controls") {
  const good = brandSheet();
  const change = (from: string | RegExp, to: string) => {
    const bad = good.replaceAll(from as string, to);
    if (bad === good) throw new Error(`control did not apply: ${from}`);
    return bad;
  };
  const broken: Record<string, string> = {
    "none (the real sheet)": good,
    "target 4.4 instead of 4.5": change("max(4.5, var(--contrast))", "4.4"),
    "rounds to nearest, not outward": change("+ .48*clamp(", "+ 0*clamp("),
    "budget sees only --surface": change(/--budget:[^;]+/g, "--budget:var(--surface)"),
    "green weight .6152, not .7152": change(".7152*g", ".6152*g"),
    "own wash left out": change(/--(brand|success|danger|warning|info):color\([^;]+/g, "--$1:var(--first-$1)"),
  };
  const seeds = cube(Number(argument ?? 9));
  for (const [name, sheet] of Object.entries(broken)) {
    const total = tally();
    for (const look of LOOKS.slice(0, 2)) {
      const { t } = await nested(sheet, seeds, look);
      total.cases += t.cases; total.failingCases += t.failingCases; total.pairs += t.pairs; total.failingPairs += t.failingPairs;
      total.unlisted += t.unlisted;
      if (t.worst < total.worst) [total.worst, total.example] = [t.worst, t.example];
    }
    line(name, total);
    const caught = total.failingCases + total.unlisted > 0;
    if (caught !== (name !== "none (the real sheet)")) { console.log("  ^ UNEXPECTED"); process.exitCode = 1; }
  }
  // The topbar only matters on tinted pages, so this one needs whole palettes.
  const look = LOOKS[3]!;
  const whole = brandSheet(hostSeeds);
  const flat = whole.replaceAll(topbar("var(--surface)", "var(--bg)"), "var(--surface)");
  if (flat === whole) throw new Error("control did not apply: topbar");
  const { topbarless } = await rooted(look, { topbarless: flat }, palettes(look.colorScheme));
  line(`topbar left out, ${lookName(look)}`, topbarless!);
  if (topbarless!.failingCases === 0) { console.log("  ^ UNEXPECTED"); process.exitCode = 1; }
} else {
  throw new Error(`unknown command ${command}`);
}
await browser.close();
