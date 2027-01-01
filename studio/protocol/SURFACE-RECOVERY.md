# Surface recovery

What Studio keeps when a layout's files are damaged, a write fails, a runner stops or the app ends at the wrong moment. [`SURFACES.md`](SURFACES.md) describes Surfaces themselves. `crates/app/src/surfaces.rs`, its modules in `crates/app/src/surfaces/` and `host/surfaces/runner.ts` implement this page.

## Promises

1. One click starts each command of its flow at most once. A crash, a restart or a repeated line never starts it again.
2. A flow lasts one session of the app. After a quit or a crash nothing resumes, asks or runs until the person clicks again.
3. An execution id names one call. It is never used for a second one, even when saved state was deleted.
4. After any failure one whole version of a layout is installed, and it opens the state on disk.
5. A damaged file of one layout never stops another layout.
6. Studio never writes over a file of a newer Studio, and it never deletes a damaged file.
7. What Studio says it saved is on disk.

When Studio cannot tell whether something happened, it does not run the command.

## Files

Everything is in the app's private folder, which one app holds under its lock.

| Path | Written by this version | Notes |
|---|---|---|
| `surfaces/lock.json` | yes | The one step that decides which version is installed |
| `surfaces/defaults.json` | yes | Where each layout is used |
| `surfaces/state/<layout id>/<sha256 of instance>.json` | yes | One instance of one layout |
| `surfaces/state/<sha256 of instance>.json` | no | Earlier versions kept every state here. It is read, and it stays as a backup |
| `surfaces/installed/<hash>/` | yes | The reviewed files |
| `surfaces/engine/` | by the runner | Ids, digests and ends of flows |
| `*.damaged-1.json` to `*.damaged-99.json` | by a rename | Damaged files beside their place, never read as state again |
| `*.part` | yes | A write that did not finish. It is never read |

Each write goes to a `.part` file, is flushed, replaces the old file by a rename and then flushes the folder. Lists stay within 256 KiB and states within 512 KiB, and Studio refuses a larger one before it writes it.

### Files that cannot be used

| A file is | Means | Studio |
|---|---|---|
| Missing | It is not there | Starts new |
| Damaged | It was read and belongs to no version | Renames it to the next `damaged` name before it writes that place |
| Newer | Its version is above 1, also when it is cut short | Leaves it, saves nothing over it and says so |
| Unreadable | The disk did not give it | Leaves it, changes nothing and says so |

A damaged, newer or unreadable state refuses a new version of its own layout only. In the earlier folder a file name says nothing about the layout. A file there that does not parse counts for a layout only when that is proven: the instance that its start names, or one that the layout can have here, must hash to the file's name. Studio counts the others in the notice after an install.

To start without a damaged state, remove the layout and install it again. A layout whose state was damaged starts at revision 0 with a sequence that is the time in milliseconds, above any that the lost state can have counted.

A damaged `lock.json` approves nothing. The next change keeps it aside, and no bundle that it names is removed.

## Flows

A click queues its state and then its call for the one thread that writes states, and returns. That thread writes and flushes the state, looks up the checkout and answers with a message. Only then does the window give the call to the runner. Until then the flow counts as running, so a new version waits for it, but no runner gets it, not even one that starts in the meantime.

| What happens | What follows |
|---|---|
| The disk is slow to take the state of a click | The window goes on and shows the flow as running. The runner gets the call once the state is safe |
| The state cannot be saved before a call | The runner gets nothing and the flow fails. A call shares the outcome of a save that waits with it. When that save failed before the call came, it is tried once more |
| The runner is given up, or the app quits, while a call waits for the disk | The flow ends once. The answer of the disk comes too late and starts nothing |
| The runner stops | It starts again, up to three times a minute, and gets every open call with the same id |
| It asks again for a step that was answered | The first answer goes back without a sheet. Later answers never replace it |
| It asks for another command under the same step | Studio declines it |
| It stored an end and stopped before it said so | The repeated call gets the stored end |
| It never gets ready within a minute | Every open flow ends as failed |
| A result has no patch | The flow ends as failed, and its optimistic steps roll back |
| A flow takes longer than an hour in one runner | It ends as failed, and its question is taken back. A late answer starts no further step |
| The engine does not start a flow within ten seconds of its turn | The flow runs no step and ends as failed once the engine goes on. No other flow reads before that |
| The engine still does not go on five seconds later | The runner refuses that one call and ends with code 1. The app starts another runner, which gets the other open calls |
| The flows that wait for a person would keep more than 8 MiB | The flow that does not fit fails before it asks. An answer to another one makes room |
| The record of what a flow had read is damaged, out of step or deleted | The step fails without a question |
| The saved state was deleted and an old id comes back | `session` differs, so the runner refuses that one click. The next click works |
| The app quits or is killed | Calls, questions and answers are gone. The state shows no optimistic step |

