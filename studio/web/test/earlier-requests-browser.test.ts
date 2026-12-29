import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";

async function reviewed(tab: Tab, revision: number) {
  await tab.until(`r${revision} is ready for review`, `
    document.querySelector("article .stamp")?.textContent === "r${revision}" &&
    document.querySelector("article .status")?.dataset.phase === "review" &&
    document.querySelector(".next .primary")?.disabled === false
  `);
}

const first = "Original 🍏 <strong>literal</strong>\nappend src/slug.ts export const old = 1";
const second = "Use the second form.\nappend src/slug.ts export const recent = 2";
const earlier = 'document.querySelector(".prior-item .literal")';
const current = 'document.querySelector("h1.scope").textContent';

// Exercise late replies and an old host deterministically, using the same
// review surface with a deferred read port. No second workspace or fake socket.
async function verifyLateReads(tab: Tab) {
  await tab.read(`(async () => {
    const { createReview } = await import("/review.mjs")
    const reading = document.createElement("div")
    const article = document.createElement("article")
    reading.append(article)
    document.getElementById("studio").hidden = true
    document.body.prepend(reading)
    const pending = []
    const review = createReview(article, {
      request: (id, revision) => new Promise((resolve, reject) => pending.push({ id, revision, resolve, reject }))
    }, { announce() {} })
    window.historyFixture = {
      pending,
      show(id, revision, prior = []) {
        review.update({
          id, revision, text: "Current", phase: "working", runs: [], proofs: [],
          plan: { route: { id: "route" }, requirements: [] }
        }, null, { online: true, memory: new Map(), prior })
      },
      dispose() {
        review.dispose()
        reading.remove()
        document.getElementById("studio").hidden = false
      }
    }
    historyFixture.show("a", 2)
  })()`);
  await tab.click("Earlier requests");
  await tab.read('historyFixture.show("b", 3, [{ revision: 1, text: "Seen here" }])');
  await tab.click("Earlier requests");
  expect(await tab.read('historyFixture.pending.map(p => [p.id, p.revision])')).toEqual([["a", 1], ["b", 2]]);
  await tab.read('historyFixture.pending.shift().resolve("Stale text")');
  expect(await tab.text()).not.toContain("Stale text");
  await tab.shows("Loading r2");
  await tab.read("historyFixture.pending.shift().resolve(null)");
  await tab.shows("The host did not keep the text of r2.");
  expect(await tab.read(`${earlier}.textContent`)).toBe("");
  await tab.click("Earlier requests");
  await tab.click("Earlier requests");
  await tab.read('historyFixture.pending.shift().reject({ code: "unknown_tag" })');
  await tab.shows("Earlier revisions seen in this window.");
  expect(await tab.read(`${earlier}.textContent`)).toBe("Seen here");
  expect(await tab.read('document.querySelectorAll(".prior-item").length')).toBe(1);
  await tab.read("historyFixture.dispose()");
}

// Observe just the revision number on this one read query.
const countReads = `
  window.historyReads = []
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function(data) {
    if (typeof data === "string" && data.includes('"task.request"')) {
      const frame = JSON.parse(data)
      if (frame.t === "read" && frame.query === "task.request") historyReads.push(frame.args.revision)
    }
    return send.call(this, data)
  }
`;

test("compare r1 to r2 on demand after reload without copying either into a new correction", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await tab.click("Connect host");
    await tab.type("#pairing-token", host.tokens.web);
    await tab.click("Connect");
    await tab.until("Orchard is paired", `
      !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector('select[aria-label="Repository"]')?.value === "orchard"
    `);
    await tab.type("#request", first);
    await tab.click("Start");
    await reviewed(tab, 1);
    await tab.click("Edit request");
    await tab.type("#request", second);
    await tab.click("Review correction");
    await tab.click("Send correction");
    await reviewed(tab, 2);
    await tab.click("Earlier requests");
    expect(await tab.read(`${earlier}.textContent`)).toBe(first);
    expect(await tab.read('document.querySelectorAll(".prior-item").length')).toBe(1);

    const prompts = place.prompts();
    await tab.call("Page.addScriptToEvaluateOnNewDocument", { source: countReads });
    await tab.call("Page.reload");
    await tab.until("the new document is paired", 'window.historyReads && document.querySelector(".online")?.checkVisibility()');
    await reviewed(tab, 2);
    expect(await tab.read(current)).toBe(second);
    expect(await tab.read("historyReads")).toEqual([]);
    expect(await tab.text()).not.toContain("Original 🍏");

    await tab.click("Edit request");
    await tab.type("#request", "Keep the current correction.");
    await tab.read('document.querySelector("#request").setSelectionRange(2, 8, "backward")');
    const editor = `["value","selectionStart","selectionEnd","selectionDirection"].map(k => document.querySelector("#request")[k])`;
    const before = await tab.read(editor);
    await tab.click("Earlier requests");
    await tab.until("r1 is visible beside the current request", `${earlier}?.textContent === ${JSON.stringify(first)}`);
    expect(await tab.read("historyReads")).toEqual([1]);
    expect(await tab.read(`${earlier}.childElementCount`)).toBe(0);
    expect(await tab.read(current)).toBe(second);
    expect(await tab.read(editor)).toEqual(before);
    expect(await tab.read('JSON.stringify(localStorage) + location.href + JSON.stringify(history.state)')).not.toContain("Original 🍏");
    await tab.click("Earlier requests");
    expect(await tab.read(`!${earlier}`)).toBe(true);
    expect(await tab.read(editor)).toEqual(before);
    expect(place.prompts()).toEqual(prompts);
    expect(branches(place.project)).toEqual(["main"]);
    await verifyLateReads(tab);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
