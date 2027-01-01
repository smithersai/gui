use std::os::unix::fs::symlink;

use async_channel::{Receiver, unbounded};
use serde_json::json;
use studio_ui::surface::ir::Kind;
use studio_ui::surface::runtime::{Effect, Engine};
use studio_ui::surface::{Handler, Scope, Trigger};

use super::*;
use crate::host::Program;
use crate::testing::{Folder, mode};

/// An open call of no layout in particular, for tests of the runner's lines.
impl From<&str> for Open {
    fn from(line: &str) -> Self {
        Self {
            surface: String::new(),
            hash: String::new(),
            line: line.to_owned(),
        }
    }
}

fn host(folder: &Folder) -> Host {
    let checkout = folder.0.join("orchard");
    fs::create_dir_all(checkout.join(".smithers/surfaces")).unwrap();
    let settings = json!({ "repositories": [{ "id": "orchard", "path": checkout }] });
    fs::write(folder.0.join("settings.json"), settings.to_string()).unwrap();
    Host {
        home: folder.0.clone(),
        program: None,
    }
}

fn open(folder: &Folder) -> (Surfaces, Receiver<Message>) {
    let (inbox, messages) = unbounded();
    let surfaces = Surfaces::open(folder.0.join("app/surfaces"), host(folder), inbox).unwrap();
    (surfaces, messages)
}

fn draft(folder: &Folder, name: &str, files: &Files) -> PathBuf {
    let root = folder.0.join("orchard/.smithers/surfaces").join(name);
    for (path, bytes) in files {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
    root
}

fn example_files(id: &str) -> Files {
    surface::example(id).unwrap().files()
}

fn stored(rev: u64, value: Value) -> Stored {
    Stored {
        surface: "tic-tac-toe".into(),
        schema_version: 1,
        rev,
        seq: 0,
        value,
    }
}

fn installed_folders(folder: &Folder) -> usize {
    fs::read_dir(folder.0.join("app/surfaces/installed"))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_str().is_some_and(is_hash))
        .count()
}

#[test]
fn state_is_private_atomic_and_never_read_half_written() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let instance = "tic-tac-toe@global";
    surfaces
        .request(Request::Save {
            instance: instance.into(),
            stored: stored(2, json!({ "cells": [] })),
        })
        .unwrap();
    let message = messages.recv_blocking().unwrap();
    let Message::Surface(Inbound::Saved {
        rev: 2,
        result: Ok(()),
        ..
    }) = message
    else {
        panic!("not saved")
    };
    let path = folder
        .0
        .join("app/surfaces/state")
        .join(format!("{}.json", digest(instance)));
    assert_eq!(mode(&path), 0o600);
    assert_eq!(mode(&folder.0.join("app/surfaces")), 0o700);
    // A crash between writing the partial file and renaming it leaves the last complete state.
    fs::write(
        path.with_extension("part"),
        b"{\"version\": 1, \"instance\": \"tic",
    )
    .unwrap();
    let (again, _) = open(&folder);
    assert_eq!(again.state(instance).unwrap().rev, 2);
    assert!(
        surfaces
            .request(Request::Save {
                instance: instance.into(),
                stored: stored(1, json!({}))
            })
            .is_err(),
        "an older state never wins"
    );
    assert!(again.state("other@global").is_none());
}

#[test]
fn install_binds_the_reviewed_hash_to_its_grants() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let source = Source::Example("release-board".into());
    let wrong = Request::Install {
        source: source.clone(),
        hash: "0".repeat(64),
        develop: false,
    };
    let refused = surfaces
        .request(wrong)
        .err()
        .expect("a hash that the person never saw is refused");
    assert!(refused.contains("changed after you reviewed it"));
    let hash = canonical_hash(&example_files("release-board"));
    let events = surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: hash.clone(),
            develop: false,
        })
        .unwrap();
    assert!(matches!(
        events.first(),
        Some(Event::Surface(Reply::Catalog))
    ));
    let listing = surfaces.catalog().listings.into_iter().next().unwrap();
    assert_eq!(
        (listing.bundle.hash.as_str(), listing.origin),
        (hash.as_str(), Origin::Installed)
    );
    let lock: Value =
        serde_json::from_slice(&fs::read(folder.0.join("app/surfaces/lock.json")).unwrap())
            .unwrap();
    assert_eq!(lock["surfaces"][0]["grants"], json!(["terminal.run"]));
    assert_eq!(
        mode(
            &folder
                .0
                .join("app/surfaces/installed")
                .join(&hash)
                .join("surface.json")
        ),
        0o600
    );

    // Changed bytes no longer match the approved hash, so the layout is refused as a whole.
    let installed = folder
        .0
        .join("app/surfaces/installed")
        .join(&hash)
        .join("views/board.json");
    fs::write(&installed, b"{}").unwrap();
    let (mut reopened, _) = open(&folder);
    let catalog = reopened.catalog();
    assert!(catalog.listings.is_empty());
    assert_eq!(catalog.problems[0].0, "release-board");

    // Installing the same reviewed files again replaces the damaged folder instead of trusting its name.
    reopened
        .request(Request::Install {
            source,
            hash: hash.clone(),
            develop: false,
        })
        .unwrap();
    let catalog = reopened.catalog();
    assert!(catalog.problems.is_empty());
    assert_eq!(catalog.listings[0].bundle.hash, hash);
}

#[test]
fn defaults_persist_and_removal_forgets_them() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let hash = canonical_hash(&example_files("tic-tac-toe"));
    surfaces
        .request(Request::Install {
            source: Source::Example("tic-tac-toe".into()),
            hash,
            develop: false,
        })
        .unwrap();
    surfaces
        .request(Request::Default {
            scope: Scope::Path("orchard/**".into()),
            surface: Some("tic-tac-toe".into()),
        })
        .unwrap();
    surfaces
        .request(Request::Default {
            scope: Scope::Task("t1".into()),
            surface: Some("studio.coding".into()),
        })
        .unwrap();
    let (reopened, _) = open(&folder);
    let defaults = reopened.catalog().defaults;
    assert_eq!(
        defaults.paths,
        vec![("orchard/**".to_owned(), "tic-tac-toe".to_owned())]
    );
    assert_eq!(defaults.tasks["t1"], "studio.coding");
    surfaces
        .request(Request::Remove {
            id: "tic-tac-toe".into(),
        })
        .unwrap();
    let catalog = surfaces.catalog();
    assert!(catalog.listings.is_empty() && catalog.defaults.paths.is_empty());
    assert_eq!(installed_folders(&folder), 0, "the removed files are gone");
}

#[test]
fn drafts_are_listed_by_name_and_read_only_on_request() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let board = draft(&folder, "release-board", &example_files("release-board"));
    fs::create_dir_all(folder.0.join("orchard/.smithers/surfaces/Bad Name")).unwrap();
    symlink(&board, folder.0.join("orchard/.smithers/surfaces/linked")).unwrap();
    let cards = scan_drafts(&host(&folder), "orchard");
    assert_eq!(
        cards,
        vec![DraftCard {
            repo: "orchard".into(),
            name: "release-board".into()
        }]
    );
    assert!(
        scan_drafts(&host(&folder), "elsewhere").is_empty(),
        "only configured repositories"
    );

    symlink("/etc/hosts", board.join("views/linked.json")).unwrap();
    assert!(read_bundle(&board).unwrap_err().contains("link"));
    fs::remove_file(board.join("views/linked.json")).unwrap();
    fs::write(board.join("flows/steal.ts"), "import 'node:fs'").unwrap();
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "release-board".into(),
    };
    surfaces.request(Request::Preview(source)).unwrap();
    let Message::Surface(inbound) = messages.recv_blocking().unwrap() else {
        panic!()
    };
    let events = surfaces.handle(inbound);
    let [
        Event::Surface(Reply::Preview {
            result: Err(problems),
            ..
        }),
    ] = events.as_slice()
    else {
        panic!("the preview must fail")
    };
    assert!(
        problems.iter().any(|p| p.file == "flows/steal.ts"),
        "code is never loaded"
    );
}

