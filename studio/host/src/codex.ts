/**
 * A text worker for one ChatGPT account through the official Codex client.
 *
 * The operator names one client binary, one dedicated profile directory and one payer. Every
 * launch checks the client version, the login, the live catalog, the startup header and the
 * service trace. Anything missing, ambiguous or different stops the attempt. Nothing here
 * chooses another model, retries a prompt, changes the login or reads a credential.
 *
 * Before anyone attests, `createCodexLoginCheck` runs the same checks up to the live catalog. It returns
 * an object that can only inspect, so it cannot send a prompt and it approves nothing for the host.
 *
 * Remaining limits
 * 1. The client reports only that a ChatGPT login exists. Which person, payer and usage limit
 *    stand behind it comes from the operator's attestation.
 * 2. The service trace proves the model. Effort is proven only as the setting the client
 *    reported at startup, because the service does not report it back.
 * 3. The client refreshes its catalog when its own cache expires. A launch may therefore wait
 *    for most of `catalogWindowMs` before current evidence exists.
 * 4. Model commentary shares a stream with the trace. A prompt or answer that names the trace is
 *    refused. Commentary that forges a complete trace with a current time would pass if the
 *    real trace were absent.
 * 5. Machine wide Codex settings outside the profile are covered by the attestation only.
 * 6. The clean PATH cannot find a Node launcher, so `executable` must be the native binary.
 * 7. Children are ended when the host exits normally. A host that is killed cannot end them.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LoginCheck, ServiceAnswer, TextWorker, WorkerRoute } from "./worker.ts";

/** The only client release whose output format has been observed. */
export const CODEX_VERSION = "0.169.1";
export const CODEX_PROVIDER = "openai";

const FAILURE_TEXT = {
  config_invalid: "The Codex connection settings are incomplete or unsafe.",
  prompt_invalid: "The prompt is empty, too large or not valid text.",
  prompt_ambiguous: "The prompt contains text that could pass for a Codex service record.",
  cancelled: "The work was cancelled.",
  timed_out: "The Codex client took too long.",
  output_limit: "The Codex client produced too much output.",
  client_unavailable: "The Codex client is missing or could not start.",
  client_unsafe: "The Codex client is not a regular program file or can be changed by others.",
  client_unsupported: "This Codex client version is not supported.",
  client_changed: "The Codex client changed after it was checked.",
  profile_unsafe: "The Codex profile is missing, writable by others or holds local settings.",
  workspace_unsafe: "A private working directory outside repositories is not available.",
  account_unavailable: "The Codex profile is not signed in with ChatGPT.",
  catalog_invalid: "The model catalog could not be read.",
  catalog_mismatch: "The model catalog belongs to another client version.",
  catalog_stale: "The model catalog could not be confirmed as current.",
  clock_skew: "The model catalog is dated in the future.",
  model_missing: "The approved model is not in the current catalog.",
  model_superseded: "A newer model exists in this family and needs approval.",
  version_ambiguous: "The newest model in this family is ambiguous.",
  effort_unsupported: "The approved model does not offer the approved effort.",
  process_failed: "The Codex client ended with an error.",
  startup_unproven: "The Codex client did not clearly report its model and effort.",
  startup_mismatch: "The Codex client started with another model or effort.",
  service_unproven: "The service did not report which model answered.",
  service_mismatch: "The service answered with another model.",
  evidence_ambiguous: "The service records could not be told apart from other text.",
  tool_used: "The Codex client reported tool use, which is not allowed.",
  answer_missing: "The Codex client returned no answer.",
  answer_invalid: "The answer is too large or not valid text.",
  cleanup_failed: "Private working files could not be removed.",
  internal: "The Codex connection failed unexpectedly.",
} as const;
export type CodexFailureCode = keyof typeof FAILURE_TEXT;

