/**
 * A host on another computer.
 *
 * All that this needs is a command that runs a program there and passes bytes both ways. `ssh` is one,
 * and `smthrs environment exec` is another, which also reaches a Smithers Cloud workspace. The same host
 * program runs there. Each connection to a port here becomes one such command, so a client only sees an
 * address on this computer, no port opens on the other one, and a cut line is a cut socket, which every
 * client knows how to mend.
 */
import type { Subprocess, TCPSocketListener } from "bun"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { childEnv } from "./agents/child.ts"
import type { Op } from "./ops.ts"
import { packed } from "./place.ts"
import { fields, text } from "./schema.ts"
import { type Json, Refusal } from "./wire.ts"

type Way = "ssh" | "environment"
export type Place = { name: string; by: Way; /** The machine is only for Smithers, as a cloud workspace is. */ own: boolean }
type Open = { url: string; token: string; close(): void }

/** Runs one line of shell there. A name never starts with a dash, so it cannot be an option. */
const reach = (p: Place, line: string): string[] => p.by === "ssh" ? ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", p.name, line] : ["smthrs", "environment", "exec", p.name, "--", "sh", "-c", line]
const NAME = /^[A-Za-z0-9_][\w.@:-]{0,200}$/

/** Starts the host in a session of its own, so that it stays when the line ends, and prints where it listens. */
const start = (folder: string, own: boolean): string => `d="$HOME/.local/share/smithers/${folder}"; s="$d/start.$$"; umask 077
if command -v setsid >/dev/null; then set -- setsid; else set -- nohup; fi
"$@" "$d/smithers-host"${own ? " --cloud" : ""} </dev/null >"$s" 2>>"$d/host.log" &
i=0; while [ $i -lt 200 ] && ! [ -s "$s" ]; do sleep 0.1; i=$((i+1)); done
cat "$s"; rm -f "$s"`