A question is bound to one literal command. A call that is sent again lists in `asked` what already reached the app, so a missing record is told apart from a question that was never asked.

### A slow engine and a slow person

One flow at a time has the turn. Only then are its call, its declaration and its files values in memory, which take many times as much as their text. Only the flow itself gives its turn back. No time limit passes it on, because the next flow would then read while the values of the first are still there.

- **A person takes long.** The flow turns what it needs into text, gives its turn back and asks. All flows that wait keep at most 8 MiB of text together, which is seven of the largest calls or about 250 small ones. After the answer a flow waits for its turn again.
- **The engine takes long.** What a flow does in its turn never waits, except for the engine: before its action starts and while its end is stored. After ten seconds the flow is told to stop. If its action has not started, none of its steps ever runs. An end that is already built is stored and counts.
- **The engine does not go on.** After five more seconds the runner refuses the call and ends its process, because nothing else frees what the engine holds. It does not ask the engine to cancel, since that is one more write behind the one that hangs.

The refusal comes before the end of the process, so the app drops that call and never sends it again. That is why one flow cannot end runner after runner, and why its command never runs a second time. The other calls come back as after a crash: the app keeps the first answer to each question and nobody is asked twice.

### Records of the engine

- An end is kept for a week and then removed, 10 seconds after a later runner starts. An execution that can still run is never removed.
- The engine starts an unfinished execution of an earlier session again. That takes a second after a clean stop and about 30 seconds after a kill. It only waits for its call, asks nothing and ends as failed after 10 minutes.
- A record in `engine/asked/` is removed with the end of its flow, or after a week.

## Updates and quitting

- The newest states reach the disk first, then the files, then the lock. Old files are removed last, and only when the new lock survives a power cut.
- A version that waits for a flow installs when the app quits, after the same checks. **Install and develop** installs it as an ordinary layout, because nothing watches a folder after a quit.
- A state whose save failed is written once more when the app quits.
- A crash drops a version that waited. The version in use stays.
- Before the port closes, the page hands over words that only wait for a delay. Their save is then one of the newest states above. This starts no flow.
- An ordinary quit asks first when a layout holds something that is not saved. [LAYOUT-PRACTICE.md](LAYOUT-PRACTICE.md) says what it names and which quits cannot ask. The tests are in `crates/ui/src/surface/leave_tests.rs` and `crates/app/src/app/quit_tests.rs`.

## Proof

