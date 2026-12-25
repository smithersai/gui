/** Paint token strips in Chromium and read them back as pixels. */
import { createRequire } from "node:module";
import type { Browser, Page } from "playwright";
import { contrastRatioOf, type Rgb } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { type Pair, PAINT_NAMES, PAINTS } from "./pairs.ts";
import { readPng } from "./png.ts";

const require = createRequire(import.meta.url);
export const launch = (): Promise<Browser> => (require("playwright") as typeof import("playwright")).chromium.launch({
    // Chromium's own update checks are not part of any measurement here.
    args: ["--disable-background-networking", "--disable-component-update"],
  });

export type Look = { readonly colorScheme: "light" | "dark"; readonly contrast: "no-preference" | "more" };
export const LOOKS: readonly Look[] = [
  { colorScheme: "light", contrast: "no-preference" },
  { colorScheme: "dark", contrast: "no-preference" },
  { colorScheme: "light", contrast: "more" },
  { colorScheme: "dark", contrast: "more" },
];
export const lookName = (l: Look) => `${l.colorScheme}${l.contrast === "more" ? " + more contrast" : ""}`;
/** What each look owes the reader. */
export const owed = (l: Look) => (l.contrast === "more" ? 7 : 4.5);

const CELL = 4;
export const STRIP_WIDTH = PAINT_NAMES.length * CELL;

export const stripCss = `
body { min-width:0; min-height:0; }
.strip { display:flex; width:${STRIP_WIDTH}px; height:${CELL}px; background:var(--bg); overflow:hidden; }
.strip i { display:block; width:${CELL}px; height:${CELL}px; flex:none; }
${PAINT_NAMES.map((name, i) =>
  `.strip i:nth-child(${i + 1}) { background:${PAINTS[name]};${name === "glass-saturated" ? " backdrop-filter:saturate(180%);" : ""} }`
).join("\n")}`;
export const stripHtml = (attributes = "") => `<div class="strip" ${attributes}>${"<i></i>".repeat(PAINT_NAMES.length)}</div>`;

export type Strip = Readonly<Record<string, Rgb>>;

/** Read every strip on the page, laid out top to bottom, left to right. */
export async function readStrips(page: Page, count: number, columns: number): Promise<Strip[]> {
  const rows = Math.ceil(count / columns);
  const shot = readPng(await page.screenshot({
    clip: { x: 0, y: 0, width: columns * STRIP_WIDTH, height: rows * CELL },
    animations: "allow",
  }));
  return Array.from({ length: count }, (_, n) => {
    const x = (n % columns) * STRIP_WIDTH;
    const y = Math.floor(n / columns) * CELL + 1;
    return Object.fromEntries(PAINT_NAMES.map((name, i) => [name, shot.at(x + i * CELL + 1, y)]));
  });
}

export type Score = { readonly worst: number; readonly failing: readonly string[] };

export function score(strip: Strip, pairs: readonly Pair[], owed: number): Score {
  let worst = Infinity;
  const failing: string[] = [];
  for (const pair of pairs) {
    const r = contrastRatioOf(strip[pair.text]!, strip[pair.on]!);
    if (r < worst) worst = r;
    if (r < owed) failing.push(pair.label);
  }
  return { worst, failing };
}
