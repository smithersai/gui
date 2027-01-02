/**
 * No test here starts a process. The parsers get literal text, the configured program does not
 * exist, and the attempts talk to a scripted client. The events repeat a receipt of client 1.6.7.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises"
import * as os from "node:os"
import { dirname, join } from "node:path"
import {
  createNeonReviewer,
  NEON_ROUTE,
  neonAnswerReader,
  requireCapacity,
  requireLogin,
  requireNewestNeon
} from "../src/neon"
import type { NeonAttestation, NeonOptions } from "../src/neon"
import * as shared from "../src/worker"
import { WORKER_LIMITS, WorkerError } from "../src/worker"
import type { ServiceAnswer, Session, WorkerErrorCode, WorkerRoute } from "../src/worker"

type Body = Record<string, unknown>
type Step = "codesign" | "version" | "login" | "usage" | "models" | "ask"
type Next = (below: number) => number

interface Reply {
  readonly lines: readonly string[]
  readonly clean: boolean
  /** Cancels the attempt while this command runs. */
  readonly abort?: AbortController
}

interface Call {
  readonly step: Step
  readonly args: readonly string[]
  readonly input: string
  readonly env: Session["env"]
}

const MODEL = "gemini-4-neon-xhigh"
const OTHER_MODEL = "gemini-4-neon-high"
const ORCHESTRATOR = "gemini-pro-orchestrator-neon"
const LOGIN = "reviewer@example.com"
const OTHER_LOGIN = "stranger@example.com"
const PROGRAM = "/nonexistent/private-client/agy"
/** Stands for a prompt or for client output. */
const SECRET = "PRIVATE-7f3a"

const ROUTE: WorkerRoute = {
  ...NEON_ROUTE,
  id: "neon-review",
  account: "studio-google",
  model: MODEL,
  effort: "xhigh"
}
const ATTEST: NeonAttestation = {
  aliasNamesLogin: true,
  planCoversUse: true,
  extraUsageOff: true,
  privateReviewOnly: true
}

const options = (change: Partial<Record<keyof NeonOptions, unknown>> = {}): NeonOptions =>
  ({
    program: PROGRAM,
    stateDir: "/nonexistent/private-state",
    login: LOGIN,
    route: ROUTE,
    attest: ATTEST,
    ...change
  }) as NeonOptions

const live = (): AbortSignal => new AbortController().signal

const signedIn = (login: string): string => `Signed in as ${login} (Google OAuth).`

const BUCKETS = [
  { id: "gemini-weekly", remaining_fraction: 0.98086286 },
  { id: "gemini-5h", remaining_fraction: 0.9158926 }
]
const group = (buckets: unknown, description = "Gemini Neon") => ({ description, buckets })
const usageText = (groups: unknown, change: Body = {}): string =>
  JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } }, ...change }, null, 2)
const USAGE = usageText([group(BUCKETS)])
/** Only the later window is used up. */
const USED_UP = usageText([group([...BUCKETS.slice(0, 1), { id: "gemini-5h", remaining_fraction: 0 }])])

const row = (id: string): string => `${id}\tLabel of ${id}`
const CATALOG = ["high", "xhigh", "medium", "low"].map((effort) => row(`gemini-4-neon-${effort}`))

const TOKENS = {
  input_tokens: 17768,
  output_tokens: 3897,
  thinking_tokens: 3116,
  cache_read_tokens: 0,
  total_tokens: 21665
}
const INIT: Body = {
  cwd: "/private/tmp/neon",
  model: MODEL,
  permission_mode: "strict",
  tools: ["read_file", "command"]
}
const USER: Body = { conversation_id: "c-1", state: "DONE", step_index: 0, step_type: "user_input" }
const ACTIVE: Body = {
  conversation_id: "c-1",
  state: "ACTIVE",
  step_index: 1,
  step_type: "agent_response",
  text_delta: "No "
}
const DONE: Body = { ...ACTIVE, state: "DONE", duration_seconds: 30.1, text_delta: "findings.", usage: TOKENS }
const RESULT: Body = {
  conversation_id: "c-1",
  duration_seconds: 30.8,
  num_turns: 1,
  response: "No findings.",
  status: "SUCCESS",
  usage: TOKENS
}

const PARTS = ["init", "user", "active", "done", "result"] as const
type Part = (typeof PARTS)[number]
const BODIES: Record<Part, Body> = { init: INIT, user: USER, active: ACTIVE, done: DONE, result: RESULT }

const wire = (event: string, body: unknown, envelope: Body = {}): string =>
  JSON.stringify({ event, [event]: body, ...envelope })
const eventOf = (part: Part): string => (part === "init" || part === "result" ? part : "step_update")

/** The receipt as client output, with changes to the body or the envelope of one event. */
const stream = (changed?: Part, body: Body = {}, envelope: Body = {}): string[] =>
  PARTS.map((part) =>
    part === changed
      ? wire(eventOf(part), { ...BODIES[part], ...body }, envelope)
      : wire(eventOf(part), BODIES[part])
  )
const without = (...parts: readonly Part[]): string[] =>
  stream().filter((_, index) => !parts.some((part) => PARTS.indexOf(part) === index))
