import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { Peer } from "../../host/test/support/scripted.ts";

const summary = { bytes: 300, files: 1, blocks: 1, names: ["src/a.ts", "Log"] };
const row = {
  id: "a", rev: 2, sent: [{ ...summary, digest: "1".repeat(64), revision: 1 }],
  queued: { ...summary, digest: "2".repeat(64), ticket: "q1" },
};
const file = "<strong>not markup</strong>\n";
const log = "Copied from [Source src/b.ts:1 and ```";
const stored = JSON.stringify({
  version: 1,
  entries: [{ kind: "file", role: "editable", path: "src/a.ts", text: file }, { kind: "other", label: "Log", text: log }],
});

// The same review surface that the page uses, with rows and reads from here, so a failed read is exact.
const fixture = `(async () => {
  const { createReview } = await import("/review.mjs")
  const reading = document.createElement("div")
  const article = document.createElement("article")
  reading.append(article)
  document.getElementById("studio").hidden = true
  document.body.prepend(reading)
  const reads = []
  const review = createReview(article, {
    request: async () => null,
    blob: digest => new Promise((resolve, reject) => reads.push({ digest, resolve, reject }))
  }, { announce() {} })
  window.attachedFixture = {
    reads,
    show(id, trays) {
      review.update({
        id, revision: 1, text: "Current", phase: "working", runs: [], proofs: [],
        plan: { route: { id: "route" }, requirements: [] }
      }, null, { online: true, memory: new Map(), prior: [], trays })
    }
  }
})()`;

test("a request names its attached context, and the text is read only when opened and stays literal", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await tab.until("the page is there", 'document.getElementById("studio")');
    await tab.read(fixture);

    const count = 'document.querySelectorAll(".attached").length';
    await tab.read('attachedFixture.show("a", null)');
    expect(await tab.read(count)).toBe(0);
    await tab.read(`attachedFixture.show("a", ${JSON.stringify(row)})`);
    const facts = "1 file · 1 text · 1 KiB · src/a.ts, Log";
    expect(await tab.read('Array.from(document.querySelectorAll(".attached summary"), item => item.textContent)'))
      .toEqual([`Attached · r1 · ${facts}`, `Attached to the queued follow-up · ${facts}`]);
    expect(await tab.read("attachedFixture.reads.length")).toBe(0);

    await tab.click("Attached · r1");
    await tab.until("the text is asked for", "attachedFixture.reads.length === 1");
    await tab.read('attachedFixture.reads[0].reject(new Error("offline"))');
    await tab.shows("The attached context could not be read.");
    await tab.click("Attached · r1");
    await tab.click("Attached · r1");
    await tab.until("it is asked for again", "attachedFixture.reads.length === 2");
    expect(await tab.read("attachedFixture.reads.map(read => read.digest)")).toEqual(Array(2).fill(row.sent[0]?.digest));
    await tab.read(`attachedFixture.reads[1].resolve(${JSON.stringify(stored)})`);
    await tab.shows("Editable: src/a.ts");
    await tab.shows("Context: Log");
    expect(await tab.read('Array.from(document.querySelectorAll(".attached .literal"), text => text.textContent)'))
      .toEqual([file, log]);
    expect(await tab.read('document.querySelectorAll(".attached .literal *").length')).toBe(0);

    await tab.read('attachedFixture.show("b", null)');
    expect(await tab.read(count)).toBe(0);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 60_000);

const wordsOnly = "A correction replaces only the words. Removing a file reference does not remove an attachment.";
const whereToRead = "To read the exact text, choose Keep editing and open it under the current request.";
const freshStart = "Only new work leaves this behind. It has a draft of its own, so copy the words you want first. " +
  "Opening it sends nothing, and this correction stays here.";
const value = 'document.querySelector("#request").value';

/** What the open correction says goes along, and whether it says so before both requests. */
const carried = (tab: Tab) => tab.read<{ title: string; first: boolean; lines: string[]; names: string[] } | null>(`(() => {
  const section = document.querySelector("dialog[open] .carried")
  if (!section) return null
  const requests = [...document.querySelectorAll("dialog[open] .prose")]
  const texts = selector => [...section.querySelectorAll(selector)].map(item => item.textContent)
  return {
    title: section.getAttribute("aria-label"), lines: texts("p"), names: texts("dt, dd"),
    first: requests.length === 2 && requests.every(text =>
      section.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING)
  }
})()`);

