/**
 * The arithmetic in `reference.ts`, written as CSS colour expressions so the
 * browser evaluates it on live values: a `var()` from the host, a media query,
 * a nested scope, a reader's own target.
 *
 * Relative colour syntax exposes the channels of ONE origin colour as numbers.
 * Solving needs two: the colour to move and the luminance to clear. `beside`
 * packs the second one into the first one's alpha channel. `color-mix` works on
 * premultiplied channels, so an even mix of an opaque colour C and a
 * transparent black whose alpha is Y comes out as C / (1 + Y) at alpha
 * (1 + Y) / 2, and both numbers can be read back exactly.
 */
import { BUDGET_DARK_MIN, BUDGET_LIGHT_MAX, GLASS_SATURATION, POLE, saturation, SLACK } from "./reference.ts";

/** WCAG 2.x relative luminance of the origin colour, inside `color(from … srgb-linear …)`. */
const Y = "(.2126*r + .7152*g + .0722*b)";
const pole = POLE.toFixed(6);

/**
 * The 8-bit sRGB value a screen shows for a colour. Solving from this measures
 * what is seen rather than what was asked for, and brings wide-gamut input into
 * the one space WCAG defines luminance in.
 */
const shown = (colour: string) => {
  const c = (channel: string) => `calc(round(down, clamp(0,${channel},1)*255 + .501, 1)/255)`;
  return `color(from ${colour} srgb ${c("r")} ${c("g")} ${c("b")} / 1)`;
};

/** One origin that carries `colour` in its channels and the luminance of `other` in its alpha. */
const beside = (colour: string, other: string) =>
  `color-mix(in srgb-linear, ${shown(colour)}, color(from ${other} srgb-linear 0 0 0 / calc(${Y})))`;

/** Reading a `beside` pair back. */
const YA = `(2*alpha*${Y})`;
const YB = "(2*alpha - 1)";

/** 1 when the packed luminance is a light one, 0 when it is a dark one. */
const LIGHT = `clamp(0, (${YB} - ${pole})*1e6, 1)`;

/**
 * Apply a signed move: negative toward black, positive toward white, in linear
 * light. The move is computed once, parked in alpha as (1 + move) / 2, then used
 * by all three channels. The last step lands on an 8-bit value on the far side of
 * the move, because the rounding a display does would otherwise give back up to
 * 0.7% of the contrast; an unmoved colour comes back unchanged.
 */
const moved = (pair: string, move: string): string => {
  const parked = `color(from ${pair} srgb-linear calc(2*alpha*r) calc(2*alpha*g) calc(2*alpha*b) / calc(.5 + .5*(${move})))`;
  const m = "(2*alpha - 1)";
  const channel = (c: string) => `calc(${c}*(1 - max(${m}, -1*${m})) + max(0, ${m}))`;
  const shifted = `color(from ${parked} srgb-linear ${channel("r")} ${channel("g")} ${channel("b")} / alpha)`;
  const land = (c: string) => `calc(round(down, ${c}*255 + .5 + .48*clamp(-1, ${m}*1e6, 1), 1)/255)`;
  return `color(from ${shifted} srgb ${land("r")} ${land("g")} ${land("b")} / 1)`;
};

/** Toward white until luminance reaches `floor`; zero when it is already there. */
const up = (floor: string) => `clamp(0, (${floor} - ${YA}) / max(1e-5, 1 - ${YA}), 1)`;
/** Toward black until luminance falls to `ceiling`; zero when it is already there. */
const down = (ceiling: string) => `(min(1, max(0, ${ceiling}) / max(1e-5, ${YA})) - 1)`;

const either = (whenLight: string, whenDark: string) => `${LIGHT}*${whenLight} + (1 - ${LIGHT})*${whenDark}`;

/** `colour`, moved the least distance that clears `target`:1 against `other`. */
export const clearOf = (colour: string, other: string, target: string): string =>
  moved(
    beside(colour, other),
    either(
      down(`(${YB} + .05)/(${target}*${SLACK}) - .05`),
      up(`((${YB} + .05)*${target}*${SLACK} - .05)`),
    ),
  );

/** `colour`, kept on the page's side of the budget, so text solved against the budget clears it too. */
export const within = (colour: string, budget: string): string =>
  moved(beside(colour, budget), either(up(YB), down(YB)));

/** White when the page is a light one, black when it is dark: which way text has to go. */
export const poleOf = (page: string): string => {
  const side = `clamp(0, (${Y} - ${pole})*1e6, 1)`;
  return `color(from ${shown(page)} srgb-linear ${side} ${side} ${side})`;
};

/** A surface on the page's side with room left for `target`:1 text that still carries a hue. */
export const holdSurface = (colour: string, side: string, target: string): string =>
  moved(
    beside(colour, side),
    either(up(`min(.92, .09*(${target}) - .05)`), down(`max(.004, .75/(${target}) - .05)`)),
  );

/**
 * The ground under topbar text. The house topbar is `--surface` at 85% over a
 * backdrop put through `saturate(180%)`, and on a tinted page that pushes past
 * every plain surface. Taken at `GLASS_SATURATION` to stay outside the rounding
 * the two extra 8-bit steps add.
 */
export const topbar = (surface: string, page: string): string => {
  const [r, g, b] = saturation(GLASS_SATURATION).map(([x, y, z]) =>
    `clamp(0, ${x!.toFixed(4)}*r + ${y!.toFixed(4)}*g + ${z!.toFixed(4)}*b, 1)`
  );
  return `color-mix(in srgb, ${surface} 85%, color(from ${page} srgb ${r} ${g} ${b}))`;
};

/** The luminance of whichever surface leaves text the least room, as a grey. */
export const budgetOf = (surfaces: readonly string[]): string => {
  const grey = (e: string) => `${e} ${e} ${e}`;
  const lumaIn = (colour: string, slot: "r" | "g") =>
    `color(from ${colour} srgb-linear ${slot === "r" ? `calc(${Y}) 0 0` : `0 calc(${Y}) 0`})`;
  const light = `clamp(0, (2*r - ${pole})*1e6, 1)`;
  const pick = `calc(${light}*min(2*r, 2*g, ${BUDGET_LIGHT_MAX}) + (1 - ${light})*max(2*r, 2*g, ${BUDGET_DARK_MIN}))`;
  return surfaces.reduce((worst, surface) =>
    `color(from color-mix(in srgb-linear, ${lumaIn(worst, "r")}, ${lumaIn(surface, "g")}) srgb-linear ${grey(pick)})`
  );
};
