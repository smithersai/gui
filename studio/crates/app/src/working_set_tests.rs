use std::fs::OpenOptions;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt, symlink};

use async_channel::{Receiver, unbounded};
use serde_json::json;
use studio_ui::Port;

use super::*;
use crate::live::Live;
use crate::testing::{Folder, mode, until};
use crate::voice::Limits;

fn host(folder: &Folder) -> Host {
    let checkout = folder.0.join("orchard");
    dir(&checkout);
    let settings = json!({ "repositories": [{ "id": "orchard", "path": checkout }] });
    fs::write(folder.0.join("settings.json"), settings.to_string()).unwrap();
    Host {
        home: folder.0.clone(),
        program: None,
    }
}

/// A folder that only its owner can change, whatever the umask.
fn dir(path: &Path) {
    DirBuilder::new()
        .recursive(true)
        .mode(0o755)
        .create(path)
        .unwrap();
}

/// A file that only its owner can change.
fn put(root: &Path, relative: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
    let path = root.join(relative);
    dir(path.parent().unwrap());
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o644)
        .open(&path)
        .unwrap();
    file.write_all(bytes.as_ref()).unwrap();
    path
}

fn app(folder: &Folder) -> PathBuf {
    let app = folder.0.join("app");
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&app)
        .unwrap();
    app
}

/// The store with a watcher that looks every 20 ms.
fn open(folder: &Folder) -> (WorkingSet, Receiver<Message>) {
    let (inbox, messages) = unbounded();
    let set = WorkingSet::open_with(&app(folder), host(folder), inbox, Duration::from_millis(20))
        .unwrap();
    (set, messages)
}

fn scanner(folder: &Folder) -> Scanner {
    let app = app(folder);
    let owner = fs::metadata(&app).unwrap().uid();
    Scanner {
        host: host(folder),
        personal: Private::open(&app, owner),
        owner,
        cache: HashMap::new(),
    }
}

/// The sorted names in a folder.
fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

fn noticed(events: &Events) -> bool {
    events.iter().any(|e| matches!(e, Event::Notice(_)))
}

/// Applies the store's messages until `done` holds, and returns the events they gave.
fn pump(
    set: &mut WorkingSet,
    messages: &Receiver<Message>,
    what: &str,
    mut done: impl FnMut(&WorkingSet, &Events) -> bool,
) -> Events {
    let mut events = Vec::new();
    until(what, || {
        while let Ok(message) = messages.try_recv() {
            if let Message::WorkingSet(inbound) = message {
                events.extend(set.handle(inbound));
            }
        }
        done(&*set, &events)
    });
    events
}

fn stored(folder: &Folder) -> Value {
    serde_json::from_slice(&fs::read(folder.0.join("app").join(FILE)).unwrap()).unwrap()
}

#[test]
fn the_document_is_private_atomic_and_survives_a_crash() {
    let folder = Folder::new();
    let (mut set, messages) = open(&folder);
    let fresh = set.snapshot().storage;
    assert!(fresh.available && fresh.writable() && fresh.settled());
    assert_eq!((fresh.loaded, fresh.sequence), (Loaded::Fresh, 0));

    let state = json!({ "tasks": { "t1": { "items": [{ "key": "k1", "digest": "d1", "state": "unread" }] } } });
    set.request(Request::Save {
        state: state.clone(),
    })
    .unwrap();
    let accepted = set.snapshot().storage;
    assert_eq!(accepted.sequence, 1);
    assert_eq!(
        *accepted.state, state,
        "a new page gets the newest state before it is on the disk"
    );
    pump(
        &mut set,
        &messages,
        "the save reaches the disk",
        |set, _| set.snapshot().storage.settled(),
    );
    let path = folder.0.join("app").join(FILE);
    assert_eq!(mode(&path), 0o600);
    assert_eq!(
        stored(&folder),
        json!({ "schemaVersion": 1, "sequence": 1, "state": state })
    );
    set.close();

    // A crash after writing the partial file and before renaming it leaves the last whole document.
    fs::write(
        path.with_extension("part"),
        br#"{"schemaVersion": 1, "sequence": 2, "sta"#,
    )
    .unwrap();
    let (again, _) = open(&folder);
    let restored = again.snapshot().storage;
    assert_eq!(
        (restored.loaded.clone(), restored.sequence, restored.saved),
        (Loaded::Restored, 1, 1)
    );
    assert_eq!(*restored.state, state);
    assert!(
        !path.with_extension("part").exists(),
        "the partial file is cleared"
    );
}

#[test]
fn saves_are_coalesced_bounded_and_never_reordered() {
    let folder = Folder::new();
    let (mut set, messages) = open(&folder);
    for n in 1..=50 {
        set.request(Request::Save {
            state: json!({ "n": n }),
        })
        .unwrap();
    }
    pump(
        &mut set,
        &messages,
        "the newest save reaches the disk",
        |set, _| set.snapshot().storage.saved == 50,
    );
    assert_eq!(stored(&folder)["state"], json!({ "n": 50 }));

    let huge = json!({ "blob": "x".repeat(port::MAX_STATE_BYTES) });
    assert!(
        set.request(Request::Save { state: huge })
            .unwrap_err()
            .contains("2 MiB")
    );
    assert!(
        set.request(Request::Save {
            state: json!(["not", "an", "object"])
        })
        .is_err()
    );
    let storage = set.snapshot().storage;
    assert_eq!(
        (storage.sequence, storage.error),
        (50, None),
        "a refused save changes nothing"
    );
    assert_eq!(*storage.state, json!({ "n": 50 }));
}

