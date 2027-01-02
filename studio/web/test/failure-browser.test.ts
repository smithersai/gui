import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { git, Peer } from "../../host/test/support/scripted.ts";
import { failureExcerpt } from "../failure.ts";

const proof = `[...document.querySelectorAll(".proof")].find(row =>
  row.querySelector("strong")?.textContent === "merge-markers")`;
const add = `${proof}.querySelector(".failure-action button")`;
const field = 'document.querySelector("#request")';
const draft = (tab: Tab) => tab.read(`["value","selectionStart","selectionEnd","selectionDirection"].map(k => ${field}[k])`);

async function pair(tab: Tab, token: string) {
  await tab.click("Connect host");
  await tab.type("#pairing-token", token);
  await tab.click("Connect");
  await tab.until("paired with Orchard", `
    !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
    document.querySelector('select[aria-label="Repository"]')?.value === "orchard" &&
    document.querySelector('select[aria-label="Model for this request"]')?.value === "builder"
  `);
}

const CONTROL = 2, COMMAND = 4;

async function enter(tab: Tab, selector: string, modifiers = 0) {
  await tab.until("keyboard target is visible", `${selector}?.checkVisibility()`);
  await tab.read(`${selector}.focus()`);
  expect(await tab.read(`document.activeElement === ${selector}`)).toBe(true);
  for (const type of ["keyDown", "keyUp"]) {
    await tab.call("Input.dispatchKeyEvent", {
      type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers,
      text: type === "keyDown" && !modifiers ? "\r" : undefined,
    });
  }
}

async function openLog(tab: Tab) {
  await enter(tab, `${proof}.querySelector(".artifact > summary")`);
  await tab.until("the selected log is open", `${proof}.querySelector(".artifact").open`);
}

// Control the order of replies in a separate mount of the same UI. The
// real-host journey below exercises the actual digests and excerpt helper.
async function lateLogs(tab: Tab) {
  await tab.read(`(async () => {
    const { mount } = await import("/surface.mjs")
    window.dispatchEvent(new PageTransitionEvent("pagehide"))
    const waiting = new Map()
    const calls = []
    let show
    let rev = 0
    function publish(log, kind = "check", unknown = false, revision = 1) {
      const task = {
        id: "race", rev: ++rev, revision, text: "Race fixture", branch: "feature/test",
        phase: unknown ? "unknown" : "review", blocked: unknown ? "outcome_unknown" : "proof_failed",
        plan: { repo: "sample", base: "a".repeat(40), route: { id: "builder" },
          requirements: [{ kind, id: "merge-markers", spec: "spec" }] },
        runs: [], proofs: [{ kind, id: "merge-markers", verdict: "failed", failures: 1, log }],
        candidate: { digest: "candidate", diff: "diff", tree: "tree", files: "files" },
        evidence: { checks: 1, passed: 0, failures: 1 }
      }
      show({ status: "online", repos: [], routes: [], tasks: [task],
        voice: { state: "off", reason: null, partial: "", seconds: 0 } })
    }
    const dispose = mount(document.getElementById("studio"), {
      subscribe(fn) { show = fn; publish("old"); return () => {} },
      blob(key) { return key === "diff" ? Promise.resolve("patch") :
        new Promise(resolve => waiting.set(key, resolve)) },
      draft: () => null, save() {}
    }, null, null, null, (...args) => {
      calls.push(args)
      return args[3] === "malformed" ? null : "Quoted failure"
    })
    window.race = { waiting, calls, publish, dispose }
  })()`);
  await tab.click("Race fixture");
  await tab.click("Focus evidence");
  await openLog(tab);
  await tab.until("the first log is in flight", 'race.waiting.has("old")');
  await tab.read('race.publish("new"); race.waiting.get("old")("old output")');
  expect(await tab.read("race.calls")).toEqual([]);
  expect(await tab.read(`Boolean(${add})`)).toBe(false);
  await openLog(tab);
  await tab.until("the new log is in flight", 'race.waiting.has("new")');
  await tab.click("Edit request");
  await tab.type("#request", "Typed during the read");
  await tab.read(`${field}.setSelectionRange(1, 5, "backward")`);
  const before = await draft(tab);
  await tab.read('race.waiting.get("new")("new output")');
  await tab.shows("Add failure to request");
  expect(await tab.read("race.calls")).toEqual([["merge-markers", 1, "candidate", "new output"]]);
  expect(await draft(tab)).toEqual(before);
  await tab.read('race.publish("new", "check", true)');
  expect(await tab.read(`Boolean(${add})`)).toBe(false);
  await tab.read('race.publish("new")');
  await tab.click("Add failure to request");
  expect(await tab.read(`${field}.value`)).toBe("Typed during the read\n\nQuoted failure");

  for (const [log, kind] of [["review", "review"], ["malformed", "check"], ["current", "check"]]) {
    await tab.read(`race.publish("${log}", "${kind}", false, 2)`);
    await openLog(tab);
    await tab.until("the next log is in flight", `race.waiting.has("${log}")`);
    await tab.read(`race.waiting.get("${log}")("${log}")`);
    await tab.until("the selected log has rendered", `${proof}.querySelector("pre")?.textContent === "${log}"`);
    if (log === "current") {
      await tab.shows("Compare requests before adding the failure.");
      expect(await tab.read(`${add}.disabled`)).toBe(true);
    } else expect(await tab.read(`Boolean(${add})`)).toBe(false);
  }
  expect(await tab.read("race.calls.map(args => args[3])")).toEqual(["new output", "malformed", "current"]);
  await tab.read("race.dispose()");
}

