/**
 * `node --test test/lens.browser.test.mjs`: the built page in Chromium. Each check runs on the view, and again on
 * something broken, which it must catch.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { serve } from "../scripts/serve.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server;
let browser;
let context;
before(async () => {
  server = await serve();
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
});
after(async () => {
  await browser.close();
  server.close();
});

const fixture = (name) => readFileSync(new URL(`../dist/fixtures/${name}`, import.meta.url), "utf8");

/** Opens a view; `contents` serves a made-up file under the fixture's name. */
const open = async (view, file, { line, contents, until = "settled", follow = false } = {}) => {
  const page = await context.newPage();
  page.on("pageerror", (error) => assert.fail(`page error: ${error.message}`));
  if (contents !== undefined) await page.route(`**/fixtures/${file}`, (route) => route.fulfill({ body: contents, contentType: "text/plain; charset=utf-8" }));
  await page.goto(`${server.url}?${new URLSearchParams({ view, file, hold: "", ...(line ? { line: String(line) } : {}), ...(follow ? { follow: "" } : {}) })}`);
  await page.waitForFunction(() => window.loaded);
  await page.evaluate(() => window.show());
  if (view === "lens") await page.waitForFunction((until) => document.querySelector(".lens")?.dataset[until] !== undefined, until, { timeout: 60_000 });
  else await page.waitForFunction(() => document.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-line] span[style]"), null, { timeout: 60_000 });
  return page;
};

/** Every colour on screen for `lines`, one entry per character that isn't blank. */
const colours = (page, lines) => page.evaluate((lines) => {
  const root = document.querySelector("diffs-container")?.shadowRoot;
  if (root) {
    return lines.map((line) => {
      const out = [];
      const walk = document.createTreeWalker(root.querySelector(`[data-line="${line}"]`), NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) for (const letter of walk.currentNode.nodeValue) if (letter.trim() !== "") out.push(`${letter} ${getComputedStyle(walk.currentNode.parentElement).color}`);
      return out;
    });
  }
  const inks = new Map();
  for (const [name, ranges] of CSS.highlights) {
    if (!name.startsWith("lens-ink-")) continue;
    for (const range of ranges) {
      if (!inks.has(range.startContainer)) inks.set(range.startContainer, []);
      inks.get(range.startContainer).push([range.startOffset, range.endOffset, name]);
    }
  }
  return lines.map((line) => {
    const row = document.querySelector(`[data-line="${line}"]`);
    const spans = inks.get(row.firstChild) ?? [];
    let at = 0;
    return [...row.textContent].flatMap((letter) => {
      const offset = at;
      at += letter.length;
      if (letter.trim() === "") return [];
      const span = spans.find(([start, end]) => start <= offset && offset < end);
      return [`${letter} ${getComputedStyle(row, span ? `::highlight(${span[2]})` : null).color}`];
    });
  });
}, lines);

const differences = (a, b) => a.flatMap((line, index) => line.filter((entry, at) => entry !== b[index][at]).concat(line.length === b[index].length ? [] : ["length"])).length;

/** The non-blank text a screen reader is given, in its order. */
const heard = async (page) => {
  const session = await context.newCDPSession(page);
  const { nodes } = await session.send("Accessibility.getFullAXTree");
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  let text = "";
  const visit = (node) => {
    if (node.role?.value === "StaticText" && !node.ignored) text += node.name?.value ?? "";
    else for (const child of node.childIds ?? []) if (byId.has(child)) visit(byId.get(child));
  };
  visit(nodes[0]);
  return text.replace(/\s+/g, "");
};
const spoken = (text) => text.replace(/\s+/g, "");

const near = (line, count = 20) => Array.from({ length: count }, (_, index) => line - count / 2 + index);

test("the page holds the file exactly, for every fixture", async () => {
  for (const file of ["PackageRunner.ts", "ProductApi.ts", "extended_mutations.py", "pnpm-lock.yaml", "CHANGELOG.md", "vibelang.vibe", "RepoView.tsx", "chatApi.ts", "SmithersModels.swift"]) {
    const page = await open("lens", file, { until: "complete" });
    assert.ok(await page.evaluate(() => document.querySelector(".lens").textContent === window.contents), file);
    await page.close();
  }
});

test("made-up files: empty, CRLF, no final newline, emoji, markup", async () => {
  for (const contents of ["", "\n", "a\r\nb\r\n", "no newline", "🙂".repeat(20_000), "<b>&amp;</b>\n<script>throw 1</script>\n"]) {
    const page = await open("lens", "RepoView.tsx", { contents });
    assert.equal(await page.evaluate(() => document.querySelector(".lens").textContent), contents);
    await page.close();
  }
});

test("colours equal CodeFileView's, character by character, at the top, after a jump and at the end", async () => {
  for (const [file, last] of [["PackageRunner.ts", 7_720], ["extended_mutations.py", 6_090]]) {
    const current = await open("current", file);
    const seen = new Set();
    const paper = await current.evaluate(() => getComputedStyle(document.querySelector("diffs-container").shadowRoot.querySelector("pre")).backgroundColor);
    for (const line of [undefined, 2_500, Math.floor(last * 0.9), last]) {
      const lines = near(line ?? 11);
      const page = await open("lens", file, { line });
      // A jump shows a guess first; the exact colours follow.
      await page.waitForFunction((line) => { const { lens } = window; const row = document.querySelector(`[data-line="${line}"]`); return lens.painted.get(lens.numbers.get(row.parentElement))?.exact; }, lines[10], { timeout: 60_000 });
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".lens")).backgroundColor), paper);
      const [expected, actual] = [await colours(current, lines), await colours(page, lines)];
      assert.ok(expected.flat().length > 100);
      for (const entry of expected.flat()) seen.add(entry.slice(entry.indexOf("rgb")));
      assert.equal(differences(expected, actual), 0, `${file}:${line ?? 1}`);
      if (line === undefined) {
        // Broken on purpose: one token loses its colour.
        await page.evaluate(() => { for (const [name, ranges] of CSS.highlights) if (name.startsWith("lens-ink-") && ranges.size > 0) return ranges.clear(); });
        assert.ok(differences(expected, await colours(page, lines)) > 0, "a lost colour is caught");
      }
      await page.close();
    }
    assert.ok(seen.size > 2, `only ${seen.size} colours compared`);
    await current.close();
  }
});

