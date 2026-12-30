//! Drives the model with encoded frames and the row documented in `protocol/TASKS.md`.

use serde_json::{Value, json};
use studio_model::{
    APPS_CAPABILITY, AUTO_BRANCH, AppBlock, AppView, Command, Fault, Found, Label, Lookup,
    MAX_CATALOG, MAX_FILTER_BYTES, MAX_TEXT_BYTES, Model, Phase, Rejection, Route, Status,
};
use studio_wire::{
    AUDIO_CAPABILITY, Capability, CapabilityState, Change, Door, HostFrame, JsonObject, Proto, Row,
    Subject, decode_host, encode_client, encode_host,
};

const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
const CANDIDATE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SUBJECT: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

fn object(value: Value) -> JsonObject {
    match value {
        Value::Object(fields) => fields,
        _ => panic!("a row is an object"),
    }
}

fn documented() -> JsonObject {
    let document = include_str!("../../../protocol/TASKS.md");
    let (_, rest) = document.split_once("```row\n").expect("a row example");
    let line = rest.lines().next().expect("a row");
    object(serde_json::from_str(line).expect("JSON"))
}

fn row(table: &str, id: &str, rev: u64, fields: JsonObject) -> Row {
    Row {
        table: table.into(),
        id: id.into(),
        rev,
        row: fields,
    }
}

/// The documented task under another identity, with some fields replaced.
fn task(id: &str, rev: u64, edits: Value) -> Row {
    let mut fields = documented();
    fields.extend(object(json!({ "id": id, "rev": rev })));
    fields.extend(object(edits));
    row("task", id, rev, fields)
}

fn route(id: &str, role: &str) -> Row {
    let fields = json!({
        "id": id, "name": "Opus", "provider": "anthropic", "model": "opus", "effort": "high",
        "account": "Main", "payer": "Plan", "destination": "US", "role": role, "ready": true,
        "reason": null
    });
    row("route", id, 1, object(fields))
}

fn repo() -> Row {
    let fields = json!({
        "id": "orchard", "name": "Orchard", "base": BASE, "branch": null, "excluded": 2,
        "where": "This Mac", "ready": true, "reason": null
    });
    row("repo", "orchard", 1, object(fields))
}

fn put(row: Row) -> Change {
    Change {
        table: row.table,
        id: row.id,
        rev: row.rev,
        row: Some(row.row),
    }
}

fn gone(id: &str) -> Change {
    Change {
        table: "task".into(),
        id: id.into(),
        rev: 9,
        row: None,
    }
}

fn welcome(epoch: &str, door: Door) -> HostFrame {
    HostFrame::Welcome {
        proto: Proto,
        epoch: epoch.into(),
        door,
        capabilities: vec![Capability {
            id: AUDIO_CAPABILITY.into(),
            state: CapabilityState::Proven,
        }],
    }
}

fn snapshot(cursor: &str, part: u64, parts: u64, rows: Vec<Row>) -> HostFrame {
    HostFrame::Snapshot {
        epoch: "e1".into(),
        cursor: cursor.into(),
        part,
        parts,
        rows,
    }
}

fn delta(from: &str, to: &str, changes: Vec<Change>) -> HostFrame {
    HostFrame::Delta {
        epoch: "e1".into(),
        from: from.into(),
        to: to.into(),
        changes,
    }
}

/// Sends a frame through its wire encoding and returns the encoded reply.
fn send(model: &mut Model, frame: HostFrame) -> Result<Option<String>, Fault> {
    let text = encode_host(&frame).expect("a valid frame");
    let reply = model.apply(decode_host(text).expect("a canonical frame"))?;
    Ok(reply.map(|reply| encode_client(&reply).expect("a valid reply")))
}

fn acked(cursor: &str) -> Result<Option<String>, Fault> {
    Ok(Some(format!(r#"{{"cursor":"{cursor}","t":"ack"}}"#)))
}

fn live(door: Door) -> Model {
    let mut model = Model::default();
    assert_eq!(send(&mut model, welcome("e1", door)), Ok(None));
    let rows = vec![
        task("t1", 5, json!({})),
        task("t2", 1, json!({})),
        repo(),
        route("build", "build"),
        route("judge", "review"),
    ];
    assert_eq!(send(&mut model, snapshot("c1", 0, 1, rows)), acked("c1"));
    assert_eq!(model.status(), Status::Live);
    model
}

fn ids(model: &Model) -> Vec<&str> {
    model.tasks().iter().map(|task| task.id.as_str()).collect()
}

fn cursor(model: &Model) -> Option<&str> {
    model.resume().map(|held| held.cursor.as_str())
}

fn bound(revision: u64) -> Subject {
    Subject {
        task: "t1".into(),
        revision,
    }
}

fn start<'a>(base: &'a str, route: &'a str, text: &'a str) -> Command<'a> {
    Command::Start {
        repo: "orchard",
        base,
        route,
        text,
    }
}

fn propose(candidate: &str) -> Command<'_> {
    Command::Propose {
        expect: bound(1),
        candidate,
    }
}

fn press<'a>(revision: u64, decision: &'a str, subject: &'a str) -> Command<'a> {
    Command::Press {
        expect: bound(revision),
        decision,
        subject,
    }
}

fn sent(model: &Model, command: Command<'_>) -> Result<Value, Rejection> {
    let frame = model.command("r1", command)?;
    let text = encode_client(&frame).expect("a valid frame");
    Ok(serde_json::from_str(&text).expect("JSON"))
}

#[test]
fn the_documented_row_survives_typing() {
    let model = live(Door::Person);
    let task = model.task("t1").expect("the task");
    let same = serde_json::to_value(task).expect("JSON");
    assert_eq!(same, Value::Object(documented()));
    assert_eq!(task.phase, Phase::Deciding);
    assert_eq!(task.evidence.label, Label::Verified);
    assert_eq!(task.binding(), bound(1));

    let repo = model.repo("orchard").expect("the repository");
    assert_eq!(
        serde_json::to_value(repo).expect("JSON")["where"],
        "This Mac"
    );

    let logged = format!("{task:?} {repo:?} {:?}", model.routes());
    for private in ["slugs", "This Mac", "Main", "Plan"] {
        assert!(!logged.contains(private));
    }
}

