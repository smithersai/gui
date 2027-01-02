#!/bin/bash
# Builds "Smithers Studio.app" for this Mac from the checkout that contains this file.
#
#   mac/bundle.sh OUTPUT_FOLDER [--development | --sign IDENTITY] [--sqlite /PATH/TO/libsqlite3.dylib]
#
# The app holds everything it needs, so it runs on a Mac without Bun, Rust or this checkout. Without
# --sign it gets an ad hoc signature, which this Mac accepts and other Macs refuse. Nothing is uploaded.
#
# The app needs macOS 27, because the SQLite of macOS 26 can lose data. --sqlite copies the library that
# you name into the app, and that app also runs on macOS 26. The script never looks for one by itself.
#
# --development builds "Smithers Studio Development.app" for work on this Mac. It needs the Command Line Tools
# but not Xcode, because GPUI then compiles its Metal shaders when the app runs. That app is a debug build
# with an ad hoc signature, so --sign is refused. It can stand beside the usual app in the same folder.
#
# STUDIO_GPUI_WEB=1 also builds the optional GPUI page for the browser. Only then are the tools that
# web/build-gpui.sh names needed. The usual page is always in the app.
#
# The app is built and signed in a private folder inside OUTPUT_FOLDER. It then gets its name in one step,
# so there is never a second copy or a half-finished app. An app that is already there is never replaced.
set -euo pipefail
# The first can send `cd` to another folder. The second moves Cargo's output, so an old program would be used.
unset CDPATH CARGO_BUILD_TARGET
usage() {
  echo "Usage: mac/bundle.sh OUTPUT_FOLDER [--development | --sign IDENTITY] [--sqlite /PATH/TO/libsqlite3.dylib]" >&2
  exit 2
}
fail() { echo "$1" >&2; exit 1; }
[[ $# -ge 1 ]] || usage
output="$1"; shift
# An option or an empty variable in the first place is a mistake and not a folder. ./-name still works.
[[ -n "$output" && "$output" != -* ]] || usage
identity=-; sqlite=; development=; signed=
while [[ $# -gt 0 ]]; do
  # The only option without a value.
  if [[ "$1" == --development ]]; then
    [[ -z "$development" ]] || usage
    development=1; shift; continue
  fi
  [[ $# -ge 2 ]] || usage
  case "$1" in
    --sign) [[ -n "$2" && "$2" != -?* ]] || usage; identity="$2"; signed=1 ;;
    --sqlite) [[ "$2" == /* ]] || usage; sqlite="$2" ;;
    *) usage ;;
  esac
  shift 2
done
# Checked after the loop, so the order of the two options does not matter.
[[ -z "$development" || -z "$signed" ]] || usage
title="Smithers Studio"
[[ -z "$development" ]] || title="Smithers Studio Development"
gpui="${STUDIO_GPUI_WEB:-0}"
[[ "$gpui" == [01] ]] || fail "STUDIO_GPUI_WEB must be 1 or 0."
if [[ -n "$sqlite" ]]; then
  # The host runs the code of this file, so it follows the same rule as a client program.
  named="$sqlite"
  sqlite="$(realpath "$named" 2>/dev/null)" || fail "There is no file at $named."
  [[ -n "$(/usr/bin/find "$sqlite" -maxdepth 0 -type f \( -user root -o -user "$(id -u)" \) ! -perm +022)" ]] ||
    fail "$sqlite must be a file that only you or root can change."
fi
studio="$(cd "$(dirname "$0")/.." && pwd)"
# The real path, so a link that changes during the build cannot send the app to another place.
mkdir -p "$output"; output="$(cd -P "$output" && pwd -P)"; app="$output/$title.app"
[[ ! -e "$app" && ! -L "$app" ]] || fail "Remove $app first."

# The pinned runtime is copied as it is, so the host runs on exactly the version that the tests use.
bun="$(command -v bun)" || fail "Bun is not on PATH."
wanted="$(sed -n 's/^ *"bun": "\([0-9.]*\)".*/\1/p' "$studio/host/package.json")"
[[ "$("$bun" --version)" == "$wanted" ]] || fail "Bun $wanted is needed."
bun="$(realpath "$bun")"
# A version manager may put a script in front of Bun, and that script would not work on another Mac.
xcrun lipo "$bun" -verify_arch arm64 || fail "$bun is not a program for Apple silicon."

# The compilers ignore Ctrl-C because they run in the background, so they are ended before the folder goes.
work=
cleanup() {
  local running
  trap '' HUP INT TERM
  running="$(jobs -pr)"
  # Unquoted on purpose, because this is a list of process ids.
  [[ -z "$running" ]] || { kill $running || true; wait || true; } 2>/dev/null
  [[ -z "$work" ]] || rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
# The full template matters. A plain `mktemp -d` uses the system's own temporary folder and ignores TMPDIR,
# and codesign can fail when that disk is nearly full. mktemp makes a new folder that only this user can open.
work="$(/usr/bin/mktemp -d "$output/.studio-build.XXXXXXXXXX")" || fail "$output cannot hold the build."
contents="$work/app/Contents"; inside="$contents/Resources/studio"
mkdir -p "$contents"/{MacOS,Helpers} "$inside"/{host/src,web,protocol} "$contents/Resources/site/paper"

seal() { codesign --force --sign "$identity" --options runtime "$@"; }
[[ "$identity" == - ]] && seal() { codesign --force --sign - "$@"; }

# Compares dotted numbers part by part, so 3.9.0 comes before 3.51.3.
at_most() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit (x[i] + 0 > y[i] + 0)
    exit 0
  }'
}
# Reads what macOS checks before it loads a binary. A start on a newer Mac would not show these problems.
runs_on_oldest() {
  local name commands minos others
  name="$(basename "$1")"
  xcrun lipo "$1" -verify_arch arm64 || fail "$name has no code for Apple silicon."
  commands="$(xcrun otool -arch arm64 -l "$1")" || fail "$name cannot be read."
  # Platform 1 is macOS. Others, such as the iOS simulator, use the same file format.
  minos="$(awk '$1 == "cmd" { mac = 0 } $1 == "platform" { mac = ($2 == 1) } mac && $1 == "minos" { print $2; exit }' \
    <<< "$commands")"
  [[ -n "$minos" ]] || fail "$name is not built for macOS."
  at_most "$minos" "$oldest" || fail "$name needs macOS $minos, and this app must run on $oldest."
  others="$(awk '$1 == "cmd" { kind = $2 }
    $1 == "name" && kind ~ /DYLIB$/ && kind != "LC_ID_DYLIB" && $2 !~ /^\/(usr\/lib|System\/Library)\// { print $2 }' \
    <<< "$commands")"
  [[ -z "$others" ]] || fail "$name needs a library that is not part of macOS: $others"
}
# Asks the loader that the host uses, so this is the version that really runs and not the one a file claims.
loads_sqlite() {
  local version
  version="$("$1" --no-install "$inside/host/src/sqlite.js")" || fail "$sqlite does not load."
  at_most "$minimum" "$version" || fail "SQLite $minimum or later is needed. $sqlite is $version."
}

cd "$studio"
cp mac/Info.plist "$contents/"
if [[ -n "$development" ]]; then
  # The names match the folder of the app, so the Dock shows them. The identifier differs too, because macOS
  # may otherwise bring a running release app to the front and not open this one.
  plutil -replace CFBundleName -string "$title" "$contents/Info.plist"
  plutil -replace CFBundleDisplayName -string "$title" "$contents/Info.plist"
  plutil -replace CFBundleIdentifier -string sh.smithers.studio.development "$contents/Info.plist"
fi
program="$inside/host/src/main.js"
if [[ -n "$sqlite" ]]; then
  oldest=26.0
  minimum="$(sed -n 's/^export const MINIMUM_SQLITE = "\([0-9.]*\)"$/\1/p' host/src/store.ts)"
  [[ -n "$minimum" ]] || fail "host/src/store.ts does not name the oldest safe SQLite."
  plutil -replace LSMinimumSystemVersion -string "$oldest" "$contents/Info.plist"
  program="$inside/host/src/host.js"
  cp mac/portable.js "$inside/host/src/main.js"
  cp mac/sqlite.js "$inside/host/src/"
  # Every check reads the copy, so a later change of the original cannot slip in.
  library="$contents/Frameworks/libstudio-sqlite3.dylib"
  mkdir "$contents/Frameworks"
  /bin/cp -X "$sqlite" "$library"; chmod 644 "$library"
  runs_on_oldest "$library"
  seal --identifier sh.smithers.studio.sqlite "$library"
  loads_sqlite "$bun"
fi

# Named here, so a Cargo setting for another folder cannot leave an old program to be copied below.
target="${CARGO_TARGET_DIR:-$studio/target}"
if [[ "$gpui" == 1 ]]; then
  # Before the long build, so a missing tool shows at once. It is always built again and never taken from the
  # checkout. In the background only because a signal must end it, as below.
  CARGO_TARGET_DIR="$target" /bin/bash web/build-gpui.sh "$inside/web/gpui-dist" >/dev/null &
  wait $!
fi
if [[ -n "$development" ]]; then
  # With this feature the build does not need the `metal` tool, which only Xcode has. The app also keeps its
  # data in a default folder of its own, because Finder and the Dock do not pass --home.
  built="$target/debug/smithers-studio"
  cargo build --locked --features development-bundle -p studio-app --target-dir "$target" &
else
  built="$target/release/smithers-studio"
  cargo build --locked --release -p studio-app --target-dir "$target" &
fi
native=$!
# Three files for the host and one for the browser client. The program only loads one of the two others beside
# it: `cli.js`, or `surfaces.js` when the app starts `main.js surfaces`. That runner is a process of its own
# and stays small because its file holds nothing of the host. The PostgreSQL driver is optional and unused.
builds=()
for pair in "main:$program" "cli:$inside/host/src/cli.js" "surfaces:$inside/host/src/surfaces.js"; do
  name="${pair%%:*}"
  "$bun" build "host/src/$name.ts" --target=bun --external=@effect/sql-pg --external=pg-native \
    --outfile "${pair#*:}" > "$work/$name.log" 2>&1 &
  builds+=("$name:$!")
done
"$bun" build web/boot.ts --target=browser --external='*.mjs' --minify --outfile "$inside/web/main.mjs" \
  > "$work/web.log" 2>&1 &
web=$!
xcrun swiftc -O -swift-version 5 -parse-as-library -target arm64-apple-macosx14.0 mac/Dictation.swift \
  -o "$contents/Helpers/StudioDictation" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$contents/Info.plist" &
helper=$!
for build in "${builds[@]}"; do
  wait "${build#*:}" || { cat "$work/${build%%:*}.log" >&2; exit 1; }
done
wait "$web" || { cat "$work/web.log" >&2; exit 1; }
wait "$helper"; wait "$native"

cp "$built" "$contents/MacOS/"
cp "$bun" "$contents/Helpers/bun"
cp web/{index.html,style.css,surface.mjs,review.mjs,diff.mjs} "$inside/web/"
cp protocol/problems.json "$inside/protocol/"
cp ../site/paper/{mark.svg,Geist.woff2,GeistMono.woff2,LICENSE,OFL.txt} "$contents/Resources/site/paper/"
cp mac/Studio.icns "$contents/Resources/"
plutil -lint "$contents/Info.plist" >/dev/null
if [[ -n "$sqlite" ]]; then
  for file in MacOS/smithers-studio Helpers/bun Helpers/StudioDictation; do runs_on_oldest "$contents/$file"; done
fi

# Inside out, because the seal of the app covers its helpers. Bun compiles code at run time and the
# dictation helper opens the microphone, so each one gets that right and nothing else.
seal --entitlements mac/bun.entitlements "$contents/Helpers/bun"
seal --entitlements mac/dictation.entitlements --identifier sh.smithers.studio.dictation "$contents/Helpers/StudioDictation"
seal --entitlements mac/dictation.entitlements "$work/app"
# The sealed runtime has fewer rights than the original. It may not start, or refuse a library that the
# original loads.
[[ "$("$contents/Helpers/bun" --version)" == "$wanted" ]] || fail "The signed Bun does not start."
[[ -z "$sqlite" ]] || loads_sqlite "$contents/Helpers/bun"
codesign --verify --deep --strict "$work/app"
"$bun" --no-install mac/place.js "$work/app" "$app"
echo "$app"
