/** bun demo/serve.ts [PORT]   Then open the printed address and search for FAIL. */
export const serve = async (port = 0) => {
  const at = (p: string) => new URL(p, import.meta.url).pathname
  const built = await Bun.build({ entrypoints: [at("demo.ts")], minify: true, target: "browser" })
  if (!built.success) throw new AggregateError(built.logs, "Demo did not build")
  const js = await built.outputs[0]!.text()
  const files: Record<string, () => Response> = {
    "/": () => new Response(Bun.file(at("index.html"))),
    "/demo.js": () => new Response(js, { headers: { "content-type": "text/javascript" } }),
    "/reel.wasm": () => new Response(Bun.file(at("../build/reel.wasm")), { headers: { "content-type": "application/wasm" } }),
  }
  return Bun.serve({ port, hostname: "127.0.0.1", fetch: (r) => files[new URL(r.url).pathname]?.() ?? new Response("Not found", { status: 404 }) })
}
if (import.meta.main) console.log(`http://127.0.0.1:${(await serve(Number(process.argv[2] ?? 4313))).port}/`)
