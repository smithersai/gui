import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { launch, makePlace } from "../../host/test/support/hosts.ts";

// Install before boot. Neither audio API nor microphone permission touches the device.
const fakeAudio = `
  const audio = Object.assign(new EventTarget(), {
    voices: [{ lang: "en-US", localService: false }, { lang: "es", localService: true }],
    phrases: [], speaking: false, stopped: 0, overlaps: 0, micRequests: 0,
    getVoices() { return this.voices },
    speak(item) {
      if (item.voice !== this.voices[2]) throw new Error("Wrong voice")
      this.phrases.push(item.text)
      this.speaking = true
      this.late = item.onend
    },
    finish() {
      if (!this.speaking) throw new Error("No reading to finish")
      this.speaking = false
      this.late()
    },
    cancel() { this.speaking = false; this.stopped++ },
  })
  Object.defineProperty(window, "speechSynthesis", { value: audio })
  Object.defineProperty(window, "SpeechSynthesisUtterance", { value: class {
    constructor(text) { this.text = text }
  }})
  Object.defineProperty(navigator, "permissions", { value: {
    query: async () => ({ state: "prompt", addEventListener() {} })
  }})
  Object.defineProperty(navigator, "mediaDevices", { value: {
    async getUserMedia() {
      audio.micRequests++
      return { getTracks: () => [{ stop() {} }] }
    }
  }})
  Object.defineProperty(window, "SpeechRecognition", { value: class {
    static available = async () => "available"
    get processLocally() { return true }
    set processLocally(value) {}
    start() {
      audio.micRequests++
      if (audio.speaking) audio.overlaps++
      queueMicrotask(() => this.onstart())
    }
    stop() { queueMicrotask(() => this.onend()) }
    abort() {}
  }})
`;

async function withReader(run: (tab: Tab) => Promise<void>) {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit("about:blank");
    await tab.call("Page.addScriptToEvaluateOnNewDocument", { source: fakeAudio });
    await tab.call("Page.navigate", { url: host.url });
    await tab.click("Connect host");
    await tab.type("#pairing-token", host.tokens.web);
    await tab.click("Connect");
    await tab.until("online and ready to request microphone access", `
      !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector(".dictate")?.innerText.includes("Turn on microphone")
    `);
    expect(await tab.read<boolean>(`!!document.querySelector(".read-status")?.checkVisibility()`)).toBe(false);
    await tab.read(`speechSynthesis.voices.push({ lang: "en-GB", localService: true });
      speechSynthesis.dispatchEvent(new Event("voiceschanged"))`);
    await tab.shows("Read status");
    await run(tab);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}

async function shortcut(tab: Tab, key: "F8" | "Escape") {
  for (const type of ["keyDown", "keyUp"]) {
    await tab.call("Input.dispatchKeyEvent", {
      type, key, code: key, windowsVirtualKeyCode: key === "F8" ? 119 : 27, modifiers: key === "F8" ? 8 : 0,
    });
  }
}

