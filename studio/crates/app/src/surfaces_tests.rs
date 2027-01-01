use std::cell::RefCell;
use std::os::unix::fs::symlink;
use std::process::Command;

use async_channel::{Receiver, unbounded};
use gpui::TestAppContext;
use serde_json::json;
use studio_ui::surface::ir::Kind;
use studio_ui::surface::runtime::{Effect, Engine};
use studio_ui::surface::{Answer, Handler, Scope, Snapshot, Trigger};
use studio_ui::{Draft, Port as _};

use super::disk::Step;
use super::disk::faults::{Fault, HELD, Shared, shared, with};
use super::flows::RUNNER_LINE;
use super::*;
use crate::Page;
use crate::host::Program;
use crate::live::Live;
use crate::testing::{Folder, mode, until};
use crate::voice::Limits;

/// How long a test waits for another thread or the real runner. Only a failure takes this long, and
/// the schedules keep every core busy meanwhile.
const PATIENCE: Duration = Duration::from_secs(60);

/// Where this version keeps the state of an instance.
fn state_file(folder: &Folder, instance: &str) -> PathBuf {
    folder
        .0
        .join("app/surfaces/state")
        .join(owner(instance).unwrap())
        .join(format!("{}.json", digest(instance)))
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
    let path = state_file(&folder, instance);
    assert_eq!(mode(path.parent().unwrap()), 0o700);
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
    let written = stand_in(&mut surfaces);
    surfaces.flows.stand_in("e1", "", "");
    surfaces.flows.stand_in("e2", "", "");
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

    // A success whose patch is missing would leave only the optimistic steps, so it is a failure.
    surfaces.flows.stand_in("e5", "", "");
    let damaged = surfaces.handle(line(json!({ "t": "done", "execution": "e5", "ok": true })));
    assert!(
        matches!(damaged.as_slice(), [Event::Surface(Reply::Settled { ok: false, reason: Some(r), .. })] if *r == format!("The flow's result was damaged. {UNAPPLIED}"))
    );

    // Lines and the end of an earlier runner say nothing about the current one.
    surfaces.flows.stand_in("e4", "", "");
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
    assert!(surfaces.flows.executions() == ["e4"] && surfaces.runner.is_some());
    surfaces.flows.end_all();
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
        surfaces.flows.is_empty(),
        "a refused call is not resent later"
    );
}

#[test]
fn a_runner_that_ends_resends_open_calls_or_settles_them() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    surfaces.flows.stand_in("e1", "", "");
    let generation = surfaces.generation;
    let events = surfaces.handle(Inbound::Ended { generation });
    assert!(matches!(events.first(), Some(Event::Surface(Reply::Lost))));
    // A command that the person approved may have run before the runner stopped, and the reason says so.
    let why = format!("The layout runner stopped. {UNAPPLIED}");
    assert!(events.iter().any(|e| matches!(e, Event::Surface(Reply::Settled { execution, ok: false, reason: Some(r), .. }) if execution == "e1" && *r == why)));
    assert!(surfaces.flows.is_empty());
}

fn board_call(seq: u64) -> (String, Stored, Call) {
    board_call_in("repo:orchard", seq)
}

