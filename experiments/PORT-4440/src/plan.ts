/**
 * Which token is solved against what. One plan, two back ends: `brandSheet.ts`
 * writes it as CSS for the browser to solve, `staticPalette.ts` solves it now.
 */
import { themeRegistry, type ThemeVariantTokens } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { RAMP } from "./reference.ts";

export type Mode = "light" | "dark";

/** Colours a host may bring. Everything else is derived from these or kept from Paper. */
export type BrandSeed = "bg" | "surface" | "text" | "brand" | "success" | "danger" | "warning" | "info";
/** One value for both modes, or one per mode. */
export type SeedValue = string | { readonly light: string; readonly dark: string };
export type BrandSeeds = { readonly [K in BrandSeed]?: SeedValue };

export const SEEDS = [
  "bg", "surface", "surface-2", "surface-3", "hover", "code-bg",
  "text", "text-muted", "text-faint", "text-placeholder", "code-text", "inverse-text",
  "brand", "success", "danger", "warning", "info", "border-solid",
] as const;
export type SeedName = (typeof SEEDS)[number];

const PAPER_KEY: Record<SeedName, keyof ThemeVariantTokens> = {
  bg: "bg", surface: "surface", "surface-2": "surface2", "surface-3": "surface3", hover: "hover",
  "code-bg": "codeBg", text: "text", "text-muted": "textMuted", "text-faint": "textFaint",
  "text-placeholder": "textPlaceholder", "code-text": "codeText", "inverse-text": "inverseText",
  brand: "brand", success: "success", danger: "danger", warning: "warning", info: "info",
  "border-solid": "borderSolid",
};

/** Paper's own value for a seed. */
export const paperSeed = (seed: SeedName, mode: Mode): string => themeRegistry.paper[mode][PAPER_KEY[seed]];

/** A seed that is a mix of two others: `amount` percent of `of`, over `over`. */
export type Mix = { readonly of: SeedName; readonly amount: number; readonly over: SeedName };

const mix = (of: SeedName, amount: number, over: SeedName): Mix => ({ of, amount, over });

/**
 * The neutrals a host leaves out follow the ones it brings. Without this the
 * page mixes the host's background with Paper's insets, borders and grey text.
 */
export function derivedSeeds(seeds: BrandSeeds): Partial<Record<SeedName, Mix>> {
  const page = seeds.bg !== undefined || seeds.surface !== undefined;
  const surfaces: Partial<Record<SeedName, Mix>> = page
    ? {
      ...(seeds.bg === undefined ? { bg: mix("surface", 100, "surface") } : {}),
      ...(seeds.surface === undefined ? { surface: mix("bg", 100, "bg") } : {}),
      "surface-2": mix("text", 7, "surface"),
      "surface-3": mix("text", 0, "surface"),
      hover: mix("text", 7, "surface"),
      "code-bg": mix("text", 7, "surface"),
      "inverse-text": mix("bg", 100, "bg"),
      "border-solid": mix("text", 14, "surface"),
    }
    : {};
  const ramp: Partial<Record<SeedName, Mix>> = page || seeds.text !== undefined
    ? {
      "text-muted": mix("text", 74, "surface"),
      "text-faint": mix("text", 68, "surface"),
      "text-placeholder": mix("text", 67, "surface"),
      "code-text": mix("text", 100, "text"),
    }
    : {};
  return { ...surfaces, ...ramp };
}

/** Surfaces text may sit on. The one with the least room sets the budget. */
export const SURFACES = ["bg", "surface", "surface-2", "surface-3", "hover", "code-bg"] as const satisfies readonly SeedName[];

/** Neutral text tokens and their multiple of the reader's target. */
export const NEUTRAL_TEXT = [
  ["text", RAMP.text], ["text-muted", RAMP.muted], ["text-faint", RAMP.faint], ["text-placeholder", RAMP.placeholder],
  ["code-text", RAMP.text],
] as const satisfies readonly (readonly [SeedName, number])[];

/**
 * Status colours, and how much further each goes once the target rises to 7:1.
 *
 * Solving every status colour to one luminance leaves hue alone to tell them
 * apart, and Paper's brand and success share a hue: at 7:1 a running badge and a
 * finished one became the same green. The second number spreads them out again.
 * It is zero at 4.5:1, so Paper itself does not move.
 */
export const STATUS = [
  ["brand", 0.2], ["success", 0.6], ["danger", 0], ["warning", 0], ["info", 0],
] as const satisfies readonly (readonly [SeedName, number])[];
export const TINTED = STATUS.map(([t]) => t);

/** The multiple of the target a status colour is solved at. */
export const spreadAt = (spread: number, target: number): number =>
  1 + spread * Math.min(1, Math.max(0, (target - 4.5) / 2.5));

/** Every token that paints text. */
export const TEXT = [...NEUTRAL_TEXT.map(([t]) => t), ...TINTED];
