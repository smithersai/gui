//! Journeys through the Working Set's durable aggregate, without a window.

use serde_json::json;

use super::*;
use crate::surface::CODING;
use crate::surface::layout::Class;
use crate::working_set::compare::ChangeSet;
use crate::working_set::items::NewNote;
use crate::working_set::port::{Found, digest};
use crate::working_set::recipes::{Context, ParamValue};
use crate::working_set::tray::Role;

fn found(kind: FileKind, origin: FileOrigin, path: &str, text: &str) -> Found {
    Found {
        kind,
        origin,
        name: path
            .rsplit('/')
            .next()
            .unwrap_or(path)
            .split('.')
            .next()
            .unwrap_or_default()
            .to_owned(),
        path: path.to_owned(),
        digest: digest(text),
        text: text.to_owned(),
        json: serde_json::from_str(text).unwrap_or(json!({})),
    }
}

fn discovery(files: Vec<Found>) -> Discovery {
    Discovery {
        available: true,
        files,
        ..Discovery::default()
    }
}

fn key(task: &str) -> Key {
    Some(task.to_owned())
}

#[test]
fn an_empty_working_set_sends_exactly_the_message() {
    let mut desk = Desk::default();
    assert_eq!(
        desk.compose(&None, "hello").unwrap(),
        ("hello".to_owned(), None)
    );
    desk.tray_mut(&None);
    assert_eq!(
        desk.compose(&None, "hello").unwrap(),
        ("hello".to_owned(), None)
    );
    // A personal rule without globs joins only a send that carries a Tray.
    let rules = rule_set(&discovery(vec![found(
        FileKind::Rule,
        FileOrigin::Personal,
        "rules/brief.json",
        r#"{"id":"brief","text":"Be brief."}"#,
    )]));
    desk.apply_rules(&None, None, &rules);
    assert_eq!(
        desk.compose(&None, "hello").unwrap(),
        ("hello".to_owned(), None)
    );
    desk.tray_mut(&None)
        .add_file("README.md", Role::Reference)
        .unwrap();
    desk.tray_mut(&None)
        .feed("README.md", "# Readme\n".into())
        .unwrap();
    desk.apply_rules(&None, None, &rules);
    let (text, manifest) = desk.compose(&None, "hello").unwrap();
    assert!(
        text.starts_with("hello\n\n") && text.contains("Be brief."),
        "{text}"
    );
    assert_eq!(manifest.unwrap().attachments.len(), 2);
}

#[test]
fn the_document_round_trips_and_a_damaged_part_costs_only_itself() {
    let mut desk = Desk {
        budget: Some(4_000),
        alphabet: "asdfjkl".into(),
        scope: Scope::Highest,
        ..Desk::default()
    };
    desk.board.ensure("t1", ListSpec::attention());
    desk.set_settings(
        items::ATTENTION,
        ListSettings {
            dismiss: Some(Dismiss::View),
            silent: Some(vec![Severity::Completion]),
        },
    );
    assert!(desk.overlay.swap(CODING, Class::Wide, "/a", "/b"));
    assert!(
        desk.take_dirty() && !desk.take_dirty(),
        "each change saves once"
    );
    let value = desk.to_value();
    let back = Desk::restore(&value);
    assert_eq!(
        (back.budget, back.alphabet.as_str(), &back.scope),
        (Some(4_000), "asdfjkl", &Scope::Highest)
    );
    assert_eq!(back.settings(items::ATTENTION).dismiss, Some(Dismiss::View));
    assert_eq!(
        back.board.list("t1", items::ATTENTION).unwrap().spec.silent,
        [Severity::Completion]
    );
    assert_eq!(back.overlay, desk.overlay);

    let mut damaged = value.clone();
    damaged["board"] = json!("not a board");
    damaged["overlay"] = json!([1, 2, 3]);
    damaged["budget"] = json!(0);
    damaged["alphabet"] = json!("\u{1b}[31m");
    damaged["captures"] = json!([{ "id": "Bad Id" }, 7]);
    let back = Desk::restore(&damaged);
    assert!(back.board.tasks.is_empty() && back.overlay.is_empty() && back.captures.is_empty());
    assert_eq!((back.budget, back.alphabet.as_str()), (None, ""));
    assert_eq!(back.scope, Scope::Highest, "the good parts stay");
    assert_eq!(Desk::restore(&json!(null)).budget, None);
}

#[test]
fn triage_captures_traverses_and_gathers_into_the_draft() {
    let capture = Capture::parse(&json!({
        "id": "failing",
        "title": "Failing tests",
        "template": "FAIL {name}",
        "key": ["name"]
    }))
    .unwrap();
    let scan = capture.scan("ok one\nFAIL alpha\nFAIL beta\n");
    assert_eq!(
        scan.rows.len(),
        2,
        "two FAIL lines and one ok give two rows"
    );
    let mut desk = Desk::default();
    let published = desk.publish_scan("t1", &capture, &scan, "/work/repo");
    assert_eq!((published.new, published.resolved), (2, 0));

    let list = capture_list(&capture);
    let first = desk.board.step(&Scope::All, None, true, 0).unwrap();
    assert_eq!(first.counter(), "1/2 · Error · alpha");
    let second = desk
        .board
        .step(&Scope::All, Some(&first.stop), true, 0)
        .unwrap();
    assert_eq!((second.at, second.title.as_str()), (2, "beta"));

    let task = key("t1");
    assert_eq!(
        desk.gather_items(&task, &[first.stop.clone(), second.stop.clone()]),
        2
    );
    let (text, manifest) = desk.compose(&task, "Fix these failures").unwrap();
    assert!(text.starts_with("Fix these failures\n\n"));
    assert_eq!(text.matches("[c-").count(), 2, "each item once: {text}");
    assert_eq!(manifest.unwrap().blocks(BlockKind::Item).count(), 2);

    // A manual refresh with one failure resolves the other.
    let again = desk.publish_scan("t1", &capture, &capture.scan("FAIL alpha\n"), "/work/repo");
    assert_eq!((again.repeated, again.resolved), (1, 1));
    let rows: Vec<&str> = desk
        .board
        .list("t1", &list)
        .unwrap()
        .rows()
        .iter()
        .map(|i| i.title.as_str())
        .collect();
    assert_eq!(rows, ["alpha"]);
}

