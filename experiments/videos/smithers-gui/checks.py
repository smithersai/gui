#!/usr/bin/env python3
"""Check layout, captions, cited code and rendered files.

usage: checks.py [--source DIR] [--mp4 DIR]

--source  a checkout or archive of smithersai/gui at the pinned commit
--mp4     the directory render.py wrote; needs ffprobe and ffmpeg
"""
import argparse, importlib, json, pathlib, subprocess, sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from vidkit import BAND_TOP, FPS, H, W, font, wrap

ap = argparse.ArgumentParser()
ap.add_argument("--source", type=pathlib.Path)
ap.add_argument("--mp4", type=pathlib.Path)
args = ap.parse_args()
failures = []


def check(ok, label):
    print(("ok    " if ok else "FAIL  ") + label)
    if not ok:
        failures.append(label)


def layout_problems(video, every=4):
    seen = set()
    for n in range(0, video.frames, every):
        texts = video.frame(n).texts
        for box, s, zone in texts:
            low = BAND_TOP - 6 if zone == "scene" else H - 8
            if box[0] < 24 or box[2] > W - 24 or box[1] < 12 or box[3] > low:
                seen.add(f"outside its area: {s!r}")
        for i, (a, s, _) in enumerate(texts):
            for b, r, _ in texts[i + 1:]:
                if min(a[2], b[2]) - max(a[0], b[0]) > 1 and min(a[3], b[3]) - max(a[1], b[1]) > 1:
                    seen.add(f"overlap: {s!r} / {r!r}")
    return seen


for slug in ("state", "product", "engineering"):
    v = importlib.import_module(slug).VIDEO
    cues = v.cues()
    check(45 <= v.duration <= 90, f"{slug}: {v.duration:.1f}s is within 45 to 90s")
    problems = layout_problems(v)
    check(not problems, f"{slug}: no clipped or overlapping text {sorted(problems)[:6] or ''}")
    check(all(len(wrap(s, font('sans', 25), 1080)) <= 2 for *_, s in cues), f"{slug}: captions fit two rows")
    rate = max(len(s) / (b - a) for a, b, s in cues)
    check(rate <= 17, f"{slug}: fastest caption {rate:.1f} characters per second")
    check(all(x[1] <= y[0] for x, y in zip(cues, cues[1:])) and cues[-1][1] <= v.duration,
          f"{slug}: {len(cues)} cues in order")
    cover = sum(b - a for a, b, _ in cues) / v.duration
    check(cover >= 0.85, f"{slug}: captions cover {cover:.0%} of the running time")
    check((HERE / "captions" / f"{slug}.vtt").read_text() == v.vtt(), f"{slug}: sidecar matches the burned-in captions")
    if args.mp4:
        path = args.mp4 / f"{slug}.mp4"
        info = json.loads(subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path]))
        st = info["streams"]
        check([x["codec_type"] for x in st] == ["video"], f"{slug}.mp4: one video stream and no audio")
        check((st[0]["width"], st[0]["height"], st[0]["r_frame_rate"], st[0]["pix_fmt"])
              == (W, H, f"{FPS}/1", "yuv420p"), f"{slug}.mp4: 1280x720, {FPS} fps, yuv420p")
        check(int(st[0]["nb_frames"]) == v.frames and abs(float(info["format"]["duration"]) - v.duration) < 0.1,
              f"{slug}.mp4: {st[0]['nb_frames']} frames, {float(info['format']['duration']):.2f}s")
        run = subprocess.run(["ffmpeg", "-v", "error", "-threads", "1", "-i", path, "-f", "null", "-"],
                             capture_output=True, text=True)
        check(run.returncode == 0 and not run.stderr, f"{slug}.mp4: decodes without errors")

if args.source:
    from engineering import EXCERPTS
    for name, (path, first, lines) in EXCERPTS.items():
        real = (args.source / path).read_text().splitlines()[first - 1:first - 1 + len(lines)]
        check([x.strip() for x in real] == [x.strip() for x in lines], f"excerpt {name}: {path}:{first}")

print(f"{len(failures)} failures")
sys.exit(bool(failures))
