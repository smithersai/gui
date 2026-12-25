"""Summarise bench output: python3 report.py results.jsonl"""
import json
import statistics
import sys

LANES = ["today", "replay", "sync_ws", "sync_udp"]
KEYS = {"typing": "net", "flood": "rate_kBps", "tui": "updates"}
rows = [json.loads(line) for line in open(sys.argv[1]) if line.startswith("{")]
groups = {}
for r in rows:
    if "error" in r:
        print("FAILED RUN", r)
        continue
    groups.setdefault((r["test"], r.get(KEYS.get(r["test"], ""), "")), {}).setdefault(r["lane"], []).append(r)
for (test, variant), lanes in groups.items():
    print(f"\n{test} {variant}  (median [min..max] over seeds; k/n for yes-no results; null = never happened)")
    fields = [f for f in next(iter(lanes.values()))[0] if f not in ("test", "lane", "seed", KEYS.get(test))]
    print(f"  {'':34}" + "".join(f"{lane:>26}" for lane in LANES))
    for f in fields:
        cells = []
        for lane in LANES:
            v = [r[f] for r in lanes.get(lane, [])]
            got = [x for x in v if x is not None]
            if not v:
                cells.append("-")
            elif isinstance(v[0], bool):
                cells.append(f"{sum(v)}/{len(v)}")
            elif not got:
                cells.append(f"never 0/{len(v)}")
            else:
                miss = f" {len(got)}/{len(v)}" if len(got) < len(v) else ""
                cells.append(f"{statistics.median(got):g} [{min(got):g}..{max(got):g}]{miss}")
        print(f"  {f:34}" + "".join(f"{c:>26}" for c in cells))
