# Surfaces, version 1

A Surface arranges the Studio window. Its layout places Studio's own parts, such as the conversation, the request, the editor and the terminal, beside views of its own. Its views are drawn natively by Studio. Its buttons, keys, commands, slot entries and timers run bindings: local reducers, typed Studio actions and declared flows. Its state belongs to the Surface and stays on this Mac.

Studio's own coding layout is the Surface `studio.coding` ([`surfaces/studio.coding`](surfaces/studio.coding/surface.json)). It is compiled into the app, needs no grant and is always the last fallback. Four examples ship with Studio and can be previewed and installed from **Layout** in the title row: a release board, tic-tac-toe, a focus gauge and a bug intake form ([`surfaces/`](surfaces/)).

Surfaces are separate from the installed views of [APPS.md](APPS.md) and from My view. Both keep their contracts unchanged.

## What ships in this version

| Piece | Where |
|---|---|
| `studio.coding`, Studio's own layout as a Surface | Compiled into the app from [`surfaces/studio.coding`](surfaces/studio.coding/surface.json) |
| Four examples | [`release-board`](surfaces/release-board), [`tic-tac-toe`](surfaces/tic-tac-toe), [`focus-gauge`](surfaces/focus-gauge) and [`intake-form`](surfaces/intake-form), compiled in and installable from **Layout** |
| Manifests, layouts, views, slots, commands and local reducers | `crates/ui/src/surface`, pure Rust that also builds for `wasm32` |
| Install, grants, defaults, drafts, private state and the link to the runner | `crates/app/src/surfaces.rs` |
| The runner of declared flows | `host/surfaces/runner.ts`, which the app starts as `main.js surfaces` from the host that it carries |

Not in this version:

- The paired browser does not show Surfaces. The host wire and the browser client are unchanged.
- A flow is a declaration. A bundle cannot carry TypeScript or any other code, so installing one never means trusting a program. The runner is Studio's own code.
- There is no grant for the network or a model.

## Try every path

Open the Mac app with a repository set up.

1. Choose **Layout** in the title row. Under **Examples**, choose **Preview** on Release board. It draws with no grants. **Test checkout** on a card says that the flow is not granted in Preview, and nothing is saved.
2. Choose **Install…**. The sheet shows the full hash, the grant `terminal.run` and the one command that its flow can ask for, `bun test`. Choose **Install**.
3. Choose **Default for** your repository on Release board. The window shows the board, the conversation and the terminal side by side on a wide window and as tabs on a narrow one. The header gains a small local checklist gauge, or **More** (⋯) when the title line has no room for it. Open work gains the gauge with its history above the request, and the request gains **Draft notes**, which only adds words to the request. The board wraps its lanes and stacks them with full-width cards when it is narrow, and **Reset board** moves every card back to To do.
4. On the first card, **Test local checkout**, choose **Test checkout**, or press ⌘⇧R. The card moves to Running at once and Studio asks **Run a command?** with `bun test` and the step "Test the local checkout, not the proposal". Choose **Decline**. The card moves to Needs work with "You declined the command."
5. Choose **Test checkout** again and then **Run in terminal**. The command runs in a native terminal tab in the repository's checkout on this Mac. When it exits, the card moves to Done with "Local checkout passed", the terminal and its exit code, or to Needs work with the exit code.
6. Open the command palette with ⇧⌘P and choose **Reset to Studio layout**, or hold ⌥ while Studio opens. Studio's own layout returns in this window until you choose **Leave safe layout** in its banner or the palette.

The release board tests only that local checkout. A task's proposal has its own checkout, so a passing card says nothing about the proposal, and every count on the board is of the local checklist.

Tic-tac-toe, the focus gauge and the intake form use only local reducers and Studio's own actions, so they never ask for a grant. They work the same in Preview, except that a preview never adds the intake form's report to your request.

## Write a Surface

1. Copy [`surfaces/focus-gauge`](surfaces/focus-gauge) into `.smithers/surfaces/<name>/` of a repository that Studio knows. An agent can do the same. Give it an `id` of its own, with at least 2 characters and not starting with `studio`.
2. Open **Layout**. The folder appears under **Drafts in** the repository. Choose **Preview**. Every problem is listed with its file and pointer, and the preview draws only when there is none.
3. In the preview banner, choose **Develop from folder…** and then **Install and develop from folder**. **Install…** installs the draft as it is and does not watch it. Each save in the folder is applied within about a second. A save with a problem keeps the last good version and lists the problem.
4. To run a command, add `flows/<id>.json` with a `terminal.run` step, add `"terminal.run"` to `grants` and end a binding with `{"do": "flow.<id>", "input": {…}}`. A new grant opens the install sheet again.
5. Choose **Stop developing** when you are done. The layout stays installed as it was last applied.

The rest of this file is the reference for every field.

## What a Surface can and cannot do

