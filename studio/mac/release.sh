#!/bin/bash
# The steps of .github/workflows/studio-notarize.yml. It signs "Smithers Studio.app" with a Developer ID, has
# Apple notarize it and encrypts the result for one person. RELEASE.md explains how to start it.
#
#   mac/release.sh COMMAND
#
# This is for a GitHub machine that is thrown away afterwards, because it adds an account and uses signing
# keys. On your own Mac, use bundle.sh.
#
# - Downloaded code runs only under the build account. That account cannot become root or read a key, and none
#   of its programs is left when the first key is used.
# - A command that needs a key takes it out of the environment first. It then starts only programs of macOS and
#   Xcode, and it removes the key when it ends, also after a failure.
# - Nothing prints a key, the name on a certificate or the raw answer of a tool that could hold one.
#
# The caller sets PATH to the folders of macOS, so no other program can stand in for a system tool.
set -euo pipefail
unset CDPATH
# The app must be readable for every account of a Mac. Keys get a private folder of their own.
umask 022
trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM

usage() { echo "Usage: mac/release.sh COMMAND, as in studio-notarize.yml" >&2; exit 2; }
fail() { echo "$1" >&2; exit 1; }
# Everything that is noted here is public.
note() {
  echo "$1"
  [[ -z "${GITHUB_STEP_SUMMARY:-}" ]] || echo "- $1" >> "$GITHUB_STEP_SUMMARY"
}

studio="$(cd "$(dirname "$0")/.." && pwd -P)"
name="Smithers Studio.app"
builder=_studiobuild
builder_id=477
area=/Users/Shared/studio-build
work="${RUNNER_TEMP:-/nowhere}/studio-release"
app="$work/app/$name"
zip="$work/Smithers-Studio.zip"
keys="$work/keys"
keychain="$keys/release.keychain-db"

# --- Before the build -------------------------------------------------------------------------------------

gatekeeper_is_on() { [[ "$(spctl --status 2>&1 || true)" == *"assessments enabled"* ]]; }

