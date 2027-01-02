import { expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execute, prepare, readyToSend } from "../src/cloud-exec.ts"

// Every reply here is made up. These tests show what is sent and how replies are read, not that a hosted run works.

type Reply = () => Response | Promise<Response>
interface Call {
  readonly url: string
  readonly init: RequestInit
}
interface Options {
  readonly sandbox?: string
  readonly command?: string
  readonly token?: string
  readonly current?: () => boolean
  readonly signal?: AbortSignal
}

const SANDBOX = "sb-1a2b3c4d"
const TOKEN = "made-up-token"
const SOURCE = "export const words = `private 'words' $(id)`\n"
const FILES = [
  { path: "src/sum.ts", content: Buffer.from(SOURCE) },
  { path: "src/sum.test.ts", content: Buffer.from('import "./sum.ts"\n') },
]
const COMMAND = prepare(SANDBOX, FILES)
const MARKER = `studio-cloud-check ${SANDBOX} exited`
const JSON_HEADERS = { "content-type": "application/json" }
const LIMIT = 128 * 1024

const SESSION = { authenticated: true, user: { id: "u1", login: "someone" }, quota: null, authMode: "github" }
/** Only the fields that the check needs. */
const BOX = {
  id: SANDBOX,
  ownerId: "u1",
  kind: "empty",
  repo: null,
  branch: "scratch",
  isMain: false,
  parentSandboxId: null,
  status: "ready",
  headCommit: null,
  commits: [],
  lease: { driver: null, viewers: [] },
}
const session = () => Response.json(SESSION)
const box = () => Response.json({ sandbox: { ...BOX, ownerLogin: "someone", createdAt: 1, updatedAt: 1 } })
const done = (code = 0) => Response.json({ exitCode: code, output: `${MARKER} ${code}\n`, durationMs: 12 })
const GOOD: readonly Reply[] = [session, box, done]

/** Answers each call with the next reply and records it. Nothing reaches a network. */
async function run(replies: readonly Reply[], options: Options = {}) {
  const calls: Call[] = []
  const request = async (url: string, init: RequestInit): Promise<Response> => {
    const reply = replies[calls.length]
    calls.push({ url, init })
    if (reply === undefined) throw new Error("There is no reply for this call.")
    return reply()
  }
  const outcome = await execute(
    options.sandbox ?? SANDBOX,
    options.command ?? COMMAND,
    options.token ?? TOKEN,
    options.current ?? (() => true),
    options.signal ?? new AbortController().signal,
    request as unknown as typeof fetch,
  )
  return { outcome, calls }
}

test("checks the user and the sandbox, then sends the command once", async () => {
  const { outcome, calls } = await run([session, box, () => done(7)])
  expect(outcome).toEqual({ status: "exited", code: 7 })
  expect(calls.every(({ init }) => init.signal instanceof AbortSignal)).toBe(true)

  const headers = { accept: "application/json", authorization: `Bearer ${TOKEN}` }
  const fixed = { redirect: "error", keepalive: false }
  const target = `https://smithers.sh/api/sandboxes/${SANDBOX}`
  const sent: unknown = calls.map(({ url, init: { signal, ...init } }) => ({ url, ...init }))
  expect(sent).toStrictEqual([
    { url: "https://smithers.sh/api/session", method: "GET", headers, ...fixed },
    { url: target, method: "GET", headers, ...fixed },
    {
      url: `${target}/exec`,
      method: "POST",
      headers: { ...headers, ...JSON_HEADERS },
      body: JSON.stringify({ command: COMMAND, timeoutMs: 75_000 }),
      ...fixed,
    },
  ])
})

test("reports every ordinary exit code and no reserved one", async () => {
  for (let code = -1; code <= 256; code++) {
    const { outcome, calls } = await run([session, box, () => done(code)])
    expect(outcome).toEqual(code >= 0 && code < 124 ? { status: "exited", code } : { status: "unknown" })
    expect(calls).toHaveLength(3)
  }
})

