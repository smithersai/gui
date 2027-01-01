"""Run 'test', 'demo' or 'bench [repetitions]' using only synthetic data."""
import math
import os
import platform
import sqlite3
import statistics as stats
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from slice import compact, open_cache

ENGINES = ("poc", "wal", "pages")


def row(key, title, op="insert"):
    return {"key": key, "value": {"title": title}, "headers": {"operation": op}}


def page(g, old_h, old_o, h, o, rows=(), *controls):
    return compact({"request": [g, old_h, old_o], "handle": h, "offset": o,
                    "messages": list(rows) + [{"headers": {"control": c}} for c in controls]
                    }).encode()


def titles(**fields):
    return {k: compact({"title": v}) for k, v in fields.items()}


FIRST = page(1, "", -1, "a", 0, [row("old", "offline"), row("both", "v1")], "up-to-date")
RESET = page(1, "a", 0, "a", 0, (), "must-refetch")
PART = page(2, "", -1, "b", 0, [row("both", "v2")], "snapshot-end")
DONE = page(2, "b", 0, "b", 1, [row("new", "fresh")], "up-to-date")
OLD = titles(old="offline", both="v1")
NEW = titles(new="fresh", both="v2")


def demo(root, quiet=False):
    for engine in ENGINES:
        path = root / engine
        s = open_cache(engine, path)
        for label, body in (("caught-up", FIRST), ("reset", RESET),
                            ("partial", PART), ("cutover", DONE)):
            s.apply(body)
            if label == "partial":
                s.close()
                s = open_cache(engine, path)
                if engine != "poc":
                    assert s.head.request == [2, "b", 0]
            status, visible = s.view()
            if not quiet:
                print(engine, label, status, ",".join(sorted(visible)) or "-")
            if engine != "poc":
                expected = {"caught-up": ("ready", OLD), "reset": ("stale", OLD),
                            "partial": ("stale", OLD), "cutover": ("ready", NEW)}
                assert (status, visible) == expected[label]
            else:
                assert visible == {
                    "caught-up": OLD, "reset": OLD, "partial": titles(old="offline", both="v2"),
                    "cutover": {**NEW, "old": OLD["old"]}
                }[label]
        s.close()


def stopped(engine, root, raw, point):
    r = subprocess.run([sys.executable, "-B", __file__, "stop", engine, str(root), point],
                       input=raw, check=False)
    assert r.returncode == 73, r.returncode


def tests(root):
    demo(root, quiet=True)
    for engine in ("wal", "pages"):
        path = root / (engine + "-faults")
        s = open_cache(engine, path)
        data = page(1, "", -1, "a", 0, [row("old", "offline"), row("both", "v1")])
        s.apply(data)
        assert s.view() == ("loading", {})
        s.apply(page(1, "a", 0, "a", 0, (), "up-to-date"))
        s.apply(RESET)
        for bad in (FIRST, b"[", page(2, "", -1, "", 0)):
            try:
                s.apply(bad)
            except ValueError:
                pass
            else:
                raise AssertionError("bad or obsolete fixture accepted")
            assert s.view() == ("stale", OLD)
        s.apply(PART)
        s.close()
        stopped(engine, path, DONE, "before")
        s = open_cache(engine, path)
        assert s.view() == ("stale", OLD)
        assert s.head.request == [2, "b", 0]
        s.close()
        stopped(engine, path, DONE, "after")
        s = open_cache(engine, path)
        assert s.view() == ("ready", NEW)
        assert s.head.request == [2, "b", 1]
        try:
            s.apply(DONE)  # acknowledged response replay is not a new request
        except ValueError:
            pass
        else:
            raise AssertionError("old response accepted")
        s.apply(page(2, "b", 1, "b", 2, [row("both", "", "delete"),
                row("both", "again"), row("new", "changed", "update")]))
        assert s.view() == ("ready", titles(both="again", new="changed"))
        s.close()
        s = open_cache(engine, path)
        assert s.view() == ("ready", titles(both="again", new="changed"))
        s.close()

    path = root / "legacy-fault"
    s = open_cache("poc", path)
    s.apply(FIRST)
    s.close()
    stopped("poc", path, page(1, "a", 0, "a", 1,
            [row("both", "v2", "update"), row("old", "", "delete")]), "before")
    s = open_cache("poc", path)
    assert s.head.offset == 0 and s.view()[1] == titles(old="offline", both="v2")
    s.close()
    print("PASS staged reopen, empty/partial visibility, refetch, old request rejection,"
          " operation order, pre/post-commit restart; PoC negative controls observed")


