export ZIG_LOCAL_CACHE_DIR=/Volumes/V2Mine/tmp/core-local ZIG_GLOBAL_CACHE_DIR=/Volumes/V2Mine/tmp/core-global
zig() { /Users/williamcory/.zvm/0.17.1/zig "$@"; }
check() { zig build-lib src/c_api.zig -lc -fno-emit-bin 2>&1 | grep -vE "^\s+[~^]|^$" | head -${1:-60}; }