/** A failure that never carries client output, prompt text, identity or paths. */
export class CodexFailure extends Error {
  override readonly name = "CodexFailure";
  readonly code: CodexFailureCode;
  /** True once the prompt may have left this machine, so usage may have been spent. */
  readonly uncertain: boolean;

  constructor(code: CodexFailureCode, uncertain = false) {
    super(FAILURE_TEXT[code]);
    this.code = code;
    this.uncertain = uncertain;
  }
}

/** Facts the client cannot report. The operator confirms each one for this exact profile. */
export interface CodexAttestation {
  /** The account signed in to the profile. It must equal the route account. */
  readonly account: string;
  /** Who pays for that account. It must equal the route payer. */
  readonly payer: string;
  /** Where prompts go. It must equal the route destination. */
  readonly destination: string;
  /** The account cannot spend beyond its included usage. */
  readonly noExtraUsage: true;
  /** Nothing else signs in, signs out or edits the profile while the host runs. */
  readonly profileLocked: true;
  /** No tools, settings, MCP servers or hooks apply to this profile or machine. */
  readonly noLocalExtensions: true;
  /** Nothing replaces the client binary by itself. */
  readonly noAutoUpdate: true;
}

export interface CodexLimits {
  readonly promptBytes: number;
  readonly answerBytes: number;
  /** Longest time one prompt may run. */
  readonly answerMs: number;
  /** Longest time one metadata command may run. */
  readonly metadataMs: number;
  /** Longest wait for the client to refresh its own catalog. */
  readonly catalogWindowMs: number;
  readonly catalogPollMs: number;
}

export interface CodexWorkerConfig {
  readonly route: WorkerRoute;
  /** Absolute path of the native client binary itself, not a link to it. */
  readonly executable: string;
  /** Absolute path of the dedicated profile directory. */
  readonly profile: string;
  readonly attestation: CodexAttestation;
  readonly limits?: Partial<CodexLimits>;
}

/** What the client proves by itself. It names no account or payer, so it needs no attestation. */
export type CodexLoginOptions =
  & Pick<CodexWorkerConfig, "executable" | "profile" | "limits">
  & Pick<WorkerRoute, "model" | "effort">;

const MIB = 1024 * 1024;

export const CODEX_DEFAULT_LIMITS: CodexLimits = {
  promptBytes: 2 * MIB,
  answerBytes: 2 * MIB,
  answerMs: 30 * 60_000,
  metadataMs: 30_000,
  catalogWindowMs: 330_000,
  catalogPollMs: 10_000,
};

const LIMIT_CEILINGS: CodexLimits = {
  promptBytes: 8 * MIB,
  answerBytes: 8 * MIB,
  answerMs: 4 * 60 * 60_000,
  metadataMs: 120_000,
  catalogWindowMs: 600_000,
  catalogPollMs: 60_000,
};

const METADATA_BYTES = 8 * MIB;
const LOG_BYTES = 64 * MIB;
const CATALOG_ROWS = 1_024;
const CATALOG_MAX_AGE_MS = 300_000;
const CLOCK_SKEW_MS = 5_000;
const KILL_GRACE_MS = 2_000;
const LABEL_LENGTH = 256;
const WRITABLE_BY_OTHERS = 0o022;

const CLEAN_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const LOGIN_LINE = "Logged in using ChatGPT";
const TRACE_TARGET = "codex_api::responses_websocket_timing";
const QUIET_LOG = "error";
const ANSWER_LOG = `error,${TRACE_TARGET}=trace`;

const DISABLED_FEATURES = [
  "shell_tool", "multi_agent", "multi_agent_v2", "apps", "plugins", "shell_snapshot",
] as const;

/** Files that would change how the client behaves. They are looked up by name and never read. */
const LOCAL_SETTINGS = [
  "config.toml", "managed_config.toml", ".env", "hooks.json", "AGENTS.md", "AGENTS.override.md",
] as const;
const REPOSITORY_MARKERS = [".git", ".jj", ".hg"] as const;

