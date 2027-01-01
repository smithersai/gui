# Smithers GUI: three short videos

Silent, captioned, 1280x720 at 24 fps. Each is about 85 seconds.

| Video | Story |
| --- | --- |
| `state` | A sprint, a pause and a second push; what is known, and which adoption figures are unavailable |
| `product` | Close a terminal tab, keep the shell, reopen it, and check the result |
| `engineering` | One `session.attach` request through six stops, with two measured faults |

## Render

Needs Python 3.10+, Pillow, ffmpeg with libx264, and the DejaVu fonts in
`/usr/share/fonts/truetype/dejavu`. Made with Python 3.13.18, Pillow 13.0.0 and
ffmpeg 6.1.1.

```sh
python3 render.py --out build            # all three, one encoder thread
python3 render.py --out build state      # one
python3 render.py --captions-only        # rewrite captions/*.vtt
python3 checks.py --mp4 build --source PATH_TO_GUI_CHECKOUT
```

Captions are burned into the picture and also written to `captions/*.vtt` from the
same text. Scene timing follows caption length, so edit a caption and rerender.

`checks.py` covers duration, caption speed and coverage, text that is clipped or
overlaps other text, stream format, the absence of audio, and the cited code. It
does not notice text crossing a line or a bar, so look at the frames too.

## Refresh the evidence

```sh
SHA=737261bb8b01505e9ce9e106d89053cf1e996b43
mkdir gui && curl -L https://codeload.github.com/smithersai/gui/tar.gz/$SHA | tar xz -C gui --strip-components=1
git clone --bare --filter=blob:none https://github.com/smithersai/gui.git hist.git
curl -o orchestrator.json https://registry.npmjs.org/smithers-orchestrator
curl -o smthrs.json https://registry.npmjs.org/smthrs
python3 evidence/collect_state.py gui hist.git orchestrator.json smthrs.json evidence/state.json

(cd gui/libsmithers && zig build && zig build test)   # Zig 0.15.2, libsqlite3 headers
mkdir work
python3 evidence/capture_session.py gui/libsmithers/zig-out/bin work evidence/session.json
```

Run `collect_state.py` before building. A later npm read will include newer
versions. The capture takes about 70 seconds. It keeps the daemon's HOME and
socket inside `work`; keep that path under about 90 characters, the Unix socket
limit.

The videos take most numbers from the two JSON files. These are typed in and
need editing by hand if they change: dates, "17 days", the 92 versions, the 28
commits and the test count of 216.

## Limits

- The macOS app was not built or run. It needs macOS and Xcode.
- The replay and crash results are from debug builds on Linux x86-64. Neither was
  measured on macOS or in a release build.
- `evidence/probe.diff` is a trial edit used to confirm both causes, not a proposed
  fix. With it, 36 of 36 replays matched and 5 of 5 daemons answered all 400
  pings (`evidence/session_patched.json`). Upstream tests were not rerun on it.
- GitHub stars, issues and pull request text could not be read from the sandbox.
