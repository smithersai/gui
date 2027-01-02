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
import { execute, prepare, readyToSend, scheduleInCloud } from "../src/cloud-exec.ts"
import { CLOUD_FLOW, flowLines } from "../src/cloud-flow.ts"
import { type Round, scheduleCommand } from "../src/cloud-schedule.ts"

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
  readonly round?: Round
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
const RUN = "0123456789abcdef".repeat(4)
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

type Answer = (nonce: string) => Response | Promise<Response>
const ROUND: Round = { slots: 2, busy: [1, 0], queue: [0, 1, 1] }
const choice = (nonce: string, places = "1,0") => ({
  exitCode: 0,
  output: `studio-cloud-schedule ${SANDBOX} ${nonce} ${places}\n`,
  durationMs: 12,
})
const CHOSEN: readonly Answer[] = [session, box, (nonce) => Response.json(choice(nonce))]

/** Asks for one choice. Each reply gets the nonce of the sent command, so it can answer as the sandbox does. */
async function ask(replies: readonly Answer[], options: Options = {}) {
  const calls: Call[] = []
  let nonce = ""
  const request = async (url: string, init: RequestInit): Promise<Response> => {
    const reply = replies[calls.push({ url, init }) - 1]
    nonce = /schedule \S+ ([0-9a-f]{64}) \$order/.exec(String(init.body))?.[1] ?? nonce
    if (reply === undefined) throw new Error("There is no reply for this call.")
    return reply(nonce)
  }
  const result = await scheduleInCloud(
    options.sandbox ?? SANDBOX,
    options.token ?? TOKEN,
    options.round ?? ROUND,
    options.signal ?? new AbortController().signal,
    request as unknown as typeof fetch,
  )
  return { calls, nonce, result }
}

test("asks the sandbox once for each round and returns the places in its order", async () => {
  const nonces = new Set<string>()
  const target = `https://smithers.sh/api/sandboxes/${SANDBOX}`
  // Any valid choice counts, even one that differs from the order here, because the sandbox decides.
  for (const places of [[1, 0], [0, 1], [2, 0]]) {
    const reply: Answer = (nonce) => Response.json(choice(nonce, places.join(",")))
    const { calls, nonce, result } = await ask([session, box, reply])
    expect(result).toEqual(places)
    const sent = calls.map(({ url, init }) => `${init.method} ${url}`)
    expect(sent).toEqual(["GET https://smithers.sh/api/session", `GET ${target}`, `POST ${target}/exec`])
    const command = scheduleCommand(SANDBOX, nonce, ROUND)
    expect(calls[2]?.init.body).toBe(JSON.stringify({ command, timeoutMs: 75_000 }))
    expect(command).not.toContain(TOKEN)
    nonces.add(nonce)
  }
  expect(nonces.size).toBe(3)
})

test("refuses every reply that is not the exact answer to this round", async () => {
  const { nonce: earlier } = await ask(CHOSEN)
  const wrong = ["", "1", "1,0,2", "1,1", "1,3", "-1,0", "1,-0", "01,0", "1,0,", "1.5,0", "NaN,0", "[1,0]", "1,0\n"]
  const bodies: readonly ((nonce: string) => unknown)[] = [
    () => null,
    () => choice(earlier),
    (nonce) => [choice(nonce)],
    ...wrong.map((places) => (nonce: string) => choice(nonce, places)),
    ...[1, 7, 124, -1, "0", null].map((exitCode) => (nonce: string) => ({ ...choice(nonce), exitCode })),
    ...[null, [1, 0], `${MARKER} 0\n`].map((output) => (nonce: string) => ({ ...choice(nonce), output })),
    (nonce) => ({ ...choice(nonce), durationMs: -1 }),
    (nonce) => ({ ...choice(nonce), output: choice(nonce).output.trimEnd() }),
    (nonce) => ({ ...choice(nonce), output: `x\n${choice(nonce).output}` }),
    (nonce) => ({ ...choice(nonce), output: choice(nonce).output.replace(SANDBOX, "sb-00000000") }),
  ]
  for (const make of bodies) {
    const { calls, nonce, result } = await ask([session, box, (given) => Response.json(make(given))])
    const body = make(nonce)
    expect({ body, result, calls: calls.length }).toEqual({ body, result: null, calls: 3 })
  }
})

