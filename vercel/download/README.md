# download.smithers.sh

Tiny Vercel project that 302-redirects `download.smithers.sh/*` to the R2
release bucket (`pub-969210e77f5749a6999183cefd8ac46b.r2.dev`).

`smithers.sh` is on Vercel team `evmts`; this lives as a separate Vercel
project so the docs site (Mintlify) stays untouched.

## Deploy

```bash
bun scripts/deploy-download-redirect.ts
```

The release pipeline (`alchemy.run.ts`) calls this automatically, so the
redirect stays in sync with `vercel.json` on every `bun release`.

## Release checks and recovery

Both `bun run release` and `bun run release:upload-only` require a nonempty
`build/SmithersGUI.dmg` and `scripts/deploy-download-redirect.ts` before
provisioning R2. Upload-only reuses the existing DMG and still refreshes the
redirect. The signing prerequisites still apply. To omit a stage deliberately,
pass `--no-upload` for R2 object writes or `--no-vercel` for the redirect.
These flags leave Alchemy bucket management enabled.

A missing input or failed redirect now exits nonzero. Look for the last
confirmed stage before retrying.

- **Preflight failed.** Rebuild the signed DMG or restore the tracked script.
  The file check only verifies that the input is a nonempty regular file.
- **R2 upload failed.** Inspect both `SmithersGUI.dmg` and
  `releases/<RELEASE_VERSION>/SmithersGUI.dmg` in `smithers-gui-releases`.
  The version defaults to `latest`. A count of `1/2` means the current object
  was written and the versioned write remains unconfirmed. Check any reported
  HTTP status and R2 write permissions. Verify the intended DMG and version
  before repeating upload-only.
- **Vercel redirect failed.** If R2 logged `2/2`, both writes already succeeded.
  Check the helper exit status or signal, Vercel CLI access, the tracked
  `vercel/download/vercel.json` and the local `vercel/download/.vercel/project.json`
  link to `smithers-download`. Once corrected, use the deploy command above to
  refresh only the redirect. The release wrapper suppresses raw helper output
  and provider error bodies. Keep direct CLI logs private.

Once both stages succeed, verify that the public download resolves to the
expected R2 object and matches the signed DMG. A successful helper exit alone
does not verify the public endpoint.

## Offline regression check

From the repository root, run `bun test ./scripts/release.test.ts` with Bun
1.4.5 (the CI version). The suite stages the release entry point in temporary
directories with synthetic signing identities, storage and redirect helpers.
It requires no installs, credentials or deployment. Expect all cases to pass,
including the simulated failures.
