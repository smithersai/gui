import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { Peer } from "../../host/test/support/scripted.ts";

const order = '[...document.querySelectorAll(".my-view [data-block]")].map(el => el.dataset.block).join()';
const panel = 'document.querySelector(".my-view")';
const field = 'document.querySelector("#request")';
const draft = (tab: Tab) => tab.read(`["value","selectionStart","selectionEnd","selectionDirection"].map(k => ${field}[k])`);
const defaults = "proofs,changes,evidence,runs,request";

async function key(tab: Tab, key: "Enter" | "Escape") {
  for (const type of ["keyDown", "keyUp"]) {
    await tab.call("Input.dispatchKeyEvent", {
      type, key, code: key, windowsVirtualKeyCode: key === "Enter" ? 13 : 27,
      text: type === "keyDown" && key === "Enter" ? "\r" : undefined,
    });
  }
}

async function activate(tab: Tab, label: string) {
  const target = `document.querySelector('[data-action="${label}"]')`;
  await tab.until(label, `${target}?.checkVisibility() && !${target}.disabled`);
  await tab.read(`${target}.focus()`);
  await key(tab, "Enter");
}

test("Models keeps the new request and its selection, and asks again when the account changes", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url, { width: 320, height: 740 });
    await tab.shows("Connect host");
    // Publish changes while the real picker is open, without using any model accounts.
    await tab.read(`(async () => {
      const { mount } = await import("/surface.mjs")
      window.dispatchEvent(new PageTransitionEvent("pagehide"))
      const route = (role, name) => ({
        id: role, role, name, model: role + "-model", effort: "high", provider: "example",
        account: "design", payer: "team", destination: "studio.example", ready: true, reason: null
      })
      const ui = route("ui", "Designer")
      const view = {
        status: "online", tasks: [], voice: { state: "off", reason: null, partial: "", seconds: 0 },
        repos: [{ id: "orchard", name: "Orchard", base: "a".repeat(40), branch: "main", where: "This Mac · Cloud flows", ready: true }],
        routes: [{ ...route("build", "Builder"), ready: false, reason: "Account paused" },
          ui, route("lead", "Planner"), route("review", "Reviewer")]
      }
      let publish
      const dispose = mount(document.getElementById("studio"), {
        subscribe(fn) { publish = fn; fn(view); return () => {} },
        draft: () => null, save() {}
      })
      window.modelsDemo = {
        dispose, offline() { publish({ ...view, status: "offline" }) }, online() { publish(view) },
        cloud(where, routes = view.routes) {
          publish({ ...view, repos: [{ ...view.repos[0], where }], routes })
        },
        unconfirmed() {
          const prompt = 'Add to "confirmed" in settings.json what is true, then restart the host: account-names-login, plan-covers-use, extra-usage-off, '
          publish({ ...view, routes: [
            { ...route("build", "Claude Opus"), account: "Personal Max", ready: false, reason: prompt + "single-profile." },
            { ...ui, account: "Personal ChatGPT", ready: false, reason: prompt + "profile-locked, no-local-extensions, no-auto-update." }
          ] })
        },
        changeAccount() { publish({ ...view, routes: [{ ...ui, account: "other-team" }] }) }
      }
    })()`);
    const model = 'document.querySelector(\'select[aria-label="Model for this request"]\')';
    const selection = () => tab.read(`[${model}.value, document.querySelector(".send-actions .end").disabled]`);
    const dialog = 'document.querySelector("dialog[open]")';
    expect(await tab.read(`[...${model}.options].filter(o => o.value).map(o => [o.value, o.disabled])`))
      .toEqual([["build", true], ["ui", false]]);
    // A choice made before typing also belongs to the reviewed account.
    await tab.pick("Model for this request", "Designer");
    expect(await tab.read(`${model}.value`)).toBe("ui");
    await tab.read("modelsDemo.changeAccount()");
    expect(await tab.read(`${model}.value`)).toBe("");
    await tab.read("modelsDemo.online()");
    await tab.type("#request", "Keep the reviewed wording.");
    await tab.read(`${field}.setSelectionRange(5, 17, "backward")`);
    const before = await draft(tab);
    await tab.click("Models · 1/2 ready");
    expect(await tab.read(`[...${dialog}.querySelectorAll("section h3")].map(h => h.innerText).sort()`))
      .toEqual(["Implementation", "Independent review", "Interface", "Lead"]);
    expect(await tab.read(`${dialog}.innerText`)).toContain("Account paused");
    expect(await tab.read(`${dialog}.scrollWidth <= ${dialog}.clientWidth && document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
    await tab.click("Use for this request");
    expect(await selection()).toEqual(["ui", false]);
    expect(await tab.read("document.activeElement.id")).toBe("request");
    expect(await draft(tab)).toEqual(before);

    await tab.click("Models");
    await tab.shows("Selected · Ready");
    const scheduling = "Smithers Cloud picks the next jobs from the Mac’s queue";
    const upload = "Cloud proposal tests need separate upload approval.";
    const retry = "In the terminal running Studio, type RETRY and press Return.";
    await tab.shows(scheduling);
    await tab.shows(upload);
    expect(await tab.read(`${dialog}.innerText`)).toContain("The Mac runs agent clients and Git");
    expect(await tab.read(`${dialog}.innerText`)).toContain("anonymous queue data, job types and hashes");
    expect(await tab.read(`${dialog}.scrollWidth <= ${dialog}.clientWidth`)).toBe(true);
    // A repository-only update must reach the open picker without clearing the draft destination.
    await tab.read('modelsDemo.cloud("This Mac · Cloud paused")');
    await tab.shows(retry);
    await tab.shows(upload);
    const paused = await tab.read<string>(`${dialog}.innerText`);
    expect(paused).toContain("schedule a job or confirm a saved result");
    expect(paused).toContain("This can start queued jobs without repeating finished work");
    expect(paused).toContain("“Stop work” cancels the job and discards any pending result");
    expect(paused).not.toContain(scheduling);
    expect(await selection()).toEqual(["ui", false]);
    await tab.read("modelsDemo.online()");
    expect(await tab.read(`${dialog}.textContent`)).not.toContain(retry);
    await tab.click("How Studio uses models");
    await tab.read("modelsDemo.offline()");
    await tab.shows("Reconnect to check model availability.");
    expect(await tab.read(`${dialog}.textContent`)).not.toContain(scheduling);
    expect(await tab.read(`${dialog}.textContent`)).not.toContain(upload);
    expect(await tab.read(`${dialog}.innerText`)).not.toContain("Selected · Ready");
    await tab.read("modelsDemo.online()");
    await tab.shows(scheduling);
    await tab.shows("Selected · Ready");
    expect(await selection()).toEqual(["ui", false]);
    // Even the sole remaining route needs consent if its account changed.
    await tab.read("modelsDemo.changeAccount()");
    await tab.shows("Model settings changed. Check the account and choose again.");
    expect(await selection()).toEqual(["", true]);
    expect(await tab.read(`${dialog}.innerText`)).toContain("other-team");
    await tab.click("Use for this request");
    expect(await selection()).toEqual(["ui", false]);
    expect(await draft(tab)).toEqual(before);

    // Expanding the first checklist pushes the second past the footer. Click its center after scrolling.
    await tab.read("modelsDemo.unconfirmed()");
    for (const [width, height] of [[320, 568], [390, 544]]) {
      await tab.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await tab.until("resized", `innerWidth === ${width} && innerHeight === ${height}`);
      expect(await tab.read('document.querySelector(".top").scrollWidth <= innerWidth')).toBe(true);
      await tab.click("Models · 0/2 ready");
      await tab.shows("ChatGPT Voice is optional and experimental.");
      await tab.click("Host setup · Personal Max");
      await tab.click("Host setup · Personal ChatGPT");
      expect(await tab.read(`${dialog}?.querySelectorAll("section details[open]").length`)).toBe(2);
      expect(await tab.read("document.activeElement.innerText")).toBe("Host setup · Personal ChatGPT");
      expect(await tab.read(`document.activeElement.getBoundingClientRect().bottom <=
        ${dialog}.querySelector(".sheet-actions").getBoundingClientRect().top`)).toBe(true);
      await tab.click("Done");
      expect(await tab.read(dialog)).toBeNull();
    }
    await tab.read('modelsDemo.cloud("This Mac · Cloud flows", [])');
    await tab.click("Models · Set up");
    await tab.shows("Set up a coding model on the host.");
    await tab.shows(scheduling);
    await tab.shows(upload);
    await tab.read('modelsDemo.cloud("This Mac · Cloud paused", [])');
    await tab.shows(retry);
    await tab.shows(upload);
    expect(await tab.read(`${dialog}.scrollWidth <= ${dialog}.clientWidth`)).toBe(true);
    await tab.read("modelsDemo.offline()");
    expect(await tab.read(`${dialog}.textContent`)).not.toContain(retry);
    expect(await tab.read(`${dialog}.textContent`)).not.toContain(upload);
    await tab.read('modelsDemo.cloud("This Mac · Cloud paused ", [])');
    expect(await tab.read(`${dialog}.textContent`)).not.toContain(retry);
    expect(await tab.read(`${dialog}.textContent`)).not.toContain(upload);
    expect(await tab.read('document.querySelector(\'select[aria-label="Repository"]\').value')).toBe("");
    expect(await draft(tab)).toEqual(before);
    await tab.read("modelsDemo.dispose()");
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

test("My view saves without changing work, sees another person's version, and restores the editor on Back", async () => {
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
    await tab.click("Connect host");
    await tab.type("#pairing-token", host.tokens.web);
    await tab.click("Connect");
    await tab.until("paired with Orchard", `
      !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector('select[aria-label="Repository"]')?.value === "orchard" &&
      document.querySelector('select[aria-label="Model for this request"]')?.value === "builder"
    `);
    expect(await tab.text()).not.toContain("My view");
    await tab.type("#request", "append src/slug.ts export const myView = 1");
    await tab.click("Start");
    await peer.until(() => peer.tasks()[0]?.phase === "review");
    const task = peer.tasks()[0]!;
    const prompts = place.prompts();
    await tab.shows("Ready for review");
    expect(await tab.read('document.querySelector(".apps").checkVisibility()')).toBe(false);
    await tab.click("Edit request");
    await tab.type("#request", "Preserve this correction");
    await tab.read(`${field}.setSelectionRange(1, 7, "backward")`);
    const before = await draft(tab);
    await tab.click("My view");
    expect(await tab.read(order)).toBe(defaults);
    expect(await tab.read(`${panel}.innerText`)).toContain("merge-markers");
    expect(await tab.read('document.querySelector(".next .primary").checkVisibility()')).toBe(true);
    await tab.click("Edit view");
    await activate(tab, "Move Changes up");
    expect(await tab.read("document.activeElement.dataset.action")).toBe("Move Changes down");
    await activate(tab, "Remove Runs");
    await tab.click("Add Branch");
    const custom = "changes,proofs,evidence,request,branch";
    expect(await tab.read(order)).toBe(custom);
    expect(await tab.read(`${panel}.innerText`)).toContain(task.branch);
    await tab.click("Show changes");
    await tab.shows("Back to My view");
    await key(tab, "Escape");
    expect(await tab.read("document.activeElement.textContent")).toBe("Show changes");
    expect(await tab.read(order)).toBe(custom);
    await tab.read(`document.querySelector('[data-action="Save view"]').click()`);
    expect(peer.row("layouts", task.id)).toBeUndefined();
    await tab.click("Save view");
    const saved = async (rev: number, blocks: string, previous: string) => {
      await peer.until(() => peer.row("layouts", task.id)?.rev === rev);
      expect(peer.row("layouts", task.id)).toEqual({ id: task.id, rev, blocks, previous, suggestion: null });
      await tab.until("the view is current", `${order} === "${blocks || defaults}" &&
        document.querySelector('[data-action="Edit view"]')?.checkVisibility()`);
    };
    await saved(1, custom, "");
    await tab.click("Undo");
    await saved(2, "", custom);
    await tab.click("Undo");
    await saved(3, custom, "");
    await tab.click("Reset");
    await saved(4, "", custom);
    await tab.click("Edit view");
    await tab.click("Add Activity");
    const other = await peer.ask({ t: "submit", tag: "task.layout",
      expect: { task: task.id, revision: task.revision }, payload: { version: 4, blocks: "activity" } });
    expect(other.t).toBe("accepted");
    await tab.shows("Your preview is still here");
    expect(await tab.read(order)).toBe(defaults + ",activity");
    expect(await tab.text()).not.toContain("Save view");
    await tab.click("Reload view");
    await saved(5, "activity", "");
    await tab.click("Show activity");
    await tab.click("Back to My view");
    await tab.click("Back to request");
    expect(await draft(tab)).toEqual(before);
    expect(await tab.read("document.activeElement.id")).toBe("request");
    await tab.read("window.beforeReload = true");
    await tab.call("Page.reload");
    await tab.until("the task reopened with the new session", `
      !window.beforeReload && document.querySelector(".my-view-open")?.checkVisibility()
    `);
    expect(await tab.read(`${panel}.checkVisibility()`)).toBe(false);
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 360, height: 740, deviceScaleFactor: 2, mobile: true });
    await tab.click("My view");
    expect(await tab.read(order)).toBe("activity");
    await tab.click("Edit view");
    expect(await tab.read('document.querySelector(\'[data-action="Remove Activity"]\').disabled')).toBe(true);
    await tab.click("Add Checks");
    await activate(tab, "Move Checks up");
    expect(await tab.read(order)).toBe("proofs,activity");
    expect(await tab.read('document.querySelector(".reading").scrollWidth <= document.querySelector(".reading").clientWidth')).toBe(true);
    await activate(tab, "Cancel");
    expect(await tab.read(order)).toBe("activity");
    expect(peer.task(task.id)).toEqual(task);
    expect(place.prompts()).toEqual(prompts);
    expect(branches(place.project)).toEqual(["main"]);
    expect(await draft(tab)).toEqual(before);
    await suggestionJourney(tab);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

// A deferred port exercises suggestion delivery, revision changes and lost or
// delayed answers without connecting a voice account or touching a microphone.
async function suggestionJourney(tab: Tab) {
  await tab.read(`(async () => {
    const { mount } = await import("/surface.mjs")
    window.dispatchEvent(new PageTransitionEvent("pagehide"))
    let publish, respond
    const effects = []
    const task = {
      id: "demo", rev: 1, revision: 1, text: "Keep the task", phase: "checking", branch: "feature/example",
      plan: { repo: "sample", base: "a".repeat(40), route: { id: "builder" }, requirements: [] },
      runs: [{ id: "r1", flow: "check", revision: 1, status: "acknowledged", withdrawn: true, at: 1 }],
      proofs: [], blocked: "busy"
    }
    const held = { ...task, id: "held", text: "Other work", branch: "feature/other", phase: "failed",
      queued: { id: "next", text: "Private follow-up", held: true } }
    const quiet = { ...task, id: "quiet", text: "Quiet work" }
    const checking = [task, quiet]
    const view = { status: "online", repos: [], routes: [], tasks: [task, held, quiet],
      voice: { state: "ready", reason: null, partial: "", seconds: 0 } }
    const pending = [task, held].map(({ id }) => ({ id, rev: 1, blocks: "", previous: null, suggestion: "branch,runs" }))
    const cleared = pending.map(row => ({ ...row, rev: 2, suggestion: null }))
    let saves = 0
    const dispose = mount(document.getElementById("studio"), {
      subscribe(fn) { publish = fn; fn(view); return () => {} },
      save() { saves++ }, draft: () => null,
      dictate: () => "Smithers, what needs me?",
      submit(...args) {
        effects.push(args)
        return new Promise((resolve,reject) => { respond = ok => ok ? resolve({ task: "demo", seq: 3 }) :
          reject({ code: "stale_subject" }) })
      }
    }, null, null, { parse: () => "attention", spokenStatus: ({ kind }) => kind })
    window.demo = {
      dispose, effects, answer(ok) { respond(ok) },
      get saves() { return saves },
      layouts(mode, withHeld = true) {
        publish({ ...view, tasks: withHeld ? view.tasks : checking, status: mode === "offline" ? "offline" : "online",
          layouts: mode === "unsupported" ? undefined : mode === "cleared" ? cleared : pending })
      },
      update(rev, suggestion, blocks = "", revision = 1) {
        publish({ ...view, tasks: [{ ...task, revision, rev: revision }],
          layouts: [{ id: "demo", rev, blocks, previous: null, suggestion }] })
      },
      offline() { publish({ ...view, status: "offline" }) }
    }
  })()`);
  await backgroundSuggestion(tab);
  await tab.click("Keep the task");
  expect(await tab.text()).not.toContain("My view");
  await tab.read('demo.update(1, "branch,runs")');
  await tab.shows("Suggestion");
  expect(await tab.read(`${panel}.checkVisibility()`)).toBe(false);
  await tab.click("My view");
  expect(await tab.read(order)).toBe(defaults);
  await tab.click("Preview suggestion");
  expect(await tab.read(order)).toBe("branch,runs");
  expect(await tab.read('document.querySelector(".top .danger").checkVisibility()')).toBe(true);
  expect(await tab.read(`${panel}.innerText`)).toContain("Withdrawn · Awaiting stop confirmation");
  await tab.click("Edit view");
  await tab.click("Add Checks");
  await tab.read('demo.update(1, "branch,runs", "", 2)');
  await tab.shows("Your preview is still here");
  expect(await tab.read(order)).toBe("branch,runs,proofs");
  await tab.click("Reload view");
  await tab.click("Preview suggestion");
  expect(await tab.read("demo.effects")).toEqual([]);
  await tab.click("Use view");
  await tab.read("demo.answer(true)");
  await tab.shows("Waiting for saved view");
  await tab.read('demo.update(2, null, "branch,runs", 2)');
  await tab.shows("Edit view");
  await tab.click("Back to request");
  await tab.click("Edit request");
  await tab.type("#request", "In progress");
  await tab.read('demo.update(3, "activity", "branch,runs", 2)');
  expect(await tab.read("document.activeElement.id")).toBe("request");
  await tab.click("My view");
  await tab.click("Dismiss");
  await tab.read('demo.update(4, null, "branch,runs", 2); demo.answer(true)');
  await tab.click("Edit view");
  await tab.click("Add Request");
  await tab.click("Save view");
  await tab.read("demo.answer(false)");
  await tab.shows("Your preview is still here");
  expect(await tab.read(order)).toBe("branch,runs,request");
  await tab.read("demo.offline()");
  expect(await tab.text()).not.toContain("My view");
  await tab.read('demo.update(5, null, "runs", 2)');
  await tab.click("My view");
  expect(await tab.read(order)).toBe("branch,runs,request");
  await tab.click("Reload view");
  expect(await tab.read(order)).toBe("runs");
  expect(await tab.read(`${field}.value`)).toBe("In progress");
  const subject = { task: "demo", revision: 2 };
  expect(await tab.read("demo.effects")).toEqual([
    ["task.layout", { version: 1, blocks: "branch,runs" }, subject],
    ["task.layout", { version: 3, blocks: "branch,runs" }, subject],
    ["task.layout", { version: 4, blocks: "branch,runs,request" }, subject],
  ]);
  await tab.read("demo.dispose()");
}

async function backgroundSuggestion(tab: Tab) {
  const count = 'document.querySelector(".attention").textContent';
  const details = 'document.querySelector(".voice-answer p").textContent';
  const rows = '[...document.querySelectorAll(".task-link small")].map(row => row.textContent)';
  const work = 'document.querySelector(".work-toggle")';
  const cue = () => tab.read(`[${work}.title, ${work}.getAttribute("aria-description"),
    getComputedStyle(${work}, "::after").content !== "none"]`);
  // Tuck the wide list, then add and clear the only alert without replacing the tasks.
  await tab.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 810, deviceScaleFactor: 2, mobile: false });
  await tab.read('demo.layouts("cleared", false)');
  await tab.shows("Needs you · 0");
  await tab.click("Work");
  const bounds = `${work}.getBoundingClientRect().toJSON()`;
  const tucked = await tab.read(bounds);
  await tab.read('demo.layouts("pending", false)');
  await tab.until("one suggestion in tucked work", `${count} === "Needs you · 1"`);
  expect(await cue()).toEqual(["Show work · Needs you · 1", "Needs you · 1", true]);
  expect(await tab.read(bounds)).toEqual(tucked);
  await tab.read('demo.layouts("cleared", false)');
  await tab.until("no remaining suggestions", `${count} === "Needs you · 0"`);
  expect(await cue()).toEqual(["Show work", null, false]);
  expect(await tab.read(`document.activeElement === ${work}`)).toBe(true);
  await key(tab, "Enter");
  await tab.read('demo.layouts("unsupported")');
  await tab.shows("Needs you · 1");
  expect(await cue()).toEqual(["Hide work", null, false]);
  await tab.call("Emulation.setDeviceMetricsOverride", { width: 360, height: 740, deviceScaleFactor: 2, mobile: true });
  await tab.until("Work drawer closed", `${work}.getAttribute("aria-expanded") === "false"`);
  expect(await cue()).toEqual(["Show work · Needs you · 1", "Needs you · 1", true]);
  await tab.type("#request", "Keep drafting elsewhere");
  await tab.read(`${field}.setSelectionRange(2, 8, "backward")`);
  const before = await draft(tab);
  await tab.click("Dictate");
  await tab.shows("1 task needs you.");
  await tab.read(`${field}.focus()`);
  const saves = await tab.read("demo.saves");
  // A layout-only delivery must refresh the reply and even the closed Work drawer.
  await tab.read('demo.layouts("pending")');
  await tab.until("two distinct tasks need attention", `${count} === "Needs you · 2"`);
  expect(await cue()).toEqual(["Show work · Needs you · 2", "Needs you · 2", true]);
  const { nodes } = await tab.call("Accessibility.getFullAXTree");
  expect(nodes).toContainEqual(expect.objectContaining({
    role: expect.objectContaining({ value: "button" }), name: expect.objectContaining({ value: "Work" }),
    description: expect.objectContaining({ value: "Needs you · 2" }),
  }));
  await tab.shows("2 tasks need you.");
  expect(await tab.read(details)).toBe("sample / feature/other · r1 · Follow-up held\nsample / feature/example · r1 · View suggestion");
  expect(await tab.read("[document.activeElement.id, history.state?.studioTask ?? null, demo.saves, demo.effects]"))
    .toEqual(["request", null, saves, []]);
  expect(await draft(tab)).toEqual(before);
  await tab.click("Work");
  expect(await cue()).toEqual(["Hide work", null, false]);
  expect(await tab.read('document.activeElement.matches(".search input")')).toBe(true);
  await tab.click("Needs you · 2");
  expect(await tab.read(rows)).toEqual(["Checking · View suggestion", "Follow-up held · Work interrupted · View suggestion"]);
  expect(await tab.read('[...document.querySelectorAll(".task-link small")].every(row => row.scrollWidth <= row.clientWidth)')).toBe(true);
  await tab.read('demo.layouts("cleared")');
  await tab.shows("Needs you · 1");
  expect(await tab.read(rows)).toEqual(["Follow-up held · Work interrupted"]);
  expect(await tab.read(details)).toBe("sample / feature/other · r1 · Follow-up held");
  // Even if the port retains the same layout array offline, it no longer represents a live proposal.
  for (const mode of ["offline", "unsupported"]) {
    await tab.read('demo.layouts("pending")');
    await tab.shows("Needs you · 2");
    await tab.read(`demo.layouts("${mode}")`);
    await tab.shows("Needs you · 1");
    expect(await tab.read(rows)).toEqual(["Follow-up held · Work interrupted"]);
    expect(await tab.read(details)).not.toContain("View suggestion");
  }
  await tab.click("Needs you · 1");
  expect(await draft(tab)).toEqual(before);
}
