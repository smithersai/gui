/** The words about the commit that a new branch starts from. The rules are in protocol/BASE.md. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { branchStart } from "../diff.mjs";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const moved = "Your repository has moved to another commit";
const told = "The last approval created no branch";

test("a known move names both commits and never makes an approval look harmless", () => {
  // `host_lost` is what a crash leaves behind, and the host still counts the notice that it kept.
  for (const problem of [null, undefined, "host_lost", "unsupported", "base_diverged", "a_newer_code", "base_unconfirmed"]) {
    const start = branchStart(BASE, HEAD, problem);
    const text = start.lines.join(" ");
    expect(start).toMatchObject({ moved: true, title: moved });
    expect(text).toContain(`still starts from commit ${"a".repeat(12)}. Studio last saw your repository at commit ${"b".repeat(12)}`);
    expect(text).toContain(`does not contain commit ${"a".repeat(12)}, no approval creates the branch`);
    expect(text).toMatch(/this approval can create/i);
    expect(text).not.toMatch(/creates nothing|will not create|the first approval/i);
    // Only a refusal that the host reported may be named as one.
    expect(text.includes(told)).toBe(problem === "base_unconfirmed");
  }
});

test("without a known move the source is named and the current commit is not claimed", () => {
  for (const problem of [null, "base_unconfirmed"]) {
    const same = branchStart(BASE, BASE, problem);
    expect(same).toMatchObject({ moved: false, title: `The branch starts from commit ${"a".repeat(12)}` });
    expect(same.lines.join(" ")).toContain("Studio last saw your repository at this commit and looks again when you approve.");
    for (const none of [undefined, null, "", "0".repeat(40)]) {
      const unknown = branchStart(BASE, none, problem);
      expect(unknown).toMatchObject({ moved: false, title: same.title });
      expect(unknown.lines.join(" ")).toContain("Studio does not know which commit your repository is at");
    }
  }
});

test("the Mac app says exactly the same", () => {
  const native = readFileSync(new URL("../../crates/ui/src/review.rs", import.meta.url), "utf8");
  const cases = [
    branchStart(BASE, HEAD, null), branchStart(BASE, HEAD, "base_unconfirmed"),
    branchStart(BASE, BASE, null), branchStart(BASE, undefined, null),
  ];
  for (const { title, lines } of cases) {
    for (const words of [title, ...lines]) {
      // Rust has the names of the two commits where this page has the commits.
      const source = words.replaceAll("a".repeat(12), "{base}").replaceAll("b".repeat(12), "{head}");
      expect(native).toContain(JSON.stringify(source));
    }
  }
  const page = readFileSync(new URL("../review.mjs", import.meta.url), "utf8");
  for (const label of ["Create local branch", "Exact base"]) {
    expect(native).toContain(JSON.stringify(label));
    expect(page).toContain(JSON.stringify(label));
  }
});
