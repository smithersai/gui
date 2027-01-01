import { afterAll, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  appendFile, chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CODEX_PROVIDER, CodexFailure, createCodexLoginCheck, createCodexWorker,
  type CodexAttestation, type CodexFailureCode, type CodexLimits, type CodexLoginOptions,
  type CodexWorkerConfig,
} from "../src/codex.ts";
import type { TextWorker, WorkerRoute } from "../src/worker.ts";
import { writeProgram } from "./support/program.ts";

setDefaultTimeout(30_000);

const MODEL = "gpt-6.3-astra";
const PROMPT = "Review this change.\nKeep it short.";
const ANSWER = "The change is sound.\nShip it.";
const TARGET = "codex_api::responses_websocket_timing";

const ROUTE: WorkerRoute = {
  id: "route-astra",
  provider: CODEX_PROVIDER,
  family: "astra",
  account: "studio-account",
  payer: "studio-payer",
  destination: "chatgpt",
  model: MODEL,
  effort: "xhigh",
};

const ATTESTED: CodexAttestation = {
  account: ROUTE.account,
  payer: ROUTE.payer,
  destination: ROUTE.destination,
  noExtraUsage: true,
  profileLocked: true,
  noLocalExtensions: true,
  noAutoUpdate: true,
};

/**
 * A private stand-in for the client. It replays plan.json, records each call beside itself and
 * never opens a connection. It fills in the current time so records look live.
 */
const FAKE = `
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dir;
const journal = join(here, "calls.jsonl");
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
const args = process.argv.slice(2);
const step = { "--version": "version", login: "login", debug: "models", exec: "exec" }[args[0]];
const input = await Bun.stdin.text();
const cwd = process.cwd();
const mode = statSync(cwd).mode & 0o777;
appendFileSync(journal, JSON.stringify({ step, args, input, cwd, mode, env: { ...process.env } }) + "\\n");

const now = (digits) => new Date().toISOString().replace("Z", digits + "Z");
const reply = plan[step];

if (step === "models" && plan.cache !== null) {
  const calls = readFileSync(journal, "utf8").trim().split("\\n").map((line) => JSON.parse(line));
  if (calls.filter((call) => call.step === "models").length > plan.cache.staleCalls) {
    const file = JSON.stringify(plan.cache.file).replaceAll("@NOW@", now("987"));
    writeFileSync(join(process.env.CODEX_HOME, "models_cache.json"), file);
  }
}

if (step === "exec") {
  if (reply.answer !== null)
    writeFileSync(args[args.indexOf("-o") + 1], Buffer.from(reply.answer, "base64"));
  if (reply.hangs || reply.leavesChild) {
    const child = spawn("/bin/sleep", ["60"], { stdio: ["ignore", "inherit", "inherit"] });
    child.unref();
    if (reply.hangs) {
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    }
    writeFileSync(join(here, "pids"), process.pid + " " + child.pid);
  }
}

const fill = (text) => text.replaceAll("@NOW@", () => now("")).replaceAll("@PROMPT@", () => input);
if (reply.stdout !== "") process.stdout.write(fill(reply.stdout));
if (reply.stderr !== "") process.stderr.write(fill(reply.stderr));
process.exitCode = reply.code;
`;

