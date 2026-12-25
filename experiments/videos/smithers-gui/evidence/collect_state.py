#!/usr/bin/env python3
"""Reduce public records to evidence/state.json.

usage: collect_state.py SOURCE_DIR BARE_CLONE NPM_ORCHESTRATOR_JSON NPM_SMTHRS_JSON OUT_JSON

The inputs are fetched anonymously; README.md has the exact commands. Commit
author identities are never written out.
"""
import collections, datetime, json, pathlib, subprocess, sys

src, bare, npm_old, npm_new, out = map(pathlib.Path, sys.argv[1:6])
SHA = "737261bb8b01505e9ce9e106d89053cf1e996b43"


def git(*args):
    return subprocess.check_output(["git", f"--git-dir={bare}", *args], text=True)


stamps = [int(x) for x in git("log", SHA, "--format=%ct").split()]
utc = [datetime.datetime.fromtimestamp(s, datetime.timezone.utc) for s in stamps]
months = collections.Counter(t.strftime("%Y-%m") for t in utc)

SURFACES = {
    "macOS app": lambda p: p.suffix == ".swift" and (len(p.parts) == 1 or p.parts[0] in ("macos", "SmithersGUI")),
    "iOS app": lambda p: p.suffix == ".swift" and p.parts[0] == "ios",
    "Shared Swift": lambda p: p.suffix == ".swift" and p.parts[0] == "Shared",
    "Linux GTK shell": lambda p: p.suffix == ".zig" and p.parts[0] == "linux",
    "Zig core": lambda p: p.suffix == ".zig" and p.parts[0] == "libsmithers",
    "Web clients": lambda p: p.suffix in (".ts", ".tsx") and p.parts[0] == "web",
}
lines = collections.Counter()
for f in src.rglob("*"):
    p = f.relative_to(src)
    if not f.is_file() or {"zig-out", ".zig-cache"} & set(p.parts):
        continue
    for name, match in SURFACES.items():
        if match(p):
            lines[name] += f.read_bytes().count(b"\n")


def npm(path):
    d = json.loads(path.read_text())
    rel = sorted((d["time"][v], v) for v in d["versions"])
    return {"package": d["name"], "versions": len(rel), "first": rel[0], "last": rel[-1],
            "dist_tags": d["dist-tags"],
            "by_month": dict(sorted(collections.Counter(t[:7] for t, _ in rel).items()))}


data = {
    "sha": SHA,
    "commits_total": len(stamps),
    "commits_by_month_utc": dict(sorted(months.items())),
    "first_commit_utc": min(utc).isoformat(), "last_commit_utc": max(utc).isoformat(),
    "lines_by_surface": dict(lines),
    "npm": [npm(npm_old), npm(npm_new)],
}
out.write_text(json.dumps(data, indent=1) + "\n")
print(out.read_text())
