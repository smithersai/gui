"""Video 3, Engineering: one session.attach request, traced and measured."""
import json, pathlib
from vidkit import *

D = json.loads((pathlib.Path(__file__).parent / "evidence/session.json").read_text())
SWEEP = D["sweep"]
CRASH = D["reconnects"]
PATCHED = json.loads((pathlib.Path(__file__).parent / "evidence/session_patched.json").read_text())
assert all(r["session_connect"] == r["looping_reader"] for r in PATCHED["sweep"])
assert all(r["pings_answered"] == r["limit"] and r["daemon_exit"] == 0 for r in PATCHED["reconnects"])
KIB = 1024
SHA = "737261bb"

# name: (path, first line, source lines). checks.py --source compares these with the repository.
EXCERPTS = {
    "dispatch": ("libsmithers/src/session/server.zig", 412, [
        'if (std.mem.eql(u8, req.method, "session.create")) return self.createSession(connection, req);',
        'if (std.mem.eql(u8, req.method, "session.attach")) return self.attachSession(connection, req);',
        'if (std.mem.eql(u8, req.method, "session.detach")) return self.detachSession(connection, req);']),
    "attach": ("libsmithers/src/session/native.zig", 171, [
        "const scrollback = try self.scrollback.snapshot(allocator);",
        "errdefer allocator.free(scrollback);",
        "self.state_value = .running;",
        "self.mutex.unlock();",
        "",
        "// Wait for reader thread to pause and stop reading from the fd",
        "// This prevents the race where reader consumes data meant for client",
        "var waits: usize = 0;",
        "while (!self.reader_paused.load(.seq_cst) and waits < 50) : (waits += 1) {",
        "    std.Thread.sleep(10 * std.time.ns_per_ms);",
        "}",
        "return .{ .fd = self.handle.master_fd, .scrollback = scrollback };"]),
    "rights": ("libsmithers/src/session/fd_passing.zig", 37, [
        "header.* = .{",
        "    .cmsg_len = @intCast(cmsgLen(@sizeOf(posix.fd_t))),",
        "    .cmsg_level = solSocket(),",
        "    .cmsg_type = scmRights(),",
        "};"]),
    "receive": ("libsmithers/cli/session-connect.zig", 73, [
        "const received = try fd_passing.recvFd(allocator, socket_fd, attach_payload_max);"]),
    "release": ("libsmithers/src/session/server.zig", 46, [
        "if (prev == 1) {",
        "    var attached = self.takeAttachedSessions();",
        "    defer attached.deinit(self.allocator);",
        "    for (attached.items) |session| session.release();",
        "    self.allocator.destroy(self);",
        "}"]),
}


def excerpt(c, name, y, k=1.0, size=19, lit=()):
    path, first, lines = EXCERPTS[name]
    leading = size + 9
    c.panel((MARGIN, y, W - MARGIN, y + 46 + leading * len(lines) + 8), k)
    c.text((MARGIN + 20, y + 11), f"{path.split('/')[-1]} @ {SHA}", 16, TEAL, "monob", k, on=PANEL)
    c.code(MARGIN + 10, y + 42, lines, first, size, k, lit, leading)


def opening(c, t, s):
    c.text((MARGIN, 150), "One attach, six stops", 60, INK, "bold")
    c.text((MARGIN, 236), "How a new tab gets hold of a running shell", 30, AMBER)
    k = ease(t, s.at(0) + 0.8)
    c.panel((MARGIN, 350, W - MARGIN, 440), k)
    c.text((W / 2, 395), '{"method":"session.attach", "params":{"sessionId":"sess-1-..."}}', 24, INK, "mono", k, "mm", PANEL)
    c.source(f"smithersai/gui at {SHA}. Traced in source and run on Linux x86-64, 2026-12-25.")


