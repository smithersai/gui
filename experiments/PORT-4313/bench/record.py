"""Record real programs in a real PTY. Usage: record.py OUTDIR
Each NAME.rec holds the raw bytes; NAME.json holds [seconds, end offset] per read plus the size.
Every program works on files created here, so no host data is captured."""
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

out = os.path.abspath(sys.argv[1])
work = os.path.join(out, "work")
os.makedirs(work, exist_ok=True)
COLS, ROWS = 100, 30
with open(os.path.join(work, "a.c"), "w") as f:
    for i in range(400):
        f.write(f"int fn_{i}(int x) {{ return x * {i}; }} /* 中文 café line {i} */\n")
git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-C", work]
if not os.path.isdir(os.path.join(work, ".git")):
    subprocess.run(["git", "init", "-q", work], check=True)
    for i in range(12):
        with open(os.path.join(work, "a.c"), "a") as f:
            f.write(f"int extra_{i};\n")
        subprocess.run([*git, "add", "a.c"], check=True)
        subprocess.run([*git, "commit", "-qm", f"change {i}"], check=True)

E = b"\x1b"
JOBS = {
    "vim": (["vim", "-u", "NONE", "-N", "--cmd", "syntax on", "--cmd", "set nu ruler hlsearch t_RV= t_u7= swapfile dir=/nonexistent noswapfile", "a.c"],
            [b"\x06", b"\x06", b"/fn_77\r", b"dd", b"p", b"5yy", b"P", b"iinserted text here" + E, b"o\tnew line" + E, b"u", b":split\r", b"\x04", b"G", b"gg", b"\x05\x05\x05", b"\x19", b"xxx", b":q!\r", b":q!\r"]),
    "less": (["less", "-R", "a.c"], [b" ", b" ", b"b", b"/fn_200\r", b"kkkk", b"jjjjjj", b"G", b"g", b"q"]),
    "nano": (["nano", "-I", "a.c"], [b"hello ", b"\r", b"\x16", b"\x16", b"\x19", b"\x0b\x0b", b"\x15", b"\x1b[B\x1b[B", b"\x18", b"n"]),
    "gitlog": ([*git, "-c", "color.ui=always", "--no-pager", "log", "-p", "--stat", "--graph"], []),
    "bash": (["bash", "--norc", "--noprofile", "-i"], [
        b"PS1='$ '\r", b"for i in 1 2 3; do echo line $i; done\r", b"echo abcdef\x1b[D\x1b[D\x1b[DXY\x01\x1b[C\x0b\r", b"ls\t\t\r",
        b"for i in $(seq 0 10 100); do printf '\\rprogress %3d%%' $i; sleep 0.02; done; echo\r", b"\x12echo\r", b"seq 1 200\r", b"clear\r", b"exit\r"]),
}
for name, (argv, keys) in JOBS.items():
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        env = {"PATH": os.environ["PATH"], "TERM": "xterm-256color", "LANG": "C.UTF-8", "HOME": work}
        time.sleep(0.2)
        os.execvpe(argv[0], argv, env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    data, marks, t0, pending = b"", [], time.time(), list(keys)
    last = time.time()
    while time.time() - t0 < 30:
        if select.select([fd], [], [], 0.05)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            data += chunk
            marks.append([round(time.time() - t0, 3), len(data)])
            last = time.time()
        elif pending and time.time() - last > 0.25:
            os.write(fd, pending.pop(0))
            last = time.time()
    os.close(fd)
    os.waitpid(pid, 0)
    with open(os.path.join(out, name + ".rec"), "wb") as f:
        f.write(data)
    with open(os.path.join(out, name + ".json"), "w") as f:
        json.dump({"cols": COLS, "rows": ROWS, "marks": marks}, f)
    print(name, len(data), "bytes", len(marks), "reads")
