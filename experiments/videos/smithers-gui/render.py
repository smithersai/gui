#!/usr/bin/env python3
"""Render the videos and captions.

usage: render.py [--out DIR] [--captions-only] [state] [product] [engineering]
"""
import argparse, importlib, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
ALL = ["state", "product", "engineering"]

ap = argparse.ArgumentParser(description="Render the Smithers GUI videos")
ap.add_argument("videos", nargs="*", help=f"any of {ALL}; default all")
ap.add_argument("--out", type=pathlib.Path, default=HERE / "build", help="directory for the MP4 files")
ap.add_argument("--captions-only", action="store_true", help="rewrite captions/*.vtt and stop")
args = ap.parse_args()
if bad := set(args.videos) - set(ALL):
    ap.error(f"unknown video: {', '.join(sorted(bad))}")

for slug in args.videos or ALL:
    video = importlib.import_module(slug).VIDEO
    (HERE / "captions").mkdir(exist_ok=True)
    (HERE / "captions" / f"{slug}.vtt").write_text(video.vtt())
    if args.captions_only:
        continue
    args.out.mkdir(parents=True, exist_ok=True)
    video.render(args.out / f"{slug}.mp4")
    print(f"{slug}: {video.duration:.1f}s, {video.frames} frames", flush=True)