#[test]
fn a_partial_snapshot_keeps_the_earlier_rows() {
    let mut model = live(Door::Person);
    let first = || vec![task("t3", 1, json!({}))];
    assert_eq!(send(&mut model, snapshot("c2", 0, 2, first())), Ok(None));
    assert_eq!(model.status(), Status::Syncing);
    assert_eq!(ids(&model), ["t1", "t2"]);
    let stop = Command::Stop { expect: bound(1) };
    assert_eq!(sent(&model, stop), Err(Rejection::NotLive));

    let resync = HostFrame::Resync {
        reason: "overflow".into(),
    };
    assert_eq!(send(&mut model, resync), Ok(None));
    assert_eq!(model.status(), Status::Stale(Fault::Resync));
    assert_eq!(send(&mut model, snapshot("c2", 1, 2, vec![])), Ok(None));
    assert_eq!(ids(&model), ["t1", "t2"]);

    // The next complete snapshot recovers. Listed tasks keep their order whatever it sends.
    let last = vec![task("t2", 2, json!({})), task("t1", 6, json!({}))];
    assert_eq!(send(&mut model, snapshot("c3", 0, 2, first())), Ok(None));
    assert_eq!(send(&mut model, snapshot("c3", 1, 2, last)), acked("c3"));
    assert_eq!(ids(&model), ["t1", "t2", "t3"]);
    assert_eq!(model.task("t1").map(|task| task.rev), Some(6));
    assert!(model.repos().is_empty());
    assert!(model.is_live());
}

#[test]
fn an_unreadable_snapshot_replaces_nothing() {
    let mut incomplete = task("t3", 1, json!({}));
    incomplete.row.remove("note");
    let unreadable = [
        incomplete,
        task("t3", 1, json!({ "phase": "paused" })),
        task("t3", 1, json!({ "rev": 2 })),
        task("t3", 1, json!({ "id": "t4" })),
        task("t3", 1, json!({ "extra": true })),
        task("t3", 1, json!({ "updated": 2 })),
        task("t3", 1, json!({ "branch": "../main" })),
        // The first part already named this task.
        task("t1", 5, json!({})),
    ];
    for row in unreadable {
        let mut model = live(Door::Person);
        let first = vec![task("t1", 5, json!({}))];
        assert_eq!(send(&mut model, snapshot("c2", 0, 2, first)), Ok(None));
        let reply = send(&mut model, snapshot("c2", 1, 2, vec![row]));
        assert_eq!(reply, Err(Fault::Row("task")));
        assert_eq!(model.status(), Status::Stale(Fault::Row("task")));
        assert_eq!(ids(&model), ["t1", "t2"]);
        assert_eq!(cursor(&model), Some("c1"));
    }
}

#[test]
fn snapshot_parts_must_fit_together() {
    for misfit in [
        snapshot("c3", 1, 3, vec![]),
        snapshot("c2", 2, 3, vec![]),
        snapshot("c2", 1, 2, vec![]),
        delta("c1", "c2", vec![]),
    ] {
        let mut model = live(Door::Person);
        assert_eq!(send(&mut model, snapshot("c2", 0, 3, vec![])), Ok(None));
        assert_eq!(send(&mut model, misfit), Err(Fault::Gap));
        // The rest of the broken snapshot is not reported again.
        assert_eq!(send(&mut model, snapshot("c2", 1, 3, vec![])), Ok(None));
        assert_eq!(model.status(), Status::Stale(Fault::Gap));
        assert_eq!(ids(&model), ["t1", "t2"]);
    }
}

#[test]
fn a_delta_applies_completely_or_not_at_all() {
    let mut model = live(Door::Person);
    let changes = vec![
        gone("t1"),
        put(task("t2", 2, json!({ "note": "Reading the schema" }))),
        put(task("t3", 1, json!({}))),
        put(row("weather", "w1", 1, JsonObject::new())),
    ];
    assert_eq!(send(&mut model, delta("c1", "c2", changes)), acked("c2"));
    assert_eq!(ids(&model), ["t2", "t3"]);
    assert!(model.task("t1").is_none());
    assert_eq!(model.task("t2").map(|task| task.rev), Some(2));
    assert_eq!(model.task("t3").map(|task| task.rev), Some(1));
    assert_eq!(model.repos().len(), 1);

    let changes = vec![
        gone("t2"),
        put(task("t3", 2, json!({}))),
        put(route("build", "pilot")),
    ];
    let reply = send(&mut model, delta("c2", "c3", changes));
    assert_eq!(reply, Err(Fault::Row("route")));
    assert_eq!(ids(&model), ["t2", "t3"]);
    assert_eq!(model.task("t3").map(|task| task.rev), Some(1));
    assert_eq!(cursor(&model), Some("c2"));
}

#[test]
fn a_gap_needs_a_complete_snapshot() {
    let mut model = live(Door::Person);
    let late = delta("c2", "c3", vec![gone("t1")]);
    assert_eq!(send(&mut model, late), Err(Fault::Gap));
    let fitting = delta("c1", "c2", vec![gone("t1")]);
    assert_eq!(send(&mut model, fitting), Ok(None));
    assert_eq!(model.status(), Status::Stale(Fault::Gap));
    assert_eq!(ids(&model), ["t1", "t2"]);

    assert_eq!(send(&mut model, snapshot("c3", 0, 1, vec![])), acked("c3"));
    assert!(model.tasks().is_empty());
    assert!(model.is_live());
}

#[test]
fn a_connection_ends_without_losing_the_view() {
    let mut model = live(Door::Person);
    let audio = |model: &Model| model.capability(AUDIO_CAPABILITY);
    assert_eq!(audio(&model), CapabilityState::Proven);
    assert_eq!(model.capability("voice"), CapabilityState::Absent);

    model.disconnect();
    assert_eq!(model.status(), Status::Offline);
    assert_eq!(audio(&model), CapabilityState::Absent);
    assert_eq!(send(&mut model, snapshot("c2", 0, 1, vec![])), Ok(None));
    assert_eq!(ids(&model), ["t1", "t2"]);
    let stop = Command::Stop { expect: bound(1) };
    assert_eq!(sent(&model, stop), Err(Rejection::NotLive));

    // A host that still knows the cursor may continue from it.
    assert_eq!(send(&mut model, welcome("e1", Door::Person)), Ok(None));
    assert_eq!(model.status(), Status::Syncing);
    let missed = delta("c1", "c2", vec![gone("t1")]);
    assert_eq!(send(&mut model, missed), acked("c2"));
    assert_eq!(ids(&model), ["t2"]);

    // Rows from another epoch stay visible and cannot be continued.
    model.disconnect();
    assert_eq!(send(&mut model, welcome("e2", Door::Person)), Ok(None));
    let foreign = delta("c2", "c3", vec![gone("t2")]);
    assert_eq!(send(&mut model, foreign), Err(Fault::Epoch));
    assert_eq!(ids(&model), ["t2"]);
}