| Promise | Tests |
|---|---|
| 1, 2, 3, 4, 7 | `surfaces::schedule::ten_thousand_schedules_keep_every_promise` |
| 1 | `one_question_has_one_command_and_one_answer`, "a runner that stops at any point of a flow starts no command twice and ends it the same way", "a question that reached the app is never asked again once its record is gone", "a flow that takes too long takes its question back, and a late answer starts no further step" |
| 1, with a slow engine | "a flow that the engine starts too late runs no step and ends as failed, and only then the next one asks", "a flow that the engine never lets go is refused and ends the runner, and the next runner goes on with the others", "flows that wait for a person or for the engine stay below the target, and a second runner ends every one of them once" |
| 2 | `an_app_that_was_killed_resumes_no_flow_and_reuses_no_id`, "an execution that an earlier session left open ends by itself and is removed then" |
| 1, 3 | `a_click_never_waits_for_the_disk_and_its_flow_always_does`, `a_call_that_waits_for_the_disk_starts_once_or_ends_once`, `a_call_that_waits_for_the_disk_is_open_and_no_runner_hears_of_it`, `a_call_reaches_the_runner_only_after_its_sequence_is_on_disk` |
| 3 | `an_id_that_comes_back_after_its_state_was_deleted_is_refused_once`, "an id of another session of the app is refused, whether its flow ended or not" |
| 4 | `a_fault_at_any_step_of_an_update_or_a_quit_leaves_one_whole_version`, `a_version_to_develop_that_waits_ends_as_the_person_last_chose` |
| 5 | `a_damaged_state_stops_only_its_own_layout_and_is_never_lost`, `only_a_layouts_own_damage_stops_it` |
| 6 | `a_state_or_list_of_a_newer_studio_is_never_written_over`, `a_damaged_list_keeps_its_copy_and_every_bundle_that_it_named` |
| 7 | `a_fault_at_any_step_of_a_save_is_told_and_loses_no_state`, `a_retry_never_trusts_a_file_whose_name_was_not_flushed`, `a_call_never_trusts_a_save_whose_flush_failed`, `quitting_saves_what_could_not_be_saved_before` |

Names with underscores are Rust tests of `studio-app`. Sentences are tests in `host/test/surfaces.test.ts`, and those of the slow engine are in `surfaces-parts.test.ts` and `surfaces-memory.test.ts` beside it.

### Ten thousand schedules

`crates/app/src/surfaces/schedule.rs` runs the app's own `Surfaces`, its saver and its files together with the page's own engine. Only the person, the terminal and the runner's process are stand-ins. A seed decides every click, task switch, update, answer, repeated line, failed disk step, runner death, kill and quit, and whether the disk has answered for a call by then. The promises are checked as the schedule runs. The test also fails when fewer than 200 of any such event happened, so it cannot pass without reaching them.

```sh
cargo test --locked -p studio-app --lib surfaces::schedule -- --nocapture
# One schedule with all of its turns. A failure prints its seed.
STUDIO_SCHEDULE_SEED=17 cargo test --locked -p studio-app --lib ten_thousand -- --nocapture
# More or fewer of them.
STUDIO_SCHEDULES=100000 cargo test --locked --release -p studio-app --lib ten_thousand -- --nocapture
```

The stand-in runner follows the runner's rules but is not the runner. The tests that start the real one are in `surfaces_tests.rs` and `host/test/surfaces.test.ts`.

### A disk that does not answer

`a_click_never_waits_for_the_disk_and_its_flow_always_does` opens the real window on the app's own port and holds the flush of the click's state. The click returns, the window draws and takes another action, and the runner's input stays empty. The call arrives there once the flush ends, with its sequence on disk. Then a save fails, and the flow ends, its change goes back and the runner hears nothing. Only the runner's process is a stand-in.

```sh
cargo test --locked -p studio-app --lib waits_for_the_disk
```

### An engine that does not answer, and a person who takes long

`host/acceptance/surfaces-memory.ts --delayed` runs both with real runner processes and measures their peaks. It needs macOS. Run it from `studio/host`:

```sh
bun --no-install acceptance/surfaces-memory.ts --delayed --rounds 3
# The turns, the 8 MiB and both ends of a slow engine, in one process and with shorter limits.
bun test ./test/surfaces-parts.test.ts
# One round of the command above, and five rounds of the hostile flows.
bun test ./test/surfaces-memory.test.ts
```

1. In each round seven flows with the largest calls and declarations ask and wait for 11 seconds, longer than a flow may keep its turn. An eighth does not fit and fails. All hostile flows end meanwhile. Then all seven questions are answered at once.
2. After the rounds three questions are open, and the script takes the write lock of the engine's store. The next flow cannot go on. One question is answered during this time, and two more flows wait.
3. The runner must refuse the flow that cannot go on and end by itself with code 1, after 15 to 25 seconds.
4. The lock is given back, and a second runner gets the five open calls. It must ask the same three questions again, end each flow with its own answer, run all hostile flows once more and end with code 0.

