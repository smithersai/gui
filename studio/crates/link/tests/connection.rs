//! Drives a session through injected queues and through a real Unix socket.

use std::pin::pin;
use std::sync::Arc;
use std::task::{Context, Poll, Wake, Waker};
use std::thread::{self, Thread};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use studio_link::{
    Events, LookupError, Lost, MAX_COMMANDS, MAX_LOOKUPS, MAX_TEXT_SIZE, MAX_TEXTS, Observation,
    Port, Reason, SendError, Session, TextError, Transport,
};
use studio_model::{
    AppBlock, AppView, Command, Fault, Found, Lookup, MAX_APP_BLOCKS, MAX_APP_TEXT_BYTES,
    MAX_APP_TITLE_BYTES, MAX_APPS, MAX_FILTER_BYTES, MAX_FOUND_PATHS, MAX_PATH_BYTES,
    MAX_SOURCE_BYTES, MAX_TEXT_BYTES, Rejection, Status,
};
use studio_wire::{
    Capability, CapabilityState, Change, ClientFrame, Door, HELLO_REQUEST, HostFrame,
    MAX_BLOB_BYTES, Proto, Row, Subject, canonical, decode_client, decode_host,
};

const LIMIT: Duration = Duration::from_secs(20);
const FIRST: &str = "firstconnection1";
const OTHER: &str = "otherconnection2";
const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
const MOVED: &str = "89abcdef0123456789abcdef0123456789abcdef";

struct Unpark(Thread);

