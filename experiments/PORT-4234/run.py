#!/usr/bin/env python3
"""PORT-4234 host benchmark. Standard library only, Linux.

  python3 run.py bench --bin zig-out/bin/port4234 --work /path/to/new/dir
  python3 run.py kill  --bin ... --work ...     # SIGKILL while writing
  python3 run.py demo  --bin ... --work ...     # what the user sees

--work must not exist yet; it is created and never deleted.
"""
import argparse
import json
import os
import random
import subprocess
import sys

BIN = ""


def call(*args):
    done = subprocess.run([BIN, *map(str, args)], capture_output=True, text=True)
    if done.returncode:
        sys.exit(f"{args}: exit {done.returncode}\n{done.stderr}")
    return done.stdout


def evict(directory):
    """Flush, then ask the kernel to drop the page cache for these files."""
    for name in os.listdir(directory):
        fd = os.open(os.path.join(directory, name), os.O_RDONLY)
        os.fsync(fd)
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        os.close(fd)


def pct(values, q):
    values = sorted(values)
    return values[min(len(values) - 1, int(q * len(values)))]


def bench(work, samples):
    rng = random.Random(1)
    print("rows   engine   cache    p50 ms   p95 ms   max ms  store p50  cards  correct")
    for rows in (100, 1_000, 10_000, 100_000):
        want = json.loads(call("oracle", rows))
        # Per-row autocommit makes the two file baselines impractical at 100k.
        engines = ["today", "sqlite", "glance"] + (["poc", "oneline"] if rows <= 10_000 else [])
        dirs, seeds = {}, {}
        for e in engines:
            dirs[e] = os.path.join(work, f"{e}-{rows}")
            os.mkdir(dirs[e])
            seeds[e] = json.loads(call("seed", e, dirs[e], rows))
        runs = {(e, c): [] for e in engines for c in ("warm", "evicted")}
        for _ in range(samples):
            order = list(runs)
            rng.shuffle(order)
            for key in order:
                if key[1] == "evicted":
                    evict(dirs[key[0]])
                runs[key].append(json.loads(call("cold", key[0], dirs[key[0]])))
        for (e, c), got in runs.items():
            total = [g["total_ns"] / 1e6 for g in got]
            store = [g["store_ns"] / 1e6 for g in got]
            ids = got[0]["ids"]
            assert all(g["ids"] == ids for g in got), "unstable result"
            hit = len(set(ids) & set(want))
            verdict = "yes" if ids == want else f"NO ({hit}/{len(want)})"
            print(f"{rows:<6} {e:<8} {c:<8} {pct(total, .5):7.3f}  {pct(total, .95):7.3f}  {max(total):7.3f}"
                  f"  {pct(store, .5):9.3f}  {len(ids):>5}  {verdict}")
        for e, s in seeds.items():
            size = sum(os.path.getsize(os.path.join(dirs[e], n)) for n in os.listdir(dirs[e]))
            print(f"  sync {rows} {e:<8} {s['seed_ns'] / 1e6:10.1f} ms  written/input {s['written'] / s['input']:6.2f}"
                  f"  on disk/input {size / s['input']:5.2f}")
        sys.stdout.flush()


def kill(work, rounds):
    """An acknowledged tick must survive SIGKILL, and no tick may be partial."""
    rows = 20_000
    digests = [int(x) for x in call("oracle-digests", rows).split()]
    rng = random.Random(2)
    for engine in ("sqlite", "glance", "oneline"):
        lost = torn = 0
        stops = []
        for i in range(rounds):
            d = os.path.join(work, f"kill-{engine}-{i}")
            os.mkdir(d)
            limit = 30 if engine == "oneline" else 195
            p = subprocess.Popen([BIN, "write", engine, d, str(rows)], stdout=subprocess.PIPE)
            acked = 0
            for _ in range(rng.randint(1, limit)):
                acked = int(p.stdout.readline())
            # A short random wait lands the signal inside a tick.
            try:
                p.wait(rng.random() * 0.004)
            except subprocess.TimeoutExpired:
                pass
            p.kill()
            rest = p.stdout.read().split()
            p.wait()
            acked = int(rest[-1]) if rest else acked
            if engine == "oneline":
                n, part = divmod(int(call("count", engine, d)), 100)
                torn += part > 0
                lost += n < acked
            else:
                got = int(call("digest", engine, d))
                if got not in digests:
                    torn += 1
                else:
                    lost += digests.index(got) < acked
            stops.append(acked)
        print(f"{engine:<8} kills {rounds}  acknowledged-tick losses {lost}  partial ticks {torn}"
              f"  (killed after ticks {min(stops)}..{max(stops)})")


def demo(work):
    rows = 2_000
    want = json.loads(call("oracle", rows))
    print(f"{rows} approvals synced, app killed by iOS, reopened with no network:\n")
    for e, label in (("today", "Today (in-memory cache)"), ("oneline", "Path passed to today's cache"),
                     ("sqlite", "Tuned SQLite"), ("glance", "Snapshot + log")):
        d = os.path.join(work, f"demo-{e}")
        os.mkdir(d)
        call("seed", e, d, rows)
        r = json.loads(call("cold", e, d))
        ids = r["ids"]
        state = "blank inbox" if not ids else f"newest shown {ids[0]}, {len(set(ids) & set(want))}/{len(want)} of the right cards"
        print(f"  {label:<30} {r['total_ns'] / 1e6:7.3f} ms  {state}")
    print(f"\n  Truth: newest is {want[0]}")


def main():
    global BIN
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("mode", choices=("bench", "kill", "demo"))
    p.add_argument("--bin", required=True)
    p.add_argument("--work", required=True)
    p.add_argument("--samples", type=int, default=40)
    p.add_argument("--rounds", type=int, default=40)
    a = p.parse_args()
    BIN = os.path.abspath(a.bin)
    os.makedirs(a.work)
    if a.mode == "bench":
        bench(a.work, a.samples)
    elif a.mode == "kill":
        kill(a.work, a.rounds)
    else:
        demo(a.work)


if __name__ == "__main__":
    main()
