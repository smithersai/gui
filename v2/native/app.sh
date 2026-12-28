#!/bin/bash
# Builds Smithers.app with its host inside, and does not open it. `./app.sh --phone` builds for the iPhone simulator.
# WORK is where everything goes. It is `.build/app` unless you say otherwise.
set -euo pipefail
cd "$(dirname "$0")"
work=${WORK:-$PWD/.build/app}
phone=false
case "${1:-}" in --phone) phone=true;; "") ;; *) echo 'Usage: ./app.sh [--phone]' >&2; exit 2;; esac
mkdir -p "$work/tmp"
export TMPDIR="$work/tmp" CLANG_MODULE_CACHE_PATH="$work/clang"
args=()
if "$phone"; then
  sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
  args=(--triple arm64-apple-ios18.0-simulator --sdk "$sdk")
  product="$work/build/arm64-apple-ios-simulator/debug"
  bundle="$work/phone/Smithers.app"
else
  product="$work/build/arm64-apple-macosx/debug"
  bundle="$work/Smithers.app"
fi
swift build -j 4 ${SWIFT_FLAGS:-} --scratch-path "$work/build" --cache-path "$work/cache" ${args[@]+"${args[@]}"}
if "$phone"; then
  contents="$bundle"; resources="$bundle"; executable="$bundle"
else
  contents="$bundle/Contents"; resources="$contents/Resources"; executable="$contents/MacOS"
fi
mkdir -p "$resources" "$executable"
cp "$product/Smithers" "$executable/Smithers"
for resource in "$product"/Smithers_Smithers.bundle; do [ ! -d "$resource" ] || ditto "$resource" "$resources/$(basename "$resource")"; done
cp Sources/Smithers/Resources/*.ttf "$resources/"
cp Sources/Smithers/Resources/Smithers.icns Sources/Smithers/Resources/AppIcon.png "$resources/"
cat > "$contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.smithers.native</string>
<key>CFBundleName</key><string>Smithers</string>
<key>CFBundleDisplayName</key><string>Smithers</string>
<key>CFBundleExecutable</key><string>Smithers</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>LSMinimumSystemVersion</key><string>15.0</string>
<key>CFBundleIconFile</key><string>Smithers.icns</string>
<key>CFBundleIcons</key><dict><key>CFBundlePrimaryIcon</key><dict><key>CFBundleIconFiles</key><array><string>AppIcon</string></array></dict></dict>
<key>NSHighResolutionCapable</key><true/>
<key>NSMicrophoneUsageDescription</key><string>Smithers uses the microphone when you speak to your project.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Smithers turns your words into text on this device.</string>
<key>NSLocalNetworkUsageDescription</key><string>Smithers connects to your host to show your projects and work.</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>UIAppFonts</key><array><string>Geist-Regular.ttf</string><string>Geist-Medium.ttf</string><string>Geist-SemiBold.ttf</string><string>GeistMono-Regular.ttf</string></array>
<key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
<key>UILaunchScreen</key><dict/>
</dict></plist>
PLIST
if "$phone"; then
  /usr/libexec/PlistBuddy -c 'Add :CFBundleSupportedPlatforms array' "$contents/Info.plist"
  /usr/libexec/PlistBuddy -c 'Add :CFBundleSupportedPlatforms:0 string iPhoneSimulator' "$contents/Info.plist"
  /usr/libexec/PlistBuddy -c 'Add :MinimumOSVersion string 18.0' "$contents/Info.plist"
fi
# The Mac app carries its host, so there is nothing to install. The iPhone connects to one.
if ! "$phone"; then ../build.sh "$work/host" >/dev/null; ditto "$work/host" "$resources/host"; codesign --force --sign - "$resources/host/smithers-host"; fi
codesign --force --sign - "$bundle"
codesign --verify --strict "$bundle"
printf 'Built and signed %s\n' "$bundle"
