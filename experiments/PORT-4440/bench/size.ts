/** Bytes a page carries, for one brand and for a page that shows many. */
import { gzipSync } from "node:zlib";
import { workflowUiStyles } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { staticBrandSheet } from "../src/staticPalette.ts";

const stock = gzipSync(workflowUiStyles).length;
const extra = (css: string) => `${css.length} bytes, +${gzipSync(`${workflowUiStyles}\n${css}`).length - stock} gzipped`;
console.log(`stock sheet ${workflowUiStyles.length} bytes, ${stock} gzipped`);
for (const count of [1, 20, 200]) {
  const brands = Array.from({ length: count }, (_, i) => `#${((i * 7919 + 0x3366ff) & 0xffffff).toString(16).padStart(6, "0")}`);
  const literal = brands.map((brand, i) => staticBrandSheet({ brand }, count === 1 ? ":root:root" : `[data-tenant='${i}']`)).join("\n");
  const live = `${brandSheet()}\n${brands.map((b, i) => `[data-tenant='${i}'] { --seed-brand:${b}; }`).join("\n")}`;
  console.log(`${String(count).padStart(3)} brands  static ${extra(literal)}  |  live ${extra(live)}`);
}