/** One stream for each place that can hold the change: the body and the envelope of every event. */
const everywhere = (change: Body): string[][] =>
  PARTS.flatMap((part) => [stream(part, change), stream(part, {}, change)])

function readStream(lines: readonly string[]): ServiceAnswer {
  const reader = neonAnswerReader(MODEL)
  for (const line of lines) reader.read(line)
  return reader.finish()
}

/** An error may hold its fixed words only. */
function requirePublic(error: unknown): WorkerError {
  if (!(error instanceof WorkerError)) throw new Error("Expected a WorkerError", { cause: error })
  expect(error.message).toBe(`${error.code} (${error.phase})`)
  const shown = [error.stack, String(error.cause), JSON.stringify(error)].join("\n")
  for (const text of [LOGIN, OTHER_LOGIN, PROGRAM, SECRET]) expect(shown).not.toContain(text)
  return error
}

function codeOf(work: () => unknown): WorkerErrorCode | "accepted" {
  try {
    work()
  } catch (error) {
    return requirePublic(error).code
  }
  return "accepted"
}

async function failure(work: Promise<unknown>): Promise<WorkerError> {
  try {
    await work
  } catch (error) {
    return requirePublic(error)
  }
  throw new Error("Expected a failure")
}

function expectStreams(code: WorkerErrorCode, streams: readonly (readonly string[])[]): void {
  for (const lines of streams) expect(codeOf(() => readStream(lines)), lines.join("\n")).toBe(code)
}

/** The same numbers on every run. Serves at most 65536 values. */
function random(seed: number): Next {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return (state >>> 16) % below
  }
}
const pick = <T>(items: readonly T[], next: Next): T => items[next(items.length)] as T
const PIECES = ["a", "Z", " ", "\n", "\r", "\t", '"', "\\", "{", "}", "é", "漢", "🙂", "\u0001", "\u2028"]
const randomText = (next: Next): string =>
  "x" + Array.from({ length: next(40) }, () => pick(PIECES, next)).join("")

describe("configuration", () => {
  test("keeps a frozen copy of the public route and nothing private", () => {
    const route = { ...ROUTE, login: LOGIN }
    const reviewer = createNeonReviewer(options({ route }))
    route.account = "changed"
    expect(reviewer.route).toEqual(ROUTE)
    expect(Object.isFrozen(reviewer) && Object.isFrozen(reviewer.route)).toBe(true)
    expect(JSON.stringify(reviewer)).not.toContain(LOGIN)
  })

  test("needs every attestation to be exactly true", () => {
    for (const fact of Object.keys(ATTEST)) {
      for (const value of [false, undefined, "true", 1]) {
        const attest = { ...ATTEST, [fact]: value }
        expect(codeOf(() => createNeonReviewer(options({ attest }))), `${fact}: ${value}`).toBe("invalid_config")
      }
    }
  })

  test("refuses another route, model or effort", () => {
    const changes: ReadonlyArray<Partial<WorkerRoute>> = [
      { provider: "openai" },
      { family: "pro" },
      { payer: "api-key" },
      { destination: "elsewhere" },
      { account: "" },
      { account: "a".repeat(WORKER_LIMITS.textLength + 1) },
      { effort: "high" },
      { effort: "XHIGH" },
      { model: OTHER_MODEL },
      { model: "gemini-4-neon" },
      { model: "gemini-4-pro-xhigh" },
      { model: "gemini-1000-neon-xhigh" },
      { model: "gemini-0-neon-xhigh" },
      { model: "gemini-0.9-neon-xhigh" },
      { model: "gemini-04-neon-xhigh" },
      { model: "gemini-4.01-neon-xhigh" },
      { model: "gemini-4-neon-max" },
      { model: ` ${MODEL}` },
      { model: ORCHESTRATOR }
    ]
    for (const change of changes) {
      const route = { ...ROUTE, ...change }
      expect(codeOf(() => createNeonReviewer(options({ route }))), JSON.stringify(change)).toBe("invalid_config")
    }
  })

  test("refuses malformed options without repeating them", () => {
    const changes: ReadonlyArray<Partial<Record<keyof NeonOptions, unknown>>> = [
      { route: undefined },
      { attest: undefined },
      { login: "" },
      { login: SECRET },
      { login: `${LOGIN} ${OTHER_LOGIN}` },
      { login: 42 },
      { program: "agy" },
      { program: "/opt/../bin/agy" },
      { program: 42 },
      { stateDir: "state" },
      { stateDir: "/opt/state/" },
      { inspectTimeoutMs: 0 },
      { inspectTimeoutMs: Number.NaN },
      { answerTimeoutMs: -1 },
      { answerTimeoutMs: Number.POSITIVE_INFINITY },
      { answerTimeoutMs: WORKER_LIMITS.timeoutMs + 1 }
    ]
    for (const change of changes) {
      expect(codeOf(() => createNeonReviewer(options(change))), JSON.stringify(change)).toBe("invalid_config")
    }
    expect(codeOf(() => createNeonReviewer(undefined as never))).toBe("invalid_config")
  })
})