const SLUG = /^gpt-(0|[1-9]\d{0,3})(?:\.(0|[1-9]\d{0,3}))?-([a-z][a-z0-9]{0,31})$/;
const EFFORT = /^[a-z][a-z_-]{0,31}$/;
const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;
const TRACE_LINE =
  /^(\S+) +TRACE codex_api::responses_websocket_timing: responses websocket timing (.+)$/;
/** Matches a model field, or skips a whole quoted value so its contents are never a field. */
const TRACE_FIELD = /(?:^|\s)model=("(?:[^"\\]|\\.)*")(?=\s|$)|"(?:[^"\\]|\\.)*"/g;
const TOOL_USE =
  /^(?:exec|apply patch|file update.*|tool \S+\(.*|(?:mcp|web search|patch|collab|hook): .*)$/;

/** All that the checks before admission read. */
interface Target {
  readonly route: Pick<WorkerRoute, "family" | "model" | "effort">;
  readonly executable: string;
  readonly profile: string;
  readonly limits: CodexLimits;
}

/** Only `readConfig` makes one, and only with every attestation. */
interface Settings extends Target {
  readonly route: WorkerRoute;
}

interface Slug {
  readonly major: number;
  readonly minor: number;
  readonly family: string;
}

interface Model {
  readonly slug: string;
  readonly efforts: readonly string[];
}

interface CachedCatalog {
  readonly fetchedAt: number;
  readonly models: readonly Model[];
}

/** What one preflight proved. Both parts are checked again just before the prompt is sent. */
interface Evidence {
  readonly client: string;
  readonly fetchedAt: number;
}

interface Workspace {
  readonly root: string;
  readonly cwd: string;
  readonly output: string;
}

interface Command {
  readonly args: readonly string[];
  readonly input: string;
  readonly log: string;
  readonly outputBytes: number;
  readonly timeoutMs: number;
  readonly started?: () => void;
}

interface Job extends Command {
  readonly executable: string;
  readonly profile: string;
  readonly cwd: string;
}

interface Finished {
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

interface AnswerRun {
  readonly log: string;
  readonly prompt: string;
  readonly text: string;
  readonly startedAt: number;
  readonly endedAt: number;
}

const toFailure = (error: unknown, uncertain: boolean): CodexFailure =>
  new CodexFailure(error instanceof CodexFailure ? error.code : "internal", uncertain);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const isLabel = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= LABEL_LENGTH &&
  value.trim() === value &&
  !/\p{Cc}/u.test(value);

const isPlainPath = (value: unknown): value is string =>
  typeof value === "string" &&
  !/\p{Cc}/u.test(value) &&
  isAbsolute(value) &&
  resolve(value) === value &&
  dirname(value) !== value;

function parseSlug(slug: string): Slug | null {
  const match = SLUG.exec(slug);
  if (match === null) return null;
  return { major: Number(match[1]), minor: Number(match[2] ?? 0), family: match[3] ?? "" };
}

/** Reads a UTC instant and truncates any finer fraction to whole milliseconds. */
function parseInstant(text: string): number | null {
  const match = INSTANT.exec(text);
  if (match === null) return null;
  const exact = `${match[1]}.${(match[2] ?? "").slice(0, 3).padEnd(3, "0")}Z`;
  const instant = Date.parse(exact);
  return Number.isFinite(instant) && new Date(instant).toISOString() === exact ? instant : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function decodeText(bytes: Buffer, refusal: CodexFailureCode): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CodexFailure(refusal);
  }
}

function isTarget({ route, executable, profile, limits }: Target): boolean {
  const { family, model, effort } = route;
  const limitsHold = Object.entries(limits).every(
    ([name, value]) =>
      Object.hasOwn(LIMIT_CEILINGS, name) &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= LIMIT_CEILINGS[name as keyof CodexLimits],
  );
  const pinHolds =
    [family, model, effort].every(isLabel) &&
    parseSlug(model)?.family === family &&
    EFFORT.test(effort);
  return limitsHold && pinHolds && isPlainPath(executable) && isPlainPath(profile);
}

function readTarget({ executable, profile, model, effort, limits }: CodexLoginOptions): Target {
  const family = parseSlug(model)?.family ?? "";
  const target: Target = {
    route: Object.freeze({ family, model, effort }),
    executable,
    profile,
    limits: { ...CODEX_DEFAULT_LIMITS, ...limits },
  };
  if (!isTarget(target)) throw new CodexFailure("config_invalid");
  return target;
}

function readConfig(config: CodexWorkerConfig): Settings {
  const { executable, profile, attestation } = config;
  const { id, provider, family, account, payer, destination, model, effort } = config.route;
  const limits: CodexLimits = { ...CODEX_DEFAULT_LIMITS, ...config.limits };
  const route = Object.freeze({ id, provider, family, account, payer, destination, model, effort });
  const settings: Settings = { route, executable, profile, limits };
  const routeHolds = Object.values(route).every(isLabel) && provider === CODEX_PROVIDER;
  const attested =
    attestation.account === account &&
    attestation.payer === payer &&
    attestation.destination === destination &&
    attestation.noExtraUsage === true &&
    attestation.profileLocked === true &&
    attestation.noLocalExtensions === true &&
    attestation.noAutoUpdate === true;
  if (!isTarget(settings) || !routeHolds || !attested) throw new CodexFailure("config_invalid");
  return settings;
}

function confirmPrompt(prompt: string, limit: number): void {
  if (
    prompt.trim() === "" ||
    prompt.includes("\0") ||
    !prompt.isWellFormed() ||
    Buffer.byteLength(prompt) > limit
  ) throw new CodexFailure("prompt_invalid");
  if (prompt.includes(TRACE_TARGET)) throw new CodexFailure("prompt_ambiguous");
}

function confirmActive(signal: AbortSignal): void {
  if (signal.aborted) throw new CodexFailure("cancelled");
}

/** Any error other than a missing file counts as present, so an unreadable place is refused. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return !isMissing(error);
  }
}

/** Checks the binary and the profile, and returns an identity for the exact binary seen. */
async function confirmInstallation({ executable, profile }: Target): Promise<string> {
  const uid = process.getuid?.();
  // A client that is gone is only unavailable. One that others can change is a danger, so nothing stands in for it.
  const binary = await lstat(executable).catch((error: unknown) => {
    throw new CodexFailure(isMissing(error) ? "client_unavailable" : "client_unsafe");
  });
  if (
    !binary.isFile() ||
    (binary.mode & 0o111) === 0 ||
    (binary.mode & WRITABLE_BY_OTHERS) !== 0 ||
    (binary.uid !== uid && binary.uid !== 0)
  ) throw new CodexFailure("client_unsafe");

  const home = await lstat(profile).catch(() => null);
  if (
    home === null ||
    !home.isDirectory() ||
    (home.mode & WRITABLE_BY_OTHERS) !== 0 ||
    home.uid !== uid
  ) throw new CodexFailure("profile_unsafe");
  for (const name of LOCAL_SETTINGS) {
    if (await exists(join(profile, name))) throw new CodexFailure("profile_unsafe");
  }
  return [binary.dev, binary.ino, binary.size, binary.mtimeMs, binary.ctimeMs].join(" ");
}

async function createWorkspace(): Promise<Workspace> {
  try {
    const parent = await realpath(tmpdir());
    for (let place = parent; ; place = dirname(place)) {
      for (const marker of REPOSITORY_MARKERS) {
        if (await exists(join(place, marker))) throw new CodexFailure("workspace_unsafe");
      }
      if (dirname(place) === place) break;
    }
    const root = await mkdtemp(join(parent, "studio-codex-"));
    const cwd = join(root, "work");
    await mkdir(cwd, { mode: 0o700 });
    return { root, cwd, output: join(root, "answer.txt") };
  } catch {
    throw new CodexFailure("workspace_unsafe");
  }
}

async function withWorkspace<T>(use: (space: Workspace) => Promise<T>): Promise<T> {
  const space = await createWorkspace();
  const discard = () => rm(space.root, { recursive: true, force: true, maxRetries: 3 });
  let result: T;
  try {
    result = await use(space);
  } catch (error) {
    await discard().catch(() => undefined);
    throw error;
  }
  await discard().catch(() => {
    throw new CodexFailure("cleanup_failed");
  });
  return result;
}

/** Returns null when the file does not exist. */
async function readBounded(
  path: string,
  limit: number,
  refusal: CodexFailureCode,
): Promise<Buffer | null> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw new CodexFailure(refusal);
  });
  if (file === null) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new CodexFailure(refusal);
    const bytes = await file.readFile();
    if (bytes.length > limit) throw new CodexFailure(refusal);
    return bytes;
  } finally {
    await file.close();
  }
}