test("only explicit gestures read a local status, interrupted by dictation, navigation or closing", () =>
  withReader(async tab => {
    const phrases = () => tab.read<string[]>("speechSynthesis.phrases");
    const stopped = () => tab.read<number>("speechSynthesis.stopped");
    await tab.read(`document.querySelector(".read-status").click()`);
    expect(await phrases()).toEqual([]);
    await shortcut(tab, "F8");
    expect(await phrases()).toEqual(["No tasks yet."]);
    await tab.read("window.firstEnd = speechSynthesis.late; true");
    await shortcut(tab, "Escape");
    expect(await stopped()).toBe(1);
    await tab.click("Read status");
    await tab.read("window.firstEnd()");
    await tab.click("Stop speaking");
    expect(await stopped()).toBe(2);

    await tab.click("Read status");
    await tab.click("Turn on microphone");
    expect(await stopped()).toBe(3);
    const asked = await tab.read<string>(`document.querySelector("dialog[open]").innerText`);
    expect(asked).toContain("Dictation is experimental. It never starts work.");
    expect(asked).toContain("relies on it to keep audio here. Allowing the microphone does not start a recording.");
    expect(await tab.read<number>("speechSynthesis.micRequests")).toBe(0);
    await tab.click("Allow microphone");
    await tab.shows("Hold to talk");
    // Only the permission was asked for. A recording would count as a second request.
    expect(await tab.read<number>("speechSynthesis.micRequests")).toBe(1);
    await tab.click("Read status");
    await tab.click("Dictate");
    await tab.shows("Listening locally");
    expect(await stopped()).toBe(4);
    expect(await tab.read<number>("speechSynthesis.overlaps")).toBe(0);
    expect(await tab.read<boolean>(`document.querySelector(".read-status").disabled`)).toBe(true);
    await tab.click("Finish dictation");
    await tab.shows("Hold to talk");

    await tab.type("#request", "append src/slug.ts export const privateName = 95");
    await tab.click("Start");
    await tab.until("the task and its evidence are ready for review", `
      document.querySelector("article .status")?.dataset.phase === "review" &&
      document.querySelector("article .runs")?.hidden &&
      document.querySelector(".next .primary")?.disabled === false
    `);
    await tab.click("Read status");
    await tab.click("New work");
    expect(await stopped()).toBe(5);
    await tab.click("Read status");
    expect(await phrases()).toEqual([
      "No tasks yet.", "No tasks yet.", "No tasks yet.", "No tasks yet.",
      "This task needs review. No new merge markers. The host ran no project tests. One independent review passed.",
      "One task needs your attention.",
    ]);
    await tab.read(`window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))`);
    expect(await stopped()).toBe(6);
  }), 90_000);

test("Needs you counts siblings and playback follows the task's live repository", () =>
  withReader(async tab => {
    await tab.read(`(async () => {
      const { mount } = await import("/surface.mjs")
      window.dispatchEvent(new PageTransitionEvent("pagehide"))
      const repo = (id, paused) => ({ id, name: id, base: "a".repeat(40), branch: "main", ready: true,
        where: paused ? "This Mac · Cloud paused" : "This Mac · Cloud flows" })
      const task = (id, project) => ({
        id, rev: 1, revision: 1, text: id, branch: "feature/" + id, phase: "working",
        plan: { repo: project, base: "a".repeat(40), route: { id: "builder" }, requirements: [] },
        runs: [{ id, flow: "attempt", revision: 1, status: "acknowledged", withdrawn: false, at: 1 }],
        proofs: [], blocked: "busy"
      })
      let view = { status: "online", voice: { state: "ready", partial: "", seconds: 0, reason: null }, routes: [],
        repos: [repo("a", true), repo("b", false)],
        tasks: [task("Sibling", "a"), task("Pending", "a"), task("Elsewhere", "b")] }
      let publish
      const reader = {
        available: true, active: false, dispose() {},
        start(summary) { this.summary = summary; this.active = true; this.onChange() },
        stop() { this.active = false; this.onChange() }
      }
      const dispose = mount(document.getElementById("studio"), {
        subscribe(fn) { publish = fn; fn(view); return () => {} },
        save() {}, draft: () => null, dictate: () => "Smithers, what needs me?"
      }, reader, null, {
        parse: () => "attention", spokenStatus(summary) { reader.answer = summary; return "Overview" },
        taskStatus: (row, repoPaused) => ({ id: row.id, repoPaused })
      })
      window.cloudDemo = {
        reader, dispose,
        move() {
          view = { ...view, tasks: [{ ...task("Sibling", "b"), rev: 2 }, ...view.tasks.slice(1)] }
          publish(view)
        },
        pause(a, b) { publish({ ...view, repos: [repo("a", a), repo("b", b)] }) }
      }
    })()`);
    const overview = { kind: "overview", total: 3, attention: 0, running: 3, pausedRepos: 1 };
    await tab.click("Read status");
    expect(await tab.read("cloudDemo.reader.summary")).toEqual(overview);
    await tab.click("Dictate");
    await tab.shows("Overview");
    expect(await tab.read("cloudDemo.reader.answer")).toEqual(overview);
    await tab.click("Sibling");
    // The session was opened in A. The live task is now in B.
    await tab.read("cloudDemo.move()");
    await tab.click("Read status");
    expect(await tab.read("cloudDemo.reader.summary")).toEqual({ id: "Sibling", repoPaused: false });
    expect(await tab.read("cloudDemo.pause(false, false); cloudDemo.reader.active")).toBe(true);
    expect(await tab.read("cloudDemo.pause(false, true); cloudDemo.reader.active")).toBe(false);
    await tab.click("Read status");
    expect(await tab.read("cloudDemo.reader.summary")).toEqual({ id: "Sibling", repoPaused: true });
    expect(await tab.read("cloudDemo.pause(false, false); cloudDemo.reader.active")).toBe(false);
    await tab.read("cloudDemo.dispose()");
  }), 90_000);