STOPS = [
    ("1  Tab", "SessionStore.swift:591", "builds the command"),
    ("2  Client", "session-connect.zig:65", "writes one JSON line"),
    ("3  Router", "server.zig:413", "matches the method"),
    ("4  Session", "native.zig:165", "locks, sets running"),
    ("5  Scrollback", "buffer.zig:61", "copies saved bytes"),
    ("6  Reply", "fd_passing.zig:23", "sends JSON and the fd"),
]


def route(c, t, s):
    c.title("The route")
    bw, bh, gap = 340, 132, 74
    pos = []
    for i in range(6):
        col = i if i < 3 else 5 - i
        pos.append((MARGIN + col * (bw + gap), 146 if i < 3 else 380))
    c.text((MARGIN, 329), "Client and daemon talk over a Unix socket that only this user can open.", 20, MUTED,
           "sans", ease(t, s.at(0) + 1.5), "lm")
    for i, ((x, y), (name, where, what)) in enumerate(zip(pos, STOPS)):
        start = s.at(0) + i * 0.75 if i < 3 else s.at(1) + (i - 3) * 1.1
        k = ease(t, start)
        c.panel((x, y, x + bw, y + bh), k, mix(PANEL, GRID, 0.4), edge=AMBER if i < 5 else TEAL)
        on = mix(PANEL, GRID, 0.4)
        c.text((x + 20, y + 14), name, 25, INK, "bold", k, on=on)
        c.text((x + 20, y + 54), where, 19, TEAL, "mono", k, on=on)
        c.text((x + 20, y + 90), what, 20, INK, "sans", k, on=on)
        if i:
            g = ease(t, start - 0.35, 0.4)
            px, py = pos[i - 1]
            if i < 3:
                c.arrow((px + bw + 6, py + bh / 2), (x - 8, y + bh / 2), AMBER, g)
            elif i == 3:
                c.arrow((x + bw / 2, py + bh + 6), (x + bw / 2, y - 8), AMBER, g)
            else:
                c.arrow((px - 6, py + bh / 2), (x + bw + 8, y + bh / 2), AMBER, g)
    c.source("Stop 1 was read, not run: it is macOS code. Stops 2 to 6 were run.")


def attach(c, t, s):
    c.title("Stop 4: hand over without a race")
    lit = () if t < s.at(0) + 0.6 else (171, 173) if t < s.at(1) else (179, 180, 181)
    excerpt(c, "attach", 136, size=20, lit=lit)
    k = ease(t, s.at(1))
    c.text((MARGIN, 552), "Limit: 50 checks, 10 ms apart, so at most about half a second", 21, AMBER, "sans", k)
    c.source(f"libsmithers/src/session/native.zig:171-182 at {SHA}.")


def handoff(c, t, s):
    c.title("Stop 6: pass the terminal itself")
    excerpt(c, "rights", 134, size=19, lit=() if t < 1 else (39, 40))
    y = 400
    for x, name in ((MARGIN, "Tab"), (500, "Daemon"), (944, "Shell PTY")):
        c.panel((x, y, x + 280, y + 74), edge=GRID)
        c.text((x + 140, y + 37), name, 24, INK, "bold", 1, "mm", PANEL)
    c.arrow((494, y + 37), (346, y + 37), AMBER, ease(t, s.at(0) + 0.8, 0.8))
    c.text((420, y + 14), "fd", 20, AMBER, "monob", ease(t, s.at(0) + 1.2), "mm")
    g = ease(t, s.at(1), 1.4)
    path = [(1084, y + 92), (1084, y + 134), (196, y + 134), (196, y + 92)]
    if g > 0:
        cut = g * 3
        pts = [path[0]]
        for i in range(3):
            f = min(1, max(0, cut - i))
            if f:
                a, b = path[i], path[i + 1]
                pts.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f))
        c.line(pts, TEAL, 4)
        if g > 0.99:
            c.arrow((196, y + 100), (196, y + 82), TEAL, 1, 4)
            c.arrow((1084, y + 100), (1084, y + 82), TEAL, 1, 4)
        for j in range(4):
            q = ((t - s.at(1)) * 0.35 + j / 4) % 1
            if g > 0.99:
                c.dot(1084 - 888 * q, y + 134, 7, INK)
    c.text((640, y + 158), "keystrokes and output", 20, TEAL, "sans", ease(t, s.at(1) + 1), "mm")
    c.source(f"libsmithers/src/session/fd_passing.zig:37-41 at {SHA}. SCM_RIGHTS is the Unix message type that carries an open file.")


