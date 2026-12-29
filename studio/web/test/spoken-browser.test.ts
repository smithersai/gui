import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { Peer } from "../../host/test/support/scripted.ts";

// Install on the blank page before boot. No microphone or audio device is used.
// Record effect types only, never pairing data or the contents of a request.
const speech = `
  window.effects = []
  window.lookups = 0
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function(data) {
    const type = JSON.parse(data).t
    if (type === "submit" || type === "press") effects.push(type)
    if (type === "blob" || type === "read") window.lookups++
    if (type === "blob" && window.holdPatch) {
      window.holdPatch = false
      window.releasePatch = () => {
        delete window.releasePatch
        send.call(this, data)
      }
      return
    }
    return send.call(this, data)
  }
  Object.defineProperty(navigator, "permissions", { value: {
    query: async () => ({ state: "granted", addEventListener() {} })
  }})
  Object.defineProperty(navigator, "mediaDevices", { value: {
    getUserMedia() { throw new Error("Unexpected microphone request") }
  }})
  Object.defineProperty(window, "SpeechRecognition", { value: class {
    static available = async () => "available"
    get processLocally() { return true }
    set processLocally(value) {}
    start() {
      window.take = this
      queueMicrotask(() => this.onstart())
    }
    hear(transcript, isFinal = true) {
      this.onresult({ results: [Object.assign([{ transcript }], { isFinal })] })
    }
    stop() { if (!this.delay) queueMicrotask(() => this.onend()) }
    abort() {}
  }})
  const local = { lang: "en-US", localService: true }
  Object.defineProperty(window, "SpeechSynthesisUtterance", { value: class {
    constructor(text) { this.text = text }
  }})
  Object.defineProperty(window, "speechSynthesis", { value: Object.assign(new EventTarget(), {
    getVoices: () => [local],
    phrases: [], speaking: false,
    speak(item) {
      if (item.voice !== local || document.hidden) throw new Error("Unsafe playback")
      this.phrases.push(item.text)
      this.speaking = true
    },
    cancel() { this.speaking = false }
  }) })
`;

async function pair(chrome: Chrome, url: string, code: string): Promise<Tab> {
  const tab = await chrome.visit("about:blank");
  await tab.call("Page.addScriptToEvaluateOnNewDocument", { source: speech });
  await tab.call("Page.navigate", { url });
  await tab.click("Connect host");
  await tab.type("#pairing-token", code);
  await tab.click("Connect");
  await tab.until("ready to dictate", `
    !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
    document.querySelector(".dictate")?.innerText.trim() === "Dictate" &&
    document.querySelector(".open-file")?.disabled === false
  `);
  return tab;
}

async function listen(tab: Tab) {
  await tab.click("Dictate");
  await tab.shows("Listening locally");
}

async function speak(tab: Tab, text: string) {
  await listen(tab);
  await tab.read(`take.hear(${JSON.stringify(text)})`);
  await tab.click("Finish dictation");
}

const draft = (tab: Tab) => tab.read(`["value","selectionStart","selectionEnd","selectionDirection"]
  .map(key => document.querySelector("#request")[key])`);
const response = (tab: Tab) => tab.read<string>('document.querySelector(".voice-answer").textContent');
const phrases = (tab: Tab) => tab.read<string[]>("speechSynthesis.phrases");

