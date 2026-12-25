# PORT-4439: exact stylesheets for `@smthrs/ui-css`

**Decision: STAY.** Keep the sheet as exported strings. The package's own fragments, already exported, give pages the
same speed as a purpose-built alternative.

## The question

`@smthrs/ui-css` is one 271 KB string (34 KB gzip). A page of real components matches 1.3% to 7.2% of it, and every
page carries all of it. Could styles instead arrive with the markup, holding only the rules it can match?

`src/exact.ts` does that. It compiles the sheet once, reads the class names out of any HTML, and returns the matching
rules in source order, with hover, focus, media and container rules intact, plus a CSP hash for the result.

## What was compared

- **Today**: theme and whole sheet inline, as `<SmithersUiStyles withTheme />` renders it.
- **Current stack at its best**: a linked, content-hashed file, or the exported fragments of the components in use.
- **Exact**: only the rules the markup can match.

Chromium, 15 samples each (25 for mounting), variants interleaved, 1-minute load average 0.9 to 1.7 on 4 cores. Medians,
with quartiles in brackets.

| What the person waits for | Today | Current stack at its best | Exact |
| --- | --- | --- | --- |
| First paint of a server-rendered report, slow 4G, CPU 4x slower | 448 ms (440 to 460) | 260 ms (260 to 272) | 260 ms (252 to 268) |
| Eight framed views drawn, CPU 4x slower | 710 ms (684 to 761) | 286 ms (269 to 319) | 274 ms (254 to 304) |
| One framed view, CPU 4x slower | 141 ms (127 to 150) | 75 ms (67 to 95) | 76 ms (68 to 96) |
| Eight framed views, full speed | 137 ms (130 to 145) | 62 ms (61 to 65) | 59 ms (55 to 64) |
| 20 cards mounted at once, CPU 4x slower | 135 ms (130 to 148) | 68 ms (64 to 88) | 68 ms (63 to 74) |
| 500 cards mounted at once, CPU 4x slower | 441 ms (411 to 498) | 344 ms (326 to 393) | 415 ms (333 to 451) |

The best column is fragments for paint and frames, and a linked file for mounting. A linked file paints at 588 ms on a
first visit and 216 ms once cached. In the mounting rows, the two right-hand columns read the sheet before the mount
starts, so part of that gain is work moved earlier, not saved.

The frames are a model of `GeneratedView`, not the component: the same kind of sandboxed `srcdoc` around the same markup,
without its bridge, sanitizer and runtime. Read the differences between columns, not the totals.

## Looks the same

`equivalence.mjs` compares every computed property of every element and its pseudo-elements, on a short report, a
conversation, a page of many families and eight views. Each is checked plain, on a phone, in dark, in forced hover, active
and focus states, under forced colours, with reduced motion, and with conflicting host styles. There were no differences,
and four deliberately broken sheets were all caught.

## Hosting

- Following the guide in a client-rendered page leaves **two live sheets** (1,920 and 1,996 rules). The first component's
  insertion effect runs before React attaches the rendered `<style>`, so it injects its own. The styling guide says a
  rendered sheet silences the injector. Without the duplicate, 20 cards mount in 111 ms instead of 135 ms and 500 in
  406 ms instead of 441 ms, on the 4x slower CPU: tidier, but nothing a person would notice.
- Under `style-src 'self'` the documented page is unstyled. The current sheet works there when linked beside an empty
  `<style data-smithers-ui>`, or when the policy carries its hash.
- The exact sheet needs the class list in advance. One listed by hand, with two mistakes, rendered wrongly.

## Worth doing on the current stack

1. Give `GeneratedView` a default sheet of the fragments its component subset uses. A view may name any `sui-*` class, so
   decide first whether classes outside that subset should keep working.
2. Make the injector stand down when the same render carries `<SmithersUiStyles />`.
3. Bring over the focus rules from the `smithersai/smithers` copy. Here, under forced colours, keyboard focus on a
   clickable card or directory link changes no pixel; there it shows.
4. In both copies the "high" approval risk label has 4.24:1 contrast in the light theme, below the 4.5:1 minimum.

## What would change the decision

The exact sheet beating the best current-stack column by 100 ms or more at the median, on a 4x slower CPU, with separate
quartile ranges and no computed-style differences, on a page people use. The threshold was set before any timing.

## Run it

From this directory, with Playwright's Chromium, Bun, and `react`, `react-dom`, `radix-ui`, `class-variance-authority` and
`esbuild` installed in some directory:

```sh
export PORT4439_DEPS=/path/to/that/directory PORT4439_BUILD=/path/to/an/empty/directory
bun test test
node bench/sizes.mjs                 # bytes and the share of the sheet each page matches
node bench/equivalence.mjs short     # or: null, conversation, families, view, controls
node bench/hosting.mjs checks        # sheet count and strict policies
node bench/first-paint.mjs 15
node bench/frames.mjs 15 8 4         # samples, frames, CPU slowdown
node bench/hosting.mjs mount 25 500  # samples, cards
node bench/accessibility.mjs
node bench/demo.mjs                  # writes the same report three ways, to open side by side
```

`PORT4439_UI` points at another copy of `packages/smithers/ui`; it defaults to this repository's.