#[test]
fn commands_carry_what_was_selected() {
    let model = live(Door::Person);
    let text = "Make slugs unique within each tenant";
    let payload = json!({
        "base": BASE, "branch": AUTO_BRANCH, "repo": "orchard", "route": "build", "text": text
    });
    let frame = json!({ "payload": payload, "req": "r1", "t": "submit", "tag": "task.start" });
    assert_eq!(sent(&model, start(BASE, "build", text)), Ok(frame));

    let revise = Command::Revise {
        expect: bound(1),
        route: "build",
        text,
    };
    let recheck = Command::Recheck {
        expect: bound(1),
        candidate: CANDIDATE,
    };
    let deny = Command::Deny {
        expect: bound(1),
        decision: "d1",
    };
    let branch = "smithers/slugs";
    for (command, tag, payload, revision) in [
        (
            revise,
            "task.revise",
            json!({ "route": "build", "text": text }),
            1,
        ),
        (
            recheck,
            "task.recheck",
            json!({ "candidate": CANDIDATE }),
            1,
        ),
        (
            propose(CANDIDATE),
            "task.propose",
            json!({ "branch": branch, "candidate": CANDIDATE }),
            1,
        ),
        (deny, "task.deny", json!({ "decision": "d1" }), 1),
        // Stop works from an old screen.
        (
            Command::Stop { expect: bound(0) },
            "task.stop",
            json!({}),
            0,
        ),
    ] {
        let expect = json!({ "revision": revision, "task": "t1" });
        let frame = json!({
            "expect": expect, "payload": payload, "req": "r1", "t": "submit", "tag": tag
        });
        assert_eq!(sent(&model, command), Ok(frame));
    }

    let frame = json!({ "decision": "d1", "req": "r1", "subject": SUBJECT, "t": "press" });
    assert_eq!(sent(&model, press(1, "d1", SUBJECT)), Ok(frame));
}

#[test]
fn commands_are_rejected_with_a_reason() {
    let mut model = live(Door::Person);
    let long = "x".repeat(MAX_TEXT_BYTES + 1);
    let unknown = Command::Stop {
        expect: Subject {
            task: "t9".into(),
            revision: 1,
        },
    };
    for (command, reason) in [
        (start(SUBJECT, "build", "Go"), Rejection::Changed),
        (start(BASE, "other", "Go"), Rejection::RouteUnavailable),
        (start(BASE, "judge", "Go"), Rejection::RouteRole),
        (start(BASE, "build", " \u{feff}\n"), Rejection::TextMissing),
        (start(BASE, "build", &long), Rejection::TextTooLong),
        (unknown, Rejection::TaskMissing),
        (propose(SUBJECT), Rejection::Changed),
        (press(2, "d1", SUBJECT), Rejection::Changed),
        (press(1, "d2", SUBJECT), Rejection::DecisionClosed),
        (press(1, "d1", CANDIDATE), Rejection::Changed),
    ] {
        assert_eq!(sent(&model, command), Err(reason));
    }
    assert!(sent(&model, start(BASE, "build", &long[1..])).is_ok());

    let edits = json!({ "blocked": "proof_failed", "decision": null, "phase": "review" });
    let changes = vec![put(task("t1", 6, edits))];
    assert_eq!(send(&mut model, delta("c1", "c2", changes)), acked("c2"));
    let blocked = Rejection::Blocked("proof_failed".into());
    assert_eq!(sent(&model, propose(CANDIDATE)), Err(blocked));
    let closed = sent(&model, press(1, "d1", SUBJECT));
    assert_eq!(closed, Err(Rejection::DecisionClosed));
}

#[test]
fn follow_ups_bind_the_same_route_and_send_only_the_new_message() {
    fn message<'a>(revision: u64, route: &'a str, text: &'a str) -> Command<'a> {
        Command::FollowUp {
            expect: bound(revision),
            route,
            text,
        }
    }

    let text = "Keep the existing URLs, too 🌱";
    let send_next = |model: &Model| sent(model, message(3, "opus", text));
    let frame = stating(Door::Frame, "task.followup", CapabilityState::Proven);
    assert_eq!(send_next(&frame), Err(Rejection::PersonOnly));
    for state in [CapabilityState::Absent, CapabilityState::Configured] {
        let model = stating(Door::Person, "task.followup", state);
        assert_eq!(send_next(&model), Err(Rejection::FollowUpUnavailable));
    }
    let mut model = stating(Door::Person, "task.followup", CapabilityState::Proven);
    assert_eq!(send_next(&model), Err(Rejection::FollowUpClosed));
    let edits = json!({ "revision": 3, "updated": 3, "decision": null, "phase": "working" });
    let rows = vec![
        task("t1", 6, edits),
        route("opus", "build"),
        route("other", "build"),
    ];
    assert_eq!(send(&mut model, snapshot("c2", 0, 1, rows)), acked("c2"));
    assert_eq!(
        send_next(&model),
        Ok(json!({
            "t": "submit", "req": "r1", "tag": "task.followup",
            "expect": {"task": "t1", "revision": 3},
            "payload": {"route": "opus", "text": text}
        }))
    );
    let scope = &model.task("t1").unwrap().text;
    let limit = MAX_TEXT_BYTES - scope.len() - "\n\nFollow-up:\n".len();
    let fits = "x".repeat(limit);
    assert!(sent(&model, message(3, "opus", &fits)).is_ok());
    let over = format!("{}🌱", &fits[..limit - 3]);
    for (command, why) in [
        (message(2, "opus", text), Rejection::Changed),
        (message(3, "other", text), Rejection::Changed),
        (message(3, "opus", " \u{feff}\n"), Rejection::TextMissing),
        (message(3, "opus", &over), Rejection::TextTooLong),
        (message(3, "opus", "[Source x:1"), Rejection::FollowUpSource),
    ] {
        assert_eq!(sent(&model, command), Err(why));
    }
    let mut changed = model.task("t1").unwrap().clone();
    changed.phase = Phase::Review;
    assert!(model.allows_follow_up(&changed));
    changed.stop_requested = true;
    assert!(!model.allows_follow_up(&changed));
    changed.stop_requested = false;
    changed.applied = Some(studio_model::Applied {
        revision: 3,
        candidate: CANDIDATE.into(),
        branch: "smithers/slugs".into(),
        commit: BASE.into(),
        decision: "d1".into(),
    });
    assert!(!model.allows_follow_up(&changed));
    changed.applied.as_mut().unwrap().candidate = SUBJECT.into();
    assert!(model.allows_follow_up(&changed));
    for phase in [
        Phase::Stopped,
        Phase::Unknown,
        Phase::Applying,
        Phase::Applied,
    ] {
        changed.phase = phase;
        assert!(!model.allows_follow_up(&changed));
    }
    model.disconnect();
    assert_eq!(send_next(&model), Err(Rejection::NotLive));
}