def graph(c, t, s):
    c.title("How much history does a new tab get back?")
    left, right, top, base = 130, 1190, 176, 510
    xmax, ymax = 520, 280

    def pt(a, b):
        return left + (right - left) * a / KIB / xmax, base - (base - top) * b / KIB / ymax
    for v in (0, 64, 128, 192, 256):
        y = pt(0, v * KIB)[1]
        c.line([(left, y), (right, y)], GRID, 1)
        c.text((left - 12, y), str(v), 17, MUTED, "sans", 1, "rm")
    for v in (0, 128, 256, 384, 512):
        c.text((pt(v * KIB, 0)[0], base + 10), str(v), 17, MUTED, "sans", 1, "ma")
    c.text((MARGIN, 136), "KiB returned", 18, MUTED)
    c.text((right, base + 38), "KiB of output saved while no tab was open", 18, MUTED, "sans", 1, "ra")
    rows = {}
    for r in SWEEP:
        rows.setdefault(r["scrollback"], []).append(r)
    for key, color, when, r in (("looping_reader", TEAL, s.at(0) + 0.6, 6), ("session_connect", CORAL, s.at(1) + 0.3, 8)):
        g = ease(t, when, 2.0) * len(rows)
        last = None
        for i, (size, rs) in enumerate(sorted(rows.items())):
            if g <= i:
                break
            for x in rs:
                p = pt(size, x[key])
                if last and x is rs[0]:
                    c.line([last, p], color, 3)
                c.dot(*p, r, color)
            last = pt(size, rs[0][key])
    c.text((pt(300 * KIB, 0)[0], 218), "reader that loops until the newline", 21, TEAL, "bold", ease(t, s.at(0) + 2), "la")
    c.text((pt(300 * KIB, 0)[0], 470), "session-connect as shipped", 21, CORAL, "bold", ease(t, s.at(1) + 1.6), "la")
    c.source(f"{len(SWEEP)} runs: 12 sizes, 3 each, fresh daemon per run. Linux only, macOS not measured. evidence/session.json.")


FIRST_BAD = min((r for r in SWEEP if r["session_connect"] < r["looping_reader"]), key=lambda r: r["scrollback"])
LAST_GOOD = max((r for r in SWEEP if r["session_connect"] == r["looping_reader"]), key=lambda r: r["scrollback"])


def cause(c, t, s):
    c.title("Why it drops to zero")
    excerpt(c, "receive", 134, size=19)
    c.text((MARGIN, 246), "One call, one receive. A long reply arrives in pieces.", 24, INK, "sans", ease(t, s.at(0) + 0.6))
    whole, got = FIRST_BAD["reply_bytes"], FIRST_BAD["first_recvmsg"]
    scale = 1100 / whole
    k = ease(t, s.at(0) + 1.2)
    c.text((MARGIN, 306), f"Reply for {FIRST_BAD['scrollback'] // KIB} KiB of history: {whole:,} bytes", 21, MUTED, "sans", k)
    c.rect((MARGIN, 342, MARGIN + 1100, 382), GRID, k)
    c.rect((MARGIN, 342, MARGIN + got * scale * ease(t, s.at(0) + 1.6, 1.2), 382), AMBER)
    c.text((MARGIN, 396), f"first receive: {got:,}", 21, AMBER, "bold", ease(t, s.at(0) + 2.4))
    c.text((MARGIN + 1100, 396), f"left behind: {whole - got:,}", 21, CORAL, "bold", ease(t, s.at(0) + 2.4), "ra")
    k = ease(t, s.at(1))
    c.text((MARGIN, 466), "The closing quote is missing, so the replay step gives up and draws nothing.", 23, INK, "sans", k)
    c.text((MARGIN, 506), f"{LAST_GOOD['scrollback'] // KIB} KiB came back whole. {FIRST_BAD['scrollback'] // KIB} KiB came back empty.", 23, CORAL, "bold", k)
    c.source(f"session-connect.zig:73 and :376 at {SHA}. Byte counts measured on Linux, 2026-12-25.")


