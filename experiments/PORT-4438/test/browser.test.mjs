/** The ledger inside the package's own `TerminalFrame`, in Chromium: what a person can see and do. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, mount, open, serve, swipe, widths } from "../bench/lib.mjs";

let browser;
let server;
before(async () => {
  server = await serve();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

const inFrame = (name, options, body) => test(name, { timeout: 60_000 }, async () => {
  const { runtime = "ledger", keep = false, context: contextOptions, ...rest } = options;
  const { context, page, errors } = await open(browser, server.url, contextOptions);
  const requests = [];
  page.on("request", (request) => request.url().startsWith("http") && requests.push(request.url()));
  const frame = await mount(page, { runtime, ...rest }, keep);
  await body({ page, frame, requests, write: (data) => page.evaluate((data) => window.lab.write(data), data), log: () => page.evaluate(() => window.lab.log) });
  assert.deepEqual(errors, [], "page errors and policy violations");
  await context.close();
});
/** The focus goes over the same port as output, so an answer means it has arrived. */
const focus = (page) => page.evaluate(() => (window.lab.focus(), window.lab.settled()));
const frames = (frame, count = 3) => frame.evaluate(async (count) => { for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame); }, count);
const shown = (frame) => frame.evaluate(() => document.querySelector("[data-ledger]").innerText);
const numbered = (from, to, tail = "") => Array.from({ length: to - from }, (_, i) => `#${String(from + i).padStart(6, "0")} line${tail}`).join("\r\n") + "\r\n";

inFrame("types, sends control keys and pastes; ⌘K and Ctrl+K go to the page", {}, async ({ frame, log, page, requests, write }) => {
  await write("\x1b[?2004h$ ");
  await focus(page);
  await page.keyboard.type("ls é");
  for (const key of ["Enter", "Escape", "Tab", "ArrowUp", "Control+c", "Backspace"]) await page.keyboard.press(key);
  await page.keyboard.press("Control+k");
  await page.keyboard.press("Meta+k");
  await frame.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "one\ntwo 🙂");
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.evaluate(() => window.lab.settled());
  const { inputs, keys } = await log();
  assert.equal(inputs.filter((data) => !/^\x1b\[\d+;\d+R$/.test(data)).join(""), "ls é\r\x1b\t\x1b[A\x03\x7f\x1b[200~one\rtwo 🙂\x1b[201~");
  assert.equal(keys, 2);
  assert.deepEqual(requests, []);
});

inFrame("a read-only frame sends nothing", { readOnly: true }, async ({ frame, log, page }) => {
  await page.evaluate(() => window.lab.pour(new TextEncoder().encode("hello\x1b[6n")));
  await frames(frame, 5);
  await page.evaluate(() => window.lab.focus());
  await frames(frame, 5);
  await page.keyboard.type("no");
  await page.keyboard.press("Control+c");
  await frames(frame, 5);
  assert.deepEqual((await log()).inputs, []);
  assert.match(await shown(frame), /hello/);
});

inFrame("Tab is the shell's until Ctrl+Shift+M", {}, async ({ log, page, write }) => {
  await write("$ ");
  await focus(page);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Control+Shift+M");
  await page.keyboard.press("Shift+Tab");
  await page.evaluate(() => window.lab.settled());
  assert.equal((await log()).inputs.filter((data) => data.includes("\t") || data.includes("[Z")).join(""), "\t");
});

inFrame("a link opens on a click; one whose text names another host asks first", {}, async ({ frame, log, page, write }) => {
  await write("see https://one.test/a\r\n\x1b]8;;https://evil.test/x\x07https://bank.test\x1b]8;;\x07\r\n");
  await frames(frame);
  await frame.click("a[data-url='https://one.test/a']");
  await frame.click("a[data-url='https://evil.test/x']");
  assert.deepEqual((await log()).links, ["https://one.test/a"]);
  const strip = frame.locator("[data-smithers-terminal-link]");
  assert.equal(await strip.textContent(), "https://evil.test/x");
  // A click made by script never confirms.
  await strip.evaluate((element) => element.click());
  assert.equal((await log()).links.length, 1);
  await strip.click();
  await frames(frame);
  assert.deepEqual((await log()).links, ["https://one.test/a", "https://evil.test/x"]);
});