describe("before the client", () => {
  test("refuses a prompt that cannot be sent unchanged", async () => {
    const admitted = mock(async () => {})
    const reviewer = createNeonReviewer(options())
    const prompts = ["", " \n", "a\0b", "\ud800", "a".repeat(WORKER_LIMITS.promptBytes + 1), 42 as never]
    for (const prompt of prompts) {
      const error = await failure(reviewer.answer(prompt, live(), admitted))
      expect([error.code, error.phase]).toEqual(["invalid_prompt", "preflight"])
    }
    expect(admitted).not.toHaveBeenCalled()
  })

  test("does nothing for a cancelled request", async () => {
    const admitted = mock(async () => {})
    const reviewer = createNeonReviewer(options())
    for (const error of [
      await failure(reviewer.inspect(AbortSignal.abort())),
      await failure(reviewer.answer(SECRET, AbortSignal.abort(), admitted))
    ]) {
      expect([error.code, error.phase]).toEqual(["cancelled", "preflight"])
    }
    expect(admitted).not.toHaveBeenCalled()
  })

  test("fails closed when the client is missing", async () => {
    const admitted = mock(async () => {})
    const reviewer = createNeonReviewer(options())
    expect((await failure(reviewer.inspect(live()))).phase).toBe("preflight")
    expect((await failure(reviewer.answer(SECRET, live(), admitted))).phase).toBe("preflight")
    expect(admitted).not.toHaveBeenCalled()
  })
})

describe("login", () => {
  test("accepts the expected address in any case", () => {
    for (const login of [LOGIN, LOGIN.toUpperCase(), "Reviewer@Example.com"]) {
      expect(codeOf(() => requireLogin([signedIn(login)], LOGIN)), login).toBe("accepted")
    }
  })

  test("refuses absent, ambiguous and malformed statements", () => {
    const outputs = [
      [],
      [""],
      ["Not signed in."],
      [signedIn(SECRET)],
      [signedIn(LOGIN), signedIn(LOGIN)],
      [signedIn(LOGIN), ""],
      ["", signedIn(LOGIN)],
      [`${signedIn(LOGIN)} `],
      [`warning: ${signedIn(LOGIN)}`],
      [signedIn(`${LOGIN} ${OTHER_LOGIN}`)],
      [`Signed in as ${LOGIN} (API key).`]
    ]
    for (const lines of outputs) {
      expect(codeOf(() => requireLogin(lines, LOGIN)), JSON.stringify(lines)).toBe("login_unverified")
    }
  })

  test("refuses another address, however similar", () => {
    for (const login of [OTHER_LOGIN, `x${LOGIN}`, `${LOGIN}.test`]) {
      expect(codeOf(() => requireLogin([signedIn(login)], LOGIN)), login).toBe("login_mismatch")
    }
  })
})

describe("capacity", () => {
  const withLeft = (index: number, left: unknown): string =>
    usageText([group(BUCKETS.map((bucket, at) => (at === index ? { ...bucket, remaining_fraction: left } : bucket)))])

  test("accepts one Neon group with capacity in both windows", () => {
    expect(codeOf(() => requireCapacity(USAGE))).toBe("accepted")
    const mixed = usageText([null, group([], "Gemini Pro"), group(BUCKETS)])
    expect(codeOf(() => requireCapacity(mixed))).toBe("accepted")
  })

  test("refuses absent, ambiguous and malformed usage", () => {
    const texts = [
      "",
      "{",
      "null",
      "[]",
      SECRET,
      usageText([group(BUCKETS)], { status: "ERROR" }),
      usageText([group(BUCKETS)], { status: undefined }),
      usageText([group(BUCKETS)], { command: { name: "help", data: { groups: [group(BUCKETS)] } } }),
      usageText([group(BUCKETS)], { command: null }),
      usageText(undefined),
      usageText({}),
      usageText([]),
      usageText([group(BUCKETS, "Gemini Pro")]),
      usageText([group(BUCKETS), group(BUCKETS)]),
      usageText([group(undefined)]),
      usageText([group([])]),
      usageText([group(BUCKETS.slice(0, 1))]),
      usageText([group(BUCKETS.slice(1))]),
      usageText([group([...BUCKETS, ...BUCKETS.slice(0, 1)])])
    ]
    for (const text of texts) expect(codeOf(() => requireCapacity(text)), text).toBe("payer_mismatch")
  })

  test("reports a used up window only when both windows are proven", () => {
    const spent = BUCKETS.map((bucket) => ({ ...bucket, remaining_fraction: 0 }))
    expect(codeOf(() => requireCapacity(usageText([group(spent)])))).toBe("service_failed")
    for (const index of spent.keys()) {
      const broken = spent.map((bucket, at) => (at === index ? { ...bucket, remaining_fraction: null } : bucket))
      const missing = spent.filter((_, at) => at !== index)
      const repeated = [...spent, ...spent.slice(index, index + 1)]
      for (const buckets of [broken, missing, repeated]) {
        const text = usageText([group(buckets)])
        expect(codeOf(() => requireCapacity(text)), text).toBe("payer_mismatch")
      }
    }
  })

  test("checks the bounds of each window", () => {
    for (const index of BUCKETS.keys()) {
      for (const left of [Number.MIN_VALUE, 0.5, 1]) {
        expect(codeOf(() => requireCapacity(withLeft(index, left))), `${index}: ${left}`).toBe("accepted")
      }
      expect(codeOf(() => requireCapacity(withLeft(index, 0))), `${index}: 0`).toBe("service_failed")
      for (const left of [-0.1, 1.0001, "0.5", true, null, undefined]) {
        expect(codeOf(() => requireCapacity(withLeft(index, left))), `${index}: ${left}`).toBe("payer_mismatch")
      }
    }
  })
})

