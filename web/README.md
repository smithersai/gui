# Smithers web clients

Use Node 26.4 or later, pnpm 11.25.0, and Bun 1.4 or later. Run these commands from this directory.

```sh
pnpm install --frozen-lockfile
pnpm -r run check
pnpm -r run build
pnpm -r run test
```

The terminal client in `apps/sh` builds to `dist/`. Smithers serves its same-origin HTTP and WebSocket routes. For development, run the service and set `SMITHERS_SH_API` to its origin when starting `pnpm --filter @smthrs/sh-browser dev`. For browser tests, install Chromium with `pnpm --filter @smthrs/sh-browser exec playwright install chromium`, set `SMITHERS_SH_SERVER` to the absolute path of Smithers’ `apps/sh/src/server/LocalServer.ts` in an installed checkout, and run `pnpm --filter @smthrs/sh-browser e2e`.

The debugger in `apps/debugger` builds to `dist/ui/`. Its host serves those assets and handles script execution and the command API. The styleguide and CSS packages live under `packages/smithers/ui/`.

The initial browser sources and service contracts came from [Smithers at b27d6b95153a](https://github.com/smithersai/smithers/tree/b27d6b95153a).
