/**
 * The browser's own find bar, in a real window: opens a file, presses Ctrl+F, types a word, saves a screenshot.
 * The bar's count is the browser's; the number printed here is the file's.
 *
 *   PYTHONPATH=<python-xlib> xvfb-run -a -s "-screen 0 1280x900x24" node bench/findbar.mjs <view> <file> <word> <out.png>
 *
 * Needs Xvfb, ImageMagick's `import` and python-xlib.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { serve } from "../scripts/serve.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const [view, file, word, out] = process.argv.slice(2);
const press = (...input) => execFileSync("python3", [fileURLToPath(new URL("keys.py", import.meta.url)), ...input], { stdio: "inherit" });

const server = await serve();
// A window with nothing to fetch: the page is local, so every other host is refused.
const browser = await chromium.launch({
  headless: false,
  args: ["--window-size=1280,900", "--window-position=0,0", "--disable-background-networking", "--disable-component-update", "--proxy-server=direct://", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
});
const page = await browser.newPage({ viewport: null });
await page.goto(`${server.url}?${new URLSearchParams({ view, file })}`);
await page.waitForFunction(() => window.loaded);
await wait(6_000);
const count = await page.evaluate((word) => window.contents.toLowerCase().split(word.toLowerCase()).length - 1, word);
press("click", "900", "600");
await wait(300);
press("combo", "Control_L", "f");
await wait(700);
press("text", word);
await wait(8_000);
execFileSync("import", ["-window", "root", out]);
console.log(JSON.stringify({ view, file, word, inFile: count, screenshot: out }));
await browser.close();
server.close();
