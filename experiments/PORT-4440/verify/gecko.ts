/**
 * The same expressions through a second engine: Stylo, the style crate Firefox
 * and Servo share, as published for Servo.
 *
 * It computes colours only, so tokens are resolved one at a time in dependency
 * order, each `var()` replaced by what the engine returned for it. This checks
 * the arithmetic and the parser, not the cascade and not Firefox's painting.
 *
 *   (cd verify/gecko && cargo build --release)
 *   node verify/gecko.ts <path to gecko-colour> [steps=9]
 */
import { execFileSync } from "node:child_process";
import type { Rgb } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { solvedTokens } from "../src/brandSheet.ts";
import { paperSeed, SEEDS } from "../src/plan.ts";
import { solvePalette } from "../src/staticPalette.ts";
import { AUDITED, PAINTS, UNLISTED } from "./pairs.ts";
import { LOOKS, lookName, owed, score, type Strip } from "./chromium.ts";

const [engine, stepsArgument] = process.argv.slice(2);
if (engine === undefined) throw new Error("usage: node verify/gecko.ts <path to gecko-colour> [steps=9]");
const steps = Number(stepsArgument ?? 9);

type Channels = readonly [number, number, number, number];
function compute(colours: readonly string[]): Channels[] {
  const out = execFileSync(engine!, { input: colours.join("\n") + "\n", maxBuffer: 1 << 28, encoding: "utf8" }).trimEnd().split("\n");
  if (out.length !== colours.length) throw new Error(`asked for ${colours.length} colours, got ${out.length}`);
  return out.map((l, i) => {
    if (l === "invalid") throw new Error(`the engine rejects ${colours[i]!.slice(0, 160)}`);
    return l.split(" ").map(Number) as unknown as Channels;
  });
}
const css = (c: Channels) => `color(srgb ${c.join(" ").replace(/ (\S+)$/, " / $1")})`;
const byte = (c: Channels): Rgb => [0, 1, 2].map((i) => Math.round(Math.min(1, Math.max(0, c[i]!)) * 255)) as unknown as Rgb;

/** The topbar's paint, composited here because the engine only computes values. */
const glass = (surface: Rgb, page: Rgb, saturation: number): Rgb => {
  const row = (own: number) => [0.213, 0.715, 0.072].map((w, i) => w - w * saturation + (i === own ? saturation : 0));
  const under = [0, 1, 2].map((i) => Math.round(Math.min(255, Math.max(0, row(i).reduce((n, w, k) => n + w * page[k]!, 0)))));
  return surface.map((c, i) => Math.round(c * 0.85 + under[i]! * 0.15)) as unknown as Rgb;
};

// The engine itself, against colours with a known answer.
const known = compute(["#ff3366", "color-mix(in srgb, #fff 50%, #000)", "color(from #808080 srgb calc(r*2) 0 0)"]).map((c) => byte(c).join());
if (known.join(" ") !== "255,51,102 128,128,128 255,0,0") throw new Error(`unexpected engine output ${known.join(" ")}`);

const brands: string[] = [];
const at = (i: number) => Math.round((i * 255) / (steps - 1)).toString(16).padStart(2, "0");
for (let r = 0; r < steps; r++) for (let g = 0; g < steps; g++) for (let b = 0; b < steps; b++) brands.push(`#${at(r)}${at(g)}${at(b)}`);

for (const look of LOOKS) {
  const more = look.contrast === "more";
  const pages = brands.map((brand) => {
    const env = new Map<string, string>(SEEDS.map((s) => [`--seed-${s}`, s === "brand" ? brand : paperSeed(s, look.colorScheme)]));
    env.set("--contrast", more ? "7" : "4.5");
    env.set("--contrast-ui", more ? "3" : "1");
    return env;
  });
  const fill = (expression: string, env: ReadonlyMap<string, string>) =>
    expression.replace(/var\((--[\w-]+)\)/g, (_, name: string) => {
      const value = env.get(name);
      if (value === undefined) throw new Error(`${name} is read before it is solved`);
      return value;
    });
  const strips: Record<string, Rgb>[] = brands.map(() => ({}));
  // Tokens, then the mixes components paint with them. The topbar is composited below.
  const mixes = Object.entries(PAINTS).filter(([, v]) => v.startsWith("color-mix")).map(([n, v]) => [`--${n}`, v] as const);
  const paints = [...solvedTokens, ...mixes];
  for (const [name, expression] of paints) {
    compute(pages.map((env) => fill(expression, env))).forEach((c, i) => {
      pages[i]!.set(name, css(c));
      strips[i]![name.slice(2)] = byte(c);
    });
  }
  let failing = 0;
  let worst = Infinity;
  let furthest = 0;
  strips.forEach((strip, i) => {
    strip.glass = glass(strip.surface!, strip.bg!, 1);
    strip["glass-saturated"] = glass(strip.surface!, strip.bg!, 1.8);
    const s = score(strip as Strip, [...AUDITED, ...UNLISTED], owed(look));
    failing += s.failing.length;
    worst = Math.min(worst, s.worst);
    const expected = solvePalette({ brand: brands[i]! }, look.colorScheme, owed(look), more ? 3 : 1);
    for (const [name, value] of Object.entries(expected)) value.forEach((c, k) => { furthest = Math.max(furthest, Math.abs(c - strip[name]![k]!)); });
  });
  console.log(
    `${lookName(look).padEnd(22)} ${brands.length} brands  pairs failing ${failing}/${brands.length * (AUDITED.length + UNLISTED.length)}  `
      + `worst ${worst.toFixed(4)}:1  furthest token from the float64 reference ${furthest} of 255`,
  );
}