/** Every client runs in its own process group, so one signal reaches all of its children. */
const liveGroups = new Set<number>();

function signalGroup(pid: number | undefined, name: "SIGTERM" | "SIGKILL"): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, name);
  } catch {
    // The group has already ended.
  }
}

process.on("exit", () => {
  for (const pid of liveGroups) signalGroup(pid, "SIGKILL");
});

/** Runs the client once. The promise settles only after the client and its children are gone. */
function launch(job: Job, signal: AbortSignal): Promise<Finished> {
  return new Promise((settle, reject) => {
    confirmActive(signal);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(job.executable, [...job.args], {
        cwd: job.cwd,
        env: {
          PATH: CLEAN_PATH,
          HOME: job.cwd,
          TMPDIR: job.cwd,
          CODEX_HOME: job.profile,
          RUST_LOG: job.log,
        },
        shell: false,
        detached: true,
      });
    } catch {
      throw new CodexFailure("client_unavailable");
    }
    job.started?.();

    const { pid } = child;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let received = 0;
    let failure: CodexFailure | null = null;
    let done = false;

    const later = (delay: number, act: () => void) => {
      timers.push(setTimeout(act, delay));
    };
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      for (const timer of timers) clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (pid !== undefined) liveGroups.delete(pid);
      if (failure !== null) reject(failure);
      else settle({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    };
    const stop = (code: CodexFailureCode) => {
      if (failure !== null || done) return;
      failure = new CodexFailure(code);
      signalGroup(pid, "SIGTERM");
      later(KILL_GRACE_MS, () => {
        signalGroup(pid, "SIGKILL");
        later(KILL_GRACE_MS, () => finish(null));
      });
    };
    const cancel = () => stop("cancelled");
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      received += chunk.length;
      if (received > job.outputBytes) stop("output_limit");
      else chunks.push(chunk);
    };

    child.once("error", () => {
      stop("client_unavailable");
      finish(null);
    });
    child.once("close", (code) => finish(code));
    if (pid === undefined) return;

    liveGroups.add(pid);
    child.once("exit", () => {
      // A leftover child would hold the pipes open, so it is ended before the pipes are drained.
      signalGroup(pid, "SIGKILL");
      later(KILL_GRACE_MS, () => {
        stop("process_failed");
        finish(null);
      });
    });
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    signal.addEventListener("abort", cancel, { once: true });
    later(job.timeoutMs, () => stop("timed_out"));
    // A client that exits early breaks this pipe. Its exit status decides the outcome.
    child.stdin.on("error", () => undefined);
    child.stdin.end(job.input);
  });
}