#[test]
fn a_drafts_folder_that_is_a_link_is_never_read() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let elsewhere = folder.0.join("elsewhere");
    let files = example_files("focus-gauge");
    for (path, bytes) in &files {
        let path = elsewhere.join("focus-gauge").join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
    let drafts = folder.0.join("orchard/.smithers/surfaces");
    fs::remove_dir(&drafts).unwrap();
    symlink(&elsewhere, &drafts).unwrap();
    assert!(scan_drafts(&host(&folder), "orchard").is_empty());
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "focus-gauge".into(),
    };
    let install = Request::Install {
        source,
        hash: canonical_hash(&files),
        develop: false,
    };
    assert!(
        surfaces.request(install).is_err(),
        "a link can point anywhere, so nothing behind it is installed"
    );
    assert!(surfaces.catalog().listings.is_empty());
}

#[test]
fn developing_hot_applies_and_asks_again_for_new_grants() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let mut files = example_files("focus-gauge");
    draft(&folder, "focus-gauge", &files);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "focus-gauge".into(),
    };
    let hash = canonical_hash(&files);
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash,
            develop: true,
        })
        .unwrap();
    assert_eq!(surfaces.catalog().developing, Some(source));
    let session = surfaces.develop.as_ref().unwrap().session;

    let manifest = String::from_utf8(files["surface.json"].clone())
        .unwrap()
        .replace("\"1.0.0\"", "\"1.0.1\"");
    files.insert("surface.json".into(), manifest.clone().into_bytes());
    let hash = canonical_hash(&files);
    let events = surfaces.handle(Inbound::Develop {
        files: files.clone(),
        hash: hash.clone(),
        session,
    });
    assert!(matches!(
        events.as_slice(),
        [Event::Surface(Reply::Catalog)]
    ));
    let listing = surfaces.catalog().listings.into_iter().next().unwrap();
    assert_eq!(
        (listing.bundle.manifest.version.as_str(), listing.origin),
        ("1.0.1", Origin::Develop)
    );
    assert_eq!(
        installed_folders(&folder),
        1,
        "the replaced version is not kept"
    );

    let wider = manifest.replace(
        "\"instance\": \"global\",",
        "\"instance\": \"global\", \"grants\": [\"task.read\"],",
    );
    files.insert("surface.json".into(), wider.into_bytes());
    let hash = canonical_hash(&files);
    let events = surfaces.handle(Inbound::Develop {
        files: files.clone(),
        hash,
        session,
    });
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Reprompt { .. })]),
        "a grant change is reviewed again"
    );
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "1.0.1",
        "the approved version stays"
    );

    files.insert("surface.json".into(), b"{".to_vec());
    let events = surfaces.handle(Inbound::Develop {
        files,
        hash: "x".into(),
        session,
    });
    assert!(matches!(
        events.first(),
        Some(Event::Surface(Reply::Catalog))
    ));
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "1.0.1",
        "the last good version stays"
    );
    assert!(
        surfaces
            .handle(Inbound::Develop {
                files: Files::new(),
                hash: "y".into(),
                session: session + 1
            })
            .is_empty()
    );

    // After a restart nothing watches the folder, so the layout is an ordinary installed one.
    let (reopened, _) = open(&folder);
    let catalog = reopened.catalog();
    assert_eq!(
        (catalog.listings[0].origin, catalog.developing),
        (Origin::Installed, None)
    );
}

#[test]
fn removing_a_developed_layout_stops_watching_its_folder() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    // The folder name and the id differ, as they may in any repository.
    let files = example_files("release-board");
    draft(&folder, "board-draft", &files);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "board-draft".into(),
    };
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: canonical_hash(&files),
            develop: true,
        })
        .unwrap();
    assert_eq!(surfaces.catalog().developing, Some(source));
    surfaces
        .request(Request::Remove {
            id: "release-board".into(),
        })
        .unwrap();
    assert!(surfaces.develop.is_none());
    assert_eq!(surfaces.catalog().developing, None);
}

#[test]
fn runner_lines_map_to_decisions_and_results_once() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let generation = surfaces.generation;
    // Stands in for the runner's input, so each line that the app writes can be read here.
    let (writer, written) = mpsc::channel();
    let child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
    surfaces.runner = Some(Runner { child, writer });
    surfaces.calls.insert("e1".into(), "{}".into());
    surfaces.calls.insert("e2".into(), "{}".into());
    let line = |line: Value| Inbound::Line {
        generation,
        line: line.to_string(),
    };
    let ask = surfaces.handle(line(json!({ "t": "ask", "execution": "e1", "step": "tests", "title": "Run", "command": ["bun", "test"] })));
    assert!(
        matches!(ask.as_slice(), [Event::Surface(Reply::Ask { command, .. })] if command == &["bun", "test"])
    );
    assert!(
        written.try_recv().is_err(),
        "a question that a person sees gets no answer by itself"
    );

    // Neither a shell nor an execution that the app never started can be shown, so both are declined.
    for (execution, command) in [
        ("e1", json!(["/bin/sh", "-c", "x"])),
        ("e9", json!(["bun", "test"])),
        ("e1", json!(["bun", 7])),
    ] {
        let asked = surfaces.handle(line(
            json!({ "t": "ask", "execution": execution, "step": "tests", "command": command }),
        ));
        assert!(
            asked.is_empty(),
            "only a plain program name is ever shown to run"
        );
        let answer: Value = serde_json::from_str(&written.try_recv().unwrap()).unwrap();
        assert_eq!(
            (answer["execution"].as_str(), answer["approved"].as_bool()),
            (Some(execution), Some(false))
        );
    }

    let done = surfaces.handle(line(json!({ "t": "done", "execution": "e1", "ok": true, "patch": [{ "op": "add", "path": "/a", "value": 1 }] })));
    assert!(
        matches!(done.as_slice(), [Event::Surface(Reply::Settled { ok: true, patch, .. })] if patch.len() == 1)
    );
    assert!(
        surfaces
            .handle(line(json!({ "t": "done", "execution": "e1", "ok": true })))
            .is_empty(),
        "answered once"
    );
    let refused = surfaces.handle(line(json!({ "t": "refused", "execution": "e2", "code": "not_granted", "detail": "terminal.run is not granted." })));
    assert!(
        matches!(refused.as_slice(), [Event::Surface(Reply::Settled { ok: false, reason: Some(r), .. })] if r.contains("not granted"))
    );

    // Lines and the end of an earlier runner say nothing about the current one.
    surfaces.calls.insert("e4".into(), "{}".into());
    let stale = json!({ "t": "done", "execution": "e4", "ok": true }).to_string();
    assert!(
        surfaces
            .handle(Inbound::Line {
                generation: generation + 7,
                line: stale
            })
            .is_empty()
    );
    assert!(
        surfaces
            .handle(Inbound::Ended {
                generation: generation + 7
            })
            .is_empty()
    );
    assert!(surfaces.calls.contains_key("e4") && surfaces.runner.is_some());
    surfaces.calls.clear();
    surfaces.runner = None;

    // Without a host program the runner cannot start, so a call is refused at once and never lost.
    let call = Call {
        execution: "e3".into(),
        instance: "x@global".into(),
        surface: "x".into(),
        hash: "h".into(),
        flow: "f".into(),
        base: 0,
        seq: 1,
        input: json!({}),
        repo: Some("orchard".into()),
        task: Value::Null,
    };
    assert!(surfaces.request(Request::Call(call)).is_err());
    assert!(
        !surfaces.calls.contains_key("e3"),
        "a refused call is not resent later"
    );
}

#[test]
fn a_runner_that_ends_resends_open_calls_or_settles_them() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    surfaces.calls.insert("e1".into(), "{}".into());
    let generation = surfaces.generation;
    let events = surfaces.handle(Inbound::Ended { generation });
    assert!(matches!(events.first(), Some(Event::Surface(Reply::Lost))));
    assert!(events.iter().any(|e| matches!(e, Event::Surface(Reply::Settled { execution, ok: false, .. }) if execution == "e1")));
    assert!(surfaces.calls.is_empty());
}