- It is data. Studio never imports, evaluates or runs a file of a bundle. A bundle with a `.ts`, `.js` or other code file is refused.
- It cannot use the network or a model. There is no grant for either.
- Its grants are `task.read`, `files.read` and `terminal.run`, as listed in the manifest. A person approves them for the bundle's exact hash when installing. Any change of the files is a new hash and a new review, except while the person develops from a folder and the grants stay the same.
- A `terminal.run` step names a literal program and literal arguments, at most 16 words. The program is a plain name of up to 64 letters, digits, `.`, `_`, `+` or `-`, never a path and never starting with `-`, so `./script` is refused before anyone is asked. Each run shows the command and waits for the person. Only **Run in terminal** starts it, in a native terminal tab in the checkout of the repository where the flow started, whatever is open when the question arrives. A flow that started without a repository cannot run a command, and nothing falls back to another folder. Going back from the sheet declines it. Another sheet that covers it only puts the question back in line.
- The command finds the same tools as the person's own terminal tabs. Their login shell reads the same startup files in a separate process in the checkout and reports only PATH, so it finds tools that `.zshrc` puts there. A login shell that does not read `-c` like sh, such as fish, is replaced by zsh for this. Studio then starts the program itself, directly in the checkout, so no startup file runs in its process, changes its folder or reads its words. Only absolute PATH folders count, so a file of the checkout never stands in for a tool. A program that is not an executable file on that PATH never starts. A tab that closes while its PATH is still being found stops the search, and its program never starts afterwards. A command that cannot start, or whose tab closes first, fails its step even with `allowFailure`.
- A `files.read` step names a literal path inside the repository checkout. Links that leave the checkout are refused.
- Studio's actions for a Surface are the same typed methods that a person uses: open a file, mention a file, stash the prompt, review changes, open the terminal, focus a part, switch the Surface and add text to the request. Adding text never sends it. Mentioning opens the file in Studio's file view, where the person picks a line and chooses **Insert reference**. A Surface never writes a reference into the request itself.
- The title row with its traffic lights, the command palette, **Layout** and **Reset to Studio layout** are reserved. No layout can hide or rebind them. Studio's own shortcuts cannot be taken.
- An agent can write a draft into `.smithers/surfaces/<name>/` of a repository. Studio lists the folder name and reads nothing until the person chooses Preview. Only the person can install it.
- State, grants and defaults live in the app's private folder. Nothing is synced, sent to the host wire or shown to the paired browser.

## A bundle

```
surface.json            the manifest
views/<id>.json         views
flows/<id>.json         declared flows
README.md               optional, never read by Studio
```

At most 64 files and 1 MiB. Ids are 1 to 40 lowercase letters, digits or hyphens, starting with a letter. A Surface id has at least 2 characters and cannot start with `studio`. The hash of a bundle is sha256 over its files sorted by path, each as `file <JSON path> <byte length>\0` followed by the bytes.

Every problem is reported with its file and a JSON pointer, for example `views/board.json /root/children/2/type`. A bundle with a problem cannot be previewed or installed. A developed folder with a problem keeps its last good version in use.

### Limits

A view has at most 256 KiB, 4,000 elements and 32 levels of nesting. A view over a limit stays listed and draws an error tile. Drawing data spends the same budget of 4,000 elements per view. Expressions spend fuel (50,000 per binding or drawing), so a loop ends with an error instead of a stall. Text that `$concat` or `$join` builds is at most 64 KiB and pays fuel for its bytes, as do the keys of every object that an expression copies. State is at most 256 KiB and 64 levels of lists and objects, so its saved file always reads back.

## The manifest

```json
{
  "surface": 1,
  "id": "release-board",
  "version": "1.0.0",
  "title": "Release board",
  "description": "…",
  "instance": "repo",
  "grants": ["terminal.run"],
  "state": { "schemaVersion": 1, "schema": { … }, "initial": { … } },
  "migrate": [ … ],
  "layouts": { "compact": { … }, "regular": { … }, "wide": { … } },
  "slots": [ … ],
  "commands": [ … ],
  "onTask": [ … ],
  "lists": [ … ],
  "captures": [ … ],
  "sequences": [ … ]
}
```