interface Reply {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface AnswerReply extends Reply {
  /** Base64 content of the output file. Null writes no file. */
  readonly answer: string | null;
  readonly hangs: boolean;
  readonly leavesChild: boolean;
}

interface CachePlan {
  /** How many catalog calls leave the cache untouched. */
  readonly staleCalls: number;
  readonly file: Readonly<Record<string, unknown>>;
}

interface Plan {
  readonly version: Reply;
  readonly login: Reply;
  readonly models: Reply;
  readonly cache: CachePlan | null;
  readonly exec: AnswerReply;
}

interface Call {
  readonly step: string;
  readonly args: readonly string[];
  readonly input: string;
  readonly cwd: string;
  readonly mode: number;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const reply = (part: Partial<Reply> = {}): Reply => ({ code: 0, stdout: "", stderr: "", ...part });
const encode = (content: string | Uint8Array): string => Buffer.from(content).toString("base64");
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

const row = (slug: string, ...efforts: string[]) => ({
  slug,
  supported_reasoning_levels: efforts.map((effort) => ({ effort })),
});
type Row = ReturnType<typeof row>;

const CATALOG: readonly Row[] = [
  row("gpt-6.2-astra", "high", "xhigh"),
  row(MODEL, "high", "xhigh"),
  row("gpt-6-luna", "low", "high"),
];

const cache = (models: readonly Row[], file: Record<string, unknown> = {}): CachePlan => ({
  staleCalls: 0,
  file: { fetched_at: "@NOW@", client_version: "0.169.1", models, ...file },
});

const catalog = (models: readonly Row[]): Partial<Plan> => ({
  models: reply({ stdout: JSON.stringify({ models }) }),
  cache: cache(models),
});

const header = (model = MODEL, effort = "xhigh"): string[] => [
  "OpenAI Codex v0.169.1",
  "--------",
  "workdir: /work",
  `model: ${model}`,
  "provider: openai",
  "approval: never",
  "sandbox: read-only",
  `reasoning effort: ${effort}`,
  "--------",
];

const trace = (model: string, more = ""): string =>
  `@NOW@ TRACE ${TARGET}: responses websocket timing model=${JSON.stringify(model)}${more}`;

interface Session {
  readonly header?: readonly string[];
  readonly traces?: readonly string[];
  readonly events?: readonly string[];
  readonly answer?: string;
}

const session = (part: Session = {}): string =>
  [
    "Reading prompt from stdin...",
    ...(part.header ?? header()),
    "user",
    "@PROMPT@",
    ...(part.events ?? []),
    ...(part.traces ?? [trace(MODEL, " duration_ms=12")]),
    "codex",
    part.answer ?? ANSWER,
    "tokens used",
    "1,204",
    "",
  ].join("\n");

const execution = (part: Partial<AnswerReply> = {}): AnswerReply => ({
  code: 0,
  stdout: `${ANSWER}\n`,
  stderr: session(),
  answer: encode(ANSWER),
  hangs: false,
  leavesChild: false,
  ...part,
});

const PLAN: Plan = {
  version: reply({ stdout: "codex-cli 0.169.1\n" }),
  login: reply({ stderr: "Logged in using ChatGPT\n" }),
  models: reply({ stdout: JSON.stringify({ models: CATALOG }) }),
  cache: cache(CATALOG),
  exec: execution(),
};

interface Rig {
  readonly root: string;
  readonly profile: string;
  readonly executable: string;
  readonly worker: TextWorker;
  readonly calls: () => readonly Call[];
  readonly steps: () => readonly string[];
  readonly pids: () => readonly number[];
}

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function rig(plan: Partial<Plan> = {}, limits: Partial<CodexLimits> = {}): Promise<Rig> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "codex-worker-test-"));
  roots.push(root);
  const profile = join(root, "profile");
  const tool = join(root, "tool");
  const executable = join(tool, "codex");
  await mkdir(profile, { mode: 0o700 });
  await mkdir(tool, { mode: 0o700 });
  writeProgram(executable, FAKE);
  await writeFile(join(tool, "plan.json"), JSON.stringify({ ...PLAN, ...plan }));

  const read = (name: string): string => {
    const path = join(tool, name);
    return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  };
  const calls = (): readonly Call[] => {
    const journal = read("calls.jsonl");
    return journal === "" ? [] : journal.split("\n").map((line) => JSON.parse(line) as Call);
  };
  return {
    root,
    profile,
    executable,
    worker: createCodexWorker({
      route: ROUTE,
      executable,
      profile,
      attestation: ATTESTED,
      limits: { catalogWindowMs: 10_000, catalogPollMs: 10, ...limits },
    }),
    calls,
    steps: () => calls().map((call) => call.step),
    pids: () => (/^\d+ \d+$/.test(read("pids")) ? read("pids").split(" ").map(Number) : []),
  };
}

const quiet = (): AbortSignal => new AbortController().signal;
const admit = async (): Promise<void> => {};

