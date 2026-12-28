#!/bin/bash
# Checks the parts of v2. `./check.sh` runs all here. `./check.sh runs ui` runs those.
# `./check.sh --box [parts]` runs each part in its own Cloudflare box, with no credentials.
set -uo pipefail
cd "$(dirname "$0")"
all=(types runs host agents voice plugins ui proof core)
# Each test owns a host, an engine and a repository. Four at once keep a small machine honest.
tests() { bun test --max-concurrency 4 --timeout 20000 "$@"; }

part() {
  case $1 in
    types)  (cd host && bun node_modules/typescript/bin/tsc --noEmit -p . && bun node_modules/typescript/bin/tsc --noEmit -p ../ui) ;;
    runs)   (cd host && tests test/runs.test.ts) ;;
    host)   (cd host && tests test/host.test.ts test/fallback.test.ts test/elsewhere.test.ts test/attach.test.ts) ;;
    agents) (cd host && tests test/agents.test.ts test/git.test.ts test/engine.test.ts test/watch.test.ts test/reflex.test.ts) ;;
    voice)  (cd host && tests test/voice.test.ts) ;;
    plugins) (cd host && tests test/plugins.test.ts) ;;
    ui)     (cd ui && tests ./test) ;;
    proof)  (cd host && d=$(ls -d ./test/model ./test/fuzz ./test/crash 2>/dev/null); [ -z "$d" ] || tests $d) ;;
    core)   (cd core && zig build test --summary all) ;;
    *) echo "no part $1. Parts: ${all[*]}"; return 2 ;;
  esac
}

if [ "${1:-}" = --in-box ]; then
  # A fresh box has Bun. It has no packages, no fence and no Zig.
  if [ "$2" = core ]; then
    curl -fsSL https://ziglang.org/download/0.17.1/zig-x86_64-linux-0.17.1.tar.xz | tar xJ -C /opt && export PATH="/opt/zig-x86_64-linux-0.17.1:$PATH" || exit 125
  else
    (cd host && bun install --frozen-lockfile --silent) && (cd ui && bun install --frozen-lockfile --silent) || exit 125
    (apt-get update -qq && apt-get install -y -qq bubblewrap) >/dev/null 2>&1 || exit 125
  fi
  git config --global user.name check; git config --global user.email check@localhost; git config --global init.defaultBranch main
  part "$2"; exit
fi
if [ "${1:-}" = --box ]; then
  shift; [ $# -gt 0 ] || set -- "${all[@]}"
  [ -f core/zig-out/lib/smithers_core.wasm ] || (cd core && zig build wasm) || exit 1
  out=$(mktemp -d)
  for p; do ("$HOME/.vibe-orch/bin/cfbox" run --add core/zig-out/lib/smithers_core.wasm . -- ./check.sh --in-box "$p" >"$out/$p" 2>&1; echo "$?" >"$out/$p.exit") & done; wait
  bad=0
  for p; do e=$(cat "$out/$p.exit"); [ "$e" = 0 ] || bad=1; echo "== $p: exit $e"; if [ "$e" = 0 ]; then grep -E "pass$|fail$|^Ran|tests passed" "$out/$p"; else tail -60 "$out/$p"; fi; done
  rm -rf "$out"; exit $bad
fi
[ $# -gt 0 ] || set -- "${all[@]}"
bad=0; for p; do echo "== $p"; part "$p" || bad=1; done; exit $bad
