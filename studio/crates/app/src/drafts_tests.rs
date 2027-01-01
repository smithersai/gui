use std::fs;
use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

use studio_model::Role;

use super::*;
use crate::testing::{Folder, mode};

type Saved = (Key, u64, Result<(), String>);

fn open(folder: &Folder) -> (Drafts, Receiver<Saved>) {
    let (sender, saved) = channel();
    let report = move |key, sequence, result| sender.send((key, sequence, result)).unwrap_or(());
    let drafts = Drafts::open(folder.0.join("drafts"), Box::new(report)).unwrap();
    (drafts, saved)
}

fn text(text: &str) -> Draft {
    Draft {
        text: text.into(),
        ..Draft::default()
    }
}

fn complete() -> Draft {
    let route = Route {
        id: "opus".into(),
        name: "Claude Opus".into(),
        provider: "anthropic".into(),
        model: "claude-opus-5-6".into(),
        effort: "xhigh".into(),
        account: "Personal".into(),
        payer: "subscription".into(),
        destination: "anthropic".into(),
        role: Role::Build,
        ready: true,
        reason: None,
    };
    Draft {
        // The last character takes two UTF-16 units, and the selection counts those.
        text: "Fix the caf\u{e9} \"menu\"\n\u{1f600}".into(),
        follow_up: false,
        selection: 3..20,
        reversed: true,
        revision: Some(4),
        target: Some(("orchard".into(), "a".repeat(40))),
        route: Some(route),
        line: Some(Reference {
            digest: "d".repeat(64),
            line: 12,
        }),
    }
}

#[test]
fn a_draft_survives_a_restart_completely() {
    let folder = Folder::new();
    let (mut drafts, saved) = open(&folder);
    let task = Some("../../task one".to_owned());
    drafts.save(task.clone(), &complete(), 1).unwrap();
    drafts.save(None, &text("new"), 2).unwrap();
    assert_eq!(saved.recv().unwrap(), (task.clone(), 1, Ok(())));
    assert_eq!(saved.recv().unwrap(), (None, 2, Ok(())));
    drop(drafts);

    let (drafts, _saved) = open(&folder);
    assert!(drafts.get(&task) == Some(complete()));
    assert!(drafts.get(&None) == Some(text("new")));
    assert!(drafts.get(&Some("other".into())).is_none());
    // The name of a task never becomes a path, and nobody else can read the text.
    assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1);
    assert_eq!(mode(&folder.0.join("drafts")), 0o700);
    for entry in fs::read_dir(folder.0.join("drafts")).unwrap() {
        let path = entry.unwrap().path();
        assert_eq!(
            (path.extension().unwrap().to_str(), mode(&path)),
            (Some("json"), 0o600)
        );
    }
}

#[test]
fn a_saved_follow_up_never_reopens_as_a_full_replacement() {
    let folder = Folder::new();
    let (mut drafts, saved) = open(&folder);
    let key = Some("task".to_owned());
    let follow_up = Draft {
        follow_up: true,
        ..complete()
    };
    drafts.save(key.clone(), &follow_up, 1).unwrap();
    assert_eq!(saved.recv().unwrap(), (key.clone(), 1, Ok(())));
    drop(drafts);
    let (drafts, _saved) = open(&folder);
    assert!(drafts.get(&key) == Some(follow_up));
}

#[test]
fn closing_writes_the_newest_text_of_every_task() {
    let folder = Folder::new();
    let (mut drafts, saved) = open(&folder);
    for sequence in 1..=500 {
        let key = (sequence % 2 == 0).then(|| "task".to_owned());
        drafts
            .save(key, &text(&format!("text {sequence}")), sequence)
            .unwrap();
    }
    drafts.close();
    let reports: Vec<Saved> = saved.try_iter().collect();
    // Some versions may be skipped. The last one of each task never is, and order is kept.
    for (key, last) in [(None, 499), (Some("task".to_owned()), 500)] {
        let seen: Vec<u64> = reports
            .iter()
            .filter(|(task, ..)| *task == key)
            .map(|(_, at, _)| *at)
            .collect();
        assert!(seen.is_sorted() && seen.last() == Some(&last), "{seen:?}");
    }
    let (drafts, _saved) = open(&folder);
    assert!(drafts.get(&None) == Some(text("text 499")));
    assert!(drafts.get(&Some("task".into())) == Some(text("text 500")));
}