describe("catalog", () => {
  test("accepts the newest Neon among other models", () => {
    const older = [row("gemini-3-neon-xhigh"), row("gemini-3.0-neon-xhigh")]
    for (const lines of [CATALOG, [...CATALOG, row(ORCHESTRATOR), row("gemini-9-pro-xhigh"), ""], [...older, ...CATALOG]]) {
      expect(codeOf(() => requireNewestNeon(lines, MODEL)), lines.join("\n")).toBe("accepted")
    }
  })

  test("refuses ambiguous and malformed rows", () => {
    const catalogs = [
      [...CATALOG, row(MODEL)],
      [...CATALOG, row("gemini-4.0-neon-low")],
      [...CATALOG, row("gemini-5-neon")],
      [...CATALOG, row("gemini-5-neon-xhigh-preview")],
      [...CATALOG, row("gemini-1000-neon-xhigh")],
      [...CATALOG, row("gemini-0-neon-xhigh")],
      [...CATALOG, row("gemini-0.9-neon-low")],
      [...CATALOG, row("gemini-03-neon-low")],
      [...CATALOG, row("gemini-3.01-neon-low")],
      [...CATALOG, row("gemini-3.00-neon-low")],
      [...CATALOG, row("gemini-4-neon-max")],
      [...CATALOG, row("Gemini-5-Neon-xhigh")],
      [...CATALOG, row("gemini-neon-latest")],
      ["Neon models:", ...CATALOG],
      [MODEL],
      [`${MODEL}\t `],
      [` ${row(MODEL)}`]
    ]
    for (const lines of catalogs) {
      expect(codeOf(() => requireNewestNeon(lines, MODEL)), lines.join("\n")).toBe("catalog_unverified")
    }
  })

  test("refuses a catalog that lists no Neon", () => {
    for (const lines of [[], [""], [row(ORCHESTRATOR)], [row("gemini-9-pro-xhigh")]]) {
      expect(codeOf(() => requireNewestNeon(lines, MODEL)), lines.join("\n")).toBe("catalog_unverified")
    }
  })

  test("refuses an older or unsupported model", () => {
    for (const newer of ["gemini-4.1-neon-low", "gemini-5-neon-low", "gemini-10-neon-xhigh"]) {
      const lines = [...CATALOG, row(newer)]
      expect(codeOf(() => requireNewestNeon(lines, MODEL)), lines.join("\n")).toBe("model_not_newest")
    }
    const lower = CATALOG.filter((line) => !line.startsWith(MODEL))
    expect(codeOf(() => requireNewestNeon(lower, MODEL))).toBe("effort_unsupported")
  })

  test("limits the number of rows", () => {
    const filler = Array.from({ length: WORKER_LIMITS.catalogRows - CATALOG.length }, (_, index) =>
      row(`gemini-2.${index}-flash`)
    )
    const full = [...CATALOG, ...filler]
    expect(codeOf(() => requireNewestNeon(full, MODEL))).toBe("accepted")
    expect(codeOf(() => requireNewestNeon([...full, ""], MODEL))).toBe("catalog_unverified")
  })

  test("orders any versions by number and refuses a second name for the newest", () => {
    const next = random(74)
    // Only the minor version may be zero.
    const minors = [0, 1, 2, 9, 10, 11, 99, 100, 999]
    const majors = minors.slice(1)
    for (let round = 0; round < 300; round++) {
      const versions = new Map<string, { major: number; minor: number; base: string }>()
      for (let left = 1 + next(8); left > 0; left--) {
        const major = pick(majors, next)
        const minor = pick(minors, next)
        const suffix = minor === 0 && next(2) === 0 ? "" : `.${minor}`
        versions.set(`${major}.${minor}`, { major, minor, base: `gemini-${major}${suffix}-neon` })
      }
      const sorted = [...versions.values()].sort((one, other) => other.major - one.major || other.minor - one.minor)
      const lines = sorted
        .flatMap(({ base }) => [row(`${base}-low`), row(`${base}-xhigh`)])
        .map((line) => ({ line, key: next(65_536) }))
        .sort((one, other) => one.key - other.key)
        .map(({ line }) => line)
      const codes = sorted.map(({ base }) => codeOf(() => requireNewestNeon(lines, `${base}-xhigh`)))
      expect(codes).toEqual(sorted.map((_, index) => (index === 0 ? "accepted" : "model_not_newest")))
      const aliased = sorted.slice(0, 1).map(({ major, minor, base }) =>
        codeOf(() => requireNewestNeon([...lines, row(`gemini-${major}.0${minor}-neon-low`)], `${base}-xhigh`))
      )
      expect(aliased).toEqual(["catalog_unverified"])
      for (const { major, minor, base } of sorted.slice(0, 1)) {
        const extras = [`gemini-0.${minor}-neon-low`, `gemini-0${major}-neon-low`, `gemini-${major}.${minor}-neon-max`]
        // Only a minor version of zero has two valid spellings.
        if (minor === 0) extras.push(`gemini-${major}${base.includes(".") ? "" : ".0"}-neon-low`)
        for (const extra of extras) {
          expect(codeOf(() => requireNewestNeon([...lines, row(extra)], `${base}-xhigh`)), extra).toBe("catalog_unverified")
        }
      }
    }
  })
})

