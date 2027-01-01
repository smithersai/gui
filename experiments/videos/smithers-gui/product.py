"""Video 2, Product: close the tab, keep the shell. Terminal text comes from evidence/session.json."""
import json, pathlib
from vidkit import *

D = json.loads((pathlib.Path(__file__).parent / "evidence/session.json").read_text())
T = D["tutorial"]
PID, SID = T["created"]["pid"], T["created"]["id"]
SHORT = SID[:7] + "..."
TAB1, TAB2 = T["tab1_steps"], T["tab2_steps"]
HELD = T["held_before_reattach"]
MISSING = T["missing_from_tab2"]
SRC = "Recorded 2026-12-25 on Linux x86-64 with binaries built from 737261bb: evidence/session.json."


def terminal(c, box, name, k=1.0, live=True):
    c.panel(box, k, edge=TEAL if live else GRID)
    c.text((box[0] + 20, box[1] + 12), name, 17, TEAL if live else MUTED, "monob", k, on=PANEL)


def step_rows(c, x, y, values, k, color, rows=8, cols=1, col_w=150, marks=()):
    for i, v in enumerate(values[-rows * cols:]):
        c.text((x + (i // rows) * col_w, y + (i % rows) * 30), f"step {v}", 20,
               CORAL if v in marks else color, "mono", k, on=PANEL)


def opening(c, t, s):
    c.text((MARGIN, 150), "Close the tab, keep the shell", 54, INK, "bold")
    c.text((MARGIN, 232), "A terminal session that outlives its window", 30, AMBER)
    k = ease(t, s.at(1))
    c.panel((MARGIN, 350, W - MARGIN, 500), k)
    c.text((MARGIN + 28, 372), "What was run", 24, INK, "bold", k, on=PANEL)
    c.text((MARGIN + 28, 412), "smithers-session-daemon and smithers-session-connect, on Linux", 22, INK, "sans", k, on=PANEL)
    c.text((MARGIN + 28, 450), "Not run: the Mac app. It needs macOS and Xcode.", 22, CORAL, "sans", k, on=PANEL)
    c.source(SRC)


def build(c, t, s):
    c.title("1  Build the session tools")
    terminal(c, (MARGIN, 140, W - MARGIN, 440), "shell")
    rows = [("$ cd libsmithers", INK, 0), ("$ zig build", INK, 0.6), ("$ ls zig-out/bin", INK, 0),
            ("smithers-session-connect", AMBER, 0.3), ("smithers-session-daemon", AMBER, 0.3)]
    for i, (r, col, d) in enumerate(rows):
        start = s.at(0 if i < 2 else 1) + d
        c.text((MARGIN + 24, 190 + i * 44), r, 24, col, "mono", ease(t, start, 0.3), on=PANEL)
    k = ease(t, s.at(1) + 0.8)
    c.text((MARGIN, 474), "daemon", 22, AMBER, "monob", k)
    c.text((190, 474), "owns the shells", 22, INK, "sans", k)
    c.text((MARGIN, 514), "connect", 22, AMBER, "monob", k)
    c.text((190, 514), "is what each terminal tab runs", 22, INK, "sans", k)
    c.source("Zig 0.15.2, as pinned in .zigversion. Output of ls shown without other columns.")


def create(c, t, s):
    c.title("2  Start the daemon and create a session")
    terminal(c, (MARGIN, 136, W - MARGIN, 330), "shell, then one JSON line on the socket")
    rows = ['$ smithers-session-daemon --socket $S &',
            '{"jsonrpc":"2.0", "id":1, "method":"session.create", "params":{',
            '   "title":"counter", "shell":"/bin/sh", "cwd":"/tmp",',
            '   "command":"i=0; while :; do i=$((i+1)); echo \\"step $i\\"; sleep 0.25; done"}}']
    for i, r in enumerate(rows):
        c.text((MARGIN + 24, 180 + i * 35), r, 20, AMBER if i == 0 else INK, "mono",
               ease(t, s.at(0) + (0 if i == 0 else 1.4), 0.4), on=PANEL)
    k = ease(t, s.at(1))
    c.panel((MARGIN, 356, W - MARGIN, 560), k)
    c.text((MARGIN + 20, 368), "reply, shortened", 17, TEAL, "monob", k, on=PANEL)
    for i, (a, b) in enumerate([("id", SHORT), ("pid", PID), ("state", T["created"]["state"])]):
        c.text((MARGIN + 24, 410 + i * 46), a, 24, MUTED, "mono", k, on=PANEL)
        c.text((230, 410 + i * 46), str(b), 24, AMBER if a == "state" else INK, "monob", k, on=PANEL)
    c.text((560, 502), "running, with no window attached", 22, MUTED, "sans", ease(t, s.at(1) + 1), on=PANEL)
    c.source(SRC)


def status(c, y, label, value, k=1.0, color=INK):
    c.text((760, y), label, 19, MUTED, "sans", k)
    c.text((760, y + 26), value, 28, color, "bold", k)


def attach(c, t, s):
    c.title("3  Open a tab")
    c.text((MARGIN, 134), f"$ smithers-session-connect {SHORT} --socket $S", 22, AMBER, "mono")
    terminal(c, (MARGIN, 186, 700, 560), "tab 1")
    shown = [v for i, v in enumerate(TAB1) if t > s.at(0) + 0.8 + max(0, v - MISSING[0] + 1) * 0.36]
    step_rows(c, MARGIN + 24, 232, shown, 1, INK, rows=10, cols=2, col_w=260)
    status(c, 196, "Session state", T["tab1_open"]["state"], ease(t, s.at(0) + 0.8), TEAL)
    k = ease(t, s.at(1))
    status(c, 290, "Replayed on opening", f"steps {HELD[0]} to {MISSING[0] - 1}", k)
    status(c, 384, "Then live", f"steps {MISSING[0]} to {TAB1[-1]}", ease(t, s.at(1) + 1))
    c.source(SRC)


def closed(c, t, s):
    c.title("4  Close the tab")
    done = t > s.at(0) + 1.2
    terminal(c, (MARGIN, 140, 700, 560), "tab 1, closed" if done else "tab 1", live=not done)
    step_rows(c, MARGIN + 24, 190, TAB1, 1 - 0.6 * ease(t, s.at(0) + 1), INK, rows=10, cols=2, col_w=260)
    status(c, 150, "Session state", "detached" if done else "running", 1, AMBER if done else TEAL)
    a, b = T["tab1_closed"]["scrollbackBytes"], T["while_away"]["scrollbackBytes"]
    k = ease(t, s.at(1))
    n = round(a + (b - a) * ease(t, s.at(1) + 0.3, 2.5))
    status(c, 250, "Output saved by the daemon", f"{n} bytes", k)
    c.rect((760, 330, 760 + 420, 342), GRID, k)
    c.rect((760, 330, 760 + 420 * n / b, 342), AMBER, k)
    status(c, 380, "Shell process", f"pid {PID}, still running", ease(t, s.at(1) + 1))
    c.source(f"session.info just after closing ({a} bytes) and 2.5 seconds later ({b} bytes). evidence/session.json.")


def reopen(c, t, s):
    c.title("5  Open a new tab on the same session")
    terminal(c, (MARGIN, 140, 700, 560), "tab 2")
    replay = [v for v in TAB2 if v in HELD]
    live = [v for v in TAB2 if v not in HELD and t > s.at(1) + 0.3 * (v - HELD[-1])]
    step_rows(c, MARGIN + 24, 190, replay + live, ease(t, s.at(0) + 0.6, 0.3), INK, rows=10, cols=2, col_w=260)
    status(c, 150, "Session state", T["tab2_open"]["state"], 1, TEAL)
    status(c, 250, "Replayed at once", f"{len(replay)} steps, up to {HELD[-1]}", ease(t, s.at(0) + 0.8))
    status(c, 350, "Then live", f"steps {HELD[-1] + 1} to {TAB2[-1]}", ease(t, s.at(1) + 0.8))
    status(c, 450, "Not replayed", f"steps {MISSING[0]} to {MISSING[-1]}", ease(t, s.at(1) + 1.2), CORAL)
    c.source(SRC)


def verify(c, t, s):
    c.title("How to tell it worked")
    rows = [("Same shell", f"pid {PID} in all six replies"),
            ("Right states", "running, then detached, then running"),
            ("Work continued", f"the count went from {TAB1[-1]} to {TAB2[-1]} with no restart")]
    for i, (a, b) in enumerate(rows):
        k = ease(t, s.at(0) + 0.3 + i * 0.9)
        y = 140 + i * 84
        c.panel((MARGIN, y, W - MARGIN, y + 70), k)
        x, m = MARGIN + 34, y + 35
        c.line([(x - 9, m), (x - 2, m + 8), (x + 11, m - 9)], TEAL, 4, k, PANEL)
        c.text((MARGIN + 66, m), a, 24, INK, "bold", k, "lm", PANEL)
        c.text((370, m), b, 21, MUTED, "sans", k, "lm", PANEL)
    k = ease(t, s.at(1))
    c.panel((MARGIN, 410, W - MARGIN, 560), k, edge=CORAL)
    c.text((MARGIN + 28, 428), f"The gap: steps {MISSING[0]} to {MISSING[-1]}", 24, CORAL, "bold", k, on=PANEL)
    c.text((MARGIN + 28, 468), "While a tab is open, its output goes straight to the tab.", 21, INK, "sans", k, on=PANEL)
    c.text((MARGIN + 28, 504), "The daemon keeps no copy, so a new tab cannot replay it.", 21, INK, "sans", k, on=PANEL)
    c.source("Observed in the recorded run. The code path is native.zig:301 to 317 at 737261bb.")


def closing(c, t, s):
    c.title("Try it yourself")
    for i, r in enumerate(["cd libsmithers && zig build", "python3 evidence/capture_session.py BIN WORK OUT.json"]):
        k = ease(t, s.at(0) + i * 0.6)
        c.panel((MARGIN, 160 + i * 100, W - MARGIN, 232 + i * 100), k)
        c.text((MARGIN + 28, 196 + i * 100), r, 25, AMBER, "mono", k, "lm", PANEL)
    c.text((MARGIN, 400), "In the Mac app, a native terminal tab builds this same connect command.", 23, INK, "sans", ease(t, s.at(0) + 1.4))
    c.text((MARGIN, 440), "That step was read in the source, not run.", 23, MUTED, "sans", ease(t, s.at(0) + 1.4))
    c.source("Smithers.SessionStore.swift:591 at 737261bb. Full steps: README.md in this bundle.")


VIDEO = Video("product", "Product tutorial", [
    Scene("opening", [
        "Close a terminal window and its shell usually dies. Smithers GUI keeps it alive.",
        "This is a real run of its two session tools on Linux. The Mac app itself was not run."], opening),
    Scene("build", [
        "Build the core library with Zig 0.15.2.",
        "You get two tools: a daemon that owns shells, and a client for each tab."], build),
    Scene("create", [
        "Start the daemon, then ask it for a shell that counts upward four times a second.",
        "The reply gives an id and a process number. The shell is already running."], create),
    Scene("attach", [
        "Open a tab by passing that id to the connect tool.",
        "It first replays what you missed, then shows new output live."], attach),
    Scene("closed", [
        "Now close the tab. The session changes to detached.",
        "The shell keeps counting, and the daemon saves its output."], closed),
    Scene("reopen", [
        "Open a second tab with the same id. The saved steps appear at once.",
        f"Then the live count carries on, up to {TAB2[-1]}."], reopen),
    Scene("verify", [
        "Check three things: the same process number, the expected states and a count that never restarts.",
        f"Also note the gap. Steps {MISSING[0]} to {MISSING[-1]} went only to the first tab, so they are not replayed."], verify),
    Scene("closing", [
        "The capture script in this bundle repeats the whole run and records what it sees."], closing, hold=2.0),
])
