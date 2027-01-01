//! Sends to a host that takes the Tray beside the words. The port frames each one with the real
//! model, so what these journeys compare is what the host would read. The journeys of an older
//! host, which gets the Tray after the words, are in `working_set_tests.rs`.
use super::*;
use crate::working_set::tray::BlockKind;
use studio_model::{MAX_TRAY_BYTES, TRAY_CAPABILITY};

const A: &str = "src/a.rs";
/// Text that the request itself could not hold, because it would change what the model receives.
const QUOTED: &str = "Copied from [Source src/b.rs:1 · orchard@abc] and [Source ";

/// These rows on a host that takes the Tray beside the words.
fn beside(rows: Vec<Row>) -> Model {
    sendable_with(rows, Some(TRAY_CAPABILITY))
}

impl Kept {
    /// Frames a send with the Tray as a real port does, so the model can also refuse it.
    pub(super) fn send_beside(&mut self, command: Command<'_>) -> Result<u64, String> {
        let frame = self
            .model
            .command("r1", command)
            .map_err(|why| why.to_string())?;
        let studio_wire::ClientFrame::Submit { tag, payload, .. } = frame else {
            unreachable!("a send is a submit frame");
        };
        self.commands.push(match tag.as_str() {
            "task.start" => "start",
            studio_model::FOLLOW_UP_CAPABILITY => "follow-up",
            studio_model::QUEUE_CAPABILITY => "queue",
            other => panic!("{other} carries no Tray"),
        });
        self.sent
            .push(payload["text"].as_str().expect("the words").to_owned());
        self.payloads.push(payload);
        Ok(500 + self.sent.len() as u64)
    }
}

/// What the host says about attachments of task `a`: one that came with revision 1, and one that
/// waits under the ticket of [`checking_task`].
#[cfg(debug_assertions)]
fn attached_row(rev: u64, queued: bool) -> Row {
    let facts = |digest: &str, name: &str| {
        json!({
            "digest": digest.repeat(64), "bytes": 300, "files": 0, "blocks": 1, "names": [name]
        })
    };
    let mut sent = facts("1", "Earlier log");
    sent["revision"] = 1.into();
    let mut waiting = facts("2", "Waiting log");
    waiting["ticket"] = "q1".into();
    let fields = json!({
        "id": "a", "rev": rev, "sent": [sent],
        "queued": if queued { waiting } else { serde_json::Value::Null }
    });
    Row {
        table: "trays".into(),
        id: "a".into(),
        rev,
        row: fields.as_object().unwrap().clone(),
    }
}

fn gather_text(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
    task: Option<&str>,
    text: &str,
) {
    let key = task.map(str::to_owned);
    page.update(cx, |p, _| {
        p.working
            .desk
            .tray_mut(&key)
            .gather(BlockKind::Other, "log", "Log", text)
            .unwrap();
    });
}

fn blocks(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
    task: Option<&str>,
) -> usize {
    let key = task.map(str::to_owned);
    page.update(cx, |p, _| {
        p.working.desk.tray(&key).map_or(0, |t| t.blocks().len())
    })
}

fn send(page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, delivery: Delivery) {
    page.update_in(cx, |p, w, cx| p.submit(delivery, w, cx));
}

fn answer(page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, event: Event<u64>) {
    page.update_in(cx, |p, w, cx| p.observe(event, w, cx));
    cx.run_until_parked();
}

fn refused(ticket: u64) -> Event<u64> {
    Event::Refused {
        ticket,
        detail: "Not now.".into(),
    }
}

fn accepted(ticket: u64, task: &str) -> Event<u64> {
    Event::Accepted {
        ticket,
        task: task.into(),
    }
}

/// New work on the one repository and the one model.
fn new_work(page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext) {
    page.update_in(cx, |p, w, cx| p.go(None, w, cx));
    page.update(cx, |p, _| {
        let live = p.port.borrow();
        let model = live.model();
        p.here.draft.target = model
            .repos()
            .first()
            .map(|r| (r.id.clone(), r.base.clone()));
        p.here.draft.route = model.route("opus").cloned();
    });
}

