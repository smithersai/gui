// Checks the rules of protocol/LAYOUT.md against a second description of them. The grammar is compared with a
// complete list of all views. The decisions are compared with the log of what was accepted, over every short sequence
// of saves, suggestions and corrections. Nothing here opens a store, a socket or a process.
import { expect, test } from "bun:test";
import {
  arrange, BLOCKS, isBlocks, isLayout, type Layout, type LayoutCommand, type LayoutStep, readLayoutCommand,
  type Sender, SUGGESTER,
} from "../src/layout.ts";
import { decodeClient, decodeHost, type Subject } from "../src/wire.ts";

const TASK = "t1";
/** Written out again on purpose. A new block has to be added here as well. */
const NAMES: readonly string[] = ["request", "branch", "runs", "proofs", "changes", "evidence", "activity"];
const PERSON: Sender = { door: "person", actor: "owner" };
const VOICE: Sender = { door: "frame", actor: "voice" };

/** The long loops use this, because one `expect` for each case would take most of the time. */
function must(holds: boolean, explain: () => string): void {
  if (!holds) throw new Error(explain());
}
const show = (value: unknown): string => JSON.stringify(value) ?? String(value);

// The grammar

/** Every view there is, built by adding one unused name at a time. */
function everyView(): Set<string> {
  const views = new Set<string>();
  const extend = (chosen: readonly string[]): void => {
    for (const name of NAMES) {
      if (chosen.includes(name)) continue;
      const next = [...chosen, name];
      views.add(next.join(","));
      extend(next);
    }
  };
  extend([]);
  return views;
}
const VIEWS = everyView();

const checkText = (text: string): void =>
  must(isBlocks(text) === VIEWS.has(text), () =>
    `${show(text)} is ${VIEWS.has(text) ? "a" : "no"} view, and isBlocks says ${isBlocks(text)}`);

test("every order of one to seven different blocks is a view", () => {
  const source: readonly string[] = BLOCKS;
  expect([...source].sort()).toEqual([...NAMES].sort());
  // The number of ways to pick 1, 2, 3, 4, 5, 6 and 7 names in order.
  expect(VIEWS.size).toBe(7 + 42 + 210 + 840 + 2_520 + 5_040 + 5_040);
  expect([...VIEWS].filter((view) => !isBlocks(view))).toEqual([]);
});

test("a repeated, unknown or missing name and any stray character is no view", () => {
  // The empty word stands for a missing name, so this covers every leading, trailing and doubled comma.
  const words = [...NAMES, "", "text"];
  let sequences: string[][] = [[]];
  for (let size = 1; size <= 4; size++) {
    sequences = sequences.flatMap((names) => words.map((word) => [...names, word]));
    for (const names of sequences) checkText(names.join(","));
  }
  // One name too many for every view, also for the longest.
  for (const view of VIEWS) checkText(`${view},${view.split(",")[0]}`);

  const signs = [..."abcdefghijklmnopqrstuvwxyz,PR;. \t\n\0", "\u00a0", "\u200b", "\uff0c"];
  for (const view of ["runs", "proofs,changes,evidence,runs,request", NAMES.join(",")]) {
    for (let at = 0; at <= view.length; at++) {
      const before = view.slice(0, at);
      checkText(before + view.slice(at + 1));
      for (const sign of signs) {
        checkText(before + sign + view.slice(at));
        checkText(before + sign + view.slice(at + 1));
      }
    }
  }

  const others = [
    undefined, null, 0, true, [], ["runs"], new String("runs"), { toString: () => "runs" }, "constructor", "__proto__",
    "toString",
  ];
  expect(others.filter((value) => isBlocks(value))).toEqual([]);
});

// The decisions

/** A correction gives the task its next coding revision and leaves the view alone. */
type Move = { t: "save"; blocks: string } | { t: "suggest"; blocks: string } | { t: "correct" };
type Place = { log: readonly Move[]; layout: Layout | null; revision: number };