#[test]
fn identical_republishes_count_up_and_changed_evidence_reopens_once() {
    let capture = Capture::parse(&json!({
        "id": "lint",
        "template": "{path}:{line:int}: {message}",
        "key": ["path", "line"]
    }))
    .unwrap();
    let mut desk = Desk::default();
    let list = capture_list(&capture);
    let text = "src/a.rs:3: unused variable\n";
    for _ in 0..3 {
        desk.publish_scan("t1", &capture, &capture.scan(text), "");
    }
    let rows = desk.board.list("t1", &list).unwrap().rows().len();
    let item = desk.board.list("t1", &list).unwrap().rows()[0].clone();
    assert_eq!(
        (rows, item.count, desk.board.badge("t1", 0).unread),
        (1, 3, 1)
    );
    assert_eq!(item.location.label(), "src/a.rs:3");

    let stop = Stop::new("t1", &list, &item.key);
    desk.board.ack(&stop);
    let mut restored = Desk::restore(&desk.to_value());
    restored.publish_scan("t1", &capture, &capture.scan(text), "");
    assert_eq!(
        restored.board.badge("t1", 0).unread,
        0,
        "an acknowledged item stays read"
    );
    restored.publish_scan(
        "t1",
        &capture,
        &capture.scan("src/a.rs:3: unused import\n"),
        "",
    );
    let reopened: Vec<_> = restored
        .board
        .list("t1", &list)
        .unwrap()
        .rows()
        .into_iter()
        .filter(|i| i.changed)
        .collect();
    assert_eq!(reopened.len(), 1);
    assert_eq!(restored.board.badge("t1", 0).unread, 1);
}

#[test]
fn repository_rules_wait_for_their_hash_and_an_edit_asks_again() {
    const RULE: &str = r#"{"id":"editor-style","text":"Keep editor code allocation free.","globs":["crates/editor/**/*.rs"]}"#;
    let task = key("t1");
    let mut desk = Desk::default();
    let set = rule_set(&discovery(vec![found(
        FileKind::Rule,
        FileOrigin::Repo,
        ".smithers/rules/editor.json",
        RULE,
    )]));
    desk.tray_mut(&task)
        .add_file("crates/editor/src/lib.rs", Role::Reference)
        .unwrap();
    desk.tray_mut(&task)
        .feed("crates/editor/src/lib.rs", "pub fn a() {}\n".into())
        .unwrap();

    let waiting = desk.apply_rules(&task, Some("orchard"), &set);
    assert_eq!((waiting.withheld, waiting.chip()), (1, None));
    assert_eq!(waiting.review.notice.as_deref(), Some("review 1 repo rule"));
    assert!(
        !desk
            .compose(&task, "go")
            .unwrap()
            .0
            .contains("allocation free")
    );

    let hash = set.hash.clone().unwrap();
    assert!(desk.acknowledge("orchard", &set, &hash));
    let trusted = desk.apply_rules(&task, Some("orchard"), &set);
    assert_eq!(trusted.chip().as_deref(), Some("1 rule"));
    assert_eq!(
        desk.compose(&task, "go")
            .unwrap()
            .0
            .matches("allocation free")
            .count(),
        1
    );

    desk.tray_mut(&task).remove("crates/editor/src/lib.rs");
    desk.tray_mut(&task)
        .add_file("README.md", Role::Reference)
        .unwrap();
    desk.tray_mut(&task)
        .feed("README.md", "# Hi\n".into())
        .unwrap();
    assert_eq!(desk.apply_rules(&task, Some("orchard"), &set).chip(), None);
    assert!(
        !desk
            .compose(&task, "go")
            .unwrap()
            .0
            .contains("allocation free")
    );

    desk.tray_mut(&task)
        .add_file("crates/editor/src/lib.rs", Role::Reference)
        .unwrap();
    desk.tray_mut(&task)
        .feed("crates/editor/src/lib.rs", "pub fn a() {}\n".into())
        .unwrap();
    let edited = RULE.replace("allocation free", "fast");
    let changed = rule_set(&discovery(vec![found(
        FileKind::Rule,
        FileOrigin::Repo,
        ".smithers/rules/editor.json",
        &edited,
    )]));
    let review = desk.apply_rules(&task, Some("orchard"), &changed);
    assert_eq!(
        review.review.notice.as_deref(),
        Some("review 1 changed rule")
    );
    assert_eq!(review.chip(), None, "an edited rule does not apply");
    assert!(
        !desk.acknowledge("orchard", &changed, &hash),
        "the old hash trusts nothing new"
    );
}

