# Smithers voice workspace preview

Open [index.html](./index.html) in a current desktop or mobile browser. Keep the directory together. The page works directly from disk without an account, build step or server.

1. Select **Play example** to hear a short request about comment order. The same words appear above the player. If audio fails, check that `request.mp3` is beside `index.html` and try again.
2. Read the proposed change to `comments.ts` and the new assertion in `comments.test.ts`.
3. Select **Run test**. The example sorts two comments in memory and checks which appears first. Before the change, 09:10 appears first and the assertion fails. After the change, 09:45 appears first and it passes. **Show diff** returns to the code.

The workspace is in development. The voice and agent assignments in the example are illustrative. Playback uses a bundled synthetic recording. The example never opens the microphone, contacts a model, or writes to a project. With JavaScript disabled, the page still shows the transcript, native player, diff and project links.

## Browser checks

With the existing [web development tools](../web/README.md) and Playwright Chromium installed, run `node --test site/check.mjs` from the repository root. A standalone test environment can set `SITE_PLAYWRIGHT` to an absolute path to an existing Playwright installation and `SITE_CHROMIUM` to a compatible browser executable. These are test-only options.

The checks exercise both themes, phone and desktop layouts, keyboard navigation, actual audio playback, reduced motion, missing audio, the test and its return path, and a visit without JavaScript. The page is separate from the web client build. It stores no user data. To update or revert, replace the static files together and reload.

## Shared assets

The [Smithers Paper assets](https://github.com/smithersai/smithers/tree/be5666d937d10ef18769a04bf662e7209609167d/packages/smithers/ui/design), [mark and agent artwork](https://github.com/smithersai/smithers/tree/be5666d937d10ef18769a04bf662e7209609167d/apps/sh/public) and [Geist fonts](https://github.com/smithersai/smithers/tree/be5666d937d10ef18769a04bf662e7209609167d/packages/ci/scripts/site/fonts) are pinned together. To refresh, copy `paper.css`, `product-menu.js`, `agent-desk.svg`, `icon.svg` (as `mark.svg`), both WOFF2 files and their licenses into `paper/` at one revision. Keep local styles in `site.css`.

See the [Smithers MIT license](./paper/LICENSE) and [Geist Open Font License](./paper/OFL.txt).