fn board_call(seq: u64) -> (String, Stored, Call) {
    let instance = "release-board@repo:orchard".to_owned();
    let stored = Stored {
        surface: "release-board".into(),
        schema_version: 1,
        rev: 0,
        seq,
        value: json!({}),
    };
    let call = Call {
        execution: surface::runtime::execution_id(&instance, 0, seq),
        instance: instance.clone(),
        surface: "release-board".into(),
        hash: "0".repeat(64),
        flow: "checks".into(),
        base: 0,
        seq,
        input: json!({}),
        repo: Some("orchard".into()),
        task: Value::Null,
    };
    (instance, stored, call)
}

#[test]
fn a_call_reaches_the_runner_only_after_its_sequence_is_on_disk() {
    use std::os::unix::fs::PermissionsExt;
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let (instance, stored, call) = board_call(1);
    let refused = surfaces
        .request(Request::Call(call.clone()))
        .err()
        .expect("a call without its save never starts");
    assert!(refused.contains("not saved"), "{refused}");

    // The disk refuses every write, so neither the saver nor the call can keep the sequence.
    let state = folder.0.join("app/surfaces/state");
    fs::set_permissions(&state, fs::Permissions::from_mode(0o500)).unwrap();
    let locked = fs::write(state.join("probe"), b"").is_err();
    surfaces
        .request(Request::Save {
            instance: instance.clone(),
            stored: stored.clone(),
        })
        .unwrap();
    let Message::Surface(Inbound::Saved { result, .. }) = messages.recv_blocking().unwrap() else {
        panic!("no save result")
    };
    if locked {
        assert!(result.is_err());
        let refused = surfaces
            .request(Request::Call(call.clone()))
            .err()
            .expect("an unsaved sequence never reaches the runner");
        assert!(refused.contains("could not be saved"), "{refused}");
        assert!(
            !surfaces.calls.contains_key(&call.execution),
            "nothing was sent"
        );
        let (reopened, _) = open(&folder);
        assert!(
            reopened.state(&instance).is_none(),
            "after a crash the id was never used, so using it again is safe"
        );
    }
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();

    // Writable again: the sequence reaches the disk before the call goes on. This app has no runner.
    let refused = surfaces.request(Request::Call(call.clone())).err().unwrap();
    assert!(refused.contains("host program"), "{refused}");
    let (reopened, _) = open(&folder);
    assert_eq!(
        reopened.state(&instance).unwrap().seq,
        1,
        "a click after a crash counts from the next sequence"
    );
}

#[test]
fn a_call_too_long_for_the_runner_is_refused_here_and_never_waits() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let (instance, stored, mut call) = board_call(1);
    surfaces
        .request(Request::Save { instance, stored })
        .unwrap();
    call.input = json!({ "text": "x".repeat(RUNNER_LINE) });
    let refused = surfaces
        .request(Request::Call(call.clone()))
        .err()
        .expect("the runner could never read it");
    assert!(refused.contains("1 MiB"), "{refused}");
    assert!(!surfaces.calls.contains_key(&call.execution) && surfaces.runner.is_none());
}

#[test]
fn an_oversized_or_older_state_never_replaces_what_is_on_disk() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let instance = "tic-tac-toe@global";
    surfaces
        .request(Request::Save {
            instance: instance.into(),
            stored: stored(3, json!({ "cells": [] })),
        })
        .unwrap();
    let Message::Surface(Inbound::Saved { result: Ok(()), .. }) = messages.recv_blocking().unwrap()
    else {
        panic!("not saved")
    };
    let big = stored(4, json!({ "s": "x".repeat(600 * 1024) }));
    let refused = surfaces
        .request(Request::Save {
            instance: instance.into(),
            stored: big,
        })
        .err()
        .expect("too large to read back");
    assert!(refused.contains("larger"), "{refused}");
    assert_eq!(
        surfaces.state(instance).unwrap().rev,
        3,
        "nothing in memory changed"
    );
    surfaces.close();
    let (mut reopened, _) = open(&folder);
    assert_eq!(reopened.state(instance).unwrap().rev, 3);
    let older = Request::Save {
        instance: instance.into(),
        stored: stored(2, json!({})),
    };
    assert!(
        reopened.request(older).is_err(),
        "after a restart the disk is the newest state"
    );
}

#[test]
fn closing_writes_every_queued_state_and_starts_nothing_afterwards() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let instance = "tic-tac-toe@global";
    for rev in 1..=20 {
        surfaces
            .request(Request::Save {
                instance: instance.into(),
                stored: stored(rev, json!({ "n": rev })),
            })
            .unwrap();
    }
    surfaces.close();
    let (reopened, _) = open(&folder);
    assert_eq!(reopened.state(instance).unwrap().value, json!({ "n": 20 }));
    assert!(
        surfaces
            .request(Request::Save {
                instance: instance.into(),
                stored: stored(21, json!({}))
            })
            .is_err()
    );
    let (_, _, call) = board_call(1);
    surfaces
        .states
        .insert(call.instance.clone(), board_call(1).1);
    assert!(
        surfaces.request(Request::Call(call)).is_err(),
        "a closed app starts no runner"
    );
    assert!(surfaces.runner.is_none());
}

/// Stands in for the runner's input, so each line that the app writes can be read here.
fn stand_in(surfaces: &mut Surfaces) -> mpsc::Receiver<String> {
    let (writer, written) = mpsc::channel();
    let child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
    surfaces.runner = Some(Runner { child, writer });
    written
}

#[test]
fn an_answer_survives_a_runner_restart_and_a_late_one_starts_nothing() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let late = Request::Answer {
        execution: "gone".into(),
        step: "tests".into(),
        answer: Answer::Denied("Late.".into()),
    };
    assert!(surfaces.request(late).unwrap().is_empty());
    assert!(
        surfaces.runner.is_none(),
        "an answer for a flow that ended starts no runner"
    );

    let written = stand_in(&mut surfaces);
    surfaces.calls.insert("e1".into(), "{}".into());
    let answer = Answer::Ran {
        exit: 0,
        log: "Terminal 2 · exit 0 · 1.0 s".into(),
    };
    surfaces
        .request(Request::Answer {
            execution: "e1".into(),
            step: "tests".into(),
            answer,
        })
        .unwrap();
    let sent: Value = serde_json::from_str(&written.try_recv().unwrap()).unwrap();
    assert_eq!(
        (sent["approved"].as_bool(), sent["exit"].as_i64()),
        (Some(true), Some(0))
    );

    // The runner stopped before it read the answer. The next one asks again, and the same answer
    // goes back without a second sheet, so the command never runs twice.
    let written = stand_in(&mut surfaces);
    let generation = surfaces.generation;
    let ask = json!({ "t": "ask", "execution": "e1", "step": "tests", "title": "Run", "command": ["bun", "test"] });
    assert!(
        surfaces
            .handle(Inbound::Line {
                generation,
                line: ask.to_string()
            })
            .is_empty(),
        "nobody is asked twice"
    );
    let resent: Value = serde_json::from_str(&written.try_recv().unwrap()).unwrap();
    assert_eq!(resent, sent);
    let done = json!({ "t": "done", "execution": "e1", "ok": true, "patch": [] });
    assert!(matches!(
        surfaces
            .handle(Inbound::Line {
                generation,
                line: done.to_string()
            })
            .as_slice(),
        [Event::Surface(Reply::Settled { .. })]
    ));
    assert!(
        surfaces.answers.is_empty(),
        "a kept answer ends with its flow"
    );
    surfaces.runner = None;
}

