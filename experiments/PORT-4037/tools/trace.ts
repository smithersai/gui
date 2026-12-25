// Seeded synthetic run traces plus an independent brute-force oracle.
//
// Frames are encoded by the *published* smithers-orchestrator codec (path given
// by --codec), so the readers under test see the writer's real wire format.
// The oracle never applies a delta: it evaluates the full tree the generator
// held in memory at each frame.
//
// bun tools/trace.ts --codec <dir with node_modules> --out <dir> --name <n>
//   --frames N --tickets N --seed N [--adverse] [--corrupt FRAME]
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

type Text = { kind: "text"; text: string };
type El = { kind: "element"; tag: string; props: Record<string, string>; children: Node[] };
type Node = El | Text;
type Attempt = { node: string; iteration: number; attempt: number; state: string; start: number; end: number | null };

const args = Bun.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string, d?: string) => {
  const i = args.indexOf(`--${n}`);
  if (i >= 0) return args[i + 1]!;
  if (d === undefined) throw new Error(`missing --${n}`);
  return d;
};
const FRAMES = +opt("frames", "2000");
const TICKETS = +opt("tickets", "24");
const ADVERSE = flag("adverse");
const CORRUPT = +opt("corrupt", "-1");
const NAME = opt("name");
const OUT = resolve(opt("out"));
const codecDir = join(resolve(opt("codec")), "node_modules/@smithers-orchestrator");
const { encodeFrameDelta, serializeFrameDelta, FRAME_KEYFRAME_INTERVAL } = await import(join(codecDir, "db/src/frame-codec.js"));
const { canonicalizeXml } = await import(join(codecDir, "graph/src/utils/xml.js"));

let s = +opt("seed", "1") >>> 0;
const rnd = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n: number) => Math.floor(rnd() * n);
const pick = <T>(a: T[]): T => a[int(a.length)]!;

const WORDS = "refactor parser cache retry schema migrate index token budget socket worker planner review merge branch lint typecheck snapshot fixture timeout queue lease render".split(" ");
const prose = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
const el = (tag: string, props: Record<string, string>, children: Node[] = []): El => ({ kind: "element", tag: `smithers:${tag}`, props, children });
const task = (id: string, role: string): El =>
  el("task", { id, agent: pick(["claude", "codex", "gemini"]), model: pick(["large-1", "medium-2"]), role, timeoutMs: "600000" }, [
    { kind: "text", text: `${role} ${id}: ${prose(60)}` },
  ]);

const root = el("workflow", { name: "ship-tickets" }, [el("forEach", { id: "tickets" })]);
const list = root.children[0] as El;
let mounted = 0;
const tasks = new Map<string, El>();
const mountTicket = () => {
  const n = mounted++;
  const mk = (r: string, sfx = "") => { const id = `${r}-${n}${sfx}`; const t = task(id, r); tasks.set(id, t); return t; };
  list.children.push(el("sequence", { id: `ticket-${n}` }, [
    mk("plan"), el("parallel", {}, [mk("impl", ":a"), mk("impl", ":b")]), mk("review"), mk("merge"),
  ]));
};

const attempts: Attempt[] = [];
const running = new Map<string, Attempt>();
const last = new Map<string, Attempt>();
const start = (id: string, now: number) => {
  const p = last.get(id);
  const again = p?.state === "finished";
  const a: Attempt = { node: id, iteration: p ? p.iteration + (again ? 1 : 0) : 0, attempt: p && !again ? p.attempt + 1 : 1, state: "in-progress", start: now, end: null };
  attempts.push(a); running.set(id, a); last.set(id, a);
};
const finish = (id: string, now: number, state: string) => {
  const a = running.get(id)!; a.end = now; a.state = state; running.delete(id);
};