#[test]
fn an_unreadable_document_is_set_aside_and_a_newer_one_is_never_overwritten() {
    let folder = Folder::new();
    let app = app(&folder);
    fs::write(app.join(FILE), b"{ not json").unwrap();
    let (mut set, messages) = open(&folder);
    let storage = set.snapshot().storage;
    assert!(
        matches!(&storage.loaded, Loaded::Damaged(why) if why.contains("working-set.damaged.json"))
    );
    assert_eq!(*storage.state, json!({}));
    assert_eq!(fs::read(app.join(DAMAGED)).unwrap(), b"{ not json");
    set.request(Request::Save {
        state: json!({ "fresh": true }),
    })
    .unwrap();
    pump(&mut set, &messages, "a new document is saved", |set, _| {
        set.snapshot().storage.saved == 1
    });
    set.close();

    // A link is moved aside without being followed, and the earlier copy stays.
    let text = r#"{"schemaVersion":1,"sequence":3,"state":{}}"#;
    let outside = put(&folder.0, "outside.json", text);
    fs::remove_file(app.join(FILE)).unwrap();
    symlink(&outside, app.join(FILE)).unwrap();
    let (linked, _) = open(&folder);
    assert!(
        matches!(&linked.snapshot().storage.loaded, Loaded::Damaged(why) if why.contains("working-set.damaged-2.json"))
    );
    assert!(
        fs::symlink_metadata(app.join("working-set.damaged-2.json"))
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(fs::read(app.join(DAMAGED)).unwrap(), b"{ not json");
    assert_eq!(fs::read_to_string(outside).unwrap(), text);
    drop(linked);

    // A field this version does not know means damage, not a silent loss of data.
    fs::write(
        app.join(FILE),
        r#"{"schemaVersion":1,"sequence":1,"state":{},"extra":true}"#,
    )
    .unwrap();
    let (unknown, _) = open(&folder);
    assert!(matches!(
        unknown.snapshot().storage.loaded,
        Loaded::Damaged(_)
    ));
    assert!(unknown.snapshot().storage.writable());
    drop(unknown);

    let newer = json!({ "schemaVersion": 2, "sequence": 9, "state": { "later": true }, "more": 1 })
        .to_string();
    fs::write(app.join(FILE), &newer).unwrap();
    let (mut set, _) = open(&folder);
    let storage = set.snapshot().storage;
    assert_eq!(storage.loaded, Loaded::Newer(2));
    assert!(!storage.writable() && storage.error.is_some());
    assert_eq!(
        *storage.state,
        json!({}),
        "a newer schema is never read as this one"
    );
    assert!(
        set.request(Request::Save { state: json!({}) })
            .unwrap_err()
            .contains("newer Studio")
    );
    set.close();
    assert_eq!(fs::read_to_string(app.join(FILE)).unwrap(), newer);
}

#[test]
fn discovery_lists_personal_repository_and_nearer_files_from_least_to_most_specific() {
    let folder = Folder::new();
    let mut scanner = scanner(&folder);
    let repo = folder.0.join("orchard");
    let personal = folder.0.join("app").join(PERSONAL);
    let editor = r#"{"id":"editor","text":"Keep edits small.","globs":["crates/editor/**/*.rs"]}"#;
    put(&repo, ".smithers/rules/editor.json", editor);
    put(&repo, ".smithers/rules/README.md", "not a rule");
    put(&repo, ".smithers/rules/.hidden.json", "{}");
    put(
        &repo,
        ".smithers/recipes/review.recipe.json",
        r#"{"name":"review"}"#,
    );
    put(&repo, ".smithers/recipes/notes.json", "{}");
    put(
        &repo,
        ".smithers/recipes/api/review-api.recipe.json",
        r#"{"name":"review-api"}"#,
    );
    put(
        &repo,
        "crates/.smithers/recipes/review.recipe.json",
        r#"{"name":"review","from":"crates"}"#,
    );
    put(
        &repo,
        "crates/ui/.smithers/recipes/review.recipe.json",
        r#"{"name":"review","from":"ui"}"#,
    );
    put(&repo, "crates/ui/.smithers/rules/package.json", "{}");
    put(
        &repo,
        "crates/app/.smithers/recipes/elsewhere.recipe.json",
        "{}",
    );
    put(
        &personal,
        "rules/brief.json",
        r#"{"id":"brief","text":"Answer briefly."}"#,
    );
    put(&personal, "recipes/ship.recipe.json", r#"{"name":"ship"}"#);

    let target = Target::new("orchard", "crates/ui/src").unwrap();
    let scan = scanner.scan(Some(&target));
    assert!(scan.problems.is_empty(), "{:?}", scan.problems);
    assert_eq!(scan.target.as_ref(), Some(&target));
    let listed: Vec<(Kind, &str, &str, &str)> = scan
        .files
        .iter()
        .map(|f| (f.kind, f.origin.badge(), f.name.as_str(), f.path.as_str()))
        .collect();
    assert_eq!(
        listed,
        [
            (Kind::Rule, "Personal", "brief", "rules/brief.json"),
            (Kind::Recipe, "Personal", "ship", "recipes/ship.recipe.json"),
            (Kind::Rule, "Repo", "editor", ".smithers/rules/editor.json"),
            (
                Kind::Recipe,
                "Repo",
                "api/review-api",
                ".smithers/recipes/api/review-api.recipe.json"
            ),
            (
                Kind::Recipe,
                "Repo",
                "review",
                ".smithers/recipes/review.recipe.json"
            ),
            (
                Kind::Recipe,
                "Package",
                "review",
                "crates/.smithers/recipes/review.recipe.json"
            ),
            (
                Kind::Recipe,
                "Package",
                "review",
                "crates/ui/.smithers/recipes/review.recipe.json"
            ),
        ]
    );
    assert_eq!(scan.files[6].origin, Origin::Package("crates/ui".into()));
    let rule = &scan.files[2];
    assert_eq!(
        (rule.text.as_str(), rule.digest.clone()),
        (editor, port::digest(editor))
    );
    assert_eq!(rule.json["globs"][0], "crates/editor/**/*.rs");

    // Without a repository only the person's own files are listed, and an unknown one adds nothing.
    assert_eq!(scanner.scan(None).files.len(), 2);
    let unknown = scanner.scan(Target::new("elsewhere", "").as_ref());
    assert_eq!(unknown.files.len(), 2);
    assert!(unknown.problems[0].contains("not set up"));
}

#[test]
fn discovery_follows_no_link_and_reads_only_whole_plain_files_of_this_user() {
    let folder = Folder::new();
    let mut scanner = scanner(&folder);
    let repo = folder.0.join("orchard");
    let outside = folder.0.join("outside");
    let secret = put(&outside, "secret.json", r#"{"token":"never read"}"#);
    put(
        &outside,
        "recipes/evil.recipe.json",
        r#"{"token":"never read"}"#,
    );
    put(
        &outside,
        "pkg/.smithers/recipes/evil.recipe.json",
        r#"{"token":"never read"}"#,
    );
    let rules = repo.join(".smithers/rules");
    dir(&rules);
    symlink(secret, rules.join("linked.json")).unwrap();
    symlink(outside.join("recipes"), repo.join(".smithers/recipes")).unwrap();
    dir(&repo.join("pkg"));
    symlink(outside.join("pkg"), repo.join("pkg/escape")).unwrap();
    put(&repo, ".smithers/rules/broken.json", "{ nope");
    put(&repo, ".smithers/rules/list.json", "[1, 2]");
    put(&repo, ".smithers/rules/latin.json", [b'{', 0xff, b'}']);
    put(
        &repo,
        ".smithers/rules/huge.json",
        format!("{{\"text\":\"{}\"}}", "x".repeat(port::MAX_FILE_BYTES)),
    );
    let loose = put(&repo, ".smithers/rules/loose.json", "{}");
    fs::set_permissions(loose, fs::Permissions::from_mode(0o666)).unwrap();
    let twin = put(&repo, ".smithers/rules/twin.json", "{}");
    fs::hard_link(twin, outside.join("twin.json")).unwrap();
    put(&repo, ".smithers/rules/good.json", r#"{"id":"good"}"#);

    let scan = scanner.scan(Target::new("orchard", "pkg/escape/deeper").as_ref());
    let paths: Vec<&str> = scan.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, [".smithers/rules/good.json"]);
    assert!(scan.files.iter().all(|f| !f.text.contains("never read")));
    let said = scan.problems.join("\n");
    for expected in [
        ".smithers/rules/linked.json is a link",
        ".smithers/recipes is a link",
        "pkg/escape is a link",
        ".smithers/rules/broken.json is not valid JSON at line 1",
        ".smithers/rules/list.json must hold one JSON object",
        ".smithers/rules/latin.json is not UTF-8",
        ".smithers/rules/huge.json is over 64 KiB",
        "Anyone can change .smithers/rules/loose.json",
        ".smithers/rules/twin.json is also linked",
    ] {
        assert!(
            said.contains(expected),
            "{expected:?} is missing from {said}"
        );
    }
    for near in ["../outside", "/etc", "pkg/../.."] {
        assert!(Target::new("orchard", near).is_none(), "{near}");
    }
}

#[test]
fn discovery_stops_at_its_limits() {
    let many = Folder::new();
    let mut wide = scanner(&many);
    let recipes = many.0.join("orchard/.smithers/recipes");
    let allowed = (0..port::MAX_DEPTH)
        .map(|n| format!("d{n}"))
        .collect::<Vec<_>>()
        .join("/");
    put(&recipes, &format!("{allowed}/deepest.recipe.json"), "{}");
    put(
        &recipes,
        &format!("{allowed}/d{}/hidden.recipe.json", port::MAX_DEPTH),
        "{}",
    );
    for n in 0..port::MAX_FILES + 10 {
        put(&recipes, &format!("r{n:03}.recipe.json"), "{}");
    }
    let scan = wide.scan(Target::new("orchard", "").as_ref());
    assert_eq!(scan.files.len(), port::MAX_FILES);
    assert_eq!(scan.files[0].name, format!("{allowed}/deepest"));
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("nested too deeply"))
    );
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("Some are not listed"))
    );

    let heavy = Folder::new();
    let mut large = scanner(&heavy);
    let big = format!("{{\"text\":\"{}\"}}", "x".repeat(60 * 1024));
    for n in 0..20 {
        put(
            &heavy.0.join("orchard/.smithers/rules"),
            &format!("r{n:02}.json"),
            &big,
        );
    }
    let scan = large.scan(Target::new("orchard", "").as_ref());
    assert_eq!(scan.files.len(), port::MAX_TOTAL_BYTES / big.len());
    assert!(scan.files.iter().map(|f| f.text.len()).sum::<usize>() <= port::MAX_TOTAL_BYTES);
}