#[gpui::test]
fn new_work_goes_out_as_typed_with_the_tray_beside_it(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, sending(beside(vec![checking_task(5, 1, false)])));
    new_work(&page, cx);
    cx.simulate_input("Start the work");
    gather_file(&page, cx, None, A, Role::Editable);
    gather_text(&page, cx, None, QUOTED);
    send(&page, cx, Delivery::Now);
    assert_eq!(port.borrow().commands, ["start"]);
    assert_eq!(
        port.borrow().sent,
        ["Start the work"],
        "the words are as typed"
    );
    assert_eq!(
        port.borrow().payloads[0]["tray"],
        json!({
            "version": 1,
            "entries": [
                { "kind": "file", "role": "editable", "path": A, "text": "// src/a.rs\n" },
                { "kind": "other", "label": "Log", "text": QUOTED }
            ]
        }),
        "the quotation goes along whole"
    );

    answer(&page, cx, refused(501));
    assert_eq!(tray_paths(&page, cx, None), [A], "a refusal takes nothing");
    assert_eq!(blocks(&page, cx, None), 1);
    send(&page, cx, Delivery::Now);
    assert_eq!(
        port.borrow().payloads[0],
        port.borrow().payloads[1],
        "the same request can go again"
    );

    // What joins while the host answers waits for the next send.
    gather_file(&page, cx, None, "src/b.rs", Role::Reference);
    port.borrow_mut().model = beside(vec![checking_task(5, 1, false), task("n", "starting")]);
    answer(&page, cx, accepted(502, "n"));
    assert_eq!(tray_paths(&page, cx, None), ["src/b.rs"]);
    assert_eq!(blocks(&page, cx, None), 0, "only what went along left");
    let boundary = page.update(cx, |p, _| p.working.desk.sent("n").cloned());
    assert!(
        boundary.is_some_and(|b| b.editable.contains(A)),
        "the new task keeps its edit set"
    );
}

#[gpui::test]
fn a_follow_up_brings_its_notes_beside_the_words_and_settles_them_once(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, sending(beside(vec![checking_task(5, 1, false)])));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("Please address this");
    page.update(cx, |p, _| {
        let note = NewNote {
            task: "a".into(),
            path: A.into(),
            start: 3,
            end: 4,
            body: format!("Rename this. {QUOTED}"),
            ..NewNote::default()
        };
        p.working.desk.board.add_note(&note).unwrap();
        p.working.desk.gather_notes(&Some("a".into()), "a").unwrap();
    });
    let unsent = |cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            let notes = p.working.desk.board.notes("a");
            notes.iter().filter(|n| !n.sent).count()
        })
    };
    send(&page, cx, Delivery::Now);
    assert_eq!(port.borrow().commands, ["follow-up"]);
    assert_eq!(port.borrow().sent, ["Please address this"]);
    let entry = port.borrow().payloads[0]["tray"]["entries"][0].clone();
    assert_eq!(entry["kind"], "note");
    assert!(entry["text"].as_str().unwrap().contains("Rename this."));

    answer(&page, cx, refused(501));
    assert_eq!(
        (unsent(cx), blocks(&page, cx, Some("a"))),
        (1, 1),
        "a refused follow-up keeps its note open and in the Tray"
    );
    send(&page, cx, Delivery::Now);
    port.borrow_mut().model = beside(vec![checking_task(6, 2, false)]);
    answer(&page, cx, accepted(502, "a"));
    assert_eq!(
        (unsent(cx), blocks(&page, cx, Some("a"))),
        (0, 0),
        "accepted, the note counts as sent although the words never held it"
    );
}