inFrame("scrolling back holds its place while output goes on, and Latest returns", {}, async ({ frame, page, write }) => {
  await write(numbered(0, 5000));
  await frames(frame);
  assert.match(await shown(frame), /#004999 line/);
  const box = await page.locator("iframe").boundingBox();
  await page.mouse.move(box.x + 100, box.y + 100);
  await page.mouse.wheel(0, -20_000);
  await page.waitForTimeout(200);
  const first = () => frame.evaluate(() => {
    const top = document.querySelector("[data-ledger]").getBoundingClientRect().top;
    return [...document.querySelectorAll("[data-ledger-line]")].find((line) => line.getBoundingClientRect().bottom > top + 1).textContent;
  });
  const held = await first();
  await write(numbered(5000, 9000));
  await frames(frame);
  assert.equal(await first(), held);
  await frame.click("[data-ledger-end]");
  await frames(frame);
  assert.match(await shown(frame), /#008999 line/);
});

inFrame("text selected in the history stays selected while output goes on", {}, async ({ frame, page, write }) => {
  await write(numbered(0, 3000));
  const box = await page.locator("iframe").boundingBox();
  await page.mouse.move(box.x + 100, box.y + 100);
  await page.mouse.wheel(0, -10_000);
  await page.waitForTimeout(500);
  await page.mouse.move(box.x + 12, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y + 200, { steps: 4 });
  await page.mouse.up();
  const selected = () => frame.evaluate(() => getSelection().toString());
  const before = await selected();
  assert.ok(before.split("\n").length > 5, before);
  await write(numbered(3000, 6000));
  await page.waitForTimeout(500);
  assert.equal(await selected(), before);
});

inFrame("search goes from the newest match to the oldest and marks it", {}, async ({ frame, page, write }) => {
  await write(numbered(0, 3000).replace("#000007 line", "#000007 needle") + numbered(3000, 6000).replace("#005900 line", "#005900 NEEDLE"));
  await focus(page);
  await page.keyboard.press("Control+f");
  await page.keyboard.type("needle");
  await page.waitForTimeout(200);
  const status = () => frame.locator("[data-ledger-find] [role=status]").textContent();
  assert.equal(await status(), "1 of 2");
  assert.match(await shown(frame), /#005900 NEEDLE/);
  await page.keyboard.press("Enter");
  await frames(frame);
  assert.equal(await status(), "2 of 2");
  assert.match(await shown(frame), /#000007 needle/);
  assert.equal(await frame.evaluate(() => [...CSS.highlights.get("ledger-here")].map(String).join()), "needle");
  await page.keyboard.press("Escape");
  assert.equal(await frame.locator("[data-ledger-find]").isVisible(), false);
});

inFrame("each line is as tall as the arithmetic says, at phone width too", { width: 340 }, async ({ frame, page, write }) => {
  const words = ["plain words here ", "你好世界", "naïve café ", "🙂👍🏽", "→ ✓ ", "한국어", "https://example.test/a?b=c ", "x".repeat(70)];
  let seed = 7;
  const next = () => (seed = (seed * 48271) % 2147483647);
  const lines = Array.from({ length: 400 }, () => Array.from({ length: next() % 9 }, () => words[next() % words.length]).join(""));
  await write(`\x1b[8;36;120t${lines.join("\r\n")}\r\n`);
  const box = await page.locator("iframe").boundingBox();
  await page.mouse.move(box.x + 100, box.y + 100);
  const wrong = new Set();
  let measured = 0;
  for (let i = 0; i < 60; i++) {
    await page.mouse.wheel(0, -400);
    await frames(frame);
    const result = await frame.evaluate(() => [...document.querySelectorAll("[data-ledger-line]")].map((line) => {
      const said = line.offsetHeight;
      line.style.height = "auto";
      const laid = line.offsetHeight;
      line.style.height = `${said}px`;
      return [said, laid, line.textContent];
    }));
    measured += result.length;
    for (const [said, laid, text] of result) if (said !== laid) wrong.add(`${said} ${laid} ${text}`);
  }
  assert.ok(measured > 400);
  assert.deepEqual([...wrong], []);
});

inFrame("a million rows past the browser's tallest element: both ends and a middle line are reachable", {}, async ({ frame, page }) => {
  await page.evaluate(async () => {
    let text = "";
    for (let i = 0; i < 2_100_000; i++) text += `#${String(i).padStart(7, "0")}\r\n`;
    await window.lab.write(text);
  });
  await frames(frame);
  assert.match(await shown(frame), /#2099999/);
  await frame.evaluate(() => window.bench.toTop());
  await frames(frame);
  assert.match(await shown(frame), /^#0000000\n#0000001\n/);
  await frame.evaluate(() => window.bench.find("#1234567"));
  await frames(frame);
  const at = await frame.evaluate(() => {
    const view = document.querySelector("[data-ledger]").getBoundingClientRect();
    const line = [...document.querySelectorAll("[data-ledger-line]")].find((line) => line.textContent === "#1234567").getBoundingClientRect();
    return line.top >= view.top && line.bottom <= view.bottom;
  });
  assert.equal(at, true);
  const box = await page.locator("iframe").boundingBox();
  await page.mouse.move(box.x + 100, box.y + 100);
  const top = () => frame.evaluate(() => {
    const { top } = document.querySelector("[data-ledger]").getBoundingClientRect();
    return Number([...document.querySelectorAll("[data-ledger-line]")].find((line) => line.getBoundingClientRect().bottom > top + 1).textContent.slice(1));
  });
  const from = await top();
  await page.mouse.wheel(0, 170);
  await page.waitForTimeout(200);
  assert.equal(await top(), from + 10);
});

inFrame("a full-screen program gets the screen to itself, and history is there after it", {}, async ({ frame, write }) => {
  await write(numbered(0, 200) + "\x1b[?1049h\x1b[2J\x1b[Hfull screen");
  await frames(frame);
  assert.equal((await shown(frame)).trim(), "full screen");
  await write("\x1b[?1049l");
  await frames(frame);
  assert.match(await shown(frame), /#000199 line/);
});

inFrame("comes back whole after scrolling away", { keep: true }, async ({ page, write }) => {
  await write(numbered(0, 5000));
  await page.evaluate(() => window.lab.space(4000));
  await page.waitForSelector("iframe", { state: "detached" });
  await page.evaluate(() => window.lab.space(0));
  const frame = await (await page.waitForSelector("iframe")).contentFrame();
  await page.evaluate(() => window.lab.settled());
  assert.equal((await frame.evaluate(() => window.bench.text())).filter((line) => /^#\d{6} line$/.test(line)).length, 5000);
});

inFrame("lines are announced by their text, a flood by its size", { screenReaderMode: true }, async ({ frame, write }) => {
  const said = () => frame.locator("[data-ledger-say]").textContent();
  await write("one\r\n\r\ntwo\r\nGo on? ");
  await frame.waitForFunction(() => document.querySelector("[data-ledger-say]").textContent !== "");
  assert.equal(await said(), "one\ntwo\nGo on?");
  await write("\r\n" + numbered(0, 3000));
  await frame.waitForFunction(() => /new lines/.test(document.querySelector("[data-ledger-say]").textContent));
  assert.match(await said(), /^3,001 new lines\n#002998 line\n#002999 line$/);
});

inFrame("xterm-plus: search selects the newest match, then older ones, and counts them all", { runtime: "xterm-plus" }, async ({ frame, page, write }) => {
  await write(numbered(0, 3000).replace("#000007 line", "#000007 你好 needle") + numbered(3000, 6000).replace("#005900 line", `#005900 ${"x".repeat(130)}NEEDLE`));
  await focus(page);
  await page.keyboard.press("Control+f");
  await page.keyboard.type("needle");
  await frame.waitForFunction(() => document.querySelector("output").textContent === "2");
  await frames(frame, 5);
  const shown = () => frame.evaluate(() => [window.bench.selected(), document.querySelector(".xterm-rows").textContent]);
  let [selected, rows] = await shown();
  assert.equal(selected, "NEEDLE");
  assert.match(rows, /#005900/);
  await page.keyboard.press("Enter");
  await frames(frame, 5);
  [selected, rows] = await shown();
  assert.equal(selected, "needle");
  assert.match(rows, /#000007/);
});

for (const runtime of ["xterm-plus", "ledger"]) {
  inFrame(`${runtime}: a burst past xterm.js's 50 MB write buffer arrives whole`, { runtime }, async ({ frame, page }) => {
    await page.evaluate(() => window.lab.write(`${"x".repeat(60)}\r\n`.repeat(900_000)));
    assert.equal(await frame.evaluate(() => window.bench.rows()), 900_001);
  });
}

for (const runtime of ["xterm-plus", "ledger"]) {
  inFrame(`${runtime}: a finger scrolls back`, { runtime, context: { hasTouch: true } }, async ({ frame, page, write }) => {
    await write(numbered(0, 3000));
    await frames(frame, 10);
    await swipe(page.context(), page, 2);
    const ids = await frame.evaluate(() => [...document.querySelectorAll("[data-ledger-line], .xterm-rows > div")].filter((row) => row.getBoundingClientRect().bottom > 10).map((row) => Number(/^#(\d{6})/.exec(row.textContent)?.[1])));
    assert.ok(ids[0] < 2950, `still at ${ids[0]}`);
  });
  inFrame(`${runtime}: characters are as wide as the host's tmux takes them to be`, { runtime }, async ({ page }) => {
    assert.deepEqual((await widths(page)).filter(({ here, tmux }) => here !== tmux), []);
  });
}

for (const runtime of ["today", "xterm-plus", "ledger"]) {
  inFrame(`${runtime}: lines of a 500-line session in the accessibility tree at rest`, { runtime, screenReaderMode: true }, async ({ frame, page, write }) => {
    await write(numbered(0, 500));
    await frames(frame, 10);
    await page.waitForTimeout(1000);
    const ids = new Set([...(await frame.locator("body").ariaSnapshot()).matchAll(/#(\d{6})/g)].map((match) => match[1]));
    console.log(`# ${runtime}: ${ids.size} of 500 lines in the accessibility tree at rest`);
    assert.ok(ids.size > 0);
  });
}
