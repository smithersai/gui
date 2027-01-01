/**
 * What the browser says about the commit of a new branch before a person approves it. The first test uses a real
 * host and repository. The second one publishes rows by hand, for states that a crash leaves behind.
 * `crates/ui/src/branch_start_tests.rs` covers the Mac app.
 */
import { expect, test } from "bun:test";
import { Chrome, type Tab } from "../../host/test/support/chrome.ts";
import { branches, launch, makePlace } from "../../host/test/support/hosts.ts";
import { fingerprint, git, Peer } from "../../host/test/support/scripted.ts";

const MOVED = "Your repository has moved to another commit";
const TOLD = "The last approval created no branch";
const UNSEEN = "This window does not know whether proposal tests ran on this change or passed.";
const dialog = 'document.querySelector("dialog[open]")';

interface Shown {
  readonly text: string;
  readonly moved: boolean;
  /** The whole title is drawn inside the dialog without scrolling. */
  readonly seen: boolean;
  /** The notice ends above the button that approves. */
  readonly before: boolean;
  readonly fits: boolean;
  /** The sentence about proposal tests is drawn whole beside the button without scrolling. */
  readonly beside: boolean;
  /** Every description of the dialog and of the button that approves, in the order they are read. */
  readonly described: readonly (readonly (string | undefined)[])[];
}

/** The notice of the open dialog once it is painted. This never scrolls. */
const notice = (tab: Tab) => tab.read<Shown>(`(async () => {
  for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
  const dialog = ${dialog}
  const start = dialog.querySelector(".branch-start")
  const title = start.querySelector("strong")
  const approve = dialog.querySelector(".primary")
  const { left, right, top, bottom } = title.getBoundingClientRect()
  const at = y => title.contains(document.elementFromPoint(left + 2, y))
  const about = el => el.getAttribute("aria-describedby").split(" ").map(id => document.getElementById(id))
  const tests = about(approve).at(-1)
  const box = tests.getBoundingClientRect()
  const drawn = y => tests.contains(document.elementFromPoint(box.left + 2, y))
  return {
    text: start.innerText, moved: start.classList.contains("moved"),
    seen: top >= 0 && right <= innerWidth && at(top + 4) && at(bottom - 4),
    before: Boolean(start.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING),
    fits: start.scrollWidth <= start.clientWidth,
    beside: tests.scrollWidth <= tests.clientWidth && drawn(box.top + 4) && drawn(box.bottom - 4),
    described: [dialog, approve].map(el => about(el).map(item => item?.textContent))
  }
})()`);

