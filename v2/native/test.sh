#!/bin/bash
# Runs the Swift tests against a real host with fake agents. Needs Bun, and ./build-core.sh first.
set -euo pipefail
cd "$(dirname "$0")"
bun=${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")} work=$(mktemp -d)
"$bun" -e '
  import { installFakes } from "../host/test/fake/install.ts"; import { project } from "../host/test/rig.ts"
  const f = installFakes(); console.log(`export FAKE_AGENTS="${f.home}" PATH="${f.home}/bin:$PATH" HOST_FOLDER="${project()}"`)' > "$work/env"
. "$work/env"
export HOST_COMMAND="$bun $PWD/../host/src/main.ts" HOST_DATA="$work/data"
stop() { [ -f "$work/data/host.json" ] && kill "$(sed -E 's/.*"pid":([0-9]+).*/\1/' "$work/data/host.json")" 2>/dev/null; pkill -f "termd.ts $work/data" 2>/dev/null; rm -rf "$work" "$FAKE_AGENTS" "$HOST_FOLDER"; }
trap stop EXIT
swift test "$@"
