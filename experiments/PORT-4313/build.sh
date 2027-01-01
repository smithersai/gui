#!/bin/sh
# Builds build/reel.wasm. Needs clang with the wasm32 target, wasm-ld and python3. Run: sh build.sh
set -eu
cd "$(dirname "$0")"
mkdir -p build
python3 engine/gen_width.py build/width.h
clang --target=wasm32 -O3 -ffreestanding -fno-builtin -nostdlib -mbulk-memory -Wall -Wextra -Wno-misleading-indentation \
  -Ibuild -Wl,--no-entry -Wl,-z,stack-size=65536 -Wl,--strip-all -o build/reel.wasm engine/reel.c
if [ "${1:-}" = native ]; then
  ${CC:-gcc} -g -O1 -fsanitize=address,undefined -fno-sanitize-recover=all -Ibuild -o build/fuzz test/fuzz.c
fi
