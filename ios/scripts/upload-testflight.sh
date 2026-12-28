#!/usr/bin/env bash
# Upload exactly the IPA produced by the signed archive step.
set -euo pipefail

if [ "$#" -ne 1 ] || [ ! -f "$1" ] || [ ! -s "$1" ] || [[ "$1" != *.ipa ]]; then
    echo "error: expected exactly one non-empty .ipa for TestFlight." >&2
    exit 1
fi
IPA_PATH="$1"
: "${APP_STORE_CONNECT_API_KEY_ID:?missing App Store Connect key ID}"
: "${APP_STORE_CONNECT_ISSUER_ID:?missing App Store Connect issuer ID}"
: "${APP_STORE_CONNECT_API_KEY_P8:?missing App Store Connect key}"

# altool looks up the p8 key on disk under ~/.appstoreconnect/private_keys/
# (or one of a few other documented paths). Materialize the secret there.
KEY_DIR="${HOME}/.appstoreconnect/private_keys"
mkdir -p "${KEY_DIR}"
KEY_FILE="${KEY_DIR}/AuthKey_${APP_STORE_CONNECT_API_KEY_ID}.p8"
# A developer may already keep the key at this path. Never replace or
# remove their copy. Ignore a final newline when comparing PEM contents.
if [ -e "${KEY_FILE}" ]; then
    if [[ "$(cat "${KEY_FILE}")" != "$(printf '%s' "${APP_STORE_CONNECT_API_KEY_P8}")" ]]; then
        echo "error: a different App Store Connect key exists at the configured path." >&2
        exit 1
    fi
else
    (umask 077; set -C; printf '%s' "${APP_STORE_CONNECT_API_KEY_P8}" > "${KEY_FILE}")
    trap 'rm -f "${KEY_FILE}"' EXIT
fi

echo "→ Uploading to TestFlight..."
set +e
xcrun altool --upload-app \
    --type ios \
    --file "${IPA_PATH}" \
    --apiKey "${APP_STORE_CONNECT_API_KEY_ID}" \
    --apiIssuer "${APP_STORE_CONNECT_ISSUER_ID}"
UPLOAD_STATUS=$?
set -e

if [ ${UPLOAD_STATUS} -ne 0 ]; then
    echo "error: TestFlight upload failed (exit ${UPLOAD_STATUS})." >&2
    echo "       Check that the API key has the 'App Manager' role and" >&2
    echo "       that the bundle id is registered in App Store Connect." >&2
    exit 4
fi

echo "✓ Ticket 0125 iOS release uploaded to TestFlight."
echo "  Processing usually takes 5–15 minutes; testers see it after that."