test("refuses bad input before any request", async () => {
  const bad: Options[] = [
    ...["", " ", `${TOKEN}\n`, `${TOKEN}\r\nx-other: 1`].map((token) => ({ token })),
    ...["", "sb-1A2B3C4D", "sb-1a2b3c4", `${SANDBOX}5`, `${SANDBOX}/exec`, `${SANDBOX}\n`].map((sandbox) => ({ sandbox })),
    ...["echo hello", prepare("sb-00000000", FILES), COMMAND.padEnd(100_001)].map((command) => ({ command })),
    { signal: AbortSignal.abort() },
  ]
  for (const options of bad) {
    expect(await run(GOOD, options)).toEqual({ outcome: { status: "unavailable" }, calls: [] })
  }
  for (let code = 0; code < 256; code++) {
    const token = `a${String.fromCharCode(code)}b`
    const ready = code > 32 && code < 127
    const { calls } = await run([], { token })
    expect({ code, ready: readyToSend(token), calls: calls.length }).toEqual({ code, ready, calls: ready ? 1 : 0 })
  }
})

test("refuses settings that print the request, skip the TLS check or use a proxy", () => {
  // Only a child process gets the settings, so this environment stays as it is. Its request function is made up too.
  const script = `
    import { execute, prepare, readyToSend } from ${JSON.stringify(Bun.resolveSync("../src/cloud-exec.ts", import.meta.dir))}
    let calls = 0
    const request = async () => { calls += 1; throw new Error("made up") }
    const command = prepare("${SANDBOX}", [{ path: "a.test.ts", content: Buffer.from("") }])
    const outcome = await execute("${SANDBOX}", command, "token", () => true, new AbortController().signal, request)
    console.log(JSON.stringify({ ready: readyToSend("token"), outcome, calls }))
    process.exit()
  `
  const proxies = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()])
  const allowed: Record<string, string>[] = [
    {},
    { NODE_TLS_REJECT_UNAUTHORIZED: "1" },
    Object.fromEntries(proxies.map((name) => [name, ""])),
  ]
  const refused: Record<string, string>[] = [
    { BUN_CONFIG_VERBOSE_FETCH: "curl" },
    ...["0", "false"].map((value) => ({ NODE_TLS_REJECT_UNAUTHORIZED: value })),
    ...proxies.map((name) => ({ [name]: "made-up" })),
  ]
  for (const env of [...allowed, ...refused]) {
    const ready = allowed.includes(env)
    const child = Bun.spawnSync([process.execPath, "-e", script], { env })
    const result: unknown = JSON.parse(child.stdout.toString())
    expect({ env, result }).toEqual({
      env,
      result: { ready, outcome: { status: "unavailable" }, calls: ready ? 1 : 0 },
    })
  }
})

test("sends no source unless a GitHub user is signed in", async () => {
  const users = [null, {}, { id: "" }, { id: 1 }].map((user) => ({ ...SESSION, user }))
  const modes = ["dev", null, undefined].map((authMode) => ({ ...SESSION, authMode }))
  const flags = [false, "true", undefined].map((authenticated) => ({ ...SESSION, authenticated }))
  for (const body of [null, [], {}, { session: SESSION }, ...users, ...modes, ...flags]) {
    const { outcome, calls } = await run([() => Response.json(body), box, done])
    expect({ body, outcome, calls: calls.length }).toEqual({ body, outcome: { status: "unavailable" }, calls: 1 })
  }
})

test("sends no source to any other kind of sandbox", async () => {
  const changes: Record<string, unknown>[] = [
    ...Object.keys(BOX).map((key) => ({ [key]: undefined })),
    ...["creating", "running", "stopping", "stopped", "recovery-required"].map((status) => ({ status })),
    { id: "sb-00000000" },
    { ownerId: "u2" },
    { kind: "repo" },
    { repo: "some/repo" },
    { branch: "main" },
    { isMain: true },
    { parentSandboxId: "sb-00000000" },
    { headCommit: "abc123" },
    { commits: [{ id: "abc123" }] },
    { commits: null },
    { lease: { driver: null } },
    { lease: { driver: null, viewers: [{ id: "u2" }] } },
    { lease: { driver: { type: "human", id: "u2" }, viewers: [] } },
    { lease: { driver: { type: "agent", id: "u1" }, viewers: [] } },
  ]
  const envelopes: unknown[] = [null, [], BOX, { sandbox: null }, { sandbox: [BOX] }, { sandbox: BOX, other: 1 }]
  for (const body of [...envelopes, ...changes.map((change) => ({ sandbox: { ...BOX, ...change } }))]) {
    const { outcome, calls } = await run([session, () => Response.json(body), done])
    expect({ body, outcome, calls: calls.length }).toEqual({ body, outcome: { status: "unavailable" }, calls: 2 })
  }

  const lease = { driver: { type: "human", id: "u1" }, viewers: [] }
  const own = await run([session, () => Response.json({ sandbox: { ...BOX, lease } }), done])
  expect(own.outcome).toEqual({ status: "exited", code: 0 })
})

