import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";

async function key(tab: Tab, key: string, code: number, modifiers = 0) {
  for (const type of ["keyDown", "keyUp"]) {
    await tab.call("Input.dispatchKeyEvent", {
      type, key, code: key.length === 1 ? "Key" + key.toUpperCase() : key,
      windowsVirtualKeyCode: code, modifiers, text: type === "keyDown" && key.length === 1 ? key : undefined,
    });
  }
}

async function reload(tab: Tab) {
  await tab.read("window.beforeReload = true");
  await tab.call("Page.reload");
  await tab.until("a new document has the host snapshot", '!window.beforeReload && document.querySelector(".online")?.checkVisibility()');
}

// The held builder only ends on SIGUSR2. Wait for the fixture to record its
// arrival before releasing it, independent of renderer and host scheduling.
async function journey(run: (tab: Tab, release: () => void) => Promise<void>) {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, "held");
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await tab.click("Connect host");
    await tab.type("#pairing-token", host.tokens.web);
    await tab.click("Connect");
    await tab.until("paired with Orchard", `
      !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector('select[aria-label="Repository"]')?.value === "orchard"
    `);
    await tab.type("#request", request);
    await tab.click("Start");
    await tab.shows("Edit request");
    for (const end = Date.now() + 20_000; place.prompts()[0] !== "builder"; await Bun.sleep(10)) {
      if (Date.now() > end) throw new Error("The scripted builder did not start");
    }
    await run(tab, () => { expect(host.child.kill("SIGUSR2")).toBe(true); });
    expect(branches(place.project)).toEqual(["main"]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}

const request = 'append src/slug.ts export const sample = "This expression extends beyond a narrow phone display."';
const active = 'document.querySelector(".task-link[aria-current=page]")';
const phase = 'document.querySelector("article .status")?.dataset.phase';

test("history restores a typing selection and a reload reopens only the live task", () => journey(async (tab, release) => {
  const draft = "Keep this draft.";
  await tab.click("New work");
  await tab.type("#request", draft);
  await key(tab, "ArrowLeft", 37, 8);
  await key(tab, "ArrowLeft", 37, 8);
  release();
  await tab.until("background review finished", 'document.querySelector(".task-link")?.dataset.phase === "review"');
  const selection = () => tab.read(`["id", "selectionStart", "selectionEnd", "selectionDirection"].map(k => document.activeElement[k])`);
  const range = ["request", draft.length - 2, draft.length, "backward"];
  expect(await selection()).toEqual(range);
  await tab.click("Back");
  await tab.shows("Edit request");
  await tab.click("Forward");
  expect(await selection()).toEqual(range);
  await key(tab, "q", 81);
  expect(await tab.read('document.querySelector("#request").value')).toBe(draft.slice(0, -2) + "q");
  await key(tab, "ArrowLeft", 37, 8);
  await key(tab, "ArrowLeft", 37, 1);
  expect(await tab.read(phase)).toBe("review");
  await key(tab, "ArrowRight", 39, 1);
  expect(await selection()).toEqual(["request", draft.length - 2, draft.length - 1, "backward"]);
  await key(tab, "z", 90);
  expect(await tab.read('document.querySelector("#request").value')).toBe(draft.slice(0, -2) + "z");

  await tab.click("Back");
  await tab.until("a selected task row", active);
  const id = await tab.read<string>(`${active}.dataset.key.slice(5)`);
  expect(await tab.read("history.state")).toEqual({ studioTask: id });
  await reload(tab);
  await tab.until("the same review", `${phase} === "review" && ${active}?.dataset.key === ${JSON.stringify("task/" + id)}`);
  expect(await tab.read('document.querySelector("h1.scope").textContent')).toBe(request);
  const stored = await tab.read<string>("JSON.stringify(localStorage)");
  expect(stored).not.toContain(id);
  expect(stored).not.toContain("This expression extends");
  expect(await tab.read("history.state")).toEqual({ studioTask: id });

  await tab.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 740, mobile: true, deviceScaleFactor: 2 });
  await tab.click("Focus changes");
  await tab.until("a wide patch shows scroll controls", 'document.querySelector(".patch-scroll")?.checkVisibility()');
  const view = 'document.querySelector(".patch .code-view")';
  const gutter = 'document.querySelector(".patch .line.add .gutter")';
  const left = () => tab.read<number>(`${gutter}.getBoundingClientRect().left`);
  const pinned = await left();
  expect(await tab.read<number>(`${gutter}.offsetWidth`)).toBeLessThanOrEqual(64);
  expect(await tab.read<number>(`${gutter}.offsetHeight`)).toBeGreaterThanOrEqual(44);
  await tab.click("Scroll right");
  expect(await tab.read<number>(`${view}.scrollLeft`)).toBeGreaterThan(0);
  expect(await left()).toBeCloseTo(pinned, 1);
  expect(await tab.read("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await tab.click("Scroll left");
  expect(await tab.read(`${view}.scrollLeft`)).toBe(0);
}), 90_000);

test("a withdrawn run stays pending until it ends, and a missing reload target is forgotten", () => journey(async (tab, release) => {
  await tab.click("Stop work");
  await tab.until("the worker is still stopping", `${phase} === "stopping" && ${active}?.dataset.phase === "stopping"`);
  const pending = await tab.text();
  expect(pending).toContain("Waiting for the worker to stop.");
  expect(pending).toContain("Awaiting stop confirmation");
  expect(pending).toContain("r1 · Stopping");
  expect(pending).not.toContain("Work was stopped.");
  await reload(tab);
  await tab.shows("Waiting for the worker to stop.");
  release();
  await tab.until("the stop has settled", `${phase} === "stopped" && ${active}?.dataset.phase === "stopped"`);
  expect(await tab.text()).toContain("Work was stopped.");
  expect(await tab.text()).not.toContain("Awaiting stop confirmation");
  await tab.read('history.replaceState({ studioTask: "missing" }, "")');
  await reload(tab);
  expect(await tab.read("history.state?.studioTask ?? null")).toBeNull();
  expect(await tab.read('document.activeElement.id')).toBe("request");
}), 90_000);
