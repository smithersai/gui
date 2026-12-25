#!/usr/bin/env python3
"""Records what the production terminal path sends a browser.

It plays the host's part with real tmux, using the argument vectors of
`@smthrs/platform-cloudflare`'s ContainerTerminal: `new-session -d`, then one
client per viewer on its own pty at 80x24. The owner's pty follows the frame's
size; a watcher is `-f read-only,ignore-size` and its resizes are dropped.

  python3 -I record.py OUT_DIR --conf path/to/tmux.conf [--burst 20000] [--slow-kib 0]

Writes, per viewer, NAME.bin (the bytes) and NAME.json (chunk times and sizes,
resizes by byte offset), plus what tmux itself holds at the end: truth.txt (its
whole history, wrapped rows joined) and screen.txt (its visible rows).

pane.bin is the pane's own output, from `tmux pipe-pane -O`: what the programs
wrote, before tmux paints it. The session's size travels in it as the standard
`CSI 8 ; rows ; cols t`, so a viewer needs no other channel to follow it.
"""
import argparse, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

HERE = os.path.dirname(os.path.abspath(__file__))
# What apps/mvp/infra/sandbox/tmux.conf sets, for a run without that file.
FALLBACK = """set -g window-size latest
set -g history-limit 50000
set -g mouse on
set -g status off
set -g default-terminal "xterm-256color"
set -s escape-time 10
"""


class Client:
    def __init__(self, name, argv, env, cols, rows, slow_kib=0):
        self.name, self.cols, self.rows = name, cols, rows
        self.chunks, self.data, self.resizes = [], bytearray(), []
        self.slow = slow_kib * 1024
        pid, fd = pty.fork()
        if pid == 0:
            os.execvpe(argv[0], argv, env)
        self.pid, self.fd, self.open = pid, fd, True
        self.size(cols, rows, record=False)
        self.start = time.monotonic()

    def size(self, cols, rows, record=True):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        os.kill(self.pid, signal.SIGWINCH)
        if record:
            self.resizes.append([len(self.data), cols, rows])

    def read(self):
        try:
            got = os.read(self.fd, 65536)
        except OSError:
            got = b""
        if not got:
            self.open = False
            return
        self.data += got
        self.chunks.append([round((time.monotonic() - self.start) * 1000, 1), len(got)])
        if self.slow:
            time.sleep(len(got) / self.slow)

    def save(self, out):
        with open(os.path.join(out, self.name + ".bin"), "wb") as f:
            f.write(self.data)
        with open(os.path.join(out, self.name + ".json"), "w") as f:
            json.dump({"cols": self.cols, "rows": self.rows, "bytes": len(self.data), "resizes": self.resizes, "chunks": self.chunks}, f)


WIDTHS = [
    "ok", "好", "한", "→", "│", "✓", "é", "e\u0301", "n\u0303o", "✅", "❌", "⚠", "⚠\ufe0f", "❤\ufe0f", "1\ufe0f\u20e3", "✨", "🙂", "🚀", "🔥",
    "👍🏽", "👨\u200d👩\u200d👧", "🧑\u200d💻", "🇫🇷", "🫨", "🟢", "…", "“q”", "ก็", "नी",
]