#[test]
fn queued_instructions_are_optional_strict_and_private() {
    let mut model = live(Door::Person);
    let queued = json!({"id":"q1", "text":"Private message 🌱", "held":true});
    let held = task(
        "t1",
        6,
        json!({
            "phase":"stopped", "decision":null, "stopRequested":true, "queued":queued
        }),
    );
    let expected = held.row.clone();
    assert_eq!(
        send(&mut model, delta("c1", "c2", vec![put(held)])),
        acked("c2")
    );
    let shown = model.task("t1").unwrap();
    assert_eq!(
        serde_json::to_value(shown).unwrap(),
        Value::Object(expected)
    );
    assert!(!format!("{shown:?}").contains("Private message"));
    for invalid in [
        Value::Null,
        json!({"id":"q1", "text":"Next"}),
        json!({"id":"x x", "text":"Next", "held":false}),
        json!({"id":"prototype", "text":"Next", "held":false}),
        json!({"id":"q1", "text":"Next", "held":0}),
        json!({"id":"q1", "text":"Next", "held":false, "extra":1}),
        json!({"id":"q1", "text":" \u{feff}", "held":false}),
        json!({"id":"q1", "text":"x".repeat(MAX_TEXT_BYTES), "held":false}),
    ] {
        let bad = task("t1", 7, json!({"queued":invalid, "decision":null}));
        assert_eq!(
            send(&mut model, snapshot("c3", 0, 1, vec![bad])),
            Err(Fault::Row("task"))
        );
        assert_eq!(model.task("t1").unwrap().rev, 6);
    }
}

