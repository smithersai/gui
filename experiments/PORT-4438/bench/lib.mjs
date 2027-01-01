import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

export const here = fileURLToPath(new URL("..", import.meta.url));
export const dist = resolve(process.env.DIST ?? join(here, "dist"));
export const rec = resolve(process.env.REC ?? join(here, "recordings"));
export const { chromium, devices } = createRequire(import.meta.url)("playwright");
const types = { html: "text/html", js: "text/javascript", bin: "application/octet-stream" };

/** Serves the built page, and byte streams by name: files from `rec`, or bytes given here. */
export const serve = async (streams = {}) => {
  const server = createServer(async (request, response) => {
    const name = new URL(request.url, "http://x").pathname.slice(1) || "index.html";
    try {
      const body = name.startsWith("rec/") ? (streams[name.slice(4)] ?? (await readFile(join(rec, name.slice(4))))) : await readFile(join(dist, name));
      response.setHeader("content-type", types[name.split(".").pop()] ?? "application/octet-stream");
      response.end(body);
    } catch {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
};

export const open = async (browser, url, options = {}) => {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 }, ...options });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => /Content Security Policy|Refused to|error/i.test(message.text()) && errors.push(message.text()));
  await page.goto(url);
  return { context, page, errors };
};
export const mount = async (page, options, keep = false) => {
  await page.evaluate(([mount, keep]) => window.lab.mount(mount, keep), [options, keep]);
  return (await (await page.waitForSelector("iframe")).contentFrame());
};
export const throttle = async (context, page, rate) => {
  if (rate === 1) return;
  for (const target of [page, ...page.frames().slice(1)]) {
    // A sandboxed frame may be its own process, with its own session; in the page's process the page's covers it.
    const session = await context.newCDPSession(target).catch(() => undefined);
    await session?.send("Emulation.setCPUThrottlingRate", { rate });
  }
};
export const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { n: sorted.length, min: round(sorted[0]), median: round(at(0.5)), max: round(sorted.at(-1)) };
};
export const round = (value) => Math.round(value * 10) / 10;
export const machine = () => ({ cpu: os.cpus()[0].model, cores: os.cpus().length, load: os.loadavg().map(round), node: process.version });
/** The column each recorded text leaves the cursor in, here and in tmux, asked through the frame's own protocol. */
export const widths = async (page) => {
  const columns = JSON.parse(await readFile(join(rec, "columns.json"), "utf8"));
  const out = [];
  for (const [text, tmux] of Object.entries(columns)) {
    const here = await page.evaluate(async (text) => {
      const { lab } = window;
      const from = lab.log.inputs.length;
      await lab.write(`\r\n${text}`);
      return Number(/\x1b\[\d+;(\d+)R/.exec(lab.log.inputs.slice(from).join(""))[1]) - 1;
    }, text);
    out.push({ text, tmux, here });
  }
  return out;
};
/** Drags one finger down the frame `count` times, 480 px each. */
export const swipe = async (context, page, count) => {
  const client = await context.newCDPSession(page);
  const box = await page.locator("iframe").boundingBox();
  const touch = (type, y) => client.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: box.x + 150, y: box.y + y }] });
  for (let i = 0; i < count; i++) {
    await touch("touchStart", 100);
    for (let y = 140; y <= 580; y += 40) {
      await touch("touchMove", y);
      await page.waitForTimeout(8);
    }
    await touch("touchEnd");
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(1000);
};
