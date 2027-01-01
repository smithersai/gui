"""Compare vt.zig with an independent decoder (the local tmux) on random VT
streams. Starts a private tmux server on its own socket and ends it afterwards.

usage: python3 oracle.py <path-to-vt-dump> [streams]
"""
import random
import shlex
import subprocess
import sys
import tempfile
import time
from pathlib import Path

WORDS = ["build", "ok", "error:", "→", "é", "漢字", "x" * 30, "tests passed", "100%"]


def stream(rng):
    out = []
    for _ in range(rng.randint(5, 250)):
        n, m = rng.randint(1, 24), rng.randint(1, 80)
        out.append(rng.choice([
            lambda: rng.choice(WORDS) + " ",
            lambda: rng.choice(WORDS) + "\r\n",
            lambda: f"\x1b[{n};{m}H",
            lambda: f"\x1b[{rng.randint(1, 5)}{rng.choice('ABCDPX@')}",
            # Decoders disagree about IL/DL outside the margins (DEC: ignored)
            # and about the column afterwards, so pin both down.
            lambda: f"\x1b[3;20r\x1b[{rng.randint(3, 20)};1H\x1b[{rng.randint(1, 5)}{rng.choice('LM')}\r",
            lambda: f"\x1b[{rng.randint(0, 2)}{rng.choice('JK')}",
            lambda: f"\x1b[{rng.choice(['0', '1;31', '38;5;40', '7'])}m",
            # Never at column 0: tmux alone wraps a backspace back up a line.
            lambda: "\x1b[12G\b\b",
            lambda: rng.choice(["\r", "\t", "\n", "\x1bM", "\x1b7", "\x1b8"]),
            lambda: f"\x1b[{rng.randint(1, 10)};{rng.randint(12, 24)}r",
            lambda: "\x1b]0;window title\x07",
        ])())
    return "".join(out)


def tmux(sock, *args):
    # LANG makes tmux treat its panes as UTF-8.
    return subprocess.run(["tmux", "-u", "-S", sock, "-f", "/dev/null", *args], check=True, capture_output=True,
                          text=True, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "SHELL": "/bin/sh"}).stdout


def reference(sock, work, i, text):
    data, done = work / "stream", work / f"done{i}"
    data.write_text(text, newline="")
    script = f"stty raw -echo; cat {shlex.quote(str(data))}; : > {shlex.quote(str(done))}; sleep 60"
    tmux(sock, "respawn-window", "-k", "-t", "ref", script)
    while not done.exists():
        time.sleep(0.005)
    time.sleep(0.03)  # let tmux drain the pty
    rows = [r.rstrip() for r in tmux(sock, "capture-pane", "-p", "-t", "ref").split("\n")][:24]
    y, x = map(int, tmux(sock, "display-message", "-p", "-t", "ref", "#{cursor_y} #{cursor_x}").split())
    return rows + [""] * (24 - len(rows)), (y, min(x, 79))


def main():
    binary, count = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 200
    work = Path(tempfile.mkdtemp(prefix="vt-oracle-"))
    sock = str(work / "tmux")
    tmux(sock, "new-session", "-d", "-x", "80", "-y", "24", "-n", "ref", "sleep 60", ";", "set", "-g", "status", "off",
         ";", "set", "-g", "remain-on-exit", "on")
    try:
        return compare(binary, count, sock, work)
    finally:
        tmux(sock, "kill-server")


def compare(binary, count, sock, work):
    rng, bad = random.Random(4236), 0
    for i in range(count):
        text = stream(rng)
        out = subprocess.run([binary], input=text.encode(), capture_output=True, check=True).stdout.decode().split("\n")
        rows, cursor = [r.rstrip() for r in out[:24]], tuple(map(int, out[24].split()[1:]))
        want, want_cursor = reference(sock, work, i, text)
        if rows != want or cursor != want_cursor:
            bad += 1
            if bad <= 3:
                print("stream", i, repr(text))
                print("cursor", cursor, want_cursor)
                for r, (a, b) in enumerate(zip(rows, want)):
                    if a != b:
                        print(r, repr(a), "want", repr(b))
    print(f"{count - bad}/{count} streams identical")
    return bad != 0


sys.exit(main())
