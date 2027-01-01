//! A layout that stands just inside the documented limits, and what the engine promises at that
//! size. These tests count copies, saves and launches instead of time, so they say the same on
//! every computer. `surface/bench.rs` measures time with the same layout.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::rc::Rc;

use serde_json::{Value, json};

use super::expr::{self, Fuel, Scope};
use super::ir::{self, Bundle, Step};
use super::reduce::{self, Local};
use super::runtime::{Call, Effect, Engine, Stored};
use super::{Files, Trigger, canonical_hash, steps_for};

/// The one instance of [`sample`], which belongs to no repository or task.
pub(crate) const INSTANCE: &str = "sample@global";

/// How many numbers the log of [`sample`] keeps. It is more than the 64 bindings that can wait
/// with one flow, so a test that looks after every flow sees each of them.
pub(crate) const LOG: usize = 128;

/// Texts and bytes of state that bring [`sample`] just inside the limits of 4,000 elements and
/// 256 KiB, with room for what the tests write.
pub(crate) const NEAR: (usize, usize) = (3_800, 248 * 1024);

const MANIFEST: &str = r#"{
  "surface": 1, "id": "sample", "version": "1.0.0", "title": "Sample", "instance": "global",
  "grants": ["terminal.run"],
  "state": {
    "schemaVersion": 1,
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": ["note", "copied", "typed", "ticks", "bumps", "edits", "launches", "done", "log", "rows"],
      "properties": {
        "note": { "type": "string", "maxLength": 2000 },
        "copied": { "type": "string", "maxLength": 2000 },
        "typed": { "type": "integer", "minimum": 0 },
        "ticks": { "type": "integer", "minimum": 0 },
        "bumps": { "type": "integer", "minimum": 0 },
        "edits": { "type": "integer", "minimum": 0 },
        "launches": { "type": "integer", "minimum": 0 },
        "done": { "type": "integer", "minimum": 0 },
        "log": { "type": "array", "maxItems": "LOG", "items": { "type": "integer", "minimum": 0 } },
        "rows": {
          "type": "array",
          "maxItems": 4000,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["id", "title", "detail"],
            "properties": {
              "id": { "type": "string", "maxLength": 40 },
              "title": { "type": "string", "maxLength": 80 },
              "detail": { "type": "string", "maxLength": 400 }
            }
          }
        }
      }
    }
  },
  "layouts": {
    "compact": {
      "chrome": { "sidebar": false, "header": true, "rail": false },
      "root": {
        "kind": "split",
        "axis": "row",
        "children": [
          { "kind": "view", "view": "desk", "size": { "fr": 3 } },
          { "kind": "part", "part": "terminal", "size": { "fr": 2 }, "props": { "height": 100 } }
        ]
      }
    }
  },
  "commands": [
    {
      "id": "add", "title": "Add",
      "on": [
        { "do": "local.push", "path": "/log", "value": { "$event": "/n" }, "limit": "LOG" },
        { "do": "local.inc", "path": "/edits" }
      ]
    },
    { "id": "bump", "title": "Bump", "key": "cmd-shift-r", "on": [{ "do": "local.inc", "path": "/bumps" }] },
    { "id": "copy", "title": "Copy", "on": [{ "do": "local.set", "path": "/copied", "value": { "$state": "/note" } }] },
    {
      "id": "launch", "title": "Launch",
      "on": [
        { "do": "local.inc", "path": "/launches" },
        { "do": "flow.work", "input": { "n": { "$state": "/launches" } } }
      ]
    }
  ]
}"#;

const DESK: &str = r#"{
  "view": 1, "id": "desk", "title": "Desk",
  "root": {
    "type": "stack",
    "children": [
      {
        "type": "input", "bind": "/note", "label": "Note", "debounce": 100,
        "on": [
          { "do": "local.set", "path": "/note", "value": { "$event": "/value" } },
          { "do": "local.inc", "path": "/typed" }
        ]
      },
      {
        "type": "button", "label": "Copy the note",
        "on": [{ "do": "local.set", "path": "/copied", "value": { "$state": "/note" } }]
      },
      { "type": "timer", "every": 1000, "on": [{ "do": "local.inc", "path": "/ticks" }] },
      {
        "type": "table", "label": "Rows", "height": 200, "rows": { "$state": "/rows" },
        "columns": [
          { "title": "Id", "value": { "$item": "/id" }, "width": 90 },
          { "title": "Title", "value": { "$item": "/title" } }
        ]
      },
      { "type": "scroll", "height": 400, "children": [] }
    ]
  }
}"#;