The runners, their store, its lock, all limits and all waiting are real. The script stands in for the app and the person: it sends the lines, keeps the first answer to each question and starts the second runner. No command runs in a terminal. That the app itself starts a runner again and keeps the answers is covered by the Rust tests above.

It prints one line of JSON. `delayed.runners` holds the exit code and both lifetime peaks of each runner, and every peak must stay below 256 MiB. `waitedMs` is the shortest time that the questions of a round were open, and `stalledMs` is how long the first runner lived without its store. `surprises` names every flow that ended in another way than it must, and one of them fails the run. Without `--delayed` the command measures the same hostile flows as before, and none of them waits.

### How long a click holds the window, and how long a flow takes to start

Two measurements click with the real disk, its real flushes and the real runner. They are ignored by default because they measure the computer as well.

```sh
# The real window: the page's own handler, the app's port and its steps for news from other threads.
STUDIO_FLOW_STARTS=1000 STUDIO_FLOW_CLICK_P99_MS=16 cargo test --locked --release -p studio-app --lib flow_click_latency -- --ignored --nocapture
# The same clicks without the page.
STUDIO_FLOW_STARTS=1000 cargo test --locked --release -p studio-app --lib flow_start_latency -- --ignored --nocapture
```

Each prints one line, `flow-click {...}` or `flow-start {...}`, in milliseconds. The last three have a p50, p95, p99 and maximum:

- `cold_ms` is the `question_ms` of the first click, which also starts the runner and makes its store.
- `cold_click_ms` is the `click_ms` of that first click.
- `click_ms` is all work of the window's own thread until the call is queued for the runner: the click, and every message that it handles before then. It leaves out the time in which the thread is free, and frames.
- `queued_ms` is the clock from the click until the call is queued. It holds the write and the flush.
- `question_ms` is the clock from the click until the page can show the question.

`STUDIO_FLOW_CLICK_P99_MS` sets a limit for the p99 of `click_ms` and fails the run above it. The goal is 16, one frame of a display at 60 Hz. `STUDIO_FLOW_START_P99_MS` does the same for `question_ms`. Studio has no set limit for that one yet. Choose one from runs on the oldest Mac that it supports.

In earlier runs `click_ms` held the flush, because the window's own thread waited for it. Compare `queued_ms` with those older numbers to see what the flush itself costs. It did not get faster, it only stopped holding the window. `bench_surface_latency` in [LAYOUT-PRACTICE.md](LAYOUT-PRACTICE.md) measures frames.

## Limits

- No test cuts the power. Tests make each step of a write fail or end the app there, and a flush is trusted to do what the system says.
- The first flow of a session, and the first one after a runner ended, starts the runner's process on the window's own thread. `cold_click_ms` shows what that costs, and no limit covers it.
- The first change of a layout's state in a session reads its saved state on the window's own thread. Opening a layout, installing, removing and quitting wait for the disk there too.
- An older Studio does not read the folders in `state/`. It shows the state that it saved last. When the newer one runs again, the higher revision counts and no sequence comes back.
- A version that could not be installed at a quit is not mentioned at the next start.
- When the engine stops while it stores the end of a flow, the person reads that the flow did not change the layout and that a command they approved may have run or may still be running. Studio does not say which, so they must check its terminal tab and its effects. Only a new click runs the command again.
- A file or a folder that the system never finishes reading, for example on a network disk that is gone, stops the whole runner. No time limit can pass in it, so its flows stay open until the app quits.
- After a runner was killed the engine proves that its process is gone. If another program got the same process number by then, the engine waits for up to 30 seconds. The flow that comes first then ends as failed or is refused, and the runner may end once more.
- While the engine's store stays locked, a new runner cannot work either. Open flows then end as failed one after the other, or all at once when the app gives the runner up.
- A command that already runs in a terminal when the app is killed is outside Studio. Its result is lost, and only a new click runs it again.
- Opening a layout and changing nothing saves nothing. If a version with an older schema is then installed, that window keeps the newer layout in front until it is opened again.
