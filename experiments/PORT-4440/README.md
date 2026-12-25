# Contrast solved where the colours are known

`ui-styleguide` audits one palette ahead of time. A host that brings its own
colours, the way `docs/guides/override-a-token.md` shows, leaves that audit
behind. Here the browser does the audit's job on whatever colours it ends up
with, using relative colour syntax. No script runs in the page and no component
changes.

It runs beside the package and imports it unchanged.

## Use it

```ts
import { workflowUiStyles } from "@smthrs/ui-styleguide";
import { brandSheet } from "./src/brandSheet.ts";

const css = `${workflowUiStyles}\n${brandSheet({ brand: "var(--house-accent)" })}`;
```

Seeds are `bg`, `surface`, `text`, `brand`, `success`, `danger`, `warning` and
`info`. Each takes any CSS colour, or `{ light, dark }`. Leave one out and Paper's
value stands; bring a background and the neutrals follow it.

- `--contrast` on `:root` is the reader's target. It is 4.5 by default and never
  lower, and 7 when the system asks for more contrast.
- `<section data-brand style="--seed-brand: #ffd400">` gives a subtree its own brand.
  Add `data-theme` when it has its own mode, or use `data-palette` when it brings
  more seeds than the brand.
- A browser without relative colours skips the block and keeps Paper.

`src/staticPalette.ts` solves the same plan ahead of time, for hex values only.

## See it

```sh
npm install                            # in this directory; test-time tools only
node demo/build.ts /tmp/demo.html      # then open the file
```

The page shows the documented override and the live sheet side by side, with a
brand picker, a mode switch and a contrast slider.

## Check it

Needs Node 22.18 or later and a Chromium that Playwright can start.

```sh
node --test tests/*.test.ts            # about half a minute
node verify/exhaustive.ts              # all 16,777,216 brand colours, arithmetic only
node verify/sweep.ts brands 25         # rendered pixels, every audited pair, four looks
node verify/sweep.ts compare 7         # override, ahead-of-time and live, same brands
node verify/sweep.ts palettes          # whole host palettes through the documented bridge
node verify/sweep.ts controls 7        # broken sheets that must be caught
node verify/readers.ts                 # forced colours, keyboard focus, real text, axe-core
node verify/vision.ts                  # colour vision simulation, distance between roles
node verify/fidelity.ts                # how far a brand moves, and the least it could
node verify/consumer.ts ui.css         # the component library's own rules
node bench/recalc.ts                   # style cost, first frame and brand change
node bench/size.ts
```

`verify/gecko.ts` puts the same expressions through Stylo, the style crate Firefox
and Servo share, in its published Servo build. Compile the harness first with
`cargo build --release` in `verify/gecko`. It checks the parser and the arithmetic,
not Firefox itself.

## How it works

`src/plan.ts` says which token clears what. `src/reference.ts` holds the
arithmetic in ordinary numbers, and `src/cssSolver.ts` holds the same arithmetic as
CSS.

1. Surfaces are kept on the page's side of a line that leaves room for text.
2. The surface with the least room becomes the budget.
3. Every text colour moves toward black or white, in linear light, until it
   clears the target against that budget. A colour that clears it already stays.
4. A status colour is also solved against a 13% wash of itself, because badges
   and buttons put it there.

Text solved this way clears every surface, not only the pairs someone listed.
