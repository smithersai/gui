# Sign and notarize the Mac app

The workflow [`studio-notarize.yml`](../../.github/workflows/studio-notarize.yml) builds one commit of `main`, signs the app with the Developer ID, has Apple notarize it and returns the ZIP encrypted to you. It makes no release, tag or public download. Its steps are in [`release.sh`](release.sh), and [`bundle.sh`](bundle.sh) builds the app as it does on your own Mac.

The repository is public, so everyone can read the inputs, the log and the result page of a run. The encrypted file can be downloaded too, for one day. Only your private key opens it.

## Before the first run

- The `macos-release` environment needs `APPLE_TEAM_ID`, `MACOS_DEVELOPER_ID_P12_BASE64`, `MACOS_DEVELOPER_ID_P12_PASSWORD`, `APP_STORE_CONNECT_API_KEY_P8`, `APP_STORE_CONNECT_KEY_ID` and `APP_STORE_CONNECT_ISSUER_ID`. The run stops before the build if one is missing.
- The environment must allow deployments from `main`. If its rules name only tags, GitHub refuses the run.
- The P12 file holds one Developer ID Application certificate with its key. The P8 secret can be the file itself or its base64 form.
- `xcode-27` must be a clean GitHub-hosted Apple silicon machine. The run stops on a self-hosted one.
- Xcode 27 must be the one that `xcode-select` names, because the build account does not see `DEVELOPER_DIR`.
- The machine must reach Apple's downloads. Xcode's Metal compiler is a separate part, and the new build account can lack it even if the runner's account has it. The run tests it with a small shader and lets Xcode add it if needed.

## Start a run

1. Make a key pair for this run on your own Mac. Keep `key.pem` there and never enter it anywhere.

   ```sh
   umask 077
   mkdir ~/studio-return
   cd ~/studio-return
   /usr/bin/openssl req -x509 -newkey rsa:4096 -sha256 -nodes -days 7 -subj "/CN=studio-return" \
     -keyout key.pem -outform DER -out cert.der
   /usr/bin/openssl x509 -inform DER -in cert.der -out cert.pem
   /usr/bin/openssl x509 -in cert.pem -noout -fingerprint -sha256
   ```

2. Start the workflow on `main` with the full SHA of its newest commit.

   ```sh
   gh workflow run studio-notarize.yml --ref main \
     -f expected_commit=FULL_SHA \
     -f recipient_cert="$(base64 -i cert.der | tr -d '\n')" \
     -f macos=auto
   ```

| Input | Value |
| --- | --- |
| `expected_commit` | The 40 characters of the commit in lower case. If `main` has moved on, GitHub shows the run as skipped and no key is used. |
| `recipient_cert` | The public certificate as DER in base64. It needs an RSA key of 3072 bits or more and at least two more days. |
| `macos` | `auto`, `26` or `27`. This is the oldest macOS that the app supports. |

`26` needs Homebrew's SQLite on the machine, at version 3.51.3 or later and built for macOS 26.0 or earlier. Homebrew builds its libraries for the system they are installed on, so a machine with macOS 27 usually has none that fits. `auto` then builds for macOS 27, and `26` stops. The workflow never downloads a library.

## Open the result

1. Compare the certificate fingerprint on the result page with the one from step 1. They must match.
2. Download and decrypt the file within a day.

   ```sh
   gh run download RUN_ID -n studio-notarized-encrypted
   /usr/bin/openssl cms -decrypt -binary -inform DER -in Smithers-Studio-*.zip.cms \
     -inkey key.pem -recip cert.pem -out Smithers-Studio.zip
   shasum -a 256 Smithers-Studio.zip
   ```

3. Compare the SHA-256 with the result page before you open the ZIP. The encryption hides the file and does not show whether someone changed it. This comparison does.
4. Delete `key.pem` once you have the ZIP.

## Check it on a Mac

The run cannot click through the app. Do this on a Mac that never had Studio, with the oldest macOS that the result page names.

1. Send the ZIP through a browser or AirDrop, so macOS treats it as a download. Open it in Finder and move the app to Applications.
2. Open the app. macOS may ask once whether to open a download. It must not say that the developer is unknown.
3. Connect a repository and finish one task.
4. Hold the dictation button and allow both permissions. The prompts must name Smithers Studio.
5. Turn Wi-Fi off, restart the Mac and open the app again. That shows that Apple's ticket is attached.

Compare the SHA-256 of Bun on the result page with the program in the official Bun 1.4.1 download for Apple silicon. The app carries that program under your signature.

## Update or withdraw a release

No download is published yet, so nobody has followed this plan with a released app. Studio has no auto-updater and cannot tell people about a release. They replace the app by hand.

