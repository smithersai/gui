#!/usr/bin/env python3
"""Drive the real smithers-session-daemon and smithers-session-connect.

usage: capture_session.py BIN_DIR WORK_DIR OUT_JSON

BIN_DIR   libsmithers/zig-out/bin from `zig build` at the pinned commit
WORK_DIR  an existing private directory; HOME and the socket live inside it
OUT_JSON  recorded evidence the Product and Engineering videos are drawn from

Three parts: (1) the tutorial run: create, attach, close the tab, reattach;
(2) a sweep of attach replay size with the shipped client and with a small
reader here that keeps calling recvmsg until the newline arrives;
(3) repeated short connections after one attach.
"""
import array, base64, fcntl, json, os, pathlib, pty, re, select, signal, socket
import struct, subprocess, sys, termios, time

bin_dir, work, out = (pathlib.Path(p).resolve() for p in sys.argv[1:4])
DAEMON, CONNECT = bin_dir / "smithers-session-daemon", bin_dir / "smithers-session-connect"
home = work / "home"
home.mkdir(exist_ok=True)
SOCK = str(work / "run" / "s.sock")
ENV = {"HOME": str(home), "PATH": os.environ["PATH"], "TERM": "xterm-256color"}


def read_line(s):
    """Read one newline-terminated reply, looping over partial receives."""
    buf, fds = b"", array.array("i")
    first = None
    while not buf.endswith(b"\n"):
        data, anc, _, _ = s.recvmsg(1 << 20, socket.CMSG_SPACE(4))
        if not data:
            break
        first = first or len(data)
        for level, kind, payload in anc:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                fds.frombytes(payload[:4])
        buf += data
    return json.loads(buf), list(fds), first, len(buf)


def rpc(method, **params):
    s = socket.socket(socket.AF_UNIX)
    s.connect(SOCK)
    req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    s.sendall(req.encode() + b"\n")
    reply, fds, first, total = read_line(s)
    s.close()
    for fd in fds:
        os.close(fd)
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply["result"], first, total


def info(sid):
    return rpc("session.info", sessionId=sid)[0]


def open_tab(sid):
    pid, fd = pty.fork()
    if pid == 0:
        os.execve(CONNECT, [CONNECT.name, sid, "--socket", SOCK], ENV)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    return pid, fd


def watch(fd, seconds):
    end, data = time.time() + seconds, b""
    while (left := end - time.time()) > 0:
        if select.select([fd], [], [], left)[0]:
            try:
                data += os.read(fd, 65536)
            except OSError:
                break
    return data


def close_tab(pid, fd):
    os.close(fd)  # hangs up the tab's terminal, as closing a window does
    try:
        os.kill(pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)


def steps(raw):
    return [int(n) for n in re.findall(rb"step (\d+)\r?\n", raw)]


def tutorial():
    loop = 'i=0; while :; do i=$((i+1)); echo "step $i"; sleep 0.25; done'
    created = rpc("session.create", title="counter", shell="/bin/sh", command=loop, cwd="/tmp")[0]
    sid = created["id"]
    time.sleep(1.0)
    before = info(sid)
    pid, fd = open_tab(sid)
    tab1 = watch(fd, 2.0)
    during = info(sid)
    close_tab(pid, fd)
    time.sleep(0.3)
    after = info(sid)
    time.sleep(2.5)
    away = info(sid)
    # What the daemon itself still holds at the moment of reattach.
    held = steps(rpc("session.capture", sessionId=sid, lines=500)[0]["text"].encode())
    pid, fd = open_tab(sid)
    tab2 = watch(fd, 1.0)
    again = info(sid)
    alive = pathlib.Path(f"/proc/{created['pid']}").exists()
    close_tab(pid, fd)
    rpc("session.terminate", sessionId=sid)
    time.sleep(0.2)
    s1, s2 = steps(tab1), steps(tab2)
    return {
        "created": created, "before_attach": before, "tab1_open": during,
        "tab1_closed": after, "while_away": away, "tab2_open": again,
        "tab1_steps": s1, "tab2_steps": s2, "held_before_reattach": held,
        "same_shell_pid": len({x["pid"] for x in (created, before, during, after, away, again)}) == 1,
        "shell_alive_at_end": alive,
        "missing_from_tab2": sorted(set(range(1, max(s2) + 1)) - set(s2)),
    }