#[test]
fn a_damaged_file_is_skipped_and_kept() {
    let folder = Folder::new();
    let (mut drafts, saved) = open(&folder);
    drafts.save(None, &text("good"), 1).unwrap();
    drop(saved.recv().unwrap());
    drop(drafts);
    let place = folder.0.join("drafts");
    let good = fs::read_to_string(place.join("new.json")).unwrap();
    let damaged = [
        ("a.json", good[..good.len() / 2].to_owned()),
        ("b.json", good.replace("\"version\":1", "\"version\":2")),
        ("c.json", good.replace("[0,0]", "[2,1]")),
        ("d.json", good.replace("[0,0]", "[0,5]")),
        ("e.json", " ".repeat(MAX_FILE as usize + 1)),
        // A write that never finished.
        ("f.part", good.replace("good", "part")),
    ];
    for (name, content) in &damaged {
        fs::write(place.join(name), content).unwrap();
    }
    let (drafts, _saved) = open(&folder);
    assert_eq!(drafts.kept.len(), 1);
    assert!(drafts.get(&None) == Some(text("good")));
    assert!(damaged.iter().all(|(name, _)| place.join(name).exists()));
}

#[test]
fn a_failed_write_is_reported_and_the_next_one_works() {
    let folder = Folder::new();
    let (mut drafts, saved) = open(&folder);
    let (place, away) = (folder.0.join("drafts"), folder.0.join("away"));
    fs::rename(&place, &away).unwrap();
    drafts.save(None, &text("one"), 1).unwrap();
    let (_, sequence, result) = saved.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(
        (sequence, result),
        (1, Err("The draft could not be saved on this Mac.".into()))
    );
    // The text is still in memory, so the page keeps it.
    assert!(drafts.get(&None) == Some(text("one")));
    fs::rename(&away, &place).unwrap();
    drafts.save(None, &text("two"), 2).unwrap();
    assert_eq!(
        saved.recv_timeout(Duration::from_secs(10)).unwrap(),
        (None, 2, Ok(()))
    );
}

#[test]
fn stashing_and_restoring_are_atomic_with_the_working_draft() {
    let folder = Folder::new();
    let key = Some("a".to_owned());
    let stash = [
        complete(),
        Draft {
            follow_up: true,
            ..complete()
        },
    ];
    let (mut drafts, saved) = open(&folder);
    drafts
        .save_with_stash(key.clone(), &Draft::default(), &stash, 1)
        .unwrap();
    assert_eq!(saved.recv().unwrap(), (key.clone(), 1, Ok(())));
    drop(drafts);

    let (mut drafts, saved) = open(&folder);
    assert!(drafts.stash(&key) == stash);
    assert!(drafts.stash(&None).is_empty());
    drafts
        .save_with_stash(key.clone(), &stash[1], &stash[..1], 2)
        .unwrap();
    assert_eq!(saved.recv().unwrap(), (key.clone(), 2, Ok(())));
    drop(drafts);

    let (drafts, _) = open(&folder);
    assert!(drafts.get(&key).as_ref() == Some(&stash[1]));
    assert!(drafts.stash(&key) == stash[..1]);
}

#[test]
fn a_stash_cannot_cross_task_boundaries_on_reload() {
    let folder = Folder::new();
    let key = Some("a".to_owned());
    let (mut drafts, saved) = open(&folder);
    drafts
        .save_with_stash(key.clone(), &complete(), &[complete()], 1)
        .unwrap();
    assert!(saved.recv().unwrap().2.is_ok());
    drop(drafts);
    let file = path(&folder.0.join("drafts"), &key);
    let mut value: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    value["stash"][0]["task"] = "b".into();
    fs::write(file, serde_json::to_vec(&value).unwrap()).unwrap();
    let (drafts, _) = open(&folder);
    assert!(drafts.stash(&key).is_empty());
    assert!(drafts.stash(&Some("b".into())).is_empty());
}