#[test]
fn recipes_resolve_nearest_first_and_bind_quoted_arguments() {
    let files = vec![
        found(
            FileKind::Recipe,
            FileOrigin::Repo,
            ".smithers/recipes/review.recipe.json",
            r#"{"template":"Repo review of $ARGUMENTS"}"#,
        ),
        found(
            FileKind::Recipe,
            FileOrigin::Package("crates/ui".into()),
            "crates/ui/.smithers/recipes/review.recipe.json",
            r#"{"template":"Check $1 with policy $2. !cargo test stays text."}"#,
        ),
        found(
            FileKind::Recipe,
            FileOrigin::Personal,
            "recipes/ship.recipe.json",
            r#"{"include":["test"],"template":"ship"}"#,
        ),
        found(
            FileKind::Recipe,
            FileOrigin::Personal,
            "recipes/test.recipe.json",
            r#"{"template":"test"}"#,
        ),
    ];
    let catalog = catalog(&discovery(files.clone()));
    let inside = Context {
        location: Some("crates/ui/src".into()),
        ..Context::default()
    };
    let form = catalog
        .open("/review \"retry handling\" fast", &inside)
        .unwrap();
    assert_eq!(
        form.insert().unwrap(),
        "Check retry handling with policy fast. !cargo test stays text."
    );
    assert!(
        catalog
            .override_diff("review", Some("crates/ui/src"))
            .unwrap()
            .changed()
    );
    let root = catalog.open("/review a b", &Context::default()).unwrap();
    assert_eq!(root.insert().unwrap(), "Repo review of a b");
    let entry = catalog
        .list(None)
        .into_iter()
        .find(|e| e.name == "review")
        .unwrap();
    assert_eq!(entry.badge, "Repo");
    assert!(
        entry.shadowed.iter().any(|s| s.badge == "Built-in"),
        "the built-in is listed as shadowed"
    );

    let ship = catalog.open("/ship", &Context::default()).unwrap();
    assert_eq!(
        ship.insert().unwrap(),
        "test\n\nship",
        "includes come first"
    );
    let mut cyclic = files;
    cyclic[3] = found(
        FileKind::Recipe,
        FileOrigin::Personal,
        "recipes/test.recipe.json",
        r#"{"include":["ship"],"template":"test"}"#,
    );
    let blocked = catalog_of(cyclic)
        .open("/ship", &Context::default())
        .unwrap();
    assert_eq!(blocked.blocked.as_deref(), Some("ship → test → ship"));
    assert!(blocked.insert().is_err());
}

fn catalog_of(files: Vec<Found>) -> Catalog {
    catalog(&discovery(files))
}

#[test]
fn a_recipe_form_reads_fresh_bindings_at_each_invocation() {
    let catalog = catalog(&Discovery::default());
    let on = |file: &str| Context {
        active_file: Some(file.into()),
        ..Context::default()
    };
    let mut first = catalog.open("/review", &on("src/a.rs")).unwrap();
    first
        .set("focus", ParamValue::Text("security".into()))
        .unwrap();
    assert!(first.insert().unwrap().contains("src/a.rs for security"));
    let second = catalog.open("/review", &on("src/b.rs")).unwrap();
    let text = second.insert().unwrap();
    assert!(
        text.contains("src/b.rs for correctness") && !text.contains("src/a.rs"),
        "{text}"
    );
    let explain = catalog.open("/explain", &Context::default()).unwrap();
    assert_eq!(explain.blocked.as_deref(), Some("Fill in selection."));
}

#[test]
fn review_notes_count_as_sent_only_after_a_real_send() {
    let mut desk = Desk::default();
    let task = key("t1");
    let note = |path: &str, start: u32, end: u32, body: &str| NewNote {
        task: "t1".into(),
        path: path.into(),
        start,
        end,
        patch: String::new(),
        body: body.into(),
        quote: "+let x = 1;".into(),
    };
    desk.board
        .add_note(&note("src/a.rs", 3, 4, "Rename this"))
        .unwrap();
    desk.board
        .add_note(&note("src/b.rs", 10, 10, "Handle the error"))
        .unwrap();
    assert_eq!(desk.gather_notes(&task, "t1").unwrap(), 2);
    let (text, _) = desk.compose(&task, "Please address the notes").unwrap();
    assert_eq!(text.matches("src/a.rs:3–4").count(), 1, "{text}");
    assert_eq!(text.matches("src/b.rs:10").count(), 1);

    // Clearing the draft and the Tray sends nothing.
    desk.tray_mut(&task).clear();
    assert!(desk.board.notes("t1").iter().all(|n| !n.sent));
    desk.gather_notes(&task, "t1").unwrap();
    let (text, manifest) = desk.compose(&task, "go").unwrap();
    let carried = desk.carry(&task, manifest.unwrap());
    assert_eq!(desk.settle(&task, "t1", &carried, &text), 2);
    assert!(desk.board.notes("t1").iter().all(|n| n.sent));
    assert!(
        desk.tray(&task).unwrap().is_empty(),
        "a real send empties the Tray"
    );
    assert!(
        desk.gather_notes(&task, "t1").is_err(),
        "sent notes are not gathered again"
    );
}

#[test]
fn an_over_budget_tray_blocks_send_with_the_excess() {
    let mut desk = Desk::default();
    let tray = desk.tray_mut(&None);
    tray.set_budget(Some(4_000)).unwrap();
    tray.add_file("src/big.rs", Role::Editable).unwrap();
    tray.feed("src/big.rs", "x".repeat(20_000)).unwrap();
    let why = desk.compose(&None, "hi").unwrap_err();
    assert!(why.contains("over by"), "{why}");
    desk.tray_mut(&None)
        .add_file("src/late.rs", Role::Reference)
        .unwrap();
    assert_eq!(
        desk.compose(&None, "hi").unwrap_err(),
        "Waiting for 1 file to load."
    );
}

#[test]
fn a_tray_holding_a_source_reference_is_refused() {
    let mut desk = Desk::default();
    let tray = desk.tray_mut(&None);
    tray.add_file("docs/a.md", Role::Reference).unwrap();
    tray.feed("docs/a.md", "See [Source a.rs:1 · repo@abc]\n".into())
        .unwrap();
    assert!(
        desk.compose(&None, "hi")
            .unwrap_err()
            .contains("source reference")
    );
    // Beside the words it is a quotation. The host never looks for references in it.
    let manifest = desk.manifest(&None).unwrap().expect("the Tray has a file");
    assert_eq!(
        manifest.entries[0].text(),
        "See [Source a.rs:1 · repo@abc]\n"
    );
}

#[test]
fn the_last_sent_edit_set_flags_outside_paths_across_restarts() {
    let mut desk = Desk::default();
    let task = key("t1");
    {
        let tray = desk.tray_mut(&task);
        tray.add_file("src/a.rs", Role::Editable).unwrap();
        tray.add_file("src/b.rs", Role::Reference).unwrap();
        tray.feed("src/a.rs", "a\n".into()).unwrap();
        tray.feed("src/b.rs", "b\n".into()).unwrap();
    }
    let (text, manifest) = desk.compose(&task, "edit a").unwrap();
    let carried = desk.carry(&task, manifest.unwrap());
    desk.settle(&task, "t1", &carried, &text);
    assert!(desk.outside("t1", "src/b.rs"));
    assert!(!desk.outside("t1", "./src/a.rs"));
    let restored = Desk::restore(&desk.to_value());
    assert!(restored.outside("t1", "src/b.rs") && !restored.outside("t1", "src/a.rs"));
    assert!(
        !restored.outside("t2", "src/b.rs"),
        "another task has no boundary"
    );
}