impl Wake for Unpark {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

/// Runs a future on this thread and fails when it takes too long.
fn wait<T>(future: impl Future<Output = T>) -> T {
    let mut future = pin!(future);
    let waker = Waker::from(Arc::new(Unpark(thread::current())));
    let mut context = Context::from_waker(&waker);
    let deadline = Instant::now() + LIMIT;
    loop {
        if let Poll::Ready(output) = future.as_mut().poll(&mut context) {
            return output;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(!left.is_zero(), "nothing happened in time");
        thread::park_timeout(left);
    }
}

fn next(session: &mut Session, events: &mut Events) -> Option<Observation> {
    let event = wait(events.recv()).expect("an event");
    session.receive(event)
}

fn welcome(door: Door) -> HostFrame {
    HostFrame::Welcome {
        proto: Proto,
        epoch: "e1".into(),
        door,
        capabilities: vec![],
    }
}

fn repo(base: &str) -> Row {
    let fields = json!({
        "id": "orchard", "name": "Orchard", "base": base, "branch": null, "excluded": 0,
        "where": "This Mac", "ready": true, "reason": null
    });
    let Value::Object(row) = fields else {
        panic!("a row is an object");
    };
    Row {
        table: "repo".into(),
        id: "orchard".into(),
        rev: 1,
        row,
    }
}

/// The task documented in `protocol/TASKS.md` after `rev` steps, at this revision of its request.
fn task_row(rev: u64, revision: u64) -> Row {
    let document = include_str!("../../../protocol/TASKS.md");
    let (_, rest) = document.split_once("```row\n").expect("a row example");
    let line = rest.lines().next().expect("a row");
    let Ok(Value::Object(mut row)) = serde_json::from_str(line) else {
        panic!("a row is an object");
    };
    row.insert("rev".into(), rev.into());
    for field in ["revision", "updated"] {
        row.insert(field.into(), revision.into());
    }
    Row {
        table: "task".into(),
        id: "t1".into(),
        rev,
        row,
    }
}

/// A complete state holding a repository and the documented task.
fn snapshot(cursor: &str) -> HostFrame {
    state(cursor, vec![task_row(5, 1), repo(BASE)])
}

fn state(cursor: &str, rows: Vec<Row>) -> HostFrame {
    HostFrame::Snapshot {
        epoch: "e1".into(),
        cursor: cursor.into(),
        part: 0,
        parts: 1,
        rows,
    }
}

/// Changes the task alone. `None` removes it.
fn task_change(from: &str, to: &str, row: Option<Row>) -> HostFrame {
    let change = Change {
        table: "task".into(),
        id: "t1".into(),
        rev: row.as_ref().map_or(9, |row| row.rev),
        row: row.map(|row| row.row),
    };
    HostFrame::Delta {
        epoch: "e1".into(),
        from: from.into(),
        to: to.into(),
        changes: vec![change],
    }
}

fn accepted(req: &str) -> HostFrame {
    HostFrame::Accepted {
        req: req.into(),
        run: "t1".into(),
        seq: 7,
    }
}

fn refused(req: &str) -> HostFrame {
    HostFrame::Refused {
        req: req.into(),
        code: "busy".into(),
        detail: "Wait.".into(),
    }
}

fn ended(reason: Reason) -> Option<Observation> {
    let lost = Lost::default();
    Some(Observation::Ended { reason, lost })
}

fn ack(cursor: &str) -> ClientFrame {
    ClientFrame::Ack {
        cursor: cursor.into(),
    }
}

fn stop(task: &str) -> Command<'static> {
    let task = task.into();
    Command::Stop {
        expect: Subject { task, revision: 1 },
    }
}

fn request(frame: ClientFrame) -> String {
    match frame {
        ClientFrame::Submit { req, .. }
        | ClientFrame::Blob { req, .. }
        | ClientFrame::Read { req, .. } => req,
        other => panic!("not a request but {other:?}"),
    }
}

fn files(filter: &str) -> Lookup {
    Lookup::Files {
        repo: "orchard".into(),
        base: BASE.into(),
        filter: filter.into(),
    }
}

fn source(path: &str) -> Lookup {
    Lookup::Text {
        repo: "orchard".into(),
        base: BASE.into(),
        path: path.into(),
    }
}

fn file_row(path: &str) -> Value {
    let id = digest(path.as_bytes());
    json!({ "table": "file", "id": id, "rev": 1, "row": { "path": path } })
}

fn source_row(path: &str, text: &str) -> Value {
    let id = digest(path.as_bytes());
    json!({ "table": "source", "id": id, "rev": 1, "row": { "path": path, "text": text } })
}

fn past(task: &str, revision: u64) -> Lookup {
    Lookup::Request {
        task: task.into(),
        revision,
    }
}

fn request_row(task: &str, revision: u64, text: &str) -> Value {
    let row = json!({ "revision": revision, "text": text });
    json!({ "table": "request", "id": task, "rev": revision, "row": row })
}

fn kept(revision: u64, text: Option<&str>) -> Found {
    Found::Request {
        task: "t1".into(),
        revision,
        text: text.map(str::to_owned),
    }
}

/// One installed view with some of its fields replaced.
fn view(edits: Value) -> Value {
    let mut view = json!({
        "id": "release/today", "title": "Release", "blocks": [{ "kind": "runs" }]
    });
    for (field, value) in edits.as_object().expect("fields") {
        view[field.as_str()] = value.clone();
    }
    view
}

fn views_row(views: &[Value]) -> Value {
    json!({ "table": "views", "id": "local", "rev": 1, "row": { "views": views } })
}

/// An answer to a lookup, read from the bytes that a host sends.
fn rows(req: &str, rows: &[Value], next: Option<&str>) -> HostFrame {
    let mut reply = json!({ "t": "rows", "req": req, "rows": rows });
    if let Some(next) = next {
        reply["next"] = next.into();
    }
    let text = canonical(&reply).expect("canonical JSON");
    decode_host(text).expect("a valid frame")
}

fn digest(bytes: &[u8]) -> String {
    let hash = Sha256::digest(bytes);
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A session with an adapter that the test plays itself.
struct Desk {
    session: Session,
    events: Events,
    port: Port,
}

impl Desk {
    fn new() -> Self {
        let (transport, port) = Transport::pair(FIRST).expect("a transport");
        let mut session = Session::default();
        let (events, lost) = session.connect(transport);
        assert_eq!(lost, Lost::default());
        Self {
            session,
            events,
            port,
        }
    }

    fn live() -> Self {
        let mut desk = Self::new();
        desk.greet("c1");
        desk
    }

    /// Joins a host that keeps earlier requests and holds only the task, at revision 3.
    fn remembering() -> Self {
        Self::proving("task.history")
    }

    /// Joins a host that proves this capability and holds only the task, at revision 3.
    fn proving(capability: &str) -> Self {
        let mut desk = Self::new();
        let mut greeting = welcome(Door::Person);
        if let HostFrame::Welcome { capabilities, .. } = &mut greeting {
            capabilities.push(Capability {
                id: capability.into(),
                state: CapabilityState::Proven,
            });
        }
        for frame in [greeting, state("c1", vec![task_row(5, 3)])] {
            assert_eq!(desk.give(frame), Some(Observation::Updated));
        }
        assert_eq!(desk.sent(), ack("c1"));
        desk
    }

    fn greet(&mut self, cursor: &str) {
        let updated = Some(Observation::Updated);
        assert_eq!(self.give(welcome(Door::Person)), updated);
        assert_eq!(self.session.status(), Status::Syncing);
        assert_eq!(self.give(snapshot(cursor)), updated);
        assert_eq!(self.session.status(), Status::Live);
        assert_eq!(self.sent(), ack(cursor));
    }

    fn give(&mut self, frame: HostFrame) -> Option<Observation> {
        self.port.events.try_send(frame).expect("room");
        next(&mut self.session, &mut self.events)
    }

    fn sent(&self) -> ClientFrame {
        let text = self.port.frames.try_recv().expect("a frame");
        decode_client(text).expect("a valid frame")
    }

    /// Reads a text that the host answers with these parts.
    fn read(&mut self, digest: &str, parts: &[&[u8]]) -> Option<Observation> {
        self.session.read_text(digest).expect("queued");
        let mut seen = None;
        let mut expected = 0;
        for (index, bytes) in parts.iter().enumerate() {
            assert_eq!(seen, None);
            let ClientFrame::Blob { req, offset, .. } = self.sent() else {
                panic!("not a blob request");
            };
            assert_eq!(offset, expected);
            expected += bytes.len() as u64;
            seen = self.give(HostFrame::BlobPart {
                req,
                offset,
                bytes: bytes.to_vec(),
                last: index + 1 == parts.len(),
            });
        }
        seen
    }
}

fn failure(seen: Option<Observation>) -> TextError {
    match seen {
        Some(Observation::TextFailed { error, .. }) => error,
        other => panic!("not a failure but {other:?}"),
    }
}

#[test]
fn answers_reach_the_command_that_asked() {
    let mut desk = Desk::live();
    let first = desk.session.send(stop("t1")).expect("queued");
    let second = desk.session.send(stop("t1")).expect("queued");
    let (one, two) = (request(desk.sent()), request(desk.sent()));
    assert!(one.starts_with(FIRST) && one != two);

    let task = "t1".into();
    let ticket = second;
    let seen = desk.give(accepted(&two));
    assert_eq!(seen, Some(Observation::Accepted { ticket, task }));
    let seen = desk.give(refused(&one));
    let expected = Observation::Refused {
        ticket: first,
        code: "busy".into(),
        detail: "Wait.".into(),
    };
    assert_eq!(seen, Some(expected));

    // A second answer means that both sides disagree about what was asked.
    assert_eq!(desk.give(accepted(&two)), ended(Reason::Unexpected));
    assert!(!desk.session.is_open());
    assert_eq!(desk.session.model().tasks().len(), 1);
}

#[test]
fn a_local_rejection_sends_nothing() {
    assert!(Transport::pair("short").is_err());
    let offline = Err(SendError::Offline);
    assert_eq!(Session::default().send(stop("t1")), offline);

    let text = digest(b"");
    let mut desk = Desk::new();
    let early = Err(SendError::Rejected(Rejection::NotLive));
    assert_eq!(desk.session.send(stop("t1")), early);
    assert_eq!(desk.session.read_text(&text), offline);

    desk.greet("c1");
    let missing = Err(SendError::Rejected(Rejection::TaskMissing));
    assert_eq!(desk.session.send(stop("t9")), missing);
    let invalid = desk.session.read_text("nope");
    assert!(matches!(invalid, Err(SendError::Invalid(_))));
    assert!(desk.port.frames.is_empty());

    for _ in 0..MAX_COMMANDS {
        desk.session.send(stop("t1")).expect("queued");
    }
    for _ in 0..MAX_TEXTS {
        desk.session.read_text(&text).expect("queued");
    }
    assert_eq!(desk.session.send(stop("t1")), Err(SendError::Busy));
    assert_eq!(desk.session.read_text(&text), Err(SendError::Busy));
    assert_eq!(desk.port.frames.len(), MAX_COMMANDS + MAX_TEXTS);

    let mut desk = Desk::live();
    desk.port.close(Reason::Closed);
    assert_eq!(desk.session.send(stop("t1")), offline);
}

#[test]
fn a_replaced_connection_reports_open_work_and_falls_silent() {
    let mut desk = Desk::live();
    let command = desk.session.send(stop("t1")).expect("queued");
    let text = desk.session.read_text(&digest(b"")).expect("queued");
    let lookup = desk.session.lookup(files("")).expect("queued");
    let answer = accepted(&request(desk.sent()));
    desk.port.events.try_send(answer).expect("room");
    let late = wait(desk.events.recv()).expect("an event");

    let (transport, port) = Transport::pair(OTHER).expect("a transport");
    let (events, lost) = desk.session.connect(transport);
    let expected = Lost {
        commands: vec![command],
        texts: vec![text],
        lookups: vec![lookup],
    };
    assert_eq!(lost, expected);
    assert!(desk.port.frames.is_closed());
    assert_eq!(desk.session.receive(late), None);
    assert_eq!(desk.session.status(), Status::Offline);
    assert_eq!(desk.session.model().tasks().len(), 1);

    (desk.events, desk.port) = (events, port);
    desk.greet("c2");
    let again = desk.session.send(stop("t1")).expect("queued");
    assert_ne!(again, command);
    assert!(request(desk.sent()).starts_with(OTHER));

    desk.port.close(Reason::TimedOut);
    let seen = next(&mut desk.session, &mut desk.events);
    let lost = Lost {
        commands: vec![again],
        ..Lost::default()
    };
    let reason = Reason::TimedOut;
    assert_eq!(seen, Some(Observation::Ended { reason, lost }));
    assert!(wait(desk.events.recv()).is_none());
    assert_eq!(desk.session.model().tasks().len(), 1);
}

#[test]
fn a_text_is_returned_only_when_it_is_intact() {
    let mut desk = Desk::live();
    let whole = "+ caf\u{e9}\n";
    let name = digest(whole.as_bytes());
    // The first part ends inside a character.
    let (head, tail) = whole.as_bytes().split_at(6);
    let seen = desk.read(&name, &[head, tail]);
    assert!(matches!(seen, Some(Observation::Text { text, .. }) if text == whole));
    let seen = desk.read(&digest(b""), &[b""]);
    assert!(matches!(seen, Some(Observation::Text { text, .. }) if text.is_empty()));

    let seen = desk.read(&name, &[head, b"\xa8\n"]);
    assert_eq!(failure(seen), TextError::Damaged);
    let seen = desk.read(&digest(b"\xff"), &[b"\xff"]);
    assert_eq!(failure(seen), TextError::NotText);
    let chunk = vec![b'x'; MAX_BLOB_BYTES];
    let parts = vec![chunk.as_slice(); MAX_TEXT_SIZE / MAX_BLOB_BYTES + 1];
    assert_eq!(failure(desk.read(&name, &parts)), TextError::TooLarge);

    desk.session.read_text(&name).expect("queued");
    let misplaced = HostFrame::BlobPart {
        req: request(desk.sent()),
        offset: 1,
        bytes: whole.into(),
        last: true,
    };
    assert_eq!(failure(desk.give(misplaced)), TextError::Damaged);

    desk.session.read_text(&name).expect("queued");
    let answer = refused(&request(desk.sent()));
    let error = failure(desk.give(answer));
    assert!(matches!(error, TextError::Refused { code, .. } if code == "busy"));
    assert_eq!(desk.session.status(), Status::Live);
}

#[test]
fn a_lookup_asks_and_answers_in_wire_frames() {
    let mut desk = Desk::live();
    let sent = |desk: &Desk, number: u64, query: &str, args: Value, limit: u64| {
        let req = format!("{FIRST}-{number}");
        let expected = json!({
            "t": "read", "req": req, "query": query, "args": args, "limit": limit
        });
        let text = desk.port.frames.try_recv().expect("a frame");
        assert_eq!(text, canonical(&expected).expect("canonical JSON"));
        req
    };

    let listing = desk.session.lookup(files("SRC/")).expect("queued");
    let reading = desk.session.lookup(source("src/a.rs")).expect("queued");
    let args = json!({ "repo": "orchard", "base": BASE, "filter": "SRC/" });
    let first = sent(&desk, 1, "repo.files", args, 100);
    let args = json!({ "repo": "orchard", "base": BASE, "path": "src/a.rs" });
    let second = sent(&desk, 2, "repo.text", args, 1);

    // The host may answer in any order.
    let text = "fn main() {\n\t// caf\u{e9}\n}\n";
    let reply = rows(&second, &[source_row("src/a.rs", text)], None);
    let found = Found::Text {
        path: "src/a.rs".into(),
        text: text.into(),
    };
    let ticket = reading;
    let seen = desk.give(reply);
    assert_eq!(seen, Some(Observation::Found { ticket, found }));

    let paths = ["src/a.rs", "src/caf\u{e9}.rs"];
    let reply = rows(&first, &paths.map(file_row), Some("more"));
    let found = Found::Files {
        paths: paths.map(String::from).to_vec(),
        more: true,
    };
    let ticket = listing;
    let seen = desk.give(reply);
    assert_eq!(seen, Some(Observation::Found { ticket, found }));

    // Nothing matches, and an empty file is still a file.
    let ticket = desk.session.lookup(files("zzz")).expect("queued");
    let reply = rows(&request(desk.sent()), &[], None);
    let (paths, more) = (vec![], false);
    let found = Found::Files { paths, more };
    let seen = desk.give(reply);
    assert_eq!(seen, Some(Observation::Found { ticket, found }));
    let ticket = desk.session.lookup(source("a.rs")).expect("queued");
    let reply = rows(&request(desk.sent()), &[source_row("a.rs", "")], None);
    let (path, text) = ("a.rs".into(), String::new());
    let found = Found::Text { path, text };
    let seen = desk.give(reply);
    assert_eq!(seen, Some(Observation::Found { ticket, found }));
}

#[test]
fn an_answer_that_breaks_the_contract_is_dropped_whole() {
    let edited = |mut row: Value, field: &str, value: Value| {
        row[field] = value;
        row
    };
    let good = "src/a.rs";
    let long = "x".repeat(MAX_PATH_BYTES + 1);
    let many: Vec<Value> = (0..=MAX_FOUND_PATHS)
        .map(|number| file_row(&format!("src/{number}.rs")))
        .collect();
    let mut answers = vec![
        (files(""), many, None),
        (files(""), vec![file_row(good)], Some("c2")),
        (files(""), vec![source_row(good, "x")], None),
    ];
    for path in [
        "",
        "/a.rs",
        "../a.rs",
        "src/./a.rs",
        "src//a.rs",
        "src/",
        "src\\a.rs",
        "C:a.rs",
        "a\nb.rs",
        "a\u{202e}sr.rs",
        &long,
    ] {
        // One bad row spoils the good one beside it.
        let listed = vec![file_row(good), file_row(path)];
        answers.push((files(""), listed, None));
    }
    for (field, value) in [
        ("table", json!("path")),
        ("id", json!(digest(b"src/b.rs"))),
        ("rev", json!(2)),
        ("row", json!({ "path": good, "size": 1 })),
        ("row", json!({ "path": 1 })),
        ("row", json!({})),
    ] {
        let row = edited(file_row(good), field, value);
        answers.push((files(""), vec![row], None));
    }
    let large = "x".repeat(MAX_SOURCE_BYTES + 1);
    let whole = || source_row(good, "x");
    for (listed, next) in [
        (vec![], None),
        (vec![whole(), source_row("src/b.rs", "x")], None),
        (vec![whole()], Some("more")),
        (vec![file_row(good)], None),
        (vec![source_row("src/b.rs", "x")], None),
        (vec![source_row(good, "a\0b")], None),
        (vec![source_row(good, &large)], None),
    ] {
        answers.push((source(good), listed, next));
    }
    for (field, value) in [
        ("rev", json!(0)),
        ("row", json!({ "path": good })),
        ("row", json!({ "path": good, "text": null })),
        ("row", json!({ "path": good, "text": "x", "mode": 1 })),
    ] {
        let row = edited(whole(), field, value);
        answers.push((source(good), vec![row], None));
    }

    let mut desk = Desk::live();
    for (at, (query, listed, next)) in answers.into_iter().enumerate() {
        let ticket = desk.session.lookup(query).expect("queued");
        let reply = rows(&request(desk.sent()), &listed, next);
        let error = LookupError::Damaged;
        let seen = desk.give(reply);
        let expected = Some(Observation::LookupFailed { ticket, error });
        assert_eq!(seen, expected, "answer {at}");
    }
    assert_eq!(desk.session.status(), Status::Live);

    // The largest file and path still arrive.
    let text = &large[1..];
    let path = &long[1..];
    desk.session.lookup(source(path)).expect("queued");
    let reply = rows(&request(desk.sent()), &[source_row(path, text)], None);
    let seen = desk.give(reply);
    assert!(matches!(seen, Some(Observation::Found { .. })));
}

#[test]
fn an_answer_for_a_commit_that_was_left_is_dropped() {
    let mut desk = Desk::live();
    let ticket = desk.session.lookup(source("a.rs")).expect("queued");
    let req = request(desk.sent());
    let row = Some(repo(MOVED).row);
    let moved = HostFrame::Delta {
        epoch: "e1".into(),
        from: "c1".into(),
        to: "c2".into(),
        changes: vec![Change {
            table: "repo".into(),
            id: "orchard".into(),
            rev: 2,
            row,
        }],
    };
    assert_eq!(desk.give(moved), Some(Observation::Updated));
    assert_eq!(desk.sent(), ack("c2"));
    let error = LookupError::Outdated(Rejection::Changed);
    assert_eq!(
        desk.give(rows(&req, &[source_row("a.rs", "x")], None)),
        Some(Observation::LookupFailed { ticket, error })
    );
    let stale = Err(SendError::Rejected(Rejection::Changed));
    assert_eq!(desk.session.lookup(source("a.rs")), stale);
    assert!(desk.port.frames.is_empty());
}

#[test]
fn a_lookup_that_cannot_be_sent_sends_nothing() {
    let offline = Err(SendError::Offline);
    assert_eq!(Session::default().lookup(files("")), offline);
    let mut desk = Desk::new();
    let early = Err(SendError::Rejected(Rejection::NotLive));
    assert_eq!(desk.session.lookup(files("")), early);

    desk.greet("c1");
    let elsewhere = Lookup::Files {
        repo: "other".into(),
        base: BASE.into(),
        filter: String::new(),
    };
    let long = "\u{e9}".repeat(MAX_FILTER_BYTES / 2);
    for (query, reason) in [
        (elsewhere, Rejection::RepoUnavailable),
        (files(&format!("{long}x")), Rejection::FilterTooLong),
        (source("../secrets"), Rejection::PathInvalid),
        (source(""), Rejection::PathInvalid),
    ] {
        let rejected = Err(SendError::Rejected(reason));
        assert_eq!(desk.session.lookup(query), rejected);
    }
    assert!(desk.port.frames.is_empty());

    // Each answer makes room for one more, and other requests keep their own room.
    for _ in 0..MAX_LOOKUPS {
        desk.session.lookup(files(&long)).expect("queued");
    }
    assert_eq!(desk.session.lookup(files("")), Err(SendError::Busy));
    desk.session.send(stop("t1")).expect("queued");
    let reply = rows(&request(desk.sent()), &[], None);
    let seen = desk.give(reply);
    assert!(matches!(seen, Some(Observation::Found { .. })));
    desk.session.lookup(files("")).expect("queued");
    assert_eq!(desk.session.lookup(files("")), Err(SendError::Busy));

    desk.port.close(Reason::Closed);
    while desk.session.is_open() {
        next(&mut desk.session, &mut desk.events);
    }
    assert_eq!(desk.session.lookup(files("")), offline);
}

#[test]
fn a_lookup_ends_once_whatever_the_host_answers() {
    let mut desk = Desk::live();
    let ticket = desk.session.lookup(files("")).expect("queued");
    let declined = HostFrame::Refused {
        req: request(desk.sent()),
        code: "unknown_tag".into(),
        detail: "This host does not support that request.".into(),
    };
    let error = LookupError::Refused {
        code: "unknown_tag".into(),
        detail: "This host does not support that request.".into(),
    };
    let refusal = Some(Observation::LookupFailed { ticket, error });
    assert_eq!(desk.give(declined.clone()), refusal);
    assert_eq!(desk.session.status(), Status::Live);
    // The ticket is spent, so a second answer belongs to nothing.
    assert_eq!(desk.give(declined), ended(Reason::Unexpected));

    // An answer of another kind ends the connection, and the lookup is reported as lost.
    let wrong: [fn(String) -> HostFrame; 2] = [
        |req| accepted(&req),
        |req| HostFrame::BlobPart {
            req,
            offset: 0,
            bytes: vec![],
            last: true,
        },
    ];
    for answer in wrong {
        let mut desk = Desk::live();
        let ticket = desk.session.lookup(files("")).expect("queued");
        let answer = answer(request(desk.sent()));
        let lost = Lost {
            lookups: vec![ticket],
            ..Lost::default()
        };
        let reason = Reason::Unexpected;
        let seen = desk.give(answer);
        assert_eq!(seen, Some(Observation::Ended { reason, lost }));
        assert!(desk.port.frames.is_closed());
    }

    // Rows cannot answer a command either, and its outcome stays open.
    let mut desk = Desk::live();
    let command = desk.session.send(stop("t1")).expect("queued");
    let answer = rows(&request(desk.sent()), &[], None);
    let lost = Lost {
        commands: vec![command],
        ..Lost::default()
    };
    let reason = Reason::Unexpected;
    let seen = desk.give(answer);
    assert_eq!(seen, Some(Observation::Ended { reason, lost }));
}

#[test]
fn an_earlier_request_is_asked_for_and_answered_in_wire_frames() {
    let mut desk = Desk::remembering();
    let [(first, one), (second, two)] = [1, 2].map(|revision| {
        let ticket = desk.session.lookup(past("t1", revision)).expect("queued");
        let req = format!("{FIRST}-{revision}");
        let args = json!({ "task": "t1", "revision": revision });
        let expected = json!({
            "t": "read", "req": req, "query": "task.request", "args": args, "limit": 1
        });
        let text = desk.port.frames.try_recv().expect("a frame");
        assert_eq!(text, canonical(&expected).expect("canonical JSON"));
        (ticket, req)
    });

    // The host may answer in any order. No row means that this revision was not kept.
    let text = "<b>Keep</b> \u{202e}slugs\0\n\tcaf\u{e9} ";
    let seen = desk.give(rows(&two, &[request_row("t1", 2, text)], None));
    let (ticket, found) = (second, kept(2, Some(text)));
    assert_eq!(seen, Some(Observation::Found { ticket, found }));
    let seen = desk.give(rows(&one, &[], None));
    let (ticket, found) = (first, kept(1, None));
    assert_eq!(seen, Some(Observation::Found { ticket, found }));

    // The current request and the largest one arrive the same way.
    for text in ["x".repeat(MAX_TEXT_BYTES), "\u{85}".into()] {
        let ticket = desk.session.lookup(past("t1", 3)).expect("queued");
        let reply = rows(&request(desk.sent()), &[request_row("t1", 3, &text)], None);
        let found = kept(3, Some(&text));
        let seen = desk.give(reply);
        assert_eq!(seen, Some(Observation::Found { ticket, found }));
    }
}

#[test]
fn an_earlier_request_that_breaks_the_contract_is_dropped_whole() {
    let good = || request_row("t1", 2, "x");
    let mut answers = vec![
        (vec![good(), request_row("t2", 2, "x")], None),
        (vec![good()], Some("more")),
        (vec![], Some("more")),
        // Complete rows that answer another question.
        (vec![request_row("t1", 1, "x")], None),
        (vec![request_row("t2", 2, "x")], None),
        (vec![source_row("src/a.rs", "x")], None),
    ];
    for (field, value) in [
        ("table", json!("task")),
        ("id", json!("T1")),
        ("rev", json!(0)),
        ("rev", json!(3)),
        ("row", json!({})),
        ("row", json!({ "text": "x" })),
        ("row", json!({ "revision": 2 })),
        ("row", json!({ "revision": 3, "text": "x" })),
        ("row", json!({ "revision": -2, "text": "x" })),
        ("row", json!({ "revision": "2", "text": "x" })),
        ("row", json!({ "revision": null, "text": "x" })),
        ("row", json!({ "revision": 2, "text": null })),
        ("row", json!({ "revision": 2, "text": ["x"] })),
        ("row", json!({ "revision": 2, "text": "x", "at": 1 })),
    ] {
        let mut row = good();
        row[field] = value;
        answers.push((vec![row], None));
    }
    let long = "x".repeat(MAX_TEXT_BYTES + 1);
    let wide = format!("{}x", "\u{e9}".repeat(MAX_TEXT_BYTES / 2));
    for text in ["", " \u{feff}\u{2028}\n", &long, &wide] {
        answers.push((vec![request_row("t1", 2, text)], None));
    }

    let mut desk = Desk::remembering();
    for (at, (listed, next)) in answers.into_iter().enumerate() {
        let ticket = desk.session.lookup(past("t1", 2)).expect("queued");
        let reply = rows(&request(desk.sent()), &listed, next);
        let error = LookupError::Damaged;
        let seen = desk.give(reply);
        let expected = Some(Observation::LookupFailed { ticket, error });
        assert_eq!(seen, expected, "answer {at}");
    }
    assert_eq!(desk.session.status(), Status::Live);
    let ticket = desk.session.lookup(past("t1", 2)).expect("queued");
    let reply = rows(&request(desk.sent()), &[good()], None);
    let found = kept(2, Some("x"));
    let seen = desk.give(reply);
    assert_eq!(seen, Some(Observation::Found { ticket, found }));
}

#[test]
fn an_earlier_request_outlives_a_newer_one_but_not_its_task() {
    let mut desk = Desk::remembering();
    let ask = |desk: &mut Desk| {
        let ticket = desk.session.lookup(past("t1", 2)).expect("queued");
        (ticket, request(desk.sent()))
    };
    let answer = |req: &str| rows(req, &[request_row("t1", 2, "x")], None);

    let (ticket, req) = ask(&mut desk);
    let newer = task_change("c1", "c2", Some(task_row(6, 4)));
    assert_eq!(desk.give(newer), Some(Observation::Updated));
    assert_eq!(desk.sent(), ack("c2"));
    let found = kept(2, Some("x"));
    let seen = desk.give(answer(&req));
    assert_eq!(seen, Some(Observation::Found { ticket, found }));

    let (ticket, req) = ask(&mut desk);
    let removed = task_change("c2", "c3", None);
    assert_eq!(desk.give(removed), Some(Observation::Updated));
    assert_eq!(desk.sent(), ack("c3"));
    let error = LookupError::Outdated(Rejection::TaskMissing);
    let seen = desk.give(answer(&req));
    assert_eq!(seen, Some(Observation::LookupFailed { ticket, error }));

    // A complete state can also list the task without the revision that was asked for.
    let restored = task_change("c3", "c4", Some(task_row(7, 2)));
    assert_eq!(desk.give(restored), Some(Observation::Updated));
    assert_eq!(desk.sent(), ack("c4"));
    let (ticket, req) = ask(&mut desk);
    let older = state("c5", vec![task_row(5, 1)]);
    assert_eq!(desk.give(older), Some(Observation::Updated));
    assert_eq!(desk.sent(), ack("c5"));
    let error = LookupError::Outdated(Rejection::Changed);
    let seen = desk.give(answer(&req));
    assert_eq!(seen, Some(Observation::LookupFailed { ticket, error }));
}

#[test]
fn an_earlier_request_that_cannot_be_asked_for_sends_nothing() {
    // This host lists no capability, as every host did before it kept earlier requests.
    let mut old = Desk::live();
    let unavailable = Err(SendError::Rejected(Rejection::HistoryUnavailable));
    assert_eq!(old.session.lookup(past("t1", 1)), unavailable);
    assert!(old.port.frames.is_empty());
    assert_eq!(old.session.status(), Status::Live);

    let mut desk = Desk::remembering();
    for (query, reason) in [
        (past("t2", 1), Rejection::TaskMissing),
        (past("t1", 0), Rejection::Changed),
        (past("t1", 4), Rejection::Changed),
    ] {
        let rejected = Err(SendError::Rejected(reason));
        assert_eq!(desk.session.lookup(query), rejected);
    }
    assert!(desk.port.frames.is_empty());

    // It shares the room of every other lookup, and a lost connection reports it once.
    let mut waiting = Vec::new();
    for _ in 0..MAX_LOOKUPS {
        waiting.push(desk.session.lookup(past("t1", 1)).expect("queued"));
    }
    assert_eq!(desk.session.lookup(past("t1", 1)), Err(SendError::Busy));
    let declined = HostFrame::Refused {
        req: request(desk.sent()),
        code: "not_found".into(),
        detail: "That is no longer on this host.".into(),
    };
    let error = LookupError::Refused {
        code: "not_found".into(),
        detail: "That is no longer on this host.".into(),
    };
    let ticket = waiting.remove(0);
    let refusal = Some(Observation::LookupFailed { ticket, error });
    assert_eq!(desk.give(declined), refusal);
    assert_eq!(desk.session.disconnect().lookups, waiting);
    let offline = Err(SendError::Offline);
    assert_eq!(desk.session.lookup(past("t1", 1)), offline);
}

#[test]
fn installed_views_are_asked_for_and_answered_in_wire_frames() {
    let mut desk = Desk::proving("studio.apps");
    assert!(desk.port.frames.is_empty());
    let ticket = desk.session.lookup(Lookup::Apps).expect("queued");
    let req = format!("{FIRST}-1");
    let expected = json!({
        "t": "read", "req": req, "query": "studio.views", "args": {}, "limit": 1
    });
    let text = desk.port.frames.try_recv().expect("a frame");
    assert_eq!(text, canonical(&expected).expect("canonical JSON"));

    let words = "<b>Ship</b> [caf\u{e9}](https://example.com) ";
    let every = json!([
        { "kind": "text", "text": words },
        { "kind": "request" },
        { "kind": "branch" },
        { "kind": "runs" },
        { "kind": "proofs" },
        { "kind": "changes" },
        { "kind": "activity" },
        { "kind": "evidence" }
    ]);
    let twice = json!([{ "kind": "runs" }, { "kind": "runs" }]);
    let listed = [
        view(json!({ "blocks": every })),
        view(json!({ "id": "ab/c", "title": "Again", "blocks": twice })),
    ];
    let text = words.to_owned();
    let first = AppView {
        id: "release/today".into(),
        title: "Release".into(),
        blocks: vec![
            AppBlock::Text { text },
            AppBlock::Request,
            AppBlock::Branch,
            AppBlock::Runs,
            AppBlock::Proofs,
            AppBlock::Changes,
            AppBlock::Activity,
            AppBlock::Evidence,
        ],
    };
    let second = AppView {
        id: "ab/c".into(),
        title: "Again".into(),
        blocks: vec![AppBlock::Runs, AppBlock::Runs],
    };
    let views = vec![first, second];
    let found = Found::Apps { views };
    let seen = desk.give(rows(&req, &[views_row(&listed)], None));
    assert_eq!(seen, Some(Observation::Found { ticket, found }));
}

#[test]
fn the_largest_views_and_every_permitted_character_arrive_whole() {
    let mut desk = Desk::proving("studio.apps");
    let mut ask = |listed: &[Value]| {
        desk.session.lookup(Lookup::Apps).expect("queued");
        let req = request(desk.sent());
        match desk.give(rows(&req, &[views_row(listed)], None)) {
            Some(Observation::Found { found, .. }) => found,
            other => panic!("not found but {other:?}"),
        }
    };

    let title = "\u{e9}".repeat(MAX_APP_TITLE_BYTES / 2);
    let text = "\u{e9}".repeat(MAX_APP_TEXT_BYTES / 2);
    let id = |at: usize| format!("{}-{at}/{}", "a".repeat(38), "b".repeat(40));
    let blocks = vec![json!({ "kind": "text", "text": text }); MAX_APP_BLOCKS];
    let listed: Vec<Value> = (0..MAX_APPS)
        .map(|at| view(json!({ "id": id(at), "title": title, "blocks": blocks })))
        .collect();
    let block = AppBlock::Text { text };
    let views = (0..MAX_APPS)
        .map(|at| AppView {
            id: id(at),
            title: title.clone(),
            blocks: vec![block.clone(); MAX_APP_BLOCKS],
        })
        .collect();
    assert_eq!(ask(&listed), Found::Apps { views });

    // The neighbours of each refused range, which include the joiner of an emoji.
    let near = "~\u{a0}\u{61b}\u{61d}\u{200d}\u{2010}\u{2027}\u{202f}\u{2065}\u{206a}\u{1f600}";
    for text in [near, "\u{a0}", " x ", "x"] {
        let blocks = json!([{ "kind": "text", "text": text }]);
        let listed = view(json!({ "id": "a-/z-", "title": text, "blocks": blocks }));
        let text = text.to_owned();
        let shown = AppView {
            id: "a-/z-".into(),
            title: text.clone(),
            blocks: vec![AppBlock::Text { text }],
        };
        let views = vec![shown];
        assert_eq!(ask(&[listed]), Found::Apps { views });
    }
}

#[test]
fn views_that_break_the_contract_are_dropped_whole() {
    let good = || views_row(&[view(json!({}))]);
    let mut other = good();
    other["id"] = json!("other");
    let mut answers = vec![
        (vec![], None),
        (vec![good(), other], None),
        (vec![good()], Some("more")),
        (vec![], Some("more")),
        (vec![request_row("t1", 1, "x")], None),
    ];
    let whole = view(json!({}));
    for (field, value) in [
        ("table", json!("apps")),
        ("id", json!("Local")),
        ("rev", json!(0)),
        ("rev", json!(2)),
        ("row", json!({})),
        ("row", json!({ "apps": [whole] })),
        ("row", json!({ "views": null })),
        ("row", json!({ "views": whole })),
        ("row", json!({ "views": "x" })),
        ("row", json!({ "views": [] })),
        ("row", json!({ "views": [whole], "next": null })),
        ("row", json!({ "views": [whole], "path": "/tmp" })),
    ] {
        let mut row = good();
        row[field] = value;
        answers.push((vec![row], None));
    }
    let many: Vec<Value> = (0..=MAX_APPS)
        .map(|at| view(json!({ "id": format!("release/v{at}") })))
        .collect();
    answers.push((vec![views_row(&many)], None));
    let twins = [view(json!({})), view(json!({ "title": "Same name" }))];
    answers.push((vec![views_row(&twins)], None));

    let mut bad = vec![
        json!(null),
        json!("release/today"),
        json!(1),
        json!([]),
        json!({}),
        json!({ "title": "x", "blocks": [{ "kind": "runs" }] }),
        json!({ "id": "ab/c", "blocks": [{ "kind": "runs" }] }),
        json!({ "id": "ab/c", "title": "x" }),
        view(json!({ "script": "alert(1)" })),
        view(json!({ "url": "file:///etc/hosts" })),
    ];
    let long = format!("{}/b", "a".repeat(41));
    let tail = format!("ab/{}", "b".repeat(41));
    let shapes = ["", "release", "a/b", "ab/", "/ab", "ab/c/d", "ab//c"];
    let letters = ["Ab/c", "ab/C", "1b/c", "ab/1", "-b/c", "ab/-", "a_b/c"];
    let edges = [" ab/c", "ab/c ", "ab/c\n", "ab/c.d", "../ab"];
    let others = ["\u{e1}b/c", &long, &tail];
    for id in [&shapes[..], &letters, &edges, &others].concat() {
        bad.push(view(json!({ "id": id })));
    }
    for field in ["id", "title", "blocks"] {
        for value in [json!(null), json!(1), json!("  "), json!({}), json!([])] {
            bad.push(view(json!({ field: value })));
        }
    }
    let wide = |limit: usize| format!("{}x", "\u{e9}".repeat(limit / 2));
    for title in [String::new(), wide(MAX_APP_TITLE_BYTES)] {
        bad.push(view(json!({ "title": title })));
    }
    let crowd = vec![json!({ "kind": "runs" }); MAX_APP_BLOCKS + 1];
    bad.push(view(json!({ "blocks": crowd })));
    for block in [
        json!(null),
        json!("runs"),
        json!([]),
        json!({}),
        json!({ "kind": null }),
        json!({ "kind": "" }),
        json!({ "kind": "Runs" }),
        json!({ "kind": "terminal" }),
        json!({ "kind": ["runs"] }),
        json!({ "kind": "runs", "text": "x" }),
        json!({ "kind": "runs", "id": "r1" }),
        json!({ "kind": "text" }),
        json!({ "text": "x" }),
        json!({ "kind": "text", "text": null }),
        json!({ "kind": "text", "text": ["x"] }),
        json!({ "kind": "text", "text": "" }),
        json!({ "kind": "text", "text": "  " }),
        json!({ "kind": "text", "text": wide(MAX_APP_TEXT_BYTES) }),
        json!({ "kind": "text", "text": "x", "href": "https://example.com" }),
    ] {
        // One bad block spoils the good one beside it.
        bad.push(view(json!({ "blocks": [{ "kind": "runs" }, block] })));
    }
    let refused = ('\0'..='\u{1f}')
        .chain('\u{7f}'..='\u{9f}')
        .chain(['\u{61c}', '\u{200e}', '\u{200f}'])
        .chain('\u{2028}'..='\u{202e}')
        .chain('\u{2066}'..='\u{2069}');
    for character in refused {
        let text = format!("a{character}b");
        bad.push(view(json!({ "title": text })));
        let blocks = json!([{ "kind": "text", "text": text }]);
        bad.push(view(json!({ "blocks": blocks })));
    }
    for broken in bad {
        // One bad view spoils the good one beside it.
        let listed = [view(json!({ "id": "good/view" })), broken];
        answers.push((vec![views_row(&listed)], None));
    }

    let mut desk = Desk::proving("studio.apps");
    for (at, (listed, next)) in answers.into_iter().enumerate() {
        let ticket = desk.session.lookup(Lookup::Apps).expect("queued");
        let reply = rows(&request(desk.sent()), &listed, next);
        let error = LookupError::Damaged;
        let seen = desk.give(reply);
        let expected = Some(Observation::LookupFailed { ticket, error });
        assert_eq!(seen, expected, "answer {at}: {listed:?}");
    }
    assert_eq!(desk.session.status(), Status::Live);
    desk.session.lookup(Lookup::Apps).expect("queued");
    let seen = desk.give(rows(&request(desk.sent()), &[good()], None));
    assert!(matches!(seen, Some(Observation::Found { .. })));
}

#[test]
fn installed_views_are_dropped_when_the_view_is_no_longer_live() {
    let mut desk = Desk::proving("studio.apps");
    let answer = |req: &str| rows(req, &[views_row(&[view(json!({}))])], None);
    let updated = Some(Observation::Updated);
    let ask = |desk: &mut Desk| {
        let ticket = desk.session.lookup(Lookup::Apps).expect("queued");
        (ticket, request(desk.sent()))
    };

    let (ticket, req) = ask(&mut desk);
    let resync = HostFrame::Resync {
        reason: "gap".into(),
    };
    assert_eq!(desk.give(resync), updated);
    let error = LookupError::Outdated(Rejection::NotLive);
    assert!(!error.to_string().contains("nothing was sent"));
    let seen = desk.give(answer(&req));
    assert_eq!(seen, Some(Observation::LookupFailed { ticket, error }));
    let early = Err(SendError::Rejected(Rejection::NotLive));
    assert_eq!(desk.session.lookup(Lookup::Apps), early);
    assert!(desk.port.frames.is_empty());

    // Views hold nothing of a task, so the caller decides whether a newer request outdates them.
    assert_eq!(desk.give(state("c2", vec![task_row(6, 4)])), updated);
    assert_eq!(desk.sent(), ack("c2"));
    let (_, req) = ask(&mut desk);
    let newer = task_change("c2", "c3", Some(task_row(7, 5)));
    assert_eq!(desk.give(newer), updated);
    assert_eq!(desk.sent(), ack("c3"));
    let seen = desk.give(answer(&req));
    assert!(matches!(seen, Some(Observation::Found { .. })));

    // An answer that was already on its way when the person joined another host means nothing.
    let (ticket, req) = ask(&mut desk);
    desk.port.events.try_send(answer(&req)).expect("room");
    let late = wait(desk.events.recv()).expect("an event");
    let (transport, port) = Transport::pair(OTHER).expect("a transport");
    let (events, lost) = desk.session.connect(transport);
    assert_eq!(lost.lookups, vec![ticket]);
    assert_eq!(desk.session.receive(late), None);
    (desk.events, desk.port) = (events, port);
    desk.greet("c1");
    let unavailable = Err(SendError::Rejected(Rejection::AppsUnavailable));
    assert_eq!(desk.session.lookup(Lookup::Apps), unavailable);
    assert!(desk.port.frames.is_empty());
}

#[test]
fn installed_views_that_cannot_be_asked_for_send_nothing() {
    let offline = Err(SendError::Offline);
    assert_eq!(Session::default().lookup(Lookup::Apps), offline);
    let unavailable = Err(SendError::Rejected(Rejection::AppsUnavailable));
    for mut desk in [Desk::live(), Desk::remembering()] {
        assert_eq!(desk.session.lookup(Lookup::Apps), unavailable);
        assert!(desk.port.frames.is_empty());
        assert_eq!(desk.session.status(), Status::Live);
    }

    // They share the room of every other lookup, and leaving reports each of them once.
    let mut desk = Desk::proving("studio.apps");
    let mut waiting = Vec::new();
    for _ in 0..MAX_LOOKUPS {
        waiting.push(desk.session.lookup(Lookup::Apps).expect("queued"));
    }
    assert_eq!(desk.session.lookup(Lookup::Apps), Err(SendError::Busy));
    let ticket = waiting.remove(0);
    let error = LookupError::Refused {
        code: "busy".into(),
        detail: "Wait.".into(),
    };
    let declined = refused(&request(desk.sent()));
    let seen = desk.give(declined);
    assert_eq!(seen, Some(Observation::LookupFailed { ticket, error }));
    assert_eq!(desk.session.disconnect().lookups, waiting);
    assert_eq!(desk.session.lookup(Lookup::Apps), offline);
}

#[test]
fn a_connection_that_cannot_be_followed_ends() {
    let gap = HostFrame::Delta {
        epoch: "e1".into(),
        from: "c8".into(),
        to: "c9".into(),
        changes: vec![],
    };
    let declined = Reason::Refused {
        code: "busy".into(),
        detail: "Wait.".into(),
    };
    let person = || welcome(Door::Person);
    for (frames, reason) in [
        (vec![welcome(Door::Frame)], Reason::NotPerson),
        (vec![snapshot("c1")], Reason::Unexpected),
        (vec![refused(HELLO_REQUEST)], declined),
        (vec![person(), refused(HELLO_REQUEST)], Reason::Unexpected),
        (vec![person(), person()], Reason::Unexpected),
        (vec![person(), gap], Reason::Fault(Fault::Gap)),
    ] {
        let mut desk = Desk::new();
        let mut seen = None;
        for frame in frames {
            seen = desk.give(frame);
        }
        assert_eq!(seen, ended(reason));
        assert_eq!(desk.session.status(), Status::Offline);
        assert!(desk.port.frames.is_closed());
    }
}

#[cfg(unix)]
mod local {
    use std::fs::{self, DirBuilder, Permissions};
    use std::io::{ErrorKind, Read, Write};
    use std::net::Shutdown;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    use studio_link::Local;
    use studio_wire::{ErrorCode, PacketKind, PacketReader, Token, WireError, encode_host, packet};

    use super::*;

    const TOKEN: &str = "an-example-token-for-tests";

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let number = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = format!("sl-{}-{number}", std::process::id());
            let path = std::env::temp_dir().join(name);
            let created = DirBuilder::new().mode(0o700).create(&path);
            created.expect("a private folder");
            Self(path)
        }

        fn local(&self, patience: Duration) -> Local {
            Local {
                socket: self.0.join("s"),
                build: "test-1".into(),
                client: "client-1".into(),
                token: Token(TOKEN.into()),
                patience,
            }
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct Host {
        stream: UnixStream,
        packets: PacketReader,
    }

    impl Host {
        fn read(&mut self) -> ClientFrame {
            loop {
                let mut byte = [0];
                self.stream.read_exact(&mut byte).expect("a frame in time");
                let read = self.packets.read(&mut &byte[..]);
                if let Some(packet) = read.expect("a packet") {
                    return decode_client(packet.body).expect("a valid frame");
                }
            }
        }

        fn write(&mut self, frame: &HostFrame) {
            for chunk in encoded(frame).chunks(4093) {
                self.stream.write_all(chunk).expect("a reader");
            }
        }

        /// Proves that the client left, whatever it sent before.
        fn expect_end(&mut self) {
            let mut chunk = [0; 4096];
            loop {
                match self.stream.read(&mut chunk) {
                    Ok(0) => return,
                    Ok(_) => {}
                    // Linux reports this when the client left data unread.
                    Err(error) if error.kind() == ErrorKind::ConnectionReset => return,
                    Err(error) => panic!("the client is still connected ({error})"),
                }
            }
        }
    }

    fn encoded(frame: &HostFrame) -> Vec<u8> {
        let text = encode_host(frame).expect("a valid frame");
        packet(PacketKind::Json, text).expect("a packet")
    }

    /// Connects a session to a host that has read the hello.
    fn meet(patience: Duration) -> (Session, Events, Host) {
        let folder = Folder::new();
        let local = folder.local(patience);
        let listener = UnixListener::bind(&local.socket).expect("a socket");
        let (sender, connections) = mpsc::channel();
        thread::spawn(move || sender.send(listener.accept()));
        let mut session = Session::default();
        let (events, _) = session.connect(local.connect(FIRST).expect("a transport"));
        let connection = connections.recv_timeout(LIMIT).expect("a connection");
        let (stream, _) = connection.expect("a stream");
        stream.set_read_timeout(Some(LIMIT)).expect("a timeout");
        let mut host = Host {
            stream,
            packets: PacketReader::default(),
        };
        let ClientFrame::Hello { client, token, .. } = host.read() else {
            panic!("the first frame is not a hello");
        };
        assert_eq!((client.as_str(), token.0.as_str()), ("client-1", TOKEN));
        (session, events, host)
    }

    #[test]
    fn a_session_works_over_a_real_socket() {
        let (mut session, mut events, mut host) = meet(Local::PATIENCE);
        for frame in [welcome(Door::Person), snapshot("c1")] {
            host.write(&frame);
            let seen = next(&mut session, &mut events);
            assert_eq!(seen, Some(Observation::Updated));
        }
        let content = "+ a line\n".repeat(20_000);
        let command = session.send(stop("t1")).expect("queued");
        let ticket = session.read_text(&digest(content.as_bytes()));
        let ticket = ticket.expect("queued");
        assert_eq!(host.read(), ack("c1"));
        let submitted = request(host.read());

        for expected in [false, true] {
            let ClientFrame::Blob {
                req,
                offset,
                length,
                ..
            } = host.read()
            else {
                panic!("not a blob request");
            };
            let rest = &content.as_bytes()[offset as usize..];
            let bytes = rest[..rest.len().min(length as usize)].to_vec();
            let last = bytes.len() == rest.len();
            assert_eq!(last, expected);
            host.write(&HostFrame::BlobPart {
                req,
                offset,
                bytes,
                last,
            });
            let text = content.clone();
            let complete = last.then_some(Observation::Text { ticket, text });
            assert_eq!(next(&mut session, &mut events), complete);
        }

        // An answer sent right before the host leaves still counts.
        host.write(&accepted(&submitted));
        drop(host);
        let answer = Observation::Accepted {
            ticket: command,
            task: "t1".into(),
        };
        assert_eq!(next(&mut session, &mut events), Some(answer));
        assert_eq!(next(&mut session, &mut events), ended(Reason::Closed));
        assert_eq!(session.send(stop("t1")), Err(SendError::Offline));
        assert_eq!(session.model().tasks().len(), 1);
    }

    #[test]
    fn a_lookup_works_over_a_real_socket() {
        let (mut session, mut events, mut host) = meet(Local::PATIENCE);
        for frame in [welcome(Door::Person), snapshot("c1")] {
            host.write(&frame);
            let seen = next(&mut session, &mut events);
            assert_eq!(seen, Some(Observation::Updated));
        }
        assert_eq!(host.read(), ack("c1"));

        // A file close to the limit, which reaches the client in many small writes.
        let text = "let a = 1;\n".repeat(MAX_SOURCE_BYTES / 11);
        let ticket = session.lookup(source("src/a.rs")).expect("queued");
        let ClientFrame::Read {
            req,
            query,
            args,
            limit,
        } = host.read()
        else {
            panic!("not a read");
        };
        assert_eq!((query.as_str(), limit), ("repo.text", 1));
        let expected = json!({ "repo": "orchard", "base": BASE, "path": "src/a.rs" });
        assert_eq!(args, expected);
        host.write(&rows(&req, &[source_row("src/a.rs", &text)], None));
        let path = "src/a.rs".into();
        let found = Found::Text { path, text };
        let seen = next(&mut session, &mut events);
        assert_eq!(seen, Some(Observation::Found { ticket, found }));

        // The host leaves in the middle of the next answer.
        let ticket = session.lookup(files("src")).expect("queued");
        let req = request(host.read());
        let answer = encoded(&rows(&req, &[file_row("src/a.rs")], None));
        let half = &answer[..answer.len() / 2];
        host.stream.write_all(half).expect("a reader");
        drop(host);
        let code = ErrorCode::Truncated;
        let reason = Reason::Malformed(WireError { code, path: "" });
        let lost = Lost {
            lookups: vec![ticket],
            ..Lost::default()
        };
        let seen = next(&mut session, &mut events);
        assert_eq!(seen, Some(Observation::Ended { reason, lost }));
        assert!(wait(events.recv()).is_none());
        assert_eq!(session.lookup(files("src")), Err(SendError::Offline));
    }

    #[test]
    fn a_broken_host_ends_the_connection_with_a_reason() {
        let malformed = |code| Reason::Malformed(WireError { code, path: "" });
        let whole = encoded(&welcome(Door::Person));
        let partial = [whole.as_slice(), &whole[..3]].concat();
        for (bytes, leaves, reason) in [
            (vec![], false, Reason::TimedOut),
            (partial.clone(), false, Reason::TimedOut),
            (partial, true, malformed(ErrorCode::Truncated)),
            // Audio was never negotiated.
            (vec![0, 0, 0, 1, 2], false, malformed(ErrorCode::Kind)),
        ] {
            let (mut session, mut events, mut host) = meet(Duration::from_secs(1));
            host.stream.write_all(&bytes).expect("a reader");
            if leaves {
                host.stream.shutdown(Shutdown::Write).expect("an end");
            }
            if bytes.starts_with(&whole) {
                let seen = next(&mut session, &mut events);
                assert_eq!(seen, Some(Observation::Updated));
            }
            assert_eq!(next(&mut session, &mut events), ended(reason));
            host.expect_end();
        }
    }

    #[test]
    fn leaving_closes_the_socket_even_when_the_queue_is_full() {
        let resync = HostFrame::Resync {
            reason: "gap".into(),
        };
        for frames in [0, 200] {
            // The other half stays alive, so only the dropped one can end the connection.
            let (session, events, mut host) = meet(Local::PATIENCE);
            (0..frames).for_each(|_| host.write(&resync));
            drop(session);
            host.expect_end();
            drop(events);

            let (session, events, mut host) = meet(Local::PATIENCE);
            (0..frames).for_each(|_| host.write(&resync));
            drop(events);
            host.expect_end();
            drop(session);
        }
    }

    #[test]
    fn only_a_private_socket_receives_the_token() {
        let attempt = |local: &Local| {
            let mut session = Session::default();
            let (mut events, _) = session.connect(local.connect(FIRST).expect("a transport"));
            next(&mut session, &mut events)
        };
        let folder = Folder::new();
        let mut local = folder.local(Local::PATIENCE);
        let missing = Reason::Unreachable(ErrorKind::NotFound);
        assert_eq!(attempt(&local), ended(missing));

        let listener = UnixListener::bind(&local.socket).expect("a socket");
        listener.set_nonblocking(true).expect("a mode");
        let shared = Permissions::from_mode(0o750);
        fs::set_permissions(&folder.0, shared).expect("permissions");
        assert_eq!(attempt(&local), ended(Reason::NotPrivate));
        assert!(listener.accept().is_err());

        local.token = Token("short".into());
        let error = local.connect(FIRST).err();
        assert_eq!(error.map(|error| error.path), Some("token"));
    }
}