#[test]
fn approving_new_grants_keeps_developing_and_a_plain_install_stops_the_watcher() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let mut files = example_files("focus-gauge");
    draft(&folder, "focus-gauge", &files);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "focus-gauge".into(),
    };
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: canonical_hash(&files),
            develop: true,
        })
        .unwrap();

    // A wider grant asks again, and the person approves it on the install sheet.
    let manifest = String::from_utf8(files["surface.json"].clone()).unwrap();
    let wider = manifest.replace(
        "\"instance\": \"global\",",
        "\"instance\": \"global\", \"grants\": [\"task.read\"],",
    );
    files.insert("surface.json".into(), wider.clone().into_bytes());
    draft(&folder, "focus-gauge", &files);
    let session = surfaces.develop.as_ref().unwrap().session;
    let events = surfaces.handle(Inbound::Develop {
        files: files.clone(),
        hash: canonical_hash(&files),
        session,
    });
    assert!(matches!(
        events.as_slice(),
        [Event::Surface(Reply::Reprompt { .. })]
    ));
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: canonical_hash(&files),
            develop: true,
        })
        .unwrap();
    let session = surfaces
        .develop
        .as_ref()
        .expect("still developing after the approval")
        .session;
    assert_eq!(surfaces.catalog().listings[0].origin, Origin::Develop);

    // The next save with the same grants hot-applies without asking again.
    files.insert(
        "surface.json".into(),
        wider.replace("\"1.0.0\"", "\"1.0.1\"").into_bytes(),
    );
    let events = surfaces.handle(Inbound::Develop {
        files: files.clone(),
        hash: canonical_hash(&files),
        session,
    });
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Catalog)]),
        "hot applied"
    );
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "1.0.1"
    );

    // Only a draft folder can be developed.
    let tic = example_files("tic-tac-toe");
    let example = Request::Install {
        source: Source::Example("tic-tac-toe".into()),
        hash: canonical_hash(&tic),
        develop: true,
    };
    assert!(surfaces.request(example).is_err());
    // The same id installed from elsewhere, not developed, stops watching the old folder.
    let gauge = example_files("focus-gauge");
    let plain = Request::Install {
        source: Source::Example("focus-gauge".into()),
        hash: canonical_hash(&gauge),
        develop: false,
    };
    surfaces.request(plain).unwrap();
    assert!(surfaces.develop.is_none());
    assert_eq!(
        (
            surfaces.catalog().listings[0].origin,
            surfaces.catalog().developing
        ),
        (Origin::Installed, None)
    );
}

#[test]
fn the_watcher_never_follows_a_folder_that_became_a_link() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let files = example_files("focus-gauge");
    draft(&folder, "focus-gauge", &files);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "focus-gauge".into(),
    };
    surfaces
        .request(Request::Install {
            source,
            hash: canonical_hash(&files),
            develop: true,
        })
        .unwrap();

    // Someone swaps the drafts folder for a link to a changed copy outside the checkout.
    let mut changed = files.clone();
    let manifest = String::from_utf8(changed["surface.json"].clone())
        .unwrap()
        .replace("\"1.0.0\"", "\"6.6.6\"");
    changed.insert("surface.json".into(), manifest.into_bytes());
    let elsewhere = folder.0.join("elsewhere");
    for (path, bytes) in &changed {
        let path = elsewhere.join("focus-gauge").join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
    let drafts = folder.0.join("orchard/.smithers/surfaces");
    fs::remove_dir_all(&drafts).unwrap();
    symlink(&elsewhere, &drafts).unwrap();

    let end = Instant::now() + Duration::from_secs(15);
    let mut warned = false;
    while !warned {
        assert!(
            Instant::now() < end,
            "a draft that stays unreadable is reported"
        );
        match messages.try_recv() {
            Ok(Message::Surface(Inbound::Develop { .. })) => panic!("the watcher followed a link"),
            Ok(Message::Surface(inbound @ Inbound::Watch { .. })) => {
                let events = surfaces.handle(inbound);
                assert!(
                    matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("cannot read the draft"))
                );
                warned = true;
            }
            Ok(_) => {}
            Err(_) => thread::sleep(Duration::from_millis(20)),
        }
    }
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "1.0.0"
    );
}

const MINI: &str = r#"{
  "surface": 1, "id": "mini", "version": "1.0.0", "title": "Mini",
  "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": { "n": 1 } },
  "layouts": { "compact": { "root": { "kind": "view", "view": "main" } } }
}"#;

fn mini(manifest: &str) -> Files {
    let view = r#"{ "view": 1, "id": "main", "title": "Main", "root": { "type": "text", "text": "Mini" } }"#;
    [("surface.json", manifest), ("views/main.json", view)]
        .iter()
        .map(|(name, text)| ((*name).to_owned(), text.as_bytes().to_vec()))
        .collect()
}

#[test]
fn a_version_that_cannot_migrate_saved_state_is_never_installed() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "mini".into(),
    };
    let v1 = mini(MINI);
    draft(&folder, "mini", &v1);
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: canonical_hash(&v1),
            develop: false,
        })
        .unwrap();
    let saved = Stored {
        surface: "mini".into(),
        schema_version: 1,
        rev: 2,
        seq: 1,
        value: json!({ "n": 3 }),
    };
    surfaces
        .request(Request::Save {
            instance: "mini@global".into(),
            stored: saved,
        })
        .unwrap();
    let Message::Surface(Inbound::Saved { result: Ok(()), .. }) = messages.recv_blocking().unwrap()
    else {
        panic!("not saved")
    };

    // Version 2 wants a whole number, and its migration writes a word.
    let v2 = MINI
        .replace("\"1.0.0\"", "\"2.0.0\"")
        .replace("\"schemaVersion\": 1", "\"schemaVersion\": 2")
        .replace("{ \"type\": \"object\" }", "{ \"type\": \"object\", \"properties\": { \"n\": { \"type\": \"integer\" } } }")
        .replace("\"title\": \"Mini\",", "\"title\": \"Mini\", \"migrate\": [{ \"do\": \"local.set\", \"path\": \"/n\", \"value\": \"nine\" }],");
    let v2 = mini(&v2);
    draft(&folder, "mini", &v2);
    let refused = surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: canonical_hash(&v2),
            develop: false,
        })
        .err()
        .expect("the saved state would not open");
    assert!(refused.contains("cannot open its saved state"), "{refused}");
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "1.0.0"
    );
    assert!(
        folder
            .0
            .join("app/surfaces/installed")
            .join(canonical_hash(&v1))
            .is_dir(),
        "the files in use stay"
    );
    let (mut reopened, _) = open(&folder);
    assert_eq!(
        reopened.catalog().listings[0].bundle.hash,
        canonical_hash(&v1)
    );

    // After a restart nothing is in memory. A state folder that cannot be listed, or a state file
    // that cannot be read, could hide the state that refuses version 2, so both refuse it too.
    use std::os::unix::fs::PermissionsExt;
    let state = folder.0.join("app/surfaces/state");
    let install = Request::Install {
        source: source.clone(),
        hash: canonical_hash(&v2),
        develop: false,
    };
    fs::set_permissions(&state, fs::Permissions::from_mode(0o300)).unwrap();
    if fs::read_dir(&state).is_err() {
        let refused = reopened
            .request(install.clone())
            .err()
            .expect("an unlisted folder refuses the install");
        assert!(refused.contains("cannot be read"), "{refused}");
    }
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        state.join(format!("{}.json", digest("mini@repo:orchard"))),
        b"{ not json",
    )
    .unwrap();
    let refused = reopened
        .request(install)
        .err()
        .expect("an unreadable file refuses the install");
    assert!(refused.contains("cannot be read"), "{refused}");
    let lock: Value =
        serde_json::from_slice(&fs::read(folder.0.join("app/surfaces/lock.json")).unwrap())
            .unwrap();
    assert_eq!(lock["surfaces"][0]["hash"], json!(canonical_hash(&v1)));
    assert!(
        folder
            .0
            .join("app/surfaces/installed")
            .join(canonical_hash(&v1))
            .is_dir()
    );
    assert_eq!(
        reopened.catalog().listings[0].bundle.manifest.version,
        "1.0.0"
    );
}

/// Stands in for a running flow of a version, as the page's call would.
fn running(surfaces: &mut Surfaces, execution: &str, surface: &str, hash: &str) {
    surfaces.calls.insert(
        execution.into(),
        Open {
            surface: surface.into(),
            hash: hash.into(),
            line: "{}".into(),
        },
    );
}

