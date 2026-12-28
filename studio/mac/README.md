# StudioDictation

A small macOS helper that turns one push-to-talk gesture into text on this Mac. The app starts it for a single action and it exits when that action ends. This file defines the protocol between the two.

Audio is recognized on the device or not at all. The helper checks `supportsOnDeviceRecognition` directly before it creates each request, because the framework ignores `requiresOnDeviceRecognition` when that check is false. Audio is never written to disk and the helper opens no network connection of its own.

## Build

Requires macOS 14 or later on Apple silicon and the Xcode command line tools. There are no other dependencies. Run from the directory that contains `mac`.

```sh
xcrun swiftc -O -swift-version 5 -parse-as-library \
  -target arm64-apple-macosx14.0 \
  mac/Dictation.swift -o StudioDictation
```

[`bundle.sh`](bundle.sh) builds the helper with its embedded `Info.plist` and puts it at `Contents/Helpers/StudioDictation` in the app bundle.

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

`probe` is always safe to run. `allow` can show system prompts. `listen` opens the microphone, so run it only on purpose. A loose binary without an embedded plist reports `unsupported` for all three.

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

* Capture from a physical microphone, transcript quality and time to final text.
* Release of the microphone after a cancel, a lost parent or a stuck framework.
* Permission prompts, which app name they show and whether a grant to the app covers the helper. When started from a terminal, macOS may attribute the request to the terminal.
* Whether the usage strings in the app bundle are enough without the embedded plist.
* Signing, notarization and the App Sandbox.
* Bluetooth headsets. Some change format as capture starts, which would end the action with `device`.
* Long pauses. Developers have reported that some recent system versions restart the local transcript after a pause, which would lose earlier words. Check this on each supported macOS release.
* The error code for no speech. Apple does not document it. If it changes, silence is reported as `recognition`.

The recognition language follows the user's default language in macOS. A language without local support reports `unsupported`.
