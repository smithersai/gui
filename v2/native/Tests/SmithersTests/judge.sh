#!/bin/bash
# Builds the app and checks it without a window. STAGE is the page's address with its token (`bun host/test/stage.ts`).
# WORK is where the build goes, as in app.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=${WORK:-$PWD/.build/app}
swift build -j 4 --scratch-path "$work/build" --cache-path "$work/cache" --product Smithers
app="$work/build/arm64-apple-macosx/debug/Smithers"
"$app" --smoke
"$app" --verify