/// The documented task row of `protocol/TASKS.md`: `t1` at revision 1, waiting on decision `d1`.
fn documented_task() -> studio_model::Task {
    let doc = include_str!("../../../../protocol/TASKS.md");
    let row = doc
        .split_once("```row\n")
        .and_then(|(_, rest)| rest.lines().next())
        .unwrap();
    serde_json::from_str(row).unwrap()
}

#[test]
fn a_late_empty_attention_refresh_cannot_resolve_a_newer_decision() {
    let surface = Spec::default();
    let mut desk = Desk::default();
    let mut deciding = documented_task();
    deciding.revision = 2;
    let decision = Stop::new("t1", items::ATTENTION, "decision");
    let open = |desk: &Desk| {
        desk.board
            .item(&decision)
            .is_some_and(|item| !item.resolved)
    };
    assert!(desk.sync_attention(&deciding, &surface));
    assert!(open(&desk));

    // Revision 1 was quiet. Its empty snapshot arrives after revision 2 and changes nothing.
    let mut quiet = documented_task();
    quiet.phase = studio_model::Phase::Working;
    quiet.decision = None;
    assert!(
        items::attention(&quiet).is_empty(),
        "revision 1 finds nothing"
    );
    assert!(!desk.sync_attention(&quiet, &surface));
    assert!(open(&desk));
    assert!(desk.board.badge("t1", 0).reason.starts_with("Approval"));

    // The revision survives a restart, so the late snapshot is still refused.
    let mut desk = Desk::restore(&desk.to_value());
    assert!(!desk.sync_attention(&quiet, &surface));
    assert!(open(&desk));

    // A current empty snapshot resolves the decision, and a late revision 2 cannot bring it back.
    quiet.revision = 3;
    assert!(desk.sync_attention(&quiet, &surface));
    assert!(!open(&desk));
    desk.sync_attention(&deciding, &surface);
    assert!(!open(&desk));
    assert_eq!(desk.board.badge("t1", 0).unread, 0);
}

#[test]
fn the_same_key_in_two_lists_gathers_as_two_blocks_and_one_stop_as_one() {
    let mut desk = Desk::default();
    for (list, evidence) in [("ci", "assert 1 == 2"), ("lint", "unused import")] {
        assert!(desk.board.ensure("t1", ListSpec::new(list, list).unwrap()));
        let finding = Finding::new("t1", Source::Capture, "alpha", &format!("{list} alpha"))
            .unwrap()
            .with_severity(Severity::Error)
            .with_evidence(&[evidence]);
        assert_eq!(desk.board.publish(list, finding), Outcome::New);
    }
    let ci = Stop::new("t1", "ci", "alpha");
    let lint = Stop::new("t1", "lint", "alpha");
    let (ci_item, lint_item) = (
        desk.board.item(&ci).unwrap(),
        desk.board.item(&lint).unwrap(),
    );
    assert_eq!(
        items::Citation::of_item(ci_item).id,
        items::Citation::of_item(lint_item).id,
        "task and key alone collide"
    );
    let ids = [
        items::Citation::of_stop(&ci, ci_item).id,
        items::Citation::of_stop(&lint, lint_item).id,
    ];
    assert_ne!(ids[0], ids[1]);

    let task = key("t1");
    desk.gather_items(&task, &[ci.clone(), lint, ci]);
    let (text, manifest) = desk.compose(&task, "Fix both").unwrap();
    let manifest = manifest.unwrap();
    let blocks: BTreeSet<&str> = manifest.blocks(BlockKind::Item).collect();
    assert_eq!(manifest.blocks(BlockKind::Item).count(), 2, "{text}");
    for id in &ids {
        assert!(
            blocks.contains(id.as_str()),
            "{id} is missing from {blocks:?}"
        );
        assert_eq!(text.matches(&format!("[{id}]")).count(), 1, "{text}");
    }
}

#[test]
fn comparing_with_another_task_keeps_the_overlaps_found_against_the_first() {
    const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
    const A: &str = "--- a/src/shared.rs\n+++ b/src/shared.rs\n@@ -10,2 +10,2 @@\n-a\n-b\n+c\n+d\n";
    const B: &str =
        "--- a/src/shared.rs\n+++ b/src/shared.rs\n@@ -10,2 +10,3 @@\n-a\n-b\n+x\n+y\n+z\n";
    const ELSEWHERE: &str = "--- a/docs/notes.md\n+++ b/docs/notes.md\n@@ -1 +1 @@\n-old\n+new\n";
    let a = ChangeSet::parse("t1", BASE, A);
    let open = |desk: &Desk| -> Vec<String> {
        let rows = desk.board.list("t1", COMPARE_LIST).unwrap().rows();
        rows.iter().map(|item| item.key.clone()).collect()
    };
    let mut desk = Desk::default();
    let with_b = Comparison::new(&a, &ChangeSet::parse("t2", BASE, B));
    assert_eq!(desk.sync_compare(&with_b).new, 1);
    assert_eq!(open(&desk), ["compare/t2/src/shared.rs"]);

    // A row kept from before keys named their other task.
    let legacy = Finding::new("t1", Source::Compare, "src/shared.rs", "Also changed in t2")
        .unwrap()
        .with_severity(Severity::Warning);
    assert_eq!(desk.board.publish(COMPARE_LIST, legacy), Outcome::New);

    // Comparing with t3, which overlaps nowhere, keeps t2's overlap and drops the ownerless row.
    let with_c = Comparison::new(&a, &ChangeSet::parse("t3", BASE, ELSEWHERE));
    let tally = desk.sync_compare(&with_c);
    assert_eq!((tally.new, tally.resolved), (0, 1));
    assert_eq!(open(&desk), ["compare/t2/src/shared.rs"]);

    // Only a comparison with t2 itself resolves t2's overlap.
    let moved = Comparison::new(&a, &ChangeSet::parse("t2", BASE, ELSEWHERE));
    assert_eq!(desk.sync_compare(&moved).resolved, 1);
    assert!(open(&desk).is_empty());
}