const textOf = (e: El) => e.children[0] as Text;
let extra = 0;
function adverse(now: number, f: number) {
  const seq = pick(list.children) as El;
  const par = seq.children.find((c) => c.kind === "element" && (c as El).tag === "smithers:parallel") as El | undefined;
  const ids = [...tasks.keys()];
  const t = tasks.get(pick(ids))!;
  switch (int(7)) {
    case 0: delete t.props.timeoutMs; break; // conditional prop becomes undefined
    case 1: t.props.timeoutMs = "900000"; break;
    case 2: t.tag = t.tag === "smithers:task" ? "smithers:approval" : "smithers:task"; break; // branch swaps element type in place
    case 3: if (par) { const id = `probe-${extra++}`; const p = task(id, "probe"); tasks.set(id, p); par.children.splice(int(par.children.length + 1), 0, p); } break;
    case 4: if (par && par.children.length > 2) { const [d] = par.children.splice(int(par.children.length), 1); const id = (d as El).props.id!; tasks.delete(id); if (running.has(id)) finish(id, now, "cancelled"); } break;
    case 5: t.props.note = pick(["na\u00efve \u2603 \"quoted\"", "\u65e5\u672c\u8a9e", "tab\tnew\nline", ""]); break;
    case 6: if (par && par.children.length > 1) par.children.reverse(); break;
  }
}

type Q = { q: string; terms: { key: string; op: "=" | "~"; val: string }[] };
const parse = (q: string): Q => ({ q, terms: q.split(" ").map((t) => { const m = /^([^=~]+)([=~])(.*)$/.exec(t)!; return { key: m[1]!, op: m[2] as "=" | "~", val: m[3]! }; }) });
const QUERIES = ["state=failed", "model=fallback-mini", "state=failed model~MINI", "text~ratelimit", "state=running agent=codex role=review", "timeoutMs=900000", "tag~approval", "model=never-used"].map(parse);

const norm = (r: string) => {
  const t = r.trim().toLowerCase().replace(/[_ ]/g, "-");
  if (["running", "in-progress", "inprogress", "started"].includes(t)) return "running";
  if (["finished", "complete", "completed", "success", "succeeded", "done"].includes(t)) return "finished";
  if (["failed", "failure", "error", "errored"].includes(t)) return "failed";
  if (["cancelled", "canceled", "skipped"].includes(t)) return "cancelled";
  if (t === "pending" || t === "") return "pending";
  return r;
};
const byNode = () => { const m = new Map<string, Attempt[]>(); for (const a of attempts) (m.get(a.node) ?? m.set(a.node, []).get(a.node)!).push(a); return m; };
const stateAt = (m: Map<string, Attempt[]>, id: string, ts: number) => {
  let b: Attempt | undefined;
  for (const a of m.get(id) ?? []) if (a.start <= ts && (!b || a.iteration > b.iteration || (a.iteration === b.iteration && a.attempt > b.attempt))) b = a;
  return b && { state: norm(b.end !== null && b.end <= ts ? b.state : "running"), iteration: b.iteration };
};
const RANK: Record<string, number> = { failed: 6, running: 5, blocked: 4, waitingApproval: 3, pending: 2, finished: 1, cancelled: 0 };
const TYPES: Record<string, string> = { workflow: "workflow", sequence: "sequence", parallel: "parallel", task: "task", forEach: "forEach", conditional: "conditional" };
function expected(root: El, index: any[], m: Map<string, Attempt[]>, ts: number) {
  let id = 0;
  const walk = (e: El, depth: number): any => {
    const me = id++; const short = e.tag.slice("smithers:".length); const type = TYPES[short] ?? "unknown";
    const props: Record<string, string> = { ...e.props };
    const texts = e.children.filter((c) => c.kind === "text" && (c as Text).text) as Text[];
    const kids = e.children.filter((c) => c.kind === "element").map((c) => walk(c as El, depth + 1));
    if (texts.length) props.text = texts.map((t) => t.text).join("\n");
    let t: any = null;
    if (type === "task") {
      const ix = index.find((x) => x.nodeId === props.id);
      t = { nodeId: props.id, kind: ix?.kind ?? "agent", agent: ix?.agent ?? null, label: ix?.label ?? null, outputTableName: ix?.outputTableName ?? null, iteration: ix?.iteration ?? null };
      const st = stateAt(m, props.id!, ts);
      props.state = st?.state ?? "pending";
      if (st) props.iteration = String(st.iteration);
    } else if (kids.length) {
      let best: string | undefined;
      for (const k of kids) { const v = k.props.state; if (v && (best === undefined || RANK[v]! > RANK[best]!)) best = v; }
      if (best) props.state = best;
    }
    return { id: me, type, name: e.props.name || e.props.id || short, props, task: t, children: kids, depth };
  };
  return walk(root, 0);
}

