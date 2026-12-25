#!/bin/sh
# usage: sh build.sh OUTDIR   (ZIG defaults to `zig`; must be 0.15.2)
# Builds the shipped libsmithers from this checkout and links the experiment to it.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$1
zig=${ZIG:-zig}
mkdir -p "$out"
out=$(cd "$out" && pwd)
(cd "$here/../../libsmithers" && "$zig" build -Doptimize=ReleaseFast --cache-dir "$out/cache" --prefix "$out")
cd "$here"
"$zig" build-exe -OReleaseFast -lc -lsqlite3 -I"$out/include" "$out/lib/libsmithers.a" \
  --cache-dir "$out/cache" -femit-bin="$out/history" src/main.zig