function readModels(value: unknown): readonly Model[] {
  const rows: unknown = isRecord(value) ? value.models : value;
  if (!Array.isArray(rows) || rows.length > CATALOG_ROWS) throw new CodexFailure("catalog_invalid");
  return rows.map((row: unknown): Model => {
    const levels: unknown = isRecord(row) ? row.supported_reasoning_levels : null;
    if (!isRecord(row) || typeof row.slug !== "string" || !Array.isArray(levels))
      throw new CodexFailure("catalog_invalid");
    const efforts = levels.map((level: unknown): string => {
      if (!isRecord(level) || typeof level.effort !== "string")
        throw new CodexFailure("catalog_invalid");
      return level.effort;
    });
    return { slug: row.slug, efforts };
  });
}

/** Returns null when the cache is absent or only partly written. */
async function readCache(profile: string): Promise<CachedCatalog | null> {
  const path = join(profile, "models_cache.json");
  const bytes = await readBounded(path, METADATA_BYTES, "catalog_invalid");
  const value = bytes === null ? undefined : parseJson(bytes.toString("utf8"));
  if (value === undefined) return null;
  if (!isRecord(value)) throw new CodexFailure("catalog_invalid");
  if (value.client_version !== CODEX_VERSION) throw new CodexFailure("catalog_mismatch");
  const fetchedAt = typeof value.fetched_at === "string" ? parseInstant(value.fetched_at) : null;
  if (fetchedAt === null) throw new CodexFailure("catalog_invalid");
  return { fetchedAt, models: readModels(value) };
}

