//! Context beside the words of a message, with the examples of `protocol/TRAY.md`.

use serde_json::{Value, json};
use studio_model::{
    Command, FOLLOW_UP_CAPABILITY, FOLLOW_UP_SEPARATOR, Fault, MAX_TEXT_BYTES, MAX_TRAY_BYTES,
    MAX_TRAY_ENTRIES, MAX_TRAYS, Model, QUEUE_CAPABILITY, Rejection, TRAY_CAPABILITY, TrayContents,
    TrayEntry, TrayRole,
};
use studio_wire::{
    Capability, CapabilityState, Change, ClientFrame, Door, HostFrame, JsonObject, Proto, Row,
    Subject, canonical, decode_client, decode_host, encode_client, encode_host,
};

const TASKS: &str = include_str!("../../../protocol/TASKS.md");
const TRAY: &str = include_str!("../../../protocol/TRAY.md");
const BASE: &str = "0123456789abcdef0123456789abcdef01234567";

/// The lines of the one fenced example of this kind.
fn examples(document: &'static str, kind: &str) -> Vec<&'static str> {
    let (_, rest) = document
        .split_once(&format!("\n```{kind}\n"))
        .expect("an example");
    rest.split_once("\n```")
        .expect("its end")
        .0
        .lines()
        .collect()
}

fn object(value: Value) -> JsonObject {
    match value {
        Value::Object(fields) => fields,
        _ => panic!("a row is an object"),
    }
}

fn row(table: &str, id: &str, rev: u64, fields: Value) -> Row {
    let mut fields = object(fields);
    fields.extend(object(json!({ "id": id, "rev": rev })));
    Row {
        table: table.into(),
        id: id.into(),
        rev,
        row: fields,
    }
}

/// The documented task at revision 1 while its worker works, so it takes a follow-up now or later.
fn task(rev: u64, edits: Value) -> Row {
    let mut fields: Value =
        serde_json::from_str(examples(TASKS, "row")[0]).expect("the documented task");
    let working = json!({
        "decision": null, "phase": "working", "candidate": null, "proofs": [],
        "runs": [{
            "id": "a1", "flow": "attempt", "revision": 1, "candidate": null, "ref": null,
            "status": "acknowledged", "withdrawn": false, "at": 1
        }]
    });
    for change in [working, edits] {
        fields
            .as_object_mut()
            .expect("an object")
            .extend(object(change));
    }
    row("task", "t1", rev, fields)
}

fn terms() -> Vec<Row> {
    let mut repo = row(
        "repo",
        "orchard",
        1,
        json!({
            "name": "Orchard", "base": BASE, "branch": null, "excluded": 0, "where": "This Mac",
            "ready": true, "reason": null
        }),
    );
    let mut route = row(
        "route",
        "opus",
        1,
        json!({
            "name": "Opus", "provider": "anthropic", "model": "opus", "effort": "high",
            "account": "Main", "payer": "Plan", "destination": "US", "role": "build",
            "ready": true, "reason": null
        }),
    );
    // These two rows carry their revision only in the envelope.
    repo.row.remove("rev");
    route.row.remove("rev");
    vec![repo, route]
}

/// The documented row of attachments with some fields replaced.
fn trays(rev: u64, edits: Value) -> Row {
    let mut fields: Value =
        serde_json::from_str(examples(TRAY, "row")[0]).expect("the documented row");
    fields
        .as_object_mut()
        .expect("an object")
        .extend(object(edits));
    row("trays", "t1", rev, fields)
}

fn send(model: &mut Model, frame: HostFrame) -> Result<Option<String>, Fault> {
    let text = encode_host(&frame).expect("a valid frame");
    let reply = model.apply(decode_host(text).expect("a canonical frame"))?;
    Ok(reply.map(|reply| encode_client(&reply).expect("a valid reply")))
}

fn snapshot(cursor: &str, rows: Vec<Row>) -> HostFrame {
    HostFrame::Snapshot {
        epoch: "e1".into(),
        cursor: cursor.into(),
        part: 0,
        parts: 1,
        rows,
    }
}

fn delta(from: &str, to: &str, row: Row, kept: bool) -> HostFrame {
    HostFrame::Delta {
        epoch: "e1".into(),
        from: from.into(),
        to: to.into(),
        changes: vec![Change {
            table: row.table,
            id: row.id,
            rev: row.rev,
            row: kept.then_some(row.row),
        }],
    }
}

fn acked(cursor: &str) -> Result<Option<String>, Fault> {
    Ok(Some(format!(r#"{{"cursor":"{cursor}","t":"ack"}}"#)))
}

/// A connected client whose host takes follow-ups and queued ones, and the Tray as `state` says.
fn host(door: Door, state: CapabilityState, more: Vec<Row>) -> Model {
    let proven = |id: &str| Capability {
        id: id.into(),
        state: CapabilityState::Proven,
    };
    let hello = HostFrame::Welcome {
        proto: Proto,
        epoch: "e1".into(),
        door,
        capabilities: vec![
            proven(FOLLOW_UP_CAPABILITY),
            proven(QUEUE_CAPABILITY),
            Capability {
                id: TRAY_CAPABILITY.into(),
                state,
            },
        ],
    };
    let mut model = Model::default();
    assert_eq!(send(&mut model, hello), Ok(None));
    let mut rows = vec![task(5, json!({}))];
    rows.extend(terms());
    rows.extend(more);
    assert_eq!(send(&mut model, snapshot("c1", rows)), acked("c1"));
    model
}

fn live() -> Model {
    host(Door::Person, CapabilityState::Proven, Vec::new())
}

fn bound(revision: u64) -> Subject {
    Subject {
        task: "t1".into(),
        revision,
    }
}

fn start(text: &str) -> Command<'_> {
    Command::Start {
        repo: "orchard",
        base: BASE,
        route: "opus",
        text,
    }
}

fn follow_up(revision: u64, text: &str) -> Command<'_> {
    Command::FollowUp {
        expect: bound(revision),
        route: "opus",
        text,
    }
}

fn queue(revision: u64, text: &str) -> Command<'_> {
    Command::Queue {
        expect: bound(revision),
        route: "opus",
        text,
    }
}

fn with<'a>(tray: &'a TrayContents, command: Command<'a>) -> Command<'a> {
    Command::WithTray {
        tray,
        command: Box::new(command),
    }
}

/// The frame as the host reads it.
fn sent(model: &Model, command: Command<'_>) -> Result<Value, Rejection> {
    let frame = model.command("r1", command)?;
    let text = encode_client(&frame).expect("a valid frame");
    Ok(serde_json::from_str(&text).expect("JSON"))
}

fn note(text: &str) -> TrayEntry {
    TrayEntry::Note {
        label: "Review notes".into(),
        text: text.into(),
    }
}

fn file(path: &str) -> TrayEntry {
    TrayEntry::File {
        role: TrayRole::Reference,
        path: path.into(),
        text: format!("// {path}\n"),
    }
}

/// An attachment of exactly this many bytes.
fn sized(bytes: usize) -> TrayContents {
    let empty = TrayContents::new(vec![note("")]).check().expect("valid");
    TrayContents::new(vec![note(&"a".repeat(bytes - empty))])
}

#[test]
fn the_documented_frames_are_what_this_client_sends() {
    let documented: Vec<(Value, TrayContents)> = examples(TRAY, "submit")
        .into_iter()
        .map(|line| {
            let frame = decode_client(line).expect("a canonical frame");
            assert!(matches!(frame, ClientFrame::Submit { .. }));
            let value: Value = serde_json::from_str(line).expect("JSON");
            let text = canonical(&value["payload"]["tray"]).expect("canonical");
            let tray = TrayContents::read(&text).expect("an attachment");
            (value, tray)
        })
        .collect();
    let model = live();
    // The last example queues behind the revision that the second one made.
    let mut revised = live();
    let next = task(
        6,
        json!({
            "revision": 2, "updated": 2,
            "runs": [{
                "id": "a2", "flow": "attempt", "revision": 2, "candidate": null, "ref": null,
                "status": "acknowledged", "withdrawn": false, "at": 1
            }]
        }),
    );
    assert_eq!(
        send(&mut revised, delta("c1", "c2", next, true)),
        acked("c2")
    );
    let commands = [
        (&model, start("Make project slugs unique")),
        (&model, follow_up(1, "Please address this")),
        (&revised, queue(2, "Then document it")),
    ];
    assert_eq!(documented.len(), commands.len());
    for ((mut expected, tray), (model, command)) in documented.into_iter().zip(commands) {
        expected["req"] = "r1".into();
        assert_eq!(sent(model, with(&tray, command)), Ok(expected));
    }
}

#[test]
fn an_attachment_leaves_the_words_and_their_limit_alone() {
    let model = live();
    let tray = sized(MAX_TRAY_BYTES);
    assert_eq!(tray.check(), Ok(MAX_TRAY_BYTES));

    let full = "x".repeat(MAX_TEXT_BYTES);
    let frame = sent(&model, with(&tray, start(&full))).expect("both limits hold at once");
    assert_eq!(frame["payload"]["text"], full.as_str());
    let alone = sent(&model, start(&full)).expect("the words fit");
    let mut rest = frame;
    object_mut(&mut rest["payload"]).remove("tray");
    assert_eq!(rest, alone, "only the one field is new");

    // A control character takes six bytes on the wire, and both limits together still fit there.
    let widest = format!("x{}", "\u{1}".repeat(MAX_TEXT_BYTES - 1));
    assert!(sent(&model, with(&tray, start(&widest))).is_ok());

    let room = MAX_TEXT_BYTES - model.task("t1").unwrap().text.len() - FOLLOW_UP_SEPARATOR.len();
    let (fits, over) = ("x".repeat(room), "x".repeat(room + 1));
    for command in [follow_up(1, &fits), queue(1, &fits)] {
        assert!(sent(&model, with(&tray, command)).is_ok());
    }
    let longer = format!("{full}x");
    for command in [start(&longer), follow_up(1, &over), queue(1, &over)] {
        assert_eq!(
            sent(&model, with(&tray, command)),
            Err(Rejection::TextTooLong)
        );
    }
}

fn object_mut(value: &mut Value) -> &mut JsonObject {
    value.as_object_mut().expect("an object")
}

#[test]
fn a_quoted_source_reference_goes_along_and_one_in_the_words_does_not() {
    let model = live();
    let reference = format!("[Source src/other.ts:1 · orchard@{BASE}]");
    let quoted = TrayContents::new(vec![
        note(&format!("Copied from {reference} and [Source src/")),
        file("src/slug.ts"),
    ]);
    for command in [start("Go"), follow_up(1, "Go"), queue(1, "Go")] {
        let frame = sent(&model, with(&quoted, command)).expect("a quotation is only text");
        assert_eq!(frame["payload"]["text"], "Go");
        let text = frame["payload"]["tray"]["entries"][0]["text"]
            .as_str()
            .expect("the note");
        assert!(text.contains(&reference), "nothing was taken out");
    }
    let plain = TrayContents::new(vec![note("x")]);
    for command in [follow_up(1, &reference), queue(1, &reference)] {
        assert_eq!(
            sent(&model, with(&plain, command)),
            Err(Rejection::FollowUpSource)
        );
    }
}

#[test]
fn each_refusal_names_its_own_reason() {
    let tray = TrayContents::new(vec![note("x")]);
    let model = live();
    assert!(model.supports_tray());
    let unknown = Command::FollowUp {
        expect: Subject {
            task: "t9".into(),
            revision: 1,
        },
        route: "opus",
        text: "Go",
    };
    for (command, why) in [
        // The command is judged first, as it is by the host.
        (unknown, Rejection::TaskMissing),
        (follow_up(2, "Go"), Rejection::Changed),
        (queue(2, "Go"), Rejection::Changed),
        (start(" "), Rejection::TextMissing),
        // These replace the words or take no message at all, so none of them brings context.
        (
            Command::Revise {
                expect: bound(1),
                route: "opus",
                text: "Go",
            },
            Rejection::TrayInvalid,
        ),
        (Command::Stop { expect: bound(1) }, Rejection::TrayInvalid),
        (with(&tray, start("Go")), Rejection::TrayInvalid),
    ] {
        assert_eq!(sent(&model, with(&tray, command)), Err(why));
    }

    for state in [CapabilityState::Absent, CapabilityState::Configured] {
        let old = host(Door::Person, state, Vec::new());
        assert!(!old.supports_tray());
        assert_eq!(
            sent(&old, with(&tray, start("Go"))),
            Err(Rejection::TrayUnavailable)
        );
        assert!(sent(&old, start("Go")).is_ok(), "the words alone still go");
    }
    let agent = host(Door::Frame, CapabilityState::Proven, Vec::new());
    assert!(!agent.supports_tray());
    assert_eq!(
        sent(&agent, with(&tray, start("Go"))),
        Err(Rejection::PersonOnly)
    );

    let over = sized(MAX_TRAY_BYTES + 1);
    assert_eq!(
        sent(&model, with(&over, start("Go"))),
        Err(Rejection::TrayTooLarge)
    );
    let mut closed = live();
    closed.disconnect();
    assert!(!closed.supports_tray());
    assert_eq!(
        sent(&closed, with(&tray, start("Go"))),
        Err(Rejection::NotLive)
    );
}

#[test]
fn a_damaged_attachment_never_leaves_this_client() {
    let model = live();
    let labelled = |label: &str| {
        TrayContents::new(vec![TrayEntry::Rule {
            label: label.into(),
            text: "x".into(),
        }])
    };
    let at = |path: &str| TrayContents::new(vec![file(path)]);
    let long = "a".repeat(161);
    let deep = "a".repeat(513);
    let mut bad = vec![
        TrayContents::new(Vec::new()),
        TrayContents::new(vec![note("x"); MAX_TRAY_ENTRIES + 1]),
        TrayContents::new(vec![file("a.ts"), file("a.ts")]),
        TrayContents::new(vec![note("a\0b")]),
    ];
    let labels = [
        "",
        " x",
        "x ",
        "a\nb",
        "a\u{202e}b",
        "\u{feff}a",
        long.as_str(),
    ];
    bad.extend(labels.map(labelled));
    let paths = [
        "",
        "/etc/hosts",
        "../a.ts",
        "./a.ts",
        "src//a.ts",
        "src/",
        "src/.env",
        "src\\a.ts",
        "src/ a.ts",
        "src/a\u{202e}.ts",
        deep.as_str(),
    ];
    bad.extend(paths.map(at));
    for tray in bad {
        assert_eq!(
            sent(&model, with(&tray, start("Go"))),
            Err(Rejection::TrayInvalid)
        );
    }
    for good in [
        TrayContents::new(vec![note("x"); MAX_TRAY_ENTRIES]),
        labelled(&long[1..]),
        at(&deep[1..]),
        at("src/日本語.ts"),
        at("src/$post (1)/[id].tsx"),
    ] {
        assert!(sent(&model, with(&good, start("Go"))).is_ok());
    }

    // What the host stored reads back whole, and no other stored text passes for an attachment.
    let tray = TrayContents::new(vec![note("x"), file("a.ts")]);
    let frame = sent(&model, with(&tray, start("Go"))).unwrap();
    let stored = canonical(&frame["payload"]["tray"]).unwrap();
    assert_eq!(TrayContents::read(&stored), Some(tray));
    for text in [
        "",
        "null",
        "diff --git a/a b/a",
        r#"{"entries":[],"version":1}"#,
        r#"{"entries":[{"kind":"note","label":"x","text":"x"}],"version":2}"#,
        r#"{"entries":[{"kind":"note","label":"x","text":"x","more":1}],"version":1}"#,
        r#"{"entries":[{"digest":"x","kind":"file","path":"a.ts","role":"reference"}],"version":1}"#,
    ] {
        assert_eq!(TrayContents::read(text), None, "{text}");
    }
}

#[test]
fn a_row_says_what_was_attached_and_changes_nothing_about_the_task() {
    let mut model = live();
    let before = model.task("t1").unwrap().clone();
    assert_eq!(model.trays("t1"), None);
    assert_eq!(
        send(&mut model, delta("c1", "c2", trays(3, json!({})), true)),
        acked("c2")
    );
    assert_eq!(model.task("t1"), Some(&before));
    assert_eq!(model.trays("t2"), None);
    let shown = model.trays("t1").expect("the row");
    assert_eq!(
        serde_json::to_value(shown).unwrap(),
        Value::Object(trays(3, json!({})).row)
    );
    let all: Vec<(u64, &str, u64)> = shown
        .all()
        .map(|facts| (facts.files, facts.names[0].as_str(), facts.unnamed()))
        .collect();
    assert_eq!(
        all,
        [
            (2, "Slugs", 0),
            (0, "Review notes", 0),
            (0, "Failing test", 0)
        ],
        "the one that waits comes last"
    );

    // Like every row, this one stays readable without a connection.
    model.disconnect();
    assert!(model.trays("t1").is_some());
}

#[test]
fn a_full_task_still_takes_words() {
    let tray = TrayContents::new(vec![note("x")]);
    let entry = trays(3, json!({})).row["sent"][0].clone();
    let sent_at = |revision: usize, bytes: usize| {
        let mut entry = entry.clone();
        entry["revision"] = revision.into();
        entry["bytes"] = bytes.into();
        entry
    };
    let many: Vec<Value> = (1..=MAX_TRAYS).map(|at| sent_at(at, 300)).collect();
    let large: Vec<Value> = (1..=4).map(|at| sent_at(at, MAX_TRAY_BYTES)).collect();
    for (before, expected) in [
        (&many[..], Err(Rejection::TrayFull)),
        (&many[1..], Ok(())),
        (&large[..], Err(Rejection::TrayFull)),
        (&large[1..], Ok(())),
    ] {
        let row = trays(4, json!({ "sent": before, "queued": null }));
        let model = host(Door::Person, CapabilityState::Proven, vec![row]);
        for (command, alone) in [
            (follow_up(1, "Go"), follow_up(1, "Go")),
            (queue(1, "Go"), queue(1, "Go")),
        ] {
            let answer = sent(&model, with(&tray, command)).map(|_| ());
            assert_eq!(answer, expected);
            assert!(sent(&model, alone).is_ok());
        }
        assert!(
            sent(&model, with(&tray, start("Go"))).is_ok(),
            "new work starts with nothing"
        );
    }
}

#[test]
fn unreadable_rows_never_partially_apply() {
    let mut invalid = Vec::new();
    for key in ["id", "rev", "sent", "queued"] {
        let mut row = trays(3, json!({}));
        row.row.remove(key);
        invalid.push(row);
    }
    let documented = trays(3, json!({})).row;
    let first = documented["sent"][0].clone();
    for change in [
        json!({ "id": "t2" }),
        json!({ "rev": 4 }),
        json!({ "more": 1 }),
        json!({ "sent": null }),
        json!({ "sent": [documented["queued"]] }),
        json!({ "sent": [first, first] }),
        json!({ "queued": first }),
        json!({ "queued": "q1" }),
    ] {
        let mut row = trays(3, json!({}));
        row.row.extend(object(change));
        invalid.push(row);
    }
    for change in [
        json!({ "digest": "x" }),
        json!({ "digest": "A".repeat(64) }),
        json!({ "bytes": 0 }),
        json!({ "bytes": MAX_TRAY_BYTES + 1 }),
        json!({ "files": 0, "blocks": 0, "names": [] }),
        json!({ "files": MAX_TRAY_ENTRIES }),
        json!({ "names": [] }),
        json!({ "names": ["Slugs", "src/slug.ts", " "] }),
        json!({ "names": ["Slugs", "src/slug.ts", "a\u{202e}b"] }),
        json!({ "revision": 0 }),
        json!({ "text": "x" }),
    ] {
        let mut entry = first.clone();
        object_mut(&mut entry).extend(object(change));
        invalid.push(trays(3, json!({ "sent": [entry] })));
    }
    let many: Vec<Value> = (1..=MAX_TRAYS + 1)
        .map(|revision| {
            let mut entry = first.clone();
            entry["revision"] = revision.into();
            entry
        })
        .collect();
    invalid.push(trays(3, json!({ "sent": many, "queued": null })));

    let mut model = host(
        Door::Person,
        CapabilityState::Proven,
        vec![trays(2, json!({ "queued": null }))],
    );
    for row in invalid {
        let rows = vec![task(6, json!({})), row];
        assert_eq!(
            send(&mut model, snapshot("c2", rows)),
            Err(Fault::Row("trays"))
        );
        assert_eq!(model.trays("t1").unwrap().rev, 2);
        assert_eq!(model.task("t1").unwrap().rev, 5);
    }
    let rows = vec![task(5, json!({})), trays(3, json!({}))];
    assert_eq!(send(&mut model, snapshot("c2", rows)), acked("c2"));
    // The host never takes one back, so a deletion is damage and not news.
    assert_eq!(
        send(&mut model, delta("c2", "c3", trays(4, json!({})), false)),
        Err(Fault::Row("trays"))
    );
    assert_eq!(model.trays("t1").unwrap().rev, 3);
}

#[test]
fn debug_output_keeps_the_text_private() {
    let tray = TrayContents::new(vec![note("Private words"), file("src/private.ts")]);
    let logged = format!("{tray:?}");
    for private in ["Private words", "private.ts"] {
        assert!(!logged.contains(private), "{logged}");
    }
}