describe("answer stream", () => {
  test("reads the event sequence of the receipt", () => {
    expect(readStream(stream())).toEqual({ model: MODEL, effort: "xhigh", text: "No findings." })
  })

  test("returns any text unchanged and accepts no shorter stream", () => {
    const next = random(167)
    for (let round = 0; round < 100; round++) {
      const chunks = Array.from({ length: 1 + next(5) }, () => randomText(next))
      const response = chunks.join("")
      const lines = [
        wire("init", INIT),
        wire("step_update", USER),
        ...chunks.map((text_delta, index) =>
          wire("step_update", { ...(index < chunks.length - 1 ? ACTIVE : DONE), text_delta })
        ),
        wire("result", { ...RESULT, response })
      ]
      expect(readStream(lines)).toEqual({ model: MODEL, effort: "xhigh", text: response })
      expectStreams("protocol_violation", lines.map((_, end) => lines.slice(0, end)))
    }
  })

  test("refuses every event that is cut short", () => {
    const lines = stream()
    for (const [index, line] of lines.entries()) {
      const before = lines.slice(0, index)
      const cuts = Array.from({ length: line.length }, (_, end) => [...before, line.slice(0, end)])
      expectStreams("protocol_violation", cuts)
    }
  })

  test("refuses malformed and unknown events", () => {
    const [init = ""] = stream()
    const events = [
      "",
      SECRET,
      "null",
      "[]",
      "42",
      "{}",
      '{"step_update":{}}',
      '{"event":7,"7":{}}',
      '{"event":"step_update"}',
      '{"event":"constructor"}',
      wire("step_update", null),
      wire("step_update", SECRET),
      wire("progress", {}),
      wire("Result", RESULT)
    ]
    expectStreams("protocol_violation", events.flatMap((event) => [[event], [init, event]]))
  })

  test("refuses events out of order", () => {
    const [init = "", user = "", active = "", done = "", result = ""] = stream()
    expectStreams("protocol_violation", [
      [user, init, active, done, result],
      [init, init, user, active, done, result],
      [init, user, active, done, active, result],
      [init, user, active, result, done],
      [init, active, user, done, result],
      [init, user, user, active, done, result],
      [init, user, done, done, result]
    ])
  })

  test("refuses a malformed step before and after every event", () => {
    const lines = stream()
    for (const body of [null, {}, { ...ACTIVE, state: "PAUSED" }, { ...ACTIVE, conversation_id: "c-2" }]) {
      const step = wire("step_update", body)
      const places = Array.from({ length: lines.length + 1 }, (_, at) => [...lines.slice(0, at), step, ...lines.slice(at)])
      expectStreams("protocol_violation", places)
    }
  })

  test("refuses a second result and anything else after the first", () => {
    const extras = [
      wire("result", RESULT),
      wire("result", { ...RESULT, response: SECRET }),
      wire("result", { ...RESULT, status: "ERROR" }),
      wire("step_update", DONE),
      wire("init", INIT)
    ]
    expectStreams("protocol_violation", extras.map((extra) => [...stream(), extra]))
  })

  for (const parts of [
    ["init"],
    ["user"],
    ["done"],
    ["active", "done"],
    ["user", "active", "done"],
    ["result"]
  ] as const) {
    test(`refuses a stream without ${parts.join(", ")}`, () => {
      expectStreams("protocol_violation", [without(...parts)])
    })
  }

  for (const name of ["model", "model_id", "modelId"]) {
    test(`refuses a conflicting ${name} in every event`, () => {
      expectStreams("model_mismatch", everywhere({ [name]: OTHER_MODEL }))
    })
  }

  // The reader compares the envelope and the body. It does not look into deeper objects such as usage.
  test("refuses a model inside an object and one that contradicts its envelope in every event", () => {
    expectStreams("model_mismatch", everywhere({ model: { id: OTHER_MODEL } }))
    for (const part of PARTS) {
      expectStreams("model_mismatch", [
        stream(part, { model: OTHER_MODEL }, { model: MODEL }),
        stream(part, { model: MODEL }, { model: OTHER_MODEL })
      ])
    }
  })

  test("refuses another effort in every event", () => {
    for (const name of ["effort", "effortLevel", "effort_level"]) {
      for (const value of ["high", "XHIGH", null]) expectStreams("effort_mismatch", everywhere({ [name]: value }))
    }
  })

  test("refuses tools and subagents in every event", () => {
    for (const name of ["tool_info", "subagent_info"]) {
      for (const value of [{ name: SECRET }, null]) expectStreams("tool_use", everywhere({ [name]: value }))
    }
    const [init = ""] = stream()
    for (const name of ["tool_call", "subagent_call"]) {
      for (const body of [{}, { name: SECRET }, null]) {
        const event = wire(name, body)
        expectStreams("tool_use", [[event], [init, event], [...stream(), event]])
      }
    }
    for (const step_type of ["tool_call", "subagent_call", "AGENT_RESPONSE"]) {
      expectStreams("tool_use", [stream("active", { step_type }), stream("done", { step_type })])
    }
  })

  test("refuses an error in every event", () => {
    for (const error of [SECRET, { message: SECRET }]) expectStreams("service_failed", everywhere({ error }))
  })

  test("refuses an unproven model or permission mode at the first event", () => {
    for (const model of [OTHER_MODEL, "gemini-4-neon", "", 4, null, undefined]) {
      const [init = ""] = stream("init", { model })
      expect(codeOf(() => neonAnswerReader(MODEL).read(init)), init).toBe("model_mismatch")
    }
    for (const permission_mode of ["default", "STRICT", null, undefined]) {
      const [init = ""] = stream("init", { permission_mode })
      expect(codeOf(() => neonAnswerReader(MODEL).read(init)), init).toBe("protocol_violation")
    }
  })

  test("refuses a missing or changed conversation", () => {
    for (const part of ["user", "active", "done", "result"] as const) {
      for (const conversation_id of ["c-2", "", 7, null, undefined]) {
        expectStreams("protocol_violation", [stream(part, { conversation_id })])
      }
    }
  })

  test("refuses an unknown state and an answer that never ends", () => {
    for (const part of ["user", "active", "done"] as const) {
      for (const state of ["FAILED", "done", null, undefined]) {
        expectStreams("protocol_violation", [stream(part, { state })])
      }
    }
    expectStreams("protocol_violation", [stream("done", { state: "ACTIVE" })])
  })

  test("refuses a result without proof of one successful text turn", () => {
    for (const status of ["ERROR", "success", null, undefined]) {
      expectStreams("service_failed", [stream("result", { status })])
    }
    for (const num_turns of [0, 2, "1", null, undefined]) {
      expectStreams("protocol_violation", [stream("result", { num_turns })])
    }
    for (const response of ["", " \n", 42, [SECRET], { text: SECRET }, null, undefined]) {
      expectStreams("protocol_violation", [stream("result", { response })])
    }
  })

  test("refuses absent or malformed usage", () => {
    for (const usage of [undefined, null, SECRET, {}]) {
      expectStreams("protocol_violation", [stream("result", { usage })])
    }
    for (const output_tokens of [0, -1, "3897", true, null, undefined]) {
      expectStreams("protocol_violation", [stream("result", { usage: { ...TOKENS, output_tokens } })])
    }
  })

  test("refuses a token count that is not a whole number", () => {
    for (const output_tokens of [0.1, 1.5, 3896.999]) {
      expectStreams("protocol_violation", [stream("result", { usage: { ...TOKENS, output_tokens } })])
    }
    // JSON can spell a number that parses as infinity.
    const endless = stream().map((line) => line.replace('"output_tokens":3897', '"output_tokens":1e999'))
    expectStreams("protocol_violation", [endless])
  })
})

