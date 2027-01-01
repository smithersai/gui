import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import {
  contrastRatio, contrastRatioOf, themeRegistry, workflowUiStyles,
} from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { PAINTED_PAIRS } from "../../../web/packages/smithers/ui/ui-styleguide/tests/paintedPairs.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { type BrandSeeds } from "../src/plan.ts";
import { clearOf, luma, toLinear } from "../src/reference.ts";
import { seedChannels, solvePalette, staticBrandSheet } from "../src/staticPalette.ts";
import { launch, type Look, LOOKS, lookName, owed, readStrips, score, STRIP_WIDTH, stripCss, stripHtml, type Strip } from "../verify/chromium.ts";
import { AUDITED, UNLISTED } from "../verify/pairs.ts";

const MODES = ["light", "dark"] as const;
/** Hard cases: the cube's corners, Paper's own brand, and the brand the package's guide uses. */
const BRANDS = ["#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff", "#ffff00", "#00ffff", "#ff00ff", "#808080", "#0f766e", "#ff3366"];

describe("the ruler", () => {
  test("agrees with published WCAG 2 ratios", () => {
    assert.equal(contrastRatio("#000000", "#ffffff"), 21); // WCAG 2.2: ratios run from 1 to 21
    assert.equal(Math.floor(contrastRatio("#767676", "#ffffff") * 100) / 100, 4.54); // the lightest grey that passes AA on white
    assert.equal(Math.floor(contrastRatio("#777777", "#ffffff") * 100) / 100, 4.47); // and the first that does not
    assert.equal(Math.floor(contrastRatio("#595959", "#ffffff") * 100) / 100, 7); // the AAA edge
  });

  test("covers every pair the package audits", () => {
    assert.equal(AUDITED.length, PAINTED_PAIRS.length);
    assert.deepEqual(AUDITED.map((p) => p.label), PAINTED_PAIRS.map((p) => p.label));
  });
});

describe("the arithmetic", () => {
  test("moves a colour no further than it has to", () => {
    for (const [ground, target] of [["#efeae0", 4.5], ["#efeae0", 7], ["#202b29", 4.5], ["#202b29", 7]] as const) {
      const under = seedChannels({ brand: ground }, "light").brand;
      const grey = clearOf([128, 128, 128], luma(toLinear(under)), target);
      const step = ground === "#efeae0" ? 1 : -1;
      const back = grey.map((c) => c + step) as unknown as typeof grey;
      assert.ok(contrastRatioOf(grey, under) >= target, `${grey} on ${ground}`);
      if (grey[0] !== 128) assert.ok(contrastRatioOf(back, under) < target, `one level less would have done on ${ground} at ${target}`);
    }
  });

  test("leaves Paper exactly as it ships", () => {
    for (const mode of MODES) {
      const solved = solvePalette({}, mode);
      for (const [name, value] of Object.entries(seedChannels({}, mode))) assert.deepEqual(solved[name as keyof typeof solved], value, `${mode} ${name}`);
    }
  });

  test("no single colour can pass stock Paper in both modes", () => {
    // The proof behind the 0 of 16,777,216 count: the two admissible luminance ranges do not meet.
    const paper = themeRegistry.paper;
    const y = (hex: string) => luma(toLinear(seedChannels({ brand: hex }, "light").brand));
    const lightCeiling = (y(paper.light.surface2) + 0.05) / 4.5 - 0.05;
    const darkFloor = (y(paper.dark.surface3) + 0.05) * 4.5 - 0.05;
    assert.ok(lightCeiling < darkFloor);
  });
});

describe("inputs", () => {
  test("only the live sheet can take a colour that exists in the page alone", () => {
    assert.throws(() => staticBrandSheet({ brand: "var(--house-accent)" }), TypeError);
    assert.match(brandSheet({ brand: "var(--house-accent)" }), /--seed-brand:var\(--house-accent\)/);
  });

  test("a seed that is not a colour does not reach the sheet", () => {
    for (const bad of ["red; } body { display:none", "</style><script>", "url(//example.test/x)", "image-set('x')", "red /* */", "", "a".repeat(201)]) {
      assert.throws(() => brandSheet({ brand: bad }), TypeError, bad);
    }
  });
});

