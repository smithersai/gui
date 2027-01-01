/**
 * What a paired browser says when a test on the host's Mac holds a branch. The host, the repository and Chrome are
 * real, and on a Mac the helper that runs the tests is real too. Elsewhere only its record is written.
 * `host/test/proposal-hold.test.ts` covers the rule itself.
 */
import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { BROKEN, FIX, identityOf, save, testProposal, writeSettings } from "../../host/test/support/proposals.ts";
import { fingerprint, Peer } from "../../host/test/support/scripted.ts";

const HELD = "This proposal has a failed or unresolved test on this Mac. " +
  "Ask for a fix, or test the proposal again in the Studio app on this Mac.";
const UNSEEN = "This window does not know whether proposal tests ran on this change or passed.";
const KEPT = "Proposal test results stay on the host’s computer. If one of them holds this change, the host creates no branch. " +
  "A created branch does not mean that tests passed.";
/** What the helper says when it starts no test. No project code ran. */
const SKIPPED = "The tests import a package that package.json lists. Studio never installs packages, so nothing was run. " +
  "Use your project's own tests for this change.";

/** The open branch confirmation never claims to know a result, whatever the record on the Mac says. */
async function knowsNoResult(tab: Tab): Promise<void> {
  const asked = await tab.read<{ text: string; button: string[]; above: boolean }>(`(() => {
    const dialog = document.querySelector("dialog[open]")
    const approve = dialog.querySelector(".primary")
    const about = approve.getAttribute("aria-describedby").split(" ").map(id => document.getElementById(id))
    return {
      text: dialog.innerText, button: about.map(item => item.textContent),
      above: Boolean(about.at(-1).compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING)
    }
  })()`);
  expect(asked.button.at(-1)).toBe(UNSEEN);
  expect(asked.above).toBe(true);
  for (const words of [UNSEEN, KEPT]) expect(asked.text).toContain(words);
  expect(asked.text).not.toMatch(/proposal tests (passed|failed|not run|gave no result)/i);
  expect(asked.text).not.toContain("nothing was run");
}

test("the Mac app's page says the same where it cannot know a result either", async () => {
  for (const path of ["../../crates/ui/src/proposal.rs", "../review.mjs"]) {
    const source = await Bun.file(new URL(path, import.meta.url)).text();
    for (const words of [UNSEEN, KEPT]) expect(source).toContain(JSON.stringify(words));
  }
});

test("a browser gets no branch after a failed test, says what to do and gets one for the tested fix", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    writeSettings(place.home, place.project);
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
    const before = fingerprint(place.project);
    const reviewed = (revision: number) => tab.until(`r${revision} is ready for review`, `
      document.querySelector("article .stamp")?.textContent === "r${revision}" &&
      document.querySelector("article .status")?.dataset.phase === "review" &&
      document.querySelector(".next .primary")?.disabled === false
    `);
    /** The person at the Mac tests the current proposal. */
    const check = async (expected: "failed" | "passed") => {
      const identity = identityOf(peer.tasks()[0]!);
      if (process.platform !== "darwin") return save(place.home, identity, expected);
      expect((await testProposal(place.home, identity)).status).toBe(expected);
    };

    await tab.type("#request", BROKEN);
    await tab.click("Start");
    await reviewed(1);
    // The decision is already open in the browser when the test on the Mac fails.
    await tab.click("Create branch…");
    await tab.click("Review decision…");
    await knowsNoResult(tab);
    await check("failed");
    await knowsNoResult(tab);
    await tab.click("Create local branch");
    await tab.shows(`No branch was created. ${HELD} Deny the request before you ask for a fix.`);
    expect(peer.tasks()[0]).toMatchObject({ phase: "deciding", problem: null, runs: [] });
    expect(branches(place.project)).toEqual(["main"]);

    await tab.click("Deny request");
    await reviewed(1);
    await tab.click("Create branch…");
    await tab.until("the browser says why nothing was asked", `
      [...document.querySelectorAll('[role="alert"]')].some(item => item.textContent === ${JSON.stringify(HELD)})
    `);
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
    await tab.until("mobile navigation", `document.querySelector(".rail").hidden`);
    await tab.shows(HELD);
    expect(await tab.read<boolean>("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 810, mobile: false, deviceScaleFactor: 2 });
    expect(peer.tasks()[0]).toMatchObject({ phase: "review", decision: null });

    await tab.type("#followup", FIX);
    await tab.click("Send follow-up");
    await peer.until(() => peer.tasks()[0]?.revision === 2);
    await reviewed(2);
    expect(await tab.text()).not.toContain(HELD);
    // A run that was skipped before any project code holds nothing, so only these words keep an approval from
    // looking tested.
    save(place.home, identityOf(peer.tasks()[0]!), "unavailable", SKIPPED);
    await tab.click("Create branch…");
    await tab.click("Review decision…");
    await knowsNoResult(tab);
    await tab.click("Cancel");
    await tab.click("Deny request");
    await reviewed(2);
    // A pass is not known here either.
    await check("passed");
    await tab.click("Create branch…");
    await tab.click("Review decision…");
    await knowsNoResult(tab);
    await tab.click("Create local branch");
    await peer.until(() => peer.tasks()[0]?.phase === "applied");
    expect(branches(place.project)).toEqual(["main", peer.tasks()[0]!.branch]);
    expect(fingerprint(place.project)).toEqual(before);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 180_000);
