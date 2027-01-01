#!/usr/bin/env python3
"""Same user tasks, same server, every arm. Usage: scenarios.py BUILD_DIR [--rounds N]

Arms: journal, sqlite (the decision lane on two stores), negative (lane without
its review check, must FAIL 'changed'), current (unmodified libsmithers core,
only when BUILD_DIR/current exists).
"""
import json, os, random, re, signal, subprocess, sys, tempfile, time, urllib.request
B = os.path.abspath(sys.argv[1])
ROUNDS = int(sys.argv[sys.argv.index("--rounds") + 1]) if "--rounds" in sys.argv else 6
HERE = os.path.dirname(os.path.abspath(__file__))
srv = subprocess.Popen([sys.executable, "-I", HERE + "/mock_plue.py"], stdout=subprocess.PIPE, text=True)
BASE = "http://127.0.0.1:" + srv.stdout.readline().strip()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
def ctl(**k): opener.open(urllib.request.Request(BASE + "/_control", json.dumps(k).encode(), method="POST")).read()
def state(): return json.load(opener.open(BASE + "/_state"))
def row(i, repo="app", title=None): return {"id": i, "approval_id": i, "repo_owner": "acme", "repo_name": repo, "title": title or f"Déployer {i} 🚀", "description": "npm publish", "status": "pending", "created_at": "2026-12-25T00:00:00Z"}
ENV = {k: v for k, v in os.environ.items() if k not in ("JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS")}
class Lane:
    def __init__(s, arm): s.arm = arm; s.db = tempfile.mkdtemp(prefix=arm, dir=B) + "/inbox.db"
    def cmd(s, a, props): return ["java", "-Xshare:auto", *[f"-D{k}={v}" for k, v in props.items()], "-cp", B + "/classes", "lane.Demo", f"{B}/liblane_{s.arm}.so", s.db, BASE, *a]
    def __call__(s, *a, **props):
        p = subprocess.run(s.cmd(a, {k.replace("_", "."): v for k, v in props.items()}), capture_output=True, text=True, env=ENV, timeout=120)
        if p.returncode: raise SystemExit(f"{s.arm} {a}: {p.stdout}{p.stderr}")
        return p.stdout
    def spawn(s, *a): return subprocess.Popen(s.cmd(a, {"lane.flushMs": 60000}), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=ENV)
def status(i): return state()["approvals"][i]["status"]
def has(out, i, st): return re.search(rf"^item {i} {st}\b", out, re.M) is not None
R = {}
def rec(name, arm, ok, detail): R.setdefault(name, {})[arm] = ok; print(f"{'PASS' if ok else 'FAIL'} {name:22} {arm:9} {detail}", flush=True)

def lane_suite(arm):
    l = Lane(arm); ctl(seed=[row("a1"), row("a2")], fault="none")
    out = l("refresh", "acme/app"); ctl(fault="offline"); cold = l("inbox")
    rec("offline cold start", arm, has(cold, "a1", "PENDING") and "Déployer a1 🚀" in cold, "2 requests readable with no network")
    l("approve", "a1"); ctl(fault="none"); out = l("flush")
    rec("offline tap + restart", arm, status("a1") == "approved" and has(out, "a1", "CONFIRMED"), f"server={status('a1')}")
    ctl(fault="after"); l("approve", "a2"); l("flush"); ctl(fault="none"); out = l("flush", lane_flushMs=20000)
    posts = [e for e in state()["log"] if e["id"] == "a2"]
    rec("lost answer", arm, status("a2") == "approved" and has(out, "a2", "CONFIRMED") and len(posts) == 1, f"server={status('a2')} posts={len(posts)} shown=CONFIRMED")
    l = Lane(arm); ctl(seed=[row("b1")], fault="none"); l("refresh", "acme/app"); ctl(fault="offline"); l("approve", "b1")
    ctl(fault="none", patch={"id": "b1", "status": "denied", "decided_by": "sam"}); out = l("flush")
    rec("teammate decided first", arm, has(out, "b1", "SUPERSEDED") and "(sam)" in out and not state()["log"], "shown 'superseded by sam', nothing sent")
    l = Lane(arm); ctl(seed=[row("c1")]); l("refresh", "acme/app"); ctl(fault="offline"); l("approve", "c1")
    ctl(fault="none", patch={"id": "c1", "title": "DROP production database"}); out = l("flush")
    rec("request changed", arm, status("c1") == "pending" and has(out, "c1", "CHANGED"), f"server={status('c1')}")
    if arm == "negative": return
    l = Lane(arm); ctl(seed=[row("d1")]); l("refresh", "acme/app"); ctl(fault="portal")
    out = l("refresh", "acme/app"); l("approve", "d1"); w = l("flush"); ctl(fault="none"); done = l("flush", lane_flushMs=20000)
    rec("captive portal", arm, has(out, "d1", "PENDING") and "waiting" in w and status("d1") == "approved", "inbox kept; sent after sign-in")
    storm(arm)

