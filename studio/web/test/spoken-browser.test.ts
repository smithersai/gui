import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { Peer } from "../../host/test/support/scripted.ts";

// Install on the blank page before boot. No microphone or audio device is used.
// Record effect types only, never pairing data or the contents of a request.
const speech = `
  window.effects = []
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function(data) {
    const type = JSON.parse(data).t
    if (type === "submit" || type === "press") effects.push(type)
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