const WORK: &str = r#"{
  "flow": 1, "id": "work", "title": "Work", "input": { "type": "object" },
  "steps": [{ "id": "run", "run": "terminal.run", "title": "Run the work", "command": ["true"] }],
  "success": [], "failure": []
}"#;

/// The element key of the note of [`sample`] in its view `desk`.
pub(crate) const NOTE: &str = "/root/children/0";

/// A layout with one view and a terminal. The view has a note that sends what is typed, a button,
/// a timer, a table of every row and `texts` lines that each read the state. Its saved state has
/// about `bytes` bytes of rows.
pub(crate) fn sample(texts: usize, bytes: usize) -> (Rc<Bundle>, Stored) {
    let mut rows: Vec<Value> = Vec::new();
    let mut size = 0;
    while size < bytes {
        let n = rows.len();
        let word = format!("detail {n} ");
        let row = json!({
            "id": format!("row-{n}"),
            "title": format!("Row {n} of the sample"),
            "detail": word.repeat(300 / word.len()),
        });
        size += reduce::size(&row) + 1;
        rows.push(row);
    }
    let lines: Vec<Value> = (0..texts)
        .map(|i| {
            let at = format!("/rows/{}/title", i % rows.len().max(1));
            json!({ "type": "text", "text": { "$state": at } })
        })
        .collect();
    let state = |rows: Vec<Value>| {
        json!({
            "note": "", "copied": "", "typed": 0, "ticks": 0, "bumps": 0,
            "edits": 0, "launches": 0, "done": 0, "log": [], "rows": rows,
        })
    };
    let parse = |text: &str| -> Value { serde_json::from_str(text).expect("the sample is JSON") };
    let mut manifest = parse(&MANIFEST.replace("\"LOG\"", &LOG.to_string()));
    manifest["state"]["initial"] = state(Vec::new());
    let mut desk = parse(DESK);
    desk["root"]["children"][4]["children"] = Value::Array(lines);
    let files: Files = [
        ("surface.json", manifest.to_string()),
        ("views/desk.json", desk.to_string()),
        ("flows/work.json", WORK.to_owned()),
    ]
    .into_iter()
    .map(|(name, text)| (name.to_owned(), text.into_bytes()))
    .collect();
    let bundle = ir::parse(&files, &canonical_hash(&files)).unwrap_or_else(|p| panic!("{p:?}"));
    let stored = Stored {
        surface: "sample".into(),
        schema_version: 1,
        rev: 1,
        seq: 0,
        value: state(rows),
    };
    (Rc::new(bundle), stored)
}

/// The sample near its limits, open in an engine.
fn open() -> (Engine, Rc<Bundle>) {
    let (bundle, stored) = sample(NEAR.0, NEAR.1);
    let mut engine = Engine::default();
    let effects = engine.open(INSTANCE, bundle.clone(), Some(stored)).unwrap();
    assert!(effects.is_empty(), "{effects:?}");
    (engine, bundle)
}

fn steps(bundle: &Bundle, command: &str) -> Vec<Step> {
    let trigger = Trigger::Command { id: command.into() };
    steps_for(bundle, &trigger, &BTreeSet::new()).expect("the sample has this command")
}

fn run(engine: &mut Engine, bundle: &Bundle, command: &str, event: Value) -> Vec<Effect> {
    engine.dispatch(INSTANCE, &steps(bundle, command), &event, &json!({}), false)
}

fn saves(effects: &[Effect]) -> Vec<&Stored> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::Save { stored, .. } => Some(stored),
            _ => None,
        })
        .collect()
}

fn calls(effects: &[Effect]) -> Vec<&Call> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::Call(call) => Some(call),
            _ => None,
        })
        .collect()
}

fn launch(engine: &mut Engine, bundle: &Bundle) -> Call {
    let effects = run(engine, bundle, "launch", json!({}));
    let started = calls(&effects);
    assert_eq!(started.len(), 1, "{effects:?}");
    started[0].clone()
}

#[test]
fn the_sample_stands_just_inside_the_limits() {
    let (bundle, stored) = sample(NEAR.0, NEAR.1);
    let Ok(desk) = &bundle.views["desk"] else {
        panic!("the view is inside its limits")
    };
    assert!(
        desk.nodes > NEAR.0 && desk.nodes <= ir::MAX_NODES,
        "{} elements",
        desk.nodes
    );
    let size = reduce::size(&stored.value);
    assert!(
        size >= NEAR.1 && size + 6 * 1024 <= reduce::MAX_STATE,
        "{size} bytes of state leave no room for the tests"
    );
    assert!(reduce::check(&bundle.manifest.schema, &stored.value).is_empty());
}

