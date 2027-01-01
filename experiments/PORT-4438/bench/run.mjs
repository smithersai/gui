/**
 * Three frames, the same bytes, the package's own `TerminalFrame` around each:
 *
 *   today       the committed runtime
 *   xterm-plus  xterm.js with the session's size, deep scrollback and search
 *   ledger      this experiment
 *
 * In the search suite, xterm-addon is xterm-plus searched by @xterm/addon-search,
 * without marking every match, which is its fastest.
 *
 *   DIST=dist REC=recordings node bench/run.mjs [reach|widths|search|return|flood|resize|memory|phone]...
 *
 * RUNS sets repeats (default 5), LINES the session sizes (default 50000,500000),
 * RATES how many times slower the CPU is made (default 1,6).
 * Prints a line for each measurement and writes them all to $DIST/results.json.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, devices, dist, here, machine, mount, open, rec, round, serve, stats, swipe, throttle, widths } from "./lib.mjs";

const wanted = process.argv.slice(2);
const RUNS = Number(process.env.RUNS ?? 5);
const LINES = (process.env.LINES ?? "50000,500000").split(",").map(Number);
const RATES = (process.env.RATES ?? "1,6").split(",").map(Number);
const all = ["reach", "widths", "search", "return", "flood", "resize", "memory", "phone"];
const suites = wanted.length > 0 ? wanted : all;

/** `count` lines of the recorded workload as a pty sends them, sized 120 by 36. */
const session = (count) => {
  const text = execFileSync("python3", ["-I", join(here, "workload.py"), "burst", String(count)], { maxBuffer: 2 ** 30 });
  return Buffer.concat([Buffer.from("\x1b[8;36;120t"), Buffer.from(text.toString("latin1").replaceAll("\n", "\r\n"), "latin1")]);
};
const streams = {};
for (const count of LINES) streams[`${count}.bin`] = session(count);
const server = await serve(streams);
const results = { machine: machine(), chromium: "", runs: RUNS, measurements: [] };
const report = (suite, side, name, values, unit = "ms") => {
  const row = { suite, side, name, unit, ...(Array.isArray(values) ? stats(values) : { value: values }) };
  results.measurements.push(row);
  console.log(`${suite.padEnd(7)} ${side.padEnd(11)} ${name.padEnd(52)} ${Array.isArray(values) ? `${row.median} [${row.min}..${row.max}] ${unit} n=${row.n}` : `${typeof values === "number" ? values.toLocaleString("en") : values} ${unit}`}`);
};
const browserFor = async () => {
  const browser = await chromium.launch();
  results.chromium = browser.version();
  return browser;
};
const feed = (page, name) => page.evaluate(async (name) => window.lab.write(await window.lab.load(`/rec/${name}`)), name);
const pause = (page, ms) => page.waitForTimeout(ms);