#[test]
fn the_watcher_answers_each_target_reloads_edits_and_drops_stale_answers() {
    let folder = Folder::new();
    let (mut set, messages) = open(&folder);
    assert!(set.snapshot().scanning);
    pump(&mut set, &messages, "the first look answers", |set, _| {
        !set.snapshot().scanning
    });
    let personal = set.snapshot().discovery;
    assert!(personal.available && personal.files.is_empty() && personal.target.is_none());

    let repo = folder.0.join("orchard");
    put(
        &repo,
        ".smithers/recipes/review.recipe.json",
        r#"{"name":"review"}"#,
    );
    let here = Target::new("orchard", "");
    set.request(Request::Watch(here.clone())).unwrap();
    assert!(set.snapshot().scanning);
    let events = pump(&mut set, &messages, "the repository answers", |set, _| {
        !set.snapshot().scanning
    });
    assert!(events.iter().any(|e| matches!(e, Event::Updated)));
    let first = set.snapshot().discovery;
    assert_eq!((first.target.clone(), first.files.len()), (here.clone(), 1));

    // An edit from outside Studio is found without a restart.
    put(
        &repo,
        ".smithers/recipes/review.recipe.json",
        r#"{"name":"review","steps":["test"]}"#,
    );
    pump(&mut set, &messages, "the edit is found", |set, _| {
        set.snapshot()
            .discovery
            .files
            .first()
            .is_some_and(|f| f.json["steps"][0] == "test")
    });
    assert!(set.snapshot().discovery.revision > first.revision);

    // Asking again for the same place starts nothing.
    set.request(Request::Watch(here.clone())).unwrap();
    assert!(!set.snapshot().scanning);

    // Leaving the repository drops its files at once, and a late answer about it is ignored.
    let old = set.generation;
    set.request(Request::Watch(None)).unwrap();
    assert!(set.snapshot().discovery.files.is_empty());
    let late = Scan {
        target: here,
        files: first.files.clone(),
        problems: Vec::new(),
    };
    assert!(
        set.handle(Inbound::Found {
            generation: old,
            scan: late
        })
        .is_empty()
    );
    pump(
        &mut set,
        &messages,
        "the personal look answers",
        |set, _| !set.snapshot().scanning,
    );
    let now = set.snapshot().discovery;
    assert_eq!((now.target.clone(), now.files.len()), (None, 0));

    let forged = Target {
        repo: "orchard".into(),
        near: "../x".into(),
    };
    assert!(set.request(Request::Watch(Some(forged))).is_err());
    set.close();
    assert!(
        set.request(Request::Refresh).is_err(),
        "a closed store takes no requests"
    );
}

