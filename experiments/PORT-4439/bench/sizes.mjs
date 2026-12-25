/** How much of the sheet each page uses: bytes sent by each delivery, and what Chromium's own coverage says was matched. */
import { brotliCompressSync, gzipSync } from "node:zlib";
import { chromium, document_, fixtures, serve } from "./lib.mjs";

const { pages, generatedViews, fullSheet, presentationSheet, exactSheet } = await fixtures();
const size = (css) => `${css.length} raw, ${gzipSync(css, { level: 9 }).length} gzip, ${brotliCompressSync(css).length} brotli`;
console.log("full sheet      ", size(fullSheet));
console.log("view fragments  ", size(presentationSheet));

const markup = Object.fromEntries([...Object.entries(pages), ...generatedViews]);
const { origin, close } = await serve({
  "/page": (url) => ({ type: "text/html", body: document_("<link rel=stylesheet href=/ui.css>", markup[url.searchParams.get("name")]) }),
  "/ui.css": () => ({ type: "text/css", body: fullSheet }),
});
const browser = await chromium.launch();
for (const [name, html] of Object.entries(markup)) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.coverage.startCSSCoverage();
  await page.goto(`${origin}/page?name=${name}`);
  const entry = (await page.coverage.stopCSSCoverage()).find((sheet) => sheet.url.endsWith("/ui.css"));
  const matched = entry.ranges.reduce((sum, range) => sum + range.end - range.start, 0);
  console.log(name.padEnd(16), `html ${html.length}`, `| exact ${size(exactSheet(html))}`, `| matched by Chromium ${((100 * matched) / fullSheet.length).toFixed(1)}%`);
  await page.close();
}
await browser.close();
close();
