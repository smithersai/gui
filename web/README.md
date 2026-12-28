# Smithers web clients

Run these commands from `web/` with Node 26.4 or later and Bun 1.4 or later. The workspace pins pnpm 12.30.1 in [package.json](package.json). Browser CI uses Node 26.15.1 and Bun 1.4.5. It starts with pnpm 11.25.0, which switches to the pinned version inside `web/`.

Install Chromium before running the tests. Both the styleguide's keyboard focus tests and workbench verification use it. On a fresh Linux system, use `playwright install --with-deps chromium` in the command below to install the required system libraries too.

```sh
pnpm --version  # expect 12.30.1
pnpm install --frozen-lockfile
pnpm --filter @smthrs/sh-browser exec playwright install chromium
pnpm -r run check
pnpm -r run build
pnpm -r run test
```

The terminal client in `apps/sh` builds to `dist/`. Its normal commands fetch and verify the host-owned hub client, protocol schemas and waitlist contract from the pinned SDK. The release-backed terminal, pairing and repository navigation specs and their mounted-fork fixture come from the same SDK. Smithers serves its same-origin HTTP and WebSocket routes. For development, run the service and set `SMITHERS_SH_API` to its origin when starting `pnpm --filter @smthrs/sh-browser dev`.

To run the terminal browser tests separately, set `SMITHERS_SH_SERVER` to the absolute path of Smithers’ `apps/sh/src/server/LocalServer.ts` in an installed checkout. Run `pnpm --filter @smthrs/sh-browser e2e` to launch the host’s temporary server.

The debugger in `apps/debugger` builds to `dist/ui/`. Its host serves those assets and handles script execution and the command API. The styleguide and CSS packages live under `packages/smithers/ui/`.

The workbench in `workbench/` owns the browser shell, routes, plugins, PWA, and browser tests. The component library, repository viewer, and terminal frame live in `packages/smithers/ui/`. Their build uses the Smithers SDK’s pinned pnpm lock, compiler patches, original private package roots and service fixtures. The build verifies the source archive against its SHA-256 before installing dependencies into a temporary directory. Set `SMITHERS_SDK_ARCHIVE` to reuse a downloaded archive offline. Workbench resolves relative paths from `web/` and forwards the absolute path to the terminal tests. For commands run directly in `apps/sh`, use an absolute path. A damaged temporary cache is downloaded again. A supplied archive with the wrong checksum is rejected without changing it.

To check the workbench overlay alone, use the first command below. It runs
without a Chromium installation or an SDK download. The [overlay tests](scripts/overlay-workbench.test.mjs)
verify that a missing SDK contract or a conflicting GUI file stops assembly.
They also check that an interrupted pack removes its temporary directory.

Update this guide when a [linked test](../.smithers/doc-tests.json) changes. [Smithers dependency checks](https://github.com/smithersai/action/blob/9ffe28243c293febcd2731bfdc5abe06d56b2dc0/docs/impact.md)

```sh
node --test scripts/overlay-workbench.test.mjs  # offline script and ownership tests
pnpm workbench build           # writes workbench/dist, including the service worker and version.json
pnpm workbench check           # browser and component typechecks
pnpm workbench lint            # frontend ESLint and Smithers ImportRules
pnpm workbench test-components # Bun component suites, including editor, DOM and terminal behavior
pnpm workbench test-host       # real terminal router, client, and Worker contracts
pnpm workbench verify          # check, test-components, test-host, build and pack-ui
```

Both `pnpm workbench build` and `pnpm workbench verify` enforce the [workbench frontend budget](bench/frontend.md) before packaging. To check an existing `workbench/dist/` again, run `node --experimental-vm-modules bench/frontend.mjs` from `web/`.

`pnpm workbench dev` starts Vite, mirrors edits from this checkout, and forwards `/api` and `/auth` to the local Smithers service when `SMITHERS_WORKBENCH_API` is set. `pnpm workbench test` and `pnpm workbench e2e` run the original integration suites and expect the Smithers Postgres, Electric and Worker services described in [the host documentation](https://github.com/smithersai/smithers/tree/f505a2a75688/apps/mvp). The host owns deployment and the same-origin API. Set `SMITHERS_BUILD` to name a deployment in `/version.json` or let the build use the GitHub or local jj revision.

The initial browser sources and service contracts came from [Smithers at b27d6b95153a](https://github.com/smithersai/smithers/tree/b27d6b95153a).

Hosted workbench builds record the release tag and the first twelve hex digits of the tracked `web/` tree in `/version.json`. This identifies the browser sources across pull request, main and tag builds. The browser archive normalizes file order, timestamps, owners and permissions.

Browser CI publishes `smithers-browser-assets`, containing a SHA-256 manifest and a tarball that preserves `apps/sh/dist`, `apps/debugger/dist/ui` and `workbench/dist`, including the Cloudflare `_headers` files.
A maintainer can publish that same archive as a GitHub release by tagging a commit on GUI `main` with a `web-*` tag under the repository’s existing tag permissions. Host builds pin the release and its expected SHA-256 before unpacking.

`workbench/dist/smithers-host-contract.json` records `schemaVersion: 1`, the immutable `sdkRevision`, and the `sandboxCommandMaxSeconds` embedded in the browser. Browser CI accepts the repository variable `SANDBOX_COMMAND_MAX_SECONDS`; the SDK selects and validates its default when unset. Hosts compare these fields against their API and command configuration before serving the release.

`workbench/host-owned.json` lists the source and plugin contracts shared with the Worker, database and infrastructure. The build takes those files from the SDK revision and rejects any overlapping GUI copy. All other browser source comes from the GUI tree.

The same release carries five npm-compatible tarballs for the private UI libraries. Their package names and exports are preserved. TypeScript and browser bundlers use the original source, and native Node ESM uses compiled JavaScript. Install the release archives together as direct dependencies, using the URLs from the same release. Each archive declares the exact versions of its private sibling peers. A consumer of just the styleguide can install that single archive. `pnpm workbench pack-ui` keeps pnpm’s package contents and compresses them with the pinned portable gzip implementation. It creates each tarball twice and checks byte identity, then writes `library-assets/smthrs-ui-libraries.sha256` for consumer verification. Set the next tag in `library-release.json` before cutting a release.