machine() {
  local xcode
  [[ "${EXPECTED_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]] || fail "expected_commit must be a full commit SHA in lower case."
  [[ "$(git -C "$studio" rev-parse HEAD)" == "$EXPECTED_COMMIT" ]] || fail "The checkout is not at the expected commit."
  [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || fail "The signing keys are only for a clean GitHub-hosted machine."
  [[ "$(uname -m)" == arm64 ]] || fail "This machine is not Apple silicon."
  xcode="$(xcodebuild -version)"; xcode="${xcode%%$'\n'*}"
  [[ "$xcode" == "Xcode 27" || "$xcode" == "Xcode 27."* ]] || fail "Xcode 27 is needed, and this machine uses $xcode."
  xcrun --find notarytool >/dev/null
  xcrun --find stapler >/dev/null
  # While Gatekeeper is off it accepts every app, so its answer at the end would prove nothing.
  gatekeeper_is_on || sudo -n spctl --global-enable || true
  gatekeeper_is_on || fail "Gatekeeper is off on this machine and cannot be turned on."
  note "Commit $EXPECTED_COMMIT"
  note "Machine with macOS $(sw_vers -productVersion) and $xcode"
}

seal_for_recipient() { openssl cms -encrypt -binary -aes256 -outform DER -in "$1" -out "$2" "$work/recipient.pem"; }

# Checks the public certificate and a small encryption before the long build.
recipient() {
  local text="${RECIPIENT_CERT:-}" bits base64='^[A-Za-z0-9+/]+=?=?$'
  text="${text//[[:space:]]/}"
  [[ ${#text} -le 12000 && "$text" =~ $base64 ]] || fail "recipient_cert must be one DER certificate in base64."
  mkdir -p "$work"; chmod 700 "$work"
  printf '%s' "$text" | base64 -D > "$work/recipient.der"
  openssl x509 -inform DER -in "$work/recipient.der" -out "$work/recipient.pem" 2>/dev/null ||
    fail "recipient_cert is not a DER certificate."
  openssl x509 -in "$work/recipient.pem" -noout -checkend 172800 >/dev/null || fail "recipient_cert ends within two days."
  bits="$(openssl x509 -in "$work/recipient.pem" -noout -pubkey | openssl rsa -pubin -noout -text 2>/dev/null |
    sed -n 's/.*Public-Key: (\([0-9]*\) bit.*/\1/p')" || fail "recipient_cert must hold an RSA key."
  [[ "${bits:-0}" -ge 3072 ]] || fail "The RSA key of recipient_cert needs 3072 bits or more."
  echo probe > "$work/probe"
  seal_for_recipient "$work/probe" "$work/probe.cms" || fail "This machine cannot encrypt for recipient_cert."
  rm "$work/probe" "$work/probe.cms"
  note "The return certificate has $(openssl x509 -in "$work/recipient.pem" -noout -fingerprint -sha256)"
}

# --- The build account ------------------------------------------------------------------------------------

as_builder() {
  (cd "$area" && sudo -n -u "$builder" /usr/bin/env -i HOME="$area/home" TMPDIR="$area/tmp" USER="$builder" \
    LOGNAME="$builder" LANG=en_US.UTF-8 PATH="$area/tools:$area/rust/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$@" < /dev/null)
}

# Compiles and links a small shader with the two tools that GPUI's build uses. This runs no downloaded code.
compile_shader() {
  # The single quotes are intentional. TMPDIR must expand in the build account's shell, not in the runner's.
  # shellcheck disable=SC2016
  as_builder /bin/bash -c 'set -e
    echo "kernel void probe() {}" > "$TMPDIR/probe.metal"
    xcrun --sdk macosx metal -c "$TMPDIR/probe.metal" -o "$TMPDIR/probe.air"
    xcrun --sdk macosx metallib "$TMPDIR/probe.air" -o "$TMPDIR/probe.metallib"
    rm "$TMPDIR"/probe.*'
}

# The Metal compiler is a separate part of Xcode. A new account can lack it while the runner's account has it.
# Xcode adds it for the build account as that account, so nothing here needs root.
prepare_metal() {
  local code=0
  # The build account sees no DEVELOPER_DIR, so it could get another Xcode than the one that `machine` checked.
  [[ "$(as_builder xcodebuild -version)" == "$(xcodebuild -version)" ]] ||
    fail "The build account does not use the Xcode of this machine's checks. Select that one with xcode-select."
  if ! compile_shader; then
    echo "The build account has no working Metal compiler yet. Xcode adds its Metal Toolchain now."
    as_builder xcodebuild -downloadComponent MetalToolchain || code=$?
    # Only a compiled shader counts, whatever the download answered.
    compile_shader ||
      fail "The build account cannot compile Metal shaders. Adding Xcode's Metal Toolchain ended with code $code."
  fi
  note "The build account compiles Metal shaders with the Xcode of this machine"
}

# account BUN RUST_SYSROOT
account() {
  local bun rust top
  bun="$(realpath "$1")"; rust="$(realpath "$2")"
  [[ -x "$rust/bin/cargo" && -x "$rust/bin/rustc" ]] || fail "$rust holds no Rust toolchain."
  [[ -z "$(dscl . -list /Users UniqueID | awk -v id="$builder_id" '$2 == id')" ]] || fail "Account $builder_id is taken."
  sudo -n dscl . -create "/Groups/$builder"
  sudo -n dscl . -create "/Groups/$builder" PrimaryGroupID "$builder_id"
  sudo -n dscl . -create "/Users/$builder"
  sudo -n dscl . -create "/Users/$builder" UniqueID "$builder_id"
  sudo -n dscl . -create "/Users/$builder" PrimaryGroupID "$builder_id"
  sudo -n dscl . -create "/Users/$builder" NFSHomeDirectory "$area/home"
  sudo -n dscl . -create "/Users/$builder" UserShell /bin/bash
  sudo -n dscl . -create "/Users/$builder" IsHidden 1

  # Root owns the folder and the tools, so the build cannot replace them.
  sudo -n mkdir -m 755 "$area"
  sudo -n install -d -o "$builder" -g "$builder" -m 700 "$area"/{src,home,tmp,out,check}
  sudo -n install -d -m 755 "$area/tools"
  sudo -n install -m 755 "$bun" "$area/tools/bun"
  sudo -n ditto "$rust" "$area/rust"
  sudo -n chown -R root:wheel "$area/rust"
  sudo -n chmod -R a+rX "$area/rust"
  # Exactly the files of the commit. The checkout itself stays out of reach and is used again for signing.
  top="$(git -C "$studio" rev-parse --show-toplevel)"
  cd "$area"
  git -C "$top" archive --format=tar HEAD | sudo -n -u "$builder" tar -x -f - -C "$area/src"

  ! as_builder sudo -n true 2>/dev/null || fail "The build account can become root."
  prepare_metal
  note "Bun in the app has SHA-256 $(shasum -a 256 "$bun" | awk '{ print $1 }') before it is signed again"
}

# Ends everything that runs under the build account, or stops the release.
stop_builder() {
  local try
  # Its launchd goes first, because that could start a job again.
  sudo -n launchctl bootout "user/$builder_id" >/dev/null 2>&1 || true
  for try in {1..30}; do
    sudo -n pkill -KILL -U "$builder_id" || true
    pgrep -U "$builder_id" >/dev/null || return 0
    sleep 1
  done
  ps -U "$builder_id" -o comm= >&2 || true
  fail "Programs of the build account are still running."
}

# Runs one of the `inside` commands below. Afterwards nothing of it is left running.
run_builder() {
  local code=0 token
  token="$(openssl rand -hex 16)"
  # Downloaded code writes to this log, and GitHub must not read its lines as commands.
  echo "::stop-commands::$token"
  as_builder /bin/bash "$area/src/studio/mac/release.sh" "$@" || code=$?
  echo "::$token::"
  stop_builder
  [[ "$code" == 0 ]] || fail "$1 ended with code $code."
}

# choose_sqlite auto|26|27 [LIBRARY]
# Prints the library that the app will carry for macOS 26, or nothing for an app that needs macOS 27. bundle.sh
# checks the library again in full. This only decides, and it never downloads one.
choose_sqlite() {
  local choice="$1" library="${2:-/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib}" commands minimum
  local minos="" reason="" version="" number='^[0-9]+(\.[0-9]+)+$'
  if [[ "$choice" != 27 ]]; then
    minimum="$(sed -n 's/^export const MINIMUM_SQLITE = "\([0-9.]*\)"$/\1/p' "$studio/host/src/store.ts")"
    [[ -n "$minimum" ]] || fail "host/src/store.ts does not name the oldest safe SQLite."
    if [[ ! -f "$library" ]]; then
      reason="Homebrew's SQLite is not on this machine."
    else
      commands="$(xcrun otool -arch arm64 -l "$library" 2>/dev/null || true)"
      minos="$(awk '$1 == "minos" { print $2; exit }' <<< "$commands")"
      if [[ -z "$minos" ]] || [[ "${minos%%.*}" -ge 26 && "$minos" != 26.0 ]]; then
        reason="Homebrew's SQLite needs macOS ${minos:-of an unknown version}."
      elif ! version="$(LIBRARY="$library" MINIMUM="$minimum" bun --no-install -e '
        import { Database } from "bun:sqlite"
        Database.setCustomSQLite(process.env.LIBRARY)
        const { version } = new Database(":memory:").query("SELECT sqlite_version() AS version").get()
        if (Bun.semver.order(version, process.env.MINIMUM) < 0) process.exit(1)
        console.log(version)' 2>/dev/null)" || [[ ! "$version" =~ $number ]]; then
        reason="Homebrew's SQLite does not load or is older than $minimum."
      else
        echo "The app carries SQLite $version and runs on macOS 26." >&2
        echo "$library"
        return
      fi
    fi
    [[ "$choice" == auto ]] || fail "$reason An app for macOS 26 cannot be built here."
    echo "$reason The app will need macOS 27." >&2
  fi
  version="$(sw_vers -productVersion)"
  [[ "${version%%.*}" -ge 27 ]] || fail "An app for macOS 27 cannot be checked on macOS $version."
}

inside_build() {
  local library
  cd "$studio"
  (cd host && bun install --frozen-lockfile --ignore-scripts)
  bun test --no-install ./mac/release.test.ts
  library="$(choose_sqlite "$1")"
  if [[ -n "$library" ]]; then
    # bundle.sh accepts only a file of this account or of root. Homebrew's belongs to another account.
    cp "$library" "$area/tmp/libsqlite3.dylib"
    chmod 644 "$area/tmp/libsqlite3.dylib"
    /bin/bash mac/bundle.sh "$area/out" --sqlite "$area/tmp/libsqlite3.dylib"
  else
    /bin/bash mac/bundle.sh "$area/out"
  fi
}

# Starts what the recipient will get. The one test that opens a window needs a person's login and is left out.
inside_check() {
  local code=0 contents="$area/check/$name/Contents"
  ditto -x -k "$area/check/app.zip" "$area/check"
  # Both refuse these arguments with a code of their own. That proves that macOS loads them, without a window.
  "$contents/MacOS/smithers-studio" --version >/dev/null 2>&1 || code=$?
  [[ "$code" == 2 ]] || fail "The app does not start (code $code)."
  code=0
  "$contents/Helpers/StudioDictation" || code=$?
  [[ "$code" == 64 ]] || fail "The dictation helper does not start (code $code)."
  export STUDIO_APP="$area/check/$name"
  cd "$studio/host"
  bun test --no-install ./test/main.test.ts -t '^(?!.*the app starts the host that it carries)'
  cd "$studio"
  [[ ! -e "$contents/Frameworks" ]] || bun test --no-install ./mac/portable.test.ts
}

build() {
  local built="$area/out/$name"
  run_builder inside-build "$1"
  [[ -z "$(sudo -n find "$built" ! -type f ! -type d)" ]] || fail "The app holds something that is not a plain file."
  mkdir "$work/app"
  sudo -n ditto "$built" "$app"
  sudo -n chown -R "$(id -u):$(id -g)" "$work/app"
  chmod -R ug-s,u+rwX,go+rX,go-w "$app"
  check_programs "$app"
}

check() {
  sudo -n install -o "$builder" -g "$builder" -m 600 "$zip" "$area/check/app.zip"
  run_builder inside-check
  note "The host, the app and the dictation helper in the ZIP start with their final signatures"
}

# --- Signing ---------------------------------------------------------------------------------------------

programs() {
  local path
  (cd "$1/Contents" && find . -type f -print0) | while IFS= read -r -d '' path; do
    [[ "$(file -b --mime-type "$1/Contents/$path")" != *x-mach-binary* ]] || printf '%s\n' "${path#./}"
  done | LC_ALL=C sort
}

# A program that is not on this list would get the Developer ID without a review, or make Apple refuse the app.
check_programs() {
  local expected=$'Helpers/StudioDictation\nHelpers/bun\nMacOS/smithers-studio'
  [[ ! -e "$1/Contents/Frameworks" ]] || expected=$'Frameworks/libstudio-sqlite3.dylib\n'"$expected"
  [[ "$(programs "$1")" == "$expected" ]] || fail "The app does not hold exactly the programs that are signed here."
}

# Removes the keychain and every key file. macOS also takes the keychain off its search list.
forget() {
  [[ ! -e "$keychain" ]] || security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$keys"
}

require_team() { [[ "$1" =~ ^[A-Z0-9]{10}$ ]] || fail "APPLE_TEAM_ID is missing or is not a team."; }

# Reads entitlements and prints each name with its value, in a fixed order.
rights() { tr -d '[:space:]' | { grep -a -o '<key>[^<]*</key><[a-z]*/>' || true; } | LC_ALL=C sort; }

# verify_signatures APP TEAM
verify_signatures() {
  local details expected kind part path requirement
  requirement="anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists"
  requirement="$requirement and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
  requirement="$requirement and certificate leaf[subject.OU] = \"$2\""
  check_programs "$1"
  codesign --verify --deep --strict "$1" >/dev/null 2>&1 || fail "The signature of the app is broken."
  for part in "$1/Contents/Frameworks/libstudio-sqlite3.dylib:" "$1/Contents/Helpers/bun:bun" \
    "$1/Contents/Helpers/StudioDictation:dictation" "$1/Contents/MacOS/smithers-studio:dictation" "$1:dictation"; do
    path="${part%:*}"; kind="${part##*:}"
    [[ -e "$path" ]] || continue
    part="$(basename "$path")"
    codesign --verify --strict -R "=$requirement" "$path" >/dev/null 2>&1 || fail "$part lacks the team's Developer ID."
    details="$(codesign -d --verbose=4 "$path" 2>&1)" || fail "$part has no readable signature."
    [[ "$details" == *"(runtime)"* ]] || fail "$part has no hardened runtime."
    [[ "$details" == *$'\nTimestamp='* ]] || fail "$part has no secure timestamp."
    expected=
    [[ -z "$kind" ]] || expected="$(rights < "$studio/mac/$kind.entitlements")"
    [[ "$(codesign -d --entitlements - --xml "$path" 2>/dev/null | rights)" == "$expected" ]] ||
      fail "$part has other entitlements than $studio/mac names."
  done
}

sign() {
  local before found identity line lists=() pass
  local team="${APPLE_TEAM_ID:-}" p12="${MACOS_DEVELOPER_ID_P12_BASE64:-}" password="${MACOS_DEVELOPER_ID_P12_PASSWORD:-}"
  unset APPLE_TEAM_ID MACOS_DEVELOPER_ID_P12_BASE64 MACOS_DEVELOPER_ID_P12_PASSWORD
  require_team "$team"
  [[ -n "$p12" && -n "$password" ]] || fail "The Developer ID certificate or its password is missing."
  check_programs "$app"
  forget
  trap forget EXIT
  mkdir -m 700 "$keys"
  if ! (umask 077; printf '%s' "$p12" | tr -d '[:space:]' | base64 -D > "$keys/identity.p12") 2>/dev/null ||
    [[ ! -s "$keys/identity.p12" ]]; then
    fail "MACOS_DEVELOPER_ID_P12_BASE64 cannot be decoded from base64 or gives an empty file."
  fi
  p12=
  pass="$(openssl rand -hex 24)"
  security create-keychain -p "$pass" "$keychain"
  security set-keychain-settings -u -t 1800 "$keychain"
  security unlock-keychain -p "$pass" "$keychain"
  # `security` takes this password only as an argument. No program of another account runs at this point.
  # Its answer stays hidden because it could hold a secret, so the message cannot name the cause.
  security import "$keys/identity.p12" -k "$keychain" -f pkcs12 -P "$password" -T /usr/bin/codesign >/dev/null 2>&1 ||
    fail "The Developer ID certificate cannot be imported. The P12 file, its password or the keychain can be the cause."
  rm "$keys/identity.p12"
  password=
  # Without this, codesign waits for a person who allows the use of the key.
  security set-key-partition-list -S apple-tool:,apple: -s -k "$pass" "$keychain" >/dev/null 2>&1 ||
    fail "codesign cannot be allowed to use the key."
  before="$(security list-keychains -d user)"
  while IFS= read -r line; do
    line="${line#*\"}"; line="${line%\"*}"
    [[ -z "$line" ]] || lists+=("$line")
  done <<< "$before"
  security list-keychains -d user -s "$keychain" ${lists[@]+"${lists[@]}"}

  found="$(security find-identity -v -p codesigning "$keychain")"
  identity="$(awk -v team="($team)\"" '/"Developer ID Application: / && index($0, team) { print $2 }' <<< "$found")"
  [[ "$identity" =~ ^[0-9A-F]{40}$ ]] || fail "There must be exactly one valid Developer ID Application identity of the team."

  seal() {
    local try
    # Apple's timestamp service is sometimes busy.
    for try in 1 2 3; do
      ! codesign --force --sign "$identity" --keychain "$keychain" --options runtime --timestamp "$@" || return 0
      sleep $((try * 10))
    done
    fail "codesign failed three times."
  }
  # The same order, names and entitlements as in bundle.sh. The seal of the app covers everything before it.
  [[ ! -e "$app/Contents/Frameworks" ]] ||
    seal --identifier sh.smithers.studio.sqlite "$app/Contents/Frameworks/libstudio-sqlite3.dylib"
  seal --entitlements "$studio/mac/bun.entitlements" "$app/Contents/Helpers/bun"
  seal --entitlements "$studio/mac/dictation.entitlements" --identifier sh.smithers.studio.dictation \
    "$app/Contents/Helpers/StudioDictation"
  seal --entitlements "$studio/mac/dictation.entitlements" "$app"
  forget
  verify_signatures "$app" "$team"
  note "Signed with the team's Developer ID, the hardened runtime and a secure timestamp"
}

# --- Notarization ----------------------------------------------------------------------------------------

notarize() {
  local access code=0 key="${APP_STORE_CONNECT_API_KEY_P8:-}" key_id="${APP_STORE_CONNECT_KEY_ID:-}"
  local issuer="${APP_STORE_CONNECT_ISSUER_ID:-}" stapled="" status submission try words='^[A-Za-z ]+$'
  unset APP_STORE_CONNECT_API_KEY_P8 APP_STORE_CONNECT_KEY_ID APP_STORE_CONNECT_ISSUER_ID
  [[ -n "$key" && -n "$key_id" && -n "$issuer" ]] || fail "The App Store Connect key, its ID or its issuer is missing."
  forget
  trap forget EXIT
  mkdir -m 700 "$keys"
  # The secret may hold the file itself or its base64 form.
  if [[ "$key" == *"BEGIN PRIVATE KEY"* ]]; then
    (umask 077; printf '%s\n' "$key" > "$keys/key.p8")
  else
    (umask 077; printf '%s' "$key" | tr -d '[:space:]' | base64 -D > "$keys/key.p8")
  fi
  key=
  openssl pkey -in "$keys/key.p8" -noout >/dev/null 2>&1 || fail "APP_STORE_CONNECT_API_KEY_P8 is not a private key."
  access=(--key "$keys/key.p8" --key-id "$key_id" --issuer "$issuer")

  ditto -c -k --norsrc --noextattr --noacl --keepParent "$app" "$work/submission.zip"
  xcrun notarytool submit "$work/submission.zip" "${access[@]}" --wait --timeout 1h --no-progress --output-format json \
    > "$work/notary.json" 2> "$work/notary.txt" || code=$?
  status="$(plutil -extract status raw -o - "$work/notary.json" 2>/dev/null)" || status=
  submission="$(plutil -extract id raw -o - "$work/notary.json" 2>/dev/null)" || submission=
  [[ "$submission" =~ ^[0-9a-fA-F-]{36}$ ]] || submission=
  if [[ "$code" != 0 || "$status" != Accepted || -z "$submission" ]]; then
    # Only these parts are safe to show. Apple's list of issues names files of the app and what is wrong with them.
    grep -o 'HTTP status code: [0-9]*' "$work/notary.txt" >&2 || true
    if [[ "$status" == Invalid && -n "$submission" ]] &&
      xcrun notarytool log "$submission" "${access[@]}" "$work/notary-log.json" >/dev/null 2>&1; then
      plutil -extract issues json -o - "$work/notary-log.json" >&2 || true
      echo >&2
    fi
    [[ "$status" =~ $words ]] || status="no status"
    fail "Apple did not accept the app. Answer: $status, code $code, submission ${submission:-unknown}."
  fi
  forget
  rm "$work/submission.zip"
  note "Apple accepted submission $submission"

  # The ticket can take a moment to appear. Reading it needs no key.
  for try in 1 2 3 4 5; do
    if xcrun stapler staple "$app" >/dev/null 2>&1; then stapled=1; break; fi
    sleep $((try * 10))
  done
  [[ -n "$stapled" ]] || fail "Apple's ticket cannot be attached to the app."
}

# Packs the app, then judges the copy that comes out of the ZIP, because that is what the recipient opens.
pack() {
  local copy="$work/unpacked/$name" team="${APPLE_TEAM_ID:-}" verdict
  unset APPLE_TEAM_ID
  require_team "$team"
  ditto -c -k --norsrc --noextattr --noacl --keepParent "$app" "$zip"
  mkdir "$work/unpacked"
  ditto -x -k "$zip" "$work/unpacked"
  verify_signatures "$copy" "$team"
  xcrun stapler validate "$copy" >/dev/null 2>&1 || fail "The app carries no valid ticket."
  codesign --verify --strict --check-notarization -R '=notarized' "$copy" >/dev/null 2>&1 ||
    fail "macOS does not see the app as notarized."
  verdict="$(spctl --assess --type execute --verbose=4 "$copy" 2>&1)" || fail "Gatekeeper refuses the app."
  [[ "$verdict" == *": accepted"* && "$verdict" == *"source=Notarized Developer ID"* && "$verdict" != *"override="* ]] ||
    fail "Gatekeeper does not accept the app as notarized."
  note "Gatekeeper accepts the unpacked ZIP as Notarized Developer ID"
  note "The app needs macOS $(plutil -extract LSMinimumSystemVersion raw -o - "$copy/Contents/Info.plist") or later"
  note "SHA-256 of the ZIP after decryption: $(shasum -a 256 "$zip" | awk '{ print $1 }')"
}

# The folder `return` is the only one that is uploaded. It exists only after every check, with this one file.
encrypt() {
  local sealed
  [[ "${EXPECTED_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]] || fail "expected_commit must be a full commit SHA in lower case."
  sealed="Smithers-Studio-$EXPECTED_COMMIT.zip.cms"
  seal_for_recipient "$zip" "$work/$sealed" || fail "The ZIP cannot be encrypted."
  [[ -s "$work/$sealed" ]] || fail "The encrypted file is empty."
  mkdir "$work/return"
  mv "$work/$sealed" "$work/return/"
  rm "$zip"
}

# Runs last and also after a failure or a cancel. The account itself goes with the machine.
clean() {
  forget
  # A build that stopped halfway can leave files of root here.
  rm -rf "$work" 2>/dev/null || sudo -n rm -rf "$work"
  if [[ -d "$area" ]]; then
    # A cancelled build may still write here. The folder goes even if one of its programs does not end.
    (stop_builder) || true
    sudo -n rm -rf "$area"/{src,tmp,out,check}
    # Xcode may have mounted the Metal Toolchain in the home folder, and a mounted part cannot be deleted.
    sudo -n rm -rf "$area" 2>/dev/null || echo "A part of $area stays until this machine is thrown away." >&2
  fi
}

command="${1:-}"
[[ $# -eq 0 ]] || shift
case "$command" in
  machine | recipient | check | sign | notarize | pack | encrypt | clean)
    [[ $# -eq 0 && -n "${RUNNER_TEMP:-}" ]] || usage
    "$command" ;;
  account)
    [[ $# -eq 2 ]] || usage
    account "$@" ;;
  build | inside-build | sqlite)
    [[ "${1:-}" == auto || "${1:-}" == 26 || "${1:-}" == 27 ]] || usage
    case "$command" in
      build) [[ -n "${RUNNER_TEMP:-}" ]] || usage; build "$1" ;;
      inside-build) inside_build "$1" ;;
      sqlite) choose_sqlite "$@" ;;
    esac ;;
  inside-check) inside_check ;;
  *) usage ;;
esac
