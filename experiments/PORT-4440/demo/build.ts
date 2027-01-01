/**
 * Writes a self-contained page: the same UI and the same brand colour through
 * the documented override and through the live sheet, side by side.
 *
 *   node demo/build.ts /path/to/demo.html
 */
import { writeFileSync } from "node:fs";
import { workflowUiStyles } from "../../../web/packages/smithers/ui/ui-styleguide/src/index.ts";
import { brandSheet } from "../src/brandSheet.ts";
import { galleryHtml } from "../verify/gallery.ts";
import { AUDITED, PAINTS } from "../verify/pairs.ts";

const out = process.argv[2];
if (out === undefined) throw new Error("usage: node demo/build.ts /path/to/demo.html");

const frame = (css: string) =>
  `<!doctype html><html lang="en"><head><style>${workflowUiStyles}</style><style>${css}</style></head><body>${galleryHtml}</body></html>`;
const attribute = (html: string) => html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
// The meter reads computed colours, so the two translucent topbar grounds stay out of it.
const pairs = AUDITED.filter((p) => !p.on.startsWith("glass")).map((p) => [PAINTS[p.text], PAINTS[p.on]]);

writeFileSync(out, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>One brand colour, two sheets</title><style>
body{margin:0;font:14px/1.5 system-ui,sans-serif;background:#f4f4f4;color:#1c1c1c;display:grid;grid-template-rows:auto 1fr;height:100vh}
form{display:flex;flex-wrap:wrap;gap:10px 22px;align-items:center;padding:12px 16px;background:#fff;border-bottom:1px solid #ccc}
label{display:flex;gap:8px;align-items:center}main{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:12px;min-height:0}
figure{margin:0;display:grid;grid-template-rows:auto 1fr;min-height:0}figcaption{padding:0 2px 6px;display:flex;justify-content:space-between;gap:12px}
iframe{width:100%;height:100%;border:1px solid #bbb;background:#fff}@media(max-width:900px){main{grid-template-columns:1fr;grid-auto-rows:640px}}
</style></head><body><form><label>Brand <input type="color" id="brand" value="#ff3366"></label>
<label>Mode <select id="mode"><option>light<option>dark</select></label>
<label>Reader's contrast <input type="range" id="contrast" min="4.5" max="12" step=".5" value="4.5"><output id="ratio"></output></label></form>
<main><figure><figcaption><b>--brand override</b><span id="m-stock"></span></figcaption><iframe id="stock" title="Documented override" srcdoc="${
  attribute(frame(":root:root:root { --brand:var(--house-accent); }"))
}"></iframe></figure>
<figure><figcaption><b>Live sheet</b><span id="m-live"></span></figcaption><iframe id="live" title="Live sheet" srcdoc="${
  attribute(frame(brandSheet({ brand: "var(--house-accent)" })))
}"></iframe></figure></main>
<script>
const pairs=${JSON.stringify(pairs)}, $=id=>document.getElementById(id);
const luma=c=>[.2126,.7152,.0722].reduce((n,w,i)=>n+w*(c[i]<=.04045?c[i]/12.92:((c[i]+.055)/1.055)**2.4),0);
function meter(doc){const probe=doc.body.appendChild(doc.createElement("i"));const read=v=>{probe.style.color="color(from "+v+" srgb r g b)";
return getComputedStyle(probe).color.match(/-?[\\d.]+(e-?\\d+)?/g).slice(0,3).map(Number)};
const r=pairs.map(([a,b])=>{const x=luma(read(a)),y=luma(read(b));return(Math.max(x,y)+.05)/(Math.min(x,y)+.05)});probe.remove();return r}
function update(){const want=+$("contrast").value;$("ratio").value=want+":1";for(const id of ["stock","live"]){const doc=$(id).contentDocument;if(!doc?.body)continue;
const root=doc.documentElement;root.dataset.theme=$("mode").value;root.style.setProperty("--house-accent",$("brand").value);root.style.setProperty("--contrast",want);
const r=meter(doc);$("m-"+id).textContent=r.filter(x=>x<want).length+" of "+r.length+" pairs under "+want+":1, worst "+Math.min(...r).toFixed(2)}}
for(const f of document.querySelectorAll("iframe"))f.addEventListener("load",update);document.querySelector("form").addEventListener("input",update);update();
</script></body></html>`);
console.log(`wrote ${out}`);