#[test]
fn queue_never_falls_back_to_steering_or_replaces_another_ticket() {
    let text = "Keep the URLs working.";
    let queue = |revision| Command::Queue {
        expect: bound(revision),
        route: "opus",
        text,
    };
    let replace = |revision, ticket| Command::ReplaceQueued {
        expect: bound(revision),
        ticket,
        route: "opus",
        text: "Then check the redirects 🌱",
    };
    let remove = |revision| Command::Unqueue {
        expect: bound(revision),
        ticket: "q1",
    };
    for (door, state, reason) in [
        (Door::Frame, CapabilityState::Proven, Rejection::PersonOnly),
        (
            Door::Person,
            CapabilityState::Absent,
            Rejection::QueueUnavailable,
        ),
        (
            Door::Person,
            CapabilityState::Configured,
            Rejection::QueueUnavailable,
        ),
    ] {
        let model = stating(door, "task.queue", state);
        assert_eq!(sent(&model, queue(3)), Err(reason.clone()));
        assert_eq!(sent(&model, replace(3, "q1")), Err(reason.clone()));
        assert_eq!(sent(&model, remove(3)), Err(reason));
    }
    let mut model = stating(Door::Person, "task.queue", CapabilityState::Proven);
    let working = json!({
        "revision":3, "updated":3, "decision":null, "phase":"working", "candidate":null, "proofs":[],
        "runs":[{"id":"prior", "flow":"attempt", "revision":2, "candidate":null, "ref":null,
                 "status":"acknowledged", "withdrawn":true, "at":0},
                {"id":"a1", "flow":"attempt", "revision":3, "candidate":null, "ref":null,
                 "status":"acknowledged", "withdrawn":false, "at":1}]
    });
    let rows = vec![
        task("t1", 6, working.clone()),
        route("opus", "build"),
        route("other", "build"),
    ];
    assert_eq!(send(&mut model, snapshot("c2", 0, 1, rows)), acked("c2"));
    assert_eq!(
        sent(&model, queue(3)),
        Ok(json!({
            "t":"submit", "req":"r1", "tag":"task.queue", "expect":{"task":"t1","revision":3},
            "payload":{"route":"opus", "text":text}
        }))
    );
    // A known withdrawn worker can coexist with a clean current attempt.
    // Neither an unknown outcome nor a withdrawn attempt alone qualifies.
    let mut changed = model.task("t1").unwrap().clone();
    assert!(model.allows_queue(&changed));
    for index in [0, 1] {
        changed.runs[index].status = studio_model::RunStatus::Unknown;
        assert!(!model.allows_queue(&changed));
        changed.runs[index].status = studio_model::RunStatus::Acknowledged;
    }
    changed.runs[1].withdrawn = true;
    assert!(!model.allows_queue(&changed));
    changed.runs[1].withdrawn = false;
    changed.runs[1].flow = studio_model::Flow::Apply;
    assert!(!model.allows_queue(&changed));
    assert_eq!(sent(&model, queue(2)), Err(Rejection::Changed));
    assert_eq!(sent(&model, remove(3)), Err(Rejection::Changed));
    assert_eq!(sent(&model, replace(3, "q1")), Err(Rejection::Changed));
    let limit = MAX_TEXT_BYTES - model.task("t1").unwrap().text.len() - "\n\nFollow-up:\n".len();
    let fits = "x".repeat(limit);
    let over = format!("{}🌱", &fits[..limit - 3]);
    let cases = [
        ("opus", fits.as_str(), Ok(())),
        ("opus", over.as_str(), Err(Rejection::TextTooLong)),
        ("opus", "  ", Err(Rejection::TextMissing)),
        ("other", text, Err(Rejection::Changed)),
        ("opus", "[Source src/x:1", Err(Rejection::FollowUpSource)),
    ];
    for (route, text, result) in cases.clone() {
        let command = Command::Queue {
            expect: bound(3),
            route,
            text,
        };
        assert_eq!(sent(&model, command).map(|_| ()), result);
    }
    let mut pending = working;
    pending["queued"] = json!({"id":"q1", "text":text, "held":false});
    let change = put(task("t1", 7, pending.clone()));
    assert_eq!(
        send(&mut model, delta("c2", "c3", vec![change])),
        acked("c3")
    );
    // A replacement names the original ticket. Its text fits in place of the old
    // message, even when appending both messages would overflow the scope.
    assert_eq!(
        sent(&model, replace(3, "q1")),
        Ok(json!({
            "t":"submit", "req":"r1", "tag":"task.replace_queued", "expect":{"task":"t1","revision":3},
            "payload":{"route":"opus", "ticket":"q1", "text":"Then check the redirects 🌱"}
        }))
    );
    for (route, text, result) in cases {
        let command = Command::ReplaceQueued {
            expect: bound(3),
            ticket: "q1",
            route,
            text,
        };
        assert_eq!(sent(&model, command).map(|_| ()), result);
    }
    assert_eq!(sent(&model, replace(2, "q1")), Err(Rejection::Changed));
    assert_eq!(sent(&model, replace(3, "q2")), Err(Rejection::Changed));
    let mut finished = model.task("t1").unwrap().clone();
    assert!(model.allows_replace_queued(&finished));
    finished.runs[1].withdrawn = true;
    assert!(!model.allows_replace_queued(&finished));
    assert_eq!(sent(&model, remove(2)), Err(Rejection::Changed));
    assert_eq!(
        sent(&model, remove(3)),
        Ok(json!({
            "t":"submit", "req":"r1", "tag":"task.unqueue", "expect":{"task":"t1","revision":3},
            "payload":{"ticket":"q1"}
        }))
    );
    for command in [
        queue(3),
        Command::FollowUp {
            expect: bound(3),
            route: "opus",
            text,
        },
        Command::Revise {
            expect: bound(3),
            route: "opus",
            text,
        },
        Command::Propose {
            expect: bound(3),
            candidate: CANDIDATE,
        },
        Command::Recheck {
            expect: bound(3),
            candidate: CANDIDATE,
        },
    ] {
        assert_eq!(sent(&model, command), Err(Rejection::QueuePending));
    }
    assert!(sent(&model, Command::Stop { expect: bound(2) }).is_ok());
    // Same revision, same words, different ticket. A delayed Remove must fail.
    pending["queued"]["id"] = "q2".into();
    pending["queued"]["held"] = true.into();
    pending["stopRequested"] = true.into();
    pending["phase"] = "stopped".into();
    pending["runs"] = json!([]);
    let change = put(task("t1", 9, pending));
    assert_eq!(
        send(&mut model, delta("c3", "c4", vec![change])),
        acked("c4")
    );
    assert_eq!(sent(&model, remove(3)), Err(Rejection::Changed));
    assert_eq!(sent(&model, replace(3, "q1")), Err(Rejection::Changed));
    assert_eq!(sent(&model, replace(3, "q2")), Err(Rejection::Changed));
    assert!(
        sent(
            &model,
            Command::Unqueue {
                expect: bound(3),
                ticket: "q2"
            }
        )
        .is_ok()
    );
    let ready = task(
        "t1",
        10,
        json!({"revision":3, "updated":3, "decision":null, "phase":"review"}),
    );
    assert_eq!(
        send(&mut model, delta("c4", "c5", vec![put(ready)])),
        acked("c5")
    );
    assert_eq!(sent(&model, queue(3)), Err(Rejection::QueueClosed));
    model.disconnect();
    assert_eq!(sent(&model, queue(3)), Err(Rejection::NotLive));
    assert_eq!(sent(&model, remove(3)), Err(Rejection::NotLive));
    assert_eq!(sent(&model, replace(3, "q1")), Err(Rejection::NotLive));
}

#[test]
fn a_delegated_connection_cannot_press() {
    let model = live(Door::Frame);
    let pressed = sent(&model, press(1, "d1", SUBJECT));
    assert_eq!(pressed, Err(Rejection::PersonOnly));
    assert!(sent(&model, start(BASE, "build", "Go")).is_ok());
}

fn listing(repo: &str, base: &str, filter: &str) -> Lookup {
    Lookup::Files {
        repo: repo.into(),
        base: base.into(),
        filter: filter.into(),
    }
}

fn reading(path: &str) -> Lookup {
    Lookup::Text {
        repo: "orchard".into(),
        base: BASE.into(),
        path: path.into(),
    }
}

fn past(task: &str, revision: u64) -> Lookup {
    Lookup::Request {
        task: task.into(),
        revision,
    }
}

fn asked(model: &Model, query: &Lookup) -> Result<Value, Rejection> {
    let frame = model.lookup("r1".into(), query)?;
    let text = encode_client(&frame).expect("a valid frame");
    Ok(serde_json::from_str(&text).expect("JSON"))
}

/// A view of task t1 at revision 3 without any repository. `state` is what the host says about its
/// history.
fn remembering(door: Door, state: CapabilityState) -> Model {
    stating(door, "task.history", state)
}

/// The same view of a host that says this about one capability.
fn stating(door: Door, capability: &str, state: CapabilityState) -> Model {
    let mut greeting = welcome("e1", door);
    let HostFrame::Welcome { capabilities, .. } = &mut greeting else {
        panic!("not a welcome");
    };
    let id = capability.into();
    capabilities.push(Capability { id, state });
    let mut model = Model::default();
    assert_eq!(send(&mut model, greeting), Ok(None));
    let rows = vec![task("t1", 5, json!({ "revision": 3, "updated": 3 }))];
    assert_eq!(send(&mut model, snapshot("c1", 0, 1, rows)), acked("c1"));
    model
}