/** The cache counts only if the client fetched it after this check began. */
function isCurrent(fetchedAt: number, startedAt: number): boolean {
  const now = Date.now();
  if (fetchedAt > now + CLOCK_SKEW_MS) throw new CodexFailure("clock_skew");
  return fetchedAt >= startedAt && now - fetchedAt <= CATALOG_MAX_AGE_MS;
}

/** Requires the approved model to be the one newest member of its family, with its effort. */
function confirmNewest(models: readonly Model[], route: Target["route"]): void {
  const relatives = models.filter(({ slug }) =>
    slug.toLowerCase().split("-").includes(route.family),
  );
  const ranked = relatives.map((model) => {
    const version = parseSlug(model.slug);
    if (version === null || version.family !== route.family)
      throw new CodexFailure("version_ambiguous");
    return { ...model, version };
  });
  ranked.sort(
    (left, right) =>
      right.version.major - left.version.major || right.version.minor - left.version.minor,
  );
  const [top, next] = ranked;
  if (top === undefined || !ranked.some(({ slug }) => slug === route.model))
    throw new CodexFailure("model_missing");
  if (
    next !== undefined &&
    next.version.major === top.version.major &&
    next.version.minor === top.version.minor
  ) throw new CodexFailure("version_ambiguous");
  if (top.slug !== route.model) throw new CodexFailure("model_superseded");
  if (!top.efforts.includes(route.effort)) throw new CodexFailure("effort_unsupported");
}

function answerArguments(route: WorkerRoute, output: string): readonly string[] {
  return [
    "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
    "-s", "read-only",
    "-m", route.model,
    "--color", "never",
    "-c", `model_reasoning_effort=${JSON.stringify(route.effort)}`,
    ...DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
    "-o", output,
    "-",
  ];
}

/** Reads one startup setting. A repeated or interleaved label proves nothing. */
function readSetting(header: readonly string[], label: string): string {
  const [line, ...others] = header.filter((candidate) => candidate.includes(label));
  if (line === undefined || others.length > 0 || !line.startsWith(label))
    throw new CodexFailure("startup_unproven");
  return line.slice(label.length);
}

function confirmStartup(header: readonly string[], route: WorkerRoute): string {
  const model = readSetting(header, "model: ");
  const effort = readSetting(header, "reasoning effort: ");
  if (model !== route.model || effort !== route.effort) throw new CodexFailure("startup_mismatch");
  return effort;
}