/** The default and two views are enough for every comparison that the rules make. */
const SAVED = ["", "proofs", "changes,proofs"];
const SUGGESTED = ["proofs", "changes,proofs"];
const MOVES: readonly Move[] = [
  ...SAVED.map((blocks): Move => ({ t: "save", blocks })),
  ...SUGGESTED.map((blocks): Move => ({ t: "suggest", blocks })),
  { t: "correct" },
];

const save = (blocks: string, version: number, revision: number): LayoutCommand =>
  ({ t: "layout", task: TASK, revision, version, blocks });
const suggest = (blocks: string, revision: number): LayoutCommand => ({ t: "suggest", task: TASK, revision, blocks });

const retell = (log: readonly Move[]): string => log.length === 0
  ? "nothing"
  : log.map((move) => (move.t === "correct" ? "correct the request" : `${move.t} ${show(move.blocks)}`)).join(", then ");

/** The row that a log of accepted moves describes. It never asks `arrange`. */
function told(log: readonly Move[]): Layout | null {
  const accepted = log.filter(({ t }) => t !== "correct");
  const last = accepted.at(-1);
  if (last === undefined) return null;
  // What was on screen, with one entry for each time it changed. The default comes first.
  const shown = [""];
  for (const move of accepted) if (move.t === "save" && move.blocks !== shown.at(-1)) shown.push(move.blocks);
  return {
    id: TASK, rev: accepted.length, blocks: shown.at(-1) ?? "", previous: shown.at(-2) ?? null,
    suggestion: last.t === "suggest" ? last.blocks : null,
  };
}

/**
 * Makes one move from an up to date screen. The row is written as text and read again, as after a restart. It is
 * frozen, so a rule that changed its input would throw here.
 */
function make({ layout, log, revision }: Place, move: Move): Place {
  const next = [...log, move];
  if (move.t === "correct") return { log: next, layout, revision: revision + 1 };
  const step = move.t === "save"
    ? arrange(layout, revision, save(move.blocks, layout?.rev ?? 0, revision), PERSON)
    : arrange(layout, revision, suggest(move.blocks, revision), VOICE);
  if (!step.ok) throw new Error(`the last move was refused as ${step.code} in ${retell(next)}`);
  const stored: Layout = JSON.parse(JSON.stringify(step.layout));
  return { log: next, layout: Object.freeze(stored), revision };
}

/** Visits every sequence of at most `depth` moves that the rules allow, and returns how many there are. */
function walk(depth: number, visit: (place: Place) => void): number {
  const go = (place: Place): number => {
    visit(place);
    if (place.log.length === depth) return 1;
    const waits = place.layout !== null && place.layout.suggestion !== null;
    let visited = 1;
    // A second suggestion is refused while one waits. The test of the refusals covers that.
    for (const move of MOVES) if (move.t !== "suggest" || !waits) visited += go(make(place, move));
    return visited;
  };
  return go({ log: [], layout: null, revision: 1 });
}

/** Each different state within `depth` moves, with one log that leads to it. */
function states(depth: number): Place[] {
  const found = new Map<string, Place>();
  walk(depth, (place) => {
    const key = show([place.layout, place.revision]);
    if (!found.has(key)) found.set(key, place);
  });
  return [...found.values()];
}

test("after every sequence of up to six moves, with a restart after each, the row says exactly what happened", () => {
  const visited = walk(6, ({ layout, log }) => {
    must(Bun.deepEquals(layout, told(log), true), () =>
      `after ${retell(log)} the row should be ${show(told(log))} and is ${show(layout)}`);
    must(layout === null || isLayout(layout), () => `after ${retell(log)} the host could not read its row ${show(layout)}`);
  });
  // Six moves are possible while no suggestion waits and four while one does. Fewer would mean an untried sequence.
  expect(visited).toBe(32_767);
});

