"""Video 1, State: a sprint, a pause and a second push."""
import json, pathlib
from vidkit import *

D = json.loads((pathlib.Path(__file__).parent / "evidence/state.json").read_text())
OLD, NEW = D["npm"]
COMMITS = D["commits_by_month_utc"]
SURFACES = sorted(D["lines_by_surface"].items(), key=lambda kv: -kv[1])
NAMES = {"01": "Jan", "02": "Feb", "03": "Mar", "04": "Apr", "05": "May", "06": "Jun",
         "07": "Jul", "08": "Aug", "09": "Sep", "10": "Oct", "11": "Nov", "12": "Dec"}


def opening(c, t, s):
    c.text((MARGIN, 150), "Smithers GUI", 68, INK, "bold", 1)
    c.text((MARGIN, 240), "A sprint, a pause and a second push", 32, AMBER, "sans", 1)
    rows = ["Workflow runs", "Agent sessions", "Terminals", "Tickets"]
    for i, r in enumerate(rows):
        k = ease(t, s.at(1) + i * 0.35)
        x = MARGIN + i * 294
        c.panel((x, 350, x + 276, 430), k)
        c.text((x + 138, 390), r, 24, INK, "sans", k, "mm", PANEL)
    c.text((MARGIN, 470), "macOS 14 or later, Apple silicon", 22, MUTED, "sans", ease(t, s.at(1) + 1.6))
    c.source("Repository README and commit 737261bb, 2026-12-19 UTC. All figures read on 2026-12-25.", 1)


def commits(c, t, s):
    c.title("Commits on main, by month of 2026")
    months = [f"2026-{m:02}" for m in range(4, 13)]
    top, base, left, step = 170, 530, 90, 126
    for v in (0, 200, 400, 600):
        y = base - (base - top) * v / 640
        c.line([(left, y), (W - MARGIN, y)], GRID, 1)
        c.text((left - 12, y), str(v), 16, MUTED, "sans", 1, "rm")
    for i, m in enumerate(months):
        n = COMMITS.get(m, 0)
        when = s.at(0) if i < 2 else s.at(1) if i < 7 else s.at(2)
        k = ease(t, when + 0.12 * (i % 5), 0.8)
        x, h = left + 24 + i * step, (base - top) * n / 640 * k
        c.rect((x, base - h, x + 78, base), AMBER if n > 5 else MUTED)
        c.text((x + 39, base - h - 8), str(n), 22, INK if n else MUTED, "bold", k, "mb")
        c.text((x + 39, base + 12), NAMES[m[5:]], 18, MUTED, "sans", 1, "ma")
    c.source("git log on main at 737261bb: 649 commits, grouped by UTC commit date. Unmerged branches are not counted.")


def surfaces(c, t, s):
    c.title("Where the code sits today")
    big = SURFACES[0][1]
    for i, (name, n) in enumerate(SURFACES):
        k = ease(t, s.at(0) + 0.4 + 0.18 * i, 0.7)
        y = 146 + i * 58
        c.text((290, y + 17), name, 22, INK, "sans", 1, "rm")
        w = 760 * n / big * k
        c.rect((310, y, 310 + w, y + 34), TEAL if name == "Web clients" else AMBER)
        c.text((322 + w, y + 17), f"{n / 1000:.1f}k", 20, INK, "bold", k, "lm")
    k = ease(t, s.at(1))
    c.text((MARGIN, 516), "Status in the README:", 22, MUTED, "sans", k)
    c.text((330, 516), "early / unstable, stable not expected until ~mid-March 2027", 22, CORAL, "bold", k)
    c.source("Lines counted at 737261bb: .swift, .zig, .ts and .tsx files per directory, tests included, vendored Ghostty not included.")


def releases(c, t, s):
    c.title("The engine it fronts: npm releases per month, 2026")
    months = [f"2026-{m:02}" for m in range(1, 13)]
    top, base, left, step = 200, 520, 90, 94
    for v in (0, 10, 20, 30):
        y = base - (base - top) * v / 32
        c.line([(left, y), (W - MARGIN, y)], GRID, 1)
        c.text((left - 12, y), str(v), 16, MUTED, "sans", 1, "rm")
    for i, m in enumerate(months):
        a, b = OLD["by_month"].get(m, 0), NEW["by_month"].get(m, 0)
        x = left + 20 + i * step
        ka, kb = ease(t, s.at(0) + 0.08 * i, 0.7), ease(t, s.at(1) + 0.08 * max(0, i - 7), 0.7)
        ha, hb = (base - top) * a / 32 * ka, (base - top) * b / 32 * kb
        c.rect((x, base - ha, x + 56, base), AMBER)
        if hb > 2:
            c.rect((x, base - ha - hb - (2 if a else 0), x + 56, base - ha - (2 if a else 0)), TEAL)
        total = a + b
        c.text((x + 28, base - ha - hb - 10), str(total), 19, INK if total else MUTED, "bold",
               kb if b or not total else ka, "mb")
        c.text((x + 28, base + 12), NAMES[m[5:]], 18, MUTED, "sans", 1, "ma")
    c.rect((MARGIN, 140, MARGIN + 18, 158), AMBER)
    c.text((MARGIN + 28, 137), f"smithers-orchestrator, {OLD['versions']} versions", 20, INK)
    c.rect((560, 140, 578, 158), TEAL, ease(t, s.at(1)))
    c.text((588, 137), f"smthrs, {NEW['versions']} versions", 20, INK, "sans", ease(t, s.at(1)))
    c.source("registry.npmjs.org package records, 2026-12-25. smithers-orchestrator 0.1.0 to 0.32.0, then smthrs 0.33.0 to 1.0.0-rc.29.")