#[gpui::test]
fn words_that_fill_the_request_leave_the_tray_its_whole_room(cx: &mut TestAppContext) {
    // Together these are over 16 KiB, which an older host would have to refuse.
    let mut row = checking_task(5, 1, false);
    let full = MAX_TEXT_BYTES - FOLLOW_UP_SEPARATOR.len() - 1;
    row.row.insert("text".into(), "x".repeat(full).into());
    let (page, port, cx) = open(cx, sending(beside(vec![row])));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("y");
    gather_text(&page, cx, Some("a"), &"z".repeat(MAX_TEXT_BYTES));
    send(&page, cx, Delivery::Now);
    assert_eq!(
        page.update(cx, |p, _| p.here.message.clone()),
        None,
        "nothing stands in the way"
    );
    assert_eq!(port.borrow().sent, ["y"]);
    answer(&page, cx, refused(501));

    // The attachment has a limit of its own, and the sentence names that one.
    page.update(cx, |p, _| {
        let tray = p.working.desk.tray_mut(&Some("a".into()));
        for at in 0..3 {
            let path = format!("src/large{at}.rs");
            tray.add_file(&path, Role::Reference).unwrap();
            tray.feed(&path, "z".repeat(MAX_TRAY_BYTES / 3)).unwrap();
        }
    });
    send(&page, cx, Delivery::Now);
    assert_eq!(port.borrow().sent.len(), 1, "nothing was sent");
    assert_eq!(
        page.update(cx, |p, _| p.here.message.clone()).as_deref(),
        Some("The Tray is over 128 KiB. Use Fit or exclude files.")
    );
    assert!(
        page.update(cx, |p, _| p.requests.is_empty()),
        "no request waits to settle the Tray"
    );
    assert_eq!(tray_paths(&page, cx, Some("a")).len(), 3, "the Tray stays");
}

#[gpui::test]
fn a_send_for_a_task_that_is_gone_keeps_the_tray(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, sending(beside(vec![checking_task(5, 1, false)])));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("Please address this");
    gather_file(&page, cx, Some("a"), A, Role::Reference);
    // The task leaves before the page hears of it.
    port.borrow_mut().model = beside(vec![task("b", "checking")]);
    for delivery in [Delivery::Now, Delivery::After] {
        send(&page, cx, delivery);
    }
    assert!(port.borrow().sent.is_empty(), "nothing leaves");
    assert_eq!(
        page.update(cx, |p, _| p.here.message.clone()).as_deref(),
        Some("This task is no longer listed.")
    );
    assert_eq!(tray_paths(&page, cx, Some("a")), [A]);
}

#[gpui::test]
fn without_a_tray_a_send_is_the_plain_command_of_before(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, sending(beside(vec![checking_task(5, 1, false)])));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("Only words");
    send(&page, cx, Delivery::Now);
    assert_eq!(port.borrow().commands, ["follow-up"]);
    assert_eq!(port.borrow().sent, ["Only words"]);
    assert!(
        port.borrow().payloads.is_empty(),
        "a host sees no field that it does not need"
    );
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_queued_message_shows_what_waits_with_it_and_view_reads_exactly_that(cx: &mut TestAppContext) {
    let (page, port, cx) = open(
        cx,
        sending(beside(vec![
            checking_task(5, 1, false),
            attached_row(1, false),
        ])),
    );
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    let tree = a11y(cx);
    assert!(
        tree.contains("View attached context, Attached: Earlier log"),
        "the request shows what came with it"
    );
    cx.simulate_input("After this, tidy up");
    gather_text(&page, cx, Some("a"), QUOTED);
    send(&page, cx, Delivery::After);
    assert_eq!(port.borrow().commands, ["queue"]);
    assert_eq!(port.borrow().sent, ["After this, tidy up"]);
    assert_eq!(
        port.borrow().payloads[0]["tray"]["entries"][0]["text"],
        QUOTED
    );

    port.borrow_mut().model = beside(vec![checking_task(6, 1, true), attached_row(2, true)]);
    answer(&page, cx, accepted(501, "a"));
    assert_eq!(blocks(&page, cx, Some("a")), 0, "the queued text left");
    assert!(a11y(cx).contains("View attached context, Attached: Waiting log"));

    press(cx, "attached-queued-0");
    let digest = "2".repeat(64);
    assert_eq!(
        port.borrow().reads.last(),
        Some(&digest),
        "View reads the stored text and nothing else"
    );
    let ticket = 7_000 + port.borrow().reads.len() as u64;
    let stored = json!({
        "version": 1,
        "entries": [{ "kind": "other", "label": "Waiting log", "text": QUOTED }]
    });
    answer(
        &page,
        cx,
        Event::Text {
            ticket,
            result: Ok(stored.to_string()),
        },
    );
    let tree = a11y(cx);
    for shown in ["Context: Waiting log", QUOTED] {
        assert!(tree.contains(shown), "{shown} is in the reader");
    }

    // Once the host no longer names this text, its reader closes. No old text stays on screen.
    port.borrow_mut().model = beside(vec![checking_task(7, 1, false), attached_row(3, false)]);
    answer(&page, cx, Event::Updated);
    let tree = a11y(cx);
    assert!(!tree.contains("Waiting log") && tree.contains("Earlier log"));
    assert_eq!(port.borrow().sent.len(), 1, "reading sends nothing");
}