/// The next `Drained` message, skipping news of saves.
fn next_drained(messages: &Receiver<Message>) -> Inbound {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        match messages.try_recv() {
            Ok(Message::Surface(inbound @ Inbound::Drained { .. })) => return inbound,
            Ok(_) => {}
            Err(_) => {
                assert!(Instant::now() < end, "nothing said that the flows ended");
                thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

#[test]
fn a_new_version_waits_for_running_flows_and_checks_their_state_again() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "mini".into(),
    };
    let v1 = mini(MINI);
    let (h1, instance) = (canonical_hash(&v1), "mini@global".to_owned());
    draft(&folder, "mini", &v1);
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: h1.clone(),
            develop: false,
        })
        .unwrap();
    let save = |surfaces: &mut Surfaces, rev: u64, value: Value| {
        let stored = Stored {
            surface: "mini".into(),
            schema_version: 1,
            rev,
            seq: 1,
            value,
        };
        surfaces
            .request(Request::Save {
                instance: instance.clone(),
                stored,
            })
            .unwrap();
    };
    save(&mut surfaces, 1, json!({ "n": 3 }));
    let _written = stand_in(&mut surfaces);
    let generation = surfaces.generation;
    let done = |execution: &str| Inbound::Line {
        generation,
        line: json!({ "t": "done", "execution": execution, "ok": true, "patch": [] }).to_string(),
    };
    let locked = || -> Value {
        serde_json::from_slice(&fs::read(folder.0.join("app/surfaces/lock.json")).unwrap()).unwrap()
    };

    // Version 2 wants a whole number. Today's state fits it, but a flow of version 1 is running.
    let v2 = MINI.replace("\"1.0.0\"", "\"2.0.0\"").replace(
        "{ \"type\": \"object\" }",
        "{ \"type\": \"object\", \"properties\": { \"n\": { \"type\": \"integer\" } } }",
    );
    let v2 = mini(&v2);
    let h2 = canonical_hash(&v2);
    draft(&folder, "mini", &v2);
    running(&mut surfaces, "e1", "mini", &h1);
    let install = Request::Install {
        source: source.clone(),
        hash: h2.clone(),
        develop: false,
    };
    let events = surfaces.request(install.clone()).unwrap();
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("installs when"))
    );
    assert_eq!(
        locked()["surfaces"][0]["hash"],
        json!(h1),
        "the runner keeps admitting the version in use"
    );
    assert!(folder.0.join("app/surfaces/installed").join(&h1).is_dir());

    // The flow leaves a word where version 2 wants a number. Checked again, version 2 is refused.
    save(&mut surfaces, 2, json!({ "n": "nine" }));
    assert!(matches!(
        surfaces.handle(done("e1")).as_slice(),
        [Event::Surface(Reply::Settled { .. })]
    ));
    let events = surfaces.handle(next_drained(&messages));
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("cannot open its saved state"))
    );
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h1));
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "1.0.0"
    );

    // Reviewed again with a fitting state. A binding that waited starts another flow of version
    // 1 before the end is read, so version 2 keeps waiting until that one ends too.
    save(&mut surfaces, 3, json!({ "n": 4 }));
    running(&mut surfaces, "e2", "mini", &h1);
    assert!(matches!(
        surfaces.request(install).unwrap().as_slice(),
        [Event::Surface(Reply::Notice(_))]
    ));
    surfaces.handle(done("e2"));
    running(&mut surfaces, "e3", "mini", &h1);
    assert!(
        surfaces.handle(next_drained(&messages)).is_empty(),
        "a flow of version 1 runs again"
    );
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h1));
    surfaces.handle(done("e3"));
    let events = surfaces.handle(next_drained(&messages));
    assert!(matches!(
        events.first(),
        Some(Event::Surface(Reply::Catalog))
    ));
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h2));
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "2.0.0"
    );
    assert!(
        !folder.0.join("app/surfaces/installed").join(&h1).exists(),
        "the old files go once nothing runs on them"
    );
    surfaces.runner = None;
}

/// A developed version runs a flow, and the person installs another version of the same id
/// without developing it. The watcher's saves that arrive before the flow ends never take the place
/// of that choice, so the plain version installs and nothing watches afterwards.
#[test]
fn a_watcher_save_never_replaces_an_install_that_waits() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let watched = Source::Draft {
        repo: "orchard".into(),
        name: "mini".into(),
    };
    let v1 = mini(MINI);
    let h1 = canonical_hash(&v1);
    draft(&folder, "mini", &v1);
    surfaces
        .request(Request::Install {
            source: watched,
            hash: h1.clone(),
            develop: true,
        })
        .unwrap();
    let session = surfaces.develop.as_ref().expect("developing").session;
    let _written = stand_in(&mut surfaces);
    let generation = surfaces.generation;
    let locked = || -> Value {
        serde_json::from_slice(&fs::read(folder.0.join("app/surfaces/lock.json")).unwrap()).unwrap()
    };
    running(&mut surfaces, "e1", "mini", &h1);

    // The plain version comes from another folder with the same id.
    let plain = mini(&MINI.replace("\"1.0.0\"", "\"2.0.0\""));
    let h2 = canonical_hash(&plain);
    draft(&folder, "mini-plain", &plain);
    let chosen = Source::Draft {
        repo: "orchard".into(),
        name: "mini-plain".into(),
    };
    let events = surfaces
        .request(Request::Install {
            source: chosen,
            hash: h2.clone(),
            develop: false,
        })
        .unwrap();
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("installs when"))
    );

    // Two saves of the watched draft, one hot-appliable and one with new grants, change nothing.
    let saved = mini(&MINI.replace("\"1.0.0\"", "\"1.0.1\""));
    let events = surfaces.handle(Inbound::Develop {
        files: saved.clone(),
        hash: canonical_hash(&saved),
        session,
    });
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("you chose to install"))
    );
    let wider = mini(&MINI.replace(
        "\"title\": \"Mini\",",
        "\"title\": \"Mini\", \"grants\": [\"task.read\"],",
    ));
    let events = surfaces.handle(Inbound::Develop {
        files: wider.clone(),
        hash: canonical_hash(&wider),
        session,
    });
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(_))]),
        "no second review for a draft that was set aside"
    );
    assert!(
        matches!(surfaces.staged.get("mini"), Some(Staged::Install { hash, develop: false, .. }) if *hash == h2)
    );
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h1));

    let done = json!({ "t": "done", "execution": "e1", "ok": true, "patch": [] }).to_string();
    surfaces.handle(Inbound::Line {
        generation,
        line: done,
    });
    let events = surfaces.handle(next_drained(&messages));
    assert!(matches!(
        events.first(),
        Some(Event::Surface(Reply::Catalog))
    ));
    assert_eq!(
        (
            locked()["surfaces"][0]["hash"].clone(),
            locked()["surfaces"][0]["develop"].clone()
        ),
        (json!(h2), json!(false))
    );
    let catalog = surfaces.catalog();
    assert!(
        surfaces.develop.is_none() && catalog.developing.is_none(),
        "the plain install stopped the watcher"
    );
    assert_eq!(
        (
            catalog.listings[0].bundle.manifest.version.as_str(),
            catalog.listings[0].origin
        ),
        ("2.0.0", Origin::Installed)
    );
    // A save that the old watcher reported late is ignored.
    assert!(
        surfaces
            .handle(Inbound::Develop {
                files: saved.clone(),
                hash: canonical_hash(&saved),
                session
            })
            .is_empty()
    );
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h2));
    surfaces.runner = None;
}

/// A save of the watched draft waits for a flow, and a later save needs the person again. The
/// earlier save is no longer the draft, so it never applies after the flow ends.
#[test]
fn a_new_review_sets_aside_the_save_that_waited() {
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let watched = Source::Draft {
        repo: "orchard".into(),
        name: "mini".into(),
    };
    let v1 = mini(MINI);
    let h1 = canonical_hash(&v1);
    draft(&folder, "mini", &v1);
    surfaces
        .request(Request::Install {
            source: watched,
            hash: h1.clone(),
            develop: true,
        })
        .unwrap();
    let session = surfaces.develop.as_ref().expect("developing").session;
    let _written = stand_in(&mut surfaces);
    let generation = surfaces.generation;
    running(&mut surfaces, "e1", "mini", &h1);

    let saved = mini(&MINI.replace("\"1.0.0\"", "\"1.0.1\""));
    let events = surfaces.handle(Inbound::Develop {
        files: saved.clone(),
        hash: canonical_hash(&saved),
        session,
    });
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("applies when"))
    );
    assert!(matches!(
        surfaces.staged.get("mini"),
        Some(Staged::Develop { .. })
    ));
    let wider = mini(&MINI.replace(
        "\"title\": \"Mini\",",
        "\"title\": \"Mini\", \"grants\": [\"task.read\"],",
    ));
    let events = surfaces.handle(Inbound::Develop {
        files: wider.clone(),
        hash: canonical_hash(&wider),
        session,
    });
    assert!(matches!(
        events.as_slice(),
        [Event::Surface(Reply::Reprompt { .. })]
    ));
    assert!(surfaces.staged.is_empty(), "the older save is set aside");

    let done = json!({ "t": "done", "execution": "e1", "ok": true, "patch": [] }).to_string();
    assert!(matches!(
        surfaces
            .handle(Inbound::Line {
                generation,
                line: done
            })
            .as_slice(),
        [Event::Surface(Reply::Settled { .. })]
    ));
    while let Ok(message) = messages.try_recv() {
        if let Message::Surface(inbound @ Inbound::Drained { .. }) = message {
            assert!(surfaces.handle(inbound).is_empty());
        }
    }
    let lock: Value =
        serde_json::from_slice(&fs::read(folder.0.join("app/surfaces/lock.json")).unwrap())
            .unwrap();
    assert_eq!(
        lock["surfaces"][0]["hash"],
        json!(h1),
        "the version in use stays until the person decides"
    );
    assert_eq!(
        surfaces.catalog().listings[0].bundle.manifest.version,
        "1.0.0"
    );
    surfaces.runner = None;
}