/** Requires every line that names the trace to be a complete record of the approved model. */
function confirmService(lines: readonly string[], route: WorkerRoute, run: AnswerRun): string {
  const traces = lines.filter((line) => line.includes(TRACE_TARGET));
  if (traces.length === 0) throw new CodexFailure("service_unproven");
  for (const trace of traces) {
    const [, stamp = "", fields = ""] = TRACE_LINE.exec(trace) ?? [];
    const instant = parseInstant(stamp);
    const models = [...fields.matchAll(TRACE_FIELD)].flatMap(([, model]) => model ?? []);
    if (
      instant === null ||
      instant < run.startedAt - CLOCK_SKEW_MS ||
      instant > run.endedAt + CLOCK_SKEW_MS ||
      models.length !== 1
    ) throw new CodexFailure("evidence_ambiguous");
    const named = fields.match(/gpt-[\w.-]+/gi) ?? [];
    if (models[0] !== JSON.stringify(route.model) || named.some((slug) => slug !== route.model))
      throw new CodexFailure("service_mismatch");
  }
  return route.model;
}

/** Looks for tool records after removing the exact prompt and answer the client echoed. */
function confirmNoTools(header: readonly string[], body: string, run: AnswerRun): void {
  const echo = `${run.prompt}\n`;
  const rest = body.startsWith(echo) ? body.slice(echo.length) : body;
  const own = `\n${rest}`.split(`\ncodex\n${run.text}\n`).join("\n");
  if ([...header, ...own.split("\n")].some((line) => TOOL_USE.test(line)))
    throw new CodexFailure("tool_used");
}

/** Builds the answer only from what the client process proved about this run. */
function confirmRun(route: WorkerRoute, run: AnswerRun): ServiceAnswer {
  if (run.text.includes(TRACE_TARGET)) throw new CodexFailure("evidence_ambiguous");
  const lines = run.log.split("\n");
  const prompted = lines.indexOf("user");
  if (prompted < 0) throw new CodexFailure("startup_unproven");
  const header = lines.slice(0, prompted);
  const effort = confirmStartup(header, route);
  const model = confirmService(lines, route, run);
  confirmNoTools(header, lines.slice(prompted + 1).join("\n"), run);
  return { model, effort, text: run.text };
}

/**
 * Builds the checks that come before admission. Their commands are fixed words and get no input, so
 * nothing that they start can carry a prompt.
 */
function createPreflight(target: Target): (signal: AbortSignal) => Promise<Evidence> {
  const { route, executable, profile, limits } = target;

  const ask = (args: readonly string[], signal: AbortSignal) =>
    withWorkspace((space) =>
      launch(
        {
          args,
          input: "",
          log: QUIET_LOG,
          outputBytes: METADATA_BYTES,
          timeoutMs: limits.metadataMs,
          executable,
          profile,
          cwd: space.cwd,
        },
        signal,
      ),
    );

  const confirmVersion = async (signal: AbortSignal): Promise<void> => {
    const { code, stdout } = await ask(["--version"], signal);
    if (code !== 0 || stdout.toString("utf8").trim() !== `codex-cli ${CODEX_VERSION}`)
      throw new CodexFailure("client_unsupported");
  };

  const confirmAccount = async (signal: AbortSignal): Promise<void> => {
    const { code, stdout, stderr } = await ask(["login", "status"], signal);
    const clear = stdout.toString("utf8").trim() === "" && stderr.toString("utf8").trim() === LOGIN_LINE;
    if (code !== 0 || !clear) throw new CodexFailure("account_unavailable");
  };

  const confirmCatalog = async (startedAt: number, signal: AbortSignal): Promise<number> => {
    const closesAt = performance.now() + limits.catalogWindowMs;
    for (;;) {
      const { code, stdout } = await ask(["debug", "models"], signal);
      if (code !== 0) throw new CodexFailure("catalog_invalid");
      const listed = readModels(parseJson(stdout.toString("utf8")));
      const cached = await readCache(profile);
      if (cached !== null && isCurrent(cached.fetchedAt, startedAt)) {
        confirmNewest(listed, route);
        confirmNewest(cached.models, route);
        return cached.fetchedAt;
      }
      if (performance.now() + limits.catalogPollMs >= closesAt)
        throw new CodexFailure("catalog_stale");
      await sleep(limits.catalogPollMs, undefined, { signal }).catch(() => {
        throw new CodexFailure("cancelled");
      });
    }
  };

  return async (signal) => {
    confirmActive(signal);
    const startedAt = Date.now();
    const client = await confirmInstallation(target);
    await confirmVersion(signal);
    await confirmAccount(signal);
    const fetchedAt = await confirmCatalog(startedAt, signal);
    return { client, fetchedAt };
  };
}