#[test]
fn personal_list_settings_reach_every_task() {
    let mut desk = Desk::default();
    desk.board.ensure("t1", ListSpec::attention());
    desk.board.ensure("t2", ListSpec::attention());
    desk.set_settings(
        items::ATTENTION,
        ListSettings {
            dismiss: Some(Dismiss::Manual),
            silent: None,
        },
    );
    for task in ["t1", "t2"] {
        assert_eq!(
            desk.board
                .list(task, items::ATTENTION)
                .unwrap()
                .spec
                .dismiss,
            Dismiss::Manual
        );
    }
    desk.set_settings(items::ATTENTION, ListSettings::default());
    assert_eq!(desk.settings(items::ATTENTION), ListSettings::default());
}

#[test]
fn a_send_in_flight_keeps_what_was_gathered_or_changed_after_it_left() {
    let mut desk = Desk::default();
    let task = key("t1");
    {
        let tray = desk.tray_mut(&task);
        for path in ["src/a.rs", "src/c.rs"] {
            tray.add_file(path, Role::Reference).unwrap();
            tray.feed(path, format!("// {path}\n")).unwrap();
        }
        tray.gather(BlockKind::Other, "x", "First context", "first")
            .unwrap();
        tray.gather(BlockKind::Other, "y", "Second context", "second")
            .unwrap();
    }
    desk.toggle_rule(&task, "personal/before");
    let (text, manifest) = desk.compose(&task, "first send").unwrap();
    let carried = desk.carry(&task, manifest.unwrap());

    // While the send is in flight, the person gathers a file, changes a role, gathers a block
    // again with new text and turns on another optional rule.
    {
        let tray = desk.tray_mut(&task);
        tray.add_file("src/b.rs", Role::Reference).unwrap();
        tray.feed("src/b.rs", "// later\n".into()).unwrap();
        tray.set_role("src/c.rs", Role::Editable).unwrap();
        tray.gather(BlockKind::Other, "x", "First context", "first, edited")
            .unwrap();
    }
    desk.toggle_rule(&task, "personal/after");

    desk.settle(&task, "t1", &carried, &text);
    let tray = desk.tray(&task).unwrap();
    let files: Vec<(&str, Role)> = tray
        .files()
        .iter()
        .map(|f| (f.path.as_str(), f.role))
        .collect();
    assert_eq!(
        files,
        [("src/c.rs", Role::Editable), ("src/b.rs", Role::Reference)],
        "only what left unchanged is taken out"
    );
    let blocks: Vec<&str> = tray.blocks().iter().map(|b| b.text.as_str()).collect();
    assert_eq!(blocks, ["first, edited"]);
    assert_eq!(
        desk.enabled(&task),
        BTreeSet::from(["personal/after".to_owned()])
    );
    let (next, manifest) = desk.compose(&task, "next").unwrap();
    assert!(
        next.contains("// later") && next.contains("first, edited"),
        "{next}"
    );
    assert!(
        !next.contains("// src/a.rs") && !next.contains("Second context"),
        "{next}"
    );

    // Nothing changed while the next send was in flight, so it empties the Tray as before.
    let carried = desk.carry(&task, manifest.unwrap());
    desk.settle(&task, "t1", &carried, &next);
    assert!(desk.tray(&task).unwrap().is_empty());
    assert!(desk.enabled(&task).is_empty());
    assert!(desk.sent("t1").unwrap().editable.contains("src/c.rs"));
}

#[test]
fn a_file_read_again_or_gathered_back_with_other_text_stays_for_the_next_send() {
    let mut desk = Desk::default();
    let task = key("t1");
    {
        let tray = desk.tray_mut(&task);
        for path in ["src/a.rs", "src/b.rs", "src/c.rs", "src/d.rs"] {
            tray.add_file(path, Role::Reference).unwrap();
            tray.feed(path, format!("// {path}\n")).unwrap();
        }
    }
    let (text, manifest) = desk.compose(&task, "first send").unwrap();
    let carried = desk.carry(&task, manifest.unwrap());

    // While the send is in flight: a leaves and comes back with the same role and new text, b is
    // read again with new text, d comes back with the very text that left, and c stays as it is.
    {
        let tray = desk.tray_mut(&task);
        tray.remove("src/a.rs");
        tray.add_file("src/a.rs", Role::Reference).unwrap();
        tray.feed("src/a.rs", "// src/a.rs, edited\n".into())
            .unwrap();
        tray.feed("src/b.rs", "// src/b.rs at the new base\n".into())
            .unwrap();
        tray.remove("src/d.rs");
        tray.add_file("src/d.rs", Role::Reference).unwrap();
        tray.feed("src/d.rs", "// src/d.rs\n".into()).unwrap();
    }
    desk.settle(&task, "t1", &carried, &text);
    let tray = desk.tray(&task).unwrap();
    let files: Vec<&str> = tray.files().iter().map(|f| f.path.as_str()).collect();
    assert_eq!(
        files,
        ["src/b.rs", "src/a.rs"],
        "only text that really left is taken out"
    );
    let (next, _) = desk.compose(&task, "next").unwrap();
    assert!(
        next.contains("// src/a.rs, edited") && next.contains("at the new base"),
        "{next}"
    );
    assert!(
        !next.contains("// src/c.rs") && !next.contains("// src/d.rs"),
        "{next}"
    );

    // A file whose text was dropped for another base and not read yet is not the one that left.
    let (text, manifest) = desk.compose(&task, "second send").unwrap();
    let carried = desk.carry(&task, manifest.unwrap());
    desk.tray_mut(&task).forget_contents();
    desk.settle(&task, "t1", &carried, &text);
    let files: Vec<&str> = desk
        .tray(&task)
        .unwrap()
        .files()
        .iter()
        .map(|f| f.path.as_str())
        .collect();
    assert_eq!(
        files,
        ["src/b.rs", "src/a.rs"],
        "it waits to be read again for the next send"
    );
}

