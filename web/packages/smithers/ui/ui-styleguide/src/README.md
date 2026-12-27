# @smthrs/ui-styleguide — src

Shipped-as-source `.ts` modules: the package's export map points straight at
`src/index.ts` (no build step, no dependencies). Every relative specifier here
carries its `.ts` extension, because `.smithers/flows/review` loads this package under
Node ESM, where an extensionless specifier does not resolve.

See the package documentation for the following contracts.

- [`../docs/api.md`](../docs/api.md) — the exports and their input contracts.
- [`../docs/theming.md`](../docs/theming.md) — Paper light and dark selection.
- [`../docs/concepts/contrast-budget.md`](../docs/concepts/contrast-budget.md) — the WCAG AA audit.
- [`../README.md`](../README.md) — what the package is and how to run it.

`scripts/generate-theme-registry.ts` generates `src/themes/paper.ts` from
the package's Paper tokens and pinned syntax themes. Follow the
[regeneration instructions](../README.md#test-failures) when editing the inputs.
