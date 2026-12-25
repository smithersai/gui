/**
 * Bundles the page and the frame runtimes.
 *
 *   GUI_WEB=path/to/smithersai/gui/web VIEWS=path/to/smithers/packages/smithers/ui/views \
 *     node build.mjs OUT_DIR
 *
 * `@smthrs/views` is the one workspace package that lives only in
 * smithersai/smithers. npm packages resolve from NODE_MODULES (see README).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(process.env.GUI_WEB ?? join(here, "../../web"));
const ui = join(web, "packages/smithers/ui");
const views = resolve(process.env.VIEWS ?? join(web, "../../smithers/packages/smithers/ui/views"));
const modules = resolve(process.env.NODE_MODULES ?? join(here, "node_modules"));
const { build } = createRequire(join(modules, "x.js"))("esbuild");
const out = resolve(process.argv[2] ?? join(here, "dist"));

const common = {
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  logLevel: "warning",
  legalComments: "none",
  charset: "utf8",
  nodePaths: [modules],
  alias: {
    // One React, even where the workspace has its own installed.
    react: join(modules, "react"),
    "react-dom": join(modules, "react-dom"),
    "@smthrs/ui-css": join(ui, "ui-css/src/index.ts"),
    "@smthrs/ui-styleguide": join(ui, "ui-styleguide/src/index.ts"),
    "@smthrs/views": join(views, "src/index.ts"),
    "@smthrs/ui": join(ui, "src/index.ts"),
    "@smthrs/terminal-frame": join(ui, "terminal-frame/src/index.ts"),
    "@terminal-frame/src/frame": join(ui, "terminal-frame/src/frame.ts"),
    "@terminal-frame/src/protocol": join(ui, "terminal-frame/src/protocol.ts"),
  },
};
const text = (result) => result.outputFiles[0].text;
/** The same flags as the package's scripts/build-runtime.mjs. */
const runtime = async (entry, define = {}) =>
  text(await build({ ...common, entryPoints: [join(here, entry)], target: "es2022", minify: true, define: { "process.env.NODE_ENV": '"production"', ...define } }));

/** Each breaks one thing on purpose; test/ must catch every one. */
export const broken = {
  "broken-utf8": { BREAK: '"utf8"' },
  "broken-escape": { BREAK: '"escape"' },
  "broken-wrap": { BREAK: '"wrap"' },
  "broken-lost-line": { BREAK: '"lost-line"' },
};

await mkdir(out, { recursive: true });
const ledger = await runtime("ledger/runtime.ts", { BREAK: '""' });
const plus = await runtime("xterm-plus/runtime.ts", { SCROLLBACK: process.env.SCROLLBACK ?? "1000000" });
const variants = {};
for (const [name, define] of Object.entries(broken)) variants[name] = await runtime("ledger/runtime.ts", define);
const page = text(await build({
  ...common,
  entryPoints: [join(here, "host/host.tsx")],
  target: "es2022",
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
    LEDGER_RUNTIME: JSON.stringify(ledger),
    XTERM_PLUS_RUNTIME: JSON.stringify(plus),
    BROKEN_RUNTIMES: JSON.stringify(variants),
  },
}));
await writeFile(join(out, "host.js"), page);
// The engine alone, for the differential tests under Node.
for (const [name, define] of [["engine", { BREAK: '""' }], ...Object.entries(broken)]) {
  await writeFile(join(out, `${name}.mjs`), text(await build({ ...common, format: "esm", platform: "neutral", entryPoints: [join(here, "ledger/engine.ts")], target: "es2022", define })));
}
for (const name of ["index.html", "demo.html"]) await writeFile(join(out, name), await readFile(join(here, "host", name)));
const today = (await import(join(ui, "terminal-frame/src/runtime.generated.ts")).catch(() => undefined))?.terminalFrameRuntime
  ?? JSON.parse((await readFile(join(ui, "terminal-frame/src/runtime.generated.ts"), "utf8")).match(/string = (".*");\s*$/s)[1]);
const size = (code) => ({ bytes: Buffer.byteLength(code), gzip: gzipSync(code).length });
const sizes = { today: size(today), "xterm-plus": size(plus), ledger: size(ledger) };
await writeFile(join(out, "sizes.json"), JSON.stringify(sizes, null, 2));
console.log(JSON.stringify(sizes));
