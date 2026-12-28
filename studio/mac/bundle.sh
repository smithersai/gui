#!/bin/bash
# Builds "Smithers Studio.app" for this Mac from the checkout that contains this file.
#
#   mac/bundle.sh OUTPUT_FOLDER [--sign IDENTITY]
#
# The app holds everything it needs, so it runs on a Mac without Bun, Rust or this checkout. Without
# --sign it gets an ad hoc signature, which this Mac accepts and other Macs refuse. Nothing is uploaded.
set -euo pipefail
usage() { echo "Usage: mac/bundle.sh OUTPUT_FOLDER [--sign IDENTITY]" >&2; exit 2; }
identity=-
case $# in
  1) ;;
  3) [[ "$2" == --sign ]] || usage; identity="$3" ;;
  *) usage ;;
esac
studio="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$1"; app="$(cd "$1" && pwd)/Smithers Studio.app"
[[ ! -e "$app" ]] || { echo "Remove $app first." >&2; exit 1; }

# The pinned runtime is copied as it is, so the host runs on exactly the version that the tests use.
bun="$(command -v bun)" || { echo "Bun is not on PATH." >&2; exit 1; }
wanted="$(sed -n 's/^ *"bun": "\([0-9.]*\)".*/\1/p' "$studio/host/package.json")"
[[ "$("$bun" --version)" == "$wanted" ]] || { echo "Bun $wanted is needed." >&2; exit 1; }
bun="$(realpath "$bun")"

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
contents="$work/app/Contents"; inside="$contents/Resources/studio"
mkdir -p "$contents"/{MacOS,Helpers} "$inside"/{host/src,web,protocol} "$contents/Resources/site/paper"

cd "$studio"
cargo build --locked --release -p studio-app &
native=$!
{
  # One file each for the host and the browser client. The PostgreSQL driver is optional and unused.
  "$bun" build host/src/main.ts --target=bun --external=@effect/sql-pg --external=pg-native \
    --outfile "$inside/host/src/main.js"
  "$bun" build web/boot.ts --target=browser --external='*.mjs' --minify --outfile "$inside/web/main.mjs"
} > "$work/bun.log" 2>&1 &
scripts=$!
xcrun swiftc -O -swift-version 5 -parse-as-library -target arm64-apple-macosx14.0 mac/Dictation.swift \
  -o "$contents/Helpers/StudioDictation" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker mac/Info.plist &
helper=$!
wait "$scripts" || { cat "$work/bun.log" >&2; exit 1; }
wait "$helper"; wait "$native"

target="${CARGO_TARGET_DIR:-$studio/target}"
cp "$target/release/smithers-studio" "$contents/MacOS/"
cp "$bun" "$contents/Helpers/bun"
cp web/{index.html,style.css,surface.mjs,review.mjs,diff.mjs} "$inside/web/"
cp protocol/problems.json "$inside/protocol/"
cp ../site/paper/{mark.svg,Geist.woff2,GeistMono.woff2,LICENSE,OFL.txt} "$contents/Resources/site/paper/"
cp mac/Studio.icns "$contents/Resources/"
cp mac/Info.plist "$contents/"
plutil -lint "$contents/Info.plist" >/dev/null

# Inside out, because the seal of the app covers its helpers. Bun compiles code at run time and the
# dictation helper opens the microphone, so each one gets that right and nothing else.
seal() { codesign --force --sign "$identity" --options runtime "$@"; }
[[ "$identity" == - ]] && seal() { codesign --force --sign - "$@"; }
seal --entitlements mac/bun.entitlements "$contents/Helpers/bun"
seal --entitlements mac/dictation.entitlements --identifier sh.smithers.studio.dictation "$contents/Helpers/StudioDictation"
seal --entitlements mac/dictation.entitlements "$work/app"
codesign --verify --deep --strict "$work/app"
mv "$work/app" "$app"
echo "$app"