const says = (...lines: readonly string[]): Reply => ({ lines, clean: true })
const crashes = (...lines: readonly string[]): Reply => ({ lines, clean: false })
const cancels = (abort: AbortController): Reply => ({ lines: [], clean: true, abort })

const PREFLIGHT: readonly Step[] = ["codesign", "version", "login", "usage", "models"]
const REPLIES: Record<Step, Reply> = {
  codesign: says(),
  version: says("1.6.7"),
  login: says(signedIn(LOGIN)),
  usage: says(...USAGE.split("\n")),
  models: says(...CATALOG),
  ask: says(...stream())
}

function stepOf(program: string, args: readonly string[]): Step {
  if (program === "/usr/bin/codesign") return "codesign"
  const [first] = args
  if (first === "--version") return "version"
  return first === "login" || first === "usage" || first === "models" ? first : "ask"
}

const steps = (calls: readonly Call[]): Step[] => calls.map((call) => call.step)

/** Replaces the client. The replies for the changed step are used in turn and the last one repeats. */
function installClient(changed?: Step, ...replies: readonly Reply[]): Call[] {
  const calls: Call[] = []
  spyOn(shared, "trustedProgram").mockImplementation(async (program) => program)
  spyOn(shared, "requirePrivateState").mockImplementation(async () => {})
  spyOn(shared, "run").mockImplementation(async (session, task, signal) => {
    const step = stepOf(session.program, task.args)
    const turn = steps(calls).filter((name) => name === step).length
    calls.push({ step, args: task.args, input: task.input, env: session.env })
    const reply = (step === changed ? (replies[turn] ?? replies.at(-1)) : undefined) ?? REPLIES[step]
    reply.abort?.abort()
    if (signal.aborted) throw new WorkerError("cancelled")
    for (const line of reply.lines) task.onLine(line)
    return reply.clean
  })
  return calls
}

