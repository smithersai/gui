/** Serves the side-by-side demo: `DIST=dist REC=recordings node demo.mjs`, then open the address it prints. */
import { serve } from "./bench/lib.mjs";

console.log(`${(await serve()).url}demo.html`);