/// Drawing, committing and remembering share one value. Only a change pays for a copy.
#[test]
fn what_changes_nothing_copies_nothing() {
    let (mut engine, bundle) = open();
    let shown = engine.shared(INSTANCE).unwrap();
    let same = |engine: &Engine| {
        Rc::ptr_eq(&shown, &engine.shared(INSTANCE).unwrap())
            && std::ptr::eq(engine.committed(INSTANCE).unwrap().1, &*shown)
    };
    assert!(same(&engine), "a frame and the engine hold one value");

    let studio = [Step::Studio(ir::Studio::StashPrompt)];
    let effects = engine.dispatch(INSTANCE, &studio, &json!({}), &json!({}), false);
    assert!(matches!(effects.as_slice(), [Effect::Studio(..)]));
    assert!(same(&engine), "a Studio action leaves the state alone");

    let again = [Step::Local(Local::Set {
        path: json!("/note"),
        value: json!(""),
    })];
    let effects = engine.dispatch(INSTANCE, &again, &json!({}), &json!({}), false);
    assert!(effects.is_empty(), "{effects:?}");
    assert!(same(&engine), "an edit to the same value is no edit");

    let effects = run(&mut engine, &bundle, "add", json!({ "n": 7 }));
    assert_eq!(saves(&effects).len(), 1);
    let (rev, committed) = engine.committed(INSTANCE).unwrap();
    assert_eq!((rev, &committed["log"]), (2, &json!([7])));
    assert!(
        std::ptr::eq(committed, &*engine.shared(INSTANCE).unwrap()),
        "after an edit they share the new value"
    );
    assert_eq!(shown["log"], json!([]), "a frame keeps what it drew");
}

/// Sixty-four edits wait behind one flow. All of them commit, in order, with one save after the
/// flow's own, and the one that had no room was refused in words.
#[test]
fn a_full_queue_commits_in_order_with_one_save() {
    let (mut engine, bundle) = open();
    let call = launch(&mut engine, &bundle);
    for n in 0..64 {
        assert!(!engine.full(INSTANCE));
        let effects = run(&mut engine, &bundle, "add", json!({ "n": n }));
        assert!(
            matches!(effects.as_slice(), [Effect::Notice(n)] if n.contains("runs next")),
            "{effects:?}"
        );
    }
    assert!(engine.full(INSTANCE));
    let refused = run(&mut engine, &bundle, "add", json!({ "n": 64 }));
    assert!(
        matches!(refused.as_slice(), [Effect::Notice(n)] if n.contains("Too many actions wait")),
        "{refused:?}"
    );
    assert_eq!(engine.waiting(INSTANCE), 64);

    let done = [json!({ "op": "replace", "path": "/done", "value": 1 })];
    let effects = engine.settle(&call.execution, true, &done, None);
    let saved = saves(&effects);
    assert_eq!(
        saved.len(),
        2,
        "one for the flow and one for all that waited"
    );
    assert_eq!(
        (&saved[0].value["done"], &saved[0].value["log"]),
        (&json!(1), &json!([])),
        "the flow's result is saved on its own"
    );
    let all: Vec<u64> = (0..64).collect();
    assert_eq!(saved[1].value["log"], json!(all));
    assert_eq!(saved[1].value["edits"], 64);
    let (rev, committed) = engine.committed(INSTANCE).unwrap();
    assert_eq!((saved[1].rev, &saved[1].value), (rev, committed));

    assert!(
        engine.settle(&call.execution, true, &done, None).is_empty(),
        "a repeated answer changes nothing"
    );
    assert_eq!(engine.committed(INSTANCE).unwrap().0, rev);
}