#[test]
fn a_lookup_names_the_commit_on_screen() {
    let mut model = live(Door::Person);
    let filter = "x".repeat(MAX_FILTER_BYTES);
    let args = json!({ "repo": "orchard", "base": BASE, "filter": filter });
    let frame = json!({
        "t": "read", "req": "r1", "query": "repo.files", "args": args, "limit": 100
    });
    let listed = asked(&model, &listing("orchard", BASE, &filter));
    assert_eq!(listed, Ok(frame));
    let args = json!({ "repo": "orchard", "base": BASE, "path": "src/a.rs" });
    let frame = json!({
        "t": "read", "req": "r1", "query": "repo.text", "args": args, "limit": 1
    });
    assert_eq!(asked(&model, &reading("src/a.rs")), Ok(frame));

    let long = format!("{filter}x");
    for (query, reason) in [
        (listing("other", BASE, ""), Rejection::RepoUnavailable),
        (listing("orchard", CANDIDATE, ""), Rejection::Changed),
        (listing("orchard", BASE, &long), Rejection::FilterTooLong),
        (reading("/etc/hosts"), Rejection::PathInvalid),
        (reading("src/../../a.rs"), Rejection::PathInvalid),
    ] {
        assert_eq!(asked(&model, &query), Err(reason));
    }
    let delegated = live(Door::Frame);
    let refused = asked(&delegated, &reading("src/a.rs"));
    assert_eq!(refused, Err(Rejection::PersonOnly));

    // A repository that stops being ready also stops answers that are on their way.
    let mut paused = repo();
    paused.rev = 2;
    paused.row.insert("ready".into(), json!(false));
    let changes = vec![put(paused)];
    assert_eq!(send(&mut model, delta("c1", "c2", changes)), acked("c2"));
    let query = reading("src/a.rs");
    let unavailable = Err(Rejection::RepoUnavailable);
    assert_eq!(model.check_lookup(&query), unavailable);
    model.disconnect();
    assert_eq!(asked(&model, &query), Err(Rejection::NotLive));
}

#[test]
fn an_earlier_request_names_a_revision_of_a_listed_task() {
    let mut model = remembering(Door::Person, CapabilityState::Proven);
    for revision in [1, 3] {
        let args = json!({ "task": "t1", "revision": revision });
        let frame = json!({
            "t": "read", "req": "r1", "query": "task.request", "args": args, "limit": 1
        });
        assert_eq!(asked(&model, &past("t1", revision)), Ok(frame));
    }
    for (query, reason) in [
        (past("t9", 1), Rejection::TaskMissing),
        (past("", 1), Rejection::TaskMissing),
        (past("t1", 0), Rejection::Changed),
        (past("t1", 4), Rejection::Changed),
        (past("t1", u64::MAX), Rejection::Changed),
    ] {
        assert_eq!(asked(&model, &query), Err(reason));
    }

    // A newer revision leaves an earlier request as it was. A task that is gone takes it along.
    let changes = vec![put(task("t1", 6, json!({ "revision": 4, "updated": 4 })))];
    assert_eq!(send(&mut model, delta("c1", "c2", changes)), acked("c2"));
    for revision in [3, 4] {
        assert_eq!(model.check_lookup(&past("t1", revision)), Ok(()));
    }
    let changes = vec![gone("t1")];
    assert_eq!(send(&mut model, delta("c2", "c3", changes)), acked("c3"));
    let missing = Err(Rejection::TaskMissing);
    assert_eq!(model.check_lookup(&past("t1", 3)), missing);
    model.disconnect();
    assert_eq!(asked(&model, &past("t1", 3)), Err(Rejection::NotLive));
}

#[test]
fn only_a_person_asks_and_only_a_host_that_keeps_history() {
    let query = past("t1", 1);
    let delegated = remembering(Door::Frame, CapabilityState::Proven);
    assert_eq!(asked(&delegated, &query), Err(Rejection::PersonOnly));

    // An older host does not list the capability at all.
    let unavailable = Err(Rejection::HistoryUnavailable);
    assert_eq!(asked(&live(Door::Person), &query), unavailable);
    for state in [
        CapabilityState::Absent,
        CapabilityState::Detected,
        CapabilityState::Configured,
    ] {
        let model = remembering(Door::Person, state);
        assert_eq!(asked(&model, &query), unavailable);
    }
}

#[test]
fn installed_views_are_offered_only_while_the_view_is_live() {
    let mut model = stating(Door::Person, APPS_CAPABILITY, CapabilityState::Proven);
    let frame = json!({
        "t": "read", "req": "r1", "query": "studio.views", "args": {}, "limit": 1
    });
    assert_eq!(asked(&model, &Lookup::Apps), Ok(frame.clone()));

    // A question about the host itself does not depend on any task.
    let changes = vec![gone("t1")];
    assert_eq!(send(&mut model, delta("c1", "c2", changes)), acked("c2"));
    assert_eq!(model.check_lookup(&Lookup::Apps), Ok(()));

    // An answer that arrives in one of these states is not used either.
    let paused = |model: &Model| {
        assert_eq!(asked(model, &Lookup::Apps), Err(Rejection::NotLive));
        let checked = model.check_lookup(&Lookup::Apps);
        assert_eq!(checked, Err(Rejection::NotLive));
    };
    let resync = HostFrame::Resync {
        reason: "gap".into(),
    };
    assert_eq!(send(&mut model, resync), Ok(None));
    paused(&model);
    assert_eq!(send(&mut model, snapshot("c3", 0, 2, vec![])), Ok(None));
    paused(&model);
    assert_eq!(send(&mut model, snapshot("c3", 1, 2, vec![])), acked("c3"));
    assert_eq!(asked(&model, &Lookup::Apps), Ok(frame));
    model.disconnect();
    paused(&model);

    // The next host has to offer views again.
    assert_eq!(send(&mut model, welcome("e1", Door::Person)), Ok(None));
    paused(&model);
    assert_eq!(send(&mut model, snapshot("c1", 0, 1, vec![])), acked("c1"));
    let unavailable = Err(Rejection::AppsUnavailable);
    assert_eq!(asked(&model, &Lookup::Apps), unavailable);
}