def storm(arm):
    """100 decisions over 10 repositories, dropped requests/answers, random SIGKILLs."""
    total = wrong = unresolved = kills = midway = conflicts = 0
    for r in range(ROUNDS):
        rng = random.Random(1000 + r); ids = [f"s{i:03d}" for i in range(100)]
        ctl(seed=[row(i, f"r{n % 10}") for n, i in enumerate(ids)], fault="none", rng=r)
        l = Lane(arm); l("refresh", *[f"acme/r{k}" for k in range(10)])
        yes = [i for i in ids if rng.random() < .6]; no = [i for i in ids if i not in yes]
        ctl(fault="random", rate=.2); l("approve", *yes); l("reject", *no)
        for _ in range(3):
            p = l.spawn("flush"); time.sleep(.15 + rng.random() * .35)
            if p.poll() is None: p.send_signal(signal.SIGKILL); kills += 1
            p.wait(); p.stdout.close(); midway += 0 < len(state()["log"]) < 100
        out = l("flush", lane_flushMs=90000); s = state()
        for i in ids:
            total += 1; want = "approved" if i in yes else "denied"
            wrong += s["approvals"][i]["status"] != want; unresolved += not has(out, i, "CONFIRMED")
        conflicts += sum(e["effective"] is False for e in s["log"])
    rec("storm", arm, not wrong and not unresolved, f"{total} decisions, {kills} SIGKILLs ({midway} mid-delivery), wrong={wrong} unresolved={unresolved} harmless duplicate POSTs={conflicts}")

def current_suite():
    arm = "current"
    def run(*a): return subprocess.run([B + "/current", BASE, *a], capture_output=True, text=True, timeout=60, env=ENV).stdout
    ctl(seed=[row("a1"), row("a2")], fault="none"); on = run("inbox"); ctl(fault="offline"); off = run("inbox")
    rec("offline cold start", arm, "a1" in off, f"online: {on.strip()} | offline: {off.strip()}")
    tap = run("decide", "acme", "app", "a1", "approved"); ctl(fault="none"); run("inbox")
    rec("offline tap + restart", arm, status("a1") == "approved", f"server={status('a1')} | {tap.strip()}")
    ctl(fault="after"); tap = run("decide", "acme", "app", "a2", "approved"); ctl(fault="none"); again = run("decide", "acme", "app", "a2", "approved")
    rec("lost answer", arm, '"ok":true' in tap or '"ok":true' in again, f"server={status('a2')} | first: {tap.strip()} | retry: {again.strip()}")
    ctl(seed=[row("p1")], fault="none"); tap = run("decide", "acme", "app", "p1", "approved")
    rec("online tap (control)", arm, status("p1") == "approved" and '"ok":true' in tap, tap.strip()[:60])

try:
    for arm in ("journal", "sqlite", "negative"): lane_suite(arm)
    if os.path.exists(B + "/current"): current_suite()
finally: srv.terminate(); srv.wait()
bad = [(n, a) for n, d in R.items() for a, ok in d.items() if a in ("journal", "sqlite") and not ok]
control = R["request changed"]["negative"] is False
print("negative control detected:", control)
sys.exit(bool(bad) or not control)