/// Task `a` after a stop, so its composer holds the whole request and Send reviews a correction.
/// Revision 1 has a change.
#[cfg(debug_assertions)]
fn stopped_task() -> Row {
    let mut row = task("a", "stopped");
    row.row.insert("decision".into(), serde_json::Value::Null);
    row.row.insert("stopRequested".into(), true.into());
    row
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_correction_names_what_goes_along_and_only_new_work_leaves_it_behind(cx: &mut TestAppContext) {
    let (page, port, cx) = open(
        cx,
        sending(beside(vec![stopped_task(), attached_row(1, false)])),
    );
    cx.simulate_resize(size(px(390.), px(544.)));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input(" but only the title");
    cx.run_until_parked();
    send(&page, cx, Delivery::Now);
    let draft = page.update(cx, |p, _| p.here.draft.clone());
    assert!(draft.text.ends_with(" but only the title") && !draft.follow_up);
    let tree = a11y(cx);
    for shown in [
        "Goes along with this correction",
        "The worker and every model review also read 1 attachment · 1 text · 1 KiB. A correction replaces only the words. Removing a file reference does not remove an attachment.",
        "r1 · 1 text · 1 KiB",
        "View attached context, r1: Earlier log",
        "The change from r1 goes along, and the worker continues from it.",
        "Only new work leaves this behind. It has a draft of its own, so copy the words you want first. Opening it sends nothing, and this correction stays here.",
        "Open New work",
        "Send correction",
    ] {
        assert!(tree.contains(shown), "{shown} is in the sheet");
    }
    let group = cx.debug_bounds("carried").expect("the group is drawn");
    assert!(
        group.left() >= px(0.) && group.right() <= px(390.),
        "a narrow window cuts nothing off: {group:?}"
    );

    // Reading the exact text leaves the sheet. The correction waits as an unsent draft.
    cx.simulate_resize(size(px(1280.), px(900.)));
    press(cx, "carried-0");
    assert_eq!(port.borrow().reads.last(), Some(&"1".repeat(64)));
    page.update(cx, |p, cx| {
        assert!(p.sheet.is_none());
        assert!(p.here.draft == draft && p.editor.text(cx) == draft.text);
    });
    let ticket = 7_000 + port.borrow().reads.len() as u64;
    let stored = json!({
        "version": 1,
        "entries": [{ "kind": "other", "label": "Earlier log", "text": QUOTED }]
    });
    answer(
        &page,
        cx,
        Event::Text {
            ticket,
            result: Ok(stored.to_string()),
        },
    );
    let tree = a11y(cx);
    for shown in ["Attached context · r1", "Context: Earlier log", QUOTED] {
        assert!(tree.contains(shown), "{shown} is in the reader");
    }

    // New work starts empty. Nothing is sent, moved or copied, and the correction is still there.
    send(&page, cx, Delivery::Now);
    press(cx, "open-new-work");
    page.update(cx, |p, cx| {
        assert!(p.key.is_none() && p.sheet.is_none());
        assert!(p.here.draft.text.is_empty() && p.editor.text(cx).is_empty());
    });
    let tree = a11y(cx);
    for gone in ["Goes along with this correction", "Earlier log"] {
        assert!(!tree.contains(gone), "{gone} stays with the task");
    }
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    page.update(cx, |p, cx| {
        assert_eq!(p.here.draft.text, draft.text);
        assert_eq!(p.here.draft.revision, Some(1));
        assert_eq!(p.editor.text(cx), draft.text);
    });
    assert!(port.borrow().sent.is_empty() && port.borrow().commands.is_empty());
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_correction_names_an_earlier_change_and_says_nothing_when_nothing_goes_along(
    cx: &mut TestAppContext,
) {
    let bare = without_candidate(stopped_task());
    let mut seeded = bare.clone();
    seeded.row.insert("seed".into(), "c".repeat(64).into());
    for (row, earlier) in [(bare, false), (seeded, true)] {
        let (page, _, cx) = open(cx, sending(beside(vec![row])));
        page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.simulate_input(" but only the title");
        cx.run_until_parked();
        send(&page, cx, Delivery::Now);
        let tree = a11y(cx);
        assert!(tree.contains("Send correction"));
        for line in [
            "Goes along with this correction",
            "An earlier change of this task goes along, and the worker continues from it.",
            "Open New work",
        ] {
            assert_eq!(tree.contains(line), earlier, "{line}");
        }
        assert!(
            !tree.contains("Removing a file reference"),
            "no attachment is claimed where the host names none"
        );
    }
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_correction_never_leaves_with_an_attachment_that_its_review_did_not_name(
    cx: &mut TestAppContext,
) {
    let rows = |trays: Row| beside(vec![stopped_task(), trays]);
    let changed = || {
        let mut row = attached_row(2, false);
        row.row.get_mut("sent").unwrap()[0]["digest"] = "3".repeat(64).into();
        rows(row)
    };
    let (f, cx) = Fixture::mount(cx, rows(attached_row(1, false)));
    cx.simulate_resize(size(px(390.), px(544.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input(" but only the title");
    cx.run_until_parked();
    let draft = f.page.update(cx, |p, _| p.here.draft.clone());
    let review = |cx: &mut VisualTestContext| {
        f.page
            .update_in(cx, |p, w, cx| p.submit(Delivery::Now, w, cx));
        assert!(a11y(cx).contains("Send correction"));
        cx.simulate_keystrokes("end");
        a11y(cx);
    };
    let waits = |cx: &mut VisualTestContext| {
        assert!(f.port.borrow().actions.is_empty(), "nothing was sent");
        f.page.update(cx, |p, _| {
            assert!(p.sheet.is_none() && p.here.draft == draft);
            assert_eq!(
                p.here.message.as_deref(),
                Some("The work or destination changed. Review the correction again.")
            );
            p.here.message = None;
        });
    };

    // The row changes between the press and its release. The task itself is the same as before.
    review(cx);
    let at = cx.debug_bounds("send-correction").unwrap().center();
    cx.simulate_mouse_down(at, gpui::MouseButton::Left, Default::default());
    f.port.borrow_mut().model = changed();
    cx.simulate_mouse_up(at, gpui::MouseButton::Left, Default::default());
    waits(cx);

    // An update that arrives while the person still reads closes the sheet as well.
    f.event(cx, Event::Updated);
    review(cx);
    f.port.borrow_mut().model = rows(attached_row(3, false));
    f.event(cx, Event::Updated);
    waits(cx);

    // A new review names what goes along now, and the press sends the words and nothing else.
    review(cx);
    press(cx, "send-correction");
    assert_eq!(
        f.port.borrow().actions,
        [Action::Revise(
            Subject {
                task: "a".into(),
                revision: 1
            },
            "opus".into(),
            draft.text.clone()
        )]
    );
}
