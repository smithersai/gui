/**
 * A brand sheet the browser keeps legible.
 *
 * Append it after `workflowUiStyles` (or pass it as `extra` to
 * `SmithersUiStyles`). It overrides the public tokens the components already
 * read, so no component changes. Seeds may be any CSS colour, `var()` included:
 * the browser solves the contrast budget where the colours are finally known.
 */
import { SOFT_TINT_AMOUNT, themeCss } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { budgetOf, clearOf, holdSurface, poleOf, topbar, within } from "./cssSolver.ts";
import {
  type BrandSeed, type BrandSeeds, derivedSeeds, type Mode, NEUTRAL_TEXT, paperSeed, type SeedName, SEEDS, STATUS, SURFACES, TEXT,
  TINTED,
} from "./plan.ts";
import { OWN_TINT } from "./reference.ts";

/** The reader's target. Never below WCAG AA. */
const TARGET = "max(4.5, var(--contrast))";

const seedVar = (seed: SeedName) => `var(--seed-${seed})`;

/** A value that would end the declaration or load something is a caller mistake, not a colour. */
function checkedSeed(name: string, value: string): string {
  if (!/^[#\w\s.,%()/+*-]{1,200}$/.test(value) || /url|image|src\(|\/\*/i.test(value)) {
    throw new TypeError(`brand seed ${name} is not a plain CSS colour: ${JSON.stringify(value)}`);
  }
  return value;
}

function seedBlock(seeds: BrandSeeds, mode: Mode): string {
  const derived = derivedSeeds(seeds);
  return SEEDS.map((seed) => {
    const given = seeds[seed as BrandSeed];
    if (given !== undefined) {
      return `--seed-${seed}:${checkedSeed(seed, typeof given === "string" ? given : given[mode])}`;
    }
    const mix = derived[seed];
    return `--seed-${seed}:${
      mix === undefined
        ? paperSeed(seed, mode)
        : `color-mix(in srgb, ${seedVar(mix.of)} ${mix.amount}%, ${seedVar(mix.over)})`
    }`;
  }).join("; ");
}

/** Paper's own recipes over the semantic colours, restated where a nested brand needs them resolved again. */
const inheritedRecipes = (): string => {
  const base = /^:root \{ (.*) \}$/m.exec(themeCss())![1]!;
  return base.split("; ").filter((d) => /^--[\w-]+:.*var\(--/.test(d)).join("; ");
};

/** Every solved token in dependency order, as CSS. */
export const solvedTokens: readonly (readonly [string, string])[] = [
  ["--page-side", poleOf(seedVar("bg"))],
  ...SURFACES.map((s) => [`--${s}`, holdSurface(seedVar(s), "var(--page-side)", TARGET)] as const),
  ["--budget", budgetOf([...SURFACES.map((s) => `var(--${s})`), topbar("var(--surface)", "var(--bg)")])],
  ...NEUTRAL_TEXT.map(([t, times]) => [`--${t}`, clearOf(seedVar(t), "var(--budget)", `${TARGET}*${times}`)] as const),
  ...STATUS.flatMap(([t, spread]) => {
    const further = spread === 0 ? "" : `*(1 + ${spread}*clamp(0, (var(--contrast) - 4.5)/2.5, 1))`;
    const past = (step: string) => {
      const wash = `color-mix(in srgb, var(--${step}-${t}) ${OWN_TINT * 100}%, var(--surface))`;
      return clearOf(`var(--${step}-${t})`, budgetOf(["var(--budget)", wash]), TARGET);
    };
    return [
      [`--first-${t}`, clearOf(seedVar(t), "var(--budget)", `${TARGET}${further}`)],
      [`--second-${t}`, past("first")],
      [`--${t}`, past("second")],
      [`--${t}-soft`, clearOf(`color-mix(in srgb, var(--${t}) ${SOFT_TINT_AMOUNT * 100}%, var(--surface))`, `var(--${t})`, TARGET)],
    ] as const;
  }),
  ["--surface-glass", "color(from var(--surface) srgb r g b / .72)"],
  ["--surface-glass-strong", "color(from var(--surface) srgb r g b / .85)"],
  ["--inverse-bg", "var(--text)"],
  ["--inverse-text", within(seedVar("inverse-text"), "var(--budget)")],
  ["--border-solid", clearOf(seedVar("border-solid"), "var(--budget)", "var(--contrast-ui)")],
];

/** What a brand of its own changes in a subtree. The other tokens do not read the brand, so they are inherited. */
const BRAND_TOKENS = new Set(["--first-brand", "--second-brand", "--brand", "--brand-soft"]);
const declare = (tokens: typeof solvedTokens) => tokens.map(([name, value]) => `${name}:${value}`).join("; ");

/** Registered so each value is solved once where it is declared, and a bad host value falls back to Paper. */
const registered = [
  ...SEEDS.map((s) => [`--seed-${s}`, paperSeed(s, "light")]),
  ...["--page-side", "--budget", "--inverse-bg", "--inverse-text", "--border-solid"].map((n) => [n, "#000"]),
  ...SURFACES.map((s) => [`--${s}`, paperSeed(s, "light")]),
  ...TEXT.map((t) => [`--${t}`, paperSeed(t, "light")]),
  ...TINTED.flatMap((t) => [[`--first-${t}`, paperSeed(t, "light")], [`--second-${t}`, paperSeed(t, "light")], [`--${t}-soft`, paperSeed("surface", "light")]]),
].map(([name, initial]) => `@property ${name} { syntax:'<color>'; inherits:true; initial-value:${initial}; }`).join("\n");

const numbers = [["--contrast", 4.5], ["--contrast-ui", 1]]
  .map(([name, initial]) => `@property ${name} { syntax:'<number>'; inherits:true; initial-value:${initial}; }`)
  .join("\n");

/**
 * Focus, selection and disabled state in forced colours. The house sheet draws
 * the first two with `box-shadow`, which a browser drops in that mode.
 */
export const forcedColorsCss = `@media (forced-colors: active) {
  :is(.button,.primary,.secondary,.danger,.icon-button,.tab,.run-row,.workflow-run-row,.doc-link,.segmented,input,textarea,select):focus-visible { outline:2px solid Highlight; outline-offset:2px; }
  :is(.run-row,.workflow-run-row):is(.active,.is-active) { border-inline-start:4px solid Highlight; }
  :is(.button,.primary,.secondary,.danger):disabled { color:GrayText; border-color:GrayText; opacity:1; }
}`;

export type BrandSheetOptions = {
  /** Register tokens with `@property`. Turn off only to measure what it saves. */
  readonly register?: boolean;
};

export function brandSheet(seeds: BrandSeeds = {}, options: BrandSheetOptions = {}): string {
  const light = seedBlock(seeds, "light");
  const dark = seedBlock(seeds, "dark");
  // Older browsers skip the whole block and keep Paper, which is legible, instead
  // of a raw brand colour, which may not be. Solving takes the browser time in
  // proportion to the text it parses, so a subtree with only its own brand solves
  // four tokens, and one with its own mode or palette solves them all.
  return `@supports (color: color(from color-mix(in srgb-linear, red, blue) srgb calc(round(down, r*alpha, 1)) g b / 1)) {
${options.register === false ? numbers : `${registered}\n${numbers}`}
:root:root:root, [data-brand][data-theme='light'] { ${light}; }
@media (prefers-color-scheme: dark) { :root:root:root:not([data-theme='light']) { ${dark}; } }
:root:root:root[data-theme='dark'], [data-brand][data-theme='dark'] { ${dark}; }
[data-brand][data-theme='light'] { color-scheme:light; } [data-brand][data-theme='dark'] { color-scheme:dark; }
@media (prefers-contrast: more) { :root { --contrast:7; --contrast-ui:3; } :root:root:root, [data-brand], [data-palette] { --border:var(--border-solid); --border-strong:var(--border-solid); } }
[data-brand], [data-palette] { ${inheritedRecipes()}; }
:root:root:root, [data-palette], [data-brand][data-theme] { ${declare(solvedTokens)}; }
[data-brand] { ${declare(solvedTokens.filter(([name]) => BRAND_TOKENS.has(name)))}; }
}
${forcedColorsCss}`;
}
