#!/usr/bin/env bash
# Phone benchmark: OUT=<build dir> bench/device.sh   (needs adb and one attached arm64 device)
set -euo pipefail
d=/data/local/tmp/port4232
adb shell mkdir -p "$d"
adb push "$OUT/bench_journal_arm64" "$OUT/test_journal_arm64" "$d/"
if [ -f "$OUT/bench_sqlite_arm64" ]; then adb push "$OUT/bench_sqlite_arm64" "$d/"; fi
adb shell "getprop ro.product.model; getprop ro.build.version.sdk; cd $d && ./test_journal_arm64 . 25 && ./bench_journal_arm64 . 200 && { [ ! -f bench_sqlite_arm64 ] || ./bench_sqlite_arm64 . 200; }"
