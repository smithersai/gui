// End-to-end check: random traces against the oracle, plus negative controls.
// bun tools/check.ts --bin <history binary> --codec <dir> --out <new dir>
import { Database } from "bun:sqlite";
import { join, dirname } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const opt = (n: string) => { const i = Bun.argv.indexOf(`--${n}`); if (i < 0) throw new Error(`missing --${n}`); return Bun.argv[i + 1]!; };
const [bin, codec, out] = [opt("bin"), opt("codec"), opt("out")];
mkdirSync(out, { recursive: true });
const run = (cmd: string[]) => { const p = Bun.spawnSync(cmd); return { code: p.exitCode, text: p.stdout.toString() + p.stderr.toString() }; };
const trace = (name: string, ...a: string[]) => {
  const r = run(["bun", join(dirname(import.meta.path), "trace.ts"), "--codec", codec, "--out", out, "--name", name, ...a]);
  if (r.code !== 0) throw new Error(r.text);
};
const verify = (name: string, truth = name) => run([bin, join(out, `${name}.db`), "run-1", "verify", join(out, `${truth}.truth.json`)]);
let failed = 0;
const expect = (label: string, ok: boolean, detail = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `\n${detail}`}`); };

for (let seed = 1; seed <= 12; seed++) {
  trace(`a${seed}`, "--frames", "260", "--tickets", "5", "--seed", String(seed), "--adverse");
  const r = verify(`a${seed}`);
  expect(`adverse seed ${seed} matches the oracle`, r.code === 0, r.text);
}
trace("cut", "--frames", "260", "--tickets", "5", "--seed", "3", "--corrupt", "120");
const cut = verify("cut");
const lost = /index\s+(\d+)\/(\d+)\/(\d+)/.exec(cut.text)!;
expect("truncated delta: index refuses frames 120-149 and is never wrong", cut.code === 0 && lost[2] === "0" && +lost[3]! > 0 && cut.text.includes(".from = 120, .to = 150"), cut.text);
const shipped = /shipped\s+(\d+)\/(\d+)\/(\d+)/.exec(cut.text)!;
console.log(`     shipped on the same trace: ${shipped[2]} wrong, ${shipped[3]} refused; index: ${lost[2]} wrong, ${lost[3]} refused`);

// Two hand-written deltas in the codec's wire format: a prop goes away, then the
// element changes type. Frame 2 is also the newest, so "live" reads it too.
const mini = join(out, "mini.db");
const db = new Database(mini);
db.run("CREATE TABLE _smithers_frames(run_id TEXT, frame_no INTEGER, created_at_ms INTEGER, xml_json TEXT, xml_hash TEXT, encoding TEXT, task_index_json TEXT, PRIMARY KEY(run_id,frame_no))");
db.run("CREATE TABLE _smithers_nodes(run_id TEXT, node_id TEXT, iteration INTEGER, state TEXT, last_attempt INTEGER)");
db.run("CREATE TABLE _smithers_attempts(run_id TEXT, node_id TEXT, iteration INTEGER, attempt INTEGER, state TEXT, started_at_ms INTEGER, finished_at_ms INTEGER)");
const el = (tag: string, props: object, children: object[] = []) => ({ kind: "element", tag, props, children });
const delta = (op: object) => ({ version: 1, ops: [op] });
[["keyframe", el("smithers:workflow", {}, [el("smithers:task", { id: "a", note: "x" })])],
 ["delta", delta({ op: "remove", path: ["children", 0, "props", "note"] })],
 ["delta", delta({ op: "set", path: ["children", 0, "tag"], value: "smithers:approval" })],
].forEach(([enc, body], i) => db.run("INSERT INTO _smithers_frames VALUES('run-1',?,?,?,?,?,'[]')", [i, i + 1, JSON.stringify(body), String(i), enc as string]));
db.close();
const child = (cmd: string, f: string) => { const n = JSON.parse(run([bin, mini, "run-1", cmd, f]).text).root.children[0]; return `type=${n.type} props=${Object.keys(n.props).sort()}`; };
expect("removed prop is gone at frame 1", child("at", "1") === "type=task props=id,state", child("at", "1"));
expect("changed type is shown at frame 2", child("at", "2") === "type=unknown props=id", child("at", "2"));
console.log(`     shipped frame 1: ${child("shipped", "1")}\n     shipped live:    ${child("shipped", "live")}`);

// Negative controls: the checker must be able to fail.
expect("another trace's truth is rejected", verify("a1", "a2").code !== 0);
const truth = JSON.parse(readFileSync(join(out, "a1.truth.json"), "utf8"));
const q = truth.queries.find((x: any) => x.q === "state=failed");
const k = Object.keys(q.hits)[0]!;
q.hits[k][0][1] += 1;
writeFileSync(join(out, "tampered.truth.json"), JSON.stringify(truth));
expect("a one-frame error in the expected answer is caught", verify("a1", "tampered").code !== 0);
const t2 = JSON.parse(readFileSync(join(out, "a1.truth.json"), "utf8"));
t2.samples[0].root.children[0].props.id = "wrong";
writeFileSync(join(out, "tampered2.truth.json"), JSON.stringify(t2));
expect("a one-prop error in an expected snapshot is caught", verify("a1", "tampered2").code !== 0);
if (failed) process.exit(1);
