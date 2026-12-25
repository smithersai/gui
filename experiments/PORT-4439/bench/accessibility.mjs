/** Two things the sheet does to people today, whichever way it is delivered: focus under forced colours, and label contrast. */
import { chromium, document_, fixtures } from "./lib.mjs";

const { fullSheet } = await fixtures();
const browser = await chromium.launch();
const steady = "*{transition:none!important;caret-color:transparent!important}";
const controls = {
  button: "<button class=\"sui-button sui-button-default\">Launch</button>",
  input: "<input class=\"sui-input\" value=\"x\">",
  "clickable card": "<div class=\"sui-card\" role=\"button\" tabindex=\"0\">Card</div>",
  "directory link": "<a class=\"sui-dir-link\" href=\"#x\">src</a>",
};

for (const forcedColors of ["none", "active"]) for (const [name, html] of Object.entries(controls)) {
  const page = await browser.newPage({ viewport: { width: 300, height: 120 }, forcedColors });
  await page.setContent(document_(`<style>${fullSheet}${steady}</style>`, `<div style="padding:20px">${html}</div>`, "data-theme=\"light\""));
  const before = await page.screenshot();
  await page.keyboard.press("Tab");
  const same = before.equals(await page.screenshot());
  console.log(`forced colours ${forcedColors.padEnd(6)}  ${name.padEnd(14)}  keyboard focus ${same ? "changes no pixel" : "shows"}`);
  await page.close();
}

const page = await browser.newPage();
const labels = ["low", "medium", "high", "critical"].map((level) => `<div style="background:var(--surface)"><span class="sui-approval-risk" data-level="${level}">${level}</span></div>`).join("");
for (const theme of ["light", "dark"]) {
  await page.setContent(document_(`<style>${fullSheet}</style>`, labels, `data-theme="${theme}"`));
  const ratios = await page.evaluate(() => {
    const context = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    /** The colour the browser gets by painting these over each other. */
    const paint = (...colours) => {
      for (const colour of ["#fff", ...colours]) { context.fillStyle = colour; context.fillRect(0, 0, 1, 1); }
      return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
    };
    const luminance = (rgb) => {
      const [red, green, blue] = rgb.map((value) => value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    return Array.from(document.querySelectorAll(".sui-approval-risk"), (label) => {
      const [behind, fill, text] = [getComputedStyle(label.parentElement).backgroundColor, getComputedStyle(label).backgroundColor, getComputedStyle(label).color];
      const [light, dark] = [luminance(paint(behind, fill)), luminance(paint(behind, fill, text))].sort((a, b) => b - a);
      return `${label.dataset.level} ${((light + 0.05) / (dark + 0.05)).toFixed(2)}`;
    });
  });
  console.log(`approval risk label contrast, ${theme}: ${ratios.join(", ")} (4.5 is the WCAG AA minimum)`);
}
await browser.close();
