/** Writes the run report three ways, to open side by side: they look the same and differ in size. */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { document_, fixtures } from "./lib.mjs";

const { pages, fullSheet, reportSheet, exactSheet } = await fixtures();
for (const [name, css] of Object.entries({ today: fullSheet, fragments: reportSheet, exact: exactSheet(pages.short) })) {
  const path = resolve(process.env.PORT4439_BUILD, `${name}.html`), html = document_(`<style>${css}</style>`, pages.short);
  writeFileSync(path, html);
  console.log(`${path}  ${html.length} characters`);
}