UNKNOWN = [
    ("Active users", "No figure in the README or docs at this commit"),
    ("App downloads", "The README links a DMG and gives no count"),
    ("GitHub stars and forks", "GitHub web and API were not reachable from this sandbox"),
    ("npm download counts", "api.npmjs.org was not reachable from this sandbox"),
]


def unknown(c, t, s):
    c.title("Adoption: unavailable")
    for i, (what, why) in enumerate(UNKNOWN):
        k = ease(t, s.at(0) + 0.3 + i * 0.5)
        y = 146 + i * 100
        c.panel((MARGIN, y, W - MARGIN, y + 84), k)
        c.text((MARGIN + 24, y + 13), what, 24, INK, "bold", k, on=PANEL)
        c.text((MARGIN + 24, y + 47), why, 20, MUTED, "sans", k, on=PANEL)
        c.text((W - MARGIN - 24, y + 42), "unavailable", 22, CORAL, "bold", k, "rm", PANEL)
    c.source("Checked 2026-12-25. Commits and releases show maintainer activity. They do not show how many people use the app.")


NEIGHBOURS = [
    ("tmux", "Detachable terminal sessions on many Unix systems", "Optional here: the app can use it for split panes"),
    ("cmux", "Ghostty-based macOS terminal with tabs and alerts for coding agents", "Closest overlap: same rendering engine, same agents"),
    ("Vibe Kanban", "Kanban issues that start agents in workspaces", "Its README says the product is sunsetting"),
    ("Smithers GUI", "Terminals beside workflow runs, approvals and run history", "Built around the Smithers engine and JJHub"),
]


def neighbours(c, t, s):
    c.title("Neighbours, in their own words")
    for i, (name, what, note) in enumerate(NEIGHBOURS):
        k = ease(t, s.at(min(i, 2)) + (0.6 if i == 3 else 0.1))
        y = 140 + i * 108
        own = i == 3
        c.panel((MARGIN, y, W - MARGIN, y + 92), k, edge=AMBER if own else None)
        c.text((MARGIN + 24, y + 46), name, 26, AMBER if own else INK, "bold", k, "lm", PANEL)
        c.text((330, y + 16), what, 21, INK, "sans", k, on=PANEL)
        c.text((330, y + 50), note, 19, MUTED, "sans", k, on=PANEL)
    c.source("Project READMEs on 2026-12-25: tmux 0731f0dc, cmux 5e2b53fe, vibe-kanban 09576b3e. A feature reading, not a market ranking.")


def closing(c, t, s):
    c.title("What to watch")
    rows = [("Stability date", "The README's own target is about mid-March 2027"),
            ("Smithers 1.0", "The engine is at 1.0.0-rc.29, and this repository's CI already uses 1.0"),
            ("A usage number", "We found none, so growth cannot be judged yet")]
    for i, (a, b) in enumerate(rows):
        k = ease(t, s.at(0) + i * 0.7)
        y = 170 + i * 124
        c.rect((MARGIN, y, MARGIN + 6, y + 82), AMBER, k)
        c.text((MARGIN + 28, y + 4), a, 30, INK, "bold", k)
        c.text((MARGIN + 28, y + 48), b, 22, MUTED, "sans", k)
    c.source("Sources and retrieval dates: SOURCES.md in this bundle.")


VIDEO = Video("state", "State, 2026-12-25", [
    Scene("opening", [
        "Smithers GUI is a native Mac app for coding agents and their workflows.",
        "One window holds workflow runs, agent sessions, terminals and tickets."], opening),
    Scene("commits", [
        "The first 17 days, in April 2026, brought 620 commits.",
        "Then main went quiet, with one commit from May through October.",
        "Work resumed in late November, with 28 commits since."], commits),
    Scene("surfaces", [
        "The largest part is now the web client, moved in from Smithers in November.",
        "The README calls the app early and unstable until about mid-March 2027."], surfaces),
    Scene("releases", [
        "The workflow engine behind it kept shipping: 92 npm versions by August.",
        "It continues under a new name, smthrs, now at a 1.0 release candidate."], releases),
    Scene("unknown", [
        "How many people use it? We found no dated public figure.",
        "Commits and releases show activity. They say nothing about adoption."], unknown),
    Scene("neighbours", [
        "tmux already keeps terminals alive, and the app can use it.",
        "cmux is the closest neighbour: a Mac terminal for agents, also built on Ghostty.",
        "Vibe Kanban is shutting down. Smithers GUI puts workflow runs beside terminals."], neighbours),
    Scene("closing", [
        "Next, watch the March target, the engine's 1.0 release and a first usage figure."], closing, hold=2.2),
])