test("only a person saves, only voice suggests, and neither acts on a revision or a view that has moved", () => {
  expect(SUGGESTER).toBe("voice");
  // The connection decides, so a borrowed name on the wrong connection gains nothing.
  const senders: readonly Sender[] = [
    PERSON, VOICE, { door: "frame", actor: "agent-voice" }, { door: "frame", actor: "owner" },
    { door: "person", actor: "voice" },
  ];
  const around = (value: number, least: number): number[] =>
    [value - 1, value, value + 1].filter((item) => item >= least);
  const seen = new Set<string>();

  for (const { layout, log, revision } of states(4)) {
    const version = layout?.rev ?? 0;
    const waits = layout !== null && layout.suggestion !== null;
    const commands = around(revision, 1).flatMap((asked) => [
      ...SAVED.flatMap((blocks) => around(version, 0).map((held) => save(blocks, held, asked))),
      ...SUGGESTED.map((blocks) => suggest(blocks, asked)),
    ]);
    for (const command of commands) {
      for (const sender of senders) {
        const isAllowed = command.t === "layout" ? sender.door === "person" : sender === VOICE;
        const isCurrent = command.revision === revision && (command.t === "suggest" || command.version === version);
        let wanted = "accepted";
        if (command.t === "suggest" && waits) wanted = "busy";
        if (!isCurrent) wanted = "stale_subject";
        if (!isAllowed) wanted = "forbidden";
        const step = arrange(layout, revision, command, sender);
        const got = step.ok ? "accepted" : step.code;
        const about = () => `${show(command)} from ${show(sender)} on ${show(layout)} at revision ${revision}, after ${retell(log)}`;
        must(got === wanted, () => `should be ${wanted} and is ${got}: ${about()}`);
        must(step.ok || Object.keys(step).sort().join() === "code,ok", () => `a refusal says more than its code: ${about()}`);
        seen.add(`${command.t} ${got}`);
      }
    }
  }
  expect([...seen].sort()).toEqual([
    "layout accepted", "layout forbidden", "layout stale_subject",
    "suggest accepted", "suggest busy", "suggest forbidden", "suggest stale_subject",
  ]);
});

test("Dismiss, Undo, Reset and Use view do what they say in every state, and the same command never counts twice", () => {
  const tried = new Set<string>();
  for (const { layout, log, revision } of states(5)) {
    if (layout === null) continue;
    const { blocks, previous, rev, suggestion } = layout;
    const press = (from: Layout, wanted: string): Layout => {
      const command = save(wanted, from.rev, revision);
      const step = arrange(from, revision, command, PERSON);
      if (!step.ok) throw new Error(`saving ${show(wanted)} was refused as ${step.code} after ${retell(log)}`);
      const again = arrange(step.layout, revision, command, PERSON);
      must(!again.ok && again.code === "stale_subject", () => `the same save counted twice after ${retell(log)}`);
      return step.layout;
    };
    const expectRow = (action: string, row: Layout, changes: Partial<Layout>): void => {
      const wanted: Layout = { ...layout, rev: rev + 1, suggestion: null, ...changes };
      must(Bun.deepEquals(row, wanted, true), () =>
        `${action} after ${retell(log)} should leave ${show(wanted)} and leaves ${show(row)}`);
      tried.add(action);
    };

    expectRow("Dismiss", press(layout, blocks), {});
    expectRow("Reset", press(layout, ""), { blocks: "", previous: blocks === "" ? previous : blocks });
    if (previous !== null) {
      must(previous !== blocks, () => `Undo would change nothing after ${retell(log)}`);
      const undone = press(layout, previous);
      expectRow("Undo", undone, { blocks: previous, previous: blocks });
      expectRow("Undo twice", press(undone, blocks), { rev: rev + 2 });
    }
    if (suggestion !== null) {
      expectRow("Use view", press(layout, suggestion), {
        blocks: suggestion, previous: suggestion === blocks ? previous : blocks,
      });
      const again = arrange(layout, revision, suggest(suggestion, revision), VOICE);
      must(!again.ok && again.code === "busy", () => `the same suggestion counted twice after ${retell(log)}`);
    }
  }
  expect([...tried].sort()).toEqual(["Dismiss", "Reset", "Undo", "Undo twice", "Use view"]);
});