const REFUSALS: ReadonlyArray<readonly [step: Step, reply: Reply, code: WorkerErrorCode]> = [
  ["codesign", crashes(), "unsafe_program"],
  ["version", says(), "unsafe_program"],
  ["version", says("1.6.8"), "unsafe_program"],
  ["version", says("1.6.7", SECRET), "unsafe_program"],
  ["login", crashes(signedIn(LOGIN)), "login_unverified"],
  ["login", says("Not signed in."), "login_unverified"],
  ["login", says(signedIn(OTHER_LOGIN)), "login_mismatch"],
  ["usage", crashes(USAGE), "payer_mismatch"],
  ["usage", says(SECRET), "payer_mismatch"],
  ["usage", says(USED_UP), "service_failed"],
  ["models", crashes(...CATALOG), "catalog_unverified"],
  ["models", says(), "catalog_unverified"],
  ["models", says(...CATALOG, row("gemini-5-neon-xhigh")), "model_not_newest"]
]

const LATE_FAILURES: ReadonlyArray<
  readonly [label: string, step: Step, replies: readonly Reply[], code: WorkerErrorCode]
> = [
  ["an unclean exit after a full answer", "ask", [crashes(...stream())], "client_failed"],
  ["a stream without a result", "ask", [says(...without("result"))], "protocol_violation"],
  ["another runtime model", "ask", [says(...stream("init", { model: OTHER_MODEL }))], "model_mismatch"],
  ["another runtime effort", "ask", [says(...stream("done", { effort: "high" }))], "effort_mismatch"],
  ["a tool step", "ask", [says(...stream("active", { step_type: "tool_call" }))], "tool_use"],
  ["a service error", "ask", [says(...stream("result", { error: SECRET }))], "service_failed"],
  ["a switched login", "login", [says(signedIn(LOGIN)), says(signedIn(OTHER_LOGIN))], "login_mismatch"],
  ["a lost login", "login", [says(signedIn(LOGIN)), says()], "login_unverified"]
]