test("gives no choice after the first failure, refusal or stop, and asks nothing more", async () => {
  const fails: readonly Answer[] = [
    () => Promise.reject(new TypeError("made-up connection failure")),
    (nonce) => Response.json(choice(nonce), { status: 503 }),
    (nonce) => new Response(JSON.stringify(choice(nonce)).slice(0, -1), { headers: JSON_HEADERS }),
  ]
  const boxes = [{ ownerId: "u2" }, { id: "sb-00000000" }, { status: "stopped" }]
  const cases: readonly (readonly Answer[])[] = [
    [() => Response.json({ ...SESSION, authenticated: false })],
    ...boxes.map((change) => [session, () => Response.json({ sandbox: { ...BOX, ...change } })]),
    ...fails.flatMap((fail) => [[fail], [session, fail], [session, box, fail]]),
  ]
  for (const replies of cases) {
    // Good replies follow, so only the refusal itself can end the round.
    const { calls, result } = await ask([...replies, ...CHOSEN.slice(replies.length)])
    expect({ result, calls: calls.length }).toEqual({ result: null, calls: replies.length })
  }
  for (const stage of [0, 1, 2]) {
    const stop = new AbortController()
    const replies = CHOSEN.map((reply, index): Answer => (nonce) => {
      if (index === stage) stop.abort()
      return reply(nonce)
    })
    const { calls, result } = await ask(replies, { signal: stop.signal })
    expect({ result, calls: calls.length }).toEqual({ result: null, calls: stage + 1 })
  }
})

