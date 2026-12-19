// What a page that shows a repository loads first. A consumer's bundler splits at dynamic imports, so the views'
// initial graph carries React and Shiki's engine, while the Milkdown editor, Shiki's grammars and themes, and the
// VibeLang grammar load only when a view needs them. The bundle runs in a fresh Bun process: an in-process
// `Bun.build` shares the test runner's file cache and reads crossed content (see @smthrs/ui's barrel-weight test).
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Bun can move startup code into shared chunks. Follow static edges once,
// including re-exports, without charging lazy imports to the initial load.
function initialBundle(chunks: ReadonlyMap<string, string>): string {
  const scanner = new Bun.Transpiler({ loader: "js" });
  const pending = new Set(["entry.js"]);
  const sources: string[] = [];
  for (const name of pending) {
    const source = chunks.get(name);
    if (source === undefined) throw new Error(`Missing startup chunk: ${name}`);
    sources.push(source);
    for (const edge of scanner.scanImports(source)) {
      if (edge.kind === "import-statement" && edge.path.startsWith(".")) {
        pending.add(join(dirname(name), edge.path));
      }
    }
  }
  return sources.join("\n");
}

test("startup follows shared imports once and stops at dynamic boundaries", () => {
  const chunks = new Map([
    ["entry.js", 'import "./shared.js"; import("./editor.js");'],
    ["shared.js", 'export * from "./other.js";'],
    ["other.js", 'import "./shared.js";'],
    ["editor.js", 'import "./grammar.js";'],
  ]);
  expect(initialBundle(chunks)).toBe([...chunks.values()].slice(0, 3).join("\n"));
  chunks.delete("shared.js");
  expect(() => initialBundle(chunks)).toThrow("Missing startup chunk: shared.js");
});

test("the repository view's entry chunk leaves Milkdown and every grammar to later chunks", () => {
  const dir = mkdtempSync(join(tmpdir(), "smithers-repo-view-bundle-"));
  try {
    const packageRoot = resolve(import.meta.dir, "..");
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      `import { RepoView } from ${JSON.stringify(join(packageRoot, "src/index.ts"))};\n` +
        "(globalThis as Record<string, unknown>).__view = RepoView;\n",
    );
    const built = Bun.spawnSync({
      cmd: [process.execPath, "build", "--target=browser", "--splitting", "--outdir", join(dir, "out"), entry],
      cwd: packageRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(built.exitCode === 0 ? "built" : built.stderr.toString()).toBe("built");
    const out = join(dir, "out");
    const files = new Map(readdirSync(out).map((name) => [name, readFileSync(join(out, name), "utf8")] as const));
    const chunks = [...files.values()];
    const first = initialBundle(files);
    // Guard the module-path detector against a change in Bun's output format.
    expect(first).toContain("node_modules/react");
    expect({
      pierreDiffs: first.includes("node_modules/@pierre/diffs"),
      milkdown: first.includes("node_modules/@milkdown"),
      grammar: /"scopeName": ?"/.test(first),
      vibe: first.includes("source.vibe"),
      underThreeMegabytes: first.length < 3_000_000,
    }).toEqual({ pierreDiffs: false, milkdown: false, grammar: false, vibe: false, underThreeMegabytes: true });
    // And they are still there, one dynamic import away.
    expect(chunks.some((chunk) => chunk.includes("node_modules/@pierre/diffs"))).toBe(true);
    expect(chunks.some((chunk) => chunk.includes("node_modules/@milkdown/crepe"))).toBe(true);
    expect(chunks.some((chunk) => chunk.includes("source.vibe"))).toBe(true);
    expect(chunks.filter((chunk) => /"scopeName": ?"/.test(chunk)).length).toBeGreaterThan(100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