/// The next `Saved` news of this revision, skipping the rest.
fn next_saved(messages: &Receiver<Message>, rev: u64) -> Result<(), String> {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        match messages.try_recv() {
            Ok(Message::Surface(Inbound::Saved {
                rev: saved, result, ..
            })) if saved == rev => return result,
            Ok(_) => {}
            Err(_) => {
                assert!(Instant::now() < end, "the state was never saved");
                thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

/// A flow leaves a state that version 2 cannot open, then a local change restores one that fits,
/// but its save fails. Version 2 never replaces version 1 over that older state on disk, neither
/// when the flow ends nor when the app closes, so a restart still opens the state in version 1.
#[test]
fn a_new_version_waits_until_the_state_it_fits_is_on_disk() {
    use std::os::unix::fs::PermissionsExt;
    let folder = Folder::new();
    let (mut surfaces, messages) = open(&folder);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "mini".into(),
    };
    let v1 = mini(MINI);
    let (h1, instance) = (canonical_hash(&v1), "mini@global".to_owned());
    draft(&folder, "mini", &v1);
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: h1.clone(),
            develop: false,
        })
        .unwrap();
    let save = |surfaces: &mut Surfaces, rev: u64, value: Value| {
        let stored = Stored {
            surface: "mini".into(),
            schema_version: 1,
            rev,
            seq: 1,
            value,
        };
        surfaces
            .request(Request::Save {
                instance: instance.clone(),
                stored,
            })
            .unwrap();
    };
    save(&mut surfaces, 1, json!({ "n": 3 }));
    assert_eq!(next_saved(&messages, 1), Ok(()));
    let _written = stand_in(&mut surfaces);
    let generation = surfaces.generation;
    let locked = || -> Value {
        serde_json::from_slice(&fs::read(folder.0.join("app/surfaces/lock.json")).unwrap()).unwrap()
    };
    let v2 = MINI.replace("\"1.0.0\"", "\"2.0.0\"").replace(
        "{ \"type\": \"object\" }",
        "{ \"type\": \"object\", \"properties\": { \"n\": { \"type\": \"integer\" } } }",
    );
    let v2 = mini(&v2);
    let h2 = canonical_hash(&v2);
    draft(&folder, "mini", &v2);
    let install = Request::Install {
        source: source.clone(),
        hash: h2.clone(),
        develop: false,
    };
    running(&mut surfaces, "e1", "mini", &h1);
    assert!(
        matches!(surfaces.request(install.clone()).unwrap().as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("installs when"))
    );

    // The flow's word reaches the disk. The number that fits version 2 cannot, because the folder
    // can be read but not written.
    save(&mut surfaces, 2, json!({ "n": "nine" }));
    assert_eq!(next_saved(&messages, 2), Ok(()));
    let state = folder.0.join("app/surfaces/state");
    fs::set_permissions(&state, fs::Permissions::from_mode(0o500)).unwrap();
    save(&mut surfaces, 3, json!({ "n": 4 }));
    if next_saved(&messages, 3).is_ok() {
        // This user can write any folder, so the failure cannot be made here.
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
        eprintln!("skipped: the state folder stays writable for this user");
        surfaces.runner = None;
        return;
    }
    let done = |execution: &str| Inbound::Line {
        generation,
        line: json!({ "t": "done", "execution": execution, "ok": true, "patch": [] }).to_string(),
    };
    surfaces.handle(done("e1"));
    let events = surfaces.handle(next_drained(&messages));
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("could not save"))
    );
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h1));
    assert!(
        folder.0.join("app/surfaces/installed").join(&h1).is_dir(),
        "the files in use stay"
    );

    // Waiting again, the app closes. Every flow ends with it, and the same rule keeps version 1.
    running(&mut surfaces, "e2", "mini", &h1);
    assert!(
        matches!(surfaces.request(install).unwrap().as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("installs when"))
    );
    surfaces.runner = None;
    surfaces.close();
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h1));
    let (reopened, _) = open(&folder);
    assert_eq!(reopened.catalog().listings[0].bundle.hash, h1);
    let on_disk = reopened
        .state(&instance)
        .expect("the state on disk reads back");
    assert_eq!(on_disk.value, json!({ "n": "nine" }));
    let bundle = reopened.catalog().get("mini").unwrap().bundle.clone();
    assert!(
        Engine::default()
            .open(&instance, bundle, Some(on_disk))
            .is_ok(),
        "the version in use still opens it"
    );

    // Once the state that fits is written, the same version installs over it.
    let (mut writable, _) = open(&folder);
    save(&mut writable, 4, json!({ "n": 4 }));
    let events = writable
        .request(Request::Install {
            source,
            hash: h2.clone(),
            develop: false,
        })
        .unwrap();
    assert!(matches!(
        events.first(),
        Some(Event::Surface(Reply::Catalog))
    ));
    assert_eq!(locked()["surfaces"][0]["hash"], json!(h2));
    let (after, _) = open(&folder);
    assert_eq!(
        after.state(&instance).unwrap().value,
        json!({ "n": 4 }),
        "the state it fits was on disk first"
    );
}

#[test]
fn a_plain_install_after_a_renamed_draft_leaves_nothing_marked_as_developed() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "mini".into(),
    };
    let alpha = mini(&MINI.replace("\"id\": \"mini\"", "\"id\": \"alpha\""));
    draft(&folder, "mini", &alpha);
    surfaces
        .request(Request::Install {
            source: source.clone(),
            hash: canonical_hash(&alpha),
            develop: true,
        })
        .unwrap();
    assert!(surfaces.develop.is_some());

    // The draft's id changes, and the person installs that folder without developing it.
    let beta = mini(&MINI.replace("\"id\": \"mini\"", "\"id\": \"beta\""));
    draft(&folder, "mini", &beta);
    surfaces
        .request(Request::Install {
            source,
            hash: canonical_hash(&beta),
            develop: false,
        })
        .unwrap();
    let lock_path = folder.0.join("app/surfaces/lock.json");
    let marked = || -> usize {
        let lock: Value = serde_json::from_slice(&fs::read(&lock_path).unwrap()).unwrap();
        lock["surfaces"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|l| l["develop"] == json!(true))
            .count()
    };
    let catalog = surfaces.catalog();
    assert!(surfaces.develop.is_none() && catalog.developing.is_none());
    assert_eq!(catalog.listings.len(), 2);
    assert!(
        catalog
            .listings
            .iter()
            .all(|l| l.origin == Origin::Installed),
        "alpha is no longer shown as developed"
    );
    assert_eq!(marked(), 0);

    // A mark that no watcher stands behind is cleared by Stop developing all the same.
    let mut lock: Value = serde_json::from_slice(&fs::read(&lock_path).unwrap()).unwrap();
    lock["surfaces"][0]["develop"] = json!(true);
    fs::write(&lock_path, serde_json::to_vec(&lock).unwrap()).unwrap();
    surfaces.request(Request::StopDeveloping).unwrap();
    assert_eq!(marked(), 0);
    assert!(
        surfaces
            .catalog()
            .listings
            .iter()
            .all(|l| l.origin == Origin::Installed)
    );
}

