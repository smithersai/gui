# StudioDictation

A small macOS helper that turns one push-to-talk gesture into text on this Mac. The app starts it for a single action and it exits when that action ends. This file defines the protocol between the two. It also covers the app's [macOS versions](#build-the-app-for-macos-26).

**Dictation is experimental.** No complete session with a signed app, a person and a live microphone has been verified yet. [What is not verified](#not-verified) lists the gaps. Typing needs neither this helper nor a permission.

**The app needs Apple silicon and macOS 27.** Only an app that was built [with a compatible SQLite](#build-the-app-for-macos-26) also runs on macOS 26. The older version under [Build](#build) is for this helper alone.

Audio is recognized on the device or not at all. The helper checks `supportsOnDeviceRecognition` directly before it creates each request, because the framework ignores `requiresOnDeviceRecognition` when that check is false. Audio is never written to disk and the helper opens no network connection of its own.

## Build

The helper alone requires macOS 14 or later on Apple silicon and the Xcode command line tools. There are no other dependencies. Run from the directory that contains `mac`.

```sh
xcrun swiftc -O -swift-version 5 -parse-as-library \
  -target arm64-apple-macosx14.0 \
  mac/Dictation.swift -o StudioDictation
```

[`bundle.sh`](bundle.sh) builds the helper with its embedded `Info.plist` and puts it at `Contents/Helpers/StudioDictation` in the app bundle. The same script can build an [app for macOS 26](#build-the-app-for-macos-26). To sign and notarize the app, see [RELEASE.md](RELEASE.md). That workflow is started by hand and still being tested. No notarized app is published.

## Test

```sh
xcrun swiftc -swift-version 5 -parse-as-library -D STUDIO_TESTS \
  -target arm64-apple-macosx14.0 \
  mac/Dictation.swift mac/DictationTests.swift -o StudioDictationTests
./StudioDictationTests
```

The tests use a manual clock, a scripted speech source, in-memory buffers and local pipes. They never request permission, open a microphone or create a recognizer. This file records no results, so run the commands for current ones.

## Usage descriptions and signing

The app's `Info.plist` needs `NSMicrophoneUsageDescription` and `NSSpeechRecognitionUsageDescription`. The helper accepts them from its own embedded plist or from the app bundle that contains it. If neither has both strings it reports `unsupported` and never prompts, since macOS can kill a process that asks without them.

Embedding the plist in the helper as well is the safer choice. Add these flags to the build command.

```sh
-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker path/to/Info.plist
```

With the hardened runtime, sign the helper and the app with the `com.apple.security.device.audio-input` entitlement. Sign the helper first and the app last.

## Use

```sh
./StudioDictation probe
./StudioDictation allow
./StudioDictation listen
```

`probe` shows no prompt and never touches the microphone. `allow` can show system prompts. `listen` opens the microphone, so run it only on purpose. A loose binary without an embedded plist reports `unsupported` for all three.

## Protocol

Each process takes exactly one argument and serves one action. `probe` never prompts and never touches the microphone. `allow` asks for missing permissions one at a time and never records. `listen` never prompts and needs both permissions already granted.

The parent keeps standard input open. In `listen` it sends the single byte `s` on release or closes the pipe to cancel. Only the first byte or the end of input counts. `probe` ignores input. The parent should discard standard error, enforce its own deadlines and wait for the process to exit. It may kill the helper at any time.

Standard output carries UTF-8 JSON objects such as `{"text":"open the file","type":"partial"}`. Each is one line of at most 65536 bytes including its line feed. Field order has no meaning. Only `partial` and `final` have `text`, which is never blank and holds at most 8192 UTF-8 bytes. Only `unavailable` has `reason`.

| Event | Sent by | Meaning |
| --- | --- | --- |
| `available` | `probe` | Supported, but at least one permission is still undecided |
| `ready` | `probe`, `allow` | Supported, with both permissions granted |
| `listening` | `listen` | Capture has started |
| `partial` | `listen` | `text` replaces every earlier partial and is never a result |
| `ending` | `listen` | Capture has stopped after release and the final text is pending |
| `final` | `listen` | `text` is the finished transcript |
| `unavailable` | All three | The action failed and `reason` says why |

`available`, `ready`, `final` and `unavailable` are terminal, and a complete report ends with exactly one of them. `listen` sends `listening`, any number of `partial` events, at most one `ending` and then a terminal event. `final` can arrive without a release. `ending` is skipped if the action ends before capture is known to have stopped. `unavailable` can arrive at any point, even after partials.

The next table gives the `reason` for each failure and the effect of each input.

| Situation | Result |
| --- | --- |
| Usage strings are missing, or the default language has no on-device recognition | `unsupported` |
| Permission is refused or restricted | `microphone` or `recognition`, with no further prompt |
| Permission is still undecided in `listen` | `microphone` or `recognition`, with no prompt |
| Recognizer is unavailable or reports an error | `recognition` |
| Release before capture starts | `silence`, and any capture still being prepared is abandoned |
| End of input or any other byte before `s` | `cancelled` |
| Any input after `s` | Ignored, because capture is already stopping |
| Any input or end of input during `allow` | `cancelled`, and no further prompt appears |
| Input device is missing, cannot start or changes, including its format | `device` |
| No speech detected, or blank final text | `silence` |
| Text over 8192 bytes, even a partial before release | `oversized` |
| Permission prompts not all answered within 120 seconds in total | `timeout` |
| Listening reaches 50 seconds | `timeout`, and the speech is discarded |
| No final text 5 seconds after release | `timeout` |

Checking support and starting capture each have 5 seconds before they end in `timeout`. The reason `failed` is reserved. The helper does not send it today, but a parent should accept it. Partials stop at release, so nothing but a terminal event follows `ending`.

A complete report exits 0, including one that ends in `unavailable`. Anything other than exactly one known argument exits 64 with no output. Exit 74 means the output could not be delivered, so there is no complete terminal event and the last line may be cut short. It happens when the reader closes, when a full pipe holds up one line for a second or on any other write error. The helper looks for a closed reader four times a second so that a lost parent does not leave the microphone open. That check and the one second limit apply only when standard output is a pipe or socket.

A framework crash ends the process by signal. The parent should treat a signal, a nonzero exit or a missing terminal event as unavailable.

## Ownership

`Session` holds every decision and runs on one serial queue. `LocalSpeech` makes the framework calls on a second serial queue. A stalled framework therefore cannot hold back a deadline or a cancel. `AudioGate` is the only object the audio thread touches, and it passes nothing once capture has ended. On a terminal event the helper waits up to a quarter of a second for capture to stop, writes the event and exits without running exit handlers. If a framework is stuck, capture may still be open when the event arrives. Exit 74 skips the wait and relies on process exit to release the microphone. The parent should therefore treat process exit, not the terminal event, as the end of microphone use.

## Not verified

The automated tests do not cover these. They need a signed app and a person at a real Mac.

* A complete session in the app, from the first spoken word to a draft that a person checked and started.
* Capture from a physical microphone, transcript quality and time to final text.
* Release of the microphone after a cancel, a lost parent or a stuck framework.
* Permission prompts, which app name they show and whether a grant to the app covers the helper. When started from a terminal, macOS may attribute the request to the terminal.
* Whether the usage strings in the app bundle are enough without the embedded plist.
* Signing, notarization and the App Sandbox.
* Bluetooth headsets. Some change format as capture starts, which would end the action with `device`.
* Long pauses. Developers have reported that some recent system versions restart the local transcript after a pause, which would lose earlier words. Check this on each supported macOS release.
* The error code for no speech. Apple does not document it. If it changes, silence is reported as `recognition`.

The recognition language follows the user's default language in macOS. A language without local support reports `unsupported`.

## Try a local change

Use the usual release build for daily work and for any app that you share. To check a change on your own Mac, add `--development`. Run this from `studio` with the host dependencies installed, Rust 1.100, Bun 1.4.1 and Apple’s Command Line Tools. The example builds into a new private folder.

```sh
output="$(mktemp -d)"
mac/bundle.sh "$output" --development
open -n "$output/Smithers Studio Development.app" --args --home "$output/work"
```

The name and bundle identifier distinguish the two apps in macOS. The development app also keeps its own data in `~/Library/Application Support/Smithers Studio Development`, so your usual settings and tasks stay separate. Finder and the Dock do not pass `--home`, so the app always uses that folder when you open it there. The example passes an absolute `--home` to start with an empty folder instead.

The command line and MCP do not know which app you opened. Without `--home` they use the data of the usual app, so name the folder in every command that is meant for the development app. This example chooses a repository for its default folder. If you opened the app with another `--home`, pass that same path.

```sh
bun host/src/main.ts init --repo /path/to/repository \
  --home "$HOME/Library/Application Support/Smithers Studio Development"
```

- You do not need a microphone to build or open the app.
- The app compiles its Metal shaders when it runs, so the build does not need the Metal compiler from Xcode.
- The app is always signed ad hoc. The script refuses `--sign` together with `--development`, even `--sign -`.
- Cargo builds without optimization into `target/debug`. If that program is missing the script stops, and it never takes the one in `target/release`.
- On macOS 27 the example works as it is and uses the system's SQLite. On macOS 26 that SQLite is too old, so also pass `--sqlite` with a newer library as the next section describes. The two options work in either order.

## Build the app for macOS 26

The host refuses SQLite before 3.51.3, because earlier versions can [corrupt a write-ahead log](https://www.sqlite.org/wal.html). macOS 26 has an earlier one, so the usual app needs macOS 27. To support macOS 26, name a newer library and the app carries a copy. Run this from `studio` with Bun 1.4.1 on your `PATH`.

```sh
mac/bundle.sh ~/Applications --sqlite /opt/homebrew/opt/sqlite/lib/libsqlite3.0.dylib
```

- The path must be absolute, and only you or root may be able to change the file. The script never downloads or looks for a library.
- The build stops if the library is older than `MINIMUM_SQLITE` in [`store.ts`](../host/src/store.ts). It also stops if the library, the app, Bun or the dictation helper needs a newer system than macOS 26.0, or a library that is not part of macOS.
- The copy is signed with the same identity as the app, at `Contents/Frameworks/libstudio-sqlite3.dylib`. `LSMinimumSystemVersion` becomes 26.0 in this app only.
- `main.js` in the app is then [`portable.js`](portable.js). It loads the library through [`sqlite.js`](sqlite.js) and only then `host.js`, the usual program, which loads `cli.js` or `surfaces.js` beside it. So the runner of layouts uses this library too. No setting or environment variable names another library.
- If the library does not load, the host ends with an error. It never uses the system's SQLite instead, and the version check in the host stays in place.
- Without `--sqlite` nothing changes. That app needs macOS 27 and uses the system's SQLite.

### Disk space and failed builds

These rules apply with and without `--sqlite`.

- The app is built and signed in a private `.studio-build` folder inside the output folder. The last step renames it, so the finished app is never copied. The disk of the output folder needs room for one app and for a second Bun while it is signed.
- Cargo's output goes to `studio/target`. Set `CARGO_TARGET_DIR` to put it on another disk.
- The build never replaces an app. It stops at the start if the name is taken, and again at the end if something took the name in the meantime.
- A failed or interrupted build removes its folder and ends its compilers. After a power failure or `kill -9` a `.studio-build` folder can remain. Delete it once no build is running.

### Verify it

1. On the Mac that builds, install the [host dependencies](../README.md#run-the-checks) and run the tests from `studio`. They run `bundle.sh` with stand-ins for Cargo, Swift and `codesign`. They also start the finished app's host in a temporary folder and ask macOS which library it loaded. Without `STUDIO_APP`, only the tests that need no finished app run.

   ```sh
   export STUDIO_APP="$HOME/Applications/Smithers Studio.app"
   bun test --no-install ./mac/portable.test.ts
   (cd host && bun test --no-install ./test/main.test.ts)
   ```

2. Copy the app to the Mac with macOS 26 and check the copy there. The second command must print the version of the library that you named, and the third one prints what macOS itself has.

   ```sh
   app="$HOME/Applications/Smithers Studio.app/Contents"
   codesign --verify --deep --strict "$HOME/Applications/Smithers Studio.app"
   "$app/Helpers/bun" --no-install "$app/Resources/studio/host/src/sqlite.js"
   /usr/bin/sqlite3 --version
   ```

3. Open the app there. Read the process id with `status` and put it in place of `PID`. The last command must print one path, inside the app.

   ```sh
   "$app/Helpers/bun" --no-install "$app/Resources/studio/host/src/main.js" status
   /usr/sbin/lsof -a -p PID -d txt -Fn | grep 'sqlite.*dylib'
   ```

With a checkout, its host dependencies and Bun 1.4.1 on the second Mac, the tests from step 1 run there too.

### Limits

- An ad hoc signature is meant for the Mac that built the app. macOS may refuse a copy that arrives through a browser or a message. To give the app to others, it needs a Developer ID signature, which `--sign` adds, and notarization, which `bundle.sh` never does. [RELEASE.md](RELEASE.md) covers both.
- `--sign` turns on the hardened runtime, which loads the library only if both signatures name the same team. A self-signed certificate names none, so the build stops with that error.
- Security fixes for this SQLite arrive only when you build the app again.
- SQLite built from the public source leaves `checkpoint_fullfsync` off, and Apple's build is expected to turn it on. The host does not set it, so this app may protect recent work less well when the power fails. Compare `PRAGMA checkpoint_fullfsync` in both before you rely on it.