type Actor = "first window" | "second window" | "voice" | "correction";
type Look = { version: number; revision: number; changes: number };

/** Every different order of these turns. */
function orders(turns: readonly Actor[]): Actor[][] {
  if (turns.length === 0) return [[]];
  return [...new Set(turns)].flatMap((actor) => {
    const at = turns.indexOf(actor);
    return orders([...turns.slice(0, at), ...turns.slice(at + 1)]).map((rest) => [actor, ...rest]);
  });
}

test("in every order of two windows, voice and a correction, a save lands only on what its person was looking at", () => {
  // The windows and voice look on their first turn and send on their second. A correction needs one turn.
  const all = orders([
    "first window", "first window", "second window", "second window", "voice", "voice", "correction",
  ]);
  expect(all).toHaveLength(630);
  const seen = new Set<string>();

  for (const order of all) {
    const story = order.join(", ");
    const looks = new Map<Actor, Look>();
    let layout: Layout | null = null;
    let revision = 1;
    let accepted = 0;
    /** Counts everything that would make a screen old. */
    let changes = 0;
    for (const actor of order) {
      if (actor === "correction") {
        revision += 1;
        changes += 1;
        continue;
      }
      const look = looks.get(actor);
      if (look === undefined) {
        looks.set(actor, { version: accepted, revision, changes });
        continue;
      }
      const before: Layout | null = layout;
      const isVoice = actor === "voice";
      const blocks = isVoice ? "runs" : actor === "first window" ? "proofs" : "changes";
      const command = isVoice ? suggest(blocks, look.revision) : save(blocks, look.version, look.revision);
      const step: LayoutStep = arrange(before, revision, command, isVoice ? VOICE : PERSON);
      // Voice cannot see the saved view, so only a new coding revision makes its suggestion old.
      const isCurrent = isVoice ? look.revision === revision : look.changes === changes;
      const got = step.ok ? "accepted" : step.code;
      must(got === (isCurrent ? "accepted" : "stale_subject"), () => `${actor} was ${got} in the order ${story}`);
      seen.add(`${actor} ${got}`);
      if (!step.ok) continue;
      if (!isVoice) {
        must(step.layout.blocks === blocks && step.layout.previous === (before?.blocks ?? ""), () =>
          `${actor} replaced a view that Undo cannot restore in the order ${story}`);
      }
      layout = step.layout;
      accepted += 1;
      changes += 1;
      must(step.layout.rev === accepted, () => `the version skipped or repeated a number in the order ${story}`);
    }
  }
  expect([...seen].sort()).toEqual([
    "first window accepted", "first window stale_subject", "second window accepted", "second window stale_subject",
    "voice accepted", "voice stale_subject",
  ]);
});

// What the host reads