#[test]
fn nested_state_is_refused_before_it_could_not_be_read_back() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let nest = r#""commands": [{ "id": "nest", "title": "Nest", "on": [{ "do": "local.set", "path": "/previous", "value": { "$state": "" } }] }], "layouts""#;
    let files = mini(&MINI.replace("\"layouts\"", nest));
    draft(&folder, "mini", &files);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "mini".into(),
    };
    surfaces
        .request(Request::Install {
            source,
            hash: canonical_hash(&files),
            develop: false,
        })
        .unwrap();
    let bundle = surfaces.catalog().get("mini").unwrap().bundle.clone();
    let mut engine = Engine::default();
    engine.open("mini@global", bundle.clone(), None).unwrap();
    let steps = surface::steps_for(
        &bundle,
        &Trigger::Command { id: "nest".into() },
        &BTreeSet::new(),
    )
    .unwrap();
    // Each run puts the whole state one level deeper. The engine stops before the file would.
    for _ in 0..200 {
        for effect in engine.dispatch("mini@global", &steps, &json!({}), &json!({}), false) {
            if let Effect::Save { instance, stored } = effect {
                surfaces
                    .request(Request::Save { instance, stored })
                    .unwrap();
            }
        }
    }
    let committed = engine.stored("mini@global").unwrap().clone();
    assert!(committed.rev > 60);
    surfaces.close();
    let (mut reopened, _) = open(&folder);
    assert_eq!(
        reopened.state("mini@global"),
        Some(committed.clone()),
        "the newest state and its sequence read back"
    );
    assert!(
        Engine::default()
            .open("mini@global", bundle, reopened.state("mini@global"))
            .is_ok()
    );

    // A deeper state from anywhere is never written, so what is on disk stays readable.
    let deep = (0..200).fold(json!(1), |inner, _| json!({ "previous": inner }));
    let stored = Stored {
        rev: committed.rev + 1,
        value: deep,
        ..committed.clone()
    };
    let refused = reopened
        .request(Request::Save {
            instance: "mini@global".into(),
            stored,
        })
        .err()
        .expect("too deep to read back");
    assert!(refused.contains("nests deeper"), "{refused}");
    assert_eq!(reopened.state("mini@global"), Some(committed));
}

fn bun() -> PathBuf {
    let folders = std::env::var_os("PATH").unwrap_or_default();
    let own = std::env::home_dir().map(|home| home.join(".bun/bin"));
    std::env::split_paths(&folders)
        .chain(own)
        .map(|folder| folder.join("bun"))
        .find(|path| path.exists())
        .expect("this test needs Bun")
}

/// This app and the real runner of this checkout, joined by JSON lines on the runner's standard
/// streams. The engine and the replies stand for the page, which applies them the same way.
struct Journey {
    surfaces: Surfaces,
    messages: Receiver<Message>,
    engine: Engine,
    bundle: Rc<Bundle>,
    instance: String,
    /// Replies that no step has waited for yet.
    replies: Vec<Reply>,
    log: PathBuf,
}

impl Journey {
    fn open(folder: &Folder) -> Self {
        let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../host/src/main.ts");
        let program = Program {
            bun: bun(),
            entry: entry.canonicalize().unwrap(),
        };
        let host = Host {
            program: Some(program),
            ..host(folder)
        };
        let (inbox, messages) = unbounded();
        let mut surfaces = Surfaces::open(folder.0.join("app/surfaces"), host, inbox).unwrap();
        let hash = canonical_hash(&example_files("release-board"));
        let install = Request::Install {
            source: Source::Example("release-board".into()),
            hash,
            develop: false,
        };
        surfaces.request(install).unwrap();
        let bundle = surfaces
            .catalog()
            .get("release-board")
            .unwrap()
            .bundle
            .clone();
        let instance = surface::instance_of(&bundle, Some("orchard"), None);
        let mut engine = Engine::default();
        assert!(
            engine
                .open(&instance, bundle.clone(), None)
                .unwrap()
                .is_empty()
        );
        let log = folder.0.join("logs/surfaces-error.log");
        Self {
            surfaces,
            messages,
            engine,
            bundle,
            instance,
            replies: Vec::new(),
            log,
        }
    }

    fn state(&self) -> &Value {
        self.engine.view(&self.instance).unwrap()
    }