const refer = (path: string, base: string) => `[Source ${path}:1 · orchard@${base}]`;
const commit = "a".repeat(40);
const long = `src/${"deeply-nested-".repeat(9)}name.ts`;
const sent = [
  { ...summary, digest: "1".repeat(64), revision: 1 },
  { bytes: 500, files: 9, blocks: 1, names: [long, ...Array.from({ length: 7 }, (_, at) => `src/${at}.ts`)],
    digest: "2".repeat(64), revision: 2 },
];
const stopped = {
  id: "demo", rev: 1, revision: 3, text: `Two files\n${refer("src/a.ts", commit)} ${refer("src/b.ts", commit)}`,
  phase: "stopped", branch: "feature/test", blocked: "stopped", stopRequested: true, problem: null, note: null,
  runs: [], proofs: [], candidate: null, seed: "c".repeat(64), decision: null, applied: null,
  evidence: { checks: 0, passed: 0, consistent: 0, reviews: 0, independent: 0, failures: 0 },
  plan: { repo: "orchard", base: commit, route: { id: "second" }, requirements: [] },
};

test("the Mac app says the same about a correction as the browser tests below expect", async () => {
  const source = await Bun.file(new URL("../../crates/ui/src/attached.rs", import.meta.url)).text();
  for (const words of [
    "Goes along with this correction", wordsOnly, freshStart, "The change from r", "An earlier change of this task",
    " goes along, and the worker continues from it.", "The worker and every model review also read ",
  ]) expect(source).toContain(words);
});

// The whole page with rows from here, so one of them can change while the correction is open.
const correction = `(async () => {
  const { mount } = await import("/surface.mjs")
  window.dispatchEvent(new PageTransitionEvent("pagehide"))
  const repo = { id: "orchard", name: "Orchard", base: "${commit}", branch: "main", where: "This Mac", ready: true }
  const route = { id: "second", name: "Designer", role: "ui", provider: "openai", model: "second-1",
    effort: "high", account: "Fixture", payer: "chatgpt-subscription", destination: "Studio", ready: true }
  const unused = { ...route, id: "another", role: "review", provider: "unused-provider" }
  let view = { status: "online", repos: [repo], routes: [route, unused], tasks: [${JSON.stringify(stopped)}],
    trays: [${JSON.stringify({ id: "demo", rev: 2, sent, queued: null })}],
    voice: { state: "off", reason: null, partial: "", seconds: 0 } }
  let deliver
  const fixture = window.correctionFixture = {
    reads: [], submissions: [], show: changes => deliver(view = { ...view, ...changes })
  }
  fixture.dispose = mount(document.getElementById("studio"), {
    subscribe(show) {
      deliver = show
      show(view)
      return () => {}
    },
    draft: () => null, save() {},
    async blob(digest) { fixture.reads.push(digest); return ${JSON.stringify(stored)} },
    async submit(...args) { fixture.submissions.push(args); return { task: "demo", seq: 2 } }
  })
})()`;