test("sends nothing for a round, sandbox, token or signal that is not valid", async () => {
  const bad: Options[] = [
    ...[0, 1, 1.5, 32].map((slots) => ({ round: { ...ROUND, slots } })),
    ...[[], [1], [-1, 0], [1, 0, 0]].map((busy) => ({ round: { ...ROUND, busy } })),
    ...[[], [0], [0, 2], [0, 1, 1, 1], [0, Number.NaN]].map((queue) => ({ round: { ...ROUND, queue } })),
    { round: { ...ROUND, queue: "0,1,1" as never } },
    ...["", "sb-1A2B3C4D", `${SANDBOX}\n`].map((sandbox) => ({ sandbox })),
    ...["", `${TOKEN}\n`].map((token) => ({ token })),
    { signal: AbortSignal.abort() },
  ]
  for (const options of bad) {
    const asked = await ask(CHOSEN, options)
    expect({ options, ...asked }).toEqual({ options, calls: [], nonce: "", result: null })
  }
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

test("the direct command keeps its exact text", () => {
  const [source, check] = FILES.map(({ content }) => content.toString("base64"))
  const text = [
    "/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /bin/bash --noprofile --norc -c 'exec 2>/dev/null",
    "set -euo pipefail",
    "umask 077",
    "[ -x /usr/local/bin/bun ]",
    "root=$(mktemp -d /tmp/studio-check.XXXXXXXXXX)",
    'cleanup() { cd / && { find "$root" -type d ! -perm -700 -exec chmod u+rwX {} ";" || true; } && rm -rf -- "$root"; }',
    "trap cleanup EXIT",
    'trap "exit 1" HUP INT TERM',
    'mkdir "$root/home" "$root/tmp" "$root/work"',
    'cd "$root/work"',
    'mkdir -p "./src"',
    `printf %s "${check}" | base64 -d >"./src/sum.test.ts"`,
    'mkdir -p "./src"',
    `printf %s "${source}" | base64 -d >"./src/sum.ts"`,
    "code=0",
    'env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$root/home" TMPDIR="$root/tmp" ' +
      "timeout --kill-after=5s 45s /usr/local/bin/bun test --no-env-file --no-install " +
      '"./src/sum.test.ts" </dev/null >/dev/null 2>&1 || code=$?',
    '[ "$code" -lt 124 ]',
    "cleanup",
    "trap - EXIT",
    `echo "${MARKER} $code"`,
    `exit "$code"'`,
  ].join("\n")
  expect(COMMAND).toBe(text)
  expect(prepare(SANDBOX, FILES, undefined)).toBe(text)
})

test("a flow run replaces only the lines that run the tests", async () => {
  const command = prepare(SANDBOX, FILES, RUN)
  const lines = COMMAND.split("\n")
  const start = lines.indexOf("code=0")
  const flow = flowLines(["./src/sum.test.ts"], RUN)
  expect(command.split("\n")).toEqual([...lines.slice(0, start), ...flow, ...lines.slice(start + 2)])
  expect(prepare(SANDBOX, [...FILES].reverse(), RUN)).toBe(command)
  expect(prepare(SANDBOX, FILES, RUN.replace("0", "1"))).not.toBe(command)
  // Only the two quotes around the script, so nothing inside can end it.
  expect(command.split("'")).toHaveLength(3)
  expect(command).not.toContain("private")

  // Only the first process gets the test command, and it is the one of the direct check.
  const [direct = ""] = (lines[start + 1] ?? "").split(" </dev/null")
  const engine = (mode: string, limit: string) =>
    'env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$root/engine" TMPDIR="$root/engine" ' +
    `timeout --kill-after=3s ${limit} /usr/local/bin/node "$root/engine/flow.cjs" ${mode} ${RUN} ` +
    '/usr/local/lib/node_modules/smthrs/package.json "$root"'
  expect(flow.filter((line) => /^(?:fresh|replay)=/.test(line))).toEqual([
    `fresh=$(${engine("fresh", "54s")} ${direct} </dev/null)`,
    `replay=$(${engine("replay", "9s")} </dev/null)`,
  ])
  expect(command.split("/usr/local/bin/bun test ")).toHaveLength(2)

  // The remote program is valid JavaScript for this flow and engine. It prints the report that the shell compares,
  // and its direct imports are all part of Node.
  const encoded = /printf %s "([^"]+)" \| base64 -d >"\$root\/engine\/flow\.cjs"/.exec(flow.join("\n"))?.[1] ?? ""
  const program = Buffer.from(encoded, "base64").toString()
  expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(program)).not.toThrow()
  for (const part of [
    `Flow.make("${CLOUD_FLOW}"`,
    'version === "1.0.0-rc.31"',
    '["studio-cloud-flow", mode, run, "exited", code].join(" ")',
  ]) {
    expect(program).toContain(part)
  }
  const imports = Array.from(program.matchAll(/\brequire\("([^"]+)"\)/g), ([, name = ""]) => name)
  expect(imports).toContain("node:module")
  expect(imports.filter((name) => !name.startsWith("node:"))).toEqual([])

  expect((await run([session, box, () => done(7)], { command })).outcome).toEqual({ status: "exited", code: 7 })
  const silent = () => Response.json({ exitCode: 1, output: "", durationMs: 12 })
  expect((await run([session, box, silent], { command })).outcome).toEqual({ status: "unknown" })
})

