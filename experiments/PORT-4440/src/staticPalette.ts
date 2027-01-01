/**
 * The best this package can do without leaving its present design: solve the
 * same plan ahead of time and emit literal colours through its own serializer.
 *
 * Same colours as `brandSheet` for the same hex seeds. What it cannot take is a
 * colour that only exists in the page, such as `var(--house-accent)`.
 */
import {
  mixChannels, type Rgb, serializeThemeVariant, SOFT_TINT_AMOUNT, themeRegistry, type ThemeVariantTokens,
} from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import {
  type BrandSeed, type BrandSeeds, derivedSeeds, type Mode, NEUTRAL_TEXT, paperSeed, type SeedName, SEEDS, spreadAt, STATUS, SURFACES, TINTED,
} from "./plan.ts";
import { budgetOf, clearOf, clearOfOwnTint, holdSurface, luma, POLE, toLinear, topbar, within } from "./reference.ts";

export type Solved = Readonly<Record<SeedName | "inverse-bg" | `${(typeof TINTED)[number]}-soft`, Rgb>>;

export const AA = 4.5;
export const AAA = 7;

const lumaOf = (rgb: Rgb) => luma(toLinear(rgb));
/** Parses through the package's own hex parser, so it rejects what the package rejects. */
const channels = (hex: string): Rgb => mixChannels(hex, hex, 1);
const blend = (over: Rgb, under: Rgb, amount: number): Rgb =>
  [0, 1, 2].map((i) => over[i]! * amount + under[i]! * (1 - amount)) as unknown as Rgb;

/** Seeds for one mode as channels: the host's, then the derived neutrals, then Paper's. */
export function seedChannels(seeds: BrandSeeds, mode: Mode): Record<SeedName, Rgb> {
  const derived = derivedSeeds(seeds);
  const out = {} as Record<SeedName, Rgb>;
  const read = (name: SeedName): Rgb => {
    if (out[name] !== undefined) return out[name];
    const given = seeds[name as BrandSeed];
    if (given !== undefined) return (out[name] = channels(typeof given === "string" ? given : given[mode]));
    const mix = derived[name];
    return (out[name] = mix === undefined
      ? channels(paperSeed(name, mode))
      : blend(read(mix.of), read(mix.over), mix.amount / 100));
  };
  for (const name of SEEDS) read(name);
  return out;
}

export function solvePalette(seeds: BrandSeeds, mode: Mode, target: number = AA, ui = 1): Solved {
  const wanted = Math.max(AA, target);
  const seed = seedChannels(seeds, mode);
  const light = lumaOf(seed.bg) > POLE;
  const out = {} as Record<string, Rgb>;
  for (const s of SURFACES) out[s] = holdSurface(seed[s], light, wanted);
  const budget = budgetOf([...SURFACES.map((s) => out[s]!), topbar(out.surface!, out.bg!)]);
  for (const [t, times] of NEUTRAL_TEXT) out[t] = clearOf(seed[t], budget, wanted * times);
  for (const [t, spread] of STATUS) {
    out[t] = clearOfOwnTint(seed[t], budget, out.surface!, wanted, spreadAt(spread, wanted));
    out[`${t}-soft`] = clearOf(blend(out[t]!, out.surface!, SOFT_TINT_AMOUNT), lumaOf(out[t]!), wanted);
  }
  out["inverse-bg"] = out.text!;
  out["inverse-text"] = within(seed["inverse-text"], budget);
  out["border-solid"] = clearOf(seed["border-solid"], budget, ui);
  return out as Solved;
}

const hex = (rgb: Rgb) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;

function variant(solved: Solved, mode: Mode): string {
  const glass = (alpha: number) => `rgba(${solved.surface.join(", ")}, ${alpha})`;
  const tokens: ThemeVariantTokens = {
    ...themeRegistry.paper[mode],
    bg: hex(solved.bg), surface: hex(solved.surface), surface2: hex(solved["surface-2"]), surface3: hex(solved["surface-3"]),
    hover: hex(solved.hover), codeBg: hex(solved["code-bg"]), text: hex(solved.text), textMuted: hex(solved["text-muted"]),
    textFaint: hex(solved["text-faint"]), textPlaceholder: hex(solved["text-placeholder"]), codeText: hex(solved["code-text"]),
    inverseBg: hex(solved["inverse-bg"]), inverseText: hex(solved["inverse-text"]), brand: hex(solved.brand),
    success: hex(solved.success), danger: hex(solved.danger), warning: hex(solved.warning), info: hex(solved.info),
    borderSolid: hex(solved["border-solid"]), surfaceGlass: glass(0.72), surfaceGlassStrong: glass(0.85),
  };
  const tints = TINTED.map((t) => `--${t}-soft:${hex(solved[`${t}-soft`])}`);
  return [serializeThemeVariant(tokens), ...tints].join("; ");
}

/** Literal rules for both modes at AA, and again at AAA for readers who ask for more contrast. */
export function staticBrandSheet(seeds: BrandSeeds, selector = ":root:root"): string {
  const rules = (target: number, ui: number, extra = "") => {
    const light = variant(solvePalette(seeds, "light", target, ui), "light") + extra;
    const dark = variant(solvePalette(seeds, "dark", target, ui), "dark") + extra;
    return `${selector} { ${light}; }
@media (prefers-color-scheme: dark) { ${selector}:not([data-theme='light']) { ${dark}; } }
${selector}[data-theme='dark'] { ${dark}; }`;
  };
  return `${rules(AA, 1)}
@media (prefers-contrast: more) {
${rules(AAA, 3, "; --border:var(--border-solid); --border-strong:var(--border-solid)")}
}`;
}