test("releasing Stop after speech ends cannot restart audio or cancel a newer reading", () =>
  withReader(async tab => {
    const key = (code: "Space" | "Enter", type: "keyDown" | "keyUp", autoRepeat = false) =>
      tab.call("Input.dispatchKeyEvent", {
        type, code, autoRepeat, key: code === "Space" ? " " : "Enter", windowsVirtualKeyCode: code === "Space" ? 32 : 13,
        text: type === "keyDown" ? (code === "Space" ? " " : "\r") : undefined,
      });
    const finish = () => tab.read("speechSynthesis.finish()");
    const check = async (reads: number, stopped: number, speaking: boolean) => {
      expect(await tab.read(`({
        phrases: speechSynthesis.phrases, stopped: speechSynthesis.stopped, speaking: speechSynthesis.speaking,
        micRequests: speechSynthesis.micRequests, focus: document.querySelector(".read-status:focus")?.textContent
      })`)).toEqual({
        phrases: Array(reads).fill("No tasks yet."), stopped, speaking, micRequests: 0,
        focus: speaking ? "Stop speaking" : "Read status",
      });
    };
    await tab.type("#request", "Private draft");
    await tab.click("Read status");
    await check(1, 0, true);
    await key("Space", "keyDown");
    await finish();
    await key("Space", "keyUp");
    await check(1, 0, false);

    await key("Space", "keyDown");
    await key("Space", "keyUp");
    await check(2, 0, true);
    await key("Space", "keyDown");
    await finish();
    await shortcut(tab, "F8");
    await key("Space", "keyDown", true);
    await key("Space", "keyUp");
    await check(3, 0, true);

    await key("Enter", "keyDown");
    await check(3, 1, false);
    await key("Enter", "keyDown", true);
    await key("Enter", "keyUp");
    await check(3, 1, false);
    await key("Enter", "keyDown");
    await key("Enter", "keyUp");
    await check(4, 1, true);

    // Press the button itself, clear of the SVG that changes with the action.
    const point = await tab.read<{ x: number; y: number }>(`(() => {
      const button = document.querySelector(".read-status")
      const box = button.getBoundingClientRect()
      const x = box.left + 4, y = box.top + box.height / 2
      if (document.elementFromPoint(x, y) !== button) throw new Error("Missed the button")
      return { x, y }
    })()`);
    const mouse = (type: "mousePressed" | "mouseReleased") =>
      tab.call("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    await mouse("mousePressed");
    await finish();
    await mouse("mouseReleased");
    await check(4, 1, false);

    await tab.click("Read status");
    await mouse("mousePressed");
    await finish();
    await shortcut(tab, "F8");
    await mouse("mouseReleased");
    await check(6, 1, true);
    await tab.click("Stop speaking");
    await check(6, 2, false);
    await shortcut(tab, "F8");
    await key("Space", "keyDown");
    await key("Space", "keyUp");
    await check(7, 3, false);
    expect(await tab.read(`document.querySelector("#request").value`)).toBe("Private draft");
  }), 90_000);
