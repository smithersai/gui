/** The same local Chrome, scripted workers and real host as the host's browser suite. */
import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { git, Peer } from "../../host/test/support/scripted.ts";

async function pair(tab: Tab, token: string) {
  await tab.click("Connect host");
  await tab.type("#pairing-token", token);
  await tab.click("Connect");
  // While the pairing modal owns focus, #request is visible but inert.
  await tab.until("pairing is complete and Orchard is selected", `
    !document.querySelector("dialog[open]") &&
    document.querySelector(".online")?.checkVisibility() &&
    document.querySelector('select[aria-label="Repository"]')?.value === "orchard" &&
    document.querySelector('select[aria-label="Model for this request"]')?.value === "builder"
  `);
}

test("focus a second file, inspect the exact patch and carry its line back to a correction", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await pair(tab, host.tokens.web);
    const request = "append src/other.ts export const three = 3\nappend src/slug.ts export const four = 4";
    await tab.type("#request", request);
    expect(await tab.read<string>(`document.querySelector("#request").value`)).toBe(request);
    await tab.click("Start");
    await tab.shows("Files (2)");
    await tab.shows("+export const three = 3");
    // The patch can arrive while check and reviewer rows above it are still
    // disappearing. Wait for the host's final phase before measuring a click.
    await tab.until("the two-file change is ready for review", `
      document.querySelector("article .status")?.dataset.phase === "review" &&
      document.querySelector("article .runs")?.hidden &&
      document.querySelector(".next .primary")?.disabled === false
    `);
    const focus = () => tab.read<string>(`document.querySelector("article").dataset.focus ?? ""`);
    await tab.click("Focus changes");
    expect(await focus()).toBe("changes");
    await tab.shows("Back to request");
    await tab.click("src/slug.ts");
    await tab.shows("+export const four = 4");
    expect(await tab.text()).not.toContain("+export const three = 3");
    expect(await tab.text()).not.toContain("diff --git a/src/slug.ts");
    await tab.click("Exact patch");
    await tab.shows("diff --git a/src/slug.ts b/src/slug.ts");
    const selected = await tab.read<string>(`document.querySelector(".line.add").dataset.line`);
    await tab.click("Exact patch");
    expect(await tab.read<string>(`document.querySelector(".line.add").dataset.line`)).toBe(selected);
    const gutter = `document.querySelector(".line.add .gutter")`;
    await tab.read(`${gutter}.focus()`);
    expect(await tab.read<boolean>(`document.activeElement === ${gutter}`)).toBe(true);
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
    await tab.call("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" });
    await tab.call("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r", autoRepeat: true });
    await tab.call("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
    expect(await tab.read<string>(`${gutter}.getAttribute("aria-pressed")`)).toBe("true");
    await tab.click("Include line in request");
    const correction = await tab.read<string>(`document.querySelector("#request").value`);
    expect(correction).toContain(`Diff r1, line ${selected} (`);
    expect(correction).toEndWith("+export const four = 4\n");
    expect(await focus()).toBe("changes");
    await tab.click("Back to request");
    expect(await focus()).toBe("");
    await tab.click("Focus evidence");
    expect(await focus()).toBe("evidence");
    await tab.shows("Definition and inputs");
    for (const type of ["keyDown", "keyUp"]) {
      await tab.call("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }
    expect(await focus()).toBe("");
    await tab.shows("Focus changes");
    expect(await tab.read<string>(`document.querySelector("#request").value`)).toBe(correction);
    expect(await tab.read<boolean>(`document.querySelector(".next .primary").disabled`)).toBe(true);
    await tab.click("New work");
    await tab.click("append src/other.ts");
    await tab.shows("+export const four = 4");
    expect(await tab.read<string>(`document.querySelector("#request").value`)).toBe(correction);
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
    await tab.until("mobile navigation", `document.querySelector(".rail").hidden`);
    expect(await tab.read<boolean>(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
    expect(await tab.read<boolean>(`document.querySelector(".line.add .gutter").getBoundingClientRect().height >= 44`)).toBe(true);
    expect(branches(place.project)).toEqual(["main"]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

test("open only committed source, reference one line, and close the view when the base changes", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await pair(tab, host.tokens.web);
    const request = "append src/slug.ts export const limit = 40\n";
    await tab.type("#request", request);
    await tab.until("the repository reader is ready", `
      document.querySelector(".open-file")?.checkVisibility() && !document.querySelector(".open-file").disabled
    `);
    for (const type of ["keyDown", "keyUp"]) {
      await tab.call("Input.dispatchKeyEvent", { type, key: "p", code: "KeyP", modifiers: 2, windowsVirtualKeyCode: 80 });
    }
    await tab.shows("src/slug.ts");
    expect(await tab.text()).not.toContain("notes.txt");
    expect(await tab.text()).not.toContain("scratch.txt");
    await tab.type(".file-picker input", "SLUG");
    await tab.until("one matching file", `document.querySelectorAll(".source-option").length === 1`);
    await tab.click("Open");
    await tab.shows("text.toLowerCase()");
    expect(await tab.text()).not.toContain("half finished");
    expect(await tab.text()).toContain(place.base);
    await tab.type(".source-tools input", "2");
    await tab.click("Go");
    await tab.shows("Choose a line from 1 to 1.");
    await tab.type(".source-tools input", "1");
    await tab.click("Go");
    await tab.click("Insert reference");
    await tab.shows("Only referenced files are in scope. The worker cannot create new files.");
    const reference = `[Source src/slug.ts:1 · orchard@${place.base}]`;
    expect(await tab.read<string>(`document.querySelector("#request").value`)).toBe(request + reference);
    const compact = request + `[src/slug.ts:1 · orchard@${place.base.slice(0, 8)}…]`;
    const preview = 'document.querySelector(".source-preview")';
    await tab.read(`{ const f = document.querySelector("#request"); f.setSelectionRange(5, 5); f.blur() }`);
    await tab.until("unfocused draft abbreviates source IDs", `${preview}.checkVisibility()`);
    expect(await tab.read(`${preview}.textContent`)).toBe(compact);
    const at = await tab.read<{ x: number; y: number }>(`(() => {
      const { left, top } = document.querySelector("#request").getBoundingClientRect()
      return { x: left + 3, y: top + 8 }
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await tab.call("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    }
    expect(await tab.read(`[document.activeElement.id, document.activeElement.selectionStart, ${preview}.hidden]`))
      .toEqual(["request", 5, true]);
    await tab.read('document.querySelector("#request").select()');
    expect(await tab.read(`document.activeElement.value.slice(document.activeElement.selectionStart,
      document.activeElement.selectionEnd)`)).toBe(request + reference);
    expect(place.prompts()).toEqual([]);
    await tab.click("Start");
    await tab.shows("+export const limit = 40");
    const heading = 'document.querySelector("h1.scope")';
    expect(await tab.read(`${heading}.textContent`)).toBe(compact);
    expect(await tab.read(`${heading}.getAttribute("aria-label")`)).toBe(request + reference);
    await tab.click("Show source IDs");
    expect(await tab.read(`${heading}.textContent`)).toBe(request + reference);
    await tab.click("Hide source IDs");
    await tab.click("Create branch…");
    await tab.click("Review decision…");
    expect(await tab.read('document.querySelector("dialog[open] .prose").textContent')).toBe(request + reference);
    await tab.click("Cancel");
    await tab.click("Open file");
    await tab.type(".file-picker input", "other");
    await tab.until("one matching file in this task", `document.querySelectorAll(".source-option").length === 1`);
    await tab.click("Open");
    await tab.shows("export const other = 1");
    expect(await tab.text()).not.toContain("export const other = 2");
    await tab.click("Insert reference");
    await tab.shows("Earlier changes carry over. No new files.");
    const correction = await tab.read<string>(`document.querySelector("#request").value`);
    expect(correction).toContain(`[Source src/other.ts:1 · orchard@${place.base}]`);
    expect(correction).not.toContain("export const other");
    await tab.click("Open file");
    await tab.type(".file-picker input", "other");
    await tab.until("source visible in the picker", `document.querySelectorAll(".source-option").length === 1`);
    await tab.click("Open");
    await tab.shows("export const other = 1");
    git(place.project, "commit", "-q", "--allow-empty", "-m", "New base");
    await tab.shows("The source is no longer current.");
    expect(await tab.read<boolean>(`document.querySelector(".source-inspector").hidden`)).toBe(true);
    expect(await tab.read<string>(`document.querySelector("#request").value`)).toBe(correction);
    expect(branches(place.project)).toEqual(["main"]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

const decisionText = 'document.querySelector("dialog[open] .prose")';

async function reviewed(tab: Tab, revision: number) {
  await tab.until(`r${revision} is ready for review`, `
    document.querySelector("article .stamp")?.textContent === "r${revision}" &&
    document.querySelector("article .status")?.dataset.phase === "review" &&
    document.querySelector(".next .primary")?.disabled === false
  `);
}

async function press(tab: Tab, key: string, windowsVirtualKeyCode: number) {
  for (const type of ["keyDown", "keyUp"]) {
    await tab.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode });
  }
}

// What the open decision shows of its request once painted. A line counts as
// seen only when nothing clips or covers it. This never scrolls or focuses.
const decisionShown = (tab: Tab) => tab.read<{ below: number }>(`(async () => {
  for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
  const box = ${decisionText}
  const range = document.createRange()
  range.selectNodeContents(box)
  const lines = [...range.getClientRects()]
  const seen = ({ left, top, height }) => box.contains(document.elementFromPoint(left + 1, top + height / 2))
  return {
    text: box.textContent, overflows: box.scrollHeight > box.clientHeight,
    below: box.scrollHeight - box.clientHeight - box.scrollTop,
    first: seen(lines[0]), last: seen(lines.at(-1)),
    onAction: Boolean(document.activeElement.closest(".sheet-actions"))
  }
})()`);

async function opensAtNewestWords(tab: Tab, text: string) {
  await tab.click("Review decision…");
  const shown = await decisionShown(tab);
  expect(shown).toMatchObject({ text, overflows: true, first: false, last: true, onAction: false });
  expect(Math.abs(shown.below)).toBeLessThanOrEqual(1);
}

test("a branch decision opens at the newest follow-up and stays where the person reads", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const peer = await Peer.native(host.socket, host.tokens.native);
    cleanup.push(() => peer.close());
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url, { width: 1280, height: 820 });
    await pair(tab, host.tokens.web);
    // The person typed the host's separator, so it is part of their own words.
    const rules = Array.from({ length: 16 }, (_, i) => `Rule ${i + 1}. Leave working code alone.`).join("\n");
    const first = `Don't edit tests.\n\nFollow-up:\nI typed this heading.\n${rules}\nappend src/slug.ts export const first = 1`;
    const next = "Now add a regression.\nappend src/slug.ts export const second = 2\nRun it before you finish.";
    const full = `${first}\n\nFollow-up:\n${next}`;
    await tab.type("#request", first);
    await tab.click("Start");
    await reviewed(tab, 1);
    await tab.type("#followup", next);
    await tab.click("Send follow-up");
    await reviewed(tab, 2);
    await tab.click("Create branch…");
    await opensAtNewestWords(tab, full);

    // The keyboard alone reaches the request and reads it from the start.
    const focused = `document.activeElement === ${decisionText}`;
    for (let i = 0; i < 6 && !(await tab.read<boolean>(focused)); i++) await press(tab, "Tab", 9);
    expect(await tab.read<boolean>(focused)).toBe(true);
    await press(tab, "Home", 36);
    await tab.until("the request is back at its start", `${decisionText}.scrollTop === 0`);

    // Other work redraws the page behind the decision, and approval arms.
    await peer.start("append src/other.ts export const elsewhere = 3", place.base);
    await tab.until("other work is ready and this decision can be approved", `
      document.querySelector('.task-link[data-phase="review"]') &&
      document.querySelector("dialog[open] .primary")?.disabled === false
    `);
    expect(await decisionShown(tab)).toMatchObject({ text: full, first: true, last: false, onAction: false });
    await tab.click("Cancel");

    await tab.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
    await tab.until("mobile navigation", `document.querySelector(".rail").hidden`);
    await opensAtNewestWords(tab, full);
    expect(await tab.read<boolean>("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    await tab.click("Cancel");
    expect(await tab.read<boolean>(`!document.querySelector("dialog[open]")`)).toBe(true);
    expect(peer.tasks().find(({ text }) => text === full)?.phase).toBe("deciding");
    expect(branches(place.project)).toEqual(["main"]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

// Count only text above both requests whose lines are visible on first open.
// In particular, innerText alone includes words hidden under a sticky footer.
const correctionTerms = (tab: Tab) => tab.read<string>(`(async () => {
  await document.fonts.ready
  const body = document.querySelector("dialog[open] .sheet-body")
  const top = body.querySelector(".prose").getBoundingClientRect().top
  const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  const seen = []
  for (let text; (text = nodes.nextNode());) {
    range.selectNodeContents(text)
    const lines = [...range.getClientRects()]
    if (lines.length && lines.every(r => r.bottom <= top && r.left >= 0 && r.right <= innerWidth &&
        text.parentElement.contains(document.elementFromPoint(r.left + 1, r.bottom - 1)))) seen.push(text.data)
  }
  return seen.join(" ")
})()`);

test("a phone shows correction terms before long requests and never sends to a changed payer", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await tab.shows("Connect host");
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 320, height: 568, mobile: true, deviceScaleFactor: 2 });
    const original = "Keep the checklist.\n".repeat(20) + "Original end";
    const replacement = original + "\n\nFollow-up:\nCheck the examples first.";
    // Republish just the selected route with a new payer during confirmation.
    await tab.read(`(async () => {
      const { mount } = await import("/surface.mjs")
      window.dispatchEvent(new PageTransitionEvent("pagehide"))
      const repo = { id: "orchard", name: "Orchard", base: "a".repeat(40), branch: "main", where: "This Mac", ready: true }
      const route = { id: "second", name: "Designer", role: "ui", provider: "openai", model: "second-1",
        effort: "high", account: "Fixture", payer: "chatgpt-subscription", destination: "Studio", ready: true }
      const task = { id: "demo", rev: 1, revision: 1, text: ${JSON.stringify(original)}, phase: "stopped",
        branch: "feature/test", blocked: "stopped", stopRequested: true, runs: [], proofs: [],
        plan: { repo: repo.id, base: repo.base, route: { id: route.id }, requirements: [] } }
      const view = { status: "online", repos: [repo], routes: [route], tasks: [task],
        voice: { state: "off", reason: null, partial: "", seconds: 0 } }
      window.submissions = []
      window.disposeCorrection = mount(document.getElementById("studio"), {
        subscribe(show) {
          window.changePayer = () => show({ ...view, routes: [{ ...route, payer: "Other" }] })
          show(view)
          return () => {}
        },
        draft: () => null, save() {},
        async submit(...args) { submissions.push(args); return { task: task.id, seq: 2 } }
      })
    })()`);
    await tab.click("Work");
    await tab.click("Keep the checklist.");
    await tab.click("Edit request");
    await tab.type("#request", replacement);
    await tab.click("Review correction");
    const terms = await correctionTerms(tab);
    expect(terms).toMatch(/new worker/i);
    expect(terms).toContain("r2");
    expect(terms).toMatch(/orchard/i);
    for (const term of ["second-1", "high", "openai", "Fixture", "chatgpt-subscription", "Studio"])
      expect(terms).toContain(term);

    for (const [label, text] of [["Current request", original], ["Complete replacement", replacement]] as const) {
      const focused = `document.activeElement.matches('dialog[open] [role="region"][aria-label="${label}"]')`;
      for (let i = 0; i < 6 && !(await tab.read<boolean>(focused)); i++) await press(tab, "Tab", 9);
      expect(await tab.read<boolean>(focused)).toBe(true);
      expect(await tab.read("document.activeElement.textContent")).toBe(text);
      await press(tab, "End", 35);
      await tab.until(`the keyboard reaches the end of ${label}`, `((box) =>
        box.scrollTop > 0 && box.scrollHeight - box.clientHeight - box.scrollTop <= 1)(document.activeElement)`);
    }
    await tab.click("Keep editing");
    expect(await tab.read('document.querySelector("#request").value')).toBe(replacement);
    await tab.click("Review correction");
    await tab.read("changePayer()");
    await tab.click("Send correction");
    expect(await tab.read("submissions")).toEqual([]);
    expect(await tab.read('document.querySelector("#request").value')).toBe(replacement);
    await tab.pick("Model for this request", "Designer");
    await tab.click("Review correction");
    expect(await correctionTerms(tab)).toContain("Other");
    await tab.click("Send correction");
    expect(await tab.read("submissions")).toEqual([
      ["task.revise", { text: replacement, route: "second" }, { task: "demo", revision: 1 }],
    ]);
    await tab.read("disposeCorrection()");
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
