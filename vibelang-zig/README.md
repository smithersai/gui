# VibeLang Zig pilot for gui

The [manifest](../vibelang-zig.json) describes 9 regions on [the baseline](https://github.com/smithersai/gui/tree/43e8b0a7b4126e574060d22641f13148953146a1). Each declaration expands into the existing Zig at the specified lines. This is an opt-in experiment. The ordinary build still uses the tracked Zig directly.

## Reproduce

Use Python 3.9+ and a checkout of [VibeLang Zig at 41eb0f7f](https://github.com/smithersai/vibelang-zig/tree/41eb0f7f1dfc2427eae6dc1be5583203c5cd0396). Access to the toolkit is required. Set `KIT` to that checkout and run these commands at the root of this project.

```sh
export PYTHONPATH="$KIT"
python3 -m vibelang_zig check vibelang-zig.json
python3 -m vibelang_zig recover vibelang-zig.json
python3 -m vibelang_zig render vibelang-zig.json libsmithers/src/commands/slash.zig | cmp - libsmithers/src/commands/slash.zig
(cd "$KIT" && npm ci --ignore-scripts)
python3 -m vibelang_zig measure vibelang-zig.json | node "$KIT/count.cjs"
```

## Evidence

- `libsmithers/src/commands/slash.zig` passed Zig 0.17.1 `ast-check`.

Both forward and reverse passes reproduced the sampled code byte for byte. A repeat pass gave the same declarations. The checks cover syntax and generation. Run the normal project tests before switching a build to generated code.

| o200k_base tokens | Raw | Without source comments |
| --- | ---: | ---: |
| Original regions | 875 | 875 |
| Unique declaration files | 308 | 308 |
| Project manifest | 781 | 781 |

The authored input including the manifest uses **214 more tokens**. Counts use js-tiktoken 1.0.21. They exclude these notes, tooling, prompts and generated output. Checking both representations into this branch increases repository size.

## Checks and next test

- Forms with uniqueness checks — category, label, rank, command.
- Reference checks — label.category→category, rank.category→category, command.category→category.

Check every alias against the actual command ranking. Enforce unique normalized names and aliases across categories.

To roll back the experiment, remove `vibelang-zig.json` and this pilot directory. No project build changes are needed.
