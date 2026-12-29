import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Chrome } from "../../host/test/support/chrome.ts";
import { launch, makePlace } from "../../host/test/support/hosts.ts";
import { git } from "../../host/test/support/scripted.ts";

test("a committed checklist only appends previewed steps to the live editable draft", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const valid = "src/release.flow.md", invalid = "src/broken.flow.md";
    writeFileSync(join(place.project, valid), "# Improve checkout\n- [ ] Test cancel\n- [ ] Skip me\n- [ ] Review the diff\n");
    writeFileSync(join(place.project, invalid), "# Broken\n- [ ] First\n- [x] Already checked\n");
    git(place.project, "add", "--", valid, invalid);
    git(place.project, "commit", "-qm", "Checklists", "--", valid, invalid);
    const base = git(place.project, "rev-parse", "HEAD");
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    const key = async (key: string, code: number) => {
      for (const type of ["keyDown", "keyUp"]) {
        await tab.call("Input.dispatchKeyEvent", {
          type, key, code: key === " " ? "Space" : key, windowsVirtualKeyCode: code,
          text: type === "keyDown" && key === " " ? " " : undefined,
        });
      }
    };
    async function file(path: string) {
      await tab.click("Open file");
      await tab.type(".file-picker input", path);
      await tab.until("one matching file", `document.querySelectorAll(".source-option").length === 1`);
      await tab.click("Open");
      await tab.until("the committed file is visible", `
        document.querySelector(".source-title")?.checkVisibility() &&
        document.querySelector(".source-title span")?.textContent === ${JSON.stringify(path)}
      `);
    }
    const value = () => tab.read<string>('document.querySelector("#request").value');
    const disabled = () => tab.read<boolean>('document.querySelector(".checklist-preview button").disabled');
    await tab.click("Connect host");
    await tab.type("#pairing-token", host.tokens.web);
    await tab.click("Connect");
    await tab.until("online with a committed tree", `
      !document.querySelector("dialog[open]") && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector(".open-file")?.disabled === false
    `);
    const initial = "Keep this text.";
    await tab.type("#request", initial);
    await tab.read('document.querySelector("#request").setSelectionRange(1, 4, "backward")');
    await file(invalid);
    expect(await tab.text()).not.toContain("Open checklist");
    await key("Escape", 27);
    await file(valid);
    await tab.click("Open checklist");
    expect(await tab.text()).toContain(base.slice(0, 8));
    expect(await disabled()).toBe(true);
    expect(await tab.read<number>('document.querySelectorAll(".steps :checked").length')).toBe(0);
    await key(" ", 32);
    await key("ArrowDown", 40);
    await key("ArrowDown", 40);
    await key("Enter", 13);
    const preview = "Improve checkout\n- Test cancel\n- Review the diff";
    expect(await tab.read<string>('document.querySelector(".checklist-preview .literal").textContent')).toBe(preview);
    await key("Escape", 27);
    expect(await tab.read<string>("document.activeElement.innerText.trim()")).toBe("Open checklist");
    expect(await value()).toBe(initial);
    await tab.click("Open checklist");
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
    await tab.until("mobile navigation", 'document.querySelector(".rail").hidden');
    expect(await tab.read<boolean>("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    expect(await tab.read<number>('document.querySelector(".steps label").getBoundingClientRect().height')).toBeGreaterThanOrEqual(44);
    await tab.click("Add to request");
    await tab.shows("Checklist added to your draft.");
    const result = initial + "\n" + preview;
    expect(await value()).toBe(result);
    expect(await tab.read(`["id","selectionStart","selectionEnd","selectionDirection"].map(k => document.activeElement[k])`))
      .toEqual(["request", 1, 4, "backward"]);
    await file(valid);
    await tab.click("Open checklist");
    expect(await disabled()).toBe(true);
    await key("Enter", 13);
    expect(await disabled()).toBe(false);
    for (const phase of ["start", "end"]) {
      await tab.read(`document.querySelector("#request").dispatchEvent(new CompositionEvent("composition${phase}"))`);
      expect(await disabled()).toBe(phase === "start");
    }
    await tab.type("#request", "é".repeat(8192));
    expect(await disabled()).toBe(true);
    await tab.type("#request", result);
    expect(await disabled()).toBe(false);
    git(place.project, "commit", "-q", "--allow-empty", "-m", "New base");
    await tab.shows("The source is no longer current.");
    expect(await tab.read<boolean>('!document.querySelector(".checklist")')).toBe(true);
    expect(await value()).toBe(result);
    expect(place.prompts()).toEqual([]);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
