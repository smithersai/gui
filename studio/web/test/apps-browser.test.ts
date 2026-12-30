import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";

const example = join(import.meta.dir, "../../examples/handoff.json");
const app = 'document.querySelector(".app-page")';
const draft = (tab: Tab) => tab.read(`["value","selectionStart","selectionEnd","selectionDirection"]
  .map(key => document.querySelector("#request")[key])`);

async function key(tab: Tab, key: string, code: number) {
  for (const type of ["keyDown", "keyUp"]) {
    await tab.call("Input.dispatchKeyEvent", {
      type, key, code: key, windowsVirtualKeyCode: code,
      text: key === "Enter" && type === "keyDown" ? "\r" : undefined,
    });
  }
}

// Record just the number of view reads. No messages or tokens leave the page.
const count = `
  window.appReads = 0
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function(data) {
    if (typeof data === "string" && data.includes('"studio.views"')) {
      const frame = JSON.parse(data)
      if (frame.t === "read" && frame.query === "studio.views") window.appReads++
    }
    return send.call(this, data)
  }
`;

async function journey(installed: boolean, run: (tab: Tab, release: () => Promise<void>, manifest: string) => Promise<void>) {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const manifest = join(place.home, "apps", "handoff.json");
    if (installed) {
      const directory = join(place.home, "apps");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(manifest, readFileSync(example), { mode: 0o600 });
    }
    const host = await launch(place.home, place.project, "held");
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit("about:blank");
    await tab.call("Page.addScriptToEvaluateOnNewDocument", { source: count });
    await tab.call("Page.navigate", { url: host.url });
    await tab.click("Connect host");
    await tab.type("#pairing-token", host.tokens.web);
    await tab.click("Connect");
    await tab.until("paired with Orchard", `
      !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector('select[aria-label="Repository"]')?.value === "orchard" &&
      document.querySelector('select[aria-label="Model for this request"]')?.value === "builder"
    `);
    expect(await tab.read('document.querySelector(".apps").checkVisibility()')).toBe(installed);
    expect(await tab.read("appReads")).toBe(0);
    await run(tab, async () => {
      for (const end = Date.now() + 20_000; place.prompts()[0] !== "builder"; await Bun.sleep(10)) {
        if (Date.now() > end) throw new Error("The held builder did not start");
      }
      expect(host.child.kill("SIGUSR2")).toBe(true);
    }, manifest);
    expect(branches(place.project)).toEqual(["main"]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}

test("refresh reads an edited view only on request, retires unsafe copy and retries in place", () =>
  journey(true, async (tab, _release, manifest) => {
    await tab.type("#request", "Keep this draft");
    await tab.read('document.querySelector("#request").setSelectionRange(2, 6, "backward")');
    const before = await draft(tab);
    expect(await tab.text()).not.toContain("Refresh view");
    await tab.click("Apps");
    await tab.shows("Project handoff");
    const original = readFileSync(example, "utf8");
    writeFileSync(manifest, original.replace("Project handoff", "Daily handoff"));
    await tab.read('document.querySelector(".app-toolbar button[title^=Read]").click()');
    expect(await tab.read("appReads")).toBe(1);
    await tab.click("Refresh view");
    await tab.shows("Daily handoff");
    expect(await tab.read("appReads")).toBe(2);
    expect(await tab.text()).not.toContain("Project handoff");
    writeFileSync(manifest, "{}");
    await tab.click("Refresh view");
    await tab.shows("Apps could not be loaded.");
    expect(await tab.read(`${app}.textContent`)).not.toContain("Daily handoff");
    expect(await tab.read(`${app}.querySelectorAll(".app-links, .app-copy, .app-data").length`)).toBe(0);
    writeFileSync(manifest, original);
    await tab.click("Retry");
    await tab.shows("Project handoff");
    expect(await tab.read("appReads")).toBe(4);
    await tab.click("Back to request");
    expect(await draft(tab)).toEqual(before);
    expect(await tab.text()).not.toContain("Refresh view");
  }), 90_000);

test("installed handoff follows the live task, returns to the draft and stays closed on reload", () =>
  journey(true, async (tab, release) => {
    const request = "append src/slug.ts export const handoff = 2";
    await tab.type("#request", request);
    await tab.click("Start");
    await tab.shows("Edit request");
    expect(await tab.read("appReads")).toBe(0);
    await tab.click("Apps");
    await tab.shows("Project handoff");
    await tab.shows("handoff/project");
    await tab.shows("Implementation");
    expect(await tab.read(`${app}.innerText.includes(${JSON.stringify(request)})`)).toBe(true);
    expect(await tab.read('document.querySelector(".app-links button").disabled')).toBe(true);
    await tab.click("Show activity");
    await tab.shows("Activity and assignment");
    await tab.click("Back to app");
    await release();
    await tab.until("a live pass enables inspection without a second Apps read", `
      ${app}.innerText.includes("Ready for review") && ${app}.innerText.includes("No outstanding runs.") &&
      document.querySelector(".next .primary")?.disabled === false
    `);
    expect(await tab.read("appReads")).toBe(1);
    await tab.click("Show changes");
    await tab.shows("+export const handoff = 2");
    await key(tab, "Escape", 27);
    expect(await tab.read("document.activeElement.textContent")).toBe("Show changes");
    await tab.click("Show evidence");
    await tab.shows("Back to app");
    expect(await tab.read('document.querySelector("article").dataset.focus')).toBe("evidence");
    await tab.click("Back to app");
    await tab.click("Back to request");
    await tab.click("Edit request");
    await tab.type("#request", "Keep my revision");
    await tab.read('document.querySelector("#request").setSelectionRange(1, 6, "backward")');
    const before = await draft(tab);
    await tab.click("Apps");
    await tab.shows("Project handoff");
    await key(tab, "Escape", 27);
    expect(await tab.read("document.activeElement.id")).toBe("request");
    expect(await draft(tab)).toEqual(before);
    expect(await tab.read(`${app}.childElementCount`)).toBe(0);
    await tab.click("Apps");
    await tab.shows("Project handoff");
    await tab.read("window.beforeReload = true");
    await tab.call("Page.reload");
    await tab.until("the task is current after reload", `
      !window.beforeReload && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector(".task-link[aria-current=page]") && document.querySelector(".apps")?.checkVisibility()
    `);
    expect(await tab.read("appReads")).toBe(0);
    expect(await tab.read(`${app}.childElementCount`)).toBe(0);
    expect(await tab.read("JSON.stringify(localStorage) + location.href + JSON.stringify(history.state)")).not.toContain("handoff/project");

    await tab.call("Emulation.setDeviceMetricsOverride", { width: 375, height: 740, deviceScaleFactor: 2, mobile: true });
    await tab.until("the narrow work menu", 'document.querySelector(".rail").hidden');
    await tab.click("Work");
    await tab.click("Apps");
    await tab.shows("Project handoff");
    expect(await tab.read(`${app}.scrollWidth <= ${app}.clientWidth`)).toBe(true);
    await tab.click("Back to request");
    expect(await draft(tab)).toEqual(before);
  }), 90_000);

// Use the actual mounted UI with a deferred port for races the local host
// normally resolves too quickly to observe. No session, model or audio device.
const literal = '<img src="/never.png"> https://example.invalid/ <button>Send</button>';
const installFixture = `(async () => {
  const { mount } = await import("/surface.mjs")
  window.dispatchEvent(new PageTransitionEvent("pagehide"))
  const pending = []
  const effects = []
  const painted = []
  let publish
  let latest
  const appView = {
    id: "notes/brief", title: "<strong>Brief</strong>",
    blocks: [{ kind: "text", text: ${JSON.stringify(literal)} }, { kind: "request" }, { kind: "runs" },
      { kind: "proofs" }, { kind: "activity" }, { kind: "evidence" }]
  }
  const run = { id: "one", flow: "check", revision: 1, status: "acknowledged", withdrawn: true, at: 1 }
  const task = {
    id: "task", revision: 1, rev: 1, text: "Probe task", branch: "feature/probe", phase: "checking",
    plan: { repo: "sample", base: "a".repeat(40), route: { id: "builder" },
      requirements: [{ kind: "check", id: "compile", spec: "a" }] },
    runs: [run], proofs: [{ kind: "check", id: "compile", verdict: null, failures: 0 }],
    candidate: { digest: "one", diff: "two", tree: "three", files: "four" },
    evidence: { checks: 1, passed: 0, consistent: 0 }, blocked: "busy"
  }
  const view = {
    apps: true, status: "online", repos: [], routes: [], tasks: [task],
    voice: { state: "off", reason: null, partial: "", seconds: 0 }
  }
  const dispose = mount(document.getElementById("studio"), {
    subscribe(fn) { publish = next => { latest = next; fn(next) }; publish(view); return () => {} },
    apps() { return new Promise((resolve, reject) => pending.push({ resolve, reject })) },
    blob: async () => "patch", draft: () => null, save() {},
    paint(frame, row) { painted.push(row) },
    submit() { effects.push("submit") }, press() { effects.push("press") }
  })
  window.fixture = {
    pending, effects, painted, dispose, answer(many = false) {
      const extra = { ...appView, title: "Second", id: "notes/second" }
      pending.shift().resolve(many ? [extra, appView] : [appView])
    },
    reorder() {
      pending.shift().resolve([{ ...appView, title: "Edited brief" }, { ...appView, title: "Second", id: "notes/second" }])
    },
    limited() {
      publish({ ...view, tasks: [{ ...task, rev: 2, phase: "review", runs: [], blocked: null,
        queued: { id: "for-the-composer", held: true, text: "Private queued words" },
        workersUpdated: true, note: "I haven't run the tests.",
        plan: { ...task.plan, requirements: [...task.plan.requirements, { kind: "check", id: "tests", spec: "b" }] },
        evidence: { checks: 2, passed: 1, consistent: 1, failures: 2 },
        proofs: [{ kind: "check", id: "compile", verdict: "passed", failures: 0, log: "compiled" },
          { kind: "check", id: "tests", verdict: "consistent", failures: 2, log: "log" }]
      }] })
    },
    unknown() {
      publish({ ...view, tasks: [{ ...task, rev: 3, phase: "unknown", blocked: "outcome_unknown",
        problem: "check_unknown", runs: [{ ...run, status: "unknown" }] }] })
    },
    revise() { publish({ ...view, tasks: [{ ...task, rev: 4, revision: 2, text: "Current task" }] }) },
    offline() { publish({ ...latest, status: "offline", apps: false }) },
    online() { publish({ ...latest, status: "online", apps: true }) }
  }
})()`;

test("unavailable apps take no space, late replies are dropped, and a view cannot author actions", () =>
  journey(false, async tab => {
    await tab.read(installFixture);
    await tab.click("Probe task");
    expect(await tab.read("fixture.pending.length")).toBe(0);
    await tab.click("Apps");
    await tab.click("Back to request");
    await tab.click("Apps");
    await tab.read("fixture.answer()");
    await tab.shows("Loading apps");
    expect(await tab.text()).not.toContain("notes/brief");
    await tab.read("fixture.answer(true)");
    await tab.until("the first app has keyboard focus", 'document.activeElement.classList.contains("app-choice")');
    await key(tab, "ArrowDown", 40);
    await key(tab, "Enter", 13);
    await tab.shows("Withdrawn · Awaiting stop confirmation");
    expect(await tab.read('document.querySelector(".app-heading h1").textContent')).toBe("<strong>Brief</strong>");
    expect(await tab.read('document.querySelector(".app-copy").textContent')).toBe(literal);
    expect(await tab.read(`${app}.querySelectorAll("img,a,iframe,script,.literal *").length`)).toBe(0);
    await tab.click("Refresh view");
    await tab.shows("Refreshing…");
    expect(await tab.read("fixture.pending.length")).toBe(1);
    await tab.read("fixture.reorder()");
    await tab.shows("Edited brief");
    expect(await tab.read('document.querySelector(".app-heading .mono").textContent')).toBe("notes/brief");
    await tab.read("fixture.limited()");
    await tab.shows("Passed · Limited coverage");
    expect(await tab.read(`${app}.textContent`)).not.toContain("Private queued words");
    await tab.shows("2 recorded failures");
    await tab.shows("See the check log.");
    await tab.click("Show evidence");
    await tab.shows("Passed · Limited coverage");
    await tab.shows("did not receive every changed file");
    await tab.click("Back to app");
    await tab.click("Back to request");
    await tab.shows("Follow-up held");
    expect(await tab.read('document.querySelector(".next .primary").disabled')).toBe(true);
    await tab.click("Visual flow");
    await tab.until("the visual renderer saw the accepted request", 'fixture.painted.at(-1)?.text === "Probe task"');
    expect(await tab.read('Object.hasOwn(fixture.painted.at(-1), "queued")')).toBe(false);
    // The host's latest results outrank the worker note and earlier failures.
    const summary = 'document.querySelector(".status .proof-summary")';
    await tab.shows("I haven't run the tests.");
    expect(await tab.read(`${summary}.innerText`)).toBe("2 checks passed · 1 with limited coverage");
    expect(await tab.read('document.querySelector(".status").dataset.result')).toBe("limited");
    expect(await tab.read('document.querySelector(".next .primary").getAttribute("aria-describedby")'))
      .toContain("branch-proof-summary");
    await tab.click("2 checks passed");
    expect(await tab.read('document.querySelector("article").dataset.focus')).toBe("evidence");
    await tab.shows("2 of 2 required checks passed");
    await tab.shows("The check definition changed or the check did not receive every changed file.");
    await key(tab, "Escape", 27);
    expect(await tab.read(`document.activeElement === ${summary}`)).toBe(true);
    await tab.read("fixture.unknown()");
    expect(await tab.read(`${summary}.hidden`)).toBe(true);
    await tab.shows("Studio cannot confirm that a check on Cloudflare has ended.");
    await tab.shows("Look for the job in cfbox.");
    expect(await tab.text()).not.toContain("Studio is checking what happened");
    await tab.click("Edit request");
    await tab.shows("The Cloudflare job may still be running.");
    expect(await tab.text()).not.toContain("Wait for the host to establish");

    await tab.click("Apps");
    await tab.read("fixture.answer()");
    await tab.click("Refresh view");
    await tab.read("fixture.revise(); fixture.answer()");
    await tab.shows("Current task");
    expect(await tab.read(`${app}.childElementCount`)).toBe(0);
    await tab.click("Apps");
    await tab.read("fixture.offline(); fixture.online(); fixture.answer()");
    expect(await tab.read(`${app}.childElementCount`)).toBe(0);
    await tab.click("Apps");
    await tab.read('fixture.pending.shift().reject(new Error("private error details"))');
    await tab.shows("Apps could not be loaded.");
    expect(await tab.text()).not.toContain("private error details");
    expect(await tab.read("fixture.pending.length")).toBe(0);
    await tab.click("Back to request");
    await tab.click("Apps");
    await tab.click("New work");
    await tab.read("fixture.answer()");
    expect(await tab.read(`${app}.childElementCount`)).toBe(0);
    await tab.click("Apps");
    await tab.read("fixture.answer()");
    await tab.shows("Open a task to see its data.");
    expect(await tab.read(`${app}.querySelectorAll(".app-links button:enabled").length`)).toBe(0);
    expect(await tab.read("fixture.effects")).toEqual([]);
    await tab.read("fixture.dispose()");
  }), 90_000);