const inspectionOf =
  (check: (signal: AbortSignal) => Promise<Evidence>): LoginCheck["inspect"] =>
  async (signal) => {
    try {
      await check(signal);
    } catch (error) {
      throw toFailure(error, false);
    }
  };

/**
 * Checks a login before anybody confirms anything. It runs exactly what `inspect` of the worker runs,
 * with the same exact client version and the same limits on the program and the profile.
 */
export function createCodexLoginCheck(options: CodexLoginOptions): LoginCheck {
  let target: Target;
  try {
    target = readTarget(options);
  } catch {
    throw new CodexFailure("config_invalid");
  }
  return Object.freeze<LoginCheck>({ inspect: inspectionOf(createPreflight(target)) });
}

/** Creates the worker for one approved route. It touches nothing until the first check. */
export function createCodexWorker(config: CodexWorkerConfig): TextWorker {
  let settings: Settings;
  try {
    settings = readConfig(config);
  } catch {
    throw new CodexFailure("config_invalid");
  }
  const { route, executable, profile, limits } = settings;
  const check = createPreflight(settings);

  const run = (space: Workspace, command: Command, signal: AbortSignal) =>
    launch({ ...command, executable, profile, cwd: space.cwd }, signal);

  /** Admission can take a while, so the evidence must still hold when it ends. */
  const confirmUnchanged = async (evidence: Evidence, signal: AbortSignal): Promise<void> => {
    confirmActive(signal);
    if (Date.now() - evidence.fetchedAt > CATALOG_MAX_AGE_MS)
      throw new CodexFailure("catalog_stale");
    if ((await confirmInstallation(settings)) !== evidence.client)
      throw new CodexFailure("client_changed");
  };

  const dispatch = async (
    space: Workspace,
    prompt: string,
    signal: AbortSignal,
    started: () => void,
  ): Promise<ServiceAnswer> => {
    const startedAt = Date.now();
    const { code, stderr } = await run(
      space,
      {
        args: answerArguments(route, space.output),
        input: prompt,
        log: ANSWER_LOG,
        outputBytes: LOG_BYTES,
        timeoutMs: limits.answerMs,
        started,
      },
      signal,
    );
    const endedAt = Date.now();
    if (code !== 0) throw new CodexFailure("process_failed");
    const bytes = await readBounded(space.output, limits.answerBytes, "answer_invalid");
    const text = bytes === null ? "" : decodeText(bytes, "answer_invalid");
    if (text.trim() === "") throw new CodexFailure("answer_missing");
    const log = decodeText(stderr, "evidence_ambiguous");
    return confirmRun(route, { log, prompt, text, startedAt, endedAt });
  };

  return {
    route,
    inspect: inspectionOf(check),

    async answer(prompt, signal, admitted) {
      let evidence: Evidence;
      try {
        confirmPrompt(prompt, limits.promptBytes);
        evidence = await check(signal);
      } catch (error) {
        throw toFailure(error, false);
      }

      // A rejected admission belongs to the host, so it passes through unchanged.
      await admitted();

      let sent = false;
      const started = () => {
        sent = true;
      };
      try {
        await confirmUnchanged(evidence, signal);
        return await withWorkspace((space) => dispatch(space, prompt, signal, started));
      } catch (error) {
        throw toFailure(error, sent);
      }
    },
  };
}