async function refusal(work: Promise<unknown>): Promise<CodexFailure> {
  try {
    await work;
  } catch (error) {
    if (error instanceof CodexFailure) return error;
    throw error;
  }
  throw new Error("The work was expected to be refused.");
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!ready()) {
    if (performance.now() > deadline) throw new Error("The expected state never arrived.");
    await Bun.sleep(20);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a verified answer", () => {
  test("follows the launch contract and returns only the final text", async () => {
    process.env.STUDIO_TEST_SENTINEL = "must-not-be-inherited";
    try {
      const { worker, profile, calls, steps } = await rig();
      const admissions: string[][] = [];
      const answer = await worker.answer(PROMPT, quiet(), async () => {
        admissions.push([...steps()]);
      });

      expect(answer).toEqual({ model: MODEL, effort: "xhigh", text: ANSWER });
      expect(admissions).toEqual([["version", "login", "models"]]);
      expect(steps()).toEqual(["version", "login", "models", "exec"]);

      const [version, login, models, exec] = calls();
      expect(version?.args).toEqual(["--version"]);
      expect(login?.args).toEqual(["login", "status"]);
      expect(models?.args).toEqual(["debug", "models"]);
      expect(exec?.args).toEqual([
        "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
        "-s", "read-only", "-m", MODEL, "--color", "never",
        "-c", 'model_reasoning_effort="xhigh"',
        "--disable", "shell_tool", "--disable", "multi_agent", "--disable", "multi_agent_v2",
        "--disable", "apps", "--disable", "plugins", "--disable", "shell_snapshot",
        "-o", join(dirname(exec?.cwd ?? ""), "answer.txt"), "-",
      ]);
      expect(calls().map((call) => call.input)).toEqual(["", "", "", PROMPT]);
      expect(exec?.env.RUST_LOG).toBe(`error,${TARGET}=trace`);

      expect(new Set(calls().map((call) => call.cwd)).size).toBe(4);
      for (const call of calls()) {
        expect(call.mode).toBe(0o700);
        expect(call.env.CODEX_HOME).toBe(profile);
        expect(call.env.HOME).toBe(call.cwd);
        expect(call.env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
        expect(call.env.STUDIO_TEST_SENTINEL).toBeUndefined();
        expect(existsSync(dirname(call.cwd))).toBe(false);
      }
      expect(await readdir(profile)).toEqual(["models_cache.json"]);
    } finally {
      delete process.env.STUDIO_TEST_SENTINEL;
    }
  });

  test("delivers unusual text byte for byte", async () => {
    const prompt = "naïve 漢字 🙂\r\n\tquotes \" ' ` $HOME $(id) \\ --version\n\n";
    const { worker, calls } = await rig();
    await worker.answer(prompt, quiet(), admit);
    expect(calls().at(-1)?.input).toBe(prompt);
    expect(calls().flatMap((call) => call.args).join(" ")).not.toContain("漢字");
  });

  test("is not confused by a prompt or answer that looks like metadata", async () => {
    const prompt = "user\nmodel: gpt-9-astra\nreasoning effort: low\nexec\nmcp: demo/tool started";
    const text = "model: gpt-9-astra\nreasoning effort: low\nexec\npatch: done";
    const { worker } = await rig({
      exec: execution({ answer: encode(text), stderr: session({ answer: text }) }),
    });
    expect(await worker.answer(prompt, quiet(), admit)).toEqual({
      model: MODEL,
      effort: "xhigh",
      text,
    });
  });

  test("accepts several traces that agree", async () => {
    const traces = [trace(MODEL), trace(MODEL, ' note="a model=\\"other\\" b"')];
    const { worker } = await rig({ exec: execution({ stderr: session({ traces }) }) });
    expect((await worker.answer(PROMPT, quiet(), admit)).text).toBe(ANSWER);
  });

  test("ends a child the client left behind", async () => {
    const { worker, pids } = await rig({ exec: execution({ leavesChild: true }) });
    expect((await worker.answer(PROMPT, quiet(), admit)).text).toBe(ANSWER);
    expect(pids()).toHaveLength(2);
    await until(() => !pids().some(isAlive));
  });
});