#[test]
fn personal_files_are_private_and_never_replaced_by_accident() {
    let folder = Folder::new();
    let (mut set, messages) = open(&folder);
    let brief = r#"{"id":"brief","text":"Answer briefly."}"#;
    let save = |text: &str, replace: bool| Request::SavePersonal {
        kind: Kind::Rule,
        name: "brief".into(),
        text: text.into(),
        replace,
    };
    set.request(save(brief, false)).unwrap();
    let events = pump(
        &mut set,
        &messages,
        "the rule is saved and listed",
        |set, events| {
            noticed(events)
                && set
                    .snapshot()
                    .discovery
                    .files
                    .iter()
                    .any(|f| f.name == "brief")
        },
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Notice(said) if said == "Saved your rule “brief”."))
    );
    let path = folder.0.join("app/personal/rules/brief.json");
    assert_eq!(mode(&path), 0o600);
    let found = set
        .snapshot()
        .discovery
        .files
        .iter()
        .find(|f| f.name == "brief")
        .cloned()
        .unwrap();
    assert_eq!(
        (found.origin, found.path.as_str()),
        (Origin::Personal, "rules/brief.json")
    );

    let changed = r#"{"id":"brief","text":"Changed."}"#;
    set.request(save(changed, false)).unwrap();
    let events = pump(&mut set, &messages, "the refusal", |_, events| {
        noticed(events)
    });
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Notice(said) if said.contains("already have a rule")))
    );
    assert_eq!(fs::read_to_string(path).unwrap(), brief);
    set.request(save(changed, true)).unwrap();
    pump(
        &mut set,
        &messages,
        "the replacement is listed",
        |set, _| {
            set.snapshot()
                .discovery
                .files
                .iter()
                .any(|f| f.text == changed)
        },
    );

    let long = "x".repeat(port::MAX_NAME_BYTES + 1);
    for name in ["", "Brief", "../brief", "a/b", long.as_str()] {
        let request = Request::SavePersonal {
            kind: Kind::Recipe,
            name: name.into(),
            text: "{}".into(),
            replace: true,
        };
        assert!(set.request(request).is_err(), "{name:?}");
    }
    let huge = format!("{{\"t\":\"{}\"}}", "x".repeat(port::MAX_FILE_BYTES));
    for text in ["[1]", "{ nope", huge.as_str()] {
        assert!(set.request(save(text, true)).is_err());
    }
    set.close();
    assert!(
        fs::read_dir(folder.0.join("app/personal/recipes"))
            .unwrap()
            .next()
            .is_none(),
        "nothing else was written"
    );
}

#[test]
fn each_damaged_document_is_kept_under_its_own_name() {
    let folder = Folder::new();
    let app = app(&folder);
    let kept = |set: &WorkingSet| match set.snapshot().storage.loaded {
        Loaded::Damaged(why) => why,
        other => panic!("expected damage, got {other:?}"),
    };
    fs::write(app.join(FILE), b"first damage").unwrap();
    let (first, _) = open(&folder);
    assert!(
        kept(&first).ends_with("kept as working-set.damaged.json."),
        "{}",
        kept(&first)
    );
    assert!(first.snapshot().storage.writable());
    drop(first);

    fs::write(app.join(FILE), b"second damage").unwrap();
    let (second, _) = open(&folder);
    assert!(
        kept(&second).ends_with("kept as working-set.damaged-2.json."),
        "{}",
        kept(&second)
    );
    drop(second);

    // A name taken by anything, even a folder, is skipped rather than replaced.
    dir(&app.join("working-set.damaged-3.json"));
    fs::write(app.join(FILE), b"third damage").unwrap();
    let (third, _) = open(&folder);
    assert!(
        kept(&third).ends_with("kept as working-set.damaged-4.json."),
        "{}",
        kept(&third)
    );
    drop(third);

    assert_eq!(fs::read(app.join(DAMAGED)).unwrap(), b"first damage");
    assert_eq!(
        fs::read(app.join("working-set.damaged-2.json")).unwrap(),
        b"second damage"
    );
    assert_eq!(
        fs::read(app.join("working-set.damaged-4.json")).unwrap(),
        b"third damage"
    );
    assert!(!app.join(FILE).exists());
}