#[test]
fn only_a_person_asks_for_views_and_only_a_host_that_has_them() {
    let delegated = stating(Door::Frame, APPS_CAPABILITY, CapabilityState::Proven);
    assert_eq!(asked(&delegated, &Lookup::Apps), Err(Rejection::PersonOnly));
    let checked = delegated.check_lookup(&Lookup::Apps);
    assert_eq!(checked, Err(Rejection::PersonOnly));

    // Another capability says nothing about installed views.
    let mut others = vec![
        live(Door::Person),
        remembering(Door::Person, CapabilityState::Proven),
    ];
    for state in [
        CapabilityState::Absent,
        CapabilityState::Detected,
        CapabilityState::Configured,
    ] {
        others.push(stating(Door::Person, APPS_CAPABILITY, state));
    }
    for model in others {
        let unavailable = Rejection::AppsUnavailable;
        assert_eq!(asked(&model, &Lookup::Apps), Err(unavailable.clone()));
        assert_eq!(model.check_lookup(&Lookup::Apps), Err(unavailable));
    }
}

#[test]
fn installed_views_can_be_logged_without_their_content() {
    let text = "private words".to_owned();
    let view = AppView {
        id: "private/plan".into(),
        title: "Private plan".into(),
        blocks: vec![AppBlock::Text { text }, AppBlock::Runs],
    };
    let views = vec![view.clone(), view];
    let logged = format!("{:?} {:?}", Lookup::Apps, Found::Apps { views });
    assert_eq!(logged, "Apps Apps(2)");
}

#[test]
fn an_earlier_request_can_be_logged_without_its_text() {
    let answer = |text: Option<&str>| Found::Request {
        task: "t1".into(),
        revision: 2,
        text: text.map(str::to_owned),
    };
    let (kept, dropped) = (answer(Some("private words")), answer(None));
    assert_ne!(kept, dropped);
    let logged = format!("{:?} {kept:?} {dropped:?}", past("t1", 2));
    assert!(logged.contains("t1") && logged.contains("13") && logged.contains("None"));
    assert!(!logged.contains("private"));
}

#[test]
fn lookups_can_be_logged_without_their_content() {
    let listed = Found::Files {
        paths: vec!["private/plan.rs".into()],
        more: true,
    };
    let read = Found::Text {
        path: "private/plan.rs".into(),
        text: "private words".into(),
    };
    let asked = [
        listing("orchard", BASE, "private"),
        reading("private/plan.rs"),
    ];
    let logged = format!("{asked:?} {listed:?} {read:?}");
    assert!(logged.contains("orchard") && logged.contains("13"));
    assert!(!logged.contains("private") && !logged.contains("plan"));
}

#[test]
fn a_table_cannot_grow_without_bound() {
    let mut model = live(Door::Person);
    let routes = |count: usize| -> Vec<Row> {
        (0..count)
            .map(|n| route(&format!("r{n}"), "build"))
            .collect()
    };
    let reply = send(&mut model, snapshot("c2", 0, 1, routes(MAX_CATALOG + 1)));
    assert_eq!(reply, Err(Fault::Limit));
    assert_eq!(model.routes().len(), 2);

    let reply = send(&mut model, snapshot("c2", 0, 1, routes(MAX_CATALOG)));
    assert_eq!(reply, acked("c2"));
    let update = vec![put(route("r0", "ui"))];
    assert_eq!(send(&mut model, delta("c2", "c3", update)), acked("c3"));
    let extra = vec![put(route("extra", "ui"))];
    let reply = send(&mut model, delta("c3", "c4", extra));
    assert_eq!(reply, Err(Fault::Limit));
    assert_eq!(model.routes().len(), MAX_CATALOG);
}

#[test]
fn a_failure_code_becomes_a_cause_and_a_next_action() {
    let mut model = Model::default();
    assert_eq!(send(&mut model, welcome("e1", Door::Person)), Ok(None));
    let mut text = |row: Value| {
        let rows = vec![task("t1", 1, row)];
        let mark = "c1";
        assert_eq!(send(&mut model, snapshot(mark, 0, 1, rows)), acked(mark));
        model.task("t1").unwrap().problem_text()
    };
    let cause = "The model did not answer in time.";
    let advice = "Send the request again, or choose another model.";
    assert_eq!(text(json!({"problem": null})), None);
    assert_eq!(
        text(json!({"problem": "timeout", "blocked": null})),
        Some(format!("{cause} {advice}"))
    );
    assert_eq!(
        text(json!({"problem": "timeout", "blocked": "no_candidate", "decision": null})),
        Some(format!("{cause} {advice}"))
    );
    // The reason for the hold says what to do, so two different instructions never appear together.
    assert_eq!(
        text(json!({"problem": "timeout", "blocked": "outcome_unknown", "decision": null})),
        Some(cause.to_owned())
    );
    assert_eq!(
        text(json!({"problem": "from_a_newer_host", "blocked": null})),
        Some("This step stopped with the code from_a_newer_host. Send the request again.".into())
    );
}

#[test]
fn a_large_view_changes_one_row_in_place() {
    let mut model = Model::default();
    assert_eq!(send(&mut model, welcome("e1", Door::Person)), Ok(None));
    for part in 0..36 {
        assert!(model.tasks().is_empty());
        let rows = (part * 100..(part + 1) * 100)
            .map(|n| task(&format!("t{n}"), 1, json!({})))
            .collect();
        let reply = send(&mut model, snapshot("c1", part, 36, rows));
        assert_eq!(reply, if part < 35 { Ok(None) } else { acked("c1") });
    }
    assert_eq!(model.tasks().len(), 3600);

    let rows = model.tasks().as_ptr();
    let text = model.tasks()[7].text.as_ptr();
    let changes = vec![put(task("t1800", 2, json!({})))];
    assert_eq!(send(&mut model, delta("c1", "c2", changes)), acked("c2"));
    assert_eq!(model.tasks()[1800].rev, 2);
    // The same allocations prove that no other row was copied or parsed again.
    assert_eq!(model.tasks().as_ptr(), rows);
    assert_eq!(model.tasks()[7].text.as_ptr(), text);

    let changes = vec![gone("t0")];
    assert_eq!(send(&mut model, delta("c2", "c3", changes)), acked("c3"));
    for (at, task) in model.tasks().iter().enumerate() {
        assert_eq!(task.id, format!("t{}", at + 1));
        assert_eq!(model.task(&task.id), Some(task));
    }
}