class Control:
    """Sends many requests over one connection and skips broadcast events."""

    def __init__(self):
        self.s = socket.socket(socket.AF_UNIX)
        self.s.connect(SOCK)
        self.lines = self.s.makefile("rb")

    def __call__(self, method, **params):
        req = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        self.s.sendall(json.dumps(req).encode() + b"\n")
        for line in self.lines:
            reply = json.loads(line)
            if "id" in reply:
                return reply["result"]
        raise ConnectionError("daemon closed the connection")


class Daemon:
    """One daemon process. A negative returncode means a signal ended it."""

    def __enter__(self):
        self.log = open(work / "daemon.log", "a")
        self.proc = subprocess.Popen([DAEMON, "--socket", SOCK, "--idle-seconds", "120"],
                                     env=ENV, stderr=self.log)
        for _ in range(100):
            try:
                self.ping = rpc("daemon.ping")[0]
                return self
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("daemon did not start")

    def __exit__(self, *_):
        try:
            rpc("daemon.shutdown")
        except OSError:
            pass
        self.returncode = self.proc.wait(10)
        self.log.close()


def one_size(size):
    ask = Control()
    cmd = f"stty -echo; head -c {size} /dev/zero | tr '\\0' x; exec cat"
    sid = ask("session.create", shell="/bin/sh", command=cmd, cwd="/tmp")["id"]

    def wait(done):
        for _ in range(400):
            state = ask("session.info", sessionId=sid)
            if done(state):
                return state
            time.sleep(0.02)
        raise ValueError("timed out")

    held = wait(lambda x: x["scrollbackBytes"] >= size)["scrollbackBytes"]
    reply, first, total = rpc("session.attach", sessionId=sid)
    looped = len(base64.b64decode(reply["replayBase64"]))
    wait(lambda x: x["state"] == "detached")  # follows from our socket closing
    proc = subprocess.Popen([CONNECT, sid, "--socket", SOCK], env=ENV,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    shipped = len(watch(proc.stdout.fileno(), 1.2))
    proc.stdin.close()
    proc.wait(5)
    proc.stdout.close()
    return {"scrollback": held, "looping_reader": looped, "session_connect": shipped,
            "first_recvmsg": first, "reply_bytes": total}


def sweep(sizes, repeats=3, attempts=8):
    """Every sample gets a fresh daemon, so an early exit costs one sample."""
    rows, exits = [], []
    for size in sizes:
        good = tries = 0
        while good < repeats and tries < attempts:
            tries += 1
            d = Daemon()
            try:
                with d:
                    rows.append(one_size(size))
                    good += 1
            except (OSError, ValueError) as e:
                print("sample lost:", type(e).__name__, flush=True)
            exits.append(d.returncode)
        print(size, good, "of", tries, "samples;", rows[-1:], exits[-tries:], flush=True)
    return rows, exits


def reconnects(runs=5, limit=400):
    """How many short connections a daemon survives after one attach."""
    out = []
    for _ in range(runs):
        d, n = Daemon(), 0
        try:
            with d:
                sid = rpc("session.create", shell="/bin/sh", command="exec cat", cwd="/tmp")[0]["id"]
                rpc("session.attach", sessionId=sid)
                while n < limit:
                    rpc("daemon.ping")
                    n += 1
        except (OSError, ValueError):
            pass
        out.append({"pings_answered": n, "limit": limit, "daemon_exit": d.returncode})
    print("reconnects", out, flush=True)
    return out


with Daemon() as d:
    result = {
        "captured_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "platform": " ".join(os.uname()[i] for i in (0, 2, 4)),
        "daemon_version": d.ping["version"],
        "tutorial": tutorial(),
    }
result["tutorial_daemon_exit"] = d.returncode
rows, exits = sweep([k * 1024 for k in (4, 16, 24, 26, 28, 32, 64, 128, 192, 256, 384, 512)])
result["sweep"] = rows
result["sweep_daemon_exits"] = exits
result["reconnects"] = reconnects()
out.write_text(json.dumps(result, indent=1) + "\n")
print(json.dumps(result["tutorial"], indent=1))