test("stops at the first failed call and never repeats it", async () => {
  const failures: ((good: Response) => Response | Promise<Response>)[] = [
    () => Promise.reject(new TypeError("made-up connection failure")),
    ...[201, 302, 307, 400, 401, 403, 404, 409, 429, 500, 503].map(
      (status) => async (good: Response) => new Response(await good.text(), { status, headers: JSON_HEADERS }),
    ),
    ...["", "text/html", "text/plain", "application/jsonp", "application/problem+json"].map(
      (type) => async (good: Response) => new Response(await good.text(), { headers: { "content-type": type } }),
    ),
    async (good) => new Response((await good.text()).padEnd(LIMIT + 1), { headers: JSON_HEADERS }),
    () => new Response(null, { headers: JSON_HEADERS }),
    () => new Response("{", { headers: JSON_HEADERS }),
    () => new Response(new Uint8Array([0x22, 0xff, 0x22]), { headers: JSON_HEADERS }),
  ]
  for (const fail of failures) {
    for (const stage of [0, 1, 2]) {
      const replies = GOOD.map((reply, index) => (index === stage ? async () => fail(await reply()) : reply))
      const { outcome, calls } = await run(replies)
      expect(outcome).toEqual({ status: stage === 2 ? "unknown" : "unavailable" })
      expect(calls).toHaveLength(stage + 1)
    }
  }
  const full = async () => new Response((await done().text()).padEnd(LIMIT), { headers: JSON_HEADERS })
  expect((await run([session, box, full])).outcome).toEqual({ status: "exited", code: 0 })
})

test("reports unknown without the exact marker and fields", async () => {
  const good = { exitCode: 0, output: `${MARKER} 0\n`, durationMs: 1 }
  const outputs = [null, "", `${MARKER} 1\n`, `${MARKER} 00\n`, `${good.output}\n`, `x\n${good.output}`]
  const cut = Array.from(good.output, (_, index) => good.output.slice(0, index) + good.output.slice(index + 1))
  const bodies: unknown[] = [
    null,
    [],
    { result: good },
    { exitCode: 1, output: "Execution failed.\n", durationMs: 1 },
    ...[...outputs, ...cut].map((output) => ({ ...good, output })),
    ...[null, "0", 0.5, true].map((exitCode) => ({ ...good, exitCode, output: `${MARKER} ${exitCode}\n` })),
    ...[null, "1", -1, undefined].map((durationMs) => ({ ...good, durationMs })),
  ]
  for (const body of bodies) {
    const { outcome, calls } = await run([session, box, () => Response.json(body)])
    expect({ body, outcome, calls: calls.length }).toEqual({ body, outcome: { status: "unknown" }, calls: 3 })
  }
})

test("sends nothing when the proposal moved", async () => {
  let checks = 0
  const { outcome, calls } = await run(GOOD, { current: () => ++checks === 0 })
  expect({ outcome, checks, calls: calls.length }).toEqual({ outcome: { status: "moved" }, checks: 1, calls: 2 })
})

test("an abort is unavailable before the send and unknown after it", async () => {
  for (const stage of [0, 1, 2]) {
    for (const fails of [true, false]) {
      const stop = new AbortController()
      const replies = GOOD.map((reply, index) => () => {
        if (index === stage) stop.abort()
        if (index === stage && fails) throw stop.signal.reason
        return reply()
      })
      const { outcome, calls } = await run(replies, { signal: stop.signal })
      expect(outcome).toEqual({ status: stage === 2 ? "unknown" : "unavailable" })
      expect(calls).toHaveLength(stage + 1)
      expect(calls[stage]?.init.signal?.aborted).toBe(true)
    }
  }
  const stop = new AbortController()
  const current = () => {
    stop.abort()
    return true
  }
  const { outcome, calls } = await run(GOOD, { signal: stop.signal, current })
  expect({ outcome, calls: calls.length }).toEqual({ outcome: { status: "unavailable" }, calls: 2 })
})