#[test]
fn a_damaged_document_that_cannot_be_set_aside_turns_saving_off() {
    let folder = Folder::new();
    let app = app(&folder);
    fs::write(app.join(FILE), b"damage").unwrap();
    if fs::metadata(&app).unwrap().uid() == 0 {
        // The superuser ignores folder permissions, so nothing here could fail.
        return;
    }
    fs::set_permissions(&app, fs::Permissions::from_mode(0o500)).unwrap();
    let (mut set, _) = open(&folder);
    let storage = set.snapshot().storage;
    fs::set_permissions(&app, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(
        matches!(&storage.loaded, Loaded::Damaged(why) if why.contains("could not be read or set aside"))
    );
    assert!(storage.read_only && !storage.writable() && storage.error.is_some());
    assert!(set.request(Request::Save { state: json!({}) }).is_err());
    set.close();
    assert_eq!(
        fs::read(app.join(FILE)).unwrap(),
        b"damage",
        "the file stays exactly as it was"
    );
}

#[test]
fn a_linked_personal_folder_is_never_read_made_in_or_written_through() {
    let folder = Folder::new();
    let repo = folder.0.join("orchard");
    let smithers = repo.join(".smithers");
    put(
        &repo,
        ".smithers/rules/editor.json",
        r#"{"id":"editor","text":"Keep edits small."}"#,
    );
    symlink(&smithers, app(&folder).join(PERSONAL)).unwrap();

    let (mut set, messages) = open(&folder);
    pump(&mut set, &messages, "the first look answers", |set, _| {
        !set.snapshot().scanning
    });
    let discovery = set.snapshot().discovery;
    assert!(
        discovery.files.is_empty(),
        "a repository rule is never listed as the person's own"
    );
    assert!(
        discovery
            .problems
            .iter()
            .any(|p| p.contains("personal is a link")),
        "{:?}",
        discovery.problems
    );

    let save = Request::SavePersonal {
        kind: Kind::Rule,
        name: "brief".into(),
        text: "{}".into(),
        replace: true,
    };
    set.request(save).unwrap();
    let events = pump(&mut set, &messages, "the refusal", |_, events| {
        noticed(events)
    });
    assert!(events.iter().any(|e| matches!(e, Event::Notice(said) if said.contains("is a link") && said.contains("not saved"))));

    // Only the person's own rules and recipes are off. The Working Set still saves.
    set.request(Request::Save {
        state: json!({ "kept": true }),
    })
    .unwrap();
    pump(&mut set, &messages, "the state is saved", |set, _| {
        set.snapshot().storage.settled()
    });
    set.close();
    assert_eq!(
        names(&smithers),
        ["rules"],
        "no folder was made in the checkout"
    );
    assert_eq!(
        names(&smithers.join("rules")),
        ["editor.json"],
        "no file was written there"
    );

    // A real personal folder with a linked rules folder stops there, and nothing is made after it.
    let other = Folder::new();
    let repo = other.0.join("orchard");
    put(
        &repo,
        ".smithers/rules/editor.json",
        r#"{"id":"editor","text":"Keep edits small."}"#,
    );
    let own = app(&other).join(PERSONAL);
    DirBuilder::new().mode(0o700).create(&own).unwrap();
    symlink(repo.join(".smithers/rules"), own.join("rules")).unwrap();
    let mut look = scanner(&other);
    let scan = look.scan(None);
    assert!(scan.files.is_empty());
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("personal/rules is a link")),
        "{:?}",
        scan.problems
    );
    assert!(!own.join("recipes").exists());
    assert!(write_personal(&look.personal, Kind::Rule, "brief", b"{}", true).is_err());
    assert_eq!(names(&repo.join(".smithers/rules")), ["editor.json"]);
}

#[test]
fn a_personal_folder_swapped_while_open_is_neither_read_nor_written() {
    let folder = Folder::new();
    let mut scanner = scanner(&folder);
    let repo = folder.0.join("orchard");
    let personal = folder.0.join("app").join(PERSONAL);
    put(
        &repo,
        ".smithers/rules/editor.json",
        r#"{"id":"editor","text":"Keep edits small."}"#,
    );
    put(
        &personal,
        "rules/brief.json",
        r#"{"id":"brief","text":"Answer briefly."}"#,
    );
    assert_eq!(scanner.scan(None).files.len(), 1);
    assert!(write_personal(&scanner.personal, Kind::Recipe, "ship", b"{}", false).is_ok());
    assert_eq!(names(&personal.join("recipes")), ["ship.recipe.json"]);

    fs::rename(personal.join("rules"), folder.0.join("old-rules")).unwrap();
    symlink(repo.join(".smithers/rules"), personal.join("rules")).unwrap();
    let scan = scanner.scan(None);
    assert!(
        scan.files.is_empty(),
        "nothing is read through the swapped folder"
    );
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("personal/rules changed")),
        "{:?}",
        scan.problems
    );
    let refused = write_personal(&scanner.personal, Kind::Rule, "x", b"{}", true).unwrap_err();
    assert!(
        refused.contains("changed") && refused.contains("not saved"),
        "{refused}"
    );
    assert_eq!(names(&repo.join(".smithers/rules")), ["editor.json"]);

    // A real folder put in its place is not the pinned one either.
    fs::remove_file(personal.join("rules")).unwrap();
    dir(&personal.join("rules"));
    put(
        &personal,
        "rules/new.json",
        r#"{"id":"new","text":"Unpinned."}"#,
    );
    let scan = scanner.scan(None);
    assert!(scan.files.is_empty());
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("personal/rules changed"))
    );
}

#[test]
fn discovery_refuses_what_the_group_can_change() {
    let folder = Folder::new();
    let mut look = scanner(&folder);
    let repo = folder.0.join("orchard");
    put(&repo, ".smithers/rules/good.json", r#"{"id":"good"}"#);
    let shared = put(&repo, ".smithers/rules/shared.json", r#"{"id":"shared"}"#);
    fs::set_permissions(shared, fs::Permissions::from_mode(0o660)).unwrap();
    put(&repo, ".smithers/recipes/own.recipe.json", "{}");
    put(&repo, ".smithers/recipes/team/review.recipe.json", "{}");
    fs::set_permissions(
        repo.join(".smithers/recipes/team"),
        fs::Permissions::from_mode(0o775),
    )
    .unwrap();

    let here = Target::new("orchard", "");
    let scan = look.scan(here.as_ref());
    let paths: Vec<&str> = scan.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            ".smithers/rules/good.json",
            ".smithers/recipes/own.recipe.json"
        ]
    );
    let said = scan.problems.join("\n");
    assert!(
        said.contains("Others in its group can change .smithers/rules/shared.json"),
        "{said}"
    );
    assert!(
        said.contains("Others in its group can change .smithers/recipes/team"),
        "{said}"
    );

    // A checkout that the group can change is not read at all.
    fs::set_permissions(&repo, fs::Permissions::from_mode(0o775)).unwrap();
    let scan = look.scan(here.as_ref());
    assert!(scan.files.is_empty());
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("Others can change the repository folder")),
        "{:?}",
        scan.problems
    );
    fs::set_permissions(&repo, fs::Permissions::from_mode(0o755)).unwrap();

    // Nor is a personal folder that the group can change.
    let other = Folder::new();
    let own = app(&other).join(PERSONAL);
    DirBuilder::new().mode(0o700).create(&own).unwrap();
    fs::set_permissions(&own, fs::Permissions::from_mode(0o770)).unwrap();
    let scan = scanner(&other).scan(None);
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("personal can be changed by others")),
        "{:?}",
        scan.problems
    );
}

