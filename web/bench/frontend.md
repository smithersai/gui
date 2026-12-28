# Workbench frontend budget

From `web/`, run `pnpm workbench build` with the [browser client prerequisites](../README.md).
The build checks `workbench/dist/` after Vite finishes. Browser CI runs the same
check during `pnpm workbench verify` before it packages any release artifacts.
To recheck existing output, run `node --experimental-vm-modules bench/frontend.mjs`.

| Metric | Baseline on Node 26.15.1 | Limit |
| --- | ---: | ---: |
| Raw bytes | 33,544,231 | 36,228,096 |
| Gzip bytes | 8,835,430 | 9,542,400 |
| Median JavaScript compile CPU (ms) | 949.664 | 3,324 |

The baseline includes 695 files, of which 660 are JavaScript. The totals include
JS, MJS, CSS, HTML and WebAssembly, including lazy chunks and workers. Each file
is compressed separately at gzip level 6. Images, fonts, source maps and external
requests are excluded. The output lists the five largest compressed files.

V8 parses each JS and MJS file as an unlinked module without executing it.
After one warmup, the median of five rounds measures process CPU time with
distinct source strings. This excludes file reads and compression. Measure
page load and interaction separately in a browser.

The byte limits allow 8% growth, rounded up to 512 raw or 256 gzip bytes.
The CPU limit is 3.5 times the baseline rounded up to a whole millisecond.
A missing application entry, invalid JavaScript or any overage fails the build.
Inspect the largest files and repeat a clean build before changing a limit.
Include both measurements and the reason for the change in review.

Run `node --test scripts/overlay-workbench.test.mjs` to exercise the build
offline with a miniature SDK and deliberately tight limits.
