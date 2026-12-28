#!/bin/bash
# Builds the Zig client core for Mac and iPhone and packs it for SwiftPM. Set ZIG to use another compiler.
set -euo pipefail
cd "$(dirname "$0")"
zig=${ZIG:-zig} out=$(mktemp -d) args=()
trap 'rm -rf "$out"' EXIT
one() { # NAME TARGET
  (cd ../core && "$zig" build -Dtarget="$2" --prefix "$out/$1")
  mkdir -p "$out/$1/headers/SmithersCore"
  cp ../core/include/smithers_core.h "$out/$1/headers/SmithersCore/"
  printf 'module SmithersCore {\n  header "smithers_core.h"\n  export *\n}\n' > "$out/$1/headers/SmithersCore/module.modulemap"
  args+=(-library "$out/$1/lib/libsmithers_core.a" -headers "$out/$1/headers")
}
one mac aarch64-macos.15.0
if [ "${1:-}" = "--all" ]; then
  one phone aarch64-ios.18.0
  one simulator aarch64-ios.18.0-simulator
fi
rm -rf Core/SmithersCore.xcframework
xcodebuild -create-xcframework "${args[@]}" -output Core/SmithersCore.xcframework