#[test]
fn a_save_that_reaches_the_disk_is_announced_once() {
    let folder = Folder::new();
    let (mut set, messages) = open(&folder);
    pump(&mut set, &messages, "the first look answers", |set, _| {
        !set.snapshot().scanning
    });
    let save = |set: &mut WorkingSet, n: u64| {
        set.request(Request::Save {
            state: json!({ "n": n }),
        })
        .unwrap()
    };
    let saved = |set: &mut WorkingSet, sequence: u64| {
        set.handle(Inbound::Saved {
            sequence,
            result: Ok(()),
        })
    };

    save(&mut set, 1);
    assert!(!set.snapshot().storage.settled());
    assert!(matches!(saved(&mut set, 1).as_slice(), [Event::Updated]));
    assert!(set.snapshot().storage.settled());
    // A repeated answer is no news, so a page that refreshes on it has nothing new to save.
    assert!(saved(&mut set, 1).is_empty());

    // An earlier save that lands after a newer request does not settle it.
    save(&mut set, 2);
    save(&mut set, 3);
    assert!(saved(&mut set, 2).is_empty());
    assert!(!set.snapshot().storage.settled());
    assert!(matches!(saved(&mut set, 3).as_slice(), [Event::Updated]));

    // A failure says so once, and the recovery is announced.
    save(&mut set, 4);
    let failed = set.handle(Inbound::Saved {
        sequence: 4,
        result: Err("The disk said no.".into()),
    });
    assert!(
        matches!(failed.as_slice(), [Event::Updated, Event::Notice(said)] if said == "The disk said no.")
    );
    assert!(
        set.handle(Inbound::Saved {
            sequence: 4,
            result: Err("The disk said no.".into())
        })
        .is_empty()
    );
    assert!(matches!(saved(&mut set, 4).as_slice(), [Event::Updated]));
    assert_eq!(set.snapshot().storage.error, None);
    set.close();
}

#[test]
fn a_refresh_ignores_looks_that_began_before_it() {
    let folder = Folder::new();
    let (mut set, messages) = open(&folder);
    pump(&mut set, &messages, "the first look answers", |set, _| {
        !set.snapshot().scanning
    });
    let before = set.generation;
    set.request(Request::Refresh).unwrap();
    assert!(set.snapshot().scanning);
    assert!(set.generation > before);

    // A look that finished before the refresh was asked for does not answer it.
    let stale = Scan {
        target: None,
        files: Vec::new(),
        problems: vec!["An old look.".into()],
    };
    assert!(
        set.handle(Inbound::Found {
            generation: before,
            scan: stale
        })
        .is_empty()
    );
    assert!(set.snapshot().scanning);
    pump(&mut set, &messages, "the refresh answers", |set, _| {
        !set.snapshot().scanning
    });
    assert!(set.snapshot().discovery.problems.is_empty());

    // A personal file that was written starts a look of its own, and a refusal starts none.
    let written = set.generation;
    set.handle(Inbound::Wrote {
        kind: Kind::Rule,
        name: "brief".into(),
        result: Ok(()),
    });
    assert!(set.snapshot().scanning && set.generation > written);
    pump(
        &mut set,
        &messages,
        "the look after the write answers",
        |set, _| !set.snapshot().scanning,
    );
    let refused = set.generation;
    set.handle(Inbound::Wrote {
        kind: Kind::Rule,
        name: "brief".into(),
        result: Err("No.".into()),
    });
    assert!(!set.snapshot().scanning && set.generation == refused);
    set.close();
}

