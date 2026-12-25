/** Builds the demo page into `dist/`, and lists the fixtures beside it for the page's file menu. */
import { readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtures = join(root, "dist/fixtures");
writeFileSync(join(fixtures, "files.json"), JSON.stringify(readdirSync(fixtures).filter((name) => !name.endsWith(".json"))));
// Rolldown warns once per third-party file whose module directive it drops.
const quiet = (warning, log) => { if (warning.code !== "MODULE_LEVEL_DIRECTIVE") log(warning); };
await build({ configFile: join(root, "demo/vite.config.mjs"), logLevel: "warn", build: { rollupOptions: { onwarn: quiet } } });