**The one rule for going back.** Never open an older version on the current Studio folder. Going back always means restoring the complete backup from before the update, as in [Go back to the earlier version](#go-back-to-the-earlier-version).

### What the version check covers

The Studio folder holds `reader.json` with the lowest reader number that may open it. The host reads it before it opens or changes any work. If the number is higher than its own, or the file is damaged, the host refuses to start, says why and leaves the work as it is. Every version with the check marks the folder when it starts, also a folder from before the check.

- **Versions from before the check are not protected.** They never look for `reader.json`, so they open newer work without a warning. This includes every build from a commit without `host/src/state-reader.ts`, such as `2d724a5`. In a test with a scripted host, that version opened a branch decision for a change that the newer version held after a failed proposal test. No branch was created, but the older version does not know the hold.
- An older version that ran on newer work leaves no trace in `reader.json`. If that happened, stop it and restore the backup.
- The check covers the host. The Mac app opens its own files in the folder, such as drafts and layouts, without it. An older app can also join a newer host that still runs, so stop the host before you change versions.
- The number is 1 in the first version with the check. Nothing has needed 2 yet. [`state-reader.ts`](../host/src/state-reader.ts) says when a change must raise it.

### Before you publish

1. Get the release owner's written approval for the exact ZIP, the notice and the place of the download. A successful run is no approval.
2. Keep a record of each release with the commit, `CFBundleShortVersionString`, `CFBundleVersion`, `LSMinimumSystemVersion`, the SHA-256 of the ZIP and the `CDHash` of the app. Read them from the final app, because `auto` can build for macOS 26 or 27.
3. Try the update from each earlier release on a spare account with a disposable repository. Check its tasks, drafts and branches afterwards. Then restore the backup, open the earlier app and check them again. Record the result.
4. If this release raises the reader number, also open the earlier app on the newer folder of that spare account. A version with the check must refuse it. Skip this for a version from before the check, because it would open the folder.

The schema number of the database does not show whether an older app can read the state, because features add tables and files without raising it. Known examples are [stashed prompts](../README.md#drafting-and-reviewing-on-mac) and [attached context](../protocol/TRAY.md#older-versions).

So far this was tried once with a disposable folder and a scripted host, from commit `2d724a5` to the version that holds branches after a failed proposal test. The task and the unfinished files in the repository stayed as they were. After the complete backup was restored to the same place, the earlier version showed the earlier task and sent no prompt again. That test came before `reader.json` and did not use a signed app or a real account.

### Tell people

Put the notice where people get the download, and write to everyone who got the app directly. Name the version, build, SHA-256, `CDHash`, required macOS and changes. Say that going back needs the backup from before the update. Never ask for the Studio folder, a pairing code or a sign-in.

### Replace the app

1. Let running work finish and quit Studio. The old host keeps running, so stop it too.

   ```sh
   app="/Applications/Smithers Studio.app"
   (cd "$app/Contents" && Helpers/bun --no-install Resources/studio/host/src/main.js stop)
   ```

2. With the app closed and the host stopped, copy the whole Studio folder. This backup is the only way back, so do not go on without it. It holds requests, account addresses and pairing codes, so never share it. It does not hold your repositories.

   ```sh
   studio="$HOME/Library/Application Support/Smithers Studio"
   backup="$HOME/Smithers Studio backup $(date +%Y-%m-%d-%H%M%S)"
   /bin/cp -Rp "$studio" "$backup" && echo "$backup"
   ```

   Write down the path that it prints and the version of the app that made it. If it prints no path, the copy is not complete. A host that crashed can leave a socket in `run` that cannot be copied. Then open Studio, repeat step 1 and copy again.
3. Compare the SHA-256 of the new ZIP with the notice before you open it. Keep the old app's ZIP, and put the new app in the same place as the old one.
4. Check the new app before you open it. Every value must match the notice, and Gatekeeper must answer `source=Notarized Developer ID`.

   ```sh
   codesign --verify --deep --strict "$app"
   spctl --assess --type execute --verbose=4 "$app"
   codesign -d --verbose=4 "$app" 2>&1 | grep '^CDHash='
   for key in CFBundleShortVersionString CFBundleVersion LSMinimumSystemVersion; do
     plutil -extract "$key" raw -o - "$app/Contents/Info.plist"
   done
   ```

5. Open it and check that your tasks, drafts and branches are there. From now on, do not open the old app on this folder.

### Go back to the earlier version

Work done since the backup will be missing in Studio. Branches that it created stay in your repositories.

1. Quit Studio and stop the host with the command from step 1 above.
2. Keep the current folder under another name and put a copy of the backup in its place. The place must be the same as before. Never mix files of the two folders, and never edit or delete `reader.json` to get past a refused start.

   ```sh
   studio="$HOME/Library/Application Support/Smithers Studio"
   backup="PATH_THAT_STEP_2_PRINTED"
   test -d "$backup" && mv "$studio" "$studio newer $(date +%Y-%m-%d-%H%M%S)" && /bin/cp -Rp "$backup" "$studio"
   ```

3. Only after that command succeeded, put the earlier app in the place of the new one and open it. Check your tasks, drafts and branches.

Without a backup, stay on the newer version or wait for a fixed one.

### Withdraw a release

1. With the release owner's approval, remove the download and keep its record. Copies that people already have still work, so the notice matters most.
2. Name the bad version and build in the notice. Ask people to quit Studio, stop the host and leave the Studio folder alone.
3. Prefer a fixed build with a higher version. Publish it only after the same approval and checks.
4. Offer the earlier app only if restoring a backup worked in your test, and only to people who have a backup from before the update. Point them to [Go back to the earlier version](#go-back-to-the-earlier-version). Everyone else waits for the fix.

Never edit the database. Never start an older app on newer state to see whether it works, except for the check on the spare account above.

## What a run proves

A run ends well only if all of this holds.

- The checkout is the expected commit, and the lockfiles of Bun and Cargo were used unchanged.
- The app holds exactly the programs that `release.sh` names. Each has the team's Developer ID, the hardened runtime, a secure timestamp and the entitlements in this folder.
- Apple answered `Accepted`, and its ticket is attached.
- The app that comes out of the final ZIP passes `codesign`, `stapler` and Gatekeeper as Notarized Developer ID.
- The host in that app passes [its command line tests](../host/test/main.test.ts), and the app and the dictation helper start. The test that opens a window is left out, because the build account has no login.

## How the keys are kept apart

- Dependencies and their build scripts run under an account made for the run. It has no `sudo` and cannot read the files of the other account. Every program of it is ended before the first key is used, and the finished app is tested under it too.
- Xcode adds its Metal Toolchain as that account, without `sudo` rights and before any dependency runs.
- Each key reaches one step as an environment variable. That step removes it from the environment before it starts another program, and uses only tools of macOS and Xcode.
- The certificate goes to a temporary keychain with a random password. It is deleted when the step ends, and a last step cleans up after a failure or a cancel.
- Only the signed ZIP goes to Apple, and only the encrypted ZIP goes to GitHub.

## Limits

- A harmful dependency cannot take the keys, but it could change the app that is then signed. The lockfiles and their review protect against that. Notarization looks for known malware only.
- GitHub sends the environment's secrets to the machine when the job starts. The separate account keeps downloaded code away from them, and a flaw in macOS could break that.
- `security` takes the certificate password as an argument, so other programs on the machine could see it for a moment. None from the build runs at that time.
- The build is not reproducible bit by bit. Two runs of one commit have different digests.
- `CFBundleShortVersionString` and `CFBundleVersion` come from [`Info.plist`](Info.plist). Raise them before you give a second build to people.

## If a run stops

| Message | What to do |
| --- | --- |
| The run is skipped | Start it on `main` with the newest SHA. |
| `lacks at least one of the six secrets` | Complete the `macos-release` environment. |
| `The build account does not use the Xcode of this machine's checks` | `DEVELOPER_DIR` names another Xcode than `xcode-select`. Make `xcode-select` name Xcode 27 before the run creates the build account. |
| `The build account cannot compile Metal shaders` | Read Xcode's answer above this line. After a failed download, start a new run. If the code is 0 or it fails again, the Metal Toolchain of this Xcode does not work for a new account on this machine, and a new run will not help. |
| `MACOS_DEVELOPER_ID_P12_BASE64 cannot be decoded` | The secret is not base64 or holds no file. Test the original P12 file as described below this table, then encode that file again. |
| `The Developer ID certificate cannot be imported` | The log does not show why, because the raw answer of macOS could hold a secret. Test the P12 file and its password as described below this table. |
| `There must be exactly one valid Developer ID Application identity` | The P12 file was imported. Check the team, the end date and the type of the certificate in it. |
| `Programs of the build account are still running` | The log names them. Start a new run. |
| `HTTP status code: 401` or `403` | Check the App Store Connect key, its role and any agreement that waits for you at Apple. |
| `Answer: Invalid` | The log lists Apple's issues by file. Fix them and start a new run. |
| `Answer: In Progress` | Apple took longer than an hour. Start a new run later. |
| `Apple's ticket cannot be attached` | The app was accepted. Start a new run, because nothing is kept. |

To test the P12 file, take the original and the password that is known to match it. Import it the usual way with Keychain Access on a Mac, only into a throwaway keychain or under a throwaway user account. Do not guess passwords. If the import works there, the secrets in GitHub may still differ from what you tested. Change them in the authorized `macos-release` environment only after the owner of the certificate has confirmed the file and its password.

## Test the steps

This needs no key and no network. It prepares a build account and runs the signing steps with stand-ins for `sudo` and Apple's tools, encrypts with a temporary certificate, decrypts the result and checks the rules of the workflow file. The workflow runs it before each build.

```sh
cd studio
bun test --no-install ./mac/release.test.ts
```
