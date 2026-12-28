#!/bin/bash
# Makes the host as one program with the web app and the plugins beside it.
# ./build.sh OUT [target]    target: a Bun target such as bun-linux-x64, or nothing for this computer.
set -euo pipefail
cd "$(dirname "$0")"
out=${1:?where to}; mkdir -p "$out"
# sql-pg is a driver that Smithers loads only for Postgres. The host uses SQLite.
(cd host && bun build --compile --minify-syntax --external @effect/sql-pg ${2:+--target="$2"} src/main.ts --outfile "$out/smithers-host")
rm -rf "$out/web" "$out/plugins"
[ -f ui/dist/index.html ] && cp -R ui/dist "$out/web" || echo "ui/dist is not built, so the program has no web page"
[ -d plugins ] && mkdir "$out/plugins" && (cd plugins && find . -type f -not -path "*/node_modules/*" -not -path "*/test/*" | cpio -pdm --quiet "$out/plugins")
du -sh "$out/smithers-host" | cut -f1