test("a frame is a command only with exactly its own fields", () => {
  const on: Subject = { task: TASK, revision: 2 };
  const saving = { version: 3, blocks: "proofs" };
  expect(readLayoutCommand("task.layout", saving, on)).toEqual({ t: "layout", ...on, ...saving });
  expect(readLayoutCommand("task.layout", { version: 0, blocks: "" }, on)).toEqual({ t: "layout", ...on, version: 0, blocks: "" });
  expect(readLayoutCommand("task.suggest", { blocks: "proofs" }, on)).toEqual({ t: "suggest", ...on, blocks: "proofs" });

  const refused: ReadonlyArray<readonly [why: string, tag: string, payload: unknown, subject?: Subject]> = [
    ["a save without a task", "task.layout", saving],
    ["a suggestion without a task", "task.suggest", { blocks: "proofs" }],
    ["a tag without its prefix", "layout", saving, on],
    ["a tag in capitals", "task.LAYOUT", saving, on],
    ["an unknown tag", "task.arrange", saving, on],
    ["a save without a version", "task.layout", { blocks: "proofs" }, on],
    ["a save without blocks", "task.layout", { version: 3 }, on],
    ["a save with a field too many", "task.layout", { ...saving, previous: "" }, on],
    ["a suggestion with a version", "task.suggest", saving, on],
    ["a suggestion of the default", "task.suggest", { blocks: "" }, on],
    ["a repeated block", "task.layout", { version: 3, blocks: "runs,runs" }, on],
    ["blocks as a list", "task.layout", { version: 3, blocks: ["proofs"] }, on],
    ["no payload", "task.layout", null, on],
    ["a payload that is text", "task.layout", "proofs", on],
    ["a payload that is a list", "task.suggest", ["proofs"], on],
    ["revision zero", "task.layout", saving, { task: TASK, revision: 0 }],
    ["a task name with a space", "task.layout", saving, { task: "t 1", revision: 2 }],
    ...["t", "task", "revision"].map((name) =>
      [`a payload that names its own ${name}`, "task.layout", { ...saving, [name]: "t1" }, on] as const),
    ...[-1, -0, 1.5, Number.NaN, 2 ** 53, "3", null].map((version) =>
      [`version ${Object.is(version, -0) ? "-0" : show(version)}`, "task.layout", { version, blocks: "proofs" }, on] as const),
  ];
  const passed = refused.filter(([, tag, payload, subject]) => readLayoutCommand(tag, payload, subject) !== null);
  expect(passed.map(([why]) => why)).toEqual([]);
});

test("a stored row counts only with exactly its five fields", () => {
  const row = { id: TASK, rev: 4, blocks: "", previous: null, suggestion: null };
  const good: unknown[] = [
    row, { ...row, previous: "" }, { ...row, blocks: "runs", previous: "", suggestion: "runs" },
    { ...row, blocks: NAMES.join(","), previous: "proofs", suggestion: "changes,proofs" },
  ];
  expect(good.filter((value) => !isLayout(value))).toEqual([]);

  const without = (name: string) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== name));
  const bad: unknown[] = [
    null, [], "", ...Object.keys(row).map(without), { ...row, table: "layouts" },
    { ...row, id: "" }, { ...row, id: 1 }, { ...row, rev: 0 }, { ...row, rev: -1 }, { ...row, rev: 1.5 }, { ...row, rev: "4" },
    { ...row, blocks: null }, { ...row, blocks: "runs,runs" }, { ...row, blocks: "Runs" },
    { ...row, previous: undefined }, { ...row, previous: "text" },
    { ...row, suggestion: undefined }, { ...row, suggestion: "" }, { ...row, suggestion: "runs," },
  ];
  expect(bad.filter((value) => isLayout(value))).toEqual([]);
});

test("the frames in protocol/LAYOUT.md are canonical, and each follows from the one before", async () => {
  const document = await Bun.file(new URL("../../protocol/LAYOUT.md", import.meta.url)).text();
  const lines = Array.from(document.matchAll(/^```(?:submit|delta)\n(.+)\n```$/gm), ([, line = ""]) => line);
  expect(lines).toHaveLength(3);
  const [first = "", second = "", third = ""] = lines;
  const read = (line: string): LayoutCommand => {
    const frame = decodeClient(line);
    const command = frame.t === "submit" ? readLayoutCommand(frame.tag, frame.payload, frame.expect) : null;
    if (command === null) throw new Error(`the host would refuse the documented frame ${line}`);
    return command;
  };

  const saving = read(first);
  const saved = arrange(null, saving.revision, saving, PERSON);
  const shown = decodeHost(second);
  if (!saved.ok || shown.t !== "delta") throw new Error("expected an accepted save and then its delta");
  const { layout } = saved;
  expect(shown.changes).toEqual([{ table: "layouts", id: layout.id, rev: layout.rev, row: layout }]);

  const suggesting = read(third);
  expect(arrange(layout, suggesting.revision, suggesting, VOICE))
    .toEqual({ ok: true, layout: { ...layout, rev: layout.rev + 1, suggestion: suggesting.blocks } });
  for (const name of NAMES) expect(document).toContain(`| \`${name}\` |`);
});