def fixture(n, width, batch):
    def generate(g, label, start):
        h, off = "", -1
        final, result = {}, []
        for end in range(batch, n + batch, batch):
            ops = []
            for i in range(end - batch, min(end, n)):
                key = f"{i+start:08}"
                value = label + ":" + key + ":" + ("x" * width)
                ops.append(row(key, value))
                final[key] = compact({"title": value})
            o = off + 1
            controls = ("up-to-date",) if end >= n else ()
            result.append(page(g, h, off, label, o, ops, *controls))
            h, off = label, o
        return result, final, off

    warm, old, off = generate(1, "a", 0)
    ops = []
    for i in range(0, 32, 2):
        k, k2 = f"{i:08}", f"{i+1:08}"
        ops += [row(k, "", "delete"), row(k2, "updated:" + k2, "update")]
        del old[k]
        old[k2] = compact({"title": "updated:" + k2})
    warm.append(page(1, "a", off, "a", off + 1, ops))
    rebuild, new, _ = generate(2, "b", n // 2)
    return warm, page(1, "a", off + 1, "a", off + 1, (), "must-refetch"), rebuild, old, new


def measure(engine, root, fx):
    warm, reset, rebuild, old, new = fx
    s = open_cache(engine, root)
    now = time.perf_counter_ns
    def deliver(pages):
        t = now()
        for raw in pages:
            s.apply(raw)
        return (now() - t) / 1e6

    init_ms = deliver(warm)
    assert s.view()[1] == old
    refresh_ms = deliver([reset, *rebuild[:-1]])
    status, view = s.view()
    if engine != "poc":
        assert (status, view) == ("stale", old)
    keys = tuple(list(sorted(old))[:4] + list(sorted(new))[-4:])
    read = []
    for _ in range(160):
        t = now()
        s.view(keys)
        read.append((now() - t) / 1e3)
    refresh_ms += deliver(rebuild[-1:])
    expected = {**old, **new} if engine == "poc" else new
    assert s.view()[1] == expected
    s.close()
    disk = sum(p.stat().st_size for p in root.iterdir())
    t = now()
    s = open_cache(engine, root)
    status, window = s.view(keys)
    reopen_ms = (now() - t) / 1e6
    assert window == {k: expected[k] for k in keys if k in expected}
    s.close()
    return init_ms, refresh_ms, sorted(read)[math.ceil(len(read)*.95)-1], reopen_ms, disk / 1024


def bench(root, reps):
    print(f"{platform.machine()} Python {platform.python_version()} SQLite {sqlite3.sqlite_version}")
    print("case,engine,init_and_delta_ms,refetch_apply_ms,stale_window_p95_us,cold_object_plus_window_ms,logical_KiB")
    for name, n, width, batch in (("desk", 1600, 96, 400), ("storm", 9600, 640, 800)):
        fx = fixture(n, width, batch)
        results = {e: [] for e in ENGINES}
        for i in range(reps):
            for e in ENGINES[i % 3:] + ENGINES[:i % 3]:
                results[e].append(measure(e, root / f"{name}-{e}-{i}", fx))
        for e, runs in results.items():
            print(f"{name},{e}," + ",".join(f"{stats.median(v):.2f}" for v in zip(*runs)), flush=True)


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "stop":
        open_cache(sys.argv[2], Path(sys.argv[3])).apply(sys.stdin.buffer.read(), sys.argv[4])
        raise SystemExit("fault not hit")
    # Disposable, isolated scenario roots. Pass an explicit scratch parent
    # through TMPDIR to keep all data under the experiment's temporary workspace.
    with tempfile.TemporaryDirectory(prefix="port4233-") as dirname:
        root = Path(dirname)
        if mode == "test":
            tests(root)
        elif mode == "demo":
            demo(root)
        elif mode == "bench":
            bench(root, int(sys.argv[2]) if len(sys.argv) > 2 else 3)
        else:
            raise SystemExit("expected test, demo, or bench [repetitions]")