#[test]
fn a_new_personal_file_never_replaces_one_made_while_it_was_written() {
    let folder = Folder::new();
    let look = scanner(&folder);
    let rules = look.personal.folder(Kind::Rule).unwrap();
    let path = rules.join("brief.json");
    let (ours, theirs) = (
        br#"{"id":"brief","text":"Ours."}"#,
        br#"{"id":"brief","text":"Theirs."}"#,
    );

    // Another editor makes the file after Studio staged its own and before Studio publishes it.
    let staged = stage(&path, ours).unwrap();
    fs::write(&path, theirs).unwrap();
    let refused = publish(&staged, &path, false).unwrap_err();
    assert_eq!(refused.kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(
        fs::read(&path).unwrap(),
        theirs,
        "the competing bytes survive"
    );
    staged.discard().unwrap();

    // The whole save says so, keeps their bytes and leaves no partial file behind.
    let said = write_personal(&look.personal, Kind::Rule, "brief", ours, false).unwrap_err();
    assert!(
        said.contains("already have a rule") && said.contains("Nothing was replaced"),
        "{said}"
    );
    assert_eq!(fs::read(&path).unwrap(), theirs);
    assert_eq!(names(&rules), ["brief.json"]);

    // A link in the way is refused and never followed.
    let outside = put(&folder.0, "outside.json", "outside");
    symlink(&outside, rules.join("linked.json")).unwrap();
    let said = write_personal(&look.personal, Kind::Rule, "linked", ours, false).unwrap_err();
    assert!(said.contains("already have a rule"), "{said}");
    assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
    assert!(
        fs::symlink_metadata(rules.join("linked.json"))
            .unwrap()
            .file_type()
            .is_symlink()
    );

    // A free name gets the whole file under one name, so discovery lists it.
    write_personal(&look.personal, Kind::Rule, "fresh", ours, false).unwrap();
    let fresh = rules.join("fresh.json");
    assert_eq!(
        (fs::symlink_metadata(&fresh).unwrap().nlink(), mode(&fresh)),
        (1, 0o600)
    );
    assert_eq!(fs::read(&fresh).unwrap(), ours);
    assert_eq!(names(&rules), ["brief.json", "fresh.json", "linked.json"]);

    // Only a replace the person asked for takes the name.
    write_personal(&look.personal, Kind::Rule, "brief", ours, true).unwrap();
    assert_eq!(fs::read(&path).unwrap(), ours);
    assert_eq!(fs::symlink_metadata(&path).unwrap().nlink(), 1);
    assert_eq!(names(&rules), ["brief.json", "fresh.json", "linked.json"]);
}

/// A staging name that an earlier run of Studio made. Its process number is not this one.
fn earlier_run(file: &str, attempt: u32) -> String {
    format!(".{file}.{}-{attempt}.part", std::process::id() + 1)
}

fn reopen(folder: &Folder) -> Private {
    let app = folder.0.join("app");
    Private::open(&app, fs::metadata(&app).unwrap().uid())
}

#[test]
fn only_a_staging_name_maps_back_to_the_file_it_publishes() {
    assert_eq!(
        staged_for(&staging_name("brief.json", 7)),
        Some("brief.json")
    );
    assert_eq!(
        staged_for(".ship.recipe.json.812-0.part"),
        Some("ship.recipe.json")
    );
    for other in [
        "brief.part",
        "ship.recipe.part",
        "brief.json.part",
        ".brief.json.part",
        ".brief.json.812.part",
        ".brief.json.x-0.part",
        ".brief.json.812-.part",
        "..812-0.part",
        ".brief.json.812-0.part.txt",
        "brief.json.812-0.part",
    ] {
        assert_eq!(staged_for(other), None, "{other}");
    }
}

#[test]
fn a_second_name_left_by_a_crash_is_cleared_when_the_store_opens_and_drafts_stay() {
    let folder = Folder::new();
    let mut look = scanner(&folder);
    let rules = look.personal.folder(Kind::Rule).unwrap();
    let recipes = look.personal.folder(Kind::Recipe).unwrap();
    // A crash after the link and before the staged name went leaves the file with two names. An
    // earlier run of Studio left the recipe's, under its own process number.
    let brief = rules.join("brief.json");
    let staged = stage(&brief, b"{}").unwrap();
    fs::hard_link(&staged.path, &brief).unwrap();
    let ship = put(&recipes, "ship.recipe.json", "{}");
    fs::hard_link(&ship, recipes.join(earlier_run("ship.recipe.json", 3))).unwrap();
    // An editor's drafts are the person's own files, whatever their names look like. One sits
    // beside a file of its name with another inode, and one has no such file.
    let drafts = [
        put(&rules, "brief.part", "a draft beside brief.json"),
        put(&rules, "lone.part", "a draft with no lone.json"),
        put(
            &recipes,
            "ship.recipe.part",
            "a draft beside ship.recipe.json",
        ),
        put(&rules, "notes.txt", "the person's own"),
    ];
    let scan = look.scan(None);
    assert!(scan.files.is_empty());
    assert!(
        scan.problems
            .iter()
            .any(|p| p.contains("rules/brief.json is also linked")),
        "{:?}",
        scan.problems
    );

    // Opening again clears only the two second names, and both files are listed.
    look.personal = reopen(&folder);
    assert_eq!(
        names(&rules),
        ["brief.json", "brief.part", "lone.part", "notes.txt"]
    );
    assert_eq!(names(&recipes), ["ship.recipe.json", "ship.recipe.part"]);
    let texts: Vec<String> = drafts
        .iter()
        .map(|draft| fs::read_to_string(draft).unwrap())
        .collect();
    assert_eq!(
        texts,
        [
            "a draft beside brief.json",
            "a draft with no lone.json",
            "a draft beside ship.recipe.json",
            "the person's own"
        ]
    );
    for file in [&brief, &ship] {
        assert_eq!(
            (
                fs::read(file).unwrap(),
                fs::symlink_metadata(file).unwrap().nlink()
            ),
            (b"{}".to_vec(), 1)
        );
    }
    let listed: Vec<String> = look
        .scan(None)
        .files
        .iter()
        .map(|f| f.path.clone())
        .collect();
    assert_eq!(listed, ["rules/brief.json", "recipes/ship.recipe.json"]);
}

#[test]
fn opening_keeps_every_staging_name_that_is_not_a_clean_second_name() {
    let folder = Folder::new();
    let look = scanner(&folder);
    let rules = look.personal.folder(Kind::Rule).unwrap();
    let recipes = look.personal.folder(Kind::Recipe).unwrap();
    // A staged copy that a crash left before it was published, with no file of its name.
    let orphan = put(
        &rules,
        &earlier_run("lone.json", 0),
        "staged before a crash",
    );
    // A file of its own beside the file it names.
    put(&rules, "split.json", r#"{"id":"split"}"#);
    let split = put(&rules, &earlier_run("split.json", 0), "another file");
    // A link to the file it names.
    let pointed = put(&rules, "pointed.json", r#"{"id":"pointed"}"#);
    let linked = rules.join(earlier_run("pointed.json", 0));
    symlink(&pointed, &linked).unwrap();
    // A second name of a file that also has a third name elsewhere.
    let shared = put(&rules, "shared.json", r#"{"id":"shared"}"#);
    let third = rules.join(earlier_run("shared.json", 0));
    fs::hard_link(&shared, &third).unwrap();
    fs::hard_link(&shared, folder.0.join("elsewhere.json")).unwrap();
    // A second name that staging never makes, and a rule's staging name in the recipes folder.
    let tag = put(&rules, "tag.json", r#"{"id":"tag"}"#);
    let unnumbered = rules.join(".tag.json.12.part");
    fs::hard_link(&tag, &unnumbered).unwrap();
    let rule = put(&recipes, "brief.json", "{}");
    let misplaced = recipes.join(earlier_run("brief.json", 0));
    fs::hard_link(&rule, &misplaced).unwrap();
    let before = (names(&rules), names(&recipes));

    let _opened = reopen(&folder);
    assert_eq!(
        (names(&rules), names(&recipes)),
        before,
        "nothing was removed"
    );
    assert_eq!(
        fs::read_to_string(&orphan).unwrap(),
        "staged before a crash"
    );
    assert_eq!(fs::read_to_string(&split).unwrap(), "another file");
    assert!(
        fs::symlink_metadata(&linked)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(fs::read_to_string(&pointed).unwrap(), r#"{"id":"pointed"}"#);
    for (kept, links) in [(&third, 3), (&unnumbered, 2), (&misplaced, 2)] {
        assert_eq!(
            fs::symlink_metadata(kept).unwrap().nlink(),
            links,
            "{}",
            kept.display()
        );
    }
}

#[test]
fn a_save_never_removes_reuses_or_writes_through_a_name_it_did_not_make() {
    let folder = Folder::new();
    let look = scanner(&folder);
    let rules = look.personal.folder(Kind::Rule).unwrap();
    let ours = br#"{"id":"brief","text":"Ours."}"#;
    // An editor's draft has the name that staging once used.
    let draft = put(&rules, "brief.part", "an editor's draft");
    // This run's first staging names for brief.json are taken, one by a link that leads out.
    let outside = put(&folder.0, "outside.json", "outside");
    let leading = rules.join(staging_name("brief.json", 0));
    symlink(&outside, &leading).unwrap();
    let taken = put(&rules, &staging_name("brief.json", 1), "taken");
    let mut expected = names(&rules);
    expected.push("brief.json".into());
    expected.sort();

    write_personal(&look.personal, Kind::Rule, "brief", b"{}", false).unwrap();
    write_personal(&look.personal, Kind::Rule, "brief", ours, true).unwrap();
    let said = write_personal(&look.personal, Kind::Rule, "brief", b"{}", false).unwrap_err();
    assert!(said.contains("already have a rule"), "{said}");
    let brief = rules.join("brief.json");
    assert_eq!(
        (
            fs::read(&brief).unwrap(),
            fs::symlink_metadata(&brief).unwrap().nlink()
        ),
        (ours.to_vec(), 1)
    );
    assert_eq!(
        names(&rules),
        expected,
        "only brief.json is new, and no staged name is left"
    );
    assert_eq!(fs::read_to_string(&draft).unwrap(), "an editor's draft");
    assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
    assert!(
        fs::symlink_metadata(&leading)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(fs::read_to_string(&taken).unwrap(), "taken");

    // With every staging name taken the save is refused, and nothing is removed or replaced.
    for attempt in 2..STAGING_TRIES {
        put(&rules, &staging_name("brief.json", attempt), "taken");
    }
    let full = names(&rules);
    let said = write_personal(&look.personal, Kind::Rule, "brief", b"{}", true).unwrap_err();
    assert!(said.contains("could not be saved"), "{said}");
    assert_eq!(names(&rules), full);
    assert_eq!(fs::read(&brief).unwrap(), ours);
}

#[test]
fn a_file_that_takes_the_staged_name_is_never_published_or_removed() {
    let folder = Folder::new();
    let look = scanner(&folder);
    let rules = look.personal.folder(Kind::Rule).unwrap();
    let path = rules.join("brief.json");
    for replace in [false, true] {
        let staged = stage(&path, b"{}").unwrap();
        // Another program renames its own file onto the staged name before Studio publishes.
        let theirs = put(&folder.0, "theirs.txt", "theirs");
        fs::rename(&theirs, &staged.path).unwrap();
        let refused = publish(&staged, &path, replace).unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::Other, "replace {replace}");
        assert!(
            fs::symlink_metadata(&path).is_err(),
            "nothing was published"
        );
        staged.discard().unwrap();
        assert_eq!(
            fs::read_to_string(&staged.path).unwrap(),
            "theirs",
            "their file keeps its name"
        );
        fs::remove_file(&staged.path).unwrap();
    }
    assert!(names(&rules).is_empty());
}

#[test]
fn a_save_nested_too_deeply_to_read_back_is_refused_and_the_last_one_reopens() {
    let folder = Folder::new();
    let holding = |levels: usize| {
        let inner = (0..levels).fold(Value::from(0), |inner, _| Value::Array(vec![inner]));
        Value::Object(Map::from_iter([("deep".to_owned(), inner)]))
    };
    // The document's own object and `state` hold the rest, so this is as deep as the reader goes.
    let deepest = holding(MAX_NESTING - 2);
    let (mut set, messages) = open(&folder);
    set.request(Request::Save {
        state: deepest.clone(),
    })
    .unwrap();
    pump(
        &mut set,
        &messages,
        "the deepest readable save reaches the disk",
        |set, _| set.snapshot().storage.settled(),
    );
    for levels in [MAX_NESTING - 1, 130, 1_000] {
        let refused = set
            .request(Request::Save {
                state: holding(levels),
            })
            .unwrap_err();
        assert!(refused.contains("nested too deeply"), "{levels}: {refused}");
    }
    let storage = set.snapshot().storage;
    assert_eq!(
        (storage.sequence, storage.saved, storage.error.clone()),
        (1, 1, None),
        "a refused save changes nothing"
    );
    assert_eq!(*storage.state, deepest);
    set.close();

    // The last accepted document reopens as it was, and nothing is set aside.
    let (again, _) = open(&folder);
    let restored = again.snapshot().storage;
    assert_eq!(
        (restored.loaded.clone(), restored.sequence),
        (Loaded::Restored, 1)
    );
    assert_eq!(*restored.state, deepest);
    drop(again);
    assert!(
        !folder.0.join("app").join(DAMAGED).exists(),
        "nothing was set aside"
    );
}

#[test]
fn the_live_port_offers_the_working_set() {
    let folder = Folder::new();
    let host = Host {
        home: folder.0.clone(),
        program: None,
    };
    let (mut live, inbox) = Live::open(host, folder.0.join("app"), None, Limits::HELPER).unwrap();
    let snapshot = live.working_set();
    assert!(snapshot.storage.available && snapshot.discovery.available);
    live.working_set_request(Request::Save {
        state: json!({ "lists": {} }),
    })
    .unwrap();
    let mut updated = false;
    until("the save and the first look arrive", || {
        while let Ok(message) = inbox.try_recv() {
            let (events, _) = live.handle(message);
            updated |= events.iter().any(|e| matches!(e, Event::Updated));
        }
        updated && live.working_set().storage.settled()
    });
    live.close();
    assert_eq!(stored(&folder)["state"], json!({ "lists": {} }));
}