#[test]
fn a_tray_that_carries_nothing_offers_no_optional_rule() {
    let rules = rule_set(&discovery(vec![
        found(
            FileKind::Rule,
            FileOrigin::Personal,
            "rules/brief.json",
            r#"{"id":"brief","text":"Be brief.","optional":true}"#,
        ),
        found(
            FileKind::Rule,
            FileOrigin::Repo,
            ".smithers/rules/style.json",
            r#"{"id":"style","text":"Match the style."}"#,
        ),
    ]));
    let task = key("t1");
    let mut desk = Desk::default();
    let offered = |r: &Resolution| r.offered.iter().map(|a| a.id.clone()).collect::<Vec<_>>();

    // An empty Tray offers nothing to turn on, and repository rules still wait for review.
    desk.tray_mut(&task);
    let empty = desk.apply_rules(&task, Some("orchard"), &rules);
    assert!(
        empty.applied.is_empty() && offered(&empty).is_empty(),
        "{empty:?}"
    );
    assert_eq!(
        empty.review.notice.as_deref(),
        Some("review 1 repo rule"),
        "trust stays reachable"
    );

    // A carried file brings the offer. Excluding every file takes it away again.
    desk.tray_mut(&task)
        .add_file("README.md", Role::Reference)
        .unwrap();
    desk.tray_mut(&task)
        .feed("README.md", "# Readme\n".into())
        .unwrap();
    assert_eq!(
        offered(&desk.apply_rules(&task, Some("orchard"), &rules)),
        ["brief"]
    );
    desk.tray_mut(&task)
        .set_role("README.md", Role::Excluded)
        .unwrap();
    let excluded = desk.apply_rules(&task, Some("orchard"), &rules);
    assert!(
        excluded.applied.is_empty() && offered(&excluded).is_empty(),
        "{excluded:?}"
    );
    assert_eq!(
        desk.compose(&task, "hello").unwrap(),
        ("hello".to_owned(), None)
    );

    // Back in the send, the offer returns, and turning it on adds the rule once.
    desk.tray_mut(&task)
        .set_role("README.md", Role::Reference)
        .unwrap();
    let back = desk.apply_rules(&task, Some("orchard"), &rules);
    let id = back
        .offered
        .first()
        .map(|a| a.key.clone())
        .expect("the optional rule is offered again");
    desk.toggle_rule(&task, &id);
    let on = desk.apply_rules(&task, Some("orchard"), &rules);
    assert!(
        offered(&on).is_empty() && on.chip().as_deref() == Some("1 rule"),
        "{on:?}"
    );
    assert_eq!(
        desk.compose(&task, "hello")
            .unwrap()
            .0
            .matches("Be brief.")
            .count(),
        1
    );
}

#[test]
fn new_work_keeps_no_edit_boundary_and_a_send_without_files_keeps_the_last() {
    let mut desk = Desk::default();
    {
        let tray = desk.tray_mut(&None);
        tray.add_file("src/a.rs", Role::Editable).unwrap();
        tray.feed("src/a.rs", "a\n".into()).unwrap();
    }
    let (text, manifest) = desk.compose(&None, "start").unwrap();
    let carried = desk.carry(&None, manifest.unwrap());
    desk.settle(&None, "t1", &carried, &text);
    let boundary = desk
        .sent("t1")
        .cloned()
        .expect("the new task keeps its edit set");
    assert!(boundary.editable.contains("src/a.rs"));
    assert_eq!(
        desk.tray(&None).and_then(Tray::last_sent),
        None,
        "the next new work starts without it"
    );
    assert_eq!(
        desk.tray_mut(&key("t1")).last_sent(),
        Some(&boundary),
        "the task's own Tray shows it"
    );

    // A follow-up that carries only a gathered block keeps the boundary in both places.
    let task = key("t1");
    desk.tray_mut(&task)
        .gather(BlockKind::Other, "q", "Question", "Why?")
        .unwrap();
    let (text, manifest) = desk.compose(&task, "and").unwrap();
    let carried = desk.carry(&task, manifest.unwrap());
    desk.settle(&task, "t1", &carried, &text);
    assert_eq!(desk.sent("t1"), Some(&boundary));
    assert_eq!(desk.tray(&task).and_then(Tray::last_sent), Some(&boundary));
    assert!(
        desk.outside("t1", "src/b.rs"),
        "review still marks changes outside it"
    );

    // A task that never declared files has no boundary after such a send either.
    let other = key("t2");
    desk.tray_mut(&other)
        .gather(BlockKind::Other, "q", "Question", "Why?")
        .unwrap();
    let (text, manifest) = desk.compose(&other, "and").unwrap();
    let carried = desk.carry(&other, manifest.unwrap());
    desk.settle(&other, "t2", &carried, &text);
    assert_eq!(desk.tray(&other).and_then(Tray::last_sent), None);
    assert_eq!(desk.sent("t2"), None);
}