test("the command is stable and holds source only as base64", () => {
  expect(prepare(SANDBOX, [...FILES].reverse())).toBe(COMMAND)
  expect(COMMAND).not.toContain("private")
  expect(COMMAND).toContain(Buffer.from(SOURCE).toString("base64"))
  expect(COMMAND).toContain('/usr/local/bin/bun test --no-env-file --no-install "./src/sum.test.ts" </dev/null')
  for (let length = 0; length < 300; length++) {
    const content = Buffer.from(Array.from({ length }, (_, index) => (index * 31 + length) % 256))
    const command = prepare(SANDBOX, [{ path: "a.test.ts", content }])
    expect(command).toContain(`printf %s "${content.toString("base64")}" | base64 -d >"./a.test.ts"`)
    expect(command.split("'")).toHaveLength(3)
  }
})

test("cleanup removes locked directories and changes nothing outside its root", () => {
  const base = mkdtempSync(join(tmpdir(), "studio-cleanup-"))
  const root = join(base, "root")
  const outside = join(base, "outside")
  const kept = join(outside, "kept")
  // These lines come from the real command, without its closing quote. Only the root and the exit code are made up.
  const lines = COMMAND.slice(0, -1).split("\n")
  const define = lines.find((line) => line.startsWith("cleanup() {"))
  const finish = lines.slice(lines.indexOf("cleanup"))
  const clean = (setup = "") => {
    const start = ["set -euo pipefail", 'root="$1"', "code=7", setup, define, "trap cleanup EXIT"]
    const script = [...start, ...finish].join("\n")
    const child = Bun.spawnSync(["/bin/bash", "--noprofile", "--norc", "-c", script, "bash", root], {
      env: { PATH: "/usr/bin:/bin" },
    })
    const modes = [outside, kept].map((path) => statSync(path).mode & 0o777)
    return { code: child.exitCode, output: child.stdout.toString(), exists: existsSync(root), modes }
  }
  try {
    mkdirSync(outside)
    writeFileSync(kept, "")
    chmodSync(kept, 0o400)
    chmodSync(outside, 0o500)

    const locked = join(root, "locked")
    const closed = join(locked, "closed")
    mkdirSync(closed, { recursive: true })
    writeFileSync(join(closed, "file"), "")
    symlinkSync(outside, join(locked, "symbolic"))
    linkSync(kept, join(locked, "hard"))
    chmodSync(closed, 0)
    chmodSync(locked, 0o500)

    const removed = { code: 7, output: `${MARKER} 7\n`, exists: false, modes: [0o500, 0o400] }
    expect(clean()).toEqual(removed)
    // The root is already gone.
    expect(clean()).toEqual(removed)
    // A link took the place of the root.
    symlinkSync(outside, root)
    expect(clean()).toEqual(removed)
    // A failed removal shows no marker.
    mkdirSync(root)
    expect(clean("rm() { false; }")).toEqual({ ...removed, code: 1, output: "", exists: true })
  } finally {
    Bun.spawnSync(["/bin/chmod", "-R", "u+rwx", base])
    rmSync(base, { recursive: true, force: true })
  }
})

test("prepares only a small set of plain source files with a test", () => {
  const file = (path: string, size = 1) => ({ path, content: Buffer.alloc(size, "a") })
  const many = (length: number) => Array.from({ length }, (_, index) => file(`a${index}.test.ts`))
  const one = file("a.test.ts")
  expect(() => prepare(SANDBOX, many(32))).not.toThrow()
  expect(() => prepare(SANDBOX, [file("a.test.ts", 48 * 1024)])).not.toThrow()
  for (const files of [[], many(33), [file("a.ts")], [one, one], [file("a.test.ts", 48 * 1024 + 1)]]) {
    expect(() => prepare(SANDBOX, files)).toThrow()
  }
  for (const sandbox of ["", "sb-1", "cloud-12345678", `${SANDBOX}'`, `${SANDBOX}\n`]) {
    expect(() => prepare(sandbox, [one])).toThrow("The sandbox id is not valid.")
  }
  const unsafe = Array.from({ length: 256 }, (_, code) => String.fromCharCode(code))
    .filter((char) => !/[A-Za-z0-9_./-]/.test(char))
    .map((char) => `a${char}.test.ts`)
  for (const path of ["../a.test.ts", "/a.test.ts", "src//a.test.ts", ".git/a.test.ts", ".env", ...unsafe]) {
    expect(() => prepare(SANDBOX, [one, file(path)])).toThrow("A file path is not allowed in the cloud check.")
  }
})