test("dictate a follow-up during a run, then reconcile another turn after a reload", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, "held");
    cleanup.push(host.kill);
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    await peer.until(() => peer.row("route", "builder")?.ready === true && peer.row("repo", "orchard")?.ready === true);
    const first = "append src/slug.ts export const first = 1";
    const id = await peer.start(first, place.base);
    await peer.until(() => place.prompts().length === 1);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await pair(chrome, host.url, host.tokens.web);
    await tab.click(first);
    await tab.shows("Send follow-up");
    const field = 'document.querySelector("#followup")';
    const send = 'document.querySelector(".editor-footer button.end")';
    const label = 'document.querySelector("label[for=followup]")?.textContent';
    const latest = 'document.querySelector("h1.scope")?.textContent';
    expect(await tab.read(`[${field}.value, ${send}.disabled, ${label}]`)).toEqual(["", true, "Follow-up · r1"]);
    await tab.shows("Needs you · 0");
    await tab.click("Open file");
    await tab.type(".file-picker input", "slug.ts");
    await tab.until("the original source file is listed", 'document.querySelectorAll(".source-option").length === 1');
    await tab.click("Open");
    await tab.shows("Follow-ups keep the current file scope.");
    expect(await tab.read('document.querySelector(".source-head button:last-child").disabled')).toBe(true);
    await tab.click("Back to request");
    await tab.type("#followup", `[Source src/slug.ts:1 · orchard@${place.base}]`);
    await tab.shows("Use Edit request to change source references.");
    expect(await tab.read(`${send}.disabled`)).toBe(true);
    await tab.type("#followup", "🍏".repeat(4094));
    await tab.shows("The full request would exceed 16 KiB.");
    expect(await tab.read(`${send}.disabled`)).toBe(true);
    await tab.type("#followup", "");
    const dictated = "Keep the first line.";
    await speak(tab, dictated);
    await tab.until("dictation becomes an editable follow-up", `${field}.value === ${JSON.stringify(dictated)}`);
    expect(await tab.read("effects")).toEqual([]);
    await tab.click("Edit request");
    expect(await tab.read('document.querySelector("#request").value')).toBe(first);
    await tab.click("Back to follow-up");
    expect(await tab.read(`[document.activeElement.id, ${field}.value]`)).toEqual(["followup", dictated]);
    for (const type of ["keyDown", "keyUp"]) {
      await tab.call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", modifiers: 2, windowsVirtualKeyCode: 13 });
    }
    const accepted = first + "\n\nFollow-up:\n" + dictated;
    await peer.until(() => peer.task(id).revision === 2);
    expect(peer.task(id).text).toBe(accepted);
    await tab.until("the composer is ready for another turn", `${label} === "Follow-up · r2" && !${field}.value`);
    expect(await tab.read(`[document.activeElement.id, ${latest}, effects]`)).toEqual(["followup", dictated, ["submit"]]);

    // Let the withdrawn worker answer late, then finish the replacement.
    expect(host.child.kill("SIGUSR2")).toBe(true);
    await peer.until(() => place.prompts().length === 2 && !peer.task(id).runs.some(run => run.revision === 1));
    expect(host.child.kill("SIGUSR2")).toBe(true);
    await peer.until(() => peer.task(id).phase === "review");
    await tab.until("an empty follow-up allows review", 'document.querySelector(".next .primary").disabled === false');
    const draft = "append src/slug.ts export const second = 2";
    await tab.type("#followup", draft);
    await tab.read(`${field}.setSelectionRange(1, 5, "backward")`);
    await tab.until("the new words are saved", `JSON.stringify(localStorage).includes(${JSON.stringify(draft)})`);
    expect(await tab.read('document.querySelector(".next .primary").disabled')).toBe(true);
    await tab.call("Page.reload");
    await tab.until("reloaded r2", `${label} === "Follow-up · r2" && ${field}.value === ${JSON.stringify(draft)}`);
    expect(await tab.read(`[${field}.selectionStart, ${field}.selectionEnd, ${field}.selectionDirection]`))
      .toEqual([1, 5, "backward"]);
    const remote = "Check <strong>literal</strong> text.";
    const result = await peer.ask({
      t: "submit", tag: "task.followup", payload: { route: "builder", text: remote }, expect: { task: id, revision: 2 },
    });
    expect(result.t).toBe("accepted");
    await tab.shows("Compare requests");
    expect(await tab.read(`[${latest}, ${send}.disabled, ${field}.value, effects]`)).toEqual([remote, true, draft, []]);
    expect(await tab.read('document.querySelector("h1.scope").childElementCount')).toBe(0);
    await tab.click("Earlier turns");
    expect(await tab.read('[...document.querySelectorAll(".turn-list p")].map(p => p.textContent)')).toEqual([first, dictated]);
    await tab.click("Compare requests");
    await tab.click("Keep draft for r3");
    expect(tab.problems).toEqual([]);
    expect(await tab.read(`[${label}, ${send}.disabled, ${field}.value, document.activeElement.id]`))
      .toEqual(["Follow-up · r3", false, draft, "followup"]);
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
    expect(await tab.read("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    await tab.click("Send follow-up");
    await peer.until(() => peer.task(id).revision === 4);
    expect(peer.task(id).text).toBe(accepted + "\n\nFollow-up:\n" + remote + "\n\nFollow-up:\n" + draft);
    await tab.until("the latest turn is visible", `${latest} === ${JSON.stringify(draft)} && !${field}.value`);
    expect(await tab.read("effects")).toEqual(["submit"]);
    expect(peer.tasks()).toHaveLength(1);
    expect(branches(place.project)).toEqual(["main"]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

test("final local questions preserve the editor, and incomplete or late speech cannot navigate", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await pair(chrome, host.url, host.tokens.web);
    const status = "Smithers, what’s the status?";
    await tab.type("#request", "Keep this text");
    await tab.read('document.querySelector("#request").setSelectionRange(1, 4, "backward")');
    const original = await draft(tab);
    await speak(tab, status);
    await tab.shows("No tasks yet.");
    expect(await draft(tab)).toEqual(original);
    expect(await phrases(tab)).toEqual(["No tasks yet."]);
    await speak(tab, "Smithers, what needs me?");
    await tab.shows("No tasks need you.");
    expect(await tab.read("speechSynthesis.speaking")).toBe(false);
    expect(await draft(tab)).toEqual(original);
    await tab.click("Dismiss");
    expect(await draft(tab)).toEqual(original);
    await speak(tab, "Smithers, open files.");
    await tab.until("the spoken picker has a selected committed file", `
      document.querySelector("dialog.file-picker[open] .source-option[aria-selected=true]")?.checkVisibility() &&
      document.querySelector(".file-picker .source-options").innerText.includes("src/slug.ts")
    `);
    expect(await tab.text()).toContain("Smithers, open files.");
    await tab.click("Cancel");
    await tab.until("Cancel returned to the spoken response", `
      !document.querySelector("dialog[open]") && document.querySelector(".voice-answer")?.checkVisibility() &&
      !document.querySelector(".source-inspector").checkVisibility()
    `);
    expect(await draft(tab)).toEqual(original);
    await tab.click("Insert as text");
    expect(await tab.read<string>('document.querySelector("#request").value')).toBe("KSmithers, open files.eep this text");

    // The recognizer has finished some words, but the person has kept typing.
    await listen(tab);
    await tab.read(`take.hear(${JSON.stringify(status)}, false)`);
    expect(await phrases(tab)).toHaveLength(1);
    await tab.type("#request", "Still typing");
    await tab.read(`take.hear(${JSON.stringify(status)})`);
    await tab.click("Finish dictation");
    await tab.shows("Transcript to review");
    expect(await phrases(tab)).toHaveLength(1);
    expect(await response(tab)).not.toContain(status);
    await tab.click("Dismiss");

    // An interim result with no final is reviewable but never opens the picker.
    await listen(tab);
    await tab.read('take.hear("Smithers, open files.", false)');
    await tab.click("Finish dictation");
    await tab.shows("Partial transcript");
    expect(await tab.read('!!document.querySelector("dialog[open]")')).toBe(false);
    await tab.click("Dismiss");

    // Even a complete-looking prefix fails closed when a tail is unresolved.
    await listen(tab);
    await tab.read(`take.onresult({ results: [
      { 0: { transcript: ${JSON.stringify(status)} }, isFinal: true },
      { 0: { transcript: " And something else" }, isFinal: false },
    ] })`);
    await tab.click("Finish dictation");
    await tab.shows("Partial transcript");
    expect(await phrases(tab)).toHaveLength(1);
    expect(await tab.read('document.querySelector("#request").value')).toBe("Still typing");
    await tab.click("Dismiss");

    // A final delivered after pagehide must not start the local reader.
    await listen(tab);
    await tab.read(`take.delay = true
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
      take.hear(${JSON.stringify(status)})
      take.onend()`);
    await tab.shows("Transcript to review");
    expect(await phrases(tab)).toHaveLength(1);
    await tab.click("Dismiss");

    // A request for an effect is ordinary text. It gets no special privilege.
    await tab.read('{ const f = document.querySelector("#request"); f.focus(); f.select() }');
    for (const type of ["keyDown", "keyUp"]) {
      await tab.call("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    }
    expect(await tab.read('document.querySelector("#request").value')).toBe("");
    const literal = "Smithers, create a branch.";
    await speak(tab, literal);
    await tab.until("literal words in the draft", `document.querySelector("#request").value === ${JSON.stringify(literal)}`);
    expect(await tab.read("effects")).toEqual([]);
    expect(place.prompts()).toEqual([]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

test("attention identifies a pending decision without selecting it, and view commands cannot approve it", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    // Set up an existing decision independently of the browser.
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    await peer.until(() => peer.row("route", "builder")?.ready === true && peer.row("repo", "orchard")?.ready === true);
    const request = "append src/slug.ts export const sample = 61";
    const id = await peer.start(request, place.base);
    await peer.until(() => peer.task(id).phase === "review" && peer.task(id).blocked === null);
    const { candidate, branch, revision } = peer.task(id);
    const opened = await peer.ask({
      t: "submit", tag: "task.propose", payload: { candidate: candidate?.digest, branch }, expect: { task: id, revision },
    });
    expect(opened.t).toBe("accepted");
    await peer.until(() => peer.task(id).decision !== null);
    const decision = peer.task(id).decision!;
    const prompts = place.prompts();

    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await pair(chrome, host.url, host.tokens.web);
    await tab.type("#request", "New draft");
    await tab.read('document.querySelector("#request").setSelectionRange(1, 4, "backward")');
    const original = await draft(tab);
    await speak(tab, "Smithers, what needs me?");
    await tab.shows("1 task needs you.");
    expect(await response(tab)).toContain(branch);
    expect(await response(tab)).toContain(decision.id);
    expect(await draft(tab)).toEqual(original);
    expect(await tab.read('document.querySelector(".new").getAttribute("aria-current")')).toBe("page");

    // Finish arrives after navigating. The transcript stays with the old draft.
    await listen(tab);
    await tab.read("take.delay = true");
    await tab.click(request);
    await tab.read('take.hear("Smithers, show evidence."); take.onend()');
    await tab.shows("Edit request");
    expect(await tab.read('document.querySelector("article").dataset.focus || ""')).toBe("");
    expect(await tab.read('document.querySelector(".voice-answer").hidden')).toBe(true);
    await speak(tab, "Smithers, show changes.");
    await tab.until("changes in focus", 'document.querySelector("article").dataset.focus === "changes"');
    await speak(tab, "Smithers, show evidence.");
    await tab.until("evidence in focus", 'document.querySelector("article").dataset.focus === "evidence"');
    await speak(tab, "Smithers, go back.");
    await tab.until("returned to the original decision without an unsent correction", `
      document.querySelector("article").dataset.focus === "" &&
      document.querySelector(".next .primary").disabled === false &&
      !document.querySelector("#request").checkVisibility()
    `);
    await speak(tab, "Smithers, what’s the status?");
    await tab.shows("This task needs your decision.");
    expect(await phrases(tab)).toEqual(["This task needs your decision."]);
    await speak(tab, "Smithers, go back.");
    await tab.shows("Transcript to review");
    expect(await draft(tab)).toEqual(original);
    expect(await tab.read("effects")).toEqual([]);
    expect(peer.task(id).decision).toEqual(decision);
    expect(branches(place.project)).toEqual(["main"]);
    expect(place.prompts()).toEqual(prompts);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

// Exercise patch shapes a regular host will not seal, and a change larger
// than one displayed page. This isolated review has no commands or voice.
async function checkRecapIndex(tab: Tab) {
  await tab.read(`(async () => {
    const { createReview } = await import("/review.mjs")
    const reading = document.createElement("div")
    const article = document.createElement("article")
    reading.append(article)
    const patches = [
      "diff --git a/private b/private\\n--- a/private\\n+++ b/private\\n@@ -1 +1,170 @@\\n-old\\n" +
        "+new\\n".repeat(170),
      "",
      "unrecognized preamble\\n+not a file",
      "diff --git a/x b/x\\n".repeat(8193)
    ]
    let task
    const review = createReview(article, { blob: async digest => patches[Number(digest[0])] }, { announce() {} })
    window.probe = {
      load(i) {
        task = {
          id: "task", revision: 1, phase: "review", text: "Private", branch: "branch",
          plan: { repo: "project", route: { id: "route" }, requirements: [] },
          runs: [], proofs: [], evidence: { checks: 0 }, blocked: null,
          candidate: { digest: "a".repeat(64), diff: String(i).repeat(64), files: "b".repeat(64), tree: "c".repeat(40) }
        }
        review.update(task, { ready: true }, { online: true, memory: new Map() })
      },
      ready: () => article.querySelector(".next .primary").disabled === false,
      read: (row = {}, patch = {}) => review.recap({ ...task, ...row, candidate: { ...task.candidate, ...patch } }),
      dispose: review.dispose
    }
  })()`);
  for (let i = 0; i < 4; i++) {
    await tab.read(`probe.load(${i})`);
    await tab.until("the isolated patch finished indexing", "probe.ready()");
    if (i === 0) {
      expect(await tab.read("probe.read()")).toEqual({ files: 1, added: 170, removed: 1 });
      expect(await tab.read('probe.read({ id: "other" })')).toBeNull();
      expect(await tab.read("probe.read({ revision: 2 })")).toBeNull();
      expect(await tab.read('probe.read({}, { digest: "d".repeat(64) })')).toBeNull();
      expect(await tab.read('probe.read({}, { diff: "e".repeat(64) })')).toBeNull();
    } else expect(await tab.read("probe.read()")).toBeNull();
  }
  await tab.read("probe.dispose(); delete window.probe");
}

test("what changed uses the current verified index without reading, submitting or exposing source", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    await peer.until(() => peer.row("route", "builder")?.ready === true && peer.row("repo", "orchard")?.ready === true);
    const request = [
      "append src/other.ts export const privateFirst = true",
      "append src/slug.ts export const privateSecond = true",
      "append src/slug.ts export const privateLast = true",
    ].join("\n");
    const id = await peer.start(request, place.base);
    await peer.until(() => peer.task(id).phase === "review" && peer.task(id).blocked === null);
    const prompts = place.prompts();
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await pair(chrome, host.url, host.tokens.web);
    const question = "Smithers, what changed?";
    const unavailable = "No change summary is ready.";
    const recap = "2 files changed. 3 lines added. 0 lines removed.";
    await speak(tab, question);
    await tab.shows(unavailable);
    expect(await phrases(tab)).toEqual([unavailable]);
    await tab.click("Dismiss");
    expect(await tab.read("speechSynthesis.speaking")).toBe(false);

    // Delay the existing patch lookup. Asking for a recap cannot start a
    // second read or arrange for playback when the bytes eventually arrive.
    await tab.read("window.holdPatch = true");
    await tab.click("append src/other.ts");
    await tab.until("the diff is pending", 'typeof window.releasePatch === "function"');
    const lookups = await tab.read("window.lookups");
    await tab.click("Focus changes");
    await speak(tab, "Smithers, how much changed?");
    await tab.shows(unavailable);
    expect(await tab.read("window.lookups")).toBe(lookups);
    await tab.read("window.releasePatch()");
    await tab.until("both files are verified and indexed", `
      document.querySelector(".next .primary")?.disabled === false &&
      document.querySelector(".patch-bar")?.innerText.includes("Files (2)")
    `);
    expect(await phrases(tab)).toEqual([unavailable, unavailable]);
    expect(await response(tab)).toContain(unavailable);
    await tab.click("Dismiss");

    // Keep a backward selection in an unsent correction. The readout spans
    // both files, regardless of the single file in focus.
    await tab.click("Edit request");
    await tab.type("#request", "Keep my draft");
    await tab.read('document.querySelector("#request").setSelectionRange(1, 5, "backward")');
    const before = await draft(tab);
    await speak(tab, question);
    await tab.shows(recap);
    expect(await phrases(tab)).toEqual([unavailable, unavailable, recap]);
    expect(await response(tab)).not.toMatch(/private|slug|other|orchard|Keep my draft/);
    expect(await tab.read('document.querySelector("article").dataset.focus')).toBe("changes");
    expect(await draft(tab)).toEqual(before);
    await tab.click("Insert as text");
    expect(await tab.read("speechSynthesis.speaking")).toBe(false);
    expect(await tab.read('document.querySelector("#request").value')).toBe("K" + question + "eep my draft");
    const inserted = await draft(tab);
    await speak(tab, "Smithers, summarize the changes.");
    await tab.shows(recap);
    expect(await tab.read("speechSynthesis.speaking")).toBe(true);
    expect(await tab.read("window.lookups")).toBe(lookups);
    expect(await tab.read("effects")).toEqual([]);
    expect(place.prompts()).toEqual(prompts);

    // A correction from a second client invalidates the answer and its
    // playback immediately. The next revision can never answer by itself.
    const revised = await peer.ask({
      t: "submit", tag: "task.revise", expect: { task: id, revision: 1 },
      payload: { text: "append src/slug.ts export const replacement = 4", route: "builder" },
    });
    expect(revised.t).toBe("accepted");
    await tab.until("the old counts and speech retired on r2", `
      document.querySelector("article .stamp")?.textContent === "r2" && !speechSynthesis.speaking &&
      document.querySelector(".voice-answer")?.innerText.includes(${JSON.stringify(unavailable)})
    `);
    await tab.until("the replacement diff arrived", 'document.querySelector(".line.add")?.innerText.includes("replacement")');
    expect(await response(tab)).not.toContain(recap);
    expect(await phrases(tab)).toEqual([unavailable, unavailable, recap, recap]);
    expect(await draft(tab)).toEqual(inserted);
    expect(await tab.read("effects")).toEqual([]);
    expect(branches(place.project)).toEqual(["main"]);
    await checkRecapIndex(tab);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
