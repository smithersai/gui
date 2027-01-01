/** Serves `dist/` on localhost: `node scripts/serve.mjs [port]`. */
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };

export const serve = (port = 0, root = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist")) =>
  new Promise((resolve) => {
    const server = createServer(async (request, response) => {
      const asked = normalize(decodeURIComponent(new URL(request.url, "http://localhost").pathname));
      const path = asked === "/" ? "/index.html" : asked;
      try {
        const body = await readFile(join(root, path));
        response.writeHead(200, { "content-type": `${TYPES[extname(path)] ?? "text/plain"}; charset=utf-8` }).end(body);
      } catch {
        response.writeHead(404).end();
      }
    });
    server.listen(port, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() }));
  });

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log((await serve(Number(process.argv[2] ?? 4437))).url);