/// A launch that waited starts once. What came after it waits again, and the sequence number is
/// saved before the call, so no restart can use its id twice.
#[test]
fn a_waiting_launch_starts_once_and_the_rest_waits_for_it() {
    let (mut engine, bundle) = open();
    let first = launch(&mut engine, &bundle);
    run(&mut engine, &bundle, "add", json!({ "n": 1 }));
    run(&mut engine, &bundle, "launch", json!({}));
    run(&mut engine, &bundle, "add", json!({ "n": 2 }));

    let effects = engine.settle(&first.execution, true, &[], None);
    let started = calls(&effects);
    assert_eq!(started.len(), 1, "{effects:?}");
    let second = started[0].clone();
    assert_ne!(second.execution, first.execution);
    let saved = effects
        .iter()
        .rposition(|e| matches!(e, Effect::Save { stored, .. } if stored.seq == second.seq))
        .expect("the sequence number is saved");
    let called = effects
        .iter()
        .position(|e| matches!(e, Effect::Call(_)))
        .unwrap();
    assert!(saved < called, "the save comes before the call");
    assert_eq!(engine.waiting(INSTANCE), 1);
    assert!(
        matches!(effects.last(), Some(Effect::Notice(n)) if n.contains("Your action runs next")),
        "{effects:?}"
    );

    let effects = engine.settle(&second.execution, true, &[], None);
    assert!(calls(&effects).is_empty());
    let (_, state) = engine.committed(INSTANCE).unwrap();
    assert_eq!(
        (&state["log"], &state["launches"]),
        (&json!([1, 2]), &json!(2))
    );
}

/// A binding that waited reads what is true when it runs.
#[test]
fn a_waiting_binding_reads_the_context_of_the_moment_it_runs() {
    let (mut engine, bundle) = open();
    let call = launch(&mut engine, &bundle);
    let note = [Step::Local(Local::Set {
        path: json!("/note"),
        value: json!({ "$context": "/task/phase" }),
    })];
    let then = json!({ "task": { "phase": "working" } });
    engine.dispatch(INSTANCE, &note, &json!({}), &then, false);
    assert_eq!(engine.waited(&call.execution), [&then]);
    assert!(engine.waited("another execution").is_empty());

    // A list that does not match what waits is not applied to the wrong binding.
    engine.refresh(&call.execution, Vec::new());
    assert_eq!(engine.waited(&call.execution), [&then]);
    let now = json!({ "task": { "phase": "review" } });
    engine.refresh(&call.execution, vec![now]);
    engine.settle(&call.execution, true, &[], None);
    assert_eq!(engine.view(INSTANCE).unwrap()["note"], "review");
}

/// The quick upper bound of a patch never changes the answer. The limit holds to the byte, and
/// operations that replace each other do not add up.
#[test]
fn a_patch_is_measured_to_the_byte() {
    let state = json!({ "a": "" });
    let room = reduce::MAX_STATE - reduce::size(&state);
    let with = |len: usize| {
        let op = json!({ "op": "replace", "path": "/a", "value": "x".repeat(len) });
        reduce::patch(&state, &[op])
    };
    assert_eq!(reduce::size(&with(room).unwrap()), reduce::MAX_STATE);
    let error = with(room + 1).unwrap_err();
    assert!(error.0.contains("operation 0 "), "{error:?}");

    let many: Vec<Value> = (0..64)
        .map(|_| json!({ "op": "replace", "path": "/a", "value": "x".repeat(16 * 1024) }))
        .collect();
    let next = reduce::patch(&state, &many).unwrap();
    assert_eq!(reduce::size(&next), reduce::size(&state) + 16 * 1024);
}

#[test]
fn a_mismatch_deep_in_the_state_names_its_place() {
    let schema = json!({
        "type": "object",
        "properties": {
            "a/b": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["n"],
                    "properties": { "n": { "type": "integer", "title": "Count" } },
                },
            },
        },
    });
    let value = json!({ "a/b": [{ "n": 1 }, { "n": "x" }, {}] });
    let found: Vec<(String, String)> = reduce::check(&schema, &value)
        .into_iter()
        .map(|m| (m.pointer, m.message))
        .collect();
    let expected = [
        ("/a~1b/1/n", "Count must be a whole number."),
        ("/a~1b/2/n", "Count is required."),
    ];
    assert_eq!(
        found,
        expected.map(|(at, message)| (at.to_owned(), message.to_owned()))
    );
}

/// A view reads the same lists many times in one drawing. A read points into the state.
#[test]
fn a_read_borrows_from_the_state() {
    let (_, stored) = sample(1, 8 * 1024);
    let null = Value::Null;
    let scope = Scope::new(&stored.value, &null, &null);
    let rows = json!({ "$state": "/rows" });
    let Cow::Borrowed(seen) = expr::see(&rows, scope, &mut Fuel::default()).unwrap() else {
        panic!("a read makes no copy")
    };
    assert!(std::ptr::eq(seen, &stored.value["rows"]));
    let chosen = json!({ "$if": [true, { "$get": [{ "$state": "/rows" }, 0] }, null] });
    let Cow::Borrowed(seen) = expr::see(&chosen, scope, &mut Fuel::default()).unwrap() else {
        panic!("neither does a choice of one")
    };
    assert!(std::ptr::eq(seen, &stored.value["rows"][0]));
}