    /// Handles news from the other threads, as the window does, until a reply matches.
    fn wait(&mut self, what: &str, wanted: impl Fn(&Reply) -> bool) -> Reply {
        let end = Instant::now() + Duration::from_secs(60);
        loop {
            if let Some(at) = self.replies.iter().position(&wanted) {
                return self.replies.remove(at);
            }
            match self.messages.try_recv() {
                Ok(Message::Surface(inbound)) => {
                    let events = self.surfaces.handle(inbound);
                    self.replies
                        .extend(events.into_iter().filter_map(|event| match event {
                            Event::Surface(reply) => Some(reply),
                            _ => None,
                        }));
                }
                Ok(_) => {}
                Err(_) => {
                    let said = fs::read_to_string(&self.log).unwrap_or_default();
                    assert!(
                        Instant::now() < end,
                        "waited too long for {what} after {:?}\n{said}",
                        self.replies
                    );
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }
    }

    /// Does what the page does with effects: saves go to this app, and a flow call comes back.
    fn apply(&mut self, effects: Vec<Effect>) -> Option<Call> {
        let mut call = None;
        for effect in effects {
            match effect {
                Effect::Save { instance, stored } => {
                    self.surfaces
                        .request(Request::Save { instance, stored })
                        .unwrap();
                }
                Effect::Call(found) => call = Some(found),
                Effect::Studio(..) | Effect::Notice(_) => {}
            }
        }
        call
    }

    /// A click on Test checkout on the card, wherever it is, with the payload that the board sends.
    fn run_checks(&mut self) -> Call {
        let state = self.state().clone();
        let lanes = state["lanes"].as_array().unwrap();
        let (lane, index) = lanes
            .iter()
            .enumerate()
            .find_map(|(l, found)| {
                Some((
                    l,
                    found["cards"]
                        .as_array()?
                        .iter()
                        .position(|c| c["id"] == "checks")?,
                ))
            })
            .unwrap();
        let Some(Ok(view)) = self.bundle.views.get("board") else {
            panic!("the board view is missing")
        };
        let mut key = String::new();
        view.root.walk(&mut |el| {
            if matches!(el.kind, Kind::Board { .. }) {
                key = el.key.clone();
            }
        });
        let trigger = Trigger::Element {
            view: "board".into(),
            key,
            handler: Handler::Action(0),
        };
        let steps = surface::steps_for(
            &self.bundle,
            &trigger,
            &BTreeSet::from(["board".to_owned()]),
        )
        .unwrap();
        let event = json!({ "item": lanes[lane]["cards"][index], "lane": lane, "index": index, "laneId": lanes[lane]["id"] });
        let effects = self.engine.dispatch(
            &self.instance,
            &steps,
            &event,
            &json!({ "root": "orchard" }),
            false,
        );
        let call = self.apply(effects).expect("Test checkout starts the flow");
        assert_eq!(
            self.state()["lanes"][1]["cards"][0]["id"],
            "checks",
            "the card moves at once"
        );
        self.surfaces.request(Request::Call(call.clone())).unwrap();
        call
    }

    /// The question that the page shows. Returns the step that the answer names.
    fn question(&mut self, call: &Call) -> String {
        let execution = call.execution.clone();
        let asked = self.wait(
            "the question",
            |r| matches!(r, Reply::Ask { execution: e, .. } if *e == execution),
        );
        let Reply::Ask {
            step,
            title,
            command,
            ..
        } = asked
        else {
            unreachable!()
        };
        // The person approves a test of the local checkout, never of a proposal's own checkout.
        assert_eq!(
            (title.as_str(), command),
            (
                "Test the local checkout, not the proposal",
                vec!["bun".to_owned(), "test".to_owned()]
            )
        );
        step
    }

    fn answer(&mut self, call: &Call, step: String, answer: Answer) {
        let execution = call.execution.clone();
        self.surfaces
            .request(Request::Answer {
                execution,
                step,
                answer,
            })
            .unwrap();
    }

    /// Waits for the outcome and settles it as the page does.
    fn outcome(&mut self, call: &Call) -> (bool, Option<String>) {
        let execution = call.execution.clone();
        let settled = self.wait(
            "the outcome",
            |r| matches!(r, Reply::Settled { execution: e, .. } if *e == execution),
        );
        let Reply::Settled {
            ok, patch, reason, ..
        } = settled
        else {
            unreachable!()
        };
        let effects = self
            .engine
            .settle(&execution, ok, &patch, reason.as_deref());
        self.apply(effects);
        (ok, reason)
    }
}

#[test]
fn the_shipped_release_board_runs_through_the_real_runner_only_when_a_person_decides() {
    let folder = Folder::new();
    let mut journey = Journey::open(&folder);

    // Declined: nothing runs, the optimistic move rolls back and the card says why.
    let declined = journey.run_checks();
    let step = journey.question(&declined);
    assert_eq!(step, "tests");
    journey.answer(
        &declined,
        step,
        Answer::Denied("You declined the command.".into()),
    );
    assert_eq!(
        journey.outcome(&declined),
        (false, Some("You declined the command.".to_owned()))
    );
    let state = journey.state();
    assert_eq!(
        state["lanes"][1]["cards"],
        json!([]),
        "the optimistic move rolled back"
    );
    assert_eq!(state["lanes"][3]["cards"][0]["id"], "checks");
    assert_eq!(
        state["lanes"][3]["cards"][0]["reason"],
        "You declined the command."
    );

    // Approved: the terminal's exit code and label come back, and the card turns green with its log.
    let approved = journey.run_checks();
    assert_eq!(approved.input["fromLane"], 3);
    let step = journey.question(&approved);
    journey.answer(
        &approved,
        step,
        Answer::Ran {
            exit: 0,
            log: "Terminal 2 · exit 0 · 3.1 s".into(),
        },
    );
    assert_eq!(journey.outcome(&approved), (true, None));
    let state = journey.state();
    assert_eq!(
        state["lanes"][2]["cards"][0]["log"],
        "Local checkout passed · Terminal 2 · exit 0 · 3.1 s"
    );
    assert_eq!(
        (state["lanes"][3]["cards"].clone(), state["history"].clone()),
        (json!([]), json!([1]))
    );

    // The same call again, as after a lost answer, replays the stored outcome and asks nobody.
    let rev = journey.engine.stored(&journey.instance).unwrap().rev;
    journey
        .surfaces
        .request(Request::Call(approved.clone()))
        .unwrap();
    assert_eq!(journey.outcome(&approved), (true, None));
    assert!(
        !journey
            .replies
            .iter()
            .any(|r| matches!(r, Reply::Ask { .. })),
        "nothing was asked again"
    );
    assert_eq!(
        journey.engine.stored(&journey.instance).unwrap().rev,
        rev,
        "a replay changes nothing"
    );

    // The runner dies while the person decides. The app starts another, which asks again for the same id.
    let failing = journey.run_checks();
    journey.question(&failing);
    journey
        .surfaces
        .runner
        .as_mut()
        .unwrap()
        .child
        .kill()
        .unwrap();
    journey.wait("the lost runner", |r| matches!(r, Reply::Lost));
    journey.wait("the resent calls", |r| matches!(r, Reply::Resent));
    let step = journey.question(&failing);
    journey.answer(
        &failing,
        step,
        Answer::Ran {
            exit: 1,
            log: "Terminal 3 · exit 1".into(),
        },
    );
    assert_eq!(
        journey.outcome(&failing),
        (false, Some("bun test exited with code 1.".to_owned()))
    );
    let state = journey.state();
    assert_eq!(state["lanes"][2]["cards"], json!([]));
    assert_eq!(
        state["lanes"][3]["cards"][0]["reason"],
        "bun test exited with code 1."
    );
    assert_eq!(state["lanes"][3]["cards"][0]["log"], "Terminal 3 · exit 1");

    // Every committed state went to the private store, and the engine keeps its own store beside it.
    let committed = journey.engine.stored(&journey.instance).unwrap().clone();
    assert_eq!(journey.surfaces.state(&journey.instance), Some(committed));
    assert!(
        folder
            .0
            .join("app/surfaces/engine/state/engine.db")
            .exists()
    );
    journey.surfaces.close();
}

/// A version-only update is installed while the checks await the person and another Test checkout
/// waits behind them. Both run on the version that was in use, and the update installs after.
#[test]
fn an_update_waits_for_the_checks_that_run_and_for_the_ones_that_wait() {
    let folder = Folder::new();
    let mut journey = Journey::open(&folder);
    let old = journey.bundle.hash.clone();
    let first = journey.run_checks();
    let step = journey.question(&first);
    let mounted = BTreeSet::from(["board".to_owned()]);
    let command = surface::steps_for(
        &journey.bundle,
        &Trigger::Command {
            id: "run-checks".into(),
        },
        &mounted,
    )
    .unwrap();
    let waits = journey.engine.dispatch(
        &journey.instance,
        &command,
        &json!({}),
        &json!({ "root": "orchard" }),
        false,
    );
    assert!(
        matches!(waits.as_slice(), [Effect::Notice(n)] if n.contains("Waiting")),
        "{waits:?}"
    );
    assert_eq!(journey.engine.waiting(&journey.instance), 1);

    let mut files = example_files("release-board");
    let manifest = String::from_utf8(files["surface.json"].clone())
        .unwrap()
        .replace("\"1.0.0\"", "\"1.0.1\"");
    files.insert("surface.json".into(), manifest.into_bytes());
    draft(&folder, "release-board", &files);
    let new = canonical_hash(&files);
    let source = Source::Draft {
        repo: "orchard".into(),
        name: "release-board".into(),
    };
    let events = journey
        .surfaces
        .request(Request::Install {
            source,
            hash: new.clone(),
            develop: false,
        })
        .unwrap();
    assert!(
        matches!(events.as_slice(), [Event::Surface(Reply::Notice(n))] if n.contains("installs when"))
    );
    let in_use = |journey: &Journey| {
        journey
            .surfaces
            .catalog()
            .get("release-board")
            .unwrap()
            .bundle
            .hash
            .clone()
    };
    assert_eq!(in_use(&journey), old);

    // The first check passes. The one that waited starts on the same version, and the runner,
    // which reads the lock, still admits it and asks the person.
    journey.answer(
        &first,
        step,
        Answer::Ran {
            exit: 0,
            log: "Terminal 1 · exit 0 · 1.0 s".into(),
        },
    );
    let execution = first.execution.clone();
    let settled = journey.wait(
        "the first outcome",
        |r| matches!(r, Reply::Settled { execution: e, .. } if *e == execution),
    );
    let Reply::Settled {
        ok: true, patch, ..
    } = settled
    else {
        panic!("the first check passes")
    };
    let effects = journey.engine.settle(&execution, true, &patch, None);
    let second = journey
        .apply(effects)
        .expect("the waiting check starts after the first");
    assert_eq!(second.hash, old);
    journey
        .surfaces
        .request(Request::Call(second.clone()))
        .unwrap();
    let step = journey.question(&second);
    assert_eq!(in_use(&journey), old, "the update still waits");
    journey.answer(
        &second,
        step,
        Answer::Denied("You declined the command.".into()),
    );
    assert_eq!(
        journey.outcome(&second),
        (false, Some("You declined the command.".to_owned()))
    );

    // Nothing runs on the old version now. The update installs and opens the state they left.
    journey.wait("the update", |r| matches!(r, Reply::Catalog));
    let bundle = journey
        .surfaces
        .catalog()
        .get("release-board")
        .unwrap()
        .bundle
        .clone();
    assert_eq!(
        (bundle.hash.as_str(), bundle.manifest.version.as_str()),
        (new.as_str(), "1.0.1")
    );
    assert!(!folder.0.join("app/surfaces/installed").join(&old).exists());
    let saved = journey.surfaces.state(&journey.instance);
    assert_eq!(
        saved.as_ref().map(|s| s.rev),
        journey.engine.stored(&journey.instance).map(|s| s.rev)
    );
    assert!(
        Engine::default()
            .open(&journey.instance, bundle, saved)
            .is_ok()
    );
    journey.surfaces.close();
}