mkdirSync(OUT, { recursive: true });
const dbPath = join(OUT, `${NAME}.db`);
if (existsSync(dbPath)) throw new Error(`${dbPath} exists; choose a new --name`);
const db = new Database(dbPath);
db.run("PRAGMA journal_mode=WAL");
db.run("CREATE TABLE _smithers_frames(run_id TEXT NOT NULL, frame_no INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, xml_json TEXT NOT NULL, xml_hash TEXT NOT NULL, encoding TEXT NOT NULL DEFAULT 'full', mounted_task_ids_json TEXT, task_index_json TEXT, note TEXT, PRIMARY KEY(run_id, frame_no))");
db.run("CREATE TABLE _smithers_nodes(run_id TEXT NOT NULL, node_id TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, state TEXT, last_attempt INTEGER, updated_at_ms INTEGER, output_table TEXT, label TEXT, PRIMARY KEY(run_id,node_id,iteration))");
db.run("CREATE TABLE _smithers_attempts(run_id TEXT NOT NULL, node_id TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL, state TEXT NOT NULL, started_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, heartbeat_at_ms INTEGER, heartbeat_data_json TEXT, error_json TEXT, PRIMARY KEY(run_id,node_id,iteration,attempt))");
const ins = db.prepare("INSERT INTO _smithers_frames(run_id,frame_no,created_at_ms,xml_json,xml_hash,encoding,task_index_json) VALUES('run-1',?,?,?,?,?,?)");

