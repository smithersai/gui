# Smithers Studio page

Open [index.html](./index.html) in a current desktop or mobile browser. Keep the directory together. The page works directly from disk without an account, build step or server. It stores no data and loads nothing from other servers.

Every statement on the page describes [Studio](../studio/README.md) as it is on `main`. Update the page in the same change when a limit goes away or a command changes.

## Pictures

`studio-mac.webp` is the native GPUI review at 1120 by 720 points, captured at double resolution. Use the app’s own appearance in both site themes. The example pairs a running host with a scripted agent in a test repository. Check the work list and account labels for private information before replacing the file.

`review-light.webp` and `review-dark.webp` show the paired browser at 1280 by 1040 CSS pixels, also at double resolution. Capture both from the same review. The example expands under the pairing command.

If a window size changes, update the image dimensions in `index.html` and the checks in `check.mjs` together. Keep the screenshots free of overlays and edits.

## Browser checks

With the existing [web development tools](../web/README.md) and Playwright Chromium installed, run `node --test site/check.mjs` from the repository root. A standalone test environment can set `SITE_PLAYWRIGHT` to an absolute path to an existing Playwright installation and `SITE_CHROMIUM` to a compatible browser executable. These are test-only options.

The checks cover both themes, narrow and wide layouts, keyboard navigation, reduced motion, the native and browser images, and clipboard success and refusal. They check that the first request and project test disclosure work without JavaScript. They also distinguish the macOS 26 build guide from the macOS 27 commands and compare the commands with the Studio readme. They do not build Studio or use a pairing code. To update or revert, replace the static files together and reload.

## Shared assets

The [Smithers Paper assets](https://github.com/smithersai/smithers/tree/be5666d937d10ef18769a04bf662e7209609167d/packages/smithers/ui/design), [mark](https://github.com/smithersai/smithers/tree/be5666d937d10ef18769a04bf662e7209609167d/apps/sh/public) and [Geist fonts](https://github.com/smithersai/smithers/tree/be5666d937d10ef18769a04bf662e7209609167d/packages/ci/scripts/site/fonts) are pinned together. To refresh, copy `paper.css`, `product-menu.js`, `icon.svg` (as `mark.svg`), both WOFF2 files and their licenses into `paper/` at one revision. Keep local styles in `site.css`.

See the [Smithers MIT license](./paper/LICENSE) and [Geist Open Font License](./paper/OFL.txt).