`lists`, `captures` and `sequences` are optional. They belong to the [Working Set](#working-set).

| Field | Meaning |
|---|---|
| `instance` | `repo` (default), `task` or `global`. One state per repository, per task or for everything. Without a repository or task it is the state of new work |
| `state.schema` | The schema subset below. Every committed state must fit it |
| `state.initial` | The first state. It must fit the schema |
| `migrate` | `local.*` steps that run when saved state has an older `schemaVersion`. `$event` is `{from, to}`. If they fail or the result does not fit, the old version stays in use |
| `onTask` | Steps that run when the open task changes its revision or phase. Needs `task.read` |

### Schema subset

`type` (string or list), `title`, `description`, `default`, `enum`, `properties`, `required`, `additionalProperties` (only `false` closes an object), `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum` and `format` (a hint). Nesting is at most 16 levels.

## Layouts

A layout has `chrome` and a `root`. The width class picks the layout: `compact` from 390, `regular` from 720 and `wide` from 1280 points. A missing class uses the nearest smaller one, then the nearest larger one. Every layout is solved down to the minimum window of 390 by 544.

| Chrome | Meaning |
|---|---|
| `sidebar` | Studio's work list, 236 wide, shown from a 940-wide window unless the person hides it with ⌘B |
| `header` | Studio's header. Without it the reserved title row keeps the drag area and Layout |
| `rail` | A 48-wide strip of the `rail` slot's entries, below the title row |

Nodes have a `kind` and may have `title`, `size`, `min`, `max` and `when`. A `part`, `view` or `slot` may also have `"summonable": true`, which lets the person float it above the page. See [Working Set](#working-set).

| Kind | Fields |
|---|---|
| `split` | `axis` (`row` or `column`) and `children`. A child without a size takes an equal share |
| `stack` | `axis` and `children`. A child without a size keeps its natural size |
| `tabs` | `children`, each with a `title`. One child shows at a time |
| `overlay` | `base`, `layer`, `anchor` (`top-left`, `top-right`, `bottom-left`, `bottom-right`, `center`), `width` and `height` |
| `part` | `part` and `props`. Parts are `conversation`, `composer`, `editor`, `terminal`, `changesReview`, `sidebar` and `myView` |
| `view` | `view`, the id of a view |
| `slot` | `slot`, either `beside` or `rail` |

`size` is `"auto"`, `{"px": n}`, `{"fr": n}`, `{"vh": n}` or `{"vw": n}` (percent of the window). `when` holds `minWidth`, `maxWidth`, `minHeight`, `task` (true or false) and `route` (`new`, `thread`, `files`, `changes`, `evidence`, `activity`, `personal`, `apps` or `output`).

Part props: `conversation` takes `composer` (`dock`, the default, or `none` when the layout places the `composer` part itself). `terminal` takes `height`, the percent of the window height when it is sized `auto`. `editor` takes `path`. A native part appears once. A second placement says where it is.

`studio.coding` is a column split of the conversation and an `auto` terminal in every class. Its part rectangles match the fixed layout that Studio drew before Surfaces at 390, 720 and 1280 wide and 544 and 900 high. The tests of `crates/ui/src/surface` and `crates/ui/src/surface_tests.rs` prove this.

## Slots, commands and keys

```json
{ "slot": "header", "id": "readiness", "order": 850, "view": "status" }
{ "slot": "composer", "id": "ship", "order": 250, "label": "Draft notes", "icon": "file", "on": [ … ] }
{ "replace": "part:changesReview", "view": "review", "fallback": "builtin" }
{ "id": "run-checks", "title": "Release: test local checkout", "key": "cmd-shift-r", "when": { "mounted": "view:board" }, "on": [ … ] }
```

Slots are `rail`, `header`, `composer`, `run` (inside the conversation), `settings` (in Layout), `palette` and `beside`. An entry shows a view or a button. Built-in items use multiples of 100, an entry with the same order comes after the built-in item, and equal entries sort by id.

| Slot | Built-in items |
|---|---|
| `header` | `switcher` 800, `models` 900, `state` 1000 |
| `composer` | `mic` 100, `speaker` 200, `chatgpt` 300, `submit` 900. Entries from 800 sit beside Send |

A header entry is at most 180 points wide in the title line, and Studio clips what is wider inside it. Studio's own controls keep their room first: the sidebar, work and file buttons, the repository and branch, the terminal, **Layout**, Models and the state of the work. Entries take only what is left, in their order. Those without room, and every entry of a window narrower than 646 points, move to **More** (⋯). More sits right before **Layout**, or beside the repository in the second line of a narrow header. It opens them at their full width in a row under the header and says how many it holds. Keep header views small, such as one gauge or one number, and place longer views in `run` or `beside`.

A replacement swaps a part for a view and needs `"fallback": "builtin"`. Studio draws its own part whenever the view is missing or broken. Only the manifest can replace a part.

A `when` of `{"mounted": "view:<id>"}` keeps an entry, a command or a key only while that view is drawn. A view's own `slots` and `commands` behave the same way, so a view's entry that names another view exists only while both are drawn. An entry is named by its slot and id, and a click runs exactly that entry. A command id names one command in a file. When a view repeats the id of a command that the manifest or an earlier view has, the first one is kept and Layout says so. A key is a chord such as `cmd-shift-r`, `ctrl-alt-j` or `f5`. It needs ⌘, Ctrl or ⌥ unless it is a function key, and `cmd` means Ctrl off a Mac, so `cmd-j` and `ctrl-j` are one press. A key is one visible character or a named key, and a space is written `space`. A chord that Studio reserves or that another command already has is refused, and Layout lists the refusal. The Working Set keys of `studio.coding`, such as ⌥⌘F and F2, are Studio's too. Another Surface can bind one only to the same verb.

## Views

```json
{ "view": 1, "id": "board", "title": "Board", "root": { "type": "stack", "children": [ … ] }, "slots": [ … ], "commands": [ … ] }
```

Every element has `type` and may have `when` (an expression) and `grow`.

| Element | Fields |
|---|---|
| `text` | `text`, `tone` (`plain`, `dim`, `strong`, `danger`, `success`, `gold`), `size` (`small`, `body`, `title`, `heading`), `mono` |
| `markdown` | `text`. Headings, bullets and paragraphs. Marks are dropped and links stay text |
| `icon` | `name` (one of Studio's icons), `tone` |
| `stack`, `row`, `grid`, `scroll` | `children`, `gap`, `align` (`start`, `center`, `end`, `between`), `wrap` on rows, `columns` on grids, `height` on scrolls |
| `list` | `items`, `item` (drawn with `$item` and `$index`), `empty`, `label`, `on` with `{item, index}` |
| `table` | `rows`, `columns` of `{title, value, width}`, `height`, `label`, `on` with `{item, index}`. Only visible rows are drawn |
| `form` | `schema` (a pointer to an object in `state.schema`), `fields` in order, `submit`, `reset`, `label`, `on` with `{value}` after the value fits the schema |
| `input` | `bind`, `label`, `placeholder`, `debounce`, `on` with `{value}` on Return |
| `select`, `toggle`, `slider` | `bind`, `label`, `options` for select, `min`, `max` and `step` for slider, `on` with `{value}` |
| `button` | `label`, `icon`, `tone` (`primary`, `plain`, `danger`), `value`, `enabled`, `on` with `{value}` |
| `gauge`, `progress` | `value`, `max`, `label` |
| `sparkline` | `values`, `label` |
| `board` | `lanes`, `cards` (the key of each lane's list), `title`, `detail`, `laneTitle`, `actions` of `{label, when, on}`, `onMove`, `label`. In card expressions `$item` is the card and `$it` its lane. Cards move by drag and drop or by their arrow buttons, which name the lane they move to. A lane takes at least 220 points of a board that is as wide. A board without room for every lane side by side wraps them onto new rows, down to one lane a row with full-width cards, so every lane is reached by scrolling down or with Tab |
| `cellgrid` | `cells`, `columns`, `size`, `glyph`, `color` (`paper`, `wash`, `gold`, `green`, `red`, `blue`, `dim`, `ink`), `onClick` with `{index, row, column, cell}`, `onKey` with `{key, index, cell}`, `label`. Arrow keys move the cursor and Return or Space activates a cell |
| `timer` | `every` (250 ms to 1 hour), `running`, `on` with `{every}`. Studio ticks it while its view is drawn |
| `embed` | `part` and `props` of a native part, as in a layout |

An input or select without `on` sets the state at `bind`. Payloads are the `$event` of the binding.

A list's `item` repeats, so it cannot hold an element that Studio keeps by its place in the view: a `table`, `board`, `cellgrid`, `form`, `input`, `scroll`, `timer` or a `list` with `on`. Its copies would share one keyboard cursor, scroll position, draft or tick, and a card move could not tell its copies apart. Such a bundle is refused with a problem at that element. Text, buttons, choices, meters, embeds and lists without `on` repeat freely. A button's `value` can name its `$item`.

An embed of a replaced part repeats the view that replaces it, so that view follows the same rule, and so do the replacements it embeds. The problem is at the embed in the list and names the view. Inside its own replacement a part is the built-in part, at any depth, so a replacement may list its own part. Studio checks each view from every place that can draw it: layout leaves, slot entries, the `slots` of a drawn view and embeds of the parts it replaces. Conditions and closed tabs count as shown. A view that nothing draws is checked as if its part, or the view itself when it replaces none, were in the layout.

A table's rows draw as they scroll into view and spend what the rest of the view left of its 4,000 elements and its fuel. Every table in the view shares that remainder. Rows past it give way to a line that says Studio stopped drawing them.

## Expressions

An object with exactly one key that starts with `$` is an operator. Everything else stands for itself, and lists and objects are evaluated member by member.

| Operators | Meaning |
|---|---|
| `$state`, `$event`, `$context`, `$item`, `$it` | Read a JSON pointer, or a list of segments |
| `$index`, `$at` | The index of `$item` or `$it` |
| `$lit` | Its argument, unevaluated |
| `$eq`, `$ne`, `$lt`, `$le`, `$gt`, `$ge`, `$and`, `$or`, `$not`, `$if` | Comparison and logic. `false`, `null`, `0` and `""` are false |
| `$add`, `$sub`, `$mul`, `$div`, `$mod`, `$min`, `$max`, `$floor` | Arithmetic |
| `$len`, `$concat`, `$join`, `$get`, `$has`, `$default`, `$path`, `$range`, `$slice` | Values and pointers |
| `$count`, `$any`, `$all`, `$filter`, `$find`, `$indexOf`, `$map`, `$sum` | `{"in": list, "where"/"to"/"of": expression}` with `$it` |

`$context` holds `surface` (`id`, `version`, `hash`, `origin`), `root` (the repository), `path` (the open file), `focusedItem` (the task), `route`, `viewport` (`class`, `width`, `height`), `running` and, with `task.read` outside Preview, `task` (`id`, `title`, `phase`, `revision`, `branch`, `repo`).

## Bindings

A binding is a list of steps. Every trigger has one: a button, a key, a palette command, a slot entry, a timer tick, a form, a board move, a cell or a task change.

| Step | Fields |
|---|---|
| `local.set`, `local.merge`, `local.push` | `path`, `value`, and `limit` for push |
| `local.remove` | `path`, or `path` and `where` with `$item` |
| `local.move` | `from`, `index`, `into`, `at` |
| `local.toggle`, `local.inc` | `path`, and `by`, `min` and `max` for inc |
| `local.when` | `if`, `then`, `else` |
| `studio.openFile`, `studio.mentionFile` | `path` |
| `studio.stashPrompt`, `studio.reviewChanges`, `studio.openTerminal` | none |
| `studio.focusPart` | `target`, `part:<name>` or `view:<id>`. A tab shows it |
| `studio.switchSurface` | `id` |
| `studio.sendToComposer` | `text`. It adds to the request and never sends |
| `studio.list.*`, `studio.reach.*`, `studio.tray.*`, `studio.notes.send`, `studio.capture.open`, `studio.compare.open`, `studio.aside.open`, `studio.slot.customize` | none. See [Working Set](#working-set) |
| `studio.recipe.insert` | optional `name`, a recipe name. It opens the form and only fills the draft |
| `flow.<id>` | `input`. At most one per binding, as its last step |

A reducer reads the state as it was before the reducer. The binding runs on a copy. It commits only if every step succeeds and the result fits the schema. Then the revision goes up by one.

A binding with a flow applies its local steps optimistically and sends the flow. Its `input` reads the state from before the binding, so it can name where things were. While a flow runs, one flow at a time per state:

- A state-changing binding whose event names a position, such as a row of a list, a card of a board or a cell of a grid (`index`, `lane`, `fromLane`, `fromIndex`, `toLane`, `toIndex`, `row`, `column`), is refused with a sentence. The settled flow may put something else at that position, so the person tries again on what they then see.
- Any other state-changing binding, such as a command, a form or a timer tick, waits and runs after the flow, in order, on the same version. Up to 64 wait, and a further one is refused with a sentence.
- A binding with only Studio actions runs at once.

A Studio action runs only in the place where its binding started: the same layout instance, task and repository. If the person opened another task or place while the binding waited, its state changes still apply to the layout's own state, and its Studio actions do not run, with a sentence. So words for one task's request, a file of one repository or a layout choice never reach another.

When the flow settles:

- Success replays the optimistic steps on the committed state and applies the flow's success patch.
- Failure, including a declined command, applies the failure patch to the committed state. The optimistic steps are dropped, so they roll back.
- A patch that does not apply, for example because its `test` no longer holds, changes nothing and says so. A patch never grows the state past 256 KiB, checked after every operation.

Expressions pay fuel for what they copy, one unit per value and per 64 bytes of text, so no binding can copy its way past a few megabytes.

In Preview every flow is refused with a visible sentence, and nothing is saved. Of Studio's actions, Preview runs only `studio.focusPart` within the layout. Opening a file or a terminal, changing the request, stashing a prompt and switching the Surface wait for the install, so a previewed draft cannot change a saved choice.

## Flows

```json
{
  "flow": 1, "id": "checks", "title": "Test the local checkout",
  "input": { "type": "object", "required": ["card"], "properties": { "card": { "type": "string" } } },
  "steps": [{ "id": "tests", "run": "terminal.run", "title": "Test the local checkout, not the proposal", "command": ["bun", "test"] }],
  "success": [{ "op": "move", "from": "/lanes/1/cards/0", "path": "/lanes/2/cards/0" }],
  "failure": [{ "op": "add", "path": "/lanes/{input.fromLane}/cards/{input.fromIndex}/reason", "value": { "$error": "" } }]
}
```

Steps run in order and stop at the first failure. A flow that runs longer than an hour fails with an empty patch, so only its optimistic steps roll back. `terminal.run` fails on a non-zero exit unless `allowFailure` is true. Its result is `{exit, log}`. `files.read` returns `{text, bytes}` of a file of at most 64 KiB. `task.read` returns `{task}`.

`success` and `failure` are RFC 6902 operations: `add`, `remove`, `replace`, `move`, `copy` and `test`. In a path, `{input.x}` and `{steps.id.field}` become escaped pointer segments. A value can use `$input`, `$step`, `$error`, `$concat` and `$lit`.

## The runner

The native app starts `bun --no-install --no-env-file main.js surfaces --home PATH` from its bundled host, in the private folder and with only `PATH`, `HOME`, `TMPDIR` and `LANG` in the environment. In a checkout the program is `host/src/main.ts`. It speaks JSON lines on standard input and output and never listens on a socket. Its errors go to `logs/surfaces-error.log`. `host/surfaces/runner.ts` implements it with the bundled `@smthrs/flows` and `@smthrs/platform-bun` and Effect. One pinned Flow, `studio/SurfaceFlowV1`, calls one pinned Action, `studio/RunSurfaceFlowV1`, under `Interpreter.layer` and `BunRuntime.layerHost`, whose store is in `app/surfaces/engine`.

| Direction | Line |
|---|---|
| app to runner | `{"t":"call", execution, instance, surface, hash, flow, base, seq, input, task, workspace}` |
| app to runner | `{"t":"answer", execution, step, approved, exit?, log?, reason?}` |
| runner to app | `{"t":"ready"}` |
| runner to app | `{"t":"ask", execution, step, title, command}` |
| runner to app | `{"t":"done", execution, ok, patch, reason?}` |
| runner to app | `{"t":"refused", execution, code, detail}` |

`workspace` is the checkout that the app resolves from its own settings for the place's repository, never a path from the page. `task` is present only with `task.read`.

Each call carries `executionId = sha256("<instance>\n<baseRevision>\n<eventSeq>")`. The app writes the state that counted `eventSeq` to disk before it sends the call, and sends nothing if it cannot, so no id ever names two calls after a crash or a failed save. The runner recomputes the id, checks the bundle's hash and grants against the lock, refuses an installed folder that holds any file other than those of a bundle and checks the flow's input, then executes with that id.

- A repeated call, for example after the runner stopped, replays the stored outcome. The outcome names the digest of its call, so a different call with the same id is refused with `invalid_call` and never gets another call's patch.
- If the runner stops while the app runs, the app starts it again, up to three times a minute, and resends every open call with the same id. The engine resumes that execution from its first step. It reads files again and asks again.
- The app keeps each answer in memory until its flow ends. When a restarted runner asks a step that the person already answered, the app sends the same answer again. When the step is still on the sheet or running in a tab, Studio shows no second sheet. One approval starts one command.
- Before each question the runner writes a digest of what the earlier steps of that execution returned to `surfaces/engine/asked/`, never their text. If a resumed execution reads something else before the same question, the step fails with "A file that this flow read changed while the flow was interrupted." and the failure patch applies, without a question. A kept answer is never paired with other file contents. A record holds one digest for each question asked so far, in the flow's order. One that is empty, damaged or names other steps fails the step with "Studio cannot tell what this flow read before it stopped, so the command did not run." The record is removed once the flow's end is stored, and any record older than a week is removed when the runner next starts.
- An answer for a flow that already ended is dropped and starts no runner.
- A call line longer than 1 MiB is refused by the app before it is sent, and by the runner with `invalid_call` if one arrives.

An `ask` that the app cannot show, because its command is not a plain program with literal arguments or its execution is unknown, is answered as declined at once.

A flow lasts one session of the app. Only a runner restart while the app runs resumes it. When the app quits it forgets its open calls and kept answers, closes the runner's input, waits up to a second for it to end and writes every queued state first. An open question is then never answered, so its action ends with the runtime and stores nothing. The optimistic steps of an open flow were never committed, so the next start shows the state without them. Nothing sends that call again and no command starts for it. Its execution stays unfinished in the engine store, which holds only its ids and the digest of its call.

Building a patch pays before it copies or keeps anything. It spends fuel as a binding does, one unit per value and per 64 bytes of text out of 50,000. It also counts the UTF-8 bytes of what the patch keeps, never more than its JSON takes, so a patch that repeats a large value stops after a few copies. The exact size of the finished result is checked against 256 KiB as well. `$concat` and a filled path build at most 64 KiB of UTF-8 text each, counted after lists and objects are written as JSON and path segments are escaped. That text pays for its own length, also inside another `$concat`, so nesting cannot expand it for free. A patch that runs out fails the flow with an empty patch and a sentence, so only its optimistic steps roll back.

An approved answer carries an exit code only when the command ended by itself. A missing, negative or fractional exit code counts as none. The step's result then has `exit` -1 and the step fails with "ended without an exit code", even with `allowFailure`. `allowFailure` accepts only an ordinary non-zero exit.

| Refusal | Meaning |
|---|---|
| `invalid_call` | The call is malformed or its id does not match |
| `not_installed` | This hash is not installed |
| `bundle_damaged` | The installed files no longer match their hash |
| `invalid_flow`, `invalid_input` | The declaration or the input does not fit |
| `not_granted` | A step needs a grant that the person did not approve |
| `engine_failed` | The engine failed. Nothing was applied |

## Working Set

The Working Set gathers, finds and returns. It has four parts that every Surface can bind: **Lists** hold what needs attention, the **Tray** holds exactly what the next send adds, **Recipes** fill the draft and **Reach** jumps, follows, floats and returns. Three verbs work on any item and none of them runs anything. **Go** reveals it and remembers where you were. **Follow** previews it while focus stays in the list. **Gather** adds it to the Tray.

The Tray reaches the model only through the request's own Send, as text after your words. Send stays the only door, and person decisions and grants stay where they are. Nothing in the Working Set sends, approves, runs a command, changes review state or writes a repository file. An empty Working Set adds nothing to a send and draws nothing, so `studio.coding` keeps its exact rectangles.

Press ⌥⌘F or use **Show Working Set** in the palette. The panel floats above the page and has tabs for Lists, Tray, Recipes, Capture, Compare, Aside and Layout. **Move** sends it to the next corner and **Size** makes it as large as the window allows, or back. Both are kept for each width class and never leave the window. A press on the panel brings it above parts floating over it, and it also draws over a zoomed terminal. Esc hides it and returns focus. What you typed in it stays when it is hidden, when the layout changes and when work updates. An aside's question, a note, a rule and a recipe value each keep their own words when you move between tabs, and ⌘↩ saves only to the tab that shows them.

### Lists

```json
"lists": [
  { "id": "attention", "title": "Needs you", "sources": ["attention"], "dismiss": "click", "silent": ["completion"] },
  { "id": "findings", "title": "Findings", "sources": ["state"], "bind": "/findings", "dismiss": "view", "severityOrder": ["error", "warning"] }
]
```

| Field | Meaning |
|---|---|
| `id`, `title` | Letters, digits and `._:-`. `attention` restyles Studio's own list of task events |
| `sources` | `capture`, `note`, `attention`, `compare` or `state`. Empty takes all |
| `dismiss` | When an unread item counts as read: `view` (the list is shown), `click` (you go to it), `type` (the words of the task's request change, so moving the caret or pressing F2 there does not count) or `manual` |
| `severityOrder` | Attention order. Severities are `decision`, `failure`, `error`, `warning`, `note`, `info` and `completion` |
| `silent` | Severities that never raise a badge. They stay listed |
| `bind` | A JSON pointer into this Surface's state that holds an array of `{key, title, severity, path, line, endLine, column, part, row, snippet, evidence, generation}`. An approved flow that patches it publishes findings with no new wire |

An item is deduplicated by its key and the sha256 of its evidence. The same evidence again counts up (×N) and keeps whether you read it. Changed evidence reopens it as changed. Acknowledge, dismiss, snooze and defer are kept in your private `working-set.json` across restarts. Task attention comes from the projection in this order: a pending decision, a failed task, a failed check, then finished work. A superseded decision disappears with its revision. The sidebar shows each task's unread count with its top reason.

| Key | Action |
|---|---|
| F2, ⇧F2 | Next or previous unresolved item in scope (all work, most urgent, or this task). The counter reads `2/7 · Approval · Deploy`. Esc returns to where you started |
| ⇧⌘U, ⌥⌘U | Most urgent unread item in any task. Defer the current one behind the rest |
| ⌥⌘[, ⌥⌘] | The task's ten most recent lists, each keeping its own place |
| ⌃−, ⌃⇧− | Back and forward along the task's jumplist of 100 places, which includes the open file, its line and the draft caret |
| j, k, Return, g, a, d, z, Space | In the focused list: move, Go, Gather, acknowledge, dismiss, snooze for an hour, and freeze Follow. They act only on a row of the list shown, and each list brings back its own cursor |
| c | In the focused review of changes: add a note at the selected lines |

Go checks a file item against the file through the approved reader. A line that moved up to 50 lines is found again by its text. A deleted line marks the item stale and nothing moves. Only the newest Go moves you, so a check still running when you go elsewhere, go back, return with Esc or close the Working Set is dropped. Follow reads 150 ms after the selection rests and shows only the newest read. The Follow pane shows at most 256 KiB through the same reader.

Review notes are kept per task. ⌥⌘↩ gathers the open notes into one quoted Tray block with each `path:range` once. A note counts as sent only when a real send that carried it is accepted. Clearing the draft leaves it open.

### Captures

```json
"captures": [
  { "id": "failing-tests", "title": "Failing tests", "template": "test {name} ... FAILED", "key": ["name"], "display": "{name}", "rerun": ["cargo", "test", "{name}", "--", "--exact"] },
  { "id": "events", "title": "Test events", "jsonl": { "fields": { "name": "/name" }, "when": { "/event": "failed" } } }
]
```

A template has 1 to 8 `{name}` or `{name:int}` placeholders between literal text, with `{{` and `}}` for braces. Matching is one left-to-right pass without regular expressions. A JSON Lines capture maps fields through JSON pointers instead. ⌥⌘K opens Capture. **Preview** reads the terminal selection or its last 20,000 lines once and shows the rows. Nothing reaches a list until you press **Save to list**, and a refresh is always this same manual read. Rows the new read no longer shows resolve. **Insert rerun** pastes the shell-quoted words on the terminal's input line with no newline, so you press Return yourself. A value with a control character is never pasted. A template typed in Capture can be kept as a personal capture.

### Tray

Files join the Tray from **Add files**, a picker over the approved file listing. Tab selects, ⇧↑ and ⇧↓ select a range, ⌘I inverts the visible rows, ⌥↑ and ⌥↓ scroll the preview and ⌘↩ or **Add** adds the selection in order. The selection survives a new filter. Rows listed for another repository or revision never show, even while the Tray stays open as you switch tasks. `@folder/` and Return adds up to 200 files, 4 folders deep, as references, and says how many more there are. Only the first `@` is the mention marker, so `@@scope/` adds the folder `@scope` and `@scope/` adds `scope`. The file list that ⌘P opens has no marker, so `@scope/` there already names `@scope`, and it keeps that folder when the list moves to the Tray. Two files with the same name show the shortest path that tells them apart.

| Role | Sent |
|---|---|
| Editable | In full. The last send's editable files become the edit set, and review marks a changed file outside it |
| Reference | In full, as read-only context |
| Signatures | Only declaration lines, for Rust, TypeScript, JavaScript and Python |
| Excluded | Not sent |

Sizes are approximate tokens, ⌈bytes/4⌉ including framing. With a budget, Send and Send later stay disabled over it with the excess, such as "over by 1,000", and both say the same while a file still loads or while the draft edits a task's full request, which the Tray never joins. **Fit** proposes sending the largest references as signatures, shows the saving and changes nothing until **Apply Fit**. Editable files are never demoted. A named preset keeps paths, roles and the budget per repository, never file text. File text is read only through the approved reader for the task's revision and is never stored. The Tray goes with new work, follow-ups and queued follow-ups. Once the host accepts a send, what it carried leaves the Tray. What you gather or change while the send is in flight stays for the next one, including a file read again or gathered back with other text, and a refused send leaves the Tray as it was. A Tray whose files are all excluded adds nothing, so your words go exactly as typed. A file that the reader refuses shows why on its row and in Send's reason, and it is not read again until you exclude it and bring it back or the revision changes.

### Rules

A rule file is one object `{"id", "text", "globs", "optional"}`. Repository rules live in `.smithers/rules/*.json` and personal rules in your private folder. A rule whose globs match a sent Tray file joins the send once, rules first. The chip says how many, and it follows every change to the Tray at once. A rule never rides alone, so a Tray that carries nothing else carries no rule and offers no optional rule to turn on. Repository rules apply only after you read them and choose **Trust these rules**, which records the sha256 of the repository's rule set. Any edit asks again, such as "review 1 changed rule". **Save as rule** writes a personal rule, or copies a repository rule for you to add yourself.

### Recipes

A recipe is a `<name>.recipe.json` file in `.smithers/recipes/`, a package's `.smithers/recipes/`, your private folder or Studio's own. The nearest definition wins: package, then repository, then personal, then built-in, and the others are listed with a line diff.

```json
{ "title": "Review API", "params": [ { "name": "policy", "type": "enum", "options": ["strict", "lenient"], "default": "strict" }, { "name": "file", "type": "binding", "binding": "activeFile" } ], "include": ["style"], "template": "Review {{file}} with the {{policy}} policy. $ARGUMENTS" }
```

Params are `text`, `enum`, `bool`, `file` or `binding` (`selection`, `activeFile` or `activeItem`, read fresh each time). `$ARGUMENTS` is everything after `/name`, and `$1` to `$9` are its quoted words. `!cmd` stays literal text. Type `/name args` in the request and press Tab, use ⌥⌘R, or choose a recipe in the palette. The form inserts an editable draft. A missing required param or an include cycle, shown as `ship → test → ship`, disables Insert. Includes nest at most 8 deep and expand to at most 64 KiB. Files are watched, so an edit refreshes the list and never changes a draft already inserted.

### Compare and Aside

**Compare with task…** lists the paths changed only in this task (A), only in the other (B) and in both, and flags hunks that touch the same base lines. `1` and `2` switch side and keep the file. **Prefer** marks a side and is kept. Nothing merges, and both change sets stay exactly as they are. A different base commit shows a banner. The tab, the palette and the key all open the open task's comparison, and another task starts with its own. A new candidate in either task is read again, and an answer for an earlier candidate is dropped. Rows of replaced changes never show and Prefer never marks them. The open tab reads the new changes by itself, and so does reopening it.

⌥⌘/ asks an **Aside**: it quotes this task's request and the selected items as citations and saves your question as a draft in New work. The running task and its draft stay as they were. Esc creates nothing.

### Reach and layout

⌘; shows two-letter labels on the parts of the layout and on the rows of the open list. A part's label focuses it, and a row's label selects it, so Return gathers exactly those rows even if the list changes. `m` and a label marks a part, and `s` and another label swaps the two for this width class. Only parts on screen get a label. A closed terminal, a floated part and the layout behind a zoomed terminal get none. A swap waits while either part has no room, so the conversation and its request never move into a hidden part's place, and the request's status line says when nothing was swapped.

A `summonable` leaf floats above the page. ⌥⌘F inside a summonable part floats it and pressed there again docks it. ⌥⌘F again while the Working Set has focus floats the next one, and **Layout**, the palette and the float's **Dock** do the same. The float is the very part from the layout: its place shows where it went, and its text, scroll, focus and subscriptions stay the same. A native part is drawn once, so nothing is duplicated. A float is named by what it holds, such as `part:terminal` or `view:notes`, so it stays floating across widths and Surfaces and waits while a layout has no place for it. Its title has **Move**, **Size** and **Dock**, kept per width class and clamped inside the window, down to 390 × 544. Esc on its title docks it, and inside the part Esc stays the part's. `studio.coding` marks its terminal summonable. Safe layout keeps every part in place.

**Layout** in the Working Set hides, pins and reorders the entries of the request, the rail, the run panel, a placed `beside` slot and the Surface's settings. Hidden ones stay under **More** in their slot and in the palette, pinned ones never move to More, and a narrow window moves trailing entries of the request and the run panel to More once you arranged them. An entry the Surface no longer offers can be removed. Reset works for one slot, for the swaps of one width class or for everything. The title row and the palette are Studio's and take no arrangement. Personal arrangements never edit a bundle, and Safe layout ignores them.

### Key sequences

```json
"sequences": [ { "keys": "ctrl-x n", "command": "next-item" } ]
```

A sequence has 2 to 4 keys and runs one of the manifest's commands. Its first key needs ⌘, Ctrl or ⌥ and cannot be one that Studio reserves. On a Mac ⌃X is free, elsewhere it is Cut and is refused. After 400 ms a hint lists exactly the keys that can follow. Esc or any other key cancels and runs nothing. A sequence never starts while a text field, the request or a terminal has focus.

A focused terminal keeps every key it sends to its program, such as Esc, F2 or ⌃−. A Surface chord on such a key goes to the terminal and runs nothing, so only ⌘ chords reach the Surface from a terminal on a Mac. Capture appears in the palette only where Studio has a local terminal.

### Storage

Your Working Set is one private document, `working-set.json` in the app's folder, written atomically with `schemaVersion` 1. It holds item states and digests, list cursors and history, notes, list settings, presets and the default budget, each task's last edit set, rule acknowledgements, personal captures, compare preferences and your layout choices. It stays within 2 MiB, and the least recently used tasks leave first. A damaged file starts empty and is kept aside. A newer Studio's file stays untouched and nothing is saved over it.

## Choosing a Surface

The Surface of a place is the first that exists of:

1. the choice for the open task,
2. the first path glob that matches `<repo>/<open file>`, or `<repo>` with no file open, such as `orchard/**`, which **Default for** a repository writes,
3. the default for new work, when no task is open,
4. the person's default,
5. `studio.coding`.

A missing or broken Surface is skipped and Layout says why. **Use for this task** or **Use for new work** sets the first or third choice, and **Default everywhere** the fourth. Choosing Studio's layout for a task or a repository overrides a wider default. **Reset to Studio layout** in the palette and in Layout, or holding ⌥ while Studio opens, starts the safe layout in that window. It is `studio.coding` until the person chooses **Leave safe layout** in its banner or the palette. Choosing a layout while it is on saves the choice and keeps the safe layout.

## Preview, install and develop

- **Preview** draws a draft or an example with no grants. Flows are refused, nothing is saved and only in-layout focus of Studio's actions runs. Leaving a preview forgets its state.
- A new version installs only if every saved state of that layout opens in it, migrated where its schema is older. A saved state file that cannot be read, or a state folder that cannot be listed, refuses it too, because it could hide such a state. Otherwise Studio says why and the version in use stays, with its files and its lock entry. This holds for **Install** and for each save while developing.
- While a flow of the version in use runs, a reviewed new version waits, and Studio says so. The lock keeps naming the version in use, so the runner still admits its flows, including those of bindings that waited and start after the flow. When the last one ends, the new version's saved states are checked again against what those flows left, and only then is it installed and the old folder removed. A version that no longer fits is not installed, with a sentence. A waiting version installs when Studio quits, after the same check and once the queued states are written, because every flow ends with the app. Removing the layout or **Stop developing** drops a waiting version.
- A new version replaces the one in use only once the newest state of each of its instances is on disk. Studio writes any that is not there yet first. If one cannot be written, the version in use stays, with a sentence, because after a restart the older state on disk might not open in the new version.
- A version that the person chose on the install sheet waits as they chose. A save of the developed draft in the meantime is not applied and does not ask again. When a save needs the person again, an earlier save that waited for a flow is set aside, because it is no longer the draft.
- Removing a layout closes its state in every window. Its running flows end, and their questions are declined.
- **Install** shows the full hash, the size, what changed from the installed version, every grant and every command and path that its flows can use. Installing copies exactly these files into `app/surfaces/installed/<hash>` and records the hash and grants in `app/surfaces/lock.json`.
- **Develop from folder** installs a draft and watches it. Each save is read again, hashed and validated. The same grants apply it at once. A change of grants opens the install sheet again. A broken save keeps the last good version. A new schema version migrates saved state first. Running flows finish on the version that started them, even when the person leaves the place and comes back, and that place keeps the old version until they end. Its bindings follow the rules for a running flow above. Only a draft folder can be developed, and one at a time. Approving new grants keeps developing from the same folder. Every read checks again that no folder on the way is a link, and a draft that stays unreadable is reported. A save while a flow runs applies after it ends, as above. The folder of each replaced version is removed once nothing runs on it. Installing the watched folder without developing it, even under another id, stops watching and leaves no layout marked as developed. Watching ends when Studio quits, and the layout stays installed as it was last applied.
- Drafts are read only from real folders. If `.smithers`, `.smithers/surfaces` or a draft folder is a link, nothing behind it is listed or read.

## Files

| Path in the app folder | Content |
|---|---|
| `surfaces/lock.json` | `{"version":1,"surfaces":[{id, hash, grants, develop, repo, name}]}` |
| `surfaces/defaults.json` | `{"version":1,"tasks":{},"paths":[[glob,id]],"home":null,"user":null}` |
| `surfaces/installed/<hash>/` | The reviewed files |
| `surfaces/state/<sha256 of instance>.json` | `{version, instance, surface, schemaVersion, rev, seq, value}` |
| `surfaces/engine/` | The runner's execution store |

Every file is private to this user and replaced as a whole: written to a `.part` file, synced and renamed. A crash leaves the previous complete file.
