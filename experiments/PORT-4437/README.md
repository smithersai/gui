# PORT-4437: open any file at once, and find, copy and hear all of it

**Decision: EXPERIMENT.** Pilot this view for files over 50 KB behind a flag. Keep `CodeFileView` for the rest.

`CodeFileView` puts one element per token in the page, so a 384 KB file is 108,000 elements and the page freezes
while they arrive. The usual cure, a windowed list, is fast but keeps only the visible lines, so Ctrl+F, select all
and a screen reader lose the rest of the file. The Lens view keeps the whole file in the page as plain rows, lets the
browser skip rows off screen (`content-visibility`), and paints colour over the text with the CSS Custom Highlight
API instead of adding elements. A worker colours only what is near the screen.

## Results

Chromium 159, a shared Linux container, `PackageRunner.ts` (384 KB, 7,731 lines, a real file from smithers). Medians;
5 runs at full speed, 3 at 4x CPU slowdown, one view after another at a load average of 1.1 to 1.6. The worker starts
cold in every run.

| | current | `content-visibility` added | pierre's `Virtualizer` | Lens |
|---|---|---|---|---|
| coloured | 3,097 ms | 2,774 ms | 1,273 ms | **318 ms** |
| longest main-thread task | 790 ms | 447 ms | 95 ms | **none over 50 ms** |
| lines the browser finds, of 40 | 40 | 40 | 2 | 40 |
| text in the accessibility tree | all | 1.5% | 2.1% | all, after 860 ms |
| select all and copy | exact | exact | a part | exact |
| arrow key to the next symbol | 149 ms | not wired | not wired | 22 ms |
| coloured, 4x slowdown | 11,460 ms | not run | 2,235 ms | **464 ms** |
| longest task, 4x slowdown | 4,229 ms | not run | 495 ms | 123 ms |
| arrow key, 4x slowdown | 1,164 ms | not wired | not wired | 35 ms |

A repeat from a clean checkout, 3 runs with the views interleaved while the load rose from 1.1 to 7.5, was about twice
as slow for all and kept the order: coloured in 6,287 ms (current), 3,248 ms (`Virtualizer`) and 649 ms (Lens). Lens had
tasks of up to 122 ms there, so "none over 50 ms" holds only on a quiet machine.

`content-visibility` and `Virtualizer` are the best improvements found inside the current stack. Neither closes the
gap: the first still builds every token, and the second loses the text off screen. The copy of this package in
smithers (4610240e, pierre 1.7.3) opens the same file in 3,485 ms with a 1,210 ms task. The slow arrow key can be
fixed in the current view alone, by indexing the symbols once.

By file, full speed, 3 runs, coloured / longest task:

| file | current | Lens |
|---|---|---|
| `RepoView.tsx`, 21 KB | 443 ms / none | 274 ms / none |
| `chatApi.ts`, 100 KB | 1,611 / 260 ms | 170 ms / none |
| `SmithersModels.swift`, 176 KB | 1,659 / 562 ms | 195 ms / none |
| `pnpm-lock.yaml`, 1.4 MB | 11,307 / 3,754 ms | 138 / 140 ms |
| `CHANGELOG.md`, 4.9 MB | not run | 153 / 77 ms |
| `vibelang.vibe`, one line of 3.2 MB | not run | plain text, 40 ms / none |

In the browser's own find bar, `yield` in `PackageRunner.ts` counts 468 in the current view and in Lens, which is
what the file holds, and 13 in the windowed view.

## What would change the decision

- **SWITCH** if, in current Chrome, Firefox and Safari, every file up to 512 KiB is coloured within 1 s at 4x slowdown
  with no task over 200 ms, the tests here pass, and the missing features below are built or given up on purpose.
- **STAY** if any release of pierre's `File` does the same on `bench/run.mjs` with `find` 40/40, `heard` 1 and
  `copied` true.

## Limits

- **Few files need it.** In smithers 815 of 21,819 text files are over 50 KB, and 293 over 100 KB.
- **No italics or bold.** The highlight API paints colour, background and underline only. Night Owl Light uses italics.
- **Only Chromium is tested.** Without the highlight API a file reads in one colour.
- **Chromium leaves skipped rows out of the accessibility tree.** So after the text is in, the view lays out every row in
  idle time. That takes 0.9 s for 384 KB (5.6 s at 4x slowdown), 7.7 s for 4.9 MB and 14 s for the 1.4 MB lockfile,
  in tasks of up to 149 ms. Until then a screen reader has only the lines laid out so far.
- After a jump, the first colours are a guess (96% to 100% of characters right on three files, `bench/guess.ts`). The
  exact ones follow: 1.1 to 1.4 s after opening `PackageRunner.ts` at line 7,000, in 7 runs outside the benchmark.
- A line over 8,192 characters is cut into rows, and a match that crosses a cut is not found. Cuts fall between words
  where there is a break within 256 characters.
- Missing next to `CodeFileView`: annotations under lines, hover cards, Ctrl-click, gutter marks and VibeLang colours.
- `RepoApi` refuses files over 512 KiB, so the largest ones also need that limit raised.
- Diffs are out of scope.

## Run it

Everything runs in a throwaway workspace, because `@smthrs/ui` needs `@smthrs/views` from smithers. Needs Node 22,
pnpm, `playwright` where Node can resolve it, and Bun for `bench/guess.ts`.

```sh
node experiments/PORT-4437/scripts/lab.mjs --gui . --smithers smithers-<sha>.tar.gz --out /tmp/port-4437
cd /tmp/port-4437/experiment
node scripts/serve.mjs 4437    # the demo: pick a file and a view, then press Ctrl+F
node --test test/*.test.mjs
node bench/run.mjs --runs 5
node bench/run.mjs --runs 3 --cpu 4 --views lens,windowed,current
node bench/run.mjs --runs 3 --open-only --views current,lens --files RepoView.tsx,chatApi.ts,SmithersModels.swift,pnpm-lock.yaml
bun bench/guess.ts dist/fixtures/PackageRunner.ts
# The real find bar; needs Xvfb, ImageMagick and python-xlib.
xvfb-run -a -s "-screen 0 1280x900x24" node bench/findbar.mjs lens PackageRunner.ts yield /tmp/find.png
```

`src/text.ts` is the file as rows, `src/tokenizer.worker.ts` the colours, `src/lens.ts` the view and
`src/LensFileView.tsx` its React wrapper.
