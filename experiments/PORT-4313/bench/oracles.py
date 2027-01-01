"""Independent answers for "what is on screen after N bytes": tmux and pyte.
Usage: oracles.py RECDIR [CUTS]   (pyte must be importable; set PYTHONPATH)
Writes NAME.oracle.json: [{"cut": N, "tmux": [...rows], "pyte": [...rows]}]."""
import glob, json, os, subprocess, sys, time

import pyte

d = os.path.abspath(sys.argv[1])
cuts_wanted = int(sys.argv[2]) if len(sys.argv) > 2 else 12
sock = os.path.join(d, "t.sock")


def tmux(*a):
    return subprocess.run(["tmux", "-S", sock, "-f", "/dev/null", *a], capture_output=True, text=True, env={**os.environ, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"})


def ask_tmux(path, cols, rows):
    done = path + ".done"
    cmd = f"stty raw -echo; cat '{path}'; : > '{done}'; exec sleep 60"
    tmux("new-session", "-d", "-s", "o", "-x", str(cols), "-y", str(rows), cmd)
    tmux("set", "-g", "status", "off")
    tmux("resize-window", "-t", "o", "-x", str(cols), "-y", str(rows))
    while not os.path.exists(done):
        time.sleep(0.01)
    time.sleep(0.15)
    got = tmux("capture-pane", "-p", "-t", "o").stdout.split("\n")
    tmux("kill-session", "-t", "o")
    return [x.rstrip() for x in (got + [""] * rows)[:rows]]


for rec in sorted(glob.glob(os.path.join(d, "*.rec"))):
    name = rec[:-4]
    meta, data = json.load(open(name + ".json")), open(rec, "rb").read()
    ends = [m[1] for m in meta["marks"]]
    step = max(1, len(ends) // cuts_wanted)
    out = []
    for cut in sorted(set(ends[::step] + [ends[-1]])):
        part = f"{name}.{cut}.part"
        with open(part, "wb") as f:
            f.write(data[:cut])
        s = pyte.Screen(meta["cols"], meta["rows"])
        st = pyte.ByteStream(s)
        try:
            st.feed(data[:cut])
            py = [x.rstrip() for x in s.display]
        except Exception as e:  # pyte rejects some private sequences
            py = None
        out.append({"cut": cut, "tmux": ask_tmux(part, meta["cols"], meta["rows"]), "pyte": py})
    with open(name + ".oracle.json", "w") as f:
        json.dump(out, f)
    print(os.path.basename(name), len(out), "cuts")
