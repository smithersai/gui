/** Loads the fixtures from a checkout's real sources, and small helpers the browser scripts share. */
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const ui = resolve(process.env.PORT4439_UI ?? here("../../../web/packages/smithers/ui"));
const deps = process.env.PORT4439_DEPS;
const out = process.env.PORT4439_BUILD;
if (!deps || !out) throw new Error("Set PORT4439_DEPS and PORT4439_BUILD (see README.md)");

export const { chromium } = createRequire(import.meta.url)("playwright");

/** Bundles one fixture. `@port4439/ui/*` is the checkout's @smthrs/ui source. */
export const bundle = async (entry, name, options = {}) => {
  const { build } = createRequire(`${resolve(deps)}/package.json`)("esbuild");
  const result = await build({
    entryPoints: [here(entry)], bundle: true, write: false, target: "es2022", jsx: "automatic", minify: true, logLevel: "error",
    define: { "process.env.NODE_ENV": "\"production\"" }, nodePaths: [`${resolve(deps)}/node_modules`],
    alias: { "@smthrs/ui-css": `${ui}/ui-css/src/index.ts`, "@smthrs/ui-styleguide": `${ui}/ui-styleguide/src/index.ts`, "@port4439/ui": `${ui}/src` },
    format: "iife", platform: "browser", ...options,
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(`${out}/${name}`, result.outputFiles[0].text);
  return result.outputFiles[0].text;
};

/** The server-rendered pages, the generated views and the sheets. */
export const fixtures = async () => {
  await bundle("../fixtures/pages.tsx", "pages.cjs", { format: "cjs", platform: "node" });
  return createRequire(import.meta.url)(resolve(out, "pages.cjs"));
};

/** Serves `routes[path]()`, each answering `{ type, body, headers }`. */
export const serve = async (routes) => {
  const server = createServer((request, response) => {
    const answer = routes[request.url.split("?")[0]]?.(new URL(request.url, "http://x"));
    if (answer === undefined) return response.writeHead(404).end();
    response.writeHead(200, { "content-type": answer.type, ...answer.headers }).end(answer.body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
};

export const document_ = (head, body, attributes = "") =>
  `<!doctype html><html lang="en" ${attributes}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>PORT-4439</title>${head}</head><body>${body}</body></html>`;

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
/** Median and quartiles, to a tenth. */
export const spread = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (value) => Math.round(value * 10) / 10;
  return { p25: round(quantile(sorted, 0.25)), p50: round(quantile(sorted, 0.5)), p75: round(quantile(sorted, 0.75)), n: sorted.length };
};
export const load = () => loadavg().map((value) => value.toFixed(2)).join(" ");