def crash(c, t, s):
    c.title("A second fault, in the daemon")
    excerpt(c, "release", 134, size=20, lit=() if t < s.at(0) + 0.8 else (48, 50))
    k = ease(t, s.at(0) + 0.8)
    c.text((MARGIN, 384), "The defer on line 48 runs last, after line 50 has freed self.", 24, INK, "sans", k)
    c.text((MARGIN, 438), "Short connections answered before exit, limit 400", 19, MUTED, "sans", ease(t, s.at(1)))
    for i, r in enumerate(CRASH):
        kk = ease(t, s.at(1) + 0.3 + i * 0.25)
        x = MARGIN + i * 236
        c.panel((x, 474, x + 220, 568), kk)
        c.text((x + 20, 484), str(r["pings_answered"]), 32, CORAL, "bold", kk, on=PANEL)
        c.text((x + 20, 530), f"exit signal {-r['daemon_exit']}", 18, MUTED, "sans", kk, on=PANEL)
    c.source(f"libsmithers/src/session/server.zig:46-51 at {SHA}. {len(CRASH)} fresh daemons, debug build, one attach each, then pings.")


def closing(c, t, s):
    c.title("What the trace shows")
    rows = [("The design holds", "The shell outlives its tab, and live output skips the daemon", TEAL),
            ("The reader needs a loop", "On Linux, replays past about 26 KiB are lost without one", CORAL),
            ("The cleanup needs reordering", "It must stop using the connection after freeing it", CORAL)]
    for i, (a, b, col) in enumerate(rows):
        k = ease(t, s.at(0) + i * 0.8)
        y = 150 + i * 120
        c.rect((MARGIN, y, MARGIN + 6, y + 82), col, k)
        c.text((MARGIN + 28, y + 4), a, 29, INK, "bold", k)
        c.text((MARGIN + 28, y + 48), b, 22, MUTED, "sans", k)
    c.text((MARGIN, 526), "The project's own suite passed here, 216 of 216. It covers neither case.", 22, INK, "sans", ease(t, s.at(1)))
    c.source("zig build test at 737261bb on Linux, before the trial edits. Trial edits: evidence/probe.diff, not submitted upstream.")


VIDEO = Video("engineering", "Engineering trace", [
    Scene("opening", ["Opening a tab on a running shell takes one request. Let's follow it."], opening),
    Scene("route", [
        "The Mac app builds a command. The client sends one line, and the daemon routes it.",
        "The session copies its saved output, changes state and sends back a reply."], route),
    Scene("attach", [
        "Under a lock, the session copies its history and marks itself running.",
        "Then it waits for its own reader to pause, so two readers do not compete."], attach),
    Scene("handoff", [
        "The reply carries the open terminal itself, as a file descriptor.",
        "From then on, keystrokes and output bypass the daemon."], handoff),
    Scene("graph", [
        "We measured the replay. The daemon returns all saved output, up to 256 KiB.",
        f"The shipped client shows it only up to about {LAST_GOOD['scrollback'] // KIB} KiB. Beyond that, nothing."], graph),
    Scene("cause", [
        "The client receives once, but Linux delivers a long reply in pieces.",
        "With the end missing, it skips the replay and reports no error."], cause),
    Scene("crash", [
        "Repeated connections exposed a second fault: cleanup reads memory it has just freed.",
        f"All {len(CRASH)} test daemons crashed within {max(r['pings_answered'] for r in CRASH) + 1} short connections."], crash),
    Scene("closing", [
        "The hand-off works. Two small trial edits removed both faults in every repeat run.",
        "The existing tests all pass, so each fault needs a new test."], closing, hold=2.0),
])