/** Writes to sockets that may be slow. Nothing piles up here: the writer waits. */
class Room {
  readonly #waiting = new Map<object, () => void>()
  free(socket: object): void { const go = this.#waiting.get(socket); this.#waiting.delete(socket); go?.() }
  /** False when the socket is gone. */
  async write(socket: { write(b: Uint8Array): number }, bytes: Uint8Array): Promise<boolean> {
    for (;;) { const n = socket.write(bytes); if (n < 0) return false; if (n === bytes.length) return true; bytes = bytes.subarray(n); await new Promise<void>((ok) => { this.#waiting.set(socket, ok) }) }
  }
}

export class Elsewhere {
  readonly #open = new Map<string, Promise<Open>>()
  readonly #file: string
  /** `programs` holds one folder for each kind of computer, such as linux-x64, with the host program in it. */
  constructor(readonly o: { data: string; version: string; programs: string; log: (text: string) => void }) { this.#file = join(o.data, "elsewhere.json") }

  places(): Place[] { try { return JSON.parse(readFileSync(this.#file, "utf8")) as Place[] } catch { return [] } }
  #keep(list: Place[]): void { writeFileSync(`${this.#file}.new`, JSON.stringify(list), { mode: 0o600 }); renameSync(`${this.#file}.new`, this.#file) }

  /** The address and the token of the host there. It is installed and started when it has to be. */
  open(p: Place): Promise<Open> {
    if (!NAME.test(p.name)) throw new Refusal("args", "That is not the name of a computer.")
    let o = this.#open.get(p.name)
    if (!o) {
      this.#open.set(p.name, o = this.#connect(p)); o.catch(() => this.#open.delete(p.name))
      void o.then(() => this.#keep([p, ...this.places().filter((x) => x.name !== p.name)]), () => {})
    }
    return o
  }
  forget(name: string): void { void this.#open.get(name)?.then((o) => o.close(), () => {}); this.#open.delete(name); this.#keep(this.places().filter((p) => p.name !== name)) }
  close(): void { for (const o of this.#open.values()) void o.then((x) => x.close(), () => {}); this.#open.clear() }

  async #run(p: Place, line: string, input?: ReadableStream | Blob): Promise<string> {
    const c = Bun.spawn(reach(p, line), { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe", env: childEnv() }), timer = setTimeout(() => c.kill(), 180_000)
    const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited])
    clearTimeout(timer)
    if (code !== 0) throw new Refusal("elsewhere", `${p.name}: ${err.trim().split("\n").at(-1)?.slice(0, 300) || `the command ended with code ${code}`}`)
    return out
  }
  async #connect(p: Place): Promise<Open> {
    const kind = await this.#run(p, "uname -sm"), [system, machine] = kind.trim().toLowerCase().split(/\s+/), own = `${process.platform}-${process.arch}`
    const there = `${system}-${machine === "x86_64" ? "x64" : machine === "aarch64" ? "arm64" : machine}`
    const from = existsSync(join(this.o.programs, there, "smithers-host")) ? join(this.o.programs, there) : packed && there === own ? dirname(process.execPath) : undefined
    if (!from) throw new Refusal("missing", `This app has no program for ${there}, which is what ${p.name} is.`)
    const folder = `host-${Bun.hash(await Bun.file(join(from, "smithers-host")).bytes()).toString(36)}`, at = `$HOME/.local/share/smithers/${folder}`
    if ((await this.#run(p, `test -x "${at}/smithers-host" && echo yes || echo no`)).trim() !== "yes") {
      this.o.log(`sending the host to ${p.name}`)
      const parts = ["smithers-host", "web", "plugins"].filter((x) => existsSync(join(from, x))), pack = Bun.spawn(["tar", "-czf", "-", "-C", from, ...parts], { stdout: "pipe", stderr: "ignore", env: { ...childEnv(), COPYFILE_DISABLE: "1" } })
      // A copy that was cut stays under another name, so half a program never runs.
      await this.#run(p, `umask 077; rm -rf "${at}.part"; mkdir -p "${at}.part" && tar -xzf - -C "${at}.part" && rm -rf "${at}" && mv "${at}.part" "${at}"`, pack.stdout)
    }
    let up = await this.#start(p, folder)
    if (up.already && up.version !== this.o.version) { await this.#run(p, `kill ${up.pid} 2>/dev/null; i=0; while kill -0 ${up.pid} 2>/dev/null && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; true`); up = await this.#start(p, folder) }
    const token = (await this.#run(p, `cat '${up.data.replaceAll("'", `'\\''`)}/token'`)).trim(), port = Number(new URL(up.url).port)
    return { ...this.#listen(p, `"${at}/smithers-host" --pipe ${port}`), token }
  }
  async #start(p: Place, folder: string): Promise<{ url: string; data: string; already?: boolean; version?: string; pid: number }> {
    const said = await this.#run(p, start(folder, p.own))
    try { const up = JSON.parse(said); if (!Number.isSafeInteger(up.pid)) throw new Error("no pid"); return up } catch { throw new Refusal("elsewhere", `The host on ${p.name} did not start. Its log is ~/.local/share/smithers/${folder}/host.log.`) }
  }

  /** A port on this computer. What comes in goes to a command that ends at the host there. */
  #listen(p: Place, line: string): Omit<Open, "token"> {
    type Data = { child: Subprocess<"pipe", "pipe", "pipe"> }
    const children = new Set<Data["child"]>(), room = new Room()
    const server: TCPSocketListener<Data> = Bun.listen<Data>({
      hostname: "127.0.0.1", port: 0, socket: {
        open: (socket) => {
          const child = Bun.spawn(reach(p, line), { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: childEnv() })
          socket.data = { child }; children.add(child)
          void child.exited.then(() => { children.delete(child) })
          void (async () => { for await (const chunk of child.stdout) if (!await room.write(socket, chunk)) return })().catch(() => {}).finally(() => socket.end())
          void new Response(child.stderr).text().then((s) => { if (s.trim()) this.o.log(`${p.name}: ${s.trim().split("\n").at(-1)!.slice(0, 200)}`) })
        },
        data: (socket, chunk) => { socket.data.child.stdin.write(chunk); void socket.data.child.stdin.flush() },
        drain: (socket) => room.free(socket), error() {},
        // The other end closes by itself when its input ends. A line that hangs is cut.
        close: (socket) => { room.free(socket); const { child } = socket.data; try { void child.stdin.end() } catch { /* It ended first. */ } setTimeout(() => child.kill(), 2_000).unref() }
      }
    })
    return { url: `http://127.0.0.1:${server.port}`, close: () => { server.stop(true); for (const c of children) c.kill() } }
  }

  ops(): Op[] {
    const name = text("The computer: a name that ssh knows, or a saved Smithers environment.")
    return [
      { name: "elsewhere", title: "Show other computers", who: ["person"], reads: true, args: fields({}), about: "The computers where Smithers was opened before.", run: () => this.places() as unknown as Json },
      {
        name: "elsewhere.open", title: "Open on another computer", who: ["person"], about: "Runs Smithers on another computer or in a Smithers Cloud workspace. Work there goes on when this computer sleeps.",
        args: fields({ name, by: text("How to reach it.", { enum: ["ssh", "environment"] }), own: { type: "boolean", description: "True when the machine is only for Smithers, as a cloud workspace is. Then its commands need no fence." } }, ["name"]),
        run: async (a) => { const old = this.places().find((p) => p.name === a.name), o = await this.open({ name: a.name, by: a.by ?? old?.by ?? "ssh", own: a.own ?? old?.own ?? false }); return { name: a.name, url: o.url, token: o.token } }
      },
      { name: "elsewhere.forget", title: "Forget another computer", who: ["person"], about: "Removes a computer from the list. Work there goes on.", args: fields({ name }, ["name"]), run: (a) => { this.forget(a.name); return null } }
    ]
  }
}

/** The other end: copies standard input and output to the port of the host on this computer. */
export async function pipe(port: number): Promise<void> {
  const room = new Room(), out = Bun.stdout.writer()
  const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
    data: async (s, chunk) => { out.write(chunk); const n = out.flush(); if (n instanceof Promise) { s.pause(); await n; s.resume() } },
    drain: (s) => room.free(s), close: () => process.exit(0), error: () => process.exit(1)
  } })
  for await (const chunk of Bun.stdin.stream()) if (!await room.write(socket, chunk)) return
  socket.end()
}
