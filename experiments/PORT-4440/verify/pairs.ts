/**
 * The package's own audited table, restated as what a page paints.
 *
 * `tests/paintedPairs.ts` computes each pair from token records. Here each side
 * is the CSS a rule uses, so the ratio can be read off rendered pixels. The
 * labels come from the package; a pair it adds and this file lacks is an error.
 */
import { PAINTED_PAIRS } from "../../../web/packages/smithers/ui/ui-styleguide/tests/paintedPairs.ts";
import { SURFACES, TEXT, TINTED } from "../src/plan.ts";

/** Every colour a swatch strip paints. `glass*` layer over `--bg`, as the topbar does. */
export const PAINTS: Readonly<Record<string, string>> = {
  ...Object.fromEntries([...SURFACES, ...TEXT, "inverse-bg", "inverse-text"].map((t) => [t, `var(--${t})`])),
  ...Object.fromEntries(TINTED.map((t) => [`${t}-soft`, `var(--${t}-soft)`])),
  // What components mix for themselves: the library's open file, on its own 12%.
  ...Object.fromEntries(TINTED.map((t) => [`${t}-wash`, `color-mix(in srgb, var(--${t}) 12%, var(--surface))`])),
  active: "color-mix(in srgb, var(--text) 6%, var(--hover))",
  glass: "var(--surface-glass-strong)",
  "glass-saturated": "var(--surface-glass-strong)",
};
export const PAINT_NAMES = Object.keys(PAINTS);

const NAMES: Readonly<Record<string, string>> = {
  textMuted: "text-muted", textFaint: "text-faint", textPlaceholder: "text-placeholder", surface2: "surface-2",
  surface3: "surface-3", codeText: "code-text", codeBg: "code-bg", inverseText: "inverse-text", inverseBg: "inverse-bg",
  "the neutral active fill": "active", "the glass topbar over bg": "glass", "the saturated glass topbar over bg": "glass-saturated",
};

export type Pair = { readonly label: string; readonly text: string; readonly on: string };

/** The package's audited pairs, in its order. */
export const AUDITED: readonly Pair[] = PAINTED_PAIRS.map(({ label }) => {
  const [left, ...rest] = label.split(" on ");
  const right = rest.join(" on ");
  const pair = { label, text: NAMES[left!] ?? left!, on: NAMES[right] ?? right };
  if (!(pair.text in PAINTS) || !(pair.on in PAINTS)) throw new Error(`the package audits "${label}", which nothing here paints`);
  return pair;
});

const audited = new Set(AUDITED.map((p) => `${p.text}/${p.on}`));

/** Combinations nobody lists: any text token on any surface, page-coloured text on a solid fill, status text on a deeper wash. */
export const UNLISTED: readonly Pair[] = [
  ...TEXT.flatMap((t) => SURFACES.map((s) => ({ label: `${t} on ${s}`, text: t, on: s }))),
  ...TINTED.map((t) => ({ label: `inverse-text on solid ${t}`, text: "inverse-text", on: t })),
  ...TINTED.map((t) => ({ label: `text on ${t}-soft`, text: "text", on: `${t}-soft` })),
  ...TINTED.map((t) => ({ label: `${t} on a 12% wash of itself`, text: t, on: `${t}-wash` })),
].filter((p) => !audited.has(`${p.text}/${p.on}`));
