/**
 * How much brand is given up. For each host brand that has to move, the
 * CIEDE2000 distance the solver moves it, beside the nearest colour of any hue
 * or chroma that would also have cleared the budget (searched over a 48^3 cube).
 *
 *   node verify/fidelity.ts [culori directory]
 */
import { createRequire } from "node:module";
import { budgetOf, clearOfOwnTint, luma, ratio, toLinear } from "../src/reference.ts";
import { spreadAt, STATUS, SURFACES } from "../src/plan.ts";
import { seedChannels } from "../src/staticPalette.ts";
import type { Rgb } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";

const culori = createRequire(import.meta.url)(process.argv[2] ?? "culori");
const difference = culori.differenceCiede2000();
const toLab = culori.converter("lab65");
const lab = (c: Rgb) => toLab({ mode: "rgb", r: c[0] / 255, g: c[1] / 255, b: c[2] / 255 });
const cube = (n: number): Rgb[] => {
  const at = (i: number) => Math.round((i * 255) / (n - 1));
  return Array.from({ length: n ** 3 }, (_, i) => [at(Math.floor(i / n / n)), at(Math.floor(i / n) % n), at(i % n)] as const);
};
const quantile = (xs: number[], q: number) => xs.toSorted((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))]!;

const candidates = cube(48).map((c) => ({ y: luma(toLinear(c)), lab: lab(c) }));
const brands = cube(6);
for (const mode of ["light", "dark"] as const) {
  const seed = seedChannels({}, mode);
  const budget = budgetOf(SURFACES.map((s) => seed[s]));
  for (const target of [4.5, 7]) {
    const legible = candidates.filter((c) => ratio(c.y, budget) >= target);
    const moved: number[] = [];
    const best: number[] = [];
    for (const brand of brands) {
      const solved = clearOfOwnTint(brand, budget, seed.surface, target, spreadAt(STATUS[0][1], target));
      if (solved.every((c, i) => c === brand[i])) continue;
      const from = lab(brand);
      moved.push(difference(from, lab(solved)));
      best.push(Math.min(...legible.map((c) => difference(from, c.lab))));
    }
    const of = (xs: number[]) => `median ${quantile(xs, 0.5).toFixed(1)}, 90th ${quantile(xs, 0.9).toFixed(1)}`;
    console.log(`${mode.padEnd(5)} ${target}:1  ${brands.length - moved.length}/${brands.length} brands untouched; the rest move dE00 ${of(moved)}; nearest legible colour ${of(best)}`);
  }
}
