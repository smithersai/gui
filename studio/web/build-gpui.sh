#!/bin/bash
# Builds the optional GPUI page for the browser. Without it the host serves only its usual HTML page.
#
#   bash web/build-gpui.sh                  puts the page where the host of this checkout looks for it
#   bash web/build-gpui.sh OUTPUT_FOLDER    writes it to a new folder, as mac/bundle.sh does for the app
#
# It needs Rust with the wasm32-unknown-unknown target, and the wasm-bindgen program in the version that
# Cargo.lock names. It installs neither. CARGO_TARGET_DIR moves Cargo's output to another folder.
#
# All five files are built in a private folder that then gets its name in one step. A failed build changes
# nothing, so a page never mixes files of two builds.
set -euo pipefail
# It can send `cd` to another folder.
unset CDPATH
usage() { echo "Usage: web/build-gpui.sh [OUTPUT_FOLDER]" >&2; exit 2; }
fail() { echo "$1" >&2; exit 1; }
[[ $# -le 1 ]] || usage
studio="$(cd "$(dirname "$0")/.." && pwd)"
output="$studio/web/gpui-dist"
if [[ $# -eq 1 ]]; then
  [[ -n "$1" && "$1" != -* ]] || usage
  # Only the script's own folder is ever replaced.
  [[ ! -e "$1" && ! -L "$1" ]] || fail "Remove $1 first."
  output="$1"
fi
parent="$(cd -P "$(dirname "$output")" 2>/dev/null && pwd -P)" || fail "There is no folder for $output."
output="$parent/$(basename "$output")"
target="${CARGO_TARGET_DIR:-$studio/target}"
[[ "$target" == /* ]] || target="$PWD/$target"

for name in index.html style.css boot.mjs; do
  [[ -s "$studio/web/gpui/$name" ]] || fail "web/gpui/$name is missing."
done
command -v cargo >/dev/null || fail "Cargo is not on PATH."
# The program and the crate must have the same version, or the module does not load.
wanted="$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/[^0-9.]/, ""); print; exit }' "$studio/Cargo.lock")"
[[ -n "$wanted" ]] || fail "Cargo.lock does not name a version of wasm-bindgen."
found=
if command -v wasm-bindgen >/dev/null; then read -r _ found _ <<< "$(wasm-bindgen --version)"; fi
[[ "$found" == "$wanted" ]] || fail "wasm-bindgen $wanted is needed on PATH, and ${found:-none} was found.
Install it with: cargo install wasm-bindgen-cli --version $wanted --locked"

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
# Beside the result, so the last step is a rename and never a copy.
work="$(/usr/bin/mktemp -d "$parent/.gpui-build.XXXXXXXXXX")" || fail "$parent cannot hold the build."
page="$work/page"
mkdir "$page"

cd "$studio"
# These come first and get the current time. The host takes the time of index.html as the start of the build
# and does not serve a page that is older than its source, so an edit from here on also counts.
cp web/gpui/{index.html,style.css,boot.mjs} "$page/"
# Bash runs a trap only between commands or during `wait`, so both programs run in the background.
cargo build --release --locked --target wasm32-unknown-unknown -p studio-browser --target-dir "$target" &
wait $!
wasm-bindgen --target web --no-typescript --out-dir "$page" \
  "$target/wasm32-unknown-unknown/release/studio_browser.wasm" &
wait $!
for name in studio_browser.js studio_browser_bg.wasm; do
  [[ -s "$page/$name" ]] || fail "wasm-bindgen did not write $name."
done
# The host serves these five files and no others, so a module that loads one more could never start.
if [[ -e "$page/snippets" ]] || grep -q '^import ' "$page/studio_browser.js"; then
  fail "studio_browser.js loads other files, and the host would not serve them."
fi

if [[ -e "$output" || -L "$output" ]]; then
  [[ $# -eq 0 ]] || fail "$output appeared during the build, so nothing was moved."
  mv "$output" "$work/previous"
fi
mv "$page" "$output"
echo "$output"
