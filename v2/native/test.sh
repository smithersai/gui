#!/bin/bash
# Runs the Swift tests against a real host with fake agents. Needs Bun, and ./build-core.sh first.
set -euo pipefail
cd "$(dirname "$0")"
bun=${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")} work=$(mktemp -d)
"$bun" -e '
  import { installFakes } from "../host/test/fake/install.ts"; import { project } from "../host/test/rig.ts"
  const f = installFakes(); console.log(`export FAKE_AGENTS="${f.home}" PATH="${f.home}/bin:$PATH" HOST_FOLDER="${project()}"`)' > "$work/env"
. "$work/env"
# A provider of voice that hears words inside of the sound and answers with sound.
mkdir -p "$work/data"; printf sk-test-secret-1234567890 > "$work/data/openai-key"; chmod 600 "$work/data/openai-key"
"$bun" -e '
  import { FakeRealtime } from "../host/test/fake/realtime.ts"
  const story = Array.from({ length: 30 }, (_, i) => `This is sentence ${i + 1}.`).join(" ")
  console.log(new FakeRealtime({ model: (a) => ({ say: a.words.startsWith("Tell") ? story : "Hello to you." }) }).url)' > "$work/voice" & voice=$!
for _ in $(seq 200); do [ -s "$work/voice" ] && break; sleep 0.05; done
export OPENAI_BASE_URL="$(cat "$work/voice")"; unset OPENAI_API_KEY
export HOST_COMMAND="$bun $PWD/../host/src/main.ts" HOST_DATA="$work/data"
stop() { kill $voice 2>/dev/null; [ -f "$work/data/host.json" ] && kill "$(sed -E 's/.*"pid":([0-9]+).*/\1/' "$work/data/host.json")" 2>/dev/null; pkill -f "termd.ts $work/data" 2>/dev/null; rm -rf "$work" "$FAKE_AGENTS" "$HOST_FOLDER"; }
trap stop EXIT
swift test "$@"