test("the flow time limits leave room for the engine and the cleanup", async () => {
  // The limits come from the real command, in its order. `most` includes the kill delay.
  const command = prepare(SANDBOX, FILES, RUN)
  const limits = Array.from(
    command.matchAll(/\btimeout --kill-after=(\d+)s (\d+)s (\S+)/g),
    ([, kill, limit, program]) => ({ program, limit: Number(limit), most: Number(limit) + Number(kill) }),
  )
  expect(limits.map(({ program }) => program)).toEqual([
    "/usr/local/bin/node",
    "/usr/local/bin/bun",
    "/usr/local/bin/node",
  ])
  const [fresh, tests, replay] = limits
  if (!fresh || !tests || !replay) throw new Error("A time limit is missing.")

  // The tests end, even when they must be killed, before the engine around them is stopped.
  expect(fresh.limit - tests.most).toBeGreaterThanOrEqual(4)
  // Both processes end, even when they must be killed, well before the time that the service is asked to wait.
  const { calls } = await run(GOOD, { command })
  const { timeoutMs } = JSON.parse(String(calls[2]?.init.body)) as { timeoutMs: number }
  expect(timeoutMs / 1000 - (fresh.most + replay.most)).toBeGreaterThanOrEqual(6)
})

test("refuses a flow run that is not a digest and keeps the size limit", () => {
  for (const bad of ["", RUN.slice(1), `${RUN}0`, RUN.toUpperCase(), `${RUN}\n`, `${RUN.slice(1)}'`, `${RUN.slice(1)}"`]) {
    expect(() => prepare(SANDBOX, FILES, bad)).toThrow("The flow run is not valid.")
    expect(() => flowLines(["./a.test.ts"], bad)).toThrow("The cloud flow run is not valid.")
  }
  const sized = (size: number) => prepare(SANDBOX, [{ path: "a.test.ts", content: Buffer.alloc(size, "a") }], RUN)
  expect(Buffer.byteLength(sized(48 * 1024))).toBeLessThanOrEqual(100_000)
  expect(() => sized(48 * 1024 + 1)).toThrow("The files are too large for the cloud check.")
})

test("only two equal reports of an ordinary exit code give a code", () => {
  // These lines come from the real command. Only `env`, which starts both engine processes, is made up.
  const lines = flowLines(["./a.test.ts"], RUN)
  const turns = lines.slice(lines.findIndex((line) => line.startsWith("fresh=$(")))
  const read = (first: string, second: string) => {
    const engine = [
      'env() { case "$*" in',
      `*" fresh ${RUN} "*) ${first} ;;`,
      `*" replay ${RUN} "*) ${second} ;;`,
      "*) false ;; esac; }",
    ]
    const script = ["set -euo pipefail", "root=/made-up", ...engine, ...turns, 'echo "$code"'].join("\n")
    const child = Bun.spawnSync(["/bin/bash", "--noprofile", "--norc", "-c", script], {
      env: { PATH: "/usr/bin:/bin" },
    })
    return child.exitCode === 0 ? child.stdout.toString() : null
  }
  const report = (mode: string, code: string, id = RUN) => `echo "studio-cloud-flow ${mode} ${id} exited ${code}"`
  const both = (code: string) => read(report("fresh", code), report("replay", code))
  for (const code of ["0", "7", "42", "99", "100", "119", "123"]) expect(both(code)).toBe(`${code}\n`)
  for (const code of ["", "-1", "00", "01", "1 ", "124", "137", "200", "1000", "null", "unknown"]) {
    expect([code, both(code)]).toEqual([code, null])
  }

  const fresh = report("fresh", "0")
  const replay = report("replay", "0")
  const other = RUN.replace("0", "1")
  const wrong: readonly (readonly [first: string, second: string])[] = [
    // The codes differ, or a report names another run or the other process.
    [fresh, report("replay", "1")],
    [report("fresh", "0", other), replay],
    [fresh, report("replay", "0", other)],
    [replay, replay],
    [fresh, fresh],
    // There is more output than the report, or none.
    [`echo; ${fresh}`, replay],
    [fresh, `${replay}; echo more`],
    ["true", replay],
    [fresh, "true"],
    // A process fails, even after its report.
    [`${fresh}; false`, replay],
    [fresh, `${replay}; false`],
  ]
  for (const [first, second] of wrong) expect([first, second, read(first, second)]).toEqual([first, second, null])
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