test("a real merge-marker failure becomes a draft, and only the approved correction runs and passes", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await pair(tab, host.tokens.web);
    // Observe only the names of explicitly submitted commands, after pairing.
    await tab.read(`(() => {
      window.repairCommands = []
      const send = WebSocket.prototype.send
      WebSocket.prototype.send = function(data) {
        const frame = JSON.parse(data)
        if (frame.t === "submit" || frame.t === "press") repairCommands.push(frame.tag ?? frame.t)
        return send.call(this, data)
      }
    })()`);
    const first = "append src/slug.ts " + "<".repeat(7) + " ours";
    await tab.type("#request", first);
    await tab.click("Start");
    await peer.until(() => peer.tasks()[0]?.phase === "review");
    const initial = peer.tasks()[0]!;
    expect(initial.blocked).toBe("proof_failed");
    const check = initial.proofs.find(p => p.id === "merge-markers")!;
    expect(check.verdict).toBe("failed");
    const log = await peer.blob(check.log!);
    expect(log).toContain("1 with a marker");
    const excerpt = failureExcerpt(check.id, initial.revision, initial.candidate!.digest, log);
    expect(excerpt).toStartWith("Fix the failed check");
    expect(excerpt).toContain(check.id);
    const commands = () => tab.read("window.repairCommands");
    const firstPrompts = place.prompts();
    await tab.shows("Evidence failed");
    const summary = 'document.querySelector(".status .proof-summary")';
    expect(await tab.read(`${summary}.innerText`))
      .toBe("Merge marker check failed · Host ran no project tests · Independent review passed");
    expect(await tab.read('document.querySelector(".next .primary").disabled')).toBe(true);
    await tab.click("Focus evidence");
    expect(await tab.read(`Boolean(${add})`)).toBe(false);
    await openLog(tab);
    await tab.shows("1 with a marker");
    await tab.shows("Add failure to request");
    expect(await tab.read('document.querySelectorAll(".failure-action").length')).toBe(1);
    await tab.read(`${add}.click()`);
    expect(await tab.read(`${field}.checkVisibility()`)).toBe(false);
    await enter(tab, add);
    const original = first + "\n\n" + excerpt;
    expect(await tab.read("document.activeElement.id")).toBe("request");
    expect(await tab.read(`${field}.value`)).toBe(original);
    await tab.shows("Already in request");
    expect(await tab.read(`${add}.disabled`)).toBe(true);
    expect(await commands()).toEqual(["task.start"]);

    // Under the code-unit limit but the excerpt would exceed the UTF-8 cap.
    const full = "🍏".repeat(4095);
    await tab.type("#request", full);
    await tab.shows("Shorten the request to fit 16 KiB.");
    expect(await tab.read(`${add}.disabled`)).toBe(true);
    expect(await tab.read(`${field}.value`)).toBe(full);

    const fixed = "Keep these words 🍏.\nappend src/slug.ts export const repaired = true";
    await tab.type("#request", fixed);
    await tab.read(`${field}.setSelectionRange(2, 9, "backward")`);
    await tab.click("Focus evidence");
    await tab.click("Add failure to request");
    const replacement = fixed + "\n\n" + excerpt;
    expect(await tab.read(`${field}.value`)).toBe(replacement);
    expect(await tab.read(`[${field}.selectionStart, ${field}.selectionEnd]`)).toEqual([replacement.length, replacement.length]);
    expect(await tab.read("document.activeElement.id")).toBe("request");
    expect(await commands()).toEqual(["task.start"]);
    expect(place.prompts()).toEqual(firstPrompts);
    expect(peer.task(initial.id).revision).toBe(1);
    await tab.click("Review correction");
    expect(await tab.read('[...document.querySelectorAll("dialog[open] .prose")].at(-1)?.textContent')).toBe(replacement);
    expect(await commands()).toEqual(["task.start"]);
    await tab.click("Send correction");
    await peer.until(() => peer.task(initial.id).revision === 2 && peer.task(initial.id).phase === "review");
    const corrected = peer.task(initial.id);
    expect(corrected.text).toBe(replacement);
    expect(corrected.blocked).toBeNull();
    expect(corrected.proofs.find(p => p.id === check.id)?.verdict).toBe("passed");
    await tab.until("r2 is ready for review", `
      document.querySelector("article .stamp")?.textContent === "r2" &&
      document.querySelector(".next .primary")?.disabled === false
    `);
    expect(await commands()).toEqual(["task.start", "task.revise"]);
    expect(await tab.read(`${summary}.innerText`))
      .toBe("No new merge markers · Host ran no project tests · Independent review passed");
    await tab.click("Focus evidence");
    await openLog(tab);
    await tab.shows("0 with a marker");
    expect(await tab.read(`Boolean(${add})`)).toBe(false);
    expect(branches(place.project)).toEqual(["main"]);
    await lateLogs(tab);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

const earlier = "earlier change on record";

/** What the page says about the latest attempt, on screen and to a screen reader. */
const attempt = (tab: Tab) => tab.read<{ problem: string; next: string; announced: string }>(`(() => {
  const shown = name => {
    const line = document.querySelector(".live-run > " + name)
    return line.checkVisibility() ? line.innerText : ""
  }
  return { problem: shown(".error"), next: shown(".meta"),
    announced: document.querySelector('#studio > .sr[role="status"]').textContent }
})()`);

// Rows as the host publishes them, all at r2. Each is a task of its own, so opening it announces its status.
const run = { id: "run", flow: "attempt", revision: 2, status: "acknowledged", withdrawn: false, at: 1 };
const failed = { phase: "failed", blocked: "no_candidate", problem: "timeout" };
const stopped = { phase: "stopped", blocked: "stopped", stopRequested: true };
const retry = "did not answer in time. Send the request again";
const revise = "Edit the request to start a new revision";
const endings: Array<[title: string, row: object, mentioned: boolean, guidance: string]> = [
  ["Failed after a change", failed, true, retry],
  ["Stopped after a change", stopped, true, revise],
  ["Failed without a seed", { ...failed, seed: null }, false, retry],
  ["Stopped without a seed", { ...stopped, seed: null }, false, revise],
  ["Stopped with a new change", { ...stopped,
    candidate: { digest: "d".repeat(64), tree: "tree", diff: "diff", files: "files" } }, false, revise],
  ["Lost its outcome", { phase: "unknown", blocked: "outcome_unknown", problem: "host_lost",
    runs: [{ ...run, status: "unknown" }] }, false, "no confirmed outcome"],
  ["Waits for its worker", { ...stopped, phase: "stopping", runs: [{ ...run, withdrawn: true }] },
    false, "Waiting for the worker to stop"],
];

async function everyEnding(tab: Tab) {
  const tasks = endings.map(([text, row], index) => ({
    id: `ending-${index}`, rev: 1, revision: 2, text, branch: "feature/test", seed: "c".repeat(64),
    plan: { repo: "sample", base: "a".repeat(40), route: { id: "builder" }, requirements: [] },
    problem: null, runs: [], proofs: [], candidate: null,
    evidence: { checks: 0, passed: 0, consistent: 0, reviews: 0, independent: 0, failures: 0 }, ...row,
  }));
  await tab.read(`(async () => {
    const { mount } = await import("/surface.mjs")
    window.dispatchEvent(new PageTransitionEvent("pagehide"))
    window.disposeEndings = mount(document.getElementById("studio"), {
      subscribe(show) {
        show({ status: "online", repos: [], routes: [], tasks: ${JSON.stringify(tasks)},
          voice: { state: "off", reason: null, partial: "", seconds: 0 } })
        return () => {}
      },
      blob: () => Promise.resolve("patch"), draft: () => null, save() {}
    })
  })()`);
  for (const [title, , mentioned, guidance] of endings) {
    await tab.click(title);
    await tab.until(`${title} is open`, `document.querySelector("h1.scope")?.textContent === ${JSON.stringify(title)}`);
    const { problem, next, announced } = await attempt(tab);
    expect({ title, shown: next.includes(earlier), announced: announced.includes(earlier) })
      .toEqual({ title, shown: mentioned, announced: mentioned });
    expect(`${problem} ${next}`).toContain(guidance);
    expect(announced).toContain(guidance);
  }
  await tab.read("disposeEndings()");
}

test("a person who returns to ended work learns of an earlier change only when the host has one on record", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await pair(tab, host.tokens.web);
    const request = "append src/slug.ts export const kept = 1";
    await tab.type("#request", request);
    await tab.click("Start");
    await peer.until(() => peer.tasks()[0]?.phase === "review");
    const sealed = peer.tasks()[0]!;
    await tab.shows("Ready for review");
    expect(await tab.text()).not.toContain(earlier);

    // The line is already there, so the scripted model has nothing to add and the attempt fails.
    const revised = await peer.ask({
      t: "submit", tag: "task.revise", expect: { task: sealed.id, revision: 1 },
      payload: { text: `Keep it as it is.\n${request}`, route: "builder" },
    });
    expect(revised.t).toBe("accepted");
    await peer.until(() => peer.task(sealed.id).phase === "failed");
    expect(peer.task(sealed.id)).toMatchObject({
      revision: 2, problem: "no_change", candidate: null, seed: sealed.candidate!.digest,
    });
    await tab.read("window.beforeReload = true");
    await tab.call("Page.reload");
    await tab.until("the failed work reopened", `
      !window.beforeReload && document.querySelector("article .status")?.dataset.phase === "failed"
    `);
    const { problem, next, announced } = await attempt(tab);
    for (const text of [problem, announced]) {
      expect(text).toContain("would change nothing. Describe what should be different");
    }
    for (const text of [next, announced]) expect(text).toContain(earlier);
    await everyEnding(tab);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

test("a correction that leaves out files changed earlier stays blocked until its references change", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    // With three changed files, a request that references two of them can also shrink to one.
    const [slug, other, third] = ["src/slug.ts", "src/other.ts", "src/third.ts"] as const;
    writeFileSync(join(place.project, third), "export const third = 1\n");
    git(place.project, "add", "--", third);
    git(place.project, "commit", "-qm", "Third file", "--", third);
    const base = git(place.project, "rev-parse", "HEAD");
    const refer = (path: string) => `[Source ${path}:1 · orchard@${base}]`;

    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    // Only observes. Every command below comes from the page.
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await pair(tab, host.tokens.web);
    const first = [slug, other, third].map(path => `append ${path} export const kept = 1`).join("\n");
    await tab.type("#request", first);
    await tab.click("Start");
    await peer.until(() => peer.tasks()[0]?.phase === "review");
    const sealed = peer.tasks()[0]!;
    const prompts = place.prompts();
    await tab.shows("Ready for review");

    const plain = `${first}\nappend ${slug} export const next = 2`;
    const failed = `${plain}\n${refer(slug)} ${refer(other)}`;
    await tab.click("Edit request");
    await tab.type("#request", failed);
    await tab.click("Review correction");
    await tab.click("Send correction");
    await peer.until(() => peer.task(sealed.id).phase === "failed");
    expect(peer.task(sealed.id)).toMatchObject({
      revision: 2, text: failed, problem: "reference_incomplete", candidate: null, seed: sealed.candidate!.digest,
    });

    await tab.shows("Edit references");
    expect(await tab.read('Boolean(document.querySelector("#followup")?.checkVisibility())')).toBe(false);
    await tab.click("Edit references");
    const guidance = "Reference every file changed earlier, or remove all references to use all approved files.";
    await tab.shows(guidance);
    expect(await tab.read("document.activeElement.id")).toBe("request");
    const gate = () => tab.read(`[${field}.value, document.querySelector("#request-state").innerText,
      [...document.querySelectorAll(".editor-footer button")].find(b => b.textContent === "Review correction")?.disabled,
      Boolean(document.querySelector("dialog[open]"))]`);
    expect(await gate()).toEqual([failed, guidance, true, false]);
    for (const text of [
      failed,
      `Keep the style of each file.\n${failed}`,
      failed.replace(`${slug}:1`, `${slug}:2`),
      `${failed} ${refer(slug)}`,
      `${plain}\n${refer(slug)}`,
    ]) {
      await tab.type("#request", text);
      for (const modifiers of [CONTROL, COMMAND]) await enter(tab, field, modifiers);
      expect(await gate()).toEqual([text, guidance, true, false]);
    }

    // The same shortcut opens the review once no reference is left.
    await tab.type("#request", plain);
    await enter(tab, field, CONTROL);
    await tab.click("Keep editing");
    expect(await tab.text()).not.toContain(guidance);
    await tab.type("#request", failed);
    expect(await gate()).toEqual([failed, guidance, true, false]);
    expect(peer.task(sealed.id).revision).toBe(2);
    expect(place.prompts()).toEqual(prompts);

    // The source reader adds the missing file.
    await tab.click("Open file");
    await tab.type(".file-picker input", third);
    await tab.until("one matching file", 'document.querySelectorAll(".source-option").length === 1');
    await tab.click("Open");
    await tab.click("Insert reference");
    const fixed = `${failed} ${refer(third)}`;
    expect(await tab.read(`${field}.value`)).toBe(fixed);
    await enter(tab, field, COMMAND);
    await tab.click("Send correction");
    await peer.until(() => peer.task(sealed.id).revision === 3 && peer.task(sealed.id).phase === "review");
    expect(peer.task(sealed.id)).toMatchObject({ text: fixed, problem: null, blocked: null });
    await tab.shows("Files (3)");
    await tab.until("follow-ups are offered again", 'document.querySelector("#followup")?.checkVisibility()');
    expect(await tab.text()).not.toContain("Edit references");
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
