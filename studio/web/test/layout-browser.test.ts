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
    const view = { status: "online", repos: [], routes: [], tasks: [task],
      voice: { state: "off", reason: null, partial: "", seconds: 0 } }
    const dispose = mount(document.getElementById("studio"), {
      subscribe(fn) { publish = fn; fn(view); return () => {} },
      save() {}, draft: () => null,
      submit(...args) {
        effects.push(args)
        return new Promise((resolve,reject) => { respond = ok => ok ? resolve({ task: "demo", seq: 3 }) :
          reject({ code: "stale_subject" }) })
      }
    })
    window.demo = {
      dispose, effects, answer(ok) { respond(ok) },
      update(rev, suggestion, blocks = "", revision = 1) {
        publish({ ...view, tasks: [{ ...task, revision, rev: revision }],
          layouts: [{ id: "demo", rev, blocks, previous: null, suggestion }] })
      },
      offline() { publish({ ...view, status: "offline" }) }
    }
  })()`);
  await tab.click("Work");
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
