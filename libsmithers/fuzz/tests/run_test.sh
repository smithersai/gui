#!/usr/bin/env sh
# Tests run.sh with stub docker, zig and timeout commands.
set -eu

fuzz_dir="$(cd "$(dirname "$0")/.." && pwd)"
work="$(cd "$(mktemp -d)" && pwd)"
trap 'rm -rf "${work}"' EXIT

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

# new_case NAME: print a fresh directory containing a copy of run.sh.
new_case() {
    mkdir -p "${work}/$1"
    cp "${fuzz_dir}/run.sh" "${work}/$1/run.sh"
    echo "${work}/$1"
}

mkdir -p "${work}/bin"
PATH="${work}/bin:${PATH}"
export PATH

cat >"${work}/bin/docker" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" >>docker-args.log
EOF

cat >"${work}/bin/zig" <<'EOF'
#!/bin/sh
exit 0
EOF

# run.sh calls: timeout DURATION zig build run-TARGET ...
cat >"${work}/bin/timeout" <<'EOF'
#!/bin/sh
[ "$4" = run-cwd ] || exit 124
if [ "${STUB_NEW_INPUTS}" = 1 ]; then
    mkdir -p .zig-cache/f/cwd
    printf older >.zig-cache/f/cwd/9
    printf newest >.zig-cache/f/cwd/10
    touch -t 203001010000 .zig-cache/f/cwd/9
    touch -t 203001010001 .zig-cache/f/cwd/10
fi
exit 3
EOF
chmod +x "${work}/bin/docker" "${work}/bin/zig" "${work}/bin/timeout"

# run_crash DIR NEW_INPUTS: crash the cwd target with a stale slash input present.
run_crash() {
    mkdir -p "$1/.zig-cache/f/slash"
    printf stale >"$1/.zig-cache/f/slash/99"
    touch -t 200001010000 "$1/.zig-cache/f/slash/99"
    status=0
    (cd "$1" && LIBSMITHERS_FUZZ_IN_DOCKER=1 STUB_NEW_INPUTS="$2" sh run.sh --short) \
        >"$1/output.log" 2>&1 || status=$?
    [ "${status}" -eq 3 ] || fail "expected exit status 3, got ${status}"
}

dir="$(new_case docker)"
(cd "${dir}" && LIBSMITHERS_FUZZ_IN_DOCKER=0 sh run.sh --short) >/dev/null
grep -Fqx "${dir}/crashes:/crashes" "${dir}/docker-args.log" ||
    fail "docker run does not mount the host crashes directory"
grep -Fqx "LIBSMITHERS_FUZZ_CRASH_DIR=/crashes" "${dir}/docker-args.log" ||
    fail "docker run does not direct crash output to the mount"

dir="$(new_case newest)"
run_crash "${dir}" 1
[ "$(cat "${dir}"/crashes/cwd/*/input.bin)" = newest ] ||
    fail "input.bin is not the newest input"

dir="$(new_case stale)"
run_crash "${dir}" 0
[ -z "$(find "${dir}/crashes" -name input.bin)" ] ||
    fail "a stale input from another target was captured"
grep -q "No current Zig fuzzer input" "${dir}"/crashes/cwd/*/report.md ||
    fail "the report does not say that no input was found"

echo "run.sh tests passed"
