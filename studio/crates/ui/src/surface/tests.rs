//! Pure tests of Surfaces. They need no window, so they also describe the contract.

use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

use serde_json::{Value, json};

use super::expr::{Fuel, Scope as ExprScope, eval};
use super::ir::{self, Bundle, Kind};
use super::layout::{self, Axis, Class, Env, Node, Part, Rect, Tree};
use super::reduce::{self, Local};
use super::runtime::{Effect, Engine, Stored, UNAPPLIED, execution_id, migrate};
use super::slots::{self, Chord, Item, SlotName};
use super::*;

fn example_bundle(id: &str) -> Rc<Bundle> {
    Rc::new(
        example(id)
            .unwrap()
            .bundle()
            .unwrap_or_else(|p| panic!("{id}: {p:?}")),
    )
}

fn files(pairs: &[(&str, &str)]) -> Files {
    pairs
        .iter()
        .map(|(n, t)| ((*n).to_owned(), t.as_bytes().to_vec()))
        .collect()
}

const MINIMAL: &str = r#"{
  "surface": 1, "id": "mini", "version": "1.0.0", "title": "Mini",
  "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": {} },
  "layouts": { "compact": { "root": { "kind": "view", "view": "main" } } }
}"#;

fn view(root: &str) -> String {
    format!(r#"{{ "view": 1, "id": "main", "title": "Main", "root": {root} }}"#)
}

fn env<'a>(
    width: f32,
    height: f32,
    tabs: &'a HashMap<String, usize>,
    natural: &'a dyn Fn(&Node, Axis) -> f32,
) -> Env<'a> {
    Env {
        width,
        height,
        sidebar_hidden: false,
        rail_entries: false,
        header: layout::TITLE + 1.,
        banner: 0.,
        task: true,
        route: "thread",
        tabs,
        natural,
    }
}

/// Today's controls.rs geometry, written out: the sidebar is 236 wide from a 940-wide window,
/// the title row is 44 plus its rule, and an open terminal takes 38% of the window height.
fn legacy(width: f32, height: f32, terminal: bool) -> (Option<Rect>, Rect, Option<Rect>) {
    let sidebar = (width >= 940.).then_some(Rect {
        x: 0.,
        y: 0.,
        w: 236.,
        h: height,
    });
    let x = sidebar.map_or(0., |s| s.w);
    let top = 45.;
    let panel = if terminal { height * 0.38 } else { 0. };
    let conversation = Rect {
        x,
        y: top,
        w: width - x,
        h: height - top - panel,
    };
    let terminal = terminal.then_some(Rect {
        x,
        y: height - panel,
        w: width - x,
        h: panel,
    });
    (sidebar, conversation, terminal)
}

fn close(a: Option<Rect>, b: Option<Rect>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => [a.x - b.x, a.y - b.y, a.w - b.w, a.h - b.h]
            .iter()
            .all(|d| d.abs() < 0.01),
        (None, None) => true,
        _ => false,
    }
}

#[test]
fn studio_coding_is_a_surface_with_golden_parity() {
    let coding = coding();
    assert_eq!(coding.id(), CODING);
    assert!(coding.manifest.grants.is_empty());
    let tabs = HashMap::new();
    for width in [390., 720., 1280.] {
        for height in [544., 900.] {
            for open in [false, true] {
                let natural = move |node: &Node, axis: Axis| match &node.tree {
                    Tree::Part {
                        part: Part::Terminal,
                        ..
                    } if open && axis == Axis::Column => height * 0.38,
                    _ => 0.,
                };
                let (layout, class) = coding.manifest.layouts.pick(Class::of(width)).unwrap();
                assert_eq!(
                    class,
                    Class::of(width),
                    "studio.coding has a layout for every class"
                );
                let solved = layout::solve(layout, class, &env(width, height, &tabs, &natural));
                let (sidebar, conversation, terminal) = legacy(width, height, open);
                assert_eq!(solved.sidebar, sidebar, "sidebar at {width}×{height}");
                assert_eq!(
                    solved.header.x,
                    sidebar.map_or(0., |s| s.w),
                    "title row at {width}×{height}"
                );
                assert!(
                    close(solved.part(Part::Conversation), Some(conversation)),
                    "conversation at {width}×{height}"
                );
                let shown = solved.part(Part::Terminal).filter(|r| r.h > 0.);
                assert!(
                    close(shown, terminal),
                    "terminal at {width}×{height} open {open}"
                );
                assert!(solved.overflow.is_empty(), "{:?}", solved.overflow);
            }
        }
    }
}

#[test]
fn every_example_parses_and_fits_every_class_without_overflow() {
    let tabs = HashMap::new();
    let natural = |_: &Node, _: Axis| 0.;
    let mut hashes = BTreeSet::new();
    for embedded in EXAMPLES {
        let bundle = example_bundle(embedded.id);
        assert!(hashes.insert(bundle.hash.clone()));
        assert_eq!(bundle.hash, canonical_hash(&embedded.files()));
        for class in [Class::Compact, Class::Regular, Class::Wide] {
            let (width, height) = class.smallest();
            for height in [height, 900.] {
                let (layout, picked) = bundle.manifest.layouts.pick(class).unwrap();
                let solved = layout::solve(layout, picked, &env(width, height, &tabs, &natural));
                assert!(
                    solved.overflow.is_empty(),
                    "{} overflows at {width}×{height}: {:?}",
                    embedded.id,
                    solved.overflow
                );
                assert!(!solved.leaves.is_empty());
            }
        }
    }
}

#[test]
fn width_classes_and_fallbacks() {
    assert_eq!(Class::of(390.), Class::Compact);
    assert_eq!(Class::of(719.), Class::Compact);
    assert_eq!(Class::of(720.), Class::Regular);
    assert_eq!(Class::of(1279.), Class::Regular);
    assert_eq!(Class::of(1280.), Class::Wide);
    let focus = example_bundle("focus-gauge");
    assert_eq!(
        focus.manifest.layouts.pick(Class::Wide).unwrap().1,
        Class::Regular
    );
    let intake = example_bundle("intake-form");
    assert_eq!(
        intake.manifest.layouts.pick(Class::Compact).unwrap().1,
        Class::Compact
    );
}

#[test]
fn chrome_tabs_overlay_and_rail_place_leaves() {
    let board = example_bundle("release-board");
    let tabs = HashMap::from([("/layouts/compact/root".to_owned(), 2usize)]);
    let natural = |_: &Node, _: Axis| 0.;
    let (layout, class) = board.manifest.layouts.pick(Class::Compact).unwrap();
    let mut e = env(390., 544., &tabs, &natural);
    e.rail_entries = true;
    let solved = layout::solve(layout, class, &e);
    assert!(
        solved.sidebar.is_none(),
        "the release board hides the sidebar"
    );
    let rail = solved.rail.unwrap();
    assert_eq!((rail.x, rail.y, rail.w), (0., 45., layout::RAIL));
    assert_eq!(solved.leaves.len(), 1, "a tab set shows one child");
    let terminal = solved.part(Part::Terminal).unwrap();
    assert_eq!(
        (terminal.x, terminal.y),
        (layout::RAIL, 45. + layout::TAB_BAR)
    );
    let focus = example_bundle("focus-gauge");
    let (layout, class) = focus.manifest.layouts.pick(Class::Regular).unwrap();
    let solved = layout::solve(layout, class, &env(1000., 700., &tabs, &natural));
    let gauge = solved
        .leaves
        .iter()
        .find(|p| matches!(p.node.tree, Tree::View { .. }))
        .unwrap()
        .rect;
    assert_eq!((gauge.w, gauge.h), (300., 360.));
    assert_eq!(gauge.right(), 1000. - 12.);
}

fn scope_test(expr: Value, state: Value) -> Value {
    eval(
        &expr,
        ExprScope::new(&state, &Value::Null, &Value::Null),
        &mut Fuel::default(),
    )
    .unwrap()
}

#[test]
fn expressions_are_deterministic_and_bounded() {
    let state = json!({ "cells": ["X", "X", "X", "", "O", "O", "", "", ""] });
    let win = json!({"$any": {"in": [[0, 1, 2], [3, 4, 5]], "where": {"$and": [
        {"$ne": [{"$get": [{"$state": "/cells"}, {"$it": "/0"}]}, ""]},
        {"$eq": [{"$get": [{"$state": "/cells"}, {"$it": "/0"}]}, {"$get": [{"$state": "/cells"}, {"$it": "/1"}]}]},
        {"$eq": [{"$get": [{"$state": "/cells"}, {"$it": "/1"}]}, {"$get": [{"$state": "/cells"}, {"$it": "/2"}]}]}
    ]}}});
    assert_eq!(scope_test(win, state.clone()), json!(true));
    assert_eq!(
        scope_test(
            json!({"$count": {"in": {"$state": "/cells"}, "where": {"$eq": [{"$it": ""}, "O"]}}}),
            state.clone()
        ),
        json!(2)
    );
    assert_eq!(
        scope_test(json!({"$concat": ["r", {"$add": [1, 2.0]}]}), Value::Null),
        json!("r3")
    );
    assert_eq!(
        scope_test(json!({"$path": ["lanes", 2, "a/b"]}), Value::Null),
        json!("/lanes/2/a~1b")
    );
    assert_eq!(
        scope_test(json!({"$lit": {"$state": "/x"}}), Value::Null),
        json!({"$state": "/x"})
    );
    let spin = json!({"$map": {"in": {"$range": 4096}, "to": {"$map": {"in": {"$range": 4096}, "to": 1}}}});
    let none = Value::Null;
    let error = eval(
        &spin,
        ExprScope::new(&none, &none, &none),
        &mut Fuel::default(),
    )
    .unwrap_err();
    assert!(error.0.contains("fuel"));
    assert!(
        eval(
            &json!({"$div": [1, 0]}),
            ExprScope::new(&none, &none, &none),
            &mut Fuel::default()
        )
        .is_err()
    );
    assert_eq!(
        expr::check(&json!({"a": [{"$nope": 1}]}), ""),
        Some((
            "/a/0/$nope".into(),
            "$nope is not an operator of Surfaces version 1.".into()
        ))
    );
}

fn apply(op: Local, state: &mut Value, event: Value) -> Result<(), String> {
    reduce::apply(&op, state, &event, &Value::Null, &mut Fuel::default()).map_err(|f| f.0)
}

#[test]
fn reducers_change_one_place_each() {
    let mut s = json!({ "a": { "n": 1 }, "list": [1, 2, 3], "flag": false, "lanes": [{ "cards": ["x", "y"] }, { "cards": [] }] });
    apply(
        Local::Set {
            path: json!("/a/m"),
            value: json!({"$event": "/v"}),
        },
        &mut s,
        json!({"v": 7}),
    )
    .unwrap();
    apply(
        Local::Merge {
            path: json!("/a"),
            value: json!({"k": true}),
        },
        &mut s,
        Value::Null,
    )
    .unwrap();
    apply(
        Local::Push {
            path: json!("/list"),
            value: json!(4),
            limit: Some(3),
        },
        &mut s,
        Value::Null,
    )
    .unwrap();
    apply(
        Local::Remove {
            path: json!("/list"),
            matching: Some(json!({"$eq": [{"$item": ""}, 3]})),
        },
        &mut s,
        Value::Null,
    )
    .unwrap();
    apply(
        Local::Toggle {
            path: json!("/flag"),
        },
        &mut s,
        Value::Null,
    )
    .unwrap();
    apply(
        Local::Inc {
            path: json!("/a/n"),
            by: Some(json!(10)),
            min: None,
            max: Some(json!(5)),
        },
        &mut s,
        Value::Null,
    )
    .unwrap();
    apply(
        Local::Move {
            from: json!("/lanes/0/cards"),
            index: json!(1),
            into: Some(json!("/lanes/1/cards")),
            at: Some(json!(0)),
        },
        &mut s,
        Value::Null,
    )
    .unwrap();
    assert_eq!(
        s,
        json!({ "a": { "n": 5, "m": 7, "k": true }, "list": [2, 4], "flag": true, "lanes": [{ "cards": ["x"] }, { "cards": ["y"] }] })
    );
    assert!(
        apply(
            Local::Set {
                path: json!("/missing/deep"),
                value: json!(1)
            },
            &mut s,
            Value::Null
        )
        .is_err()
    );
    assert!(
        apply(
            Local::Toggle {
                path: json!("/list")
            },
            &mut s,
            Value::Null
        )
        .is_err()
    );
}

