import { expect, test } from "bun:test";
import { Chrome } from "../../host/test/support/chrome.ts";
import { launch, makePlace } from "../../host/test/support/hosts.ts";

// Install before boot. Neither audio API nor microphone permission touches the device.
const fakeAudio = `
  const audio = Object.assign(new EventTarget(), {
    voices: [{ lang: "en-US", localService: false }, { lang: "es", localService: true }],
    phrases: [], speaking: false, stopped: 0, overlaps: 0,
    getVoices() { return this.voices },
    speak(item) {
      if (item.voice !== this.voices[2]) throw new Error("Wrong voice")
      this.phrases.push(item.text)
      this.speaking = true
      this.late = item.onend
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
    getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] })
  }})
  Object.defineProperty(window, "SpeechRecognition", { value: class {
    static available = async () => "available"
    get processLocally() { return true }
    set processLocally(value) {}
    start() {
      if (audio.speaking) audio.overlaps++
      queueMicrotask(() => this.onstart())
    }
    stop() { queueMicrotask(() => this.onend()) }
    abort() {}
  }})
`;

test("only explicit gestures read a local status, interrupted by dictation, navigation or closing", async () => {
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
    const phrases = () => tab.read<string[]>("speechSynthesis.phrases");
    const stopped = () => tab.read<number>("speechSynthesis.stopped");
    const shortcut = async (key: string, code: number, modifiers: number) => {
      for (const type of ["keyDown", "keyUp"]) {
        await tab.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, modifiers });
      }
    };
    expect(await tab.read<boolean>(`!!document.querySelector(".read-status")?.checkVisibility()`)).toBe(false);
    await tab.read(`speechSynthesis.voices.push({ lang: "en-GB", localService: true });
      speechSynthesis.dispatchEvent(new Event("voiceschanged"))`);
    await tab.shows("Read status");
    await tab.read(`document.querySelector(".read-status").click()`);
    expect(await phrases()).toEqual([]);
    await shortcut("F8", 119, 8);
    expect(await phrases()).toEqual(["No tasks yet."]);
    await tab.read("window.firstEnd = speechSynthesis.late; true");
    await shortcut("Escape", 27, 0);
    expect(await stopped()).toBe(1);
    await tab.click("Read status");
    await tab.read("window.firstEnd()");
    await tab.click("Stop speaking");
    expect(await stopped()).toBe(2);

    await tab.click("Read status");
    await tab.click("Turn on microphone");
    expect(await stopped()).toBe(3);
    await tab.click("Allow microphone");
    await tab.shows("Hold to talk");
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
      "This task needs review.", "One task needs your attention.",
    ]);
    await tab.read(`window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))`);
    expect(await stopped()).toBe(6);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