describe("in Chromium", () => {
  let browser: Browser;
  before(async () => { browser = await launch(); });
  after(async () => { await browser.close(); });

  const open = async (css: string, look: Look, body = stripHtml()): Promise<Page> => {
    const page = await (await browser.newContext({ ...look, viewport: { width: STRIP_WIDTH, height: 40 } })).newPage();
    await page.setContent(`<style>${workflowUiStyles}</style><style>${css}</style><style>${stripCss}</style>${body}`);
    return page;
  };
  const strip = async (css: string, look: Look): Promise<Strip> => {
    const page = await open(css, look);
    const [one] = await readStrips(page, 1, 1);
    await page.context().close();
    return one!;
  };
  const [light, dark] = LOOKS as readonly [Look, Look, Look, Look];

  for (const look of LOOKS) {
    test(`every pair clears ${owed(look)}:1 for hard brands, ${lookName(look)}`, async () => {
      for (const brand of BRANDS) {
        const one = await strip(brandSheet({ brand }), look);
        assert.deepEqual(score(one, AUDITED, owed(look)).failing, [], brand);
        assert.deepEqual(score(one, UNLISTED, owed(look)).failing, [], brand);
      }
    });
  }

  test("negative control: the documented override fails, and so do broken solvers", async () => {
    const failures = async (css: string, look: Look) => score(await strip(css, look), AUDITED, 4.5).failing.length;
    assert.equal(await failures(":root:root:root { --brand:#ff3366; }", light), 8);
    assert.equal(await failures(":root:root:root { --brand:#ff3366; }", dark), 2);
    const good = brandSheet({ brand: "#ff3366" });
    for (const [from, to] of [["max(4.5, var(--contrast))", "4"], [".7152*g", ".4152*g"], [/--budget:[^;]+/g, "--budget:var(--surface)"]] as const) {
      const bad = good.replaceAll(from, to);
      assert.notEqual(bad, good, String(from));
      assert.ok(await failures(bad, light) + await failures(bad, dark) > 0, `${from} to ${to} went unnoticed`);
    }
  });

  test("matches the ahead-of-time palette to within one level", async () => {
    for (const look of LOOKS) {
      for (const brand of BRANDS) {
        const one = await strip(brandSheet({ brand }), look);
        const expected = solvePalette({ brand }, look.colorScheme, owed(look), look.contrast === "more" ? 3 : 1);
        for (const name of ["brand", "brand-soft", "text-muted", "success", "surface-2"] as const) {
          assert.ok(one[name]!.every((c, i) => Math.abs(c - expected[name][i]!) <= 1), `${brand} ${lookName(look)} ${name}: ${one[name]} for ${expected[name]}`);
        }
      }
    }
  });

  test("follows a host variable, and falls back to Paper when it is missing or not a colour", async () => {
    const sheet = brandSheet({ brand: "var(--house-accent)" });
    const page = await open(sheet, light);
    const set = async (value: string) => {
      await page.evaluate((v) => document.documentElement.style.setProperty("--house-accent", v), value);
      return (await readStrips(page, 1, 1))[0]!.brand!.join();
    };
    const paper = [15, 118, 110].join();
    assert.equal((await readStrips(page, 1, 1))[0]!.brand!.join(), paper);
    assert.notEqual(await set("#ff3366"), paper);
    assert.equal(await set("not-a-colour"), paper);
    await page.context().close();
  });

  test("takes wide-gamut and perceptual colours", async () => {
    for (const brand of ["oklch(0.8 0.2 140)", "color(display-p3 1 0.2 0.4)", "lab(90% 10 90)", "hsl(50 100% 50%)", "AccentColor"]) {
      for (const look of LOOKS) assert.deepEqual(score(await strip(brandSheet({ brand }), look), AUDITED, owed(look)).failing, [], `${brand} ${lookName(look)}`);
    }
  });

  test("gives a reader the ratio they set, and never less than AA", async () => {
    for (const [asked, least] of [[9, 9], [12, 12], [2, 4.5]] as const) {
      const css = `${brandSheet({ brand: "#ff3366" })}\n:root { --contrast:${asked}; }`;
      for (const look of [light, dark]) assert.deepEqual(score(await strip(css, look), AUDITED, least).failing, [], `${asked} ${lookName(look)}`);
    }
  });

  test("solves each nested brand on its own, islands of the other mode included", async () => {
    const scopes = ["#ff3366", "#ffee00", "#0000ff"].flatMap((b) => MODES.map((m) => stripHtml(`data-brand data-theme="${m}" style="--seed-brand:${b}"`)));
    const page = await open(brandSheet(), light, scopes.join(""));
    const strips = await readStrips(page, scopes.length, 1);
    assert.equal(new Set(strips.map((s) => s.brand!.join())).size, scopes.length);
    for (const s of strips) assert.deepEqual(score(s, AUDITED, 4.5).failing, []);
    await page.context().close();
  });

  test("solves a whole palette given to a subtree", async () => {
    const palettes = ["bg:#0b1020;--seed-surface:#141b33;--seed-text:#33405c;--seed-brand:#223a8f", "bg:#fff4e0;--seed-surface:#ffffff;--seed-text:#e8d9b8;--seed-danger:#ffb3b3"];
    const page = await open(brandSheet(), light, palettes.map((p) => stripHtml(`data-palette style="--seed-${p}"`)).join(""));
    for (const s of await readStrips(page, palettes.length, 1)) assert.deepEqual(score(s, AUDITED, 4.5).failing, []);
    await page.context().close();
  });

  test("keeps Paper, not the raw brand, where the browser lacks relative colours", async () => {
    const old = brandSheet({ brand: "#ffee00" }).replace("@supports (color: color(from", "@supports (color: unknown(from");
    for (const look of [light, dark]) assert.deepEqual(await strip(old, look), await strip("", look));
  });

  test("a host's whole palette stays legible, even one with no room for text", async () => {
    const seeds = (page: string, text: string, brand: string): BrandSeeds => ({ bg: page, surface: page, text, brand });
    for (const look of LOOKS) {
      // Mid grey, mid saturated, and text the same colour as the page: none of these is usable as given.
      for (const [page, text, brand] of [["#808080", "#808080", "#808080"], ["#c04040", "#c04040", "#c05050"], ["#000000", "#000000", "#000000"], ["#ffffff", "#ffffff", "#ffffff"]] as const) {
        assert.deepEqual(score(await strip(brandSheet(seeds(page, text, brand)), look), AUDITED, owed(look)).failing, [], `${page} ${lookName(look)}`);
      }
    }
  });
});
