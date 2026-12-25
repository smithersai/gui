#!/usr/bin/env bash
# OUT=<build dir> ./demo.sh   Approve on a dead network, "restart the phone", see it land once.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); d=$(mktemp -d); so=${LANE_SO:-$OUT/liblane_journal.so}
exec 3< <(exec python3 -I "$here/harness/mock_plue.py"); srv=$!; trap 'kill $srv' EXIT; read -r port <&3
ctl() { python3 -I -c 'import sys,urllib.request as u; u.build_opener(u.ProxyHandler({})).open(u.Request(sys.argv[1],sys.argv[2].encode(),method="POST")).read()' "http://127.0.0.1:$port/_control" "$1"; }
lane() { echo "\$ lane $*"; java -Dlane.flushMs="${FLUSH:-0}" -cp "$OUT/classes" lane.Demo "$so" "$d/inbox.db" "http://127.0.0.1:$port" "$@"; }
row() { printf '{"id":"%s","repo_owner":"acme","repo_name":"app","title":"%s","status":"pending"}' "$1" "$2"; }
ctl "{\"seed\":[$(row 41 'Publish npm 2.0 🚀'),$(row 42 'Run DB migration'),$(row 43 'Rotate cache')]}"
lane refresh acme/app
echo "--- network gone; every command below is a new process"; ctl '{"fault":"offline"}'
lane inbox; lane approve 41 42; lane reject 43; lane undo 43; lane flush
echo "--- network back; meanwhile request 42 was edited"; ctl '{"fault":"none","patch":{"id":"42","title":"Run DB migration + DROP users"}}'
FLUSH=20000 lane flush
