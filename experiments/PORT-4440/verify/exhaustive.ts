/**
 * Every 24-bit brand colour, through the arithmetic rather than a browser.
 *
 * Counts, for each mode, the seeds whose eight audited brand pairs clear the
 * target: once with the documented `--brand` override, once solved.
 *
 *   node verify/exhaustive.ts [stride=1]
 */
import { budgetOf, clearOfOwnTint, decode, LUMA, luma, ratio, toLinear } from "../src/reference.ts";
import { spreadAt, STATUS, SURFACES } from "../src/plan.ts";
import { seedChannels, solvePalette } from "../src/staticPalette.ts";

const stride = Number(process.argv[2] ?? 1);
const LUT = Float64Array.from({ length: 256 }, (_, i) => decode(i));
const Y = (r: number, g: number, b: number) => LUMA[0] * LUT[r]! + LUMA[1] * LUT[g]! + LUMA[2] * LUT[b]!;

type Mode = "light" | "dark";
const setup = (mode: Mode) => {
  const seed = seedChannels({}, mode);
  const surface = seed.surface;
  const grounds = SURFACES.map((s) => luma(toLinear(seed[s])));
  return { surface, grounds, budget: budgetOf(SURFACES.map((s) => seed[s])) };
};
const modes = { light: setup("light"), dark: setup("dark") };
const tint = (c: number, under: number) => c * 0.1 + under * 0.9;

/** Worst brand pair: on every surface, and on its own soft tint. */
function worst(mode: Mode, r: number, g: number, b: number): number {
  const { surface, grounds } = modes[mode];
  const y = Y(r, g, b);
  let low = Infinity;
  for (const ground of grounds) low = Math.min(low, ratio(y, ground));
  const under = [tint(r, surface[0]), tint(g, surface[1]), tint(b, surface[2])] as const;
  return Math.min(low, ratio(y, LUMA[0] * decode(under[0]) + LUMA[1] * decode(under[1]) + LUMA[2] * decode(under[2])));
}

const seeds = Math.ceil(2 ** 24 / stride);
const stock = { light: 0, dark: 0, both: 0 };
const solved: Record<string, { pass: number; worst: number }> = {};
for (const target of [4.5, 7]) for (const mode of ["light", "dark"] as const) solved[`${mode} ${target}`] = { pass: 0, worst: Infinity };

const started = performance.now();
for (let n = 0; n < 2 ** 24; n += stride) {
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255];
  const light = worst("light", r, g, b) >= 4.5;
  const dark = worst("dark", r, g, b) >= 4.5;
  if (light) stock.light += 1;
  if (dark) stock.dark += 1;
  if (light && dark) stock.both += 1;
  for (const target of [4.5, 7]) {
    for (const mode of ["light", "dark"] as const) {
      const { budget, surface } = modes[mode];
      const c = clearOfOwnTint([r, g, b], budget, surface, target, spreadAt(STATUS[0][1], target));
      const w = worst(mode, c[0], c[1], c[2]);
      const s = solved[`${mode} ${target}`]!;
      if (w >= target) s.pass += 1;
      if (w < s.worst) s.worst = w;
    }
  }
}
const pct = (n: number) => `${n}/${seeds} (${((100 * n) / seeds).toFixed(2)}%)`;
const { light, dark } = modes;
console.log(`stock surfaces leave text Y <= ${((light.budget + 0.05) / 4.5 - 0.05).toFixed(4)} in light and Y >= ${((dark.budget + 0.05) * 4.5 - 0.05).toFixed(4)} in dark: no colour is in both ranges`);
console.log(`documented override, all brand pairs >= 4.5:  light ${pct(stock.light)}  dark ${pct(stock.dark)}  both ${pct(stock.both)}`);
for (const [name, s] of Object.entries(solved)) console.log(`solved, ${name}:1  ${pct(s.pass)}  worst ${s.worst.toFixed(4)}:1`);
console.log(`Paper itself unchanged by the solver at 4.5: ${(["light", "dark"] as const).every((m) => {
  const a = solvePalette({}, m); const b = seedChannels({}, m);
  return Object.entries(b).every(([k, v]) => v.every((c, i) => c === a[k as keyof typeof a][i]));
})}`);
console.log(`${((performance.now() - started) / 1000).toFixed(1)} s`);