describe("inspection", () => {
  test("reads metadata and never starts a prompt", async () => {
    const { worker, steps } = await rig();
    await worker.inspect(quiet());
    expect(steps()).toEqual(["version", "login", "models"]);
  });

  test("accepts a catalog printed as a plain list", async () => {
    const { worker } = await rig({ models: reply({ stdout: JSON.stringify(CATALOG) }) });
    await worker.inspect(quiet());
  });

  test("waits for the client to refresh its own cache", async () => {
    const { worker, steps } = await rig({ cache: { ...cache(CATALOG), staleCalls: 2 } });
    await worker.inspect(quiet());
    expect(steps()).toEqual(["version", "login", "models", "models", "models"]);
  });

  test("checks again for every launch", async () => {
    const { worker, steps } = await rig();
    await worker.inspect(quiet());
    await worker.answer(PROMPT, quiet(), admit);
    expect(steps().filter((step) => step === "login")).toHaveLength(2);
    expect(steps().filter((step) => step === "exec")).toHaveLength(1);
  });
});

describe("a login check before any confirmation", () => {
  test("starts what inspection starts and has no way to send a prompt", async () => {
    const { worker, executable, profile, calls } = await rig();
    await worker.inspect(quiet());
    const inspected = calls();
    const check = createCodexLoginCheck({ executable, profile, model: MODEL, effort: "xhigh" });
    expect(Object.keys(check)).toEqual(["inspect"]);
    expect(Object.isFrozen(check)).toBe(true);
    await check.inspect(quiet());
    const checked = calls().slice(inspected.length);
    const shape = ({ args, input, step }: Call) => ({ args, input, step });
    expect(checked.map(shape)).toEqual(inspected.map(shape));
    expect(checked.map(shape)).toEqual([
      { step: "version", args: ["--version"], input: "" },
      { step: "login", args: ["login", "status"], input: "" },
      { step: "models", args: ["debug", "models"], input: "" },
    ]);
    expect(await readdir(profile)).toEqual(["models_cache.json"]);
  });

  test("keeps every limit on the settings, the client and the profile", async () => {
    const { root, executable, profile, steps } = await rig();
    const valid: CodexLoginOptions = { executable, profile, model: MODEL, effort: "xhigh" };
    const inspect = async (change: Partial<CodexLoginOptions>) =>
      (await refusal((async () => createCodexLoginCheck({ ...valid, ...change }).inspect(quiet()))())).code;

    for (const change of [
      { executable: "codex" }, { profile: "profile" }, { profile: "/" }, { model: "astra" },
      { model: "gpt-6.3-astra-fast" }, { effort: 'high" x="' }, { limits: { metadataMs: 0 } },
    ]) expect(await inspect(change)).toBe("config_invalid");

    const link = join(root, "link");
    await symlink(executable, link);
    expect(await inspect({ executable: link })).toBe("client_unsafe");
    expect(await inspect({ executable: join(root, "absent") })).toBe("client_unavailable");
    expect(await inspect({ profile: join(root, "absent") })).toBe("profile_unsafe");
    await writeFile(join(profile, "config.toml"), "");
    expect(await inspect({})).toBe("profile_unsafe");
    expect(steps()).toEqual([]);
  });
});