/** The adapter serves macOS only. */
describe.skipIf(process.platform !== "darwin")("attempt", () => {
  let root = ""
  let stateDir = ""

  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(os.tmpdir()), "neon-test-"))
    stateDir = join(root, "state")
    await mkdir(stateDir, { mode: 0o700 })
    // The profile of the developer must not decide the outcome.
    spyOn(os, "homedir").mockReturnValue(join(root, "home"))
  })

  afterEach(async () => {
    mock.restore()
    await rm(root, { recursive: true, force: true })
  })

  const reviewer = () => createNeonReviewer(options({ stateDir }))

  async function extend(name: string, text: string): Promise<void> {
    const path = join(root, ".agents", name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
  }

  test("inspects without a prompt", async () => {
    const calls = installClient()
    await reviewer().inspect(live())
    expect(steps(calls)).toEqual([...PREFLIGHT])
    expect(calls.every((call) => call.input === "")).toBe(true)
    expect(await readdir(stateDir)).toEqual([])
  })

  test("proves the route, is admitted once, then sends the prompt on standard input only", async () => {
    const calls = installClient()
    const before: Step[][] = []
    const answer = await reviewer().answer(SECRET, live(), async () => void before.push(steps(calls)))
    expect(answer).toEqual({ model: MODEL, effort: "xhigh", text: "No findings." })
    expect(before).toEqual([[...PREFLIGHT]])
    expect(steps(calls)).toEqual([...PREFLIGHT, "ask", "login"])
    for (const call of calls) {
      expect(Object.keys(call.env).sort()).toEqual(["HOME", "LOGNAME", "PATH", "TMPDIR", "USER"])
      expect(JSON.stringify([call.args, call.env])).not.toContain(SECRET)
      if (call.step !== "ask") expect(call.input).toBe("")
    }
    expect(await readdir(stateDir)).toEqual([])
  })

  test("asks for the exact model in a contained client", async () => {
    const calls = installClient()
    await reviewer().answer(SECRET, live(), async () => {})
    const args = calls.find((call) => call.step === "ask")?.args ?? []
    const valueOf = (flag: string): string => args[args.indexOf(flag) + 1] ?? ""
    expect(args).toContain("--sandbox")
    expect(args).toContain("--disable-slash-commands")
    expect([valueOf("--model"), valueOf("--effort")]).toEqual([MODEL, "xhigh"])
    expect(JSON.parse(valueOf("--settings"))).toMatchObject({
      useG1Credits: false,
      toolPermission: "strict",
      permissions: { deny: expect.arrayContaining(["write_file(*)", "command(*)", "mcp(*)"]) }
    })
  })

  test("sends any prompt unchanged as one line", async () => {
    const calls = installClient()
    const next = random(25)
    const prompts = Array.from({ length: 25 }, () => randomText(next))
    for (const prompt of prompts) await reviewer().answer(prompt, live(), async () => {})
    const inputs = calls.filter((call) => call.step === "ask").map((call) => call.input)
    expect(inputs.map((input) => JSON.parse(input))).toEqual(
      prompts.map((content) => ({ event: "user", message: { content } }))
    )
    expect(inputs.every((input) => input.indexOf("\n") === input.length - 1)).toBe(true)
  })

  for (const [step, reply, code] of REFUSALS) {
    test(`stops at ${step} with ${code} after ${reply.lines.length} lines and sends nothing`, async () => {
      const calls = installClient(step, reply)
      const admitted = mock(async () => {})
      for (const error of [
        await failure(reviewer().inspect(live())),
        await failure(reviewer().answer(SECRET, live(), admitted))
      ]) {
        expect([error.code, error.phase]).toEqual([code, "preflight"])
      }
      expect(steps(calls).at(-1)).toBe(step)
      expect(admitted).not.toHaveBeenCalled()
      expect(await readdir(stateDir)).toEqual([])
    })
  }

  for (const [label, step, replies, code] of LATE_FAILURES) {
    test(`reports possible spend after ${label}`, async () => {
      const calls = installClient(step, ...replies)
      const error = await failure(reviewer().answer(SECRET, live(), async () => {}))
      expect([error.code, error.phase]).toEqual([code, "sent"])
      expect(steps(calls).filter((name) => name === "ask")).toHaveLength(1)
      expect(await readdir(stateDir)).toEqual([])
    })
  }

  for (const [step, replies, code] of [
    ["login", [says(signedIn(LOGIN)), says(signedIn(LOGIN)), says(signedIn(OTHER_LOGIN))], "login_mismatch"],
    ["usage", [says(USAGE), says(usageText([]))], "payer_mismatch"],
    ["usage", [says(USAGE), says(USED_UP)], "service_failed"],
    ["models", [says(...CATALOG), says(...CATALOG, row("gemini-4.1-neon-low"))], "model_not_newest"]
  ] as const) {
    test(`checks ${step} again on the next attempt and reports ${code}`, async () => {
      const calls = installClient(step, ...replies)
      const worker = reviewer()
      await worker.answer(SECRET, live(), async () => {})
      const error = await failure(worker.answer(SECRET, live(), async () => {}))
      expect([error.code, error.phase]).toEqual([code, "preflight"])
      expect(steps(calls).filter((name) => name === "ask")).toHaveLength(1)
    })
  }

  for (const step of [...PREFLIGHT, "ask"] as const) {
    test(`stops when cancelled during ${step}`, async () => {
      const controller = new AbortController()
      const calls = installClient(step, cancels(controller))
      const admitted = mock(async () => {})
      const error = await failure(reviewer().answer(SECRET, controller.signal, admitted))
      expect([error.code, error.phase]).toEqual(["cancelled", step === "ask" ? "sent" : "preflight"])
      expect(admitted).toHaveBeenCalledTimes(step === "ask" ? 1 : 0)
      expect(steps(calls).at(-1)).toBe(step)
      expect(await readdir(stateDir)).toEqual([])
    })
  }

  test("returns no answer when cancelled during the last login check", async () => {
    const controller = new AbortController()
    installClient("login", says(signedIn(LOGIN)), cancels(controller))
    const error = await failure(reviewer().answer(SECRET, controller.signal, async () => {}))
    expect([error.code, error.phase]).toEqual(["cancelled", "sent"])
  })

  test("sends nothing when admission is refused or cancelled", async () => {
    const calls = installClient()
    const refused = await failure(reviewer().answer(SECRET, live(), async () => {
      throw new Error(SECRET)
    }))
    expect([refused.code, refused.phase]).toEqual(["admission_refused", "preflight"])
    const controller = new AbortController()
    const cancelled = await failure(reviewer().answer(SECRET, controller.signal, async () => controller.abort()))
    expect(cancelled.code).toBe("cancelled")
    expect(cancelled.phase).not.toBe("sent")
    expect(steps(calls)).not.toContain("ask")
  })

  for (const [name, text] of [
    ["hooks.json", '{"PreToolUse":["run"]}'],
    ["hooks.json", "{"],
    ["hooks.json", '{"PreToolUse":[{}]}'],
    ["mcp_config.json", '{"mcpServers":{"docs":{"command":"docs"}}}'],
    ["mcp_config.json", '{"mcpServers":{"docs":{}}}'],
    ["plugins/tool.json", "{}"]
  ] as const) {
    test(`runs nothing when ${name} holds ${text}`, async () => {
      await extend(name, text)
      const calls = installClient()
      const error = await failure(reviewer().inspect(live()))
      expect([error.code, error.phase]).toEqual(["unsafe_profile", "preflight"])
      expect(calls).toEqual([])
    })
  }

  test("accepts extension files that declare nothing", async () => {
    await extend("hooks.json", "\n")
    await extend("mcp_config.json", '{"mcpServers":{}}')
    await mkdir(join(root, ".agents", "plugins"))
    const calls = installClient()
    await reviewer().inspect(live())
    expect(steps(calls)).toEqual([...PREFLIGHT])
  })
})