#[test]
fn rules_never_ride_alone_once_every_file_is_excluded() {
    let rules = rule_set(&discovery(vec![found(
        FileKind::Rule,
        FileOrigin::Personal,
        "rules/brief.json",
        r#"{"id":"brief","text":"Be brief."}"#,
    )]));
    let task = key("t1");
    let mut desk = Desk::default();
    desk.tray_mut(&task)
        .add_file("README.md", Role::Reference)
        .unwrap();
    desk.tray_mut(&task)
        .feed("README.md", "# Readme\n".into())
        .unwrap();
    assert_eq!(
        desk.apply_rules(&task, None, &rules).chip().as_deref(),
        Some("1 rule")
    );
    assert!(
        desk.compose(&task, "hello")
            .unwrap()
            .0
            .contains("Be brief.")
    );

    // Even before the rules are matched again, the send is exactly the words.
    desk.tray_mut(&task)
        .set_role("README.md", Role::Excluded)
        .unwrap();
    assert!(!desk.carries(&task));
    assert_eq!(
        desk.compose(&task, "hello").unwrap(),
        ("hello".to_owned(), None)
    );
    assert_eq!(
        desk.apply_rules(&task, None, &rules).chip(),
        None,
        "the chip claims no rule"
    );
    assert!(
        desk.tray(&task).unwrap().blocks().is_empty(),
        "the rule leaves the Tray"
    );
    assert_eq!(
        desk.compose(&task, "hello").unwrap(),
        ("hello".to_owned(), None)
    );

    // Bringing the file back brings the rule back once.
    desk.tray_mut(&task)
        .set_role("README.md", Role::Reference)
        .unwrap();
    desk.apply_rules(&task, None, &rules);
    assert_eq!(
        desk.compose(&task, "hello")
            .unwrap()
            .0
            .matches("Be brief.")
            .count(),
        1
    );
}

/// Private storage that has accepted `sequence` saves, written `saved` of them and says `error`.
fn storage(sequence: u64, saved: u64, error: Option<&str>) -> Storage {
    Storage {
        available: true,
        sequence,
        saved,
        error: error.map(str::to_owned),
        ..Storage::default()
    }
}

#[test]
fn a_refused_save_keeps_the_change_until_a_save_is_accepted() {
    let mut saving = Saving::default();
    let open = storage(0, 0, None);
    assert!(
        !saving.due(false, &open),
        "nothing changed, so nothing is handed over"
    );
    assert_eq!(saving.status(&open), None);

    // A refusal at once keeps the change and says why.
    let closed = "The Working Set is closed.";
    assert!(saving.due(true, &open));
    saving.answered(&Err(closed.into()), 0);
    assert_eq!(
        saving.status(&open),
        Some(SaveStatus::Failed(closed.into()))
    );
    assert!(saving.status(&open).unwrap().retryable());
    for _ in 0..3 {
        assert!(
            !saving.due(false, &open),
            "a lasting refusal is not asked again on every update"
        );
        assert_eq!(saving.check(&open), None, "and never tried on its own");
    }
    assert_eq!(
        saving.status(&open),
        Some(SaveStatus::Failed(closed.into())),
        "the change is still unsaved"
    );

    // The next change is tried once, and so is Retry.
    assert!(saving.due(true, &open));
    saving.answered(&Err(closed.into()), 0);
    assert!(!saving.due(false, &open));
    saving.retry();
    assert!(saving.due(false, &open), "Retry asks again");
    saving.answered(&Ok(()), 1);
    assert_eq!(
        saving.status(&storage(1, 0, None)),
        None,
        "accepted and on its way to the disk"
    );
    assert_eq!(saving.check(&storage(1, 1, None)), None);
    assert_eq!(saving.status(&storage(1, 1, None)), None);
    assert!(
        !saving.due(false, &storage(1, 1, None)),
        "a save never asks for another by itself"
    );
}

#[test]
fn a_write_the_disk_refused_is_tried_a_bounded_number_of_times_then_waits_for_retry() {
    let full = "This disk is full, so the Working Set is not saved.";
    let mut saving = Saving::default();
    assert!(saving.due(true, &storage(0, 0, None)));
    saving.answered(&Ok(()), 1);
    assert_eq!(
        saving.check(&storage(1, 0, None)),
        None,
        "a write on its way is not a failure"
    );

    // The port accepted the save and the disk refused it. The port repeats the same error
    // silently, so each try is timed by the page.
    let mut sequence = 1;
    let mut waits = Vec::new();
    while let Some(wait) = saving.check(&storage(sequence, 0, Some(full))) {
        assert!(matches!(
            saving.status(&storage(sequence, 0, Some(full))),
            Some(SaveStatus::Retrying(_))
        ));
        waits.push(wait.as_millis());
        assert!(
            waits.len() <= SAVE_RETRIES as usize,
            "the tries are bounded"
        );
        assert!(
            !saving.due(false, &storage(sequence, 0, Some(full))),
            "an update alone tries nothing"
        );
        saving.retried();
        assert!(
            saving.due(false, &storage(sequence, 0, Some(full))),
            "a try of its own hands the whole state over"
        );
        sequence += 1;
        saving.answered(&Ok(()), sequence);
    }
    assert_eq!(
        waits,
        [2_000, 4_000, 8_000, 16_000],
        "each try waits twice as long"
    );
    let lost = storage(sequence, 0, Some(full));
    assert_eq!(
        saving.status(&lost),
        Some(SaveStatus::Failed(full.into())),
        "then it waits for the person"
    );
    assert!(
        !saving.due(false, &lost) && saving.check(&lost).is_none(),
        "and updates do not start again"
    );

    // Retry starts the tries over, and the newest save reaching the disk ends them.
    saving.retry();
    assert!(saving.due(false, &lost));
    saving.answered(&Ok(()), sequence + 1);
    assert_eq!(
        saving.check(&storage(sequence + 1, 0, Some(full))),
        Some(std::time::Duration::from_millis(SAVE_RETRY_MS))
    );
    let done = storage(sequence + 1, sequence + 1, None);
    assert_eq!(saving.check(&done), None);
    assert_eq!(saving.status(&done), None, "saved, so nothing is said");
    assert!(!saving.due(false, &done));
}