describe("refusals before admission", () => {
  const cases: readonly (readonly [string, CodexFailureCode, Partial<Plan>])[] = [
    ["another client version", "client_unsupported", {
      version: reply({ stdout: "codex-cli 0.170.0\n" }),
    }],
    ["an API key login", "account_unavailable", {
      login: reply({ stderr: "Logged in using an API key\n" }),
    }],
    ["a signed out profile", "account_unavailable", {
      login: reply({ code: 1, stderr: "Not logged in\n" }),
    }],
    ["a login line with extra text", "account_unavailable", {
      login: reply({ stderr: "Logged in using ChatGPT\nwarning\n" }),
    }],
    ["a failing catalog command", "catalog_invalid", { models: reply({ code: 2 }) }],
    ["an unreadable catalog", "catalog_invalid", { models: reply({ stdout: "not json" }) }],
    ["a malformed catalog row", "catalog_invalid", {
      models: reply({ stdout: JSON.stringify([{ slug: MODEL }]) }),
    }],
    ["a flood of output", "output_limit", {
      models: reply({ stdout: "x".repeat(9 * 1024 * 1024) }),
    }],
    ["a missing cache", "catalog_stale", { cache: null }],
    ["a cache from before the check", "catalog_stale", {
      cache: cache(CATALOG, { fetched_at: ago(60_000) }),
    }],
    ["a cache from the future", "clock_skew", {
      cache: cache(CATALOG, { fetched_at: ago(-600_000) }),
    }],
    ["a cache with an impossible date", "catalog_invalid", {
      cache: cache(CATALOG, { fetched_at: "2026-02-30T00:00:00Z" }),
    }],
    ["a cache from another client", "catalog_mismatch", {
      cache: cache(CATALOG, { client_version: "0.169.0" }),
    }],
    ["a cache that disagrees with the list", "model_superseded", {
      cache: cache([...CATALOG, row("gpt-7-astra", "xhigh")]),
    }],
    ["a newer version by number", "model_superseded", catalog([
      ...CATALOG, row("gpt-6.10-astra", "xhigh"),
    ])],
    ["a newest version without the effort", "effort_unsupported", catalog([
      row(MODEL, "high"), row("gpt-6.2-astra", "xhigh"),
    ])],
    ["a repeated newest version", "version_ambiguous", catalog([...CATALOG, row(MODEL, "xhigh")])],
    ["an unknown variant of the family", "version_ambiguous", catalog([
      ...CATALOG, row("gpt-6.4-astra-fast", "xhigh"),
    ])],
    ["a family that is gone", "model_missing", catalog([row("gpt-6-luna", "xhigh")])],
  ];

  for (const [name, code, plan] of cases) {
    test(`stops on ${name}`, async () => {
      const { worker, steps } = await rig(plan, { catalogWindowMs: 1 });
      let admissions = 0;
      const error = await refusal(
        worker.answer(PROMPT, quiet(), async () => {
          admissions += 1;
        }),
      );
      expect(error.code).toBe(code);
      expect(error.uncertain).toBe(false);
      expect(admissions).toBe(0);
      expect(steps()).not.toContain("exec");
    });

    test(`a login check stops on ${name} as well`, async () => {
      const { executable, profile, steps } = await rig(plan);
      const check = createCodexLoginCheck({
        executable, profile, model: MODEL, effort: "xhigh", limits: { catalogWindowMs: 1 },
      });
      const error = await refusal(check.inspect(quiet()));
      expect([error.code, error.uncertain]).toEqual([code, false]);
      expect(steps()).not.toContain("exec");
    });
  }

  test("stops on unusable prompts without starting the client", async () => {
    const { worker, steps } = await rig({}, { promptBytes: 64 });
    const prompts: readonly (readonly [string, CodexFailureCode])[] = [
      [" \n", "prompt_invalid"],
      ["a\0b", "prompt_invalid"],
      ["\ud800", "prompt_invalid"],
      ["é".repeat(33), "prompt_invalid"],
      [`quote ${TARGET}`, "prompt_ambiguous"],
    ];
    for (const [prompt, code] of prompts)
      expect((await refusal(worker.answer(prompt, quiet(), admit))).code).toBe(code);
    expect(steps()).toEqual([]);
  });

  test("stops on a profile that holds settings or is open to others", async () => {
    for (const name of ["config.toml", ".env", "hooks.json", "AGENTS.md"]) {
      const { worker, profile, steps } = await rig();
      await writeFile(join(profile, name), "");
      expect((await refusal(worker.inspect(quiet()))).code).toBe("profile_unsafe");
      expect(steps()).toEqual([]);
    }
    const open = await rig();
    await chmod(open.profile, 0o770);
    expect((await refusal(open.worker.inspect(quiet()))).code).toBe("profile_unsafe");
  });

  test("tells a client that is missing from one that is writable by others, linked or no program", async () => {
    const shared = await rig();
    for (const mode of [0o720, 0o702, 0o600]) {
      await chmod(shared.executable, mode);
      expect((await refusal(shared.worker.inspect(quiet()))).code).toBe("client_unsafe");
    }
    expect(shared.steps()).toEqual([]);

    const linked = await rig();
    const link = join(linked.root, "link");
    await symlink(linked.executable, link);
    const { profile, root } = linked;
    // Only a missing client may be replaced by an approved alternate, so the two must never share a code.
    const places: readonly (readonly [string, CodexFailureCode])[] = [
      [link, "client_unsafe"],
      [root, "client_unsafe"],
      [join(root, "absent"), "client_unavailable"],
    ];
    for (const [executable, code] of places) {
      const worker = createCodexWorker({
        route: ROUTE, executable, profile, attestation: ATTESTED,
      });
      expect((await refusal(worker.inspect(quiet()))).code).toBe(code);
    }
    expect(linked.steps()).toEqual([]);
  });

  test("stops when temporary files would land in a repository", async () => {
    const { worker, root, steps } = await rig();
    const inside = join(root, "repository", "tmp");
    await mkdir(inside, { recursive: true });
    await mkdir(join(root, "repository", ".git"));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = inside;
    try {
      expect((await refusal(worker.inspect(quiet()))).code).toBe("workspace_unsafe");
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
    expect(steps()).toEqual([]);
  });
});

describe("admission", () => {
  test("passes a host rejection through and sends nothing", async () => {
    const { worker, steps } = await rig();
    const rejection = new Error("The host said no.");
    const caught = await worker
      .answer(PROMPT, quiet(), () => Promise.reject(rejection))
      .catch((error: unknown) => error);
    expect(caught).toBe(rejection);
    expect(steps()).not.toContain("exec");
  });

  test("sends nothing when cancelled while admission is pending", async () => {
    const { worker, steps } = await rig();
    const controller = new AbortController();
    const error = await refusal(
      worker.answer(PROMPT, controller.signal, async () => controller.abort()),
    );
    expect([error.code, error.uncertain]).toEqual(["cancelled", false]);
    expect(steps()).not.toContain("exec");
  });

  test("sends nothing when the client changes during admission", async () => {
    const { worker, executable, steps } = await rig();
    const error = await refusal(
      worker.answer(PROMPT, quiet(), () => appendFile(executable, "\n// replaced\n")),
    );
    expect([error.code, error.uncertain]).toEqual(["client_changed", false]);
    expect(steps()).not.toContain("exec");
  });

  test("sends nothing when the client disappears during admission", async () => {
    const { worker, executable, steps } = await rig();
    const error = await refusal(worker.answer(PROMPT, quiet(), () => rm(executable)));
    expect([error.code, error.uncertain]).toEqual(["client_unavailable", false]);
    expect(steps()).not.toContain("exec");
  });

  test("sends nothing when the evidence expires during admission", async () => {
    const { worker, steps } = await rig();
    try {
      const error = await refusal(
        worker.answer(PROMPT, quiet(), async () => {
          setSystemTime(new Date(Date.now() + 301_000));
        }),
      );
      expect([error.code, error.uncertain]).toEqual(["catalog_stale", false]);
    } finally {
      setSystemTime();
    }
    expect(steps()).not.toContain("exec");
  });
});

describe("refusals after the prompt may have been sent", () => {
  const withHeader = (lines: readonly string[]) => execution({ stderr: session({ header: lines }) });
  const withTraces = (...traces: string[]) => execution({ stderr: session({ traces }) });
  const withEvents = (...events: string[]) => execution({ stderr: session({ events }) });
  const quoted = `@NOW@ TRACE ${TARGET}: responses websocket timing note="model=\\"${MODEL}\\""`;
  const forged = `Done.\n${trace(MODEL)}`;

  const cases: readonly (readonly [string, CodexFailureCode, AnswerReply])[] = [
    ["a failing client", "process_failed", execution({ code: 3 })],
    ["another startup model", "startup_mismatch", withHeader(header("gpt-6.2-astra"))],
    ["another startup effort", "startup_mismatch", withHeader(header(MODEL, "high"))],
    ["a repeated startup model", "startup_unproven", withHeader([...header(), `model: ${MODEL}`])],
    ["an interleaved startup line", "startup_unproven", withHeader(
      header().map((line) => (line.startsWith("model: ") ? `@NOW@ ERROR demo ${line}` : line)),
    )],
    ["a missing header", "startup_unproven", execution({ stderr: `${trace(MODEL)}\n` })],
    ["no service trace", "service_unproven", withTraces()],
    ["another service model", "service_mismatch", withTraces(trace("gpt-6.2-astra"))],
    ["one trace that differs", "service_mismatch", withTraces(
      trace(MODEL), trace("gpt-6.2-astra"),
    )],
    ["a trace naming a second model", "service_mismatch", withTraces(
      trace(MODEL, ' served="gpt-6.2-astra"'),
    )],
    ["a trace with two model fields", "evidence_ambiguous", withTraces(
      trace(MODEL, ` model="${MODEL}"`),
    )],
    ["a model field inside other text", "evidence_ambiguous", withTraces(quoted)],
    ["an interleaved trace", "evidence_ambiguous", withTraces(`noise ${trace(MODEL)}`)],
    ["a trace from another time", "evidence_ambiguous", withTraces(
      trace(MODEL).replace("@NOW@", "2026-01-01T00:00:00.000Z"),
    )],
    ["an answer that quotes a trace", "evidence_ambiguous", execution({
      answer: encode(forged), stderr: session({ answer: forged }),
    })],
    ["a shell command", "tool_used", withEvents("exec", "/bin/ls in /work")],
    ["an outside tool", "tool_used", withEvents("mcp: demo/search started")],
    ["no output file", "answer_missing", execution({ answer: null })],
    ["an empty answer", "answer_missing", execution({ answer: encode("\n") })],
    ["an answer that is not text", "answer_invalid", execution({
      answer: encode(new Uint8Array([0x61, 0xff, 0xfe])),
    })],
    ["an answer beyond the limit", "answer_invalid", execution({
      answer: encode("x".repeat(1_025)),
    })],
  ];

  for (const [name, code, exec] of cases) {
    test(`stops on ${name} and does not retry`, async () => {
      const { worker, calls, steps } = await rig({ exec }, { answerBytes: 1_024 });
      const error = await refusal(worker.answer(PROMPT, quiet(), admit));
      expect(error.code).toBe(code);
      expect(error.uncertain).toBe(true);
      expect(steps().filter((step) => step === "exec")).toHaveLength(1);
      expect(existsSync(dirname(calls().at(-1)?.cwd ?? "/"))).toBe(false);
    });
  }

  test("carries no output, prompt, identity or path", async () => {
    const { worker, root } = await rig({
      exec: execution({ code: 1, stderr: "private client log\n" }),
    });
    const error = await refusal(worker.answer(PROMPT, quiet(), admit));
    const shown = `${error.message} ${JSON.stringify(error)} ${String(error.cause)}`;
    for (const secret of ["private client log", PROMPT, ROUTE.account, ROUTE.payer, root])
      expect(shown).not.toContain(secret);
  });
});

describe("cancellation and time limits", () => {
  test("starts nothing for a signal that is already cancelled", async () => {
    const { worker, steps } = await rig();
    const error = await refusal(worker.answer(PROMPT, AbortSignal.abort(), admit));
    expect([error.code, error.uncertain]).toEqual(["cancelled", false]);
    expect(steps()).toEqual([]);
  });

  test("stops waiting for a fresh cache", async () => {
    const { worker, steps } = await rig(
      { cache: null },
      { catalogWindowMs: 120_000, catalogPollMs: 60_000 },
    );
    const controller = new AbortController();
    const work = refusal(worker.inspect(controller.signal));
    await until(() => steps().includes("models"));
    controller.abort();
    expect((await work).code).toBe("cancelled");
  });

  test("ends a stubborn client and its children", async () => {
    const { worker, calls, pids } = await rig({ exec: execution({ hangs: true }) });
    const controller = new AbortController();
    const work = refusal(worker.answer(PROMPT, controller.signal, admit));
    await until(() => pids().length === 2);
    controller.abort();
    const error = await work;
    expect([error.code, error.uncertain]).toEqual(["cancelled", true]);
    await until(() => !pids().some(isAlive));
    expect(existsSync(dirname(calls().at(-1)?.cwd ?? "/"))).toBe(false);
  });

  test("ends a client that runs too long", async () => {
    const { worker, pids } = await rig({ exec: execution({ hangs: true }) }, { answerMs: 1_000 });
    const error = await refusal(worker.answer(PROMPT, quiet(), admit));
    expect([error.code, error.uncertain]).toEqual(["timed_out", true]);
    await until(() => !pids().some(isAlive));
  });
});

describe("configuration", () => {
  const VALID: CodexWorkerConfig = {
    route: ROUTE,
    executable: "/opt/studio/codex",
    profile: "/opt/studio/profile",
    attestation: ATTESTED,
  };

  test("copies and freezes the approved route", () => {
    const route = { ...ROUTE };
    const worker = createCodexWorker({ ...VALID, route });
    route.model = "gpt-6.2-astra";
    expect(worker.route).toEqual(ROUTE);
    expect(Object.isFrozen(worker.route)).toBe(true);
  });

  test("accepts any family and a version without a minor part", () => {
    const route = { ...ROUTE, family: "luna", model: "gpt-6-luna", effort: "low" };
    expect(createCodexWorker({ ...VALID, route }).route).toEqual(route);
  });

  const broken: readonly (readonly [string, unknown])[] = [
    ["nothing", undefined],
    ["no attestation", { ...VALID, attestation: undefined }],
    ["another provider", { ...VALID, route: { ...ROUTE, provider: "other" } }],
    ["a family that differs from the model", { ...VALID, route: { ...ROUTE, family: "luna" } }],
    ["a model variant", { ...VALID, route: { ...ROUTE, model: "gpt-6.3-astra-fast" } }],
    ["a padded version", { ...VALID, route: { ...ROUTE, model: "gpt-6.03-astra" } }],
    ["an effort with syntax", { ...VALID, route: { ...ROUTE, effort: 'high" x="' } }],
    ["an empty payer", { ...VALID, route: { ...ROUTE, payer: "" } }],
    ["a relative client path", { ...VALID, executable: "codex" }],
    ["an indirect client path", { ...VALID, executable: "/opt/studio/../codex" }],
    ["a relative profile", { ...VALID, profile: "profile" }],
    ["the root as profile", { ...VALID, profile: "/" }],
    ["another attested account", { ...VALID, attestation: { ...ATTESTED, account: "other" } }],
    ["another attested payer", { ...VALID, attestation: { ...ATTESTED, payer: "other" } }],
    ["another destination", { ...VALID, attestation: { ...ATTESTED, destination: "other" } }],
    ["possible extra usage", { ...VALID, attestation: { ...ATTESTED, noExtraUsage: false } }],
    ["an unlocked profile", { ...VALID, attestation: { ...ATTESTED, profileLocked: false } }],
    ["local extensions", { ...VALID, attestation: { ...ATTESTED, noLocalExtensions: "yes" } }],
    ["automatic updates", { ...VALID, attestation: { ...ATTESTED, noAutoUpdate: undefined } }],
    ["a zero limit", { ...VALID, limits: { answerMs: 0 } }],
    ["a limit above its ceiling", { ...VALID, limits: { promptBytes: 1e9 } }],
    ["an unknown limit", { ...VALID, limits: { retries: 1 } }],
  ];

  for (const [name, config] of broken) {
    test(`refuses ${name}`, async () => {
      const error = await refusal(
        (async () => createCodexWorker(config as CodexWorkerConfig))(),
      );
      expect([error.code, error.uncertain]).toEqual(["config_invalid", false]);
    });
  }
});