test("rows, a selection and a found match survive the colours arriving", async () => {
  const page = await context.newPage();
  await page.goto(`${server.url}?view=lens&file=PackageRunner.ts&hold`);
  await page.waitForFunction(() => window.loaded);
  assert.deepEqual(
    await page.evaluate(async () => {
      window.show();
      while (!document.querySelector(".lens-row")) await new Promise((resolve) => requestAnimationFrame(resolve));
      const rows = [...document.querySelectorAll(".lens-row")].map((row) => [row, row.firstChild]);
      const early = document.querySelector(".lens").dataset.colored === undefined;
      const found = window.find("Executes a planned graph");
      while (document.querySelector(".lens").dataset.settled === undefined) await new Promise((resolve) => requestAnimationFrame(resolve));
      return { early, found, same: rows.every(([row, text]) => row.isConnected && row.firstChild === text), selected: getSelection().toString() };
    }),
    { early: true, found: true, same: true, selected: "Executes a planned graph" },
  );
  await page.close();
});

test("the browser finds a line anywhere in the file; the windowed view does not", async () => {
  const lines = fixture("PackageRunner.ts").split("\n").map((line) => line.trim()).filter((line) => line.length > 30);
  const wanted = [lines[5], lines[Math.floor(lines.length / 2)], lines.at(-1)];
  const found = (page) => page.evaluate((wanted) => wanted.map((line) => { getSelection().removeAllRanges(); return window.find(line, true, false, true); }), wanted);
  const page = await open("lens", "PackageRunner.ts", { until: "complete" });
  assert.deepEqual(await found(page), [true, true, true]);
  await page.close();
  const broken = await open("windowed", "PackageRunner.ts");
  assert.ok((await found(broken)).includes(false));
  await broken.close();
});

test("a screen reader has every line in order, without the numbers, once the view settles", async () => {
  const text = spoken(fixture("PackageRunner.ts"));
  const page = await open("lens", "PackageRunner.ts");
  assert.ok(await heard(page) === text);
  // Broken on purpose: chunks off screen skipped again, as `content-visibility: auto` alone leaves them.
  await page.evaluate(() => { for (const chunk of document.querySelectorAll(".lens-chunk")) chunk.style.contentVisibility = ""; });
  await page.waitForTimeout(500);
  assert.ok((await heard(page)).length < text.length / 10, "skipped chunks are caught");
  await page.close();
});

test("copy gives the file's own text", async () => {
  const long = "alpha beta ".repeat(2_000);
  const contents = `first\r\nsecond\r\n${long}\r\nlast\r\n`;
  const page = await open("lens", "RepoView.tsx", { contents });
  const copied = async () => {
    await page.keyboard.press("Control+c");
    return page.evaluate(() => navigator.clipboard.readText());
  };
  await page.focus(".lens");
  await page.keyboard.press("Control+a");
  assert.ok(await copied() === contents, "select all");
  await page.evaluate(() => {
    const rows = document.querySelectorAll(".lens-row");
    getSelection().setBaseAndExtent(rows[1].firstChild, 3, rows[rows.length - 1].firstChild, 2);
  });
  const part = contents.slice(contents.indexOf("second") + 3, contents.lastIndexOf("last") + 2);
  assert.ok(await copied() === part, "a part that crosses the cut line");
  // Broken on purpose: without the view's handler the cut line comes back with breaks the file does not have.
  await page.evaluate(() => document.querySelector(".lens").removeEventListener("copy", window.lens.copy));
  assert.ok(await copied() !== part, "the browser's own copy differs");
  await page.close();
});

test("arrow keys land where the package's own rule lands", async () => {
  const walk = async (view, selector) => {
    const page = await open(view, "PackageRunner.ts", { follow: true });
    await page.focus(selector);
    const seen = [];
    for (const key of ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowUp", "ArrowDown", "ArrowRight"]) {
      await page.keyboard.press(key);
      await page.waitForTimeout(60);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
      seen.push(await page.evaluate(() => window.cursor));
    }
    await page.close();
    return seen;
  };
  const expected = await walk("current", ".sui-code-view");
  assert.ok(new Set(expected.map((at) => `${at?.line}:${at?.column}`)).size > 5, "the cursor moves");
  assert.deepEqual(await walk("lens", ".lens"), expected);
});

test("a new width settles again, and the line opened stays in view", async () => {
  const page = await open("lens", "PackageRunner.ts", { line: 7_000 });
  const inView = () => page.evaluate(() => { const box = document.querySelector('[data-line="7000"]').getBoundingClientRect(); return box.top > 0 && box.bottom < innerHeight; });
  assert.ok(await inView());
  await page.setViewportSize({ width: 700, height: 800 });
  await page.waitForFunction(() => document.querySelector(".lens").dataset.settled === undefined);
  await page.waitForFunction(() => document.querySelector(".lens").dataset.settled !== undefined);
  assert.ok(await inView());
  await page.close();
});