def pump(clients, seconds, until=None):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        live = [c for c in clients if c.open]
        ready, _, _ = select.select([c.fd for c in live], [], [], 0.05)
        for c in live:
            if c.fd in ready:
                c.read()
        if not ready and until is not None and until():
            return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--conf")
    ap.add_argument("--cols", type=int, default=120)
    ap.add_argument("--rows", type=int, default=36)
    ap.add_argument("--paced", type=int, default=3000)
    ap.add_argument("--burst", type=int, default=20000)
    ap.add_argument("--slow-kib", type=int, default=0, help="limit how fast each client drains, KiB/s")
    a = ap.parse_args()
    a.out = os.path.abspath(a.out)
    if a.conf is not None:
        a.conf = os.path.abspath(a.conf)
    os.makedirs(a.out, exist_ok=True)
    # A socket's whole path must fit in about 100 bytes, so it is named from here.
    os.chdir(a.out)
    sock = "tmux.sock"
    conf = a.conf
    if conf is None:
        conf = os.path.join(a.out, "tmux.conf")
        with open(conf, "w") as f:
            f.write(FALLBACK)
    env = {"PATH": os.environ["PATH"], "HOME": a.out, "LANG": "C.UTF-8", "TERM": "xterm-256color", "SHELL": "/bin/bash", "PS1": "$ "}
    name = "00000000-0000-4000-8000-000000004438"
    tmux = ["tmux", "-S", sock, "-f", os.path.abspath(conf)]
    run = lambda *args: subprocess.run([*tmux, *args], env=env, capture_output=True)
    run("new-session", "-d", "-s", name, "-c", a.out, "/bin/bash --noprofile --norc")
    owner = Client("owner", [*tmux, "attach-session", "-t", "=" + name], env, 80, 24, a.slow_kib)
    watcher = Client("watcher", [*tmux, "attach-session", "-f", "read-only,ignore-size", "-t", "=" + name], env, 80, 24, a.slow_kib)
    both = [owner, watcher]
    raw = os.path.join(a.out, "pane.raw")
    marks = []

    def resize(cols, rows):
        marks.append([os.path.getsize(raw) if os.path.exists(raw) else 0, cols, rows])
        owner.size(cols, rows)
        pump(both, 0.4)

    pump(both, 0.6)
    resize(a.cols, a.rows)
    run("pipe-pane", "-O", "-t", name, f"exec cat >> {raw}")
    work = f"python3 {os.path.join(HERE, 'workload.py')}"

    def step(command, seconds=120):
        marker = os.path.join(a.out, f"done-{time.monotonic_ns()}")
        os.write(owner.fd, f"{command}; touch {marker}\r".encode())
        if not pump(both, seconds, lambda: os.path.exists(marker)):
            sys.exit(f"timed out: {command}")
        pump(both, 0.3)

    step("PS1='$ '; clear")
    step(f"{work} paced {a.paced}")
    step(f"{work} pager")
    # The window changes size while output is running, as a dragged panel does.
    step(f"({work} paced 600 {a.paced}) & sleep 0.2; wait")
    resize(a.cols - 20, a.rows - 6)
    step(f"{work} paced 400 {a.paced + 600}")
    resize(a.cols, a.rows)
    step(f"{work} burst {a.burst} {a.paced + 1000}")
    again = Client("reattach", [*tmux, "attach-session", "-f", "read-only,ignore-size", "-t", "=" + name], env, 80, 24)
    pump([*both, again], 1.0)
    for c in (*both, again):
        c.save(a.out)
    with open(os.path.join(a.out, "truth.txt"), "wb") as f:
        f.write(run("capture-pane", "-p", "-J", "-S", "-", "-E", "-", "-t", name).stdout)
    with open(os.path.join(a.out, "screen.txt"), "wb") as f:
        f.write(run("capture-pane", "-p", "-t", name).stdout)
    # Where the cursor ends up after each of these is how wide this tmux takes it to be.
    columns = {}
    for i, text in enumerate(WIDTHS):
        run("new-session", "-d", "-s", f"w{i}", "-x", "80", "-y", "5", f"printf %s '{text}'; sleep 9")
        time.sleep(0.15)
        columns[text] = int(run("display-message", "-p", "-t", f"w{i}", "#{cursor_x}").stdout)
    with open(os.path.join(a.out, "columns.json"), "w") as f:
        json.dump(columns, f, ensure_ascii=False)
    run("kill-server")
    with open(raw, "rb") as f:
        pane = f.read()
    marks.append([len(pane), 0, 0])
    with open(os.path.join(a.out, "pane.bin"), "wb") as f:
        for (at, cols, rows), (end, _, _) in zip(marks, marks[1:]):
            f.write(b"\x1b[8;%d;%dt" % (rows, cols))
            f.write(pane[at:end])
    print(json.dumps({"pane": {"bytes": len(pane)}, **{c.name: {"bytes": len(c.data), "chunks": len(c.chunks)} for c in (*both, again)}}))


if __name__ == "__main__":
    main()