test("a correction names what goes along, and nothing leaves once that is no longer what the person read", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await tab.shows("Connect host");
    await tab.read(correction);
    const submissions = () => tab.read("correctionFixture.submissions");
    const review = () => tab.read(`[...document.querySelectorAll("dialog[open] .sheet-body > .facts dd")]
      .slice(-2).map(item => item.innerText)`);
    const scope = "The request, any attached context and the diff.";

    const narrow = `One file\n${refer("src/a.ts", commit)}`;
    await tab.click("Two files");
    await tab.click("Edit request");
    await tab.type("#request", narrow);
    await tab.click("Review correction");
    expect(await review()).toEqual(["No model review requested for r3. The next revision may request one.", scope]);
    const names = ["r1", "src/a.ts, Log", "r2", `${sent[1]!.names.join(", ")} and 2 more`];
    expect(await carried(tab)).toEqual({
      title: "Goes along with this correction", first: true, names,
      lines: [
        `The worker and every model review also read 2 attachments · 10 files · 2 texts · 1 KiB. ${wordsOnly}`, whereToRead,
        "An earlier change of this task goes along, and the worker continues from it.", freshStart,
      ],
    });
    expect(await tab.read("correctionFixture.reads")).toEqual([]);

    // The exact text is where the sheet says it is.
    await tab.click("Keep editing");
    await tab.click("Attached · r1");
    await tab.shows("Editable: src/a.ts");
    expect(await tab.read("correctionFixture.reads")).toEqual([sent[0]!.digest]);
    expect(await tab.read(value)).toBe(narrow);

    // New work starts empty. Nothing is sent or copied, and the correction waits in its task.
    await tab.click("Review correction");
    await tab.click("Open New work");
    expect(await tab.read(`[Boolean(document.querySelector("dialog[open]")), ${value}]`)).toEqual([false, ""]);
    await tab.click("Two files");
    expect(await tab.read(value)).toBe(narrow);
    expect(await submissions()).toEqual([]);

    // Each of these changes at the same revision, while the person still reads what was there before.
    const row = { id: "demo", rev: 3, sent: [{ ...sent[0], digest: "3".repeat(64) }], queued: null };
    for (const change of [{ trays: [row] }, { tasks: [{ ...stopped, rev: 2, seed: "d".repeat(64) }] }]) {
      await tab.click("Review correction");
      await tab.read(`correctionFixture.show(${JSON.stringify(change)})`);
      await tab.click("Send correction");
      await tab.shows("What goes along with this correction changed. Review it again.");
      expect(await tab.read('Boolean(document.querySelector("dialog[open]"))')).toBe(false);
      expect(await submissions()).toEqual([]);
      expect(await tab.read(value)).toBe(narrow);
    }

    // The host can request a reviewer that is no longer in the picker. Changing that
    // information under an open confirmation must send nothing and keep the draft.
    await tab.click("Review correction");
    const plan = { ...stopped.plan, requirements: [
      { kind: "review", id: "check", spec: "f".repeat(64), route: { id: "neon", provider: "google" } },
    ] };
    const tasks = [{ ...stopped, rev: 3, seed: "d".repeat(64), plan }];
    await tab.read(`correctionFixture.show(${JSON.stringify({ tasks })})`);
    await tab.click("Send correction");
    await tab.shows("The request or destination changed. Review it again.");
    expect(await submissions()).toEqual([]);
    expect(await tab.read(value)).toBe(narrow);

    // A phone shows the same, with the longest name on lines of its own. The press sends the words alone.
    await tab.read(`correctionFixture.show(${JSON.stringify({ trays: [{ ...row, rev: 4, sent }] })})`);
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 320, height: 568, mobile: true, deviceScaleFactor: 2 });
    // The button still moves after the mobile metrics apply, so a press before that layout is painted hits the footer.
    await tab.read("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
    await tab.click("Review correction");
    expect((await carried(tab))?.names).toEqual(names);
    expect(await review()).toEqual(["Requested from Google for r3. The next reviewer may change.", scope]);
    expect(await tab.read('document.querySelector("dialog[open]").innerText')).not.toContain("unused-provider");
    expect(await tab.read(`(() => {
      const body = document.querySelector("dialog[open] .sheet-body")
      return body.scrollWidth <= body.clientWidth
    })()`)).toBe(true);
    await tab.click("Send correction");
    expect(await submissions()).toEqual([
      ["task.revise", { text: narrow, route: "second" }, { task: "demo", revision: 3 }],
    ]);
    await tab.read("correctionFixture.dispose()");
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

test("a paired browser corrects a task with context from the Mac app and sees what it cannot remove", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    await peer.until(() => peer.row("route", "builder")?.ready === true && peer.row("repo", "orchard")?.ready === true);
    const begun = await peer.ask({
      t: "submit", tag: "task.start", payload: {
        text: `Read both files\nappend src/slug.ts export const one = 1\n${refer("src/slug.ts", place.base)} ${refer("src/other.ts", place.base)}`,
        repo: "orchard", base: place.base, route: "builder", branch: "smithers/auto",
        tray: { version: 1, entries: [
          { kind: "file", role: "reference", path: "src/other.ts", text: "export const other = 1\n" },
          { kind: "note", label: "Review notes", text: "Keep the old addresses." },
        ] },
      },
    });
    if (begun.t !== "accepted") throw new Error(`refused ${JSON.stringify(begun)}`);
    const id = begun.run;
    const ready = (revision: number) => peer.until(() => {
      const task = peer.task(id);
      return task.revision === revision && task.phase === "review" && task.runs.length === 0;
    });
    await ready(1);
    const attached = peer.row("trays", id);
    const before = peer.task(id);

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
    await tab.click("Read both files");
    await tab.click("Edit request");
    const narrow = `Read one file\nappend src/slug.ts export const two = 2\n${refer("src/slug.ts", place.base)}`;
    await tab.type("#request", narrow);
    await tab.click("Review correction");
    const named = await carried(tab);
    await tab.shows("Requested from OpenAI for r1. The next reviewer may change.");
    await tab.shows("The request, any attached context and the diff.");
    expect(named?.names).toEqual(["r1", "src/other.ts, Review notes"]);
    expect(named?.lines[0]).toContain(wordsOnly);
    expect(named?.lines.slice(1)).toEqual([
      whereToRead, "The change from r1 goes along, and the worker continues from it.", freshStart,
    ]);

    await tab.click("Open New work");
    expect(await tab.read(value)).toBe("");
    expect(peer.tasks()).toEqual([before]);
    expect(place.prompts()).toEqual(["builder", "second"]);

    await tab.click("Read both files");
    expect(await tab.read(value)).toBe(narrow);
    await tab.click("Review correction");
    await tab.click("Send correction");
    await ready(2);
    expect(peer.task(id)).toMatchObject({ text: narrow, seed: before.candidate?.digest, decision: null });
    expect(peer.row("trays", id)).toEqual(attached!);
    expect(place.prompts()).toEqual(["builder", "second", "builder", "second"]);
    expect(branches(place.project)).toEqual(["main"]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
