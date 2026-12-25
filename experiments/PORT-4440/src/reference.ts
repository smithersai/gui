/**
 * The contrast budget as arithmetic: a float64 reference for what the CSS in
 * `brandSheet.ts` asks a browser to compute.
 *
 * WCAG 2.x defines contrast on relative luminance, a weighted sum of linear
 * sRGB channels. Scaling a colour toward black, or mixing it toward white, in
 * linear sRGB moves that luminance along a straight line, so "how far must this
 * colour move to reach T:1" has a closed form. No search, no steps.
 *
 * The rule that replaces a table of pairs: every page surface keeps its
 * luminance on one side of a budget B, and every text colour is moved until it
 * clears T:1 against B. Any text token is then legible on any surface token,
 * including combinations nobody listed.
 */
import type { Rgb } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";

/** Linear-light sRGB channels, 0 to 1. */
export type Linear = readonly [number, number, number];

/** WCAG 2.2, "relative luminance". */
export const LUMA = [0.2126, 0.7152, 0.0722] as const;

/** The luminance whose contrast with black equals its contrast with white. */
export const POLE = Math.sqrt(1.05 * 0.05) - 0.05;

/** Text multipliers over the reader's target, so the ramp keeps its order at any target. */
export const RAMP = { text: 1.5, muted: 1.12, faint: 1.01, placeholder: 1 } as const;

/** Where a surface may sit so that text on it can still carry a hue. */
export const lightFloor = (target: number): number => Math.min(0.92, 0.09 * target - 0.05);
export const darkCeiling = (target: number): number => Math.max(0.004, 0.75 / target - 0.05);

/** The budget never touches pure white or black, where the two directions tie at 4.58:1. */
export const BUDGET_LIGHT_MAX = 0.97;
export const BUDGET_DARK_MIN = 0.0015;

export const decode = (byte: number): number => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
export const encode = (linear: number): number =>
  255 * (linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055);

export const luma = (c: Linear): number => LUMA[0] * c[0] + LUMA[1] * c[1] + LUMA[2] * c[2];
export const toLinear = (rgb: Rgb): Linear => [decode(rgb[0]), decode(rgb[1]), decode(rgb[2])];

/** WCAG contrast from two luminances. */
export const ratio = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/**
 * Move toward black (negative) or white (positive) by `amount` in linear light,
 * then land on a displayable 8-bit value on the far side of the move. Rounding
 * to nearest would give back up to 0.7% of the contrast just bought.
 */
const shift = (c: Linear, amount: number): Rgb => {
  const keep = 1 - Math.abs(amount);
  const add = Math.max(0, amount);
  const bias = 0.5 + 0.48 * Math.sign(amount);
  const land = (x: number) => Math.min(255, Math.max(0, Math.floor(encode(x * keep + add) + bias)));
  return [land(c[0]), land(c[1]), land(c[2])];
};

/** The 8-bit value a screen shows for `rgb`. Solving from this measures what is seen, not what was asked for. */
export const shown = (rgb: Rgb): Rgb =>
  rgb.map((c) => Math.floor(Math.min(255, Math.max(0, c)) + 0.501)) as unknown as Rgb;

/** Covers the 0.02 of a level by which `land` may stop short. */
export const SLACK = 1.0005;

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** The smallest move that makes `colour` clear `target`:1 against a luminance. Zero when it already does. */
export function clearOf(rgb: Rgb, against: number, wanted: number): Rgb {
  const colour = toLinear(shown(rgb));
  const target = wanted * SLACK;
  const y = luma(colour);
  if (against > POLE) {
    const ceiling = Math.max(0, (against + 0.05) / target - 0.05);
    return shift(colour, Math.min(1, ceiling / Math.max(1e-5, y)) - 1);
  }
  const floor = (against + 0.05) * target - 0.05;
  return shift(colour, clamp01((floor - y) / Math.max(1e-5, 1 - y)));
}

/** Keep a surface on the page's side, far enough out that `target`:1 text exists. */
export function holdSurface(rgb: Rgb, light: boolean, target: number): Rgb {
  const colour = toLinear(shown(rgb));
  const y = luma(colour);
  if (light) return shift(colour, clamp01((lightFloor(target) - y) / Math.max(1e-5, 1 - y)));
  return shift(colour, Math.min(1, darkCeiling(target) / Math.max(1e-5, y)) - 1);
}

/** `rgb`, kept on the page's side of the budget, so text solved against the budget clears it too. */
export function within(rgb: Rgb, budget: number): Rgb {
  const colour = toLinear(shown(rgb));
  const y = luma(colour);
  if (budget > POLE) return shift(colour, clamp01((budget - y) / Math.max(1e-5, 1 - y)));
  return shift(colour, Math.min(1, budget / Math.max(1e-5, y)) - 1);
}

/** The Filter Effects `saturate(s)` matrix, by row. */
export const saturation = (s: number): readonly (readonly number[])[] => [
  [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
  [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
  [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s],
];

/** The topbar filters at 1.8. Solving at 2.2 stays outside the rounding of its two extra 8-bit steps. */
export const GLASS_SATURATION = 2.2;

/** The ground under topbar text: 85% surface over the saturated page. */
export function topbar(surface: Rgb, page: Rgb): Rgb {
  const under = saturation(GLASS_SATURATION).map(([x, y, z]) =>
    Math.min(255, Math.max(0, x! * page[0] + y! * page[1] + z! * page[2]))
  );
  return surface.map((c, i) => c * 0.85 + under[i]! * 0.15) as unknown as Rgb;
}

/** Whichever luminance leaves text the least room. */
const tightest = (ys: readonly number[]): number =>
  ys[0]! > POLE ? Math.min(BUDGET_LIGHT_MAX, ...ys) : Math.max(BUDGET_DARK_MIN, ...ys);

/** The one luminance every text colour is solved against. */
export const budgetOf = (surfaces: readonly Rgb[]): number => tightest(surfaces.map((rgb) => luma(toLinear(rgb))));

/**
 * The deepest wash of a status colour over `--surface` its own text is solved for.
 *
 * The house tints stop at 10%, but components mix their own: the open file in the
 * library's tree sits on 12%. Paper's own colours clear 13% already.
 */
export const OWN_TINT = 0.13;

/**
 * A status colour: clear of every surface, then clear of its own wash.
 *
 * Moving the text moves the wash too, by roughly a fifth as much, so the second
 * step is taken twice. That is close, not exact: about one random host palette in
 * a million still ends 0.5% short on a 10% wash, which is why the published
 * `-soft` tints are solved against the finished text as well.
 */
export function clearOfOwnTint(rgb: Rgb, budget: number, surface: Rgb, target: number, times: number): Rgb {
  const past = (c: Rgb): Rgb => {
    const wash = c.map((x, i) => x * OWN_TINT + surface[i]! * (1 - OWN_TINT)) as unknown as Rgb;
    return clearOf(c, tightest([budget, luma(toLinear(wash))]), target);
  };
  return past(past(clearOf(rgb, budget, target * times)));
}