#[test]
fn patches_are_atomic() {
    let state = json!({ "lanes": [{ "cards": [{ "id": "a" }] }, { "cards": [] }] });
    let ok = reduce::patch(
        &state,
        &[
            json!({"op": "test", "path": "/lanes/0/cards/0/id", "value": "a"}),
            json!({"op": "add", "path": "/lanes/0/cards/0/log", "value": "done"}),
            json!({"op": "move", "from": "/lanes/0/cards/0", "path": "/lanes/1/cards/0"}),
            json!({"op": "copy", "from": "/lanes/1/cards/0/id", "path": "/last"}),
        ],
    )
    .unwrap();
    assert_eq!(
        ok,
        json!({ "lanes": [{ "cards": [] }, { "cards": [{ "id": "a", "log": "done" }] }], "last": "a" })
    );
    let stale = reduce::patch(
        &state,
        &[
            json!({"op": "remove", "path": "/lanes/0"}),
            json!({"op": "test", "path": "/lanes/0/cards/0/id", "value": "a"}),
        ],
    );
    assert!(stale.unwrap_err().0.contains("changed"));
}

#[test]
fn the_schema_subset_names_each_mismatch() {
    let intake = example_bundle("intake-form");
    let schema = intake
        .manifest
        .schema
        .pointer("/properties/intake")
        .unwrap();
    let found = reduce::check(schema, &json!({ "severity": "urgent", "estimate": 99 }));
    let pointers: BTreeSet<_> = found.iter().map(|m| m.pointer.as_str()).collect();
    assert_eq!(
        pointers,
        BTreeSet::from(["/title", "/severity", "/estimate"])
    );
    assert!(found.iter().any(|m| m.message == "Title is required."));
    assert!(
        reduce::check(
            schema,
            &json!({ "title": "Crash", "severity": "high", "estimate": 3 })
        )
        .is_empty()
    );
    let closed = &example_bundle("tic-tac-toe").manifest.schema;
    assert!(!reduce::check(closed, &json!({ "cells": [], "turn": "X", "winner": "", "score": {"X": 0, "O": 0, "draw": 0}, "extra": 1 })).is_empty());
}