fn board_call_in(place: &str, seq: u64) -> (String, Stored, Call) {
    let instance = format!("release-board@{place}");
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

/// The next answer of the disk to a call, skipping the rest.
fn next_reserved(messages: &Receiver<Message>) -> Inbound {
    let end = Instant::now() + PATIENCE;
    loop {
        match messages.try_recv() {
            Ok(Message::Surface(inbound @ Inbound::Reserved { .. })) => return inbound,
            Ok(_) => {}
            Err(_) => {
                assert!(Instant::now() < end, "the disk never answered a call");
                thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

/// Why this call, which the disk answered next, never started. The page hears it once.
fn never_started(surfaces: &mut Surfaces, messages: &Receiver<Message>, call: &Call) -> String {
    let events = surfaces.handle(next_reserved(messages));
    let [
        Event::Surface(Reply::Settled {
            execution,
            ok: false,
            patch,
            reason: Some(why),
        }),
    ] = events.as_slice()
    else {
        panic!("the call did not end as failed")
    };
    assert!(*execution == call.execution && patch.is_empty());
    why.clone()
}

/// Puts runners without a process behind the app. The input of each one that starts arrives here.
fn runners(surfaces: &mut Surfaces) -> mpsc::Receiver<mpsc::Receiver<String>> {
    let (starts, started) = mpsc::channel();
    let launch: Launch = Box::new(move |_, _, _| {
        let (writer, lines) = mpsc::channel();
        starts.send(lines).map_err(|_| "No test reads this.")?;
        Ok(Runner {
            child: None,
            writer,
            waits: None,
        })
    });
    surfaces.launch = launch;
    started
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
        surfaces.request(Request::Call(call.clone())).unwrap();
        let why = never_started(&mut surfaces, &messages, &call);
        assert!(why.contains("could not be saved"), "{why}");
        assert!(surfaces.flows.is_empty(), "nothing was sent");
        assert!(surfaces.runner.is_none(), "no runner started for it");
        let (reopened, _) = open(&folder);
        assert!(
            reopened.state(&instance).is_none(),
            "after a crash the id was never used, so using it again is safe"
        );
    }
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();

    // Writable again: the sequence reaches the disk before the call goes on. This app has no runner.
    surfaces.request(Request::Call(call.clone())).unwrap();
    let why = never_started(&mut surfaces, &messages, &call);
    assert!(why.contains("host program"), "{why}");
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
    assert!(surfaces.flows.is_empty() && surfaces.runner.is_none());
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
        .insert(call.instance.clone(), Arc::new(board_call(1).1));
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
    surfaces.runner = Some(Runner {
        child: Some(child),
        writer,
        waits: None,
    });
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
    surfaces.flows.stand_in("e1", "", "");
    let answer = Request::Answer {
        execution: "e1".into(),
        step: "tests".into(),
        answer: Answer::Ran {
            exit: 0,
            log: "Terminal 2 · exit 0 · 1.0 s".into(),
        },
    };
    let ask = json!({ "t": "ask", "execution": "e1", "step": "tests", "title": "Run", "command": ["bun", "test"] });
    surfaces.request(answer.clone()).unwrap();
    assert!(
        written.try_recv().is_err(),
        "an answer to a question that nobody asked approves nothing"
    );
    let generation = surfaces.generation;
    let asked = surfaces.handle(Inbound::Line {
        generation,
        line: ask.to_string(),
    });
    assert!(matches!(
        asked.as_slice(),
        [Event::Surface(Reply::Ask { .. })]
    ));
    surfaces.request(answer).unwrap();
    let sent: Value = serde_json::from_str(&written.try_recv().unwrap()).unwrap();
    assert_eq!(
        (sent["approved"].as_bool(), sent["exit"].as_i64()),
        (Some(true), Some(0))
    );

    // The runner stopped before it read the answer. The next one asks again, and the same answer
    // goes back without a second sheet, so the command never runs twice.
    let written = stand_in(&mut surfaces);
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
        surfaces.flows.is_empty(),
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

    let end = Instant::now() + PATIENCE;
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
    surfaces.flows.stand_in(execution, surface, hash);
}

/// The next `Drained` message, skipping news of saves.
fn next_drained(messages: &Receiver<Message>) -> Inbound {
    let end = Instant::now() + PATIENCE;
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
    let end = Instant::now() + PATIENCE;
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
    let state = folder.0.join("app/surfaces/state/mini");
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

/// A host whose runner is the real one of this checkout.
fn real_host(folder: &Folder) -> Host {
    let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../host/src/main.ts");
    let program = Program {
        bun: bun(),
        entry: entry.canonicalize().unwrap(),
    };
    Host {
        program: Some(program),
        ..host(folder)
    }
}

fn install_board() -> Request {
    Request::Install {
        source: Source::Example("release-board".into()),
        hash: canonical_hash(&example_files("release-board")),
        develop: false,
    }
}

/// A click on Test checkout on its card, wherever it is, with the payload that the board sends.
fn board_click(bundle: &Bundle, state: &Value) -> (Trigger, Value) {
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
    let Some(Ok(view)) = bundle.views.get("board") else {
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
    let event = json!({ "item": lanes[lane]["cards"][index], "lane": lane, "index": index, "laneId": lanes[lane]["id"] });
    (trigger, event)
}

impl Journey {
    fn open(folder: &Folder) -> Self {
        let (inbox, messages) = unbounded();
        let app = folder.0.join("app/surfaces");
        let mut surfaces = Surfaces::open(app, real_host(folder), inbox).unwrap();
        surfaces.request(install_board()).unwrap();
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
        let end = Instant::now() + PATIENCE;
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
                Err(_) if Instant::now() < end => thread::sleep(Duration::from_millis(5)),
                Err(_) => {
                    let said = fs::read_to_string(&self.log).unwrap_or_default();
                    panic!(
                        "waited too long for {what} after {:?}\n{said}",
                        self.replies
                    );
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

    /// A click on Test checkout.
    fn run_checks(&mut self) -> Call {
        let (trigger, event) = board_click(&self.bundle, self.state());
        let steps = surface::steps_for(
            &self.bundle,
            &trigger,
            &BTreeSet::from(["board".to_owned()]),
        )
        .unwrap();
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
        .and_then(|runner| runner.child.as_mut())
        .unwrap()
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

/// An app on a disk whose steps can fail. Its saver has no thread, so the test takes each step.
fn on_a_failing_disk(folder: &Folder, plan: &Shared) -> (Surfaces, Saver, Receiver<Message>) {
    let (inbox, messages) = unbounded();
    let disk = Disk {
        plan: Some(plan.clone()),
    };
    let launch: Launch = Box::new(process::start);
    let app = folder.0.join("app/surfaces");
    let (surfaces, saver) = Surfaces::parts(app, host(folder), inbox, disk, launch).unwrap();
    (surfaces, saver, messages)
}

/// Writes a draft and asks to install it.
fn install_draft(folder: &Folder, name: &str, files: &Files, develop: bool) -> Request {
    draft(folder, name, files);
    Request::Install {
        source: Source::Draft {
            repo: "orchard".into(),
            name: name.into(),
        },
        hash: canonical_hash(files),
        develop,
    }
}

fn mini_state(rev: u64, n: u64) -> Request {
    Request::Save {
        instance: "mini@global".into(),
        stored: Stored {
            surface: "mini".into(),
            schema_version: 1,
            rev,
            seq: 1,
            value: json!({ "n": n }),
        },
    }
}

fn said(events: &[Event<studio_link::Ticket>], words: &str) -> bool {
    events
        .iter()
        .any(|e| matches!(e, Event::Surface(Reply::Notice(n)) if n.contains(words)))
}

#[test]
fn a_damaged_state_stops_only_its_own_layout_and_is_never_lost() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let tic = example_files("tic-tac-toe");
    let v1 = mini(MINI);
    for request in [
        install_draft(&folder, "mini", &v1, false),
        install_draft(&folder, "tic", &tic, false),
        mini_state(1, 3),
        Request::Save {
            instance: "tic-tac-toe@global".into(),
            stored: stored(4, json!({ "cells": [] })),
        },
    ] {
        surfaces.request(request).unwrap();
    }
    surfaces.close();
    let damaged = state_file(&folder, "tic-tac-toe@global");
    fs::write(&damaged, b"{ not json").unwrap();
    // An earlier version kept every state in one folder, where this name tells nothing.
    let stray = folder
        .0
        .join("app/surfaces/state")
        .join(format!("{}.json", "ab".repeat(32)));
    fs::write(&stray, [0u8; 32]).unwrap();

    let (mut surfaces, messages) = open(&folder);
    let v2 = mini(&MINI.replace("\"1.0.0\"", "\"2.0.0\""));
    let events = surfaces
        .request(install_draft(&folder, "mini", &v2, false))
        .expect("the damage belongs to another layout");
    assert!(said(&events, "Installed Mini 2.0.0"));
    assert!(
        said(&events, "1 damaged state file "),
        "nothing is skipped in silence"
    );

    let mut newer = tic.clone();
    let manifest = String::from_utf8(newer["surface.json"].clone()).unwrap();
    newer.insert(
        "surface.json".into(),
        manifest.replace("\"1.0.0\"", "\"1.0.1\"").into_bytes(),
    );
    let update = install_draft(&folder, "tic", &newer, false);
    let refused = surfaces.request(update.clone()).err().unwrap();
    assert!(refused.contains("is damaged"), "{refused}");

    // The layout starts again past every sequence that the lost state can have counted, so no
    // execution id of an earlier flow comes back.
    let fresh = surfaces.state("tic-tac-toe@global").unwrap();
    let manifest = &surfaces
        .catalog()
        .get("tic-tac-toe")
        .unwrap()
        .bundle
        .manifest
        .initial
        .clone();
    assert_eq!((fresh.rev, &fresh.value), (0, manifest));
    assert!(fresh.seq > 1_600_000_000_000);

    // The person removes the layout and installs it again. The damaged file stays beside its place.
    surfaces
        .request(Request::Remove {
            id: "tic-tac-toe".into(),
        })
        .unwrap();
    surfaces.request(update).unwrap();
    let kept = damaged.with_extension("damaged-1.json");
    assert_eq!(fs::read(&kept).unwrap(), b"{ not json");
    let again = surfaces.state("tic-tac-toe@global").unwrap();
    assert!(again.seq >= fresh.seq, "the kept file still says so");
    let next = Stored { rev: 1, ..again };
    surfaces
        .request(Request::Save {
            instance: "tic-tac-toe@global".into(),
            stored: next.clone(),
        })
        .unwrap();
    assert_eq!(next_saved(&messages, 1), Ok(()));
    let (reopened, _) = open(&folder);
    assert_eq!(reopened.state("tic-tac-toe@global"), Some(next));
    assert!(kept.is_file() && stray.is_file());
}

#[test]
fn a_state_or_list_of_a_newer_studio_is_never_written_over() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    surfaces
        .request(install_draft(&folder, "mini", &mini(MINI), false))
        .unwrap();
    surfaces.close();
    let state = state_file(&folder, "mini@global");
    fs::create_dir_all(state.parent().unwrap()).unwrap();
    let newer = b"{\"version\":2,\"instance\":\"mini@global\",\"values\":[]}";
    fs::write(&state, newer).unwrap();

    let (mut surfaces, messages) = open(&folder);
    assert!(surfaces.state("mini@global").is_none());
    surfaces.request(mini_state(1, 3)).unwrap();
    let why = next_saved(&messages, 1).unwrap_err();
    assert!(why.contains("newer version of Studio"), "{why}");
    let v2 = mini(&MINI.replace("\"1.0.0\"", "\"2.0.0\""));
    let refused = surfaces
        .request(install_draft(&folder, "mini", &v2, false))
        .err()
        .unwrap();
    assert!(refused.contains("newer version of Studio"), "{refused}");
    surfaces
        .request(Request::Remove { id: "mini".into() })
        .unwrap();
    surfaces.close();
    assert_eq!(fs::read(&state).unwrap(), newer);

    // The list of a newer Studio approves nothing here, and nothing here changes it.
    let lock = folder.0.join("app/surfaces/lock.json");
    let list = b"{\"version\":3,\"layouts\":[]}";
    fs::write(&lock, list).unwrap();
    let (mut surfaces, _) = open(&folder);
    assert_eq!(surfaces.catalog().problems[0].0, "Installed layouts");
    let tic = install_draft(&folder, "tic", &example_files("tic-tac-toe"), false);
    assert!(surfaces.request(tic).is_err());
    surfaces.close();
    assert_eq!(fs::read(&lock).unwrap(), list);
}

#[test]
fn a_damaged_list_keeps_its_copy_and_every_bundle_that_it_named() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    for (name, files) in [("mini", mini(MINI)), ("tic", example_files("tic-tac-toe"))] {
        surfaces
            .request(install_draft(&folder, name, &files, false))
            .unwrap();
    }
    surfaces.close();
    let lock = folder.0.join("app/surfaces/lock.json");
    let whole = fs::read(&lock).unwrap();
    let cut = &whole[..whole.len() - 4];
    fs::write(&lock, cut).unwrap();

    let (mut surfaces, _) = open(&folder);
    let catalog = surfaces.catalog();
    assert!(
        catalog.listings.is_empty(),
        "a damaged list approves nothing"
    );
    assert_eq!(catalog.problems[0].0, "Installed layouts");
    assert_eq!(fs::read(&lock).unwrap(), cut, "reading changes nothing");
    let gauge = install_draft(&folder, "gauge", &example_files("focus-gauge"), false);
    surfaces.request(gauge).unwrap();
    let catalog = surfaces.catalog();
    assert!(catalog.problems.is_empty() && catalog.listings.len() == 1);
    let kept = folder.0.join("app/surfaces/lock.damaged-1.json");
    assert_eq!(fs::read(kept).unwrap(), cut);
    assert_eq!(installed_folders(&folder), 3);
}

/// Version 2 replaces version 1, directly or because the app quits while it waits for a flow. One
/// step of it fails, or the app or the Mac ends there. The next start finds one whole version, and
/// that version opens the state on disk.
#[test]
fn a_fault_at_any_step_of_an_update_or_a_quit_leaves_one_whole_version() {
    let v1 = mini(MINI);
    let whole = "{ \"type\": \"object\", \"properties\": { \"n\": { \"type\": \"integer\" } } }";
    let v2 = MINI
        .replace("\"1.0.0\"", "\"2.0.0\"")
        .replace("{ \"type\": \"object\" }", whole);
    let v2 = mini(&v2);
    for quits in [false, true] {
        for fault in [Fault::Fail, Fault::Crash] {
            let mut versions = BTreeSet::new();
            for at in 0.. {
                let case = format!("quits {quits}, {fault:?} at {at}");
                let folder = Folder::new();
                let plan = shared(true);
                let (mut surfaces, _saver, _messages) = on_a_failing_disk(&folder, &plan);
                surfaces
                    .request(install_draft(&folder, "mini", &v1, false))
                    .unwrap();
                // Only this window holds the newest state, as after a click right before.
                surfaces.request(mini_state(1, 4)).unwrap();
                let update = install_draft(&folder, "mini-two", &v2, false);
                if quits {
                    running(&mut surfaces, "e1", "mini", &canonical_hash(&v1));
                    let waits = surfaces.request(update.clone()).unwrap();
                    assert!(said(&waits, "installs when"));
                }
                with(&plan, |p| p.next = Some((at, fault)));
                let told = if quits {
                    surfaces.close();
                    None
                } else {
                    Some(surfaces.request(update).is_ok())
                };
                let reached = with(&plan, |p| p.next.take().is_none());
                drop(surfaces);

                let (reopened, _) = open(&folder);
                let catalog = reopened.catalog();
                assert!(
                    catalog.problems.is_empty(),
                    "{case}: {:?}",
                    catalog.problems
                );
                assert_eq!(catalog.listings.len(), 1, "{case}");
                let bundle = catalog.listings[0].bundle.clone();
                let version = bundle.manifest.version.clone();
                if let Some(told) = told {
                    let expected = if told { "2.0.0" } else { "1.0.0" };
                    assert_eq!(version, expected, "{case}: what was said is what happened");
                }
                let saved = reopened.state("mini@global");
                if version == "2.0.0" {
                    let rev = saved.as_ref().map(|s| s.rev);
                    assert_eq!(rev, Some(1), "{case}: its state was on disk first");
                }
                Engine::default()
                    .open("mini@global", bundle, saved)
                    .unwrap_or_else(|why| panic!("{case}: {why}"));
                versions.insert(version);
                if !reached {
                    break;
                }
            }
            assert!(versions.contains("2.0.0"), "the last round had no fault");
        }
    }
}

#[test]
fn quitting_saves_what_could_not_be_saved_before() {
    let folder = Folder::new();
    let plan = shared(true);
    let (mut surfaces, saver, messages) = on_a_failing_disk(&folder, &plan);
    with(&plan, |p| p.next = Some((0, Fault::Fail)));
    surfaces.request(mini_state(3, 7)).unwrap();
    saver.write(saver.jobs.try_recv().unwrap());
    assert!(next_saved(&messages, 3).is_err());
    surfaces.close();
    let (reopened, _) = open(&folder);
    assert_eq!(reopened.state("mini@global").unwrap().rev, 3);
}

/// The saver replaced the state file, but the folder's flush failed, and the call comes right after it
/// with the same sequence. The file is there, and the runner still gets nothing until a flush works.
#[test]
fn a_call_never_trusts_a_save_whose_flush_failed() {
    let folder = Folder::new();
    let plan = shared(true);
    let (mut surfaces, saver, messages) = on_a_failing_disk(&folder, &plan);
    let (instance, stored, call) = board_call(1);
    surfaces
        .request(Request::Save {
            instance: instance.clone(),
            stored,
        })
        .unwrap();
    // The first save makes and flushes the layout's folder, writes, flushes, renames and flushes again.
    with(&plan, |p| p.next = Some((5, Fault::Fail)));
    saver.write(saver.jobs.try_recv().unwrap());
    assert!(next_saved(&messages, 0).is_err());
    assert!(state_file(&folder, &instance).is_file());

    with(&plan, |p| p.next = Some((0, Fault::Fail)));
    surfaces.request(Request::Call(call.clone())).unwrap();
    saver.write(saver.jobs.try_recv().unwrap());
    let why = never_started(&mut surfaces, &messages, &call);
    assert!(why.contains("could not be saved"), "{why}");
    assert!(surfaces.flows.is_empty() && surfaces.runner.is_none());

    // The flush works again, so the call goes on to the runner, which this app does not have.
    surfaces.request(Request::Call(call.clone())).unwrap();
    saver.write(saver.jobs.try_recv().unwrap());
    let why = never_started(&mut surfaces, &messages, &call);
    assert!(why.contains("host program"), "{why}");
    assert_eq!(surfaces.saved.newest(&instance), Some((0, 1)));
}

/// While a call waits for the disk, the runner dies, another one starts, the app gives its runner up or
/// it quits. The call starts once after its save, or it ends once and never starts.
#[test]
fn a_call_that_waits_for_the_disk_starts_once_or_ends_once() {
    let folder = Folder::new();
    let plan = shared(true);
    let (mut surfaces, saver, messages) = on_a_failing_disk(&folder, &plan);
    let started = runners(&mut surfaces);
    let click = |surfaces: &mut Surfaces, place: &str, seq: u64| -> Call {
        let (instance, stored, call) = board_call_in(place, seq);
        surfaces
            .request(Request::Save { instance, stored })
            .unwrap();
        surfaces.request(Request::Call(call.clone())).unwrap();
        call
    };
    let disk = || saver.write(saver.jobs.try_recv().unwrap());
    let read = |line: String| -> Value { serde_json::from_str(&line).unwrap() };

    // No runner hears of it, a new version waits for it, and a runner that ends concerns others.
    let first = click(&mut surfaces, "repo:orchard", 1);
    assert!(surfaces.runner.is_none() && started.try_recv().is_err());
    assert!(surfaces.flows.busy("release-board", "another version"));
    let generation = surfaces.generation;
    assert!(surfaces.handle(Inbound::Ended { generation }).is_empty());
    assert!(started.try_recv().is_err());
    disk();
    assert_eq!(surfaces.saved.newest(&first.instance), Some((0, 1)));
    assert!(surfaces.handle(next_reserved(&messages)).is_empty());
    let lines = started.try_recv().expect("its runner starts now");
    let sent = read(lines.try_recv().unwrap());
    assert_eq!(sent["execution"], json!(first.execution));
    assert_eq!(sent["workspace"], json!(folder.0.join("orchard")));
    assert!(lines.try_recv().is_err());

    // The next runner gets only the call that the disk answered. The other one follows its save.
    let second = click(&mut surfaces, "global", 1);
    let generation = surfaces.generation;
    let events = surfaces.handle(Inbound::Ended { generation });
    assert!(matches!(
        events.as_slice(),
        [Event::Surface(Reply::Lost), Event::Surface(Reply::Resent)]
    ));
    let lines = started.try_recv().expect("another runner");
    assert_eq!(read(lines.try_recv().unwrap()), sent);
    assert!(lines.try_recv().is_err());
    disk();
    assert!(surfaces.handle(next_reserved(&messages)).is_empty());
    let sent = read(lines.try_recv().unwrap());
    assert_eq!(sent["execution"], json!(second.execution));

    // The app gives the runner up. Every flow ends once, and the late save starts nothing.
    let third = click(&mut surfaces, "home", 1);
    surfaces.runner.as_mut().unwrap().waits = Some(mpsc::channel().0);
    let generation = surfaces.generation;
    let events = surfaces.handle(Inbound::Silent { generation });
    for call in [&first, &second, &third] {
        let ends = events.iter().filter(|e| matches!(e, Event::Surface(Reply::Settled { execution, ok: false, .. }) if *execution == call.execution));
        assert_eq!(ends.count(), 1);
    }
    disk();
    assert!(surfaces.handle(next_reserved(&messages)).is_empty());
    assert!(surfaces.flows.is_empty() && surfaces.runner.is_none());

    // So does a quit. The sequence is on disk all the same, so the next start never uses it again.
    let fourth = click(&mut surfaces, "home", 2);
    surfaces.close();
    disk();
    assert!(surfaces.handle(next_reserved(&messages)).is_empty());
    assert!(surfaces.flows.is_empty() && surfaces.runner.is_none());
    assert!(started.try_recv().is_err(), "no runner started for them");
    let (reopened, _) = open(&folder);
    assert_eq!(reopened.state(&fourth.instance).unwrap().seq, 2);
}

/// Installs a layout and uses it wherever no task is open.
fn use_at_home(surfaces: &mut Surfaces, install: Request, id: &str) {
    surfaces.request(install).unwrap();
    surfaces
        .request(Request::Default {
            scope: Scope::Home,
            surface: Some(id.into()),
        })
        .unwrap();
}

/// What the window shows now.
fn shown(page: Page, cx: &mut TestAppContext) -> Snapshot {
    page.update(cx, |page, w, _| {
        w.refresh();
        page.surface_snapshot()
    })
    .unwrap()
}

/// Opens the real window on the real port and waits until it shows this layout. With an inbox the
/// app's own loop carries the news to the page. Without one the test does.
fn window(
    cx: &mut TestAppContext,
    port: &Rc<RefCell<Live>>,
    inbox: Option<Receiver<Message>>,
    layout: &str,
) -> Page {
    cx.update(|cx| {
        let opening = studio_ui::window::open(cx, port.clone());
        match inbox {
            Some(inbox) => crate::run_draft_window(cx, port.clone(), inbox, opening).detach(),
            None => opening.detach(),
        }
    });
    cx.run_until_parked();
    let page = Page::new(cx.windows()[0].window_id());
    until("the window shows the layout", || {
        cx.run_until_parked();
        shown(page, cx).id == layout
    });
    page
}

/// Runs the page's own handler of a click, and returns how long it kept the window's thread.
fn press(page: Page, cx: &mut TestAppContext, trigger: Trigger, event: Value) -> Duration {
    page.update(cx, |page, w, cx| {
        let begun = Instant::now();
        page.surface_dispatch(trigger, event, w, cx);
        begun.elapsed()
    })
    .unwrap()
}

/// Clicks in the real window while the disk does not answer, and then while it fails. Only the runner's
/// process is a stand-in, whose input is read here.
#[gpui::test]
fn a_click_never_waits_for_the_disk_and_its_flow_always_does(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let folder = Folder::new();
    let app = folder.0.join("app");
    let (mut live, inbox) = Live::open(host(&folder), app.clone(), None, Limits::HELPER).unwrap();
    live.set_reader(None);
    let plan = shared(true);
    let disk = Disk {
        plan: Some(plan.clone()),
    };
    let launch: Launch = Box::new(process::start);
    let news = live.surfaces_mut().inbox.clone();
    let (mut surfaces, saver) = Surfaces::parts(
        app.join("surfaces"),
        host(&folder),
        news.clone(),
        disk,
        launch,
    )
    .unwrap();
    surfaces.saver_thread = Some(thread::spawn(move || saver.run()));
    let [work, ..] = schedule::versions();
    let install = install_draft(&folder, "work", &work, false);
    use_at_home(&mut surfaces, install, "work");
    let written = stand_in(&mut surfaces);
    let generation = surfaces.generation;
    *live.surfaces_mut() = surfaces;
    let port = Rc::new(RefCell::new(live));
    let page = window(cx, &port, Some(inbox), "work");

    let command = |id: &str| Trigger::Command { id: id.into() };
    let on_disk = || {
        States::new(app.join("surfaces/state"), Disk::default())
            .newest("work@home")
            .map(|(_, seq)| seq)
    };
    let next_call = |cx: &mut TestAppContext| -> Value {
        let mut line = None;
        until("the runner gets the call", || {
            cx.run_until_parked();
            line = written.try_recv().ok();
            line.is_some()
        });
        serde_json::from_str(&line.unwrap()).unwrap()
    };

    // The disk has the state of the click and does not say that it is safe. The click is over anyway,
    // and the window goes on: it shows the flow, and another action waits behind it.
    with(&plan, |p| {
        p.steps.clear();
        p.held = true;
    });
    let clicked = press(page, cx, command("go"), json!({}));
    assert!(clicked < HELD, "the click waited for the disk");
    until("the save is on its way", || {
        with(&plan, |p| p.steps.contains(&Step::Write))
    });
    press(page, cx, command("bump"), json!({}));
    thread::sleep(Duration::from_millis(250));
    cx.run_until_parked();
    let now = shown(page, cx);
    assert_eq!((now.running, now.state["started"].as_f64()), (1, Some(1.)));
    assert!(
        written.try_recv().is_err() && on_disk().is_none(),
        "the runner hears of no call whose sequence is not safe"
    );
    let flushed = with(&plan, |p| p.steps.contains(&Step::Flush));
    assert!(!flushed, "the disk was still silent");

    // The disk answers. Only now does the call go on, and its sequence is there.
    with(&plan, |p| p.held = false);
    let first = next_call(cx);
    assert_eq!(on_disk(), first["seq"].as_u64());
    let done = json!({ "t": "done", "execution": first["execution"], "ok": true, "patch": [] })
        .to_string();
    news.try_send(Message::Surface(Inbound::Line {
        generation,
        line: done,
    }))
    .unwrap();
    until("the flow ends and the action behind it runs", || {
        cx.run_until_parked();
        let now = shown(page, cx);
        now.running == 0 && now.state["n"].as_f64() == Some(1.)
    });
    until("the newest state is on disk", || {
        let mut live = port.borrow_mut();
        let surfaces = live.surfaces_mut();
        let newest = &surfaces.states["work@home"];
        surfaces.saved.holds("work@home", (newest.rev, newest.seq))
    });

    // The disk refuses the next one. The save before it is held, so the state and the call of the click
    // wait behind it together and share one outcome, however the threads run.
    with(&plan, |p| {
        p.steps.clear();
        p.held = true;
    });
    press(page, cx, command("bump"), json!({}));
    until("the save before it is on its way", || {
        with(&plan, |p| p.steps.contains(&Step::Write))
    });
    press(page, cx, command("go"), json!({}));
    assert_eq!(shown(page, cx).running, 1);
    // The held save still flushes, renames and flushes its folder. The write after it fails.
    with(&plan, |p| {
        p.next = Some((3, Fault::Fail));
        p.held = false;
    });

    // The flow ends, its change goes back, and no runner hears of it.
    until("the flow ends", || {
        cx.run_until_parked();
        shown(page, cx).running == 0
    });
    let now = shown(page, cx);
    assert_eq!(
        now.notice.as_deref(),
        Some("Work: The state could not be saved on this Mac.")
    );
    assert_eq!(now.state["started"].as_f64(), Some(1.));
    assert!(with(&plan, |p| p.next.is_none()), "the disk did fail");
    assert!(written.try_recv().is_err());
    assert!(port.borrow_mut().surfaces_mut().flows.is_empty());

    // The click after it is a new flow with an id of its own.
    press(page, cx, command("go"), json!({}));
    let second = next_call(cx);
    assert_ne!(second["execution"], first["execution"]);
    assert_eq!(on_disk(), second["seq"].as_u64());

    port.borrow_mut().surfaces_mut().runner = None;
    port.borrow_mut().close();
    page.update(cx, |_, w, _| w.remove_window()).unwrap();
    cx.run_until_parked();
}

/// The person chose Install and develop while a flow ran. Quitting installs what they reviewed as
/// an ordinary layout. Stop developing first drops it, and the version in use stays.
#[test]
fn a_version_to_develop_that_waits_ends_as_the_person_last_chose() {
    for stops in [false, true] {
        let folder = Folder::new();
        let (mut surfaces, _) = open(&folder);
        let v1 = mini(MINI);
        surfaces
            .request(install_draft(&folder, "mini", &v1, false))
            .unwrap();
        running(&mut surfaces, "e1", "mini", &canonical_hash(&v1));
        let v2 = mini(&MINI.replace("\"1.0.0\"", "\"2.0.0\""));
        let waits = surfaces
            .request(install_draft(&folder, "mini-two", &v2, true))
            .unwrap();
        assert!(said(&waits, "installs when") && surfaces.develop.is_none());
        if stops {
            surfaces.request(Request::StopDeveloping).unwrap();
            assert!(surfaces.staged.is_empty());
        }
        surfaces.close();
        let (reopened, _) = open(&folder);
        let catalog = reopened.catalog();
        let listing = &catalog.listings[0];
        let expected = if stops { "1.0.0" } else { "2.0.0" };
        assert_eq!(
            (listing.bundle.manifest.version.as_str(), listing.origin),
            (expected, Origin::Installed)
        );
        assert!(catalog.developing.is_none());
        let lock = fs::read_to_string(folder.0.join("app/surfaces/lock.json")).unwrap();
        assert!(!lock.contains("\"develop\": true"), "{lock}");
    }
}

#[test]
fn a_runner_that_never_gets_ready_ends_its_flows_and_a_ready_one_keeps_them() {
    let folder = Folder::new();
    let (mut surfaces, _) = open(&folder);
    let generation = surfaces.generation;
    for ready in [true, false] {
        let _written = stand_in(&mut surfaces);
        surfaces.runner.as_mut().unwrap().waits = Some(mpsc::channel().0);
        surfaces.flows.stand_in("e1", "mini", "h");
        if ready {
            let line = json!({ "t": "ready" }).to_string();
            surfaces.handle(Inbound::Line { generation, line });
        }
        let late = Inbound::Silent {
            generation: generation + 1,
        };
        assert!(surfaces.handle(late).is_empty());
        let events = surfaces.handle(Inbound::Silent { generation });
        if ready {
            assert!(events.is_empty() && surfaces.flows.executions() == ["e1"]);
            continue;
        }
        assert!(
            matches!(events.first(), Some(Event::Surface(Reply::Settled { ok: false, reason: Some(r), .. })) if *r == format!("The layout runner did not start in time. {UNAPPLIED}"))
        );
        assert!(surfaces.flows.is_empty() && surfaces.runner.is_none());
    }
}

/// The app is killed while a command waits for the person. The next start knows the sequence that
/// was used, resumes nothing and asks nothing, and a new click is a new flow.
#[test]
fn an_app_that_was_killed_resumes_no_flow_and_reuses_no_id() {
    let folder = Folder::new();
    let mut journey = Journey::open(&folder);
    let first = journey.run_checks();
    journey.question(&first);
    // A killed app closes nothing and writes nothing more. Its runner sees the end of its input.
    let runner = journey.surfaces.runner.take().unwrap();
    runner.finish();
    journey.surfaces.flows.end_all();
    drop(journey);

    let mut journey = Journey::open(&folder);
    let saved = journey.surfaces.state(&journey.instance).unwrap();
    assert_eq!((saved.rev, saved.seq), (0, first.seq));
    assert!(journey.surfaces.flows.is_empty() && journey.surfaces.runner.is_none());
    let bundle = journey.bundle.clone();
    journey.engine = Engine::default();
    journey
        .engine
        .open(&journey.instance, bundle, Some(saved))
        .unwrap();
    let second = journey.run_checks();
    assert_ne!(second.execution, first.execution);
    let step = journey.question(&second);
    journey.answer(&second, step, Answer::Denied("No.".into()));
    assert_eq!(journey.outcome(&second), (false, Some("No.".to_owned())));
    journey.surfaces.close();
}

/// Someone deletes the saved state but not the runner's store, so an old execution id comes back.
/// The runner refuses it. It neither answers with the end of the old flow nor asks for a command, and
/// the click after it works.
#[test]
fn an_id_that_comes_back_after_its_state_was_deleted_is_refused_once() {
    let folder = Folder::new();
    let mut journey = Journey::open(&folder);
    let old = journey.run_checks();
    let step = journey.question(&old);
    let ran = Answer::Ran {
        exit: 0,
        log: "Terminal 1 · exit 0".into(),
    };
    journey.answer(&old, step, ran);
    assert_eq!(journey.outcome(&old), (true, None));
    journey.surfaces.close();
    fs::remove_file(state_file(&folder, &journey.instance)).unwrap();
    drop(journey);

    let mut journey = Journey::open(&folder);
    assert!(journey.surfaces.state(&journey.instance).is_none());
    let again = journey.run_checks();
    assert_eq!(again.execution, old.execution, "the same id comes back");
    let (ok, why) = journey.outcome(&again);
    assert!(!ok, "the old success never answers: {why:?}");
    let asked = |journey: &Journey| {
        journey
            .replies
            .iter()
            .any(|r| matches!(r, Reply::Ask { .. }))
    };
    assert!(!asked(&journey));
    let next = journey.run_checks();
    assert_ne!(next.execution, old.execution);
    let step = journey.question(&next);
    journey.answer(&next, step, Answer::Denied("No.".into()));
    assert_eq!(journey.outcome(&next), (false, Some("No.".to_owned())));
    journey.surfaces.close();
}

#[test]
fn a_runner_process_ends_with_its_input() {
    let folder = Folder::new();
    let mut journey = Journey::open(&folder);
    let call = journey.run_checks();
    journey.question(&call);
    let mut runner = journey.surfaces.runner.take().unwrap();
    // The app is gone, so the other end of the runner's input is too.
    runner.writer = mpsc::channel().0;
    until("the runner ends by itself", || {
        let child = runner.child.as_mut().unwrap();
        matches!(child.try_wait(), Ok(Some(_)))
    });
}

/// The app starts the runner with one fixed command line and environment. Bun's compiler is off in
/// it, and nothing else of the app's own environment arrives.
#[test]
fn the_runner_starts_with_fixed_settings_and_nothing_else_of_the_app() {
    let folder = Folder::new();
    let look = r#"printf '%s\n' "$@" > args
pwd > cwd
env > env
echo '{"t":"ready"}'
cat > /dev/null"#;
    let host = Host {
        program: Some(Program {
            bun: folder.program("bun", look),
            entry: "/Studio App/main.js".into(),
        }),
        ..host(&folder)
    };
    let (inbox, messages) = unbounded();
    let runner = process::start(&host, 1, &inbox).unwrap();
    // The stand-in says this after it wrote its files.
    let Ok(Message::Surface(Inbound::Line { line, .. })) = messages.recv_blocking() else {
        panic!("the stand-in never got ready")
    };
    assert_eq!(line, "{\"t\":\"ready\"}\n");
    runner.finish();

    let read = |name: &str| fs::read_to_string(folder.0.join(name)).unwrap();
    let home = folder.0.to_str().unwrap();
    assert_eq!(
        read("args").lines().collect::<Vec<_>>(),
        [
            "--no-install",
            "--no-env-file",
            "/Studio App/main.js",
            "surfaces",
            "--home",
            home
        ]
    );
    assert_eq!(read("cwd").trim_end(), home);
    // Cargo gives its variables to this test, so one that slips through shows here.
    let passed = ["PATH", "HOME", "TMPDIR", "LANG"];
    // The stand-in is a shell, which adds these by itself. The last one comes from macOS.
    let shell = ["PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"];
    let env = read("env");
    let fixed: Vec<&str> = env
        .lines()
        .filter(|line| {
            let name = line.split('=').next().unwrap_or_default();
            !passed.contains(&name) && !shell.contains(&name)
        })
        .collect();
    assert_eq!(fixed, ["BUN_JSC_useJIT=false"]);
}

/// The nearest-rank percentile of sorted times, in milliseconds.
fn percentile(sorted: &[Duration], percent: usize) -> f64 {
    let rank = (sorted.len() * percent).div_ceil(100).max(1);
    sorted[rank - 1].as_secs_f64() * 1000.
}

fn number(name: &str) -> Option<f64> {
    std::env::var(name).ok()?.parse().ok()
}

/// How many clicks a measurement makes after the first one.
fn clicks() -> usize {
    number("STUDIO_FLOW_STARTS").map_or(500, |n| n as usize)
}

/// The times of each click, in order. The first one also starts the runner and makes its store.
#[derive(Default)]
struct Starts {
    /// Everything that the window's own thread does until the call is queued for the runner: the
    /// click, and the news that it handles before then.
    click: Vec<Duration>,
    /// The clock from the click until the call is queued. It holds the durable write.
    queued: Vec<Duration>,
    /// The clock from the click until the page can show the question.
    question: Vec<Duration>,
}

impl Starts {
    /// Prints every time, then fails when a p99 is over its limit.
    fn report(self, name: &str) {
        let ms = |time: Duration| time.as_secs_f64() * 1000.;
        let mut report = json!({
            "clicks": self.click.len() - 1,
            "cold_ms": ms(self.question[0]),
            "cold_click_ms": ms(self.click[0]),
        });
        let mut over = Vec::new();
        for (what, limit, times) in [
            ("click_ms", Some("STUDIO_FLOW_CLICK_P99_MS"), self.click),
            ("queued_ms", None, self.queued),
            (
                "question_ms",
                Some("STUDIO_FLOW_START_P99_MS"),
                self.question,
            ),
        ] {
            let mut warm = times[1..].to_vec();
            warm.sort();
            let p99 = percentile(&warm, 99);
            report[what] = json!({
                "p50": percentile(&warm, 50),
                "p95": percentile(&warm, 95),
                "p99": p99,
                "max": percentile(&warm, 100),
            });
            if let Some(limit) = limit.and_then(number).filter(|limit| p99 > *limit) {
                over.push(format!("the p99 of {what} is {p99:.1} ms, over {limit} ms"));
            }
        }
        println!("{name} {report}");
        assert!(over.is_empty(), "{}", over.join(", "));
    }
}

/// How long a flow takes to start, with the real disk, its real flushes and the real runner. [`Starts`]
/// says what each time holds, and `protocol/SURFACE-RECOVERY.md` has the command and the limits.
#[test]
#[ignore = "a measurement, see protocol/SURFACE-RECOVERY.md"]
fn flow_start_latency() {
    let folder = Folder::new();
    let mut journey = Journey::open(&folder);
    let mut starts = Starts::default();
    for _ in 0..=clicks() {
        let begun = Instant::now();
        let call = journey.run_checks();
        let mut click = begun.elapsed();
        let mut queued = None;
        let step = loop {
            let Message::Surface(inbound) = journey.messages.recv_blocking().unwrap() else {
                continue;
            };
            let woken = Instant::now();
            let events = journey.surfaces.handle(inbound);
            if queued.is_none() {
                click += woken.elapsed();
                let sent = journey.surfaces.flows.sent(&call.execution);
                queued = sent.then(|| begun.elapsed());
            }
            let asked = events.into_iter().find_map(|e| match e {
                Event::Surface(Reply::Ask {
                    execution, step, ..
                }) if execution == call.execution => Some(step),
                // No question follows an end, so waiting for one would never stop.
                Event::Surface(Reply::Settled { reason, .. }) => {
                    panic!("the flow ended before its question: {reason:?}")
                }
                _ => None,
            });
            if let Some(step) = asked {
                break step;
            }
        };
        starts.question.push(begun.elapsed());
        starts
            .queued
            .push(queued.expect("a question follows its call"));
        starts.click.push(click);
        journey.answer(&call, step, Answer::Denied("Measured.".into()));
        journey.outcome(&call);
    }
    journey.surfaces.close();
    starts.report("flow-start");
}

/// The same clicks in the real window: the page's own handler, the real port, the app's steps for news
/// from other threads, the real disk and the real runner. Frames are drawn between those steps, so the
/// clock holds them and `click_ms` does not.
#[gpui::test]
#[ignore = "a measurement, see protocol/SURFACE-RECOVERY.md"]
fn flow_click_latency(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let folder = Folder::new();
    let (mut live, inbox) = Live::open(
        real_host(&folder),
        folder.0.join("app"),
        None,
        Limits::HELPER,
    )
    .unwrap();
    live.set_reader(None);
    // The page reads its repository from the draft, as no host tells it one here.
    let draft = Draft {
        target: Some(("orchard".into(), "0".repeat(40))),
        ..Draft::default()
    };
    live.save(None, &draft, 1).unwrap();
    use_at_home(live.surfaces_mut(), install_board(), "release-board");
    let listing = live.surfaces().get("release-board").unwrap().clone();
    let port = Rc::new(RefCell::new(live));
    let page = window(cx, &port, None, "release-board");

    // What the app's own loop does with a message. Returns what the page heard and the time it took.
    let news = |cx: &mut TestAppContext| -> (Vec<Reply>, Duration) {
        let message = inbox.recv_blocking().unwrap();
        let woken = Instant::now();
        let (events, _) = port.borrow_mut().handle(message);
        let mut took = woken.elapsed();
        let heard = events
            .iter()
            .filter_map(|event| match event {
                Event::Surface(reply) => Some(reply.clone()),
                _ => None,
            })
            .collect();
        if !events.is_empty() {
            took += page
                .update(cx, |page, w, cx| {
                    let begun = Instant::now();
                    for event in events {
                        page.observe(event, w, cx);
                    }
                    begun.elapsed()
                })
                .unwrap();
        }
        (heard, took)
    };
    let mut starts = Starts::default();
    for _ in 0..=clicks() {
        let (trigger, event) = board_click(&listing.bundle, &shown(page, cx).state);
        cx.run_until_parked();
        let begun = Instant::now();
        let mut click = press(page, cx, trigger, event);
        let open: Vec<String> = {
            let mut live = port.borrow_mut();
            let flows = &live.surfaces_mut().flows;
            flows.executions().into_iter().map(str::to_owned).collect()
        };
        let [execution] = open.as_slice() else {
            panic!("one click starts one flow, not {}", open.len())
        };
        let mut queued = None;
        let step = loop {
            let (heard, took) = news(cx);
            if queued.is_none() {
                click += took;
                let sent = port.borrow_mut().surfaces_mut().flows.sent(execution);
                queued = sent.then(|| begun.elapsed());
            }
            let asked = heard.into_iter().find_map(|reply| match reply {
                Reply::Ask {
                    execution: e, step, ..
                } if e == *execution => Some(step),
                Reply::Settled { reason, .. } => {
                    panic!("the flow ended before its question: {reason:?}")
                }
                _ => None,
            });
            if let Some(step) = asked {
                break step;
            }
        };
        starts.question.push(begun.elapsed());
        starts
            .queued
            .push(queued.expect("a question follows its call"));
        starts.click.push(click);
        let answer = Request::Answer {
            execution: execution.clone(),
            step,
            answer: Answer::Denied("Measured.".into()),
        };
        port.borrow_mut().surface(answer).unwrap();
        let ended =
            |reply: &Reply| matches!(reply, Reply::Settled { execution: e, .. } if e == execution);
        while !news(cx).0.iter().any(ended) {}
        cx.run_until_parked();
    }
    port.borrow_mut().close();
    page.update(cx, |_, w, _| w.remove_window()).unwrap();
    starts.report("flow-click");
}