#[test]
fn a_change_and_a_try_due_at_the_same_time_are_one_save_that_carries_both() {
    let full = "This disk is full, so the Working Set is not saved.";
    let mut saving = Saving::default();
    assert!(saving.due(true, &storage(0, 0, None)));
    saving.answered(&Ok(()), 1);
    let lost = storage(1, 0, Some(full));
    assert!(saving.check(&lost).is_some());

    // The person edits just as the try comes due. Neither hides the other.
    saving.retried();
    assert!(saving.due(true, &lost));
    saving.answered(&Ok(()), 2);
    assert!(
        !saving.due(false, &lost),
        "the try went with the change, so nothing is handed over twice"
    );
    let done = storage(2, 2, None);
    assert_eq!(saving.check(&done), None);
    assert_eq!(saving.status(&done), None);
    assert!(!saving.due(false, &done));

    // Refused at once, that one save leaves both waiting, and Retry hands them over.
    saving.retried();
    assert!(saving.due(true, &done));
    saving.answered(&Err("The Working Set is closed.".into()), 2);
    assert_eq!(saving.check(&done), None);
    assert!(
        matches!(saving.status(&done), Some(SaveStatus::Failed(_))),
        "the change is still unsaved"
    );
    saving.retry();
    assert!(saving.due(false, &done));
}

#[test]
fn a_save_that_lands_starts_the_tries_over_even_when_a_newer_one_is_lost() {
    let full = "This disk is full, so the Working Set is not saved.";
    let mut saving = Saving::default();
    assert!(saving.due(true, &storage(0, 0, None)));
    saving.answered(&Ok(()), 1);
    for sequence in 1..=3 {
        assert!(saving.check(&storage(sequence, 0, Some(full))).is_some());
        saving.retried();
        assert!(saving.due(false, &storage(sequence, 0, Some(full))));
        saving.answered(&Ok(()), sequence + 1);
    }
    let long = saving.check(&storage(4, 0, Some(full)));
    assert_eq!(
        long,
        Some(Duration::from_millis(SAVE_RETRY_MS * 8)),
        "the fourth wait is long"
    );
    let begun = saving.round();
    assert_eq!(saving.check(&storage(4, 0, Some(full))), long);
    assert_eq!(
        saving.round(),
        begun,
        "the same failure keeps its one waiting try"
    );

    // The fourth save lands. A change after it is lost before the page looks.
    assert!(saving.due(true, &storage(4, 4, None)));
    saving.answered(&Ok(()), 5);
    assert_eq!(
        saving.check(&storage(5, 4, Some(full))),
        Some(Duration::from_millis(SAVE_RETRY_MS)),
        "the new failure is tried soon"
    );
    assert_ne!(
        saving.round(),
        begun,
        "so the page drops the long wait of the old one"
    );
}

#[test]
fn storage_that_becomes_writable_takes_the_waiting_change_and_never_clears_it() {
    let closed = Storage {
        read_only: true,
        ..storage(0, 0, Some("Saving is off for now."))
    };
    let mut saving = Saving::default();
    assert!(!saving.due(true, &closed));
    assert!(matches!(saving.status(&closed), Some(SaveStatus::Off(_))));

    // A look before the save clears nothing, and the save then hands the change over.
    let open = storage(0, 0, None);
    assert_eq!(saving.check(&open), None);
    assert!(saving.due(false, &open), "the change was waiting");
    saving.answered(&Ok(()), 1);
    assert_eq!(saving.status(&open), None, "on its way");

    // A newer change that the port refuses stays unsaved when the older write lands.
    assert!(saving.due(true, &open));
    saving.answered(&Err("The Working Set is closed.".into()), 1);
    let landed = storage(1, 1, None);
    assert_eq!(saving.check(&landed), None);
    assert!(
        matches!(saving.status(&landed), Some(SaveStatus::Failed(_))),
        "an older write never counts for a newer change"
    );
}

#[test]
fn the_views_a_person_keeps_are_durable_and_only_known_ones_count() {
    let mut desk = Desk::default();
    assert!(
        VIEWS.iter().all(|view| !desk.keeps_view(view)),
        "only Lists and Tray are there at first"
    );
    desk.keep_view("recipes", true);
    desk.keep_view("layout", true);
    assert!(desk.take_dirty());
    desk.keep_view("recipes", true);
    desk.keep_view("lists", true);
    desk.keep_view("compare", false);
    assert!(!desk.take_dirty(), "none of these changes anything");
    let mut value = desk.to_value();
    let back = Desk::restore(&value);
    let kept = |desk: &Desk| -> Vec<&'static str> {
        VIEWS
            .into_iter()
            .filter(|view| desk.keeps_view(view))
            .collect()
    };
    assert_eq!(kept(&back), ["recipes", "layout"]);
    value["views"] = json!(["layout", "unknown", 7]);
    assert_eq!(kept(&Desk::restore(&value)), ["layout"]);
    value["views"] = json!("layout");
    assert!(kept(&Desk::restore(&value)).is_empty());
}

#[test]
fn storage_that_must_stay_as_it_is_is_never_written_and_says_so() {
    let newer = Storage {
        loaded: crate::working_set::port::Loaded::Newer(2),
        read_only: true,
        ..storage(
            0,
            0,
            Some("A newer Studio saved your Working Set. Update Studio to change it."),
        )
    };
    let kept = "Your Working Set could not be read or set aside, so Studio saves none of it.";
    let damaged = Storage {
        loaded: crate::working_set::port::Loaded::Damaged(kept.into()),
        read_only: true,
        ..storage(0, 0, Some(kept))
    };
    for file in [newer, damaged] {
        let mut saving = Saving::default();
        assert!(!saving.due(true, &file), "the file stays as it is");
        saving.retry();
        assert!(!saving.due(false, &file), "not even Retry writes over it");
        assert_eq!(saving.check(&file), None, "and nothing is tried on its own");
        let status = saving.status(&file).expect("the change is unsaved");
        assert!(
            matches!(status, SaveStatus::Off(_)) && !status.retryable(),
            "{status:?}"
        );
        assert!(
            status
                .sentence()
                .ends_with("Your changes stay in this window."),
            "{}",
            status.sentence()
        );
    }
    // A client without private storage keeps the Working Set in memory by design.
    let mut saving = Saving::default();
    assert!(!saving.due(true, &Storage::default()));
    assert_eq!(saving.status(&Storage::default()), None);
}
