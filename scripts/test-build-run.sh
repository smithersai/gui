#!/bin/sh
# Exercise the real Zig run graph without building Ghostty or opening the GUI.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
cp "$root/build.zig" .
mkdir -p bin libsmithers ghostty/macos/GhosttyKit.xcframework/macos-arm64
touch ghostty/build.zig ghostty/macos/GhosttyKit.xcframework/macos-arm64/libghostty-fat.a
echo 'pub fn build(_: *@import("std").Build) void {}' >libsmithers/build.zig
cat >bin/swift <<'BUILDER'
#!/bin/sh
set -eu
[ "$1" = build ] && [ "$2" = -c ] || exit 1
mkdir -p ".build/$3"
printf '#!/bin/sh\necho %s > launched\n' "$3" >".build/$3/SmithersGUI"
chmod +x ".build/$3/SmithersGUI"
BUILDER
chmod +x bin/swift
export PATH="$PWD/bin:$PATH"
zig build run -j2
test "$(cat launched)" = debug
rm -rf .build launched
zig build run -j2 -Drelease=true
test "$(cat launched)" = release