test("a person reads where the branch starts before each of the two approvals", async () => {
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
      !${dialog} && document.querySelector(".online")?.checkVisibility() &&
      document.querySelector('select[aria-label="Repository"]')?.value === "orchard" &&
      document.querySelector('select[aria-label="Model for this request"]')?.value === "builder"
    `);
    await tab.type("#request", "append src/slug.ts export const limit = 40");
    await tab.click("Start");
    await peer.until(() => peer.tasks()[0]?.phase === "review");
    const { id } = peer.tasks()[0]!;
    const from = place.base.slice(0, 12);

    await tab.click("Create branch…");
    await tab.click("Review decision…");
    const first = await notice(tab);
    expect(first).toMatchObject({ moved: false, seen: true, before: true, fits: true });
    expect(first.text).toContain(`The branch starts from commit ${from}`);
    expect(first.text).toContain("Studio last saw your repository at this commit");

    // The person commits while they read. The question closes, because its words are no longer true.
    git(place.project, "commit", "-q", "--allow-empty", "-m", "Mine");
    const head = git(place.project, "rev-parse", "HEAD");
    await tab.until("the question is closed", `!${dialog}`);
    await peer.until(() => peer.row("repo", "orchard")?.base === head);
    expect(peer.task(id)).toMatchObject({ phase: "deciding", problem: null });
    const before = fingerprint(place.project);

    await tab.click("Review decision…");
    const warned = await notice(tab);
    expect(warned).toMatchObject({
      moved: true, seen: true, before: true, fits: true, beside: true, described: [[MOVED], [MOVED, UNSEEN]],
    });
    expect(warned.text).toContain(`still starts from commit ${from}. Studio last saw your repository at commit ${head.slice(0, 12)}`);
    expect(warned.text).toContain("Creating it needs two approvals.");
    expect(warned.text).not.toContain(TOLD);
    await tab.click("Create local branch");
    await peer.until(() => peer.task(id).phase === "review" && peer.task(id).problem === "base_unconfirmed");
    expect(branches(place.project)).toEqual(["main"]);

    await tab.click("Create branch…");
    await tab.click("Review decision…");
    const again = await notice(tab);
    expect(again).toMatchObject({ moved: true, seen: true, before: true, fits: true });
    expect(again.text).toContain(TOLD);
    expect(again.text).toContain("This approval can create it.");
    await tab.click("Create local branch");
    await peer.until(() => peer.task(id).phase === "applied");
    const made = peer.task(id).applied!;
    expect(git(place.project, "rev-parse", `${made.branch}^`)).toBe(place.base);
    expect(fingerprint(place.project)).toEqual(before);
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);

test("after a crash the warning still says that this approval can create the branch", async () => {
  const place = makePlace();
  const cleanup: Array<() => unknown> = [place.remove];
  try {
    const host = await launch(place.home, place.project, 0);
    cleanup.push(host.kill);
    const chrome = await Chrome.open();
    cleanup.push(chrome.close);
    const tab = await chrome.visit(host.url);
    await tab.shows("Connect host");
    await tab.read(`(async () => {
      const { mount } = await import("/surface.mjs")
      window.dispatchEvent(new PageTransitionEvent("pagehide"))
      const base = "a".repeat(40)
      const repo = { id: "orchard", name: "Orchard", base, branch: "main", excluded: 0, where: "This Mac", ready: true, reason: null }
      const task = {
        id: "demo", rev: 1, revision: 1, text: "Keep the limit", phase: "deciding", branch: "smithers/limit",
        blocked: null, problem: null, note: null, seed: null, stopRequested: false, workersUpdated: true, runs: [], proofs: [],
        plan: { repo: repo.id, base, route: { id: "builder", provider: "example" }, requirements: [] },
        candidate: { digest: "candidate", tree: "tree", diff: "diff", files: "files" }, applied: null,
        decision: { id: "d1", subject: "subject", by: "person-1", at: 1 },
        evidence: { checks: 0, passed: 0, consistent: 0, reviews: 0, independent: 0, failures: 0 }
      }
      let publish
      const effects = []
      const show = (head, problem) => publish({
        status: "online", repos: [{ ...repo, base: head.repeat(40) }], routes: [], tasks: [{ ...task, problem }],
        voice: { state: "off", reason: null, partial: "", seconds: 0 }
      })
      const dispose = mount(document.getElementById("studio"), {
        subscribe(fn) { publish = fn; show("a", null); return () => {} },
        blob: async () => "patch", draft: () => null, save() {},
        submit(...args) { effects.push(args); return new Promise(() => {}) },
        press(...args) { effects.push(args); return new Promise(() => {}) }
      })
      window.moving = { show, effects, dispose }
    })()`);
    await tab.click("Keep the limit");
    await tab.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
    await tab.until("mobile navigation", `document.querySelector(".rail").hidden`);

    for (const problem of ["host_lost", "unsupported", "base_diverged"]) {
      await tab.read(`moving.show("b", "${problem}")`);
      await tab.click("Review decision…");
      const shown = await notice(tab);
      expect(shown).toMatchObject({
        moved: true, seen: true, before: true, fits: true, beside: true, described: [[MOVED], [MOVED, UNSEEN]],
      });
      expect(shown.text).toContain("even if you saw no warning, so this approval can create the branch.");
      expect(shown.text).not.toContain(TOLD);
      await tab.click("Cancel");
    }

    // Another commit closes the question before it can be approved, and nothing was sent.
    await tab.click("Review decision…");
    await tab.until("the decision can be approved", `${dialog}.querySelector(".primary").disabled === false`);
    await tab.read('moving.show("c", "host_lost")');
    await tab.until("the question is closed", `!${dialog}`);
    expect(await tab.read("moving.effects")).toEqual([]);

    await tab.click("Review decision…");
    expect((await notice(tab)).text).toContain(`at commit ${"c".repeat(12)}`);
    await tab.click("Create local branch");
    // The request is the one that it always was.
    expect(await tab.read("moving.effects")).toEqual([["d1", "subject"]]);
    await tab.read("moving.dispose()");
    expect(tab.problems).toEqual([]);
  } finally {
    for (const action of cleanup.reverse()) await action();
  }
}, 90_000);