#[test]
fn a_choice_of_a_model_outlives_its_status() {
    let read = |edits: Value| {
        let mut fields = route("opus", "build").row;
        fields.extend(object(edits));
        serde_json::from_value::<Route>(Value::Object(fields)).unwrap()
    };
    let chosen = read(json!({}));
    assert!(chosen.is_choice(&read(json!({ "ready": false, "reason": "Checking" }))));
    let others = [
        ("name", "Opus (now Astra)"),
        ("provider", "openai"),
        ("model", "astra"),
        ("effort", "low"),
        ("account", "Work"),
        ("payer", "Credits"),
        ("destination", "EU"),
        ("role", "ui"),
    ];
    for (field, other) in others {
        assert!(!chosen.is_choice(&read(json!({ field: other }))), "{field}");
    }
}

fn personal(door: Door, state: CapabilityState) -> Model {
    let mut model = Model::default();
    let hello = HostFrame::Welcome {
        proto: Proto,
        epoch: "e1".into(),
        door,
        capabilities: vec![Capability {
            id: "task.layout".into(),
            state,
        }],
    };
    send(&mut model, hello).unwrap();
    let rows = vec![task("t1", 5, json!({})), task("t2", 7, json!({}))];
    assert_eq!(send(&mut model, snapshot("c1", 0, 1, rows)), acked("c1"));
    model
}

fn layout() -> Row {
    row(
        "layouts",
        "t1",
        3,
        object(json!({
            "id": "t1", "rev": 3, "blocks": "activity,runs", "previous": "",
            "suggestion": "proofs,changes,branch,request,evidence,runs,activity"
        })),
    )
}

fn save_view(version: u64, blocks: &str) -> Command<'_> {
    Command::Layout {
        expect: bound(1),
        version,
        blocks,
    }
}

#[test]
fn a_view_uses_two_versions_and_never_changes_the_task() {
    use studio_model::LayoutBlock::*;
    assert_eq!(
        studio_model::LayoutBlock::parse(""),
        Some(vec![Proofs, Changes, Evidence, Runs, Request])
    );
    let mut model = personal(Door::Person, CapabilityState::Proven);
    let task_before = model.task("t1").unwrap().clone();
    assert!(model.supports_layout());
    assert_eq!(model.layout("t1"), None);
    assert_eq!(
        sent(&model, save_view(0, "proofs,changes")),
        Ok(json!({
            "t": "submit", "req": "r1", "tag": "task.layout",
            "expect": { "task": "t1", "revision": 1 },
            "payload": { "version": 0, "blocks": "proofs,changes" }
        }))
    );
    assert_eq!(
        send(&mut model, delta("c1", "c2", vec![put(layout())])),
        acked("c2")
    );
    assert_eq!(model.task("t1"), Some(&task_before));
    assert_eq!(model.layout("t2"), None);
    let view = model.layout("t1").unwrap();
    assert_eq!(
        serde_json::to_value(view).unwrap(),
        Value::Object(layout().row)
    );
    assert_eq!(
        sent(&model, save_view(0, "request")),
        Err(Rejection::Changed)
    );
    assert_eq!(
        sent(&model, save_view(3, "")).unwrap()["payload"],
        json!({"version": 3, "blocks": ""})
    );
    let next = task("t1", 6, json!({"revision":2, "updated":2}));
    assert_eq!(
        send(&mut model, delta("c2", "c3", vec![put(next)])),
        acked("c3")
    );
    assert_eq!(model.layout("t1").unwrap().rev, 3);
    assert_eq!(
        sent(&model, save_view(3, "branch")),
        Err(Rejection::Changed)
    );
    model.disconnect();
    assert!(!model.supports_layout());
    assert_eq!(
        sent(&model, save_view(3, "request")),
        Err(Rejection::NotLive)
    );
}

#[test]
fn layouts_require_a_person_and_proof_independent_of_installed_apps() {
    let delegated = personal(Door::Frame, CapabilityState::Proven);
    assert!(!delegated.supports_layout());
    assert_eq!(
        sent(&delegated, save_view(0, "runs")),
        Err(Rejection::PersonOnly)
    );
    for model in [
        live(Door::Person),
        personal(Door::Person, CapabilityState::Configured),
    ] {
        assert!(!model.supports_layout());
        assert_eq!(
            sent(&model, save_view(0, "runs")),
            Err(Rejection::LayoutUnavailable)
        );
    }
}

#[test]
fn unreadable_layout_rows_never_partially_apply() {
    let mut invalid = Vec::new();
    for key in ["id", "rev", "blocks", "previous", "suggestion"] {
        let mut row = layout();
        row.row.remove(key);
        invalid.push(row);
    }
    for change in [
        json!({"id":"t2"}),
        json!({"rev":4}),
        json!({"blocks":null}),
        json!({"previous":"request,request"}),
        json!({"suggestion":""}),
        json!({"suggestion":"text"}),
        json!({"extra":"field"}),
    ] {
        let mut row = layout();
        row.row.extend(object(change));
        invalid.push(row);
    }
    let mut zero = layout();
    zero.rev = 0;
    zero.row.insert("rev".into(), 0.into());
    invalid.push(zero);
    let mut model = personal(Door::Person, CapabilityState::Proven);
    for bad in [
        "proofs,",
        " proofs",
        "Proofs",
        "runs, runs",
        "activity,runs,activity",
        "text",
        "branch\n",
        "<b>",
    ] {
        assert_eq!(
            sent(&model, save_view(0, bad)),
            Err(Rejection::InvalidLayout)
        );
        let mut row = layout();
        row.row.insert("blocks".into(), bad.into());
        invalid.push(row);
    }
    for row in invalid {
        assert_eq!(
            send(&mut model, snapshot("c2", 0, 1, vec![row])),
            Err(Fault::Row("layouts"))
        );
        assert_eq!(model.task("t1").unwrap().rev, 5);
        assert_eq!(cursor(&model), Some("c1"));
    }
    let valid = vec![task("t1", 5, json!({})), layout()];
    assert_eq!(send(&mut model, snapshot("c2", 0, 1, valid)), acked("c2"));
    let mut deleted = put(layout());
    deleted.row = None;
    assert_eq!(
        send(&mut model, delta("c2", "c3", vec![gone("t1"), deleted])),
        Err(Fault::Row("layouts"))
    );
    assert_eq!(model.layout("t1").unwrap().rev, 3);
    assert_eq!(model.task("t1").unwrap().rev, 5);
}