#[test]
fn limits_draw_an_error_tile_and_code_is_refused() {
    let many = format!(
        r#"{{"type": "stack", "children": [{}]}}"#,
        vec![r#"{"type": "text", "text": "x"}"#; 4_001].join(",")
    );
    let bundle = ir::parse(
        &files(&[("surface.json", MINIMAL), ("views/main.json", &view(&many))]),
        "h",
    )
    .unwrap();
    assert_eq!(
        bundle.views["main"],
        Err("This view has more than 4,000 elements.".into())
    );
    let mut deep = r#"{"type": "text", "text": "x"}"#.to_owned();
    for _ in 0..33 {
        deep = format!(r#"{{"type": "stack", "children": [{deep}]}}"#);
    }
    let bundle = ir::parse(
        &files(&[("surface.json", MINIMAL), ("views/main.json", &view(&deep))]),
        "h",
    )
    .unwrap();
    assert_eq!(
        bundle.views["main"],
        Err("This view is nested deeper than 32 levels.".into())
    );
    let big = format!(
        r#"{{"type": "text", "text": "{}"}}"#,
        "x".repeat(300 * 1024)
    );
    let bundle = ir::parse(
        &files(&[("surface.json", MINIMAL), ("views/main.json", &view(&big))]),
        "h",
    )
    .unwrap();
    assert_eq!(
        bundle.views["main"],
        Err("This view is larger than 256 KiB.".into())
    );

    let text = r#"{"type": "text", "text": "x"}"#;
    let problems = ir::parse(
        &files(&[
            ("surface.json", MINIMAL),
            ("views/main.json", &view(text)),
            ("flows/run.ts", "import 'node:fs'"),
        ]),
        "h",
    )
    .unwrap_err();
    assert!(
        problems
            .iter()
            .any(|p| p.file == "flows/run.ts" && p.message.contains("never runs code"))
    );
}

#[test]
fn problems_are_located_and_grants_must_be_declared() {
    let flow = r#"{"flow": 1, "id": "go", "title": "Go", "steps": [{"id": "t", "run": "terminal.run", "title": "T", "command": ["sh", "-c", "curl x"]}], "success": []}"#;
    let manifest = MINIMAL.replace(
        r#""title": "Mini","#,
        r#""title": "Mini", "grants": ["net"],"#,
    );
    let problems = ir::parse(
        &files(&[
            ("surface.json", &manifest),
            ("views/main.json", &view(r#"{"type": "nope"}"#)),
            ("flows/go.json", flow),
        ]),
        "h",
    )
    .unwrap_err();
    let at: Vec<_> = problems
        .iter()
        .map(|p| format!("{} {}", p.file, p.pointer))
        .collect();
    assert!(at.contains(&"surface.json /grants/0".to_owned()), "{at:?}");
    assert!(
        at.contains(&"views/main.json /root/type".to_owned()),
        "{at:?}"
    );
    assert!(at.contains(&"flows/go.json /steps/0".to_owned()), "{at:?}");
    assert!(!ir::valid_command(&["/bin/sh".into()]));
    assert!(!ir::valid_command(&["bun".into(), "te\u{7}st".into()]));
    assert!(ir::valid_command(&[
        "bun".into(),
        "test".into(),
        "--bail".into()
    ]));
    assert!(
        ir::safe_path("docs/CHANGELOG.md")
            && !ir::safe_path("../secret")
            && !ir::safe_path("/etc/passwd")
    );
    let reserved = MINIMAL.replace(r#""id": "mini""#, r#""id": "studio-x""#);
    assert!(
        ir::parse(
            &files(&[
                ("surface.json", &reserved),
                ("views/main.json", &view(r#"{"type": "text", "text": "x"}"#))
            ]),
            "h"
        )
        .is_err()
    );
}

fn listing(bundle: Rc<Bundle>) -> Listing {
    Listing {
        bundle,
        origin: Origin::Installed,
    }
}

#[test]
fn defaults_resolve_task_path_home_user_then_studio() {
    let board = example_bundle("release-board");
    let game = example_bundle("tic-tac-toe");
    let mut catalog = Catalog {
        listings: vec![listing(board), listing(game)],
        ..Catalog::default()
    };
    let place = Place {
        task: Some("t1"),
        repo: Some("orchard"),
        path: Some("docs/a.md"),
    };
    assert_eq!(resolve(&catalog, place).1, Reason::BuiltIn);
    catalog
        .defaults
        .set(Scope::User, Some("tic-tac-toe".into()));
    assert_eq!(
        resolve(&catalog, place).0.unwrap().bundle.id(),
        "tic-tac-toe"
    );
    catalog
        .defaults
        .set(Scope::Home, Some("release-board".into()));
    assert_eq!(
        resolve(&catalog, place).1,
        Reason::User,
        "home applies only without a task"
    );
    assert_eq!(
        resolve(
            &catalog,
            Place {
                task: None,
                ..place
            }
        )
        .1,
        Reason::Home
    );
    catalog.defaults.set(
        Scope::Path("orchard/**".into()),
        Some("release-board".into()),
    );
    assert_eq!(
        resolve(&catalog, place).1,
        Reason::Path("orchard/**".into())
    );
    catalog
        .defaults
        .set(Scope::Task("t1".into()), Some(CODING.into()));
    let (found, reason, _) = resolve(&catalog, place);
    assert!(
        found.is_none() && reason == Reason::Task,
        "a task can choose Studio's layout"
    );
    catalog
        .defaults
        .set(Scope::Task("t1".into()), Some("gone".into()));
    let (found, reason, skipped) = resolve(&catalog, place);
    assert_eq!(
        (found.unwrap().bundle.id(), reason),
        ("release-board", Reason::Path("orchard/**".into()))
    );
    assert_eq!(
        skipped,
        vec!["gone is not installed or could not load.".to_owned()]
    );
    catalog.defaults.drop_surface("release-board");
    assert_eq!(
        resolve(&catalog, place).0.unwrap().bundle.id(),
        "tic-tac-toe"
    );
    // The same missing Surface chosen for the task and everywhere is skipped with one sentence.
    catalog.defaults.set(Scope::User, Some("gone".into()));
    let (found, reason, skipped) = resolve(&catalog, place);
    assert!(found.is_none() && reason == Reason::BuiltIn);
    assert_eq!(
        skipped,
        vec!["gone is not installed or could not load.".to_owned()]
    );
}

#[test]
fn globs_respect_folders() {
    assert!(glob("orchard/**", "orchard/"));
    assert!(glob("orchard/**", "orchard/docs/a.md"));
    assert!(glob("orchard/*.md", "orchard/a.md"));
    assert!(!glob("orchard/*.md", "orchard/docs/a.md"));
    assert!(glob("orch?rd", "orchard"));
    assert!(!glob("orchard", "orchards"));
    assert!(!glob(&"*".repeat(40), &"a".repeat(600)));
}

#[test]
fn chords_are_parsed_reserved_and_merged_deterministically() {
    assert!(
        Chord::parse("r").is_err(),
        "typing keys stay with the person"
    );
    assert!(Chord::parse("cmd-cmd-r").is_err());
    assert!(Chord::parse("f5").is_ok());
    assert!(
        Chord::parse("cmd-shift-p").unwrap().reserved(),
        "the palette is reserved"
    );
    assert!(
        Chord::parse("ctrl-k").unwrap().reserved(),
        "Ctrl is the secondary modifier off a Mac"
    );
    let run = Chord::parse("cmd-shift-r").unwrap();
    assert!(!run.reserved());
    assert!(run.matches("r", true, true, false, false, true));
    assert!(run.matches("r", false, false, true, false, true));
    assert!(!run.matches("r", true, false, true, false, true));
    assert_eq!(run.label(true), "⇧⌘R");

    let entry = |id: &str, order| slots::Entry {
        slot: SlotName::Header,
        id: id.into(),
        order,
        mounted: None,
        content: slots::Content::View("v".into()),
    };
    let (a, b, c) = (entry("b", 250), entry("a", 250), entry("z", 100));
    let merged = slots::merge(&[("models", 100), ("state", 300)], &[&a, &b, &c]);
    let names: Vec<String> = merged
        .iter()
        .map(|i| match i {
            Item::Builtin(n) => (*n).to_owned(),
            Item::Entry(e) => e.id.clone(),
        })
        .collect();
    assert_eq!(names, ["models", "z", "a", "b", "state"]);
}

#[test]
fn mount_scoped_commands_exist_only_while_their_view_is_drawn() {
    let board = example_bundle("release-board");
    let none = slots::active(&board, &BTreeSet::new());
    assert!(none.commands.is_empty() && none.keys.is_empty());
    let mounted = BTreeSet::from(["board".to_owned()]);
    let active = slots::active(&board, &mounted);
    let titles: Vec<_> = active.commands.iter().map(|c| c.title.as_str()).collect();
    assert_eq!(
        titles,
        [
            "Release: test local checkout",
            "Release: move every card back to To do"
        ]
    );
    assert_eq!(active.keys.len(), 1);
    assert_eq!(active.slot(SlotName::Header).len(), 1);
    assert!(
        steps_for(
            &board,
            &Trigger::Command {
                id: "run-checks".into()
            },
            &BTreeSet::new()
        )
        .is_none()
    );
}

#[test]
fn a_slot_entry_id_names_one_entry_so_drawing_ids_never_repeat() {
    let manifest = MINIMAL.replace(
        r#""title": "Mini","#,
        r#""title": "Mini", "slots": [{ "slot": "header", "id": "tally", "order": 100, "label": "Tally", "on": [] }],"#,
    );
    let main = r#"{ "view": 1, "id": "main", "title": "Main", "root": {"type": "text", "text": "x"},
        "slots": [{ "slot": "header", "id": "tally", "order": 50, "view": "main" }] }"#;
    let side = r#"{ "view": 1, "id": "side", "title": "Side", "root": {"type": "text", "text": "y"},
        "slots": [{ "slot": "rail", "id": "tally", "order": 50, "label": "Tally", "on": [] }] }"#;
    let more = r#"{ "view": 1, "id": "more", "title": "More", "root": {"type": "text", "text": "z"},
        "slots": [{ "slot": "header", "id": "tally", "order": 10, "label": "Again", "on": [] }] }"#;
    let bundle = ir::parse(
        &files(&[
            ("surface.json", &manifest),
            ("views/main.json", main),
            ("views/more.json", more),
            ("views/side.json", side),
        ]),
        "h",
    )
    .unwrap();
    let mounted = BTreeSet::from(["main".to_owned(), "more".to_owned(), "side".to_owned()]);
    let active = slots::active(&bundle, &mounted);
    let header = active.slot(SlotName::Header);
    assert_eq!(
        header.len(),
        1,
        "the manifest entry stays and the view's copy is dropped"
    );
    assert!(matches!(header[0].content, slots::Content::Button { .. }) && header[0].order == 100);
    assert_eq!(
        active.slot(SlotName::Rail).len(),
        1,
        "the same id in another slot is a different entry"
    );
    assert_eq!(
        active.conflicts,
        ["Two header entries are named tally. Only the first one is shown.".to_owned()]
    );
    let unmounted = slots::active(&bundle, &BTreeSet::new());
    assert!(unmounted.conflicts.is_empty() && unmounted.slot(SlotName::Header).len() == 1);
}

#[test]
fn header_entries_fit_only_the_room_that_studio_leaves() {
    use super::render::{HEADER_ENTRY, header_fit};
    assert_eq!(header_fit(0., 2), 0);
    assert_eq!(header_fit(-40., 1), 0);
    assert_eq!(header_fit(f32::NAN, 1), 0);
    assert_eq!(header_fit(500., 0), 0);
    let each = HEADER_ENTRY + 2.;
    assert_eq!(header_fit(each, 1), 1, "an entry that fits needs no More");
    assert_eq!(
        header_fit(each - 1., 1),
        0,
        "an entry without room waits under More"
    );
    assert_eq!(header_fit(2. * each, 2), 2);
    assert_eq!(
        header_fit(2. * each - 1., 2),
        1,
        "More takes room of its own"
    );
    assert_eq!(
        header_fit(each + 31., 3),
        0,
        "More and one entry need more than that"
    );
    assert_eq!(header_fit(each + 32., 3), 1);
    assert_eq!(header_fit(10_000., 3), 3);
}

#[test]
fn the_layout_switcher_never_shares_the_models_icon() {
    assert_ne!(super::render::LAYOUT_GLYPH, crate::controls::MODELS_GLYPH);
}

#[test]
fn the_release_header_is_one_small_gauge_and_its_history_stays_in_run() {
    let board = example_bundle("release-board");
    let active = slots::active(&board, &BTreeSet::from(["board".to_owned()]));
    let header = active.slot(SlotName::Header);
    assert!(
        matches!(&header[0].content, slots::Content::View(v) if v == "status"),
        "{:?}",
        header[0].content
    );
    let Ok(status) = &board.views["status"] else {
        panic!("the status view parses")
    };
    assert!(
        matches!(status.root.kind, Kind::Gauge { .. }),
        "the header shows one number and its meter"
    );
    let run = active.slot(SlotName::Run);
    assert!(matches!(&run[0].content, slots::Content::View(v) if v == "readiness"));
    let Ok(readiness) = &board.views["readiness"] else {
        panic!("the readiness view parses")
    };
    let mut sparkline = false;
    readiness
        .root
        .walk(&mut |el| sparkline |= matches!(el.kind, Kind::Sparkline { .. }));
    assert!(
        sparkline,
        "the history of green items stays above the request"
    );
    assert!(
        matches!(readiness.root.kind, Kind::Row { wrap: true, .. }),
        "the history wraps in a narrow conversation"
    );
}

/// The board runs `bun test` in the repository's checkout on this Mac. A proposal has its own
/// checkout, so the card, its action, the question, the counts and the composed request all say
/// which checkout they mean, and nothing reads as a test of the proposal.
#[test]
fn the_release_board_names_the_local_checkout_and_never_claims_the_proposal() {
    let board = example_bundle("release-board");
    assert!(
        board
            .manifest
            .description
            .contains("It never tests a proposal"),
        "{}",
        board.manifest.description
    );
    let Ok(view) = &board.views["board"] else {
        panic!("the board view parses")
    };
    let mut labels = Vec::new();
    view.root.walk(&mut |el| {
        if let Kind::Board { label, actions, .. } = &el.kind {
            labels.push(label.clone());
            labels.extend(actions.iter().map(|a| a.label.clone()));
        }
    });
    assert_eq!(
        labels,
        [
            "Local release checklist",
            "Test checkout",
            "Mark done",
            "Reopen"
        ]
    );
    let flow = &board.flows["checks"];
    assert_eq!(
        flow.steps
            .iter()
            .map(|s| s.title.as_str())
            .collect::<Vec<_>>(),
        ["Test the local checkout, not the proposal"]
    );

    let instance = "release-board@repo:orchard";
    let mut engine = Engine::default();
    open(&mut engine, &board, instance);
    let state = engine.view(instance).unwrap().clone();
    let card = &state["lanes"][0]["cards"][0];
    assert_eq!(
        (&card["id"], &card["title"]),
        (&json!("checks"), &json!("Test local checkout"))
    );
    assert_eq!(
        card["detail"],
        "Local checkout only. Proposal untested here."
    );
    let lanes: Vec<&Value> = state["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| &l["title"])
        .collect();
    assert_eq!(
        lanes,
        [
            &json!("To do"),
            &json!("Running"),
            &json!("Done"),
            &json!("Needs work")
        ]
    );

    // The request button only composes words. It names the count as a local checklist.
    let mounted = BTreeSet::from(["board".to_owned()]);
    let active = slots::active(&board, &mounted);
    let entry = active
        .slot(SlotName::Composer)
        .iter()
        .find(|e| e.id == "ship")
        .expect("the request entry");
    assert!(
        matches!(&entry.content, slots::Content::Button { label, .. } if label == "Draft notes"),
        "{:?}",
        entry.content
    );
    let effects = fire(
        &mut engine,
        &board,
        instance,
        Trigger::Entry {
            slot: SlotName::Composer,
            id: "ship".into(),
        },
        json!({}),
        &mounted,
    );
    let composed = effects.iter().find_map(|e| match e {
        Effect::Studio(ir::Studio::SendToComposer { .. }, Value::String(text), _) => {
            Some(text.clone())
        }
        _ => None,
    });
    assert_eq!(
        composed.as_deref(),
        Some(
            "Draft the changelog and release notes from the merged work. My local checklist has 0 of 3 items done. It tracks my local checkout only, not any proposal."
        ),
        "{effects:?}"
    );
}

fn element_key(bundle: &Bundle, view: &str, matches: fn(&Kind) -> bool) -> String {
    let Ok(found) = &bundle.views[view] else {
        panic!("view")
    };
    let mut key = None;
    found.root.walk(&mut |el| {
        if matches(&el.kind) {
            key = Some(el.key.clone());
        }
    });
    key.unwrap()
}

fn open(engine: &mut Engine, bundle: &Rc<Bundle>, instance: &str) {
    assert!(
        engine
            .open(instance, bundle.clone(), None)
            .unwrap()
            .is_empty()
    );
}

fn fire(
    engine: &mut Engine,
    bundle: &Bundle,
    instance: &str,
    trigger: Trigger,
    event: Value,
    mounted: &BTreeSet<String>,
) -> Vec<Effect> {
    let steps = steps_for(bundle, &trigger, mounted).unwrap();
    engine.dispatch(instance, &steps, &event, &json!({}), false)
}

#[test]
fn tic_tac_toe_plays_a_game_with_local_reducers_only() {
    let game = example_bundle("tic-tac-toe");
    let mut engine = Engine::default();
    open(&mut engine, &game, "tic-tac-toe@global");
    let key = element_key(&game, "game", |k| matches!(k, Kind::Cellgrid { .. }));
    let mounted = BTreeSet::from(["game".to_owned()]);
    let click = |engine: &mut Engine, index: usize| {
        let cell = engine.view("tic-tac-toe@global").unwrap()["cells"][index].clone();
        let trigger = Trigger::Element {
            view: "game".into(),
            key: key.clone(),
            handler: Handler::Click,
        };
        fire(
            engine,
            &game,
            "tic-tac-toe@global",
            trigger,
            json!({ "index": index, "cell": cell }),
            &mounted,
        )
    };
    for index in [0, 3, 1, 4] {
        assert!(matches!(
            click(&mut engine, index).as_slice(),
            [Effect::Save { .. }]
        ));
    }
    assert!(
        click(&mut engine, 0).is_empty(),
        "a filled cell changes nothing"
    );
    click(&mut engine, 2);
    let state = engine.view("tic-tac-toe@global").unwrap().clone();
    assert_eq!(state["winner"], "X");
    assert_eq!(state["score"]["X"], 1);
    assert!(click(&mut engine, 8).is_empty(), "the game is over");
    assert_eq!(engine.stored("tic-tac-toe@global").unwrap().rev, 5);
    let key = element_key(&game, "game", |k| matches!(k, Kind::Cellgrid { .. }));
    let trigger = Trigger::Element {
        view: "game".into(),
        key,
        handler: Handler::Key,
    };
    fire(
        &mut engine,
        &game,
        "tic-tac-toe@global",
        trigger,
        json!({ "key": "n" }),
        &mounted,
    );
    let state = engine.view("tic-tac-toe@global").unwrap();
    assert_eq!(
        (state["winner"].clone(), state["score"]["X"].clone()),
        (json!(""), json!(1))
    );
}

#[test]
fn focus_gauge_ticks_and_closes_a_session() {
    let focus = example_bundle("focus-gauge");
    let mut engine = Engine::default();
    let instance = "focus-gauge@global";
    let saved = Stored {
        surface: "focus-gauge".into(),
        schema_version: 1,
        rev: 3,
        seq: 0,
        value: json!({ "running": true, "elapsed": 1498, "goal": 1500, "sessions": [], "label": "Deep work" }),
    };
    assert!(
        engine
            .open(instance, focus.clone(), Some(saved))
            .unwrap()
            .is_empty()
    );
    let key = element_key(&focus, "focus", |k| matches!(k, Kind::Timer { .. }));
    let mounted = BTreeSet::from(["focus".to_owned()]);
    let tick = Trigger::Element {
        view: "focus".into(),
        key,
        handler: Handler::On,
    };
    fire(
        &mut engine,
        &focus,
        instance,
        tick.clone(),
        json!({}),
        &mounted,
    );
    assert_eq!(engine.view(instance).unwrap()["elapsed"], 1499);
    fire(&mut engine, &focus, instance, tick, json!({}), &mounted);
    let state = engine.view(instance).unwrap();
    assert_eq!(
        (
            state["running"].clone(),
            state["elapsed"].clone(),
            state["sessions"].clone()
        ),
        (json!(false), json!(0), json!([1500]))
    );
    let toggle = Trigger::Command {
        id: "toggle".into(),
    };
    fire(&mut engine, &focus, instance, toggle, json!({}), &mounted);
    assert_eq!(engine.view(instance).unwrap()["running"], true);
}

#[test]
fn intake_form_submission_pushes_a_typed_report_and_composes() {
    let intake = example_bundle("intake-form");
    let mut engine = Engine::default();
    open(&mut engine, &intake, "intake-form@repo:orchard");
    let key = element_key(&intake, "intake", |k| matches!(k, Kind::Form { .. }));
    let mounted = BTreeSet::from(["intake".to_owned()]);
    let report = json!({ "title": "Crash on save", "severity": "high", "reproducible": true, "steps": "Save twice", "estimate": 3 });
    let submit = Trigger::Element {
        view: "intake".into(),
        key,
        handler: Handler::Submit,
    };
    let effects = fire(
        &mut engine,
        &intake,
        "intake-form@repo:orchard",
        submit,
        json!({ "value": report }),
        &mounted,
    );
    assert!(
        matches!(&effects[0], Effect::Save { stored, .. } if stored.value["submitted"][0]["title"] == "Crash on save")
    );
    let Effect::Studio(ir::Studio::SendToComposer { .. }, Value::String(text), _) = &effects[1]
    else {
        panic!("{effects:?}")
    };
    assert_eq!(
        text,
        "Fix this bug: Crash on save. Severity high. It reproduces every time. Steps: Save twice"
    );
    let bad = json!({ "value": { "title": "x", "severity": "nope" } });
    let key = element_key(&intake, "intake", |k| matches!(k, Kind::Form { .. }));
    let submit = Trigger::Element {
        view: "intake".into(),
        key,
        handler: Handler::Submit,
    };
    let effects = fire(
        &mut engine,
        &intake,
        "intake-form@repo:orchard",
        submit,
        bad,
        &mounted,
    );
    assert!(
        matches!(effects.as_slice(), [Effect::Notice(n)] if n.ends_with(" Nothing changed.")),
        "the state schema refuses a bad report, and no command can have run: {effects:?}"
    );
}

fn run_checks(engine: &mut Engine, board: &Bundle, instance: &str) -> String {
    let key = element_key(board, "board", |k| matches!(k, Kind::Board { .. }));
    let mounted = BTreeSet::from(["board".to_owned()]);
    let card = engine.view(instance).unwrap()["lanes"][0]["cards"][0].clone();
    let trigger = Trigger::Element {
        view: "board".into(),
        key,
        handler: Handler::Action(0),
    };
    let effects = fire(
        engine,
        board,
        instance,
        trigger,
        json!({ "item": card, "lane": 0, "index": 0, "laneId": "todo" }),
        &mounted,
    );
    let [Effect::Save { stored, .. }, Effect::Call(call)] = effects.as_slice() else {
        panic!("{effects:?}")
    };
    assert_eq!(stored.seq, call.seq);
    assert_eq!(call.execution, execution_id(instance, call.base, call.seq));
    assert_eq!(
        call.input,
        json!({ "card": "checks", "fromLane": 0, "fromIndex": 0, "greenAfter": 1 })
    );
    assert_eq!(
        engine.view(instance).unwrap()["lanes"][1]["cards"][0]["id"],
        "checks",
        "the move is optimistic"
    );
    call.execution.clone()
}

#[test]
fn release_board_round_trip_commits_rolls_back_and_refuses_stale_patches() {
    let board = example_bundle("release-board");
    let instance = "release-board@repo:orchard";
    let mut engine = Engine::default();
    open(&mut engine, &board, instance);

    let execution = run_checks(&mut engine, &board, instance);
    assert_eq!(
        engine.stored(instance).unwrap().rev,
        0,
        "nothing is committed while the flow runs"
    );
    let waited = steps_for(
        &board,
        &Trigger::Command {
            id: "reset-board".into(),
        },
        &BTreeSet::from(["board".to_owned()]),
    )
    .unwrap();
    assert!(matches!(
        engine
            .dispatch(instance, &waited, &json!({}), &json!({}), false)
            .as_slice(),
        [Effect::Notice(_)]
    ));
    assert_eq!(engine.waiting(instance), 1);
    let success = [
        json!({"op": "test", "path": "/lanes/1/cards/0/id", "value": "checks"}),
        json!({"op": "add", "path": "/lanes/1/cards/0/log", "value": "Local checkout passed · Terminal 1 · exit 0 · 2.0 s"}),
        json!({"op": "add", "path": "/lanes/1/cards/0/reason", "value": ""}),
        json!({"op": "move", "from": "/lanes/1/cards/0", "path": "/lanes/2/cards/0"}),
        json!({"op": "add", "path": "/history/-", "value": 1}),
    ];
    let effects = engine.settle(&execution, true, &success, None);
    assert!(
        matches!(effects.first(), Some(Effect::Save { stored, .. }) if stored.value["lanes"][2]["cards"][0]["log"].as_str().unwrap().starts_with("Local checkout passed"))
    );
    assert_eq!(
        engine.waiting(instance),
        0,
        "the waiting reset ran after the flow"
    );
    assert_eq!(
        engine.view(instance).unwrap()["lanes"][0]["cards"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert!(
        engine.settle(&execution, true, &success, None).is_empty(),
        "a replayed answer changes nothing"
    );

    let execution = run_checks(&mut engine, &board, instance);
    let failure = [
        json!({"op": "test", "path": "/lanes/0/cards/0/id", "value": "checks"}),
        json!({"op": "add", "path": "/lanes/0/cards/0/reason", "value": "You declined the command."}),
        json!({"op": "add", "path": "/lanes/0/cards/0/log", "value": ""}),
        json!({"op": "move", "from": "/lanes/0/cards/0", "path": "/lanes/3/cards/0"}),
    ];
    let effects = engine.settle(
        &execution,
        false,
        &failure,
        Some("You declined the command."),
    );
    let state = engine.view(instance).unwrap();
    assert!(
        state["lanes"][1]["cards"].as_array().unwrap().is_empty(),
        "the optimistic move rolled back"
    );
    assert_eq!(
        state["lanes"][3]["cards"][0]["reason"],
        "You declined the command."
    );
    assert!(matches!(effects.last(), Some(Effect::Notice(n)) if n.contains("declined")));

    let before = engine.stored(instance).unwrap().clone();
    let reset = steps_for(
        &board,
        &Trigger::Command {
            id: "reset-board".into(),
        },
        &BTreeSet::from(["board".to_owned()]),
    )
    .unwrap();
    engine.dispatch(instance, &reset, &json!({}), &json!({}), false);
    // A command of the flow can have run before its patch does not apply or its result misses the
    // schema. So the notice speaks of the layout alone and says where to look before a retry.
    for (patch, problem) in [
        (
            json!({"op": "test", "path": "/lanes/1/cards/0/id", "value": "someone else"}),
            "The state changed while the flow ran.",
        ),
        (
            json!({"op": "add", "path": "/history/-", "value": "x"}),
            "must be a whole number.",
        ),
    ] {
        let execution = run_checks(&mut engine, &board, instance);
        let effects = engine.settle(&execution, true, &[patch], None);
        let [Effect::Notice(said)] = effects.as_slice() else {
            panic!("{effects:?}")
        };
        assert!(said.ends_with(&format!("{problem} {UNAPPLIED}")), "{said}");
        assert!(!said.contains("Nothing"), "{said}");
    }
    assert_eq!(
        engine.stored(instance).unwrap().rev,
        before.rev + 1,
        "only the reset committed"
    );
    assert!(
        engine.view(instance).unwrap()["lanes"][1]["cards"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn preview_refuses_flows_and_keeps_the_binding_unapplied() {
    let board = example_bundle("release-board");
    let mut engine = Engine::default();
    open(&mut engine, &board, "preview:release-board@home");
    let key = element_key(&board, "board", |k| matches!(k, Kind::Board { .. }));
    let steps = steps_for(
        &board,
        &Trigger::Element {
            view: "board".into(),
            key,
            handler: Handler::Action(0),
        },
        &BTreeSet::new(),
    )
    .unwrap();
    let card = engine.view("preview:release-board@home").unwrap()["lanes"][0]["cards"][0].clone();
    let effects = engine.dispatch(
        "preview:release-board@home",
        &steps,
        &json!({ "item": card, "lane": 0, "index": 0 }),
        &json!({}),
        true,
    );
    assert!(
        matches!(effects.as_slice(), [Effect::Notice(n)] if n.contains("not granted in Preview"))
    );
    assert_eq!(
        engine.view("preview:release-board@home").unwrap()["lanes"][1]["cards"],
        json!([])
    );
}

#[test]
fn execution_ids_are_sha256_of_instance_base_and_sequence() {
    let id = execution_id("release-board@repo:orchard", 42, 17);
    assert_eq!(id.len(), 64);
    assert_eq!(id, execution_id("release-board@repo:orchard", 42, 17));
    assert_ne!(id, execution_id("release-board@repo:orchard", 43, 17));
    // The host runner computes the same digest of "<instance>\n<base>\n<seq>".
    use sha2::{Digest, Sha256};
    let expected: String = Sha256::digest(b"a\n0\n1")
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(execution_id("a", 0, 1), expected);
}

#[test]
fn migrations_run_declared_steps_or_keep_the_old_version() {
    let old = MINIMAL.replace(
        r#""schema": { "type": "object" }, "initial": {}"#,
        r#""schema": { "type": "object" }, "initial": { "n": 1 }"#,
    );
    let new = old
        .replace(r#""schemaVersion": 1"#, r#""schemaVersion": 2"#)
        .replace(r#""title": "Mini","#, r#""title": "Mini", "migrate": [{ "do": "local.set", "path": "/count", "value": { "$state": "/n" } }, { "do": "local.remove", "path": "/n" }],"#)
        .replace(r#"{ "type": "object" }"#, r#"{ "type": "object", "additionalProperties": false, "properties": { "count": { "type": "integer" } } }"#)
        .replace(r#""initial": { "n": 1 }"#, r#""initial": { "count": 0 }"#);
    let main = view(r#"{"type": "text", "text": "x"}"#);
    let new = Rc::new(
        ir::parse(
            &files(&[("surface.json", &new), ("views/main.json", &main)]),
            "h2",
        )
        .unwrap(),
    );
    let saved = Stored {
        surface: "mini".into(),
        schema_version: 1,
        rev: 4,
        seq: 2,
        value: json!({ "n": 9 }),
    };
    let migrated = migrate(&new, &saved).unwrap();
    assert_eq!(
        (
            migrated.value,
            migrated.schema_version,
            migrated.rev,
            migrated.seq
        ),
        (json!({ "count": 9 }), 2, 5, 2)
    );
    let mut engine = Engine::default();
    let effects = engine
        .open("mini@global", new.clone(), Some(saved.clone()))
        .unwrap();
    assert!(matches!(effects.as_slice(), [Effect::Save { .. }]));
    let broken = Stored {
        value: json!({ "n": "nine" }),
        ..saved
    };
    let mut engine = Engine::default();
    assert!(
        engine.open("mini@global", new, Some(broken)).is_err(),
        "a failed migration opens nothing"
    );
}

fn board_steps(board: &Bundle, handler: Handler) -> Vec<ir::Step> {
    let key = element_key(board, "board", |k| matches!(k, Kind::Board { .. }));
    steps_for(
        board,
        &Trigger::Element {
            view: "board".into(),
            key,
            handler,
        },
        &BTreeSet::from(["board".to_owned()]),
    )
    .unwrap()
}

/// The card at a lane and index, with the payload that the board sends for it.
fn card_event(engine: &Engine, instance: &str, lane: usize, index: usize) -> Value {
    let card = engine.view(instance).unwrap()["lanes"][lane]["cards"][index].clone();
    json!({ "item": card, "lane": lane, "index": index })
}

#[test]
fn a_running_flow_keeps_the_place_and_version_that_started_it() {
    let board = example_bundle("release-board");
    let instance = "release-board@repo:orchard";
    let mut engine = Engine::default();
    open(&mut engine, &board, instance);
    let event = card_event(&engine, instance, 0, 0);
    let effects = engine.dispatch(
        instance,
        &board_steps(&board, Handler::Action(0)),
        &event,
        &json!({ "root": "orchard" }),
        false,
    );
    let [Effect::Save { .. }, Effect::Call(call)] = effects.as_slice() else {
        panic!("{effects:?}")
    };
    assert_eq!(call.repo.as_deref(), Some("orchard"));
    let pending = engine.pending().next().unwrap().clone();
    assert_eq!(
        (
            pending.instance.as_str(),
            pending.repo.as_deref(),
            pending.surface.as_str(),
            pending.version.as_str()
        ),
        (
            instance,
            Some("orchard"),
            board.manifest.title.as_str(),
            board.manifest.version.as_str()
        )
    );
    assert_eq!(
        (pending.hash.as_str(), pending.execution.as_str()),
        (board.hash.as_str(), call.execution.as_str())
    );

    // A new version never replaces the one whose flow runs. It opens once the flow has settled.
    let mut newer = (*board).clone();
    newer.hash = "f".repeat(64);
    newer.manifest.version = "9.0.0".into();
    let newer = Rc::new(newer);
    assert!(engine.open(instance, newer.clone(), None).is_err());
    assert_eq!(engine.bundle(instance).unwrap().hash, board.hash);
    engine.settle(
        &call.execution,
        false,
        &[],
        Some("You declined the command."),
    );
    assert!(
        engine
            .open(instance, newer.clone(), None)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        engine.stored(instance).unwrap().seq,
        1,
        "the open state and its sequence carry over"
    );
}

#[test]
fn an_action_on_a_position_waits_for_no_flow_and_never_moves_another_card() {
    let board = example_bundle("release-board");
    let instance = "release-board@repo:orchard";
    let mut engine = Engine::default();
    open(&mut engine, &board, instance);
    // Changelog is Green, then the checks run.
    let done = board_steps(&board, Handler::Action(1));
    engine.dispatch(
        instance,
        &done,
        &card_event(&engine, instance, 0, 1),
        &json!({}),
        false,
    );
    assert_eq!(
        engine.view(instance).unwrap()["lanes"][2]["cards"][0]["id"],
        "changelog"
    );
    let checks = card_event(&engine, instance, 0, 0);
    let effects = engine.dispatch(
        instance,
        &board_steps(&board, Handler::Action(0)),
        &checks,
        &json!({ "root": "orchard" }),
        false,
    );
    let Some(Effect::Call(call)) = effects.last() else {
        panic!("{effects:?}")
    };

    // Reopen on Changelog names a position that the flow's success moves. It is refused, not queued.
    let green = card_event(&engine, instance, 2, 0);
    let reopen = board_steps(&board, Handler::Action(2));
    let refused = engine.dispatch(instance, &reopen, &green, &json!({}), false);
    assert!(
        matches!(refused.as_slice(), [Effect::Notice(n)] if n.contains("still running")),
        "{refused:?}"
    );
    let todo = card_event(&engine, instance, 0, 0);
    let refused = engine.dispatch(instance, &done, &todo, &json!({}), false);
    assert!(matches!(refused.as_slice(), [Effect::Notice(_)]));
    let moved =
        json!({ "fromLane": 0, "fromIndex": 0, "toLane": 3, "toIndex": 0, "item": todo["item"] });
    assert!(matches!(
        engine
            .dispatch(
                instance,
                &board_steps(&board, Handler::Move),
                &moved,
                &json!({}),
                false
            )
            .as_slice(),
        [Effect::Notice(_)]
    ));
    assert_eq!(engine.waiting(instance), 0, "nothing with a position waits");

    let success = [
        json!({"op": "test", "path": "/lanes/1/cards/0/id", "value": "checks"}),
        json!({"op": "add", "path": "/lanes/1/cards/0/log", "value": "Passed"}),
        json!({"op": "move", "from": "/lanes/1/cards/0", "path": "/lanes/2/cards/0"}),
    ];
    engine.settle(&call.execution, true, &success, None);
    let state = engine.view(instance).unwrap();
    let green: Vec<&Value> = state["lanes"][2]["cards"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| &c["id"])
        .collect();
    assert_eq!(
        green,
        [&json!("checks"), &json!("changelog")],
        "both stay Green, and no card moved by a stale index"
    );
}

#[test]
fn a_long_passing_log_still_fits_the_release_board() {
    let board = example_bundle("release-board");
    let instance = "release-board@repo:orchard";
    let mut engine = Engine::default();
    open(&mut engine, &board, instance);
    let event = card_event(&engine, instance, 0, 0);
    let effects = engine.dispatch(
        instance,
        &board_steps(&board, Handler::Action(0)),
        &event,
        &json!({ "root": "orchard" }),
        false,
    );
    let Some(Effect::Call(call)) = effects.last() else {
        panic!("{effects:?}")
    };
    // The runner keeps 200 characters of the terminal's label, and the flow adds "Local checkout passed · ".
    let log = format!("Local checkout passed · {}", "x".repeat(200));
    let success = [
        json!({"op": "test", "path": "/lanes/1/cards/0/id", "value": "checks"}),
        json!({"op": "add", "path": "/lanes/1/cards/0/log", "value": log}),
        json!({"op": "move", "from": "/lanes/1/cards/0", "path": "/lanes/2/cards/0"}),
    ];
    let effects = engine.settle(&call.execution, true, &success, None);
    assert!(
        matches!(effects.first(), Some(Effect::Save { .. })),
        "{effects:?}"
    );
    assert_eq!(
        engine.view(instance).unwrap()["lanes"][2]["cards"][0]["log"],
        json!(log)
    );
}

#[test]
fn preview_runs_only_actions_inside_the_layout() {
    let main = view(r#"{"type": "text", "text": "x"}"#);
    let bundle = Rc::new(
        ir::parse(
            &files(&[("surface.json", MINIMAL), ("views/main.json", &main)]),
            "h",
        )
        .unwrap(),
    );
    let mut engine = Engine::default();
    open(&mut engine, &bundle, "preview:mini@global");
    let beyond = [
        ir::Studio::SwitchSurface { id: "other".into() },
        ir::Studio::OpenTerminal,
        ir::Studio::FocusPart {
            target: "part:terminal".into(),
        },
        ir::Studio::FocusPart {
            target: "part:editor".into(),
        },
        ir::Studio::SendToComposer {
            text: json!("hello"),
        },
        ir::Studio::StashPrompt,
        ir::Studio::OpenFile {
            path: json!("README.md"),
        },
        ir::Studio::MentionFile {
            path: json!("README.md"),
        },
    ];
    for action in beyond {
        let steps = [ir::Step::Studio(action.clone())];
        let effects = engine.dispatch("preview:mini@global", &steps, &json!({}), &json!({}), true);
        assert!(
            matches!(effects.as_slice(), [Effect::Notice(n)] if n.contains("Install")),
            "{action:?} {effects:?}"
        );
        let installed =
            engine.dispatch("preview:mini@global", &steps, &json!({}), &json!({}), false);
        assert!(
            matches!(installed.as_slice(), [Effect::Studio(..)]),
            "{action:?} runs once installed"
        );
    }
    let tab = [ir::Step::Studio(ir::Studio::FocusPart {
        target: "view:main".into(),
    })];
    let effects = engine.dispatch("preview:mini@global", &tab, &json!({}), &json!({}), true);
    assert!(matches!(
        effects.as_slice(),
        [Effect::Studio(ir::Studio::FocusPart { .. }, _, _)]
    ));
}

#[test]
fn an_instance_opens_only_state_of_its_own_surface_and_forgets_cleanly() {
    let main = view(r#"{"type": "text", "text": "x"}"#);
    let bundle = Rc::new(
        ir::parse(
            &files(&[("surface.json", MINIMAL), ("views/main.json", &main)]),
            "h",
        )
        .unwrap(),
    );
    let mut engine = Engine::default();
    let other = Stored {
        surface: "other".into(),
        schema_version: 1,
        rev: 9,
        seq: 4,
        value: json!({ "x": 1 }),
    };
    engine
        .open("mini@global", bundle.clone(), Some(other))
        .unwrap();
    assert_eq!(
        engine.stored("mini@global").unwrap().rev,
        0,
        "another surface's state is never read"
    );
    engine.forget("mini@global");
    let saved = Stored {
        surface: "mini".into(),
        schema_version: 1,
        rev: 3,
        seq: 7,
        value: json!({ "n": 1 }),
    };
    engine
        .open("mini@global", bundle.clone(), Some(saved))
        .unwrap();
    assert_eq!(
        engine.stored("mini@global").unwrap().seq,
        7,
        "the saved sequence carries on"
    );
    let big = Stored {
        surface: "mini".into(),
        schema_version: 1,
        rev: 3,
        seq: 7,
        value: json!({ "s": "x".repeat(300 * 1024) }),
    };
    assert!(
        Engine::default()
            .open("mini@global", bundle.clone(), Some(big))
            .is_err(),
        "oversized state opens nothing"
    );
    let gone = engine.forget_where(|id, b| id == "mini@global" && b.id() == "mini");
    assert!(gone.is_empty() && !engine.is_open("mini@global"));
}

#[test]
fn copies_of_the_state_into_itself_stop_at_the_limit() {
    // Each copy of the whole state lands on a new key, so every operation doubles the bytes.
    // From about 1 KiB the eighth copy (operation 7) is the first past 256 KiB.
    let state = json!({ "a": "x".repeat(1024) });
    let doubling: Vec<Value> = (0..40)
        .map(|i| json!({ "op": "copy", "from": "", "path": format!("/k{i}") }))
        .collect();
    let grown = reduce::patch(&state, &doubling[..7]).unwrap();
    assert!(
        reduce::size(&grown) > 128 * 1024 && !reduce::larger_than(&grown, reduce::MAX_STATE),
        "seven copies really double"
    );
    let error = reduce::patch(&state, &doubling).unwrap_err();
    assert!(
        error.0.contains("256 KiB") && error.0.contains("operation 7 "),
        "stops at the first copy past the limit {error:?}"
    );
    assert!(
        reduce::larger_than(&json!("x".repeat(300)), 256) && !reduce::larger_than(&json!("x"), 256)
    );
    // Reads pay for what they copy, so repeating one read cannot build a huge value either.
    let big = json!({ "s": "x".repeat(64 * 1024) });
    let spin = json!({ "$map": { "in": { "$range": 4096 }, "to": { "$state": "" } } });
    let error = eval(
        &spin,
        ExprScope::new(&big, &Value::Null, &Value::Null),
        &mut Fuel::default(),
    )
    .unwrap_err();
    assert!(error.0.contains("fuel"), "{error:?}");
}

#[test]
fn a_migration_that_grows_past_the_limit_keeps_the_old_version() {
    let old = MINIMAL.replace(r#""initial": {}"#, r#""initial": { "s": "" }"#);
    let new = old.replace(r#""schemaVersion": 1"#, r#""schemaVersion": 2"#).replace(
        r#""title": "Mini","#,
        r#""title": "Mini", "migrate": [{ "do": "local.set", "path": "/t", "value": { "$state": "/s" } }, { "do": "local.set", "path": "/u", "value": { "$state": "/s" } }],"#,
    );
    let main = view(r#"{"type": "text", "text": "x"}"#);
    let new = Rc::new(
        ir::parse(
            &files(&[("surface.json", &new), ("views/main.json", &main)]),
            "h2",
        )
        .unwrap(),
    );
    let saved = Stored {
        surface: "mini".into(),
        schema_version: 1,
        rev: 1,
        seq: 0,
        value: json!({ "s": "x".repeat(100 * 1024) }),
    };
    assert!(migrate(&new, &saved).unwrap_err().contains("256 KiB"));
}

#[test]
fn commands_and_paths_refuse_marks_that_reorder_what_a_person_reads() {
    let words = |args: &[&str]| -> Vec<String> { args.iter().map(|a| (*a).to_owned()).collect() };
    assert!(ir::valid_command(&words(&["bun", "test"])));
    for code in [
        0x61c_u32, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069, 0x85,
    ] {
        let mark = char::from_u32(code).unwrap();
        assert!(
            !ir::valid_command(&words(&["bun", &format!("te{mark}st")])),
            "{code:x}"
        );
        assert!(!ir::safe_path(&format!("docs/a{mark}b.md")), "{code:x}");
    }
    assert!(
        !ir::valid_command(&words(&["-c", "true"])),
        "a leading dash is an option of exec, not a program"
    );
}

#[test]
fn an_argument_that_cannot_be_seen_is_refused_and_named_as_such() {
    // Each of these lines looks like `bun test` or like an ordinary space on the sheet.
    for code in [
        0xa0_u32, 0xad, 0x115f, 0x2003, 0x200b, 0x200d, 0x2060, 0x2800, 0x3164, 0xfe0f, 0xfeff,
        0xe0041,
    ] {
        let unseen = char::from_u32(code).unwrap();
        let words = ["bun".to_owned(), format!("test{unseen}")];
        assert!(!ir::valid_command(&words), "{code:x}");
        // A title is no command, so an emoji in it may keep its joiners.
        assert!(ir::plain_text(&format!("Test{unseen}"), 64), "{code:x}");
    }
    let flow = r#"{ "flow": 1, "id": "go", "title": "Run", "steps": [{ "id": "a", "run": "terminal.run", "title": "Run", "command": ["bun", "te\u200bst"] }], "success": [] }"#;
    let problems = mini_flow("terminal.run", flow).unwrap_err();
    assert!(
        problems
            .iter()
            .any(|p| p.pointer == "/steps/0/command" && p.message.contains("cannot be seen")),
        "{problems:?}"
    );
}

#[test]
fn a_file_that_names_a_member_twice_is_refused_wherever_it_is() {
    let main = view(r#"{"type": "text", "text": "x"}"#);
    let refused = |manifest: &str, main: &str, file: &str| {
        let problems = ir::parse(
            &files(&[("surface.json", manifest), ("views/main.json", main)]),
            "h",
        )
        .unwrap_err();
        assert!(
            problems
                .iter()
                .any(|p| p.file == file && p.message.contains("names one member twice (line ")),
            "{problems:?}"
        );
    };
    // The last one would count, so a reviewer could read the wrong list of grants.
    let grants = MINIMAL.replace(
        r#""title": "Mini","#,
        r#""title": "Mini", "grants": [], "grants": ["terminal.run"],"#,
    );
    refused(&grants, &main, "surface.json");
    let twice = view(r#"{"type": "text", "text": "x", "t\u0065xt": "y"}"#);
    refused(MINIMAL, &twice, "views/main.json");
    // A file that is no JSON still says so.
    let broken = ir::parse(
        &files(&[("surface.json", MINIMAL), ("views/main.json", "{")]),
        "h",
    )
    .unwrap_err();
    assert!(
        broken
            .iter()
            .any(|p| p.message.starts_with("This file is not JSON (line 1")),
        "{broken:?}"
    );
}

#[test]
fn replacements_need_the_builtin_fallback() {
    let with = MINIMAL.replace(r#""layouts""#, r#""slots": [{ "replace": "part:changesReview", "view": "main", "fallback": "builtin" }], "layouts""#);
    let main = view(r#"{"type": "text", "text": "x"}"#);
    let bundle = ir::parse(
        &files(&[("surface.json", &with), ("views/main.json", &main)]),
        "h",
    )
    .unwrap();
    assert_eq!(
        slots::active(&bundle, &BTreeSet::new())
            .replacement(Part::ChangesReview)
            .unwrap()
            .view,
        "main"
    );
    let without = with.replace(r#", "fallback": "builtin""#, "");
    assert!(
        ir::parse(
            &files(&[("surface.json", &without), ("views/main.json", &main)]),
            "h"
        )
        .is_err()
    );
}

#[test]
fn joined_text_and_copied_keys_pay_for_every_byte() {
    let scope = ExprScope::new(&Value::Null, &Value::Null, &Value::Null);
    // A few bytes ask for about 418 KiB: the outer separator repeats 255 times.
    let join = json!({ "$join": { "in": { "$range": 256 }, "sep": { "$join": { "in": { "$range": 256 }, "sep": "aaaa" } } } });
    let error = eval(&join, scope, &mut Fuel::default()).unwrap_err();
    assert!(error.0.contains("64 KiB"), "{error:?}");
    // Nested, the same shape would ask for many gigabytes. It stops at the first oversized join.
    let deep = json!({ "$join": { "in": { "$range": 4096 }, "sep": { "$join": { "in": { "$range": 4096 }, "sep": { "$join": { "in": { "$range": 100 }, "sep": "xxxxxxxx" } } } } } });
    assert!(eval(&deep, scope, &mut Fuel::default()).is_err());
    assert_eq!(
        eval(
            &json!({ "$join": { "in": ["a", "b", "c"], "sep": "-" } }),
            scope,
            &mut Fuel::default()
        )
        .unwrap(),
        json!("a-b-c")
    );
    // Evaluating an object copies its keys, so a long key runs out of fuel instead of memory.
    let mut to = serde_json::Map::new();
    to.insert("k".repeat(40 * 1024), json!(1));
    let copies = json!({ "$map": { "in": { "$range": 100 }, "to": Value::Object(to) } });
    let error = eval(&copies, scope, &mut Fuel::default()).unwrap_err();
    assert!(error.0.contains("fuel"), "{error:?}");
}

#[test]
fn state_never_nests_deeper_than_its_saved_file_reads_back() {
    let nesting = MINIMAL.replace(
        r#""layouts""#,
        r#""commands": [{ "id": "nest", "title": "Nest", "on": [{ "do": "local.set", "path": "/previous", "value": { "$state": "" } }] }], "layouts""#,
    );
    let main = view(r#"{"type": "text", "text": "x"}"#);
    let bundle = Rc::new(
        ir::parse(
            &files(&[("surface.json", &nesting), ("views/main.json", &main)]),
            "h",
        )
        .unwrap(),
    );
    let mut engine = Engine::default();
    open(&mut engine, &bundle, "mini@global");
    let steps = steps_for(
        &bundle,
        &Trigger::Command { id: "nest".into() },
        &BTreeSet::new(),
    )
    .unwrap();
    let mut refused = None;
    for _ in 0..200 {
        if let [Effect::Notice(n)] = engine
            .dispatch("mini@global", &steps, &json!({}), &json!({}), false)
            .as_slice()
        {
            refused = Some(n.clone());
            break;
        }
    }
    assert!(
        refused.as_deref().is_some_and(|n| n.contains("64 levels")),
        "{refused:?}"
    );
    let stored = engine.stored("mini@global").unwrap().clone();
    assert!(stored.rev > 60 && !reduce::deeper_than(&stored.value, reduce::MAX_NESTING));
    // The saved file holds the state one level down and still parses with the usual limit.
    let file = serde_json::to_string(&json!({ "version": 1, "value": stored.value })).unwrap();
    assert!(serde_json::from_str::<Value>(&file).is_ok());
    assert!(
        Engine::default()
            .open("mini@global", bundle.clone(), Some(stored))
            .is_ok()
    );
    let deep = (0..70).fold(json!(1), |inner, _| json!({ "previous": inner }));
    let saved = Stored {
        surface: "mini".into(),
        schema_version: 1,
        rev: 1,
        seq: 0,
        value: deep,
    };
    assert!(
        Engine::default()
            .open("mini@global", bundle, Some(saved))
            .unwrap_err()
            .contains("64 levels")
    );
}

#[test]
fn a_waiting_action_keeps_the_place_where_it_started() {
    let board = example_bundle("release-board");
    let instance = "release-board@repo:orchard";
    let mut engine = Engine::default();
    open(&mut engine, &board, instance);
    let a = json!({ "root": "orchard", "focusedItem": "a" });
    let event = card_event(&engine, instance, 0, 0);
    let effects = engine.dispatch(
        instance,
        &board_steps(&board, Handler::Action(0)),
        &event,
        &a,
        false,
    );
    let Some(Effect::Call(call)) = effects.last() else {
        panic!("{effects:?}")
    };
    // In task a, a binding changes state and writes to the request. It waits for the flow.
    let waited = [
        ir::Step::Local(Local::Set {
            path: json!("/history"),
            value: json!([7]),
        }),
        ir::Step::Studio(ir::Studio::SendToComposer {
            text: json!("From task a"),
        }),
    ];
    assert!(matches!(
        engine
            .dispatch(instance, &waited, &json!({}), &a, false)
            .as_slice(),
        [Effect::Notice(_)]
    ));
    // However late it runs, its Studio action names task a, so the page never writes it elsewhere.
    let effects = engine.settle(
        &call.execution,
        false,
        &[],
        Some("You declined the command."),
    );
    let (text, to) = effects
        .iter()
        .find_map(|e| match e {
            Effect::Studio(_, text, to) => Some((text.clone(), to.clone())),
            _ => None,
        })
        .expect("the waiting binding ran after the flow");
    assert_eq!(text, json!("From task a"));
    assert_eq!(
        (to.instance.as_str(), to.task.as_deref(), to.root.as_deref()),
        (instance, Some("a"), Some("orchard"))
    );
    assert_eq!(
        engine.stored(instance).unwrap().value["history"],
        json!([7])
    );
}

/// The minimal bundle with `extra` manifest fields, each ending in a comma, and more views. Each
/// view is `(id, fields after its root)`, and `main` is always there.
fn mini_with(extra: &str, views: &[(&str, &str)]) -> Result<Bundle, Vec<ir::Problem>> {
    let manifest = MINIMAL.replace(r#""layouts""#, &format!(r#"{extra} "layouts""#));
    let mut texts = vec![("surface.json".to_owned(), manifest)];
    for (id, rest) in [("main", "")].iter().chain(views) {
        let text = format!(
            r#"{{ "view": 1, "id": "{id}", "title": "{id}", "root": {{"type": "text", "text": "x"}}{rest} }}"#
        );
        texts.push((format!("views/{id}.json"), text));
    }
    let pairs: Vec<(&str, &str)> = texts
        .iter()
        .map(|(n, t)| (n.as_str(), t.as_str()))
        .collect();
    ir::parse(&files(&pairs), "h")
}

/// The minimal bundle with one grant and `flows/go.json`.
fn mini_flow(grant: &str, flow: &str) -> Result<Bundle, Vec<ir::Problem>> {
    let manifest = MINIMAL.replace(
        r#""layouts""#,
        &format!(r#""grants": ["{grant}"], "layouts""#),
    );
    let main = view(r#"{"type": "text", "text": "x"}"#);
    ir::parse(
        &files(&[
            ("surface.json", &manifest),
            ("views/main.json", &main),
            ("flows/go.json", flow),
        ]),
        "h",
    )
}

#[test]
fn a_slot_button_runs_its_own_steps_when_another_slot_has_its_id() {
    let bundle = Rc::new(
        mini_with(
            r#""slots": [{ "slot": "header", "id": "tally", "label": "Tally", "on": [{ "do": "local.set", "path": "/n", "value": 1 }] }],"#,
            &[(
                "side",
                r#", "slots": [{ "slot": "rail", "id": "tally", "label": "Tally", "on": [{ "do": "local.set", "path": "/n", "value": 2 }] }]"#,
            )],
        )
        .unwrap(),
    );
    let mounted = BTreeSet::from(["main".to_owned(), "side".to_owned()]);
    let active = slots::active(&bundle, &mounted);
    assert_eq!(
        (
            active.slot(SlotName::Header).len(),
            active.slot(SlotName::Rail).len()
        ),
        (1, 1)
    );
    assert!(active.conflicts.is_empty(), "{:?}", active.conflicts);
    let mut engine = Engine::default();
    open(&mut engine, &bundle, "mini@global");
    // The rail sorts before the header, and still each click runs the entry that was clicked.
    for (slot, n) in [
        (SlotName::Header, 1),
        (SlotName::Rail, 2),
        (SlotName::Header, 1),
    ] {
        fire(
            &mut engine,
            &bundle,
            "mini@global",
            Trigger::Entry {
                slot,
                id: "tally".into(),
            },
            json!({}),
            &mounted,
        );
        assert_eq!(engine.view("mini@global").unwrap()["n"], n, "{slot:?}");
    }
    assert!(
        steps_for(
            &bundle,
            &Trigger::Entry {
                slot: SlotName::Composer,
                id: "tally".into()
            },
            &mounted
        )
        .is_none()
    );
    let unmounted = BTreeSet::from(["main".to_owned()]);
    assert!(
        steps_for(
            &bundle,
            &Trigger::Entry {
                slot: SlotName::Rail,
                id: "tally".into()
            },
            &unmounted
        )
        .is_none(),
        "the rail entry leaves with its view"
    );
}

#[test]
fn a_command_id_names_one_command_for_the_palette_a_chord_and_dispatch() {
    let twice = mini_with(
        r#""commands": [{ "id": "go", "title": "Go", "on": [] }, { "id": "go", "title": "Go again", "on": [] }],"#,
        &[],
    );
    let problems = twice.unwrap_err();
    assert!(
        problems
            .iter()
            .any(|p| p.file == "surface.json" && p.pointer == "/commands/1/id"),
        "{problems:?}"
    );

    let bundle = Rc::new(
        mini_with(
            r#""commands": [{ "id": "go", "title": "Go", "key": "cmd-alt-j", "on": [{ "do": "local.set", "path": "/n", "value": 1 }] }],"#,
            &[(
                "side",
                r#", "commands": [{ "id": "go", "title": "Side go", "key": "cmd-alt-h", "on": [{ "do": "local.set", "path": "/n", "value": 2 }] }]"#,
            )],
        )
        .unwrap(),
    );
    let mounted = BTreeSet::from(["side".to_owned()]);
    let active = slots::active(&bundle, &mounted);
    let titles: Vec<&str> = active.commands.iter().map(|c| c.title.as_str()).collect();
    assert_eq!(titles, ["Go"], "the manifest's command is kept");
    let keys: Vec<String> = active
        .keys
        .iter()
        .map(|(k, c)| format!("{} {}", k.label(true), c.title))
        .collect();
    assert_eq!(keys, ["⌥⌘J Go"], "the dropped command binds no key");
    assert_eq!(
        active.conflicts,
        ["Two commands are named go. Only the first one is kept.".to_owned()]
    );
    let mut engine = Engine::default();
    open(&mut engine, &bundle, "mini@global");
    fire(
        &mut engine,
        &bundle,
        "mini@global",
        Trigger::Command { id: "go".into() },
        json!({}),
        &mounted,
    );
    assert_eq!(
        engine.view("mini@global").unwrap()["n"],
        1,
        "dispatch runs the listed command"
    );
}

#[test]
fn a_views_contributions_that_name_another_view_exist_only_while_both_are_drawn() {
    let bundle = mini_with(
        "",
        &[
            (
                "a",
                r#", "slots": [{ "slot": "rail", "id": "hop", "label": "Hop", "on": [], "when": { "mounted": "view:b" } }],
                "commands": [{ "id": "jump", "title": "Jump", "key": "cmd-alt-j", "on": [], "when": { "mounted": "view:b" } }]"#,
            ),
            ("b", ""),
        ],
    )
    .unwrap();
    let only_a = BTreeSet::from(["a".to_owned()]);
    let both = BTreeSet::from(["a".to_owned(), "b".to_owned()]);
    // Mounting b adds them, and hiding b again takes them away, with the chord.
    for (mounted, live) in [(&only_a, false), (&both, true), (&only_a, false)] {
        let active = slots::active(&bundle, mounted);
        assert_eq!(active.slot(SlotName::Rail).len(), usize::from(live));
        assert_eq!(active.commands.len(), usize::from(live));
        assert_eq!(
            active.keys.len(),
            usize::from(live),
            "the chord exists only while view:b is drawn"
        );
        assert_eq!(
            steps_for(&bundle, &Trigger::Command { id: "jump".into() }, mounted).is_some(),
            live
        );
        assert_eq!(
            steps_for(
                &bundle,
                &Trigger::Entry {
                    slot: SlotName::Rail,
                    id: "hop".into()
                },
                mounted
            )
            .is_some(),
            live
        );
    }
}

#[test]
fn chords_refuse_spaces_and_invisible_marks_without_repeating_them() {
    for text in [
        "cmd-\n",
        "cmd-\t",
        "cmd-\u{202e}",
        "cmd-\u{200f}",
        "ctrl-shift- ",
        "\u{202e}-r",
        "cmd- -r",
        "cmd-",
    ] {
        let error = Chord::parse(text).unwrap_err();
        assert!(
            !error
                .chars()
                .any(|c| ir::hidden(c) || (c.is_whitespace() && c != ' ')),
            "{text:?}: {error:?}"
        );
    }
    assert_eq!(
        Chord::parse("ctrl-shift- ").unwrap_err(),
        "Write space for the space bar."
    );
    assert!(
        Chord::parse("ctrl-shift-space").unwrap().reserved(),
        "Studio's own chord has one spelling"
    );
    assert_eq!(Chord::parse("cmd-minus").unwrap().key, "-");
    assert!(
        Chord::parse("cmd-alt-é").is_ok(),
        "a visible letter of another script is a key"
    );
    // A reserved chord either is held, or names a key that no Surface can bind at all.
    for reserved in slots::RESERVED {
        match Chord::parse(reserved) {
            Ok(chord) => assert!(chord.reserved(), "{reserved}"),
            Err(error) => assert!(error.ends_with("is not a key."), "{reserved}: {error}"),
        }
    }
}

#[test]
fn studio_keys_keep_their_meaning_in_every_surface() {
    // studio.coding binds each Working Set key to its own verb, exactly as Studio lists them.
    let coding = coding();
    let all = slots::active(&coding, &BTreeSet::new());
    assert!(all.conflicts.is_empty(), "{:?}", all.conflicts);
    let mut bound = 0;
    for command in &coding.manifest.commands {
        let Some(chord) = &command.key else { continue };
        let verb = chord
            .studio_verb()
            .unwrap_or_else(|| panic!("{} is not a Studio key", command.id));
        assert_eq!(
            command.on,
            [ir::Step::Studio(ir::Studio::Working { verb, name: None })],
            "{}",
            command.id
        );
        bound += 1;
    }
    assert_eq!(
        bound,
        crate::working_set::Verb::ALL
            .iter()
            .filter(|v| v.default_key().is_some())
            .count()
    );
    assert_eq!(all.keys.len(), bound);

    // No example takes a reserved chord or one of Studio's keys, and none has a refusal to list.
    for embedded in EXAMPLES {
        let bundle = example_bundle(embedded.id);
        let views: BTreeSet<String> = bundle.views.keys().cloned().collect();
        let active = slots::active(&bundle, &views);
        assert!(
            active.conflicts.is_empty(),
            "{}: {:?}",
            embedded.id,
            active.conflicts
        );
        let commands = bundle.manifest.commands.iter().chain(
            bundle
                .views
                .values()
                .flatten()
                .flat_map(|v| v.commands.iter()),
        );
        for chord in commands.filter_map(|c| c.key.as_ref()) {
            assert!(
                !chord.reserved() && chord.studio_verb().is_none(),
                "{} binds {}",
                embedded.id,
                chord.label(true)
            );
        }
    }

    // Another Surface can bind a Studio key only to the very verb that Studio runs on it.
    let taken = |key: &str, on: &str| {
        let bundle = mini_with(
            &format!(
                r#""commands": [{{ "id": "mine", "title": "Mine", "key": "{key}", "on": {on} }}],"#
            ),
            &[],
        )
        .unwrap();
        let active = slots::active(&bundle, &BTreeSet::new());
        (active.keys.len(), active.conflicts.clone())
    };
    let toggle = r#"[{ "do": "local.toggle", "path": "/on" }]"#;
    assert_eq!(
        taken("cmd-alt-f", toggle),
        (
            0,
            vec!["Mine cannot use ⌥⌘F because Studio reserves it.".to_owned()]
        )
    );
    assert_eq!(taken("ctrl-alt-f", toggle).0, 0, "Ctrl is ⌘ off a Mac");
    assert_eq!(taken("f2", toggle).0, 0);
    assert_eq!(
        taken("f2", r#"[{ "do": "studio.list.next" }]"#),
        (1, vec![]),
        "the same verb keeps Studio's key"
    );
    assert_eq!(
        taken(
            "cmd-alt-r",
            r#"[{ "do": "studio.recipe.insert", "name": "ship" }]"#
        )
        .0,
        0,
        "one recipe is not the recipe form"
    );
    assert_eq!(taken("cmd-alt-g", toggle), (1, vec![]));

    // Two spellings of one press off a Mac are one chord, so the second is refused.
    let both = mini_with(
        r#""commands": [{ "id": "a", "title": "A", "key": "cmd-alt-j", "on": [] }, { "id": "b", "title": "B", "key": "ctrl-alt-j", "on": [] }],"#,
        &[],
    )
    .unwrap();
    let active = slots::active(&both, &BTreeSet::new());
    assert_eq!(active.keys.len(), 1);
    assert_eq!(
        active.conflicts,
        ["B cannot use ⌃⌥J because A already does.".to_owned()]
    );
}

#[test]
fn paths_name_the_repository_on_every_platform() {
    for path in [
        "..\\a",
        "a\\..\\b",
        "docs\\a.md",
        "C:\\a",
        "C:a",
        "c:/a",
        "\\\\host\\share\\a",
    ] {
        assert!(!ir::safe_path(path), "{path}");
    }
    assert!(ir::safe_path("src/main.rs") && ir::safe_path("docs/v1.2/notes.md"));
    let read = |path: &str| {
        let flow = format!(
            r#"{{ "flow": 1, "id": "go", "title": "Go", "steps": [{{ "id": "read", "run": "files.read", "title": "Read", "path": {} }}], "success": [] }}"#,
            json!(path)
        );
        mini_flow("files.read", &flow)
    };
    assert!(read("docs/CHANGELOG.md").is_ok());
    let problems = read("..\\secret").unwrap_err();
    assert!(
        problems
            .iter()
            .any(|p| p.file == "flows/go.json" && p.pointer == "/steps/0/path"),
        "{problems:?}"
    );
    let editor =
        view(r#"{"type": "embed", "part": "editor", "props": { "path": "C:\\Windows\\win.ini" }}"#);
    let refused = ir::parse(
        &files(&[("surface.json", MINIMAL), ("views/main.json", &editor)]),
        "h",
    )
    .unwrap_err();
    assert!(
        refused.iter().any(|p| p.pointer == "/root/props/path"),
        "{refused:?}"
    );
}

#[test]
fn a_flow_failure_patch_is_a_list_or_absent() {
    let flow = |failure: &str| {
        format!(
            r#"{{ "flow": 1, "id": "go", "title": "Go", "steps": [{{ "id": "t", "run": "terminal.run", "title": "Test", "command": ["bun", "test"] }}], "success": []{failure} }}"#
        )
    };
    assert!(mini_flow("terminal.run", &flow("")).is_ok());
    assert!(mini_flow("terminal.run", &flow(r#", "failure": []"#)).is_ok());
    for bad in [
        r#", "failure": {}"#,
        r#", "failure": 123"#,
        r#", "failure": { "op": "replace", "path": "/err", "value": "x" }"#,
    ] {
        let problems = mini_flow("terminal.run", &flow(bad)).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|p| p.file == "flows/go.json" && p.pointer == "/failure"),
            "{bad}: {problems:?}"
        );
    }
}

/// Reads a line the way a POSIX shell splits words, for single quotes and backslashes.
fn shell_words(line: &str) -> Vec<String> {
    let (mut out, mut word, mut started) = (Vec::new(), String::new(), false);
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            ' ' => {
                if started {
                    out.push(std::mem::take(&mut word));
                    started = false;
                }
            }
            '\'' => {
                started = true;
                for q in chars.by_ref() {
                    if q == '\'' {
                        break;
                    }
                    word.push(q);
                }
            }
            '\\' => {
                started = true;
                word.extend(chars.next());
            }
            c => {
                started = true;
                word.push(c);
            }
        }
    }
    if started {
        out.push(word);
    }
    out
}

#[test]
fn a_command_reads_back_to_exactly_its_words_wherever_a_person_approves_it() {
    let words = |args: &[&str]| -> Vec<String> { args.iter().map(|a| (*a).to_owned()).collect() };
    let cases = [
        words(&["git", "add", "a b"]),
        words(&["git", "add", "a", "b"]),
        words(&["echo", ""]),
        words(&["echo"]),
        words(&["echo", "it's"]),
        words(&["echo", "\"quoted\""]),
        words(&["echo", "a  b"]),
        words(&["echo", "$HOME", "*"]),
        words(&["echo", "naïve"]),
    ];
    let mut lines = BTreeSet::new();
    for command in &cases {
        let line = ir::command_line(command);
        assert_eq!(&shell_words(&line), command, "{line}");
        assert!(
            lines.insert(line.clone()),
            "{line} reads like another command"
        );
    }
    assert_eq!(ir::command_line(&cases[0]), "git add 'a b'");
    assert_eq!(ir::command_line(&cases[1]), "git add a b");
    assert_eq!(ir::command_line(&cases[2]), "echo ''");
    // Install and an update's diff list the same quoted line that the question before a run shows.
    let spaced = ir::FlowKind::Terminal {
        command: cases[0].clone(),
    }
    .describe();
    assert_eq!(spaced, "Run “git add 'a b'”");
    assert_ne!(
        spaced,
        ir::FlowKind::Terminal {
            command: cases[1].clone()
        }
        .describe()
    );
}

/// The success patch that the host sends for the release checks, from the call's own input.
fn passed(input: &Value) -> Vec<Value> {
    vec![
        json!({"op": "test", "path": "/lanes/1/cards/0/id", "value": input["card"]}),
        json!({"op": "add", "path": "/lanes/1/cards/0/log", "value": "Local checkout passed · Terminal 1 · exit 0 · 2.0 s"}),
        json!({"op": "add", "path": "/lanes/1/cards/0/reason", "value": ""}),
        json!({"op": "move", "from": "/lanes/1/cards/0", "path": "/lanes/2/cards/0"}),
        json!({"op": "add", "path": "/history/-", "value": input["greenAfter"]}),
    ]
}

/// The failure patch of `flows/checks.json`, with `{input.fromLane}` and `{input.fromIndex}` filled.
fn declined(input: &Value) -> Vec<Value> {
    let at = format!("/lanes/{}/cards/{}", input["fromLane"], input["fromIndex"]);
    vec![
        json!({"op": "test", "path": format!("{at}/id"), "value": input["card"]}),
        json!({"op": "add", "path": format!("{at}/reason"), "value": "You declined the command."}),
        json!({"op": "add", "path": format!("{at}/log"), "value": ""}),
        json!({"op": "move", "from": at, "path": "/lanes/3/cards/0"}),
    ]
}

fn started(effects: &[Effect]) -> Call {
    effects
        .iter()
        .find_map(|e| match e {
            Effect::Call(call) => Some(call.clone()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no flow started: {effects:?}"))
}

#[test]
fn run_checks_names_where_the_card_was_and_counts_green_once_from_every_lane() {
    let board = example_bundle("release-board");
    let instance = "release-board@repo:orchard";
    let mounted = BTreeSet::from(["board".to_owned()]);
    let command = steps_for(
        &board,
        &Trigger::Command {
            id: "run-checks".into(),
        },
        &mounted,
    )
    .unwrap();
    let action = board_steps(&board, Handler::Action(0));
    let mut engine = Engine::default();
    open(&mut engine, &board, instance);
    let ids = |engine: &Engine, lane: usize| -> Vec<Value> {
        engine.view(instance).unwrap()["lanes"][lane]["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].clone())
            .collect()
    };

    // ⌘⇧R from To do. A flow's input reads the state from before the optimistic move.
    let call = started(&engine.dispatch(instance, &command, &json!({}), &json!({}), false));
    assert_eq!(
        call.input,
        json!({ "card": "checks", "fromLane": 0, "fromIndex": 0, "greenAfter": 1 })
    );
    assert_eq!(ids(&engine, 1), [json!("checks")], "the move is optimistic");
    // Declined, the failure patch finds the card where it was and moves it to Needs work.
    engine.settle(
        &call.execution,
        false,
        &declined(&call.input),
        Some("You declined the command."),
    );
    assert!(ids(&engine, 1).is_empty() && ids(&engine, 0).len() == 2);
    assert_eq!(ids(&engine, 3), [json!("checks")]);
    assert_eq!(
        engine.view(instance).unwrap()["lanes"][3]["cards"][0]["reason"],
        "You declined the command."
    );

    // From Needs work it passes into Green as the first green item.
    let call = started(&engine.dispatch(instance, &command, &json!({}), &json!({}), false));
    assert_eq!(
        call.input,
        json!({ "card": "checks", "fromLane": 3, "fromIndex": 0, "greenAfter": 1 })
    );
    engine.settle(&call.execution, true, &passed(&call.input), None);
    assert_eq!(ids(&engine, 2), [json!("checks")]);

    // Run again from Green, by ⌘⇧R and by the card's action, it is still the one green item.
    let call = started(&engine.dispatch(instance, &command, &json!({}), &json!({}), false));
    assert_eq!(
        call.input,
        json!({ "card": "checks", "fromLane": 2, "fromIndex": 0, "greenAfter": 1 })
    );
    engine.settle(&call.execution, true, &passed(&call.input), None);
    let event = card_event(&engine, instance, 2, 0);
    let call = started(&engine.dispatch(instance, &action, &event, &json!({}), false));
    assert_eq!(
        call.input,
        json!({ "card": "checks", "fromLane": 2, "fromIndex": 0, "greenAfter": 1 })
    );

    // ⌘⇧R waits behind that run. It starts once the run passes and still counts one green item.
    let waits = engine.dispatch(instance, &command, &json!({}), &json!({}), false);
    assert!(
        matches!(waits.as_slice(), [Effect::Notice(n)] if n.contains("Waiting")),
        "{waits:?}"
    );
    let next = started(&engine.settle(&call.execution, true, &passed(&call.input), None));
    assert_eq!(
        next.input,
        json!({ "card": "checks", "fromLane": 2, "fromIndex": 0, "greenAfter": 1 })
    );
    engine.settle(&next.execution, true, &passed(&next.input), None);
    assert_eq!(
        engine.view(instance).unwrap()["history"],
        json!([1, 1, 1, 1])
    );
    assert_eq!(ids(&engine, 2), [json!("checks")]);
}

/// A bundle whose compact layout is `root`, with `slots` and views given by their root elements.
fn listed(root: Value, slots: Value, views: &[(&str, &Value)]) -> Result<Bundle, Vec<ir::Problem>> {
    ir::parse(&listed_files(root, slots, views), "h")
}

/// The files of [`listed`], for a test that changes one of them.
fn listed_files(root: Value, slots: Value, views: &[(&str, &Value)]) -> Files {
    let manifest = json!({
        "surface": 1, "id": "listed", "version": "1.0.0", "title": "Listed",
        "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": {} },
        "layouts": { "compact": { "root": root } },
        "slots": slots
    });
    let mut all = Files::new();
    all.insert("surface.json".to_owned(), manifest.to_string().into_bytes());
    for (id, root) in views {
        let text = json!({ "view": 1, "id": id, "title": id, "root": root }).to_string();
        all.insert(format!("views/{id}.json"), text.into_bytes());
    }
    all
}

/// A view that only replaces a part draws with that part on its way, so a list in it that embeds
/// the same part repeats the built-in part, exactly as the renderer draws it. The same view placed
/// by a layout leaf or a slot entry draws from no part, so each item would draw the view again and
/// it is refused. So is a replacement whose item repeats another replacement that runs steps.
#[test]
fn a_replacement_that_lists_its_own_part_repeats_the_built_in_part() {
    let pick = json!([{ "do": "local.set", "path": "/picked", "value": { "$event": "/item" } }]);
    let list = |item: Value| json!({ "type": "list", "label": "Picks", "items": ["a", "b"], "item": item, "on": pick });
    let embed = |part: &str| json!({ "type": "embed", "part": part });
    let leaf = |view: &str| json!({ "kind": "view", "view": view });
    let own = json!({ "replace": "part:changesReview", "view": "picker", "fallback": "builtin" });
    let main = embed("changesReview");
    let picker = list(embed("changesReview"));

    // Drawn only for changesReview, its items embed the built-in part.
    let bundle = listed(
        leaf("main"),
        json!([own]),
        &[("main", &main), ("picker", &picker)],
    );
    assert!(
        bundle.is_ok(),
        "a replacement may list its own part: {:?}",
        bundle.as_ref().err()
    );

    let refused = |name: &str, found: Result<Bundle, Vec<ir::Problem>>, inner: &str| {
        let Err(problems) = found else {
            panic!("{name} is refused")
        };
        assert_eq!(problems.len(), 1, "{name}: {problems:?}");
        let p = &problems[0];
        assert!(
            p.file == "views/picker.json"
                && p.pointer == "/root/item"
                && p.message.contains(&format!("views/{inner}.json"))
                && p.message.contains("cannot run steps"),
            "{name}: {problems:?}"
        );
    };
    // A layout leaf draws it from no part, so each item draws it again.
    refused(
        "leaf",
        listed(
            leaf("picker"),
            json!([own]),
            &[("main", &main), ("picker", &picker)],
        ),
        "picker",
    );
    // So does a slot entry.
    let entry = json!({ "slot": "beside", "id": "picks", "view": "picker" });
    refused(
        "entry",
        listed(
            leaf("main"),
            json!([own, entry]),
            &[("main", &main), ("picker", &picker)],
        ),
        "picker",
    );
    // Drawn only for changesReview, an item that embeds myView still repeats its replacement.
    let other = json!({ "replace": "part:myView", "view": "steps", "fallback": "builtin" });
    let steps = list(json!({ "type": "text", "text": { "$item": "" } }));
    let lists_my_view = list(embed("myView"));
    let views = [
        ("main", &main),
        ("picker", &lists_my_view),
        ("steps", &steps),
    ];
    refused(
        "other",
        listed(leaf("main"), json!([own, other]), &views),
        "steps",
    );
}

/// A view is checked with the parts on the way in each drawing that reaches it. Inside `picker`,
/// which draws for changesReview, `groups` draws for myView and lists changesReview as the
/// built-in part, so nothing that runs steps repeats. Once anything draws `groups` without
/// changesReview on the way, each of its items draws `picker` again and it is refused.
#[test]
fn a_replacement_is_checked_with_the_parts_on_its_way() {
    let list = |item: Value| json!({ "type": "list", "label": "Groups", "items": ["a", "b"], "item": item });
    let runs = |item: Value| {
        let mut out = list(item);
        out["on"] =
            json!([{ "do": "local.set", "path": "/picked", "value": { "$event": "/item" } }]);
        out
    };
    let embed = |part: &str| json!({ "type": "embed", "part": part });
    let replace = |part: &str, view: &str| json!({ "replace": format!("part:{part}"), "view": view, "fallback": "builtin" });
    let leaf = json!({ "kind": "view", "view": "main" });
    let beside_my_view =
        json!({ "kind": "split", "children": [leaf, { "kind": "part", "part": "myView" }] });
    let refused = |name: &str, found: Result<Bundle, Vec<ir::Problem>>, file: &str| {
        let Err(problems) = found else {
            panic!("{name} is refused")
        };
        assert_eq!(problems.len(), 1, "{name}: {problems:?}");
        let p = &problems[0];
        assert!(
            p.file == file && p.pointer == "/root/item" && p.message.contains("views/picker.json"),
            "{name}: {problems:?}"
        );
    };

    let main = embed("changesReview");
    let picker = runs(embed("myView"));
    let groups = list(embed("changesReview"));
    let slots = json!([
        replace("changesReview", "picker"),
        replace("myView", "groups")
    ]);
    let views = [("main", &main), ("picker", &picker), ("groups", &groups)];
    let bundle = listed(leaf.clone(), slots.clone(), &views);
    assert!(
        bundle.is_ok(),
        "both parts are on the way to groups: {:?}",
        bundle.as_ref().err()
    );

    // A part leaf draws groups with only myView on the way.
    refused(
        "part leaf",
        listed(beside_my_view.clone(), slots.clone(), &views),
        "views/groups.json",
    );
    // A drawn view's own slot entry draws it with nothing on the way.
    let placing = |id: &str, root: &Value| {
        let mut all = listed_files(leaf.clone(), slots.clone(), &views);
        let text = json!({ "view": 1, "id": id, "title": id, "root": root, "slots": [{ "slot": "beside", "id": "own", "view": "groups" }] });
        all.insert(format!("views/{id}.json"), text.to_string().into_bytes());
        ir::parse(&all, "h")
    };
    refused("view slot", placing("main", &main), "views/groups.json");
    // The entry of a view that nothing draws never exists, so it refuses no other view.
    let spare = placing("spare", &json!({ "type": "text", "text": "Spare" }));
    assert!(
        spare.is_ok(),
        "nothing draws spare: {:?}",
        spare.as_ref().err()
    );

    // One view for two parts is checked for each part that draws it, and for no other.
    let own = runs(embed("changesReview"));
    let slots = json!([
        replace("changesReview", "picker"),
        replace("myView", "picker")
    ]);
    let views = [("main", &main), ("picker", &own)];
    let bundle = listed(leaf.clone(), slots.clone(), &views);
    assert!(
        bundle.is_ok(),
        "only changesReview draws picker: {:?}",
        bundle.as_ref().err()
    );
    refused(
        "second part",
        listed(beside_my_view, slots, &views),
        "views/picker.json",
    );
}

/// Every part replaced by a view that lists every part is the most that replacements can embed
/// each other. It is read in whole. When one of those views runs steps, every list that can
/// reach it is refused, and its own list, which only draws inside it, is not.
#[test]
fn replacements_that_all_embed_each_other_are_checked_in_full() {
    let embeds = Part::ALL.map(|part| json!({ "type": "embed", "part": part.name() }));
    let every = json!({ "type": "list", "label": "All", "items": ["a", "b"], "item": { "type": "stack", "children": embeds } });
    let mut runs = every.clone();
    runs["on"] = json!([{ "do": "local.set", "path": "/picked", "value": { "$event": "/item" } }]);
    let ids = Part::ALL.map(|part| format!("for-{}", part.name().to_lowercase()));
    let slots: Vec<Value> = Part::ALL
        .iter()
        .zip(&ids)
        .map(|(part, id)| json!({ "replace": format!("part:{}", part.name()), "view": id, "fallback": "builtin" }))
        .collect();
    let read = |last: &Value| {
        let mut views = vec![("main", &every)];
        views.extend(
            ids.iter()
                .map(|id| (id.as_str(), if id == "for-myview" { last } else { &every })),
        );
        listed(
            json!({ "kind": "view", "view": "main" }),
            json!(slots),
            &views,
        )
    };
    let bundle = read(&every);
    assert!(
        bundle.is_ok(),
        "nothing that repeats runs steps: {:?}",
        bundle.as_ref().err()
    );
    let Err(problems) = read(&runs) else {
        panic!("a list that runs steps repeats")
    };
    // All seven embeds of main, and six of each other view, whose own part is always on its way.
    assert_eq!(problems.len(), 7 + 6 * 6, "{problems:?}");
    assert!(
        problems
            .iter()
            .all(|p| p.message.contains("views/for-myview.json")),
        "{problems:?}"
    );
    assert!(
        problems.iter().all(|p| p.file != "views/for-myview.json"),
        "{problems:?}"
    );
}