const sample = new Set<number>([0, 1, 49, 50, 51, FRAMES - 2]);
while (sample.size < Math.min(160, FRAMES - 1)) sample.add(int(FRAMES - 1));
const kept: { f: number; ts: number; tree: El; index: any[] }[] = [];
const frameTs: number[] = [];
const hits = QUERIES.map(() => new Map<string, [number, number][]>());
// State needs the final attempts table, so property hits are recorded per frame and joined below.
const pending: { f: number; q: number; key: string; type: string }[] = [];
const needle = Math.floor(FRAMES * 0.61);
let needleTask: El | null = null, needleModel = "";
let now = 1_700_000_000_000, prev: string | null = null, deltas = 0, elements = 0;
let ts = now;
db.run("BEGIN");
for (let f = 0; f < FRAMES; f++) {
  now += 200 + int(2800);
  if (f === 0) mountTicket();
  else if (mounted < TICKETS && rnd() < (TICKETS / FRAMES) * 1.3) mountTicket();
  const n = 1 + int(2);
  for (let i = 0; i < n; i++) {
    const r = rnd();
    if (running.size && r < 0.45) {
      const id = pick([...running.keys()]);
      const bad = rnd() < 0.12;
      finish(id, now, bad ? "failed" : "finished");
      const t = tasks.get(id);
      if (bad && t && rnd() < 0.4) textOf(t).text = `${t.props.role} ${id}: previous attempt hit ${pick(["ratelimit", "timeout", "lint"])}. ${prose(60)}`;
    } else {
      const id = pick([...tasks.keys()]);
      if (!running.has(id)) start(id, now);
      else if (rnd() < 0.2) tasks.get(id)!.props.model = pick(["large-1", "medium-2"]);
    }
  }
  if (f === needle) {
    const id = [...tasks.keys()].find((k) => k.startsWith("review-"))!;
    needleTask = tasks.get(id)!; needleModel = needleTask.props.model!;
    if (!running.has(id)) start(id, now);
    needleTask.props.model = "fallback-mini"; finish(id, now, "failed");
  }
  if (f === needle + 3 && needleTask) needleTask.props.model = needleModel;
  if (ADVERSE) for (let i = 0; i < 2; i++) adverse(now, f);
  // The adverse trace includes a wall clock that steps backwards (NTP, sleep/wake).
  ts = ADVERSE && f % 97 === 50 ? now - 5000 : now;
  frameTs.push(ts);

  const index = [...tasks.values()].map((t, i) => ({ nodeId: t.props.id, ordinal: i, iteration: 0, outputTableName: `out_${t.props.role}`, kind: "agent", agent: t.props.agent, label: t.props.id }));
  const full = canonicalizeXml(root) as string;
  let enc = "keyframe", body = full;
  if (f % FRAME_KEYFRAME_INTERVAL !== 0) {
    const d = serializeFrameDelta(encodeFrameDelta(prev!, full));
    if (d.length < full.length) { enc = "delta"; body = d; deltas++; }
  }
  if (f === CORRUPT) body = body.slice(0, body.length >> 1);
  ins.run(f, ts, body, String(Bun.hash(full)), enc, JSON.stringify(index));
  prev = full;
  if (sample.has(f)) kept.push({ f, ts, tree: JSON.parse(full), index });

  elements = 0;
  const walk = (e: El) => {
    elements++;
    const key = e.props.id || `<${e.tag}>`;
    const texts = e.children.filter((c) => c.kind === "text") as Text[];
    QUERIES.forEach((q, qi) => {
      for (const t of q.terms) {
        if (t.key === "state") { if (e.tag !== "smithers:task") return; continue; }
        const vals = t.key === "tag" ? [e.tag] : t.key === "text" ? texts.map((x) => x.text) : e.props[t.key] === undefined ? [] : [e.props[t.key]!];
        if (!vals.some((v) => (t.op === "=" ? v === t.val : v.toLowerCase().includes(t.val.toLowerCase())))) return;
      }
      pending.push({ f, q: qi, key, type: e.tag });
    });
    for (const c of e.children) if (c.kind === "element") walk(c as El);
  };
  walk(root);
}
const insA = db.prepare("INSERT INTO _smithers_attempts(run_id,node_id,iteration,attempt,state,started_at_ms,finished_at_ms) VALUES('run-1',?,?,?,?,?,?)");
for (const a of attempts) insA.run(a.node, a.iteration, a.attempt, a.state, a.start, a.end);
db.run("COMMIT");
db.run("PRAGMA wal_checkpoint(TRUNCATE)");
db.close();

const m = byNode();
for (const p of pending) {
  const st = QUERIES[p.q]!.terms.find((t) => t.key === "state");
  if (st) {
    const v = stateAt(m, p.key, frameTs[p.f]!)?.state ?? "pending";
    if (!(st.op === "=" ? v === st.val : v.includes(st.val))) continue;
  }
  const iv = hits[p.q]!.get(p.key) ?? hits[p.q]!.set(p.key, []).get(p.key)!;
  const l = iv[iv.length - 1];
  if (l && l[1] >= p.f - 1) l[1] = p.f; else iv.push([p.f, p.f]);
}
writeFileSync(join(OUT, `${NAME}.truth.json`), JSON.stringify({
  name: NAME, frames: FRAMES, elements, deltas, attempts: attempts.length, needle, corrupt: CORRUPT,
  queries: QUERIES.map((q, i) => ({ q: q.q, hits: Object.fromEntries([...hits[i]!].sort(([a], [b]) => (a < b ? -1 : 1))) })),
  samples: kept.map((k) => ({ f: k.f, root: expected(k.tree, k.index, m, k.ts) })),
}));
console.log(JSON.stringify({ name: NAME, frames: FRAMES, elements, deltas, attempts: attempts.length, needle }));