/** Every session line a person can bring on screen by scrolling up from the end, a page at a time. */
const reach = async (page, frame) => {
  const box = await page.locator("iframe").boundingBox();
  await page.mouse.move(box.x + 200, box.y + 200);
  const seen = new Set();
  let still = 0;
  while (still < 4) {
    const ids = await frame.evaluate(() => [...(document.querySelector(".xterm-rows, [data-ledger]")?.textContent ?? "").matchAll(/#(\d{6}) /g)].map((match) => Number(match[1])));
    const before = seen.size;
    for (const id of ids) seen.add(id);
    still = seen.size === before ? still + 1 : 0;
    await page.mouse.wheel(0, -400);
    await pause(page, 40);
  }
  return seen.size;
};

const run = {
  async reach() {
    const truth = readFileSync(join(rec, "truth.txt"), "utf8").split("\n").filter((line) => /^#\d{6} /.test(line)).map((line) => line.trimEnd());
    const browser = await browserFor();
    report("reach", "tmux", "lines the session printed", truth.length, "lines");
    for (const [side, stream, what] of [
      ["today", "watcher.bin", "what a watcher is sent now"],
      ["today", "owner.bin", "what the owner is sent now"],
      ["today", "pane.bin", "the pane's own output"],
      ["xterm-plus", "watcher.bin", "what a watcher is sent now"],
      ["ledger", "watcher.bin", "what a watcher is sent now"],
      ["xterm-plus", "pane.bin", "the pane's own output"],
      ["ledger", "pane.bin", "the pane's own output"],
    ]) {
      const { context, page } = await open(browser, server.url);
      const frame = await mount(page, { runtime: side });
      await feed(page, stream);
      await pause(page, 300);
      if (side !== "today" && stream === "pane.bin") {
        const held = (await frame.evaluate(() => window.bench.text())).map((line) => line.trimEnd()).filter((line) => /^#\d{6} /.test(line));
        report("reach", side, `kept, identical to tmux and in order: ${what}`, held.filter((line, i) => line === truth[i]).length, "lines");
      } else report("reach", side, `seen by scrolling up from the end: ${what}`, await reach(page, frame), "lines");
      await context.close();
    }
    await browser.close();
  },

  async widths() {
    const browser = await browserFor();
    for (const side of ["today", "xterm-plus", "ledger"]) {
      const { context, page } = await open(browser, server.url);
      await mount(page, { runtime: side });
      const all = await widths(page);
      const wrong = all.filter(({ here, tmux }) => here !== tmux);
      report("widths", side, `of ${all.length} texts, those as wide as in tmux`, all.length - wrong.length, "texts");
      if (wrong.length > 0) report("widths", side, "not", wrong.map(({ text, tmux, here }) => `${text} ${here}≠${tmux}`).join("  "), "");
      await context.close();
    }
    await browser.close();
  },

  async search() {
    for (const count of LINES) {
      for (const rate of RATES) {
        const frames = {};
        const browsers = [];
        for (const runtime of ["xterm-plus", "ledger"]) {
          const browser = await browserFor();
          browsers.push(browser);
          const { context, page } = await open(browser, server.url);
          frames[runtime] = await mount(page, { runtime });
          await feed(page, `${count}.bin`);
          await pause(page, 500);
          await throttle(context, page, rate);
        }
        const sides = [["xterm-plus", "xterm-plus", "find"], ["xterm-addon", "xterm-plus", "findOne"], ["ledger", "ledger", "find"]];
        for (const [query, what, expect] of [["E4000", "the oldest error, by its code", "#000500 "], ["error", "a common word", "ERROR"], ["zzzz", "nothing to find", ""]]) {
          const got = new Map(sides.map(([side]) => [side, { first: [], whole: [], stall: [] }]));
          for (let i = 0; i < RUNS; i++) {
            for (const [side, runtime, find] of sides) {
              const one = await frames[runtime].evaluate(async ([query, expect, find]) => {
                window.bench.toBottom();
                await window.bench[find]("");
                for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
                const shown = () => expect !== "" && document.querySelector(".xterm-rows, [data-ledger-near]").textContent.replaceAll("\u00a0", " ").includes(expect);
                const started = performance.now();
                let last = started;
                let stall = 0;
                let first = 0;
                let running = true;
                const beat = () => {
                  const now = performance.now();
                  stall = Math.max(stall, now - last);
                  last = now;
                  if (first === 0 && shown()) first = now - started;
                  if (running || (expect !== "" && first === 0 && now - started < 60_000)) requestAnimationFrame(beat);
                };
                requestAnimationFrame(beat);
                await window.bench[find](query);
                const whole = performance.now() - started;
                await new Promise(requestAnimationFrame);
                running = false;
                while (expect !== "" && first === 0 && performance.now() - started < 60_000) await new Promise(requestAnimationFrame);
                await new Promise(requestAnimationFrame);
                return { first, whole, stall };
              }, [query, expect, find]);
              for (const [name, value] of Object.entries(one)) got.get(side)[name].push(value);
            }
          }
          for (const [side, { first, stall, whole }] of got) {
            const name = `${count.toLocaleString("en")} lines, CPU/${rate}, ${what}`;
            if (expect !== "") report("search", side, `${name}: on screen`, first);
            report("search", side, `${name}: all of it searched`, whole);
            report("search", side, `${name}: longest freeze`, stall);
          }
        }
        for (const browser of browsers) await browser.close();
      }
    }
  },

  async return() {
    const count = LINES[0];
    const sides = [["today", false], ["xterm-plus", true], ["ledger", true]];
    const times = { today: [], "xterm-plus": [], ledger: [] };
    const lines = {};
    for (let i = 0; i < RUNS; i++) {
      for (const [side, keep] of sides) {
        const browser = await browserFor();
        const { page } = await open(browser, server.url);
        await mount(page, { runtime: side }, keep);
        await feed(page, `${count}.bin`);
        // Other content pushes the frame off screen, and its document goes; then the reader comes back to it.
        await page.evaluate(() => window.lab.space(4000));
        await page.waitForSelector("iframe", { state: "detached" });
        times[side].push(await page.evaluate(async (side) => {
          const { lab } = window;
          const host = side === "today" ? await lab.load("/rec/reattach.bin") : undefined;
          const before = lab.log.connections;
          const started = performance.now();
          lab.space(0);
          while (lab.log.connections === before) await new Promise((resolve) => setTimeout(resolve, 1));
          // Today the host's tmux paints its screen again; its round trip isn't counted.
          if (host !== undefined) await lab.write(host);
          else await lab.settled();
          return performance.now() - started;
        }, side));
        const frame = await (await page.waitForSelector("iframe")).contentFrame();
        // Counted once: reading today's by scrolling is slow, and the bytes are the same each time.
        if (i === 0) lines[side] = side === "today"
          ? await reach(page, frame)
          : (await frame.evaluate(() => window.bench.text())).filter((line) => /^#\d{6} /.test(line)).length;
        await browser.close();
      }
    }
    for (const [side] of sides) {
      report("return", side, `${count.toLocaleString("en")} lines: back on screen after scrolling away`, times[side]);
      report("return", side, `${count.toLocaleString("en")} lines: still there`, lines[side], "lines");
    }
  },

  async flood() {
    const count = LINES.at(-1);
    const bytes = streams[`${count}.bin`];
    for (const rate of RATES) {
      const got = { today: { total: [], stall: [], key: [] }, "xterm-plus": { total: [], stall: [], key: [] }, ledger: { total: [], stall: [], key: [] } };
      for (let i = 0; i < Math.min(RUNS, 3); i++) {
        for (const [side, { key, stall, total }] of Object.entries(got)) {
          const browser = await browserFor();
          const { context, page, errors } = await open(browser, server.url);
          const frame = await mount(page, { runtime: side });
          await page.evaluate(async (name) => void (window.data = await window.lab.load(`/rec/${name}`)), `${count}.bin`);
          await throttle(context, page, rate);
          await page.evaluate(() => window.lab.focus());
          await frame.evaluate(() => {
            window.stall = 0;
            let last = performance.now();
            const beat = () => {
              const now = performance.now();
              window.stall = Math.max(window.stall, now - last);
              last = now;
              requestAnimationFrame(beat);
            };
            requestAnimationFrame(beat);
          });
          // 20 MB each second, about a fast connection's worth, with a key pressed every 250 ms.
          const flood = page.evaluate(async () => {
            const started = performance.now();
            await window.lab.pour(window.data, { size: 32768, perTick: 200_000, tickMs: 10 });
            const sent = performance.now() - started;
            await window.lab.settled();
            return { sent, total: performance.now() - started };
          });
          let flooding = true;
          void flood.then(() => (flooding = false), () => (flooding = false));
          while (flooding) {
            const answered = page.evaluate(async () => {
              const { lab } = window;
              const before = lab.log.inputs.length;
              const started = performance.now();
              while (lab.log.inputs.length === before && performance.now() - started < 60_000) await new Promise((resolve) => setTimeout(resolve, 1));
              return performance.now() - started;
            });
            await page.keyboard.press("Control+c");
            key.push(await answered);
            await pause(page, 250);
          }
          const { sent, total: took } = await flood;
          total.push(took - sent);
          stall.push(await frame.evaluate(() => window.stall));
          if (errors.length > 0) report("flood", side, `CPU/${rate}: page error`, errors[0].slice(0, 90), "");
          await browser.close();
        }
      }
      for (const [side, { key, stall, total }] of Object.entries(got)) {
        const name = `${count.toLocaleString("en")} lines, ${round(bytes.length / 1e6)} MB at 20 MB/s, CPU/${rate}`;
        report("flood", side, `${name}: behind the last byte by`, total);
        report("flood", side, `${name}: longest freeze`, stall);
        report("flood", side, `${name}: Ctrl+C reaches the page in`, key);
      }
    }
  },

  async resize() {
    for (const count of LINES) {
      const pages = {};
      const browsers = [];
      for (const side of ["xterm-plus", "ledger"]) {
        const browser = await browserFor();
        browsers.push(browser);
        const { page } = await open(browser, server.url);
        await mount(page, { runtime: side });
        await feed(page, `${count}.bin`);
        await pause(page, 500);
        pages[side] = page;
      }
      const times = { "xterm-plus": [], ledger: [] };
      for (let i = 0; i < RUNS; i++) {
        for (const [side, page] of Object.entries(pages)) {
          times[side].push(await page.evaluate(async (cols) => {
            const started = performance.now();
            await window.lab.write(`\x1b[8;36;${cols}t`);
            // The answer comes before the drawing, which counts too.
            for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
            return performance.now() - started;
          }, i % 2 === 0 ? 70 : 120));
          await pause(page, 100);
        }
      }
      for (const [side, values] of Object.entries(times)) report("resize", side, `${count.toLocaleString("en")} lines: wrapped again for a new width and drawn`, values);
      for (const browser of browsers) await browser.close();
    }
  },

  async memory() {
    /** Proportional memory of every process of a browser, from the kernel. */
    const resident = (root) => {
      const children = new Map();
      for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
        try {
          const parent = /\) \S (\d+)/.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))[1];
          children.set(parent, [...(children.get(parent) ?? []), pid]);
        } catch {}
      }
      let kib = 0;
      const walk = (pid) => {
        try {
          kib += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))[1]);
        } catch {}
        for (const child of children.get(pid) ?? []) walk(child);
      };
      for (const pid of children.get(String(process.pid)) ?? []) if (existsSync(`/proc/${pid}/cmdline`) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("chrom")) walk(pid);
      return (kib * 1024) / 1e6;
    };
    for (const count of LINES) {
      for (const side of ["today", "xterm-plus", "ledger"]) {
        // Past 50 MB at once xterm.js discards output, and today's frame never answers again.
        if (side === "today" && streams[`${count}.bin`].length > 50e6) continue;
        const used = [];
        for (let i = 0; i < Math.min(RUNS, 3); i++) {
          const browser = await browserFor();
          const { context, page } = await open(browser, server.url);
          await mount(page, { runtime: side });
          const settle = async () => {
            for (const target of [page, ...page.frames().slice(1)]) await (await context.newCDPSession(target).catch(() => undefined))?.send("HeapProfiler.collectGarbage");
            await pause(page, 1500);
          };
          await settle();
          const before = resident(process.pid);
          await feed(page, `${count}.bin`);
          await settle();
          used.push(resident(process.pid) - before);
          await browser.close();
        }
        report("memory", side, `${count.toLocaleString("en")} lines: the browser grew by`, used, "MB");
      }
    }
  },

  async phone() {
    const browser = await browserFor();
    // What the session's screen ends with, as tmux keeps it.
    const last = readFileSync(join(rec, "truth.txt"), "utf8").split("\n").filter((line) => /^#\d{6} /.test(line)).slice(-10).map((line) => line.trimEnd());
    for (const side of ["today", "xterm-plus", "ledger"]) {
      const { context, page } = await open(browser, server.url, { ...devices["Pixel 7"] });
      const frame = await mount(page, { runtime: side, width: "100%", height: 640, readOnly: true });
      const bytes = side === "today" ? "watcher.bin" : "pane.bin";
      await page.evaluate(async (name) => window.lab.pour(await window.lab.load(`/rec/${name}`)), bytes);
      await pause(page, 1500);
      const read = () => frame.evaluate(() => {
        const row = document.querySelector(".xterm-rows > div, [data-ledger-now] > div");
        const root = document.querySelector(".xterm, [data-ledger]");
        const text = [...document.querySelectorAll(".xterm-rows > div, [data-ledger-line], [data-ledger-now] > div")].map((row) => row.textContent).join("").replaceAll("\u00a0", " ");
        return { font: parseFloat(getComputedStyle(row).fontSize), select: getComputedStyle(root).userSelect, ids: [...text.matchAll(/#(\d{6}) /g)].map((match) => Number(match[1])), text };
      });
      const end = await read();
      report("phone", side, "text size of a 120-column session", end.font, "px");
      report("phone", side, "of the session's last 10 lines, those shown right", last.filter((line) => end.text.includes(line)).length, "lines");
      report("phone", side, "a finger can select text (user-select)", end.select === "none" ? "no" : "yes", "");
      const top = () => frame.evaluate(() => {
        const { top } = document.querySelector("[data-ledger], .xterm-screen").getBoundingClientRect();
        const rows = [...document.querySelectorAll("[data-ledger-line], [data-ledger-now] > div, .xterm-rows > div")];
        return Number(rows.filter((row) => row.getBoundingClientRect().bottom > top + 4).map((row) => /^#(\d{6})/.exec(row.textContent)).find((match) => match !== null)[1]);
      });
      const before = await top();
      await swipe(context, page, 6);
      report("phone", side, "lines back after six swipes", before - (await top()), "lines");
      await page.screenshot({ path: join(dist, `phone-${side}.png`) });
      await context.close();
    }
    await browser.close();
  },
};

for (const suite of suites) await run[suite]();
results.machine.after = machine().load;
const file = join(dist, `results-${suites.length === all.length ? "all" : suites.join("-")}.json`);
writeFileSync(file, JSON.stringify(results, null, 1));
console.log(JSON.stringify(results.machine), file);
server.close();
