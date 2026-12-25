/**
 * Builds a throwaway workspace that runs this experiment against the real packages:
 *
 *   node scripts/lab.mjs --gui <gui checkout> --smithers <smithers archive .tar.gz> --out <new directory>
 *
 * It copies `web/packages/smithers/ui` from the checkout, takes `@smthrs/views` (a private dependency of
 * `@smthrs/ui` that lives in smithers) and the fixtures from the archive, and installs the published dependencies
 * at the versions the packages pin. Nothing in the checkout is touched, and an existing output is refused.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { gui: { type: "string" }, smithers: { type: "string" }, out: { type: "string" } } });
if (!values.gui || !values.smithers || !values.out) throw new Error("Pass --gui, --smithers and --out");
const out = resolve(values.out);
if (existsSync(join(out, "package.json"))) throw new Error(`${out} already holds a lab`);
const here = dirname(dirname(fileURLToPath(import.meta.url)));
const archive = resolve(values.smithers);

/** Real files of gui and of smithers, by what each is for. */
const GUI_FIXTURES = {
  "web/workbench/src/test/chatApi.ts": "1,922 lines; 100 KB",
  "SmithersModels.swift": "5,044 lines; 176 KB",
};
const FIXTURES = {
  "packages/smithers/build/build-cli/src/internal/PackageRunner.ts": "7,731 lines; 375 KB, inside the app's 512 KiB limit",
  "packages/smithers/src/internal/backend/ProductApi.ts": "7,791 lines of generated TypeScript",
  "apps/vibelang/verify/extended_mutations.py": "6,105 lines of Python with long strings",
  "pnpm-lock.yaml": "1.4 MB; the app refuses it today",
  "CHANGELOG.md": "4.9 MB; the app refuses it today",
  "apps/vibelang/src/history/seed/vibelang.vibe": "one line of 3.2 MB",
  "packages/smithers/ui/repo-view/src/RepoView.tsx": "an ordinary file, for the common case",
};

mkdirSync(join(out, "packages"), { recursive: true });
mkdirSync(join(out, "archive"));
cpSync(join(resolve(values.gui), "web/packages/smithers/ui"), join(out, "packages/ui"), { recursive: true });
const top = basename(archive).replace(/\.tar\.gz$/, "");
execFileSync("tar", ["-xzf", archive, "-C", join(out, "archive"), "--strip-components=1", `${top}/packages/smithers/ui/views`, ...Object.keys(FIXTURES).map((path) => `${top}/${path}`)]);
cpSync(join(out, "archive/packages/smithers/ui/views"), join(out, "packages/views"), { recursive: true });
cpSync(here, join(out, "experiment"), { recursive: true });

const fixtures = join(out, "experiment/dist/fixtures");
mkdirSync(fixtures, { recursive: true });
for (const path of Object.keys(FIXTURES)) cpSync(join(out, "archive", path), join(fixtures, basename(path)));
for (const path of Object.keys(GUI_FIXTURES)) cpSync(join(resolve(values.gui), path), join(fixtures, basename(path)));
const listing = execFileSync("tar", ["-tzf", archive], { maxBuffer: 1 << 28, encoding: "utf8" });
const paths = listing.split("\n").filter((path) => path !== "" && !path.endsWith("/")).map((path) => path.slice(top.length + 1));
writeFileSync(join(fixtures, "tree.json"), JSON.stringify(paths));

const json = (path, edit) => {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  edit(manifest);
  writeFileSync(path, JSON.stringify(manifest, null, 2));
};
const members = ["packages/ui", "packages/ui/ui-css", "packages/ui/ui-styleguide", "packages/ui/repo-view", "packages/views"];
// The packages' own test tools name workspace members the lab doesn't have.
for (const member of members) json(join(out, member, "package.json"), (manifest) => { delete manifest.devDependencies; delete manifest.scripts; });
writeFileSync(join(out, "package.json"), JSON.stringify({ name: "port-4437-lab", private: true }, null, 2));
writeFileSync(join(out, "pnpm-workspace.yaml"), `packages:\n${[...members, "experiment"].map((member) => `  - ${member}\n`).join("")}`);
execFileSync("pnpm", ["install", "--ignore-scripts", "--config.strict-peer-dependencies=false"], { cwd: out, stdio: "inherit" });
execFileSync("node", [join(out, "experiment/scripts/build.mjs")], { stdio: "inherit" });
console.log(`Lab ready. Next: node ${join(out, "experiment/scripts/serve.mjs")}`);
