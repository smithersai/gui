#!/usr/bin/env bash
# Usage: OUT=dir [JAVA_HOME=..] [ZIG=zig [SQLITE_AMALGAMATION=dir]] [ANDROID_NDK_ROOT=..] [LIBSMITHERS=libsmithers.a] ./build.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); out=${OUT:?set OUT to a build directory}; mkdir -p "$out/classes"
CC=${CC:-clang}; warn="-std=c11 -D_GNU_SOURCE -Wall -Wextra -Werror"
opt="-Os -fPIC -fvisibility=hidden -ffunction-sections -fdata-sections -Wl,--gc-sections"
c=$here/core
jh=${JAVA_HOME:-$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")}
inc="-I$jh/include -I$jh/include/linux"
$CC $warn $opt -s -shared $inc "$here/jni/lane_jni.c" "$c/lane.c" "$c/store_journal.c" -o "$out/liblane_journal.so"
$CC $warn $opt -s -shared $inc "$here/jni/lane_jni.c" "$c/lane.c" "$c/store_sqlite.c" -lsqlite3 -o "$out/liblane_sqlite.so"
$CC $warn $opt -s -shared -DLANE_NEGATIVE_CONTROL_NO_REVIEW_CHECK $inc "$here/jni/lane_jni.c" "$c/lane.c" "$c/store_journal.c" -o "$out/liblane_negative.so"
for st in journal sqlite; do
  l=; [ $st = sqlite ] && l=-lsqlite3
  ${SAN_CC:-gcc} $warn -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=all "$here/tests/test_lane.c" "$c/lane.c" "$c/store_$st.c" $l -o "$out/test_$st"
  $CC $warn -O2 "$here/bench/bench.c" "$c/lane.c" "$c/store_$st.c" $l -o "$out/bench_$st"
done
javac --release 8 -Xlint:-options -d "$out/classes" "$here"/java/lane/*.java
if [ -n "${LIBSMITHERS:-}" ]; then
  $CC $warn -I"$here/../../libsmithers/include" "$here/harness/current.c" "$LIBSMITHERS" -lsqlite3 -lm -lpthread -o "$out/current"
fi
if [ -n "${ZIG:-}" ]; then # static binary that runs on any arm64 Linux kernel, phones included; no NDK needed
  "$ZIG" cc -target aarch64-linux-musl -static -s -O2 -std=c11 -D_GNU_SOURCE "$here/bench/bench.c" "$c/lane.c" "$c/store_journal.c" -o "$out/bench_journal_arm64"
  "$ZIG" cc -target aarch64-linux-musl -static -s -O1 -std=c11 -D_GNU_SOURCE "$here/tests/test_lane.c" "$c/lane.c" "$c/store_journal.c" -o "$out/test_journal_arm64"
  if [ -n "${SQLITE_AMALGAMATION:-}" ]; then # directory with sqlite3.c; the NDK offers no SQLite, so an app must bundle it
    "$ZIG" cc -target aarch64-linux-musl -static -s -O2 -std=c11 -D_GNU_SOURCE -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DQS=0 -I"$SQLITE_AMALGAMATION" \
      "$here/bench/bench.c" "$c/lane.c" "$c/store_sqlite.c" "$SQLITE_AMALGAMATION/sqlite3.c" -o "$out/bench_sqlite_arm64"
  fi
fi
if [ -n "${ANDROID_NDK_ROOT:-}" ]; then
  tc=$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin
  "$tc/aarch64-linux-android29-clang" $warn $opt -s -shared -Wl,-z,max-page-size=16384 "$here/jni/lane_jni.c" "$c/lane.c" "$c/store_journal.c" -o "$out/liblane_android_arm64.so"
fi
ls -l "$out"
