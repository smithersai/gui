//! The Working Set in a real native test window with a mock port. The port keeps the Working
//! Set's document in memory and records every read, save and send, so each journey can prove
//! that nothing was sent, approved or run.
use super::*;
use crate::surface::slots::SlotName;
use crate::surface::{self, Listing, Origin};
use crate::working_set::Verb;
use crate::working_set::capture::Capture;
use crate::working_set::desk::ListSettings;
use crate::working_set::items::{self, NewNote, Severity, Stop};
use crate::working_set::port::{self as ws, Loaded, Snapshot};
use crate::working_set::reach::Target;
use crate::working_set::tray::Role;
use crate::working_set::view::{Input, TRAY_NEEDS_FOLLOW_UP, Tab};
// Only the tests that measure what is drawn set a window size, and they need a debug build.
#[cfg(debug_assertions)]
use gpui::size;
use serde_json::json;
use std::time::Duration;
use studio_model::{Found, Lookup};

#[path = "tray_send_tests.rs"]
mod tray_send;

/// A port with private Working Set storage. It never runs anything.
struct Kept {
    model: Model,
    snapshot: Snapshot,
    saves: Vec<serde_json::Value>,
    lookups: Vec<studio_model::Lookup>,
    /// Blob digests asked through `read_text`, in order. The ticket of the nth is `7_000 + n`.
    reads: Vec<String>,
    sent: Vec<String>,
    /// The command of each send that `accept` let through, in order: `start`, `follow-up` or
    /// `queue`.
    commands: Vec<&'static str>,
    /// The payload of each send that carried the Tray beside its words.
    payloads: Vec<serde_json::Value>,
    /// Send journeys set this. Each accepted send then records its exact text, and the ticket
    /// of the nth send is `500 + n`. Otherwise every send is refused.
    accept: bool,
    /// Save journeys set this. Each Save is then refused at once with these words.
    refuse: Option<String>,
    /// Every Save asked, refused ones too.
    asked: usize,
}

impl Kept {
    fn new(model: Model) -> Self {
        let mut snapshot = Snapshot::default();
        snapshot.storage.available = true;
        Self {
            model,
            snapshot,
            saves: Vec::new(),
            lookups: Vec::new(),
            reads: Vec::new(),
            sent: Vec::new(),
            commands: Vec::new(),
            payloads: Vec::new(),
            accept: false,
            refuse: None,
            asked: 0,
        }
    }
}

impl Port for Kept {
    type Ticket = u64;
    fn model(&self) -> &Model {
        &self.model
    }
    fn send(&mut self, command: Command<'_>) -> Result<u64, String> {
        if !self.accept {
            self.sent.push("send".into());
            return Err("These tests never send.".into());
        }
        if matches!(command, Command::WithTray { .. }) {
            return self.send_beside(command);
        }
        let (kind, text) = match command {
            Command::Start { text, .. } => ("start", text.to_owned()),
            Command::FollowUp { text, .. } => ("follow-up", text.to_owned()),
            Command::Queue { text, .. } => ("queue", text.to_owned()),
            _ => panic!(
                "a Working Set journey sends only new work, follow-ups and queued follow-ups"
            ),
        };
        self.commands.push(kind);
        self.sent.push(text);
        Ok(500 + self.sent.len() as u64)
    }
    fn read_text(&mut self, digest: &str) -> Result<u64, String> {
        self.reads.push(digest.to_owned());
        Ok(7_000 + self.reads.len() as u64)
    }
    fn lookup(&mut self, query: studio_model::Lookup) -> Result<u64, String> {
        self.lookups.push(query);
        Ok(1_000 + self.lookups.len() as u64)
    }
    fn reconnect(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn restore(&self, _: Option<&str>) -> Option<Draft> {
        None
    }
    fn save(&mut self, _: Option<&str>, _: &Draft, _: u64) -> Result<(), String> {
        Ok(())
    }
    fn microphone(&self) -> Microphone {
        Microphone::Unavailable(String::new())
    }
    fn request_permission(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn start_listening(&mut self, _: u64) -> Result<(), String> {
        Err("No microphone.".into())
    }
    fn stop_listening(&mut self, _: u64) {}
    fn working_set(&self) -> Snapshot {
        self.snapshot.clone()
    }
    fn working_set_request(&mut self, request: ws::Request) -> Result<(), String> {
        if let ws::Request::Save { state } = request {
            self.asked += 1;
            if let Some(why) = &self.refuse {
                return Err(why.clone());
            }
            self.snapshot.storage.sequence += 1;
            self.snapshot.storage.state = Rc::new(state.clone());
            self.saves.push(state);
        }
        Ok(())
    }
}

fn open(
    cx: &mut TestAppContext,
    port: Kept,
) -> (
    Entity<WorkingPage<Kept>>,
    Rc<RefCell<Kept>>,
    &mut VisualTestContext,
) {
    let port = Rc::new(RefCell::new(port));
    let (page, cx) = cx.add_window_view(|w, cx| WorkingPage::new(port.clone(), w, cx));
    cx.simulate_accessibility_activation();
    cx.update(|w, _| w.activate_window());
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    cx.run_until_parked();
    (page, port, cx)
}

fn a11y(cx: &mut VisualTestContext) -> String {
    cx.update(|w, _| w.refresh());
    cx.run_until_parked();
    cx.update(|w, _| w.debug_a11y_tree_json()).unwrap()
}

#[gpui::test]
fn an_empty_working_set_draws_nothing_and_sends_nothing(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    let tree = a11y(cx);
    assert!(
        !tree.contains("Tray ·") && !tree.contains("Working Set ·"),
        "nothing is drawn"
    );
    let (composed, held) = page.update(cx, |p, _| (p.working_compose("hello"), p.working_held()));
    assert_eq!(
        composed.unwrap(),
        ("hello".to_owned(), None),
        "an empty Tray leaves the words as typed"
    );
    assert_eq!(held, None);
    assert!(port.borrow().sent.is_empty());
}

#[gpui::test]
fn attention_badges_follow_priority_and_a_jump_decides_nothing(cx: &mut TestAppContext) {
    let (page, port, cx) = open(
        cx,
        Kept::new(live(vec![task("f", "failed"), task("r", "review")])),
    );
    let (failed, done) = page.update(cx, |p, cx| {
        (p.working_badge("f", cx), p.working_badge("r", cx))
    });
    assert!(
        failed.is_some_and(|(n, why)| n >= 1 && why.starts_with("Failure")),
        "a failed task asks for you"
    );
    assert!(
        done.is_some_and(|(n, why)| n == 1 && why.starts_with("Done")),
        "finished work is listed"
    );
    page.update(cx, |p, _| {
        p.working.desk.set_settings(
            items::ATTENTION,
            ListSettings {
                dismiss: None,
                silent: Some(vec![Severity::Completion]),
            },
        );
    });
    assert_eq!(
        page.update(cx, |p, cx| p.working_badge("r", cx)),
        None,
        "silent completions raise no badge"
    );
    page.update_in(cx, |p, w, cx| p.working_verb(Verb::Unread, None, w, cx));
    assert_eq!(
        page.update(cx, |p, _| p.key.clone()),
        Some("f".to_owned()),
        "⇧⌘U goes to the failure"
    );
    let read = page.update(cx, |p, _| {
        p.working
            .desk
            .board
            .item(&Stop::new("f", items::ATTENTION, "failure"))
            .map(|i| i.state)
    });
    assert_eq!(read, Some(items::State::Read), "going to it reads it");
    assert!(
        port.borrow().sent.is_empty(),
        "navigation never sends or decides"
    );
    assert!(!port.borrow().saves.is_empty(), "the reads are kept");
}

#[gpui::test]
fn f2_traverses_and_escape_returns_to_the_draft_and_its_caret(cx: &mut TestAppContext) {
    let (page, _, cx) = open(cx, Kept::new(live(vec![task("f", "failed")])));
    cx.simulate_input("hello world");
    let draft = |p: &mut WorkingPage<Kept>, cx: &mut Context<WorkingPage<Kept>>| {
        p.changed(cx);
        (
            p.key.clone(),
            p.here.draft.text.clone(),
            p.here.draft.selection.clone(),
        )
    };
    let before = page.update(cx, draft);
    assert_eq!(before.1, "hello world");
    page.update_in(cx, |p, w, cx| p.working_verb(Verb::Next, None, w, cx));
    let counter = page.update(cx, |p, _| (p.key.clone(), p.working.step.clone()));
    assert_eq!(counter.0, Some("f".to_owned()));
    assert!(
        counter.1.is_some_and(|c| c.starts_with("1/")),
        "the counter says where the traversal is"
    );
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    let after = page.update(cx, draft);
    assert_eq!(after, before, "Esc returns to the draft and its caret");
}

#[gpui::test]
fn jumps_go_back_along_the_tasks_jumplist(cx: &mut TestAppContext) {
    let (page, _, cx) = open(
        cx,
        Kept::new(live(vec![task("f", "failed"), task("g", "failed")])),
    );
    page.update_in(cx, |p, w, cx| {
        p.working_go(Stop::new("f", items::ATTENTION, "failure"), false, w, cx)
    });
    page.update_in(cx, |p, w, cx| {
        p.working_go(Stop::new("g", items::ATTENTION, "failure"), false, w, cx)
    });
    assert_eq!(page.update(cx, |p, _| p.key.clone()), Some("g".to_owned()));
    page.update_in(cx, |p, w, cx| p.working_verb(Verb::Back, None, w, cx));
    assert_eq!(
        page.update(cx, |p, _| p.key.clone()),
        Some("f".to_owned()),
        "⌃− returns to where the last Go began"
    );
}

#[cfg(debug_assertions)]
#[gpui::test]
fn the_float_keeps_its_words_through_hiding_updates_and_layout_changes(cx: &mut TestAppContext) {
    let (page, _, cx) = open(cx, Kept::new(live(vec![task("f", "failed")])));
    page.update_in(cx, |p, w, cx| {
        p.working_verb(Verb::Float, None, w, cx);
        p.working_load(Input::Text, "kept words", w, cx);
        p.working_hide(w, cx);
        p.observe(Event::Updated, w, cx);
        p.surface_reset(cx);
        p.working_verb(Verb::Float, None, w, cx);
        p.working_verb(Verb::Float, None, w, cx);
    });
    let (text, fields, open) = page.update(cx, |p, cx| {
        (
            p.working
                .input(Input::Text)
                .unwrap()
                .read(cx)
                .text()
                .to_owned(),
            p.working.inputs.len(),
            p.working.floating.open().count(),
        )
    });
    assert_eq!(text, "kept words");
    assert_eq!(
        (fields, open),
        (Input::ALL.len(), 1),
        "one panel and one field each, raised instead of duplicated"
    );
    for (width, height) in [(390., 544.), (720., 900.), (1280., 900.)] {
        cx.simulate_resize(size(px(width), px(height)));
        a11y(cx);
        let panel = cx.debug_bounds("working-set").expect("the panel is drawn");
        assert!(
            panel.left() >= px(0.) && panel.top() >= px(0.),
            "on screen at {width}×{height}"
        );
        assert!(
            panel.right() <= px(width) && panel.bottom() <= px(height),
            "inside at {width}×{height}"
        );
    }
}

#[gpui::test]
fn labels_gather_exactly_the_rows_chosen(cx: &mut TestAppContext) {
    let (page, _, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    let capture =
        Capture::parse(&json!({ "id": "t", "template": "FAIL {name}", "key": ["name"] })).unwrap();
    page.update_in(cx, |p, w, cx| {
        p.working
            .desk
            .publish_scan("f", &capture, &capture.scan("FAIL a\nFAIL b\nFAIL c\n"), "");
        p.go(Some("f".into()), w, cx);
        p.working.list = Some("capture:t".into());
        p.working_open(Tab::Lists, w, cx);
        p.working_verb(Verb::Labels, None, w, cx);
    });
    let rows: Vec<(String, String)> = page.update(cx, |p, _| {
        let labels = p.working.labels.as_ref().expect("labels are open");
        labels
            .entries()
            .iter()
            .filter_map(|(label, target)| match target {
                Target::Row(key) => Some((label.clone(), key.clone())),
                Target::Part(_) => None,
            })
            .collect()
    });
    assert_eq!(rows.len(), 3);
    for (label, _) in [&rows[0], &rows[2]] {
        for letter in label.chars() {
            cx.simulate_keystrokes(&letter.to_string());
        }
    }
    // A refresh between choosing and gathering keeps every label on its row.
    page.update(cx, |p, _| {
        p.working
            .desk
            .publish_scan("f", &capture, &capture.scan("FAIL c\nFAIL b\nFAIL a\n"), "");
    });
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let gathered = page.update(cx, |p, _| {
        p.working
            .desk
            .tray(&Some("f".into()))
            .map_or(0, |t| t.blocks().len())
    });
    assert_eq!(gathered, 2, "Return gathers exactly the two chosen rows");
    assert!(page.update(cx, |p, _| p.working.labels.is_none()));
}

/// The layout leaf that holds `part`, such as `part:terminal`, at the window's size now.
#[cfg(debug_assertions)]
fn leaf_of(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
    part: &str,
) -> Option<String> {
    page.update_in(cx, |p, w, _| {
        let frame = p.working_frame(w);
        frame
            .leaf_rects()
            .map(|(id, _)| id.clone())
            .find(|id| frame.leaf_target(id).as_deref() == Some(part))
    })
}

#[cfg(debug_assertions)]
#[gpui::test]
fn labels_never_reach_a_hidden_terminal_and_a_swap_never_hides_the_request(
    cx: &mut TestAppContext,
) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update_in(cx, |p, w, cx| p.go(Some("f".into()), w, cx));
    for (width, height) in [(390., 544.), (1280., 900.)] {
        cx.simulate_resize(size(px(width), px(height)));
        a11y(cx);
        let terminal =
            leaf_of(&page, cx, "part:terminal").expect("studio.coding places a terminal");
        let conversation = leaf_of(&page, cx, "part:conversation").expect("and the conversation");
        let hidden = page.update_in(cx, |p, w, _| {
            p.working_frame(w)
                .leaf_rect(&terminal)
                .is_some_and(|r| r.h <= 0.)
        });
        assert!(
            hidden,
            "the closed terminal has no height at {width}×{height}"
        );

        // ⌘; labels only what is on screen.
        page.update_in(cx, |p, w, cx| p.working_verb(Verb::Labels, None, w, cx));
        let (parts, label) = page.update_in(cx, |p, w, _| {
            let frame = p.working_frame(w);
            let labels = p.working.labels.as_ref().expect("labels are open");
            let parts: Vec<String> = labels
                .entries()
                .iter()
                .filter_map(|(_, target)| match target {
                    Target::Part(id) => frame.leaf_target(id),
                    Target::Row(_) => None,
                })
                .collect();
            (
                parts,
                labels
                    .label(&Target::Part(conversation.clone()))
                    .map(str::to_owned),
            )
        });
        assert!(
            !parts.iter().any(|t| t == "part:terminal"),
            "no label for the hidden terminal at {width}×{height}: {parts:?}"
        );
        assert!(
            a11y(cx).contains("Labels. Type two letters"),
            "the labels are shown at {width}×{height}"
        );

        // `s` and the conversation's label, with nothing marked, would swap it with itself.
        let label = label.expect("the conversation has a label");
        cx.simulate_keystrokes("s");
        for letter in label.chars() {
            cx.simulate_keystrokes(&letter.to_string());
        }
        let (closed, unchanged, said) = page.update(cx, |p, _| {
            (
                p.working.labels.is_none(),
                p.working.desk.overlay.is_empty(),
                p.here.message.clone(),
            )
        });
        assert!(closed && unchanged, "nothing swapped at {width}×{height}");
        assert!(
            said.is_some_and(|m| m.contains("Mark a part")),
            "the request's status line says why"
        );

        // A swap kept from when the terminal was shown waits while it is hidden, so the
        // conversation and its request keep their place.
        page.update_in(cx, |p, w, cx| {
            let class = p.working_frame(w).class;
            let surface = p.surfaces.bundle().id().to_owned();
            assert!(
                p.working
                    .desk
                    .overlay
                    .swap(&surface, class, &conversation, &terminal)
            );
            cx.notify();
        });
        a11y(cx);
        let drawn = cx
            .debug_bounds("part-conversation")
            .expect("the conversation is drawn");
        assert!(
            drawn.size.height > px(200.),
            "the conversation keeps its place at {width}×{height}: {drawn:?}"
        );
        let partner = page.update_in(cx, |p, w, _| {
            let frame = p.working_frame(w);
            let leaves = p.surface_drawn_leaves(&frame);
            leaves
                .into_iter()
                .find(|n| n.id == conversation)
                .map(|n| p.working_partner(&frame, n).id.clone())
        });
        assert_eq!(
            partner,
            Some(conversation.clone()),
            "its place draws its own content at {width}×{height}"
        );
        page.update(cx, |p, cx| {
            p.working.desk.overlay = Default::default();
            cx.notify();
        });
    }
    assert!(
        port.borrow().sent.is_empty(),
        "labels and swaps send nothing"
    );
}

#[cfg(all(unix, debug_assertions))]
#[gpui::test]
fn a_zoomed_terminal_still_shows_what_working_set_keys_open(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    // Fail directory resolution before a login shell can run.
    page.update(cx, |p, cx| {
        p.terminal = crate::terminal::Dock::new(Some(std::sync::Arc::new(|_| None)));
        cx.notify();
    });
    page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        p.new_terminal(false, w, cx);
        p.zoom_terminal(w, cx);
    });
    cx.run_until_parked();
    assert!(
        page.update(cx, |p, _| p.terminal.expanded()),
        "the terminal fills the window"
    );
    for (width, height) in [(390., 544.), (1280., 900.)] {
        cx.simulate_resize(size(px(width), px(height)));
        page.update_in(cx, |p, w, cx| p.working_verb(Verb::Capture, None, w, cx));
        let tree = a11y(cx);
        assert!(
            tree.contains("Working Set · Capture"),
            "Capture is drawn over the zoomed terminal at {width}×{height}: {tree}"
        );
        inside(cx, "working-set", width, height);
        page.update_in(cx, |p, w, cx| p.working_hide(w, cx));

        // Labels open over it too. The layout is not drawn, so no part of it gets one.
        page.update_in(cx, |p, w, cx| p.working_verb(Verb::Labels, None, w, cx));
        assert!(
            a11y(cx).contains("Labels. Type two letters"),
            "at {width}×{height}"
        );
        let parts = page.update(cx, |p, _| {
            p.working.labels.as_ref().map(|l| {
                l.entries()
                    .iter()
                    .filter(|(_, t)| matches!(t, Target::Part(_)))
                    .count()
            })
        });
        assert_eq!(parts, Some(0), "at {width}×{height}");
        cx.simulate_keystrokes("escape");
        let (closed, zoomed) = page.update(cx, |p, _| {
            (p.working.labels.is_none(), p.terminal.expanded())
        });
        assert!(
            closed && zoomed,
            "Esc closes the labels and runs nothing at {width}×{height}"
        );
    }
    assert!(port.borrow().sent.is_empty());
}

#[gpui::test]
fn an_aside_and_a_note_keep_their_own_words_in_the_shared_field(cx: &mut TestAppContext) {
    use crate::working_set::view::Editing;
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "failed")])));
    let key = page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        let note = NewNote {
            task: "f".into(),
            path: "src/a.rs".into(),
            start: 3,
            end: 3,
            body: "Rename this".into(),
            ..NewNote::default()
        };
        p.working.desk.board.add_note(&note).expect("a note")
    });
    let field = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, cx| {
            p.working
                .input(Input::Text)
                .map(|f| f.read(cx).text().to_owned())
                .unwrap_or_default()
        })
    };
    let body = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working
                .desk
                .board
                .notes("f")
                .iter()
                .find(|n| n.key == key)
                .map(|n| n.body.clone())
        })
    };
    let owner = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| p.working.editing.clone())
    };

    // An aside is half written when the person goes to Lists and edits a note there.
    page.update_in(cx, |p, w, cx| p.working_verb(Verb::Aside, None, w, cx));
    cx.simulate_input("Why does this fail?");
    page.update_in(cx, |p, w, cx| {
        p.working_open(Tab::Lists, w, cx);
        p.working_edit(Some(Editing::Note(key.clone())), Some("Rename this"), w, cx);
        p.working_focus_input(Input::Text, w, cx);
    });
    cx.simulate_input(" soon");
    assert_eq!(field(&page, cx), "Rename this soon");

    // Each tab shows its own words again, and the field belongs to the tab that shows it.
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Aside, w, cx));
    assert_eq!(
        (field(&page, cx), owner(&page, cx)),
        ("Why does this fail?".to_owned(), Some(Editing::Aside))
    );
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    assert_eq!(
        (field(&page, cx), owner(&page, cx)),
        (
            "Rename this soon".to_owned(),
            Some(Editing::Note(key.clone()))
        )
    );

    // ⌘↩ on the Aside tab saves the question as new work and leaves the note as it was.
    page.update_in(cx, |p, w, cx| {
        p.working_open(Tab::Aside, w, cx);
        p.working_focus_input(Input::Text, w, cx);
    });
    cx.simulate_keystrokes("cmd-enter");
    cx.run_until_parked();
    let aside = page.update(cx, |p, _| {
        p.history
            .get(&None)
            .map(|place| place.draft.text.clone())
            .unwrap_or_default()
    });
    assert!(aside.ends_with("Why does this fail?"), "{aside}");
    assert_eq!(
        body(&page, cx).as_deref(),
        Some("Rename this"),
        "the question never lands on the note"
    );

    // A field ever left with another tab's owner saves nothing at all.
    page.update_in(cx, |p, w, cx| {
        p.working_verb(Verb::Aside, None, w, cx);
        p.working.editing = Some(Editing::Note(key.clone()));
        p.working_load(Input::Text, "Not for the note", w, cx);
        p.working_focus_input(Input::Text, w, cx);
    });
    cx.simulate_keystrokes("cmd-enter");
    cx.run_until_parked();
    assert_eq!(body(&page, cx).as_deref(), Some("Rename this"));
    let said = page.update(cx, |p, _| p.working.message.clone());
    assert!(
        said.as_deref()
            .is_some_and(|m| m.contains("Nothing was saved")),
        "{said:?}"
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

/// A task whose verified candidate's patch is the blob `diff`.
fn with_diff(mut row: Row, diff: &str) -> Row {
    let mut candidate = row.row["candidate"].clone();
    candidate["diff"] = json!(diff);
    row.row.insert("candidate".into(), candidate);
    row
}

const PATCH_A: &str =
    "--- a/src/shared.rs\n+++ b/src/shared.rs\n@@ -3,1 +3,1 @@\n-old\n+new in a\n";
const PATCH_B_APART: &str = "--- a/src/other.rs\n+++ b/src/other.rs\n@@ -1,1 +1,1 @@\n-x\n+y\n";
const PATCH_B_OVERLAP: &str =
    "--- a/src/shared.rs\n+++ b/src/shared.rs\n@@ -3,1 +3,1 @@\n-old\n+new in b\n";

#[gpui::test]
fn compare_opens_from_its_tab_and_never_reuses_a_patch_of_an_earlier_candidate(
    cx: &mut TestAppContext,
) {
    let (a, b1, b2, b3) = (
        "a".repeat(64),
        "b".repeat(64),
        "c".repeat(64),
        "d".repeat(64),
    );
    let rows = |b: &str| {
        live(vec![
            with_diff(task("ta", "review"), &a),
            with_diff(task("tb", "review"), b),
        ])
    };
    let (page, port, cx) = open(cx, Kept::new(rows(&b1)));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("ta".into()), w, cx);
        // The tab itself, as its button does, with no palette command first.
        p.working_open(Tab::Compare, w, cx);
    });
    let tree = a11y(cx);
    assert!(
        tree.contains("Compare with") && !tree.contains("Open a task to compare"),
        "{tree}"
    );
    // Opening ta, its own Changes view read ta's patch through the page's reader. Opening the
    // tab read nothing more, and nothing of tb. Compare's reads and tickets come after those.
    let base = port.borrow().reads.len();
    assert!(
        port.borrow().reads.iter().all(|d| *d == a),
        "only ta's own Changes were read: {:?}",
        port.borrow().reads
    );
    let deliver =
        |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, n: u64, patch: &str| {
            let result = Ok(patch.to_owned());
            page.update_in(cx, |p, w, cx| {
                p.observe(
                    Event::Text {
                        ticket: 7_000 + base as u64 + n,
                        result,
                    },
                    w,
                    cx,
                )
            });
        };
    let flagged = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working
                .compare
                .as_ref()
                .and_then(|c| c.comparison.as_ref())
                .map(|c| c.counts().flagged)
        })
    };
    page.update(cx, |p, cx| p.working_compare_with("tb", cx));
    assert_eq!(port.borrow().reads[base..], [a.clone(), b1.clone()]);
    deliver(&page, cx, 1, PATCH_A);
    deliver(&page, cx, 2, PATCH_B_APART);
    assert_eq!(flagged(&page, cx), Some(0));

    // B has a new candidate. Comparing again reads only B, and the old patch is not reused.
    port.borrow_mut().model = rows(&b2);
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    page.update(cx, |p, cx| p.working_compare_with("tb", cx));
    assert_eq!(&port.borrow().reads[base + 2..], std::slice::from_ref(&b2));
    assert_eq!(
        flagged(&page, cx),
        None,
        "nothing is compared against the earlier patch"
    );

    // Another candidate before that answer came. The newest answer arrives first, the older last.
    port.borrow_mut().model = rows(&b3);
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    page.update(cx, |p, cx| p.working_compare_with("tb", cx));
    assert_eq!(&port.borrow().reads[base + 3..], std::slice::from_ref(&b3));
    deliver(&page, cx, 4, PATCH_B_OVERLAP);
    assert_eq!(flagged(&page, cx), Some(1), "the newest patch overlaps");
    deliver(&page, cx, 3, PATCH_B_APART);
    assert_eq!(
        flagged(&page, cx),
        Some(1),
        "a late answer for an earlier candidate changes nothing"
    );

    // Another task gets its own comparison, never this one's rows.
    page.update_in(cx, |p, w, cx| p.go(Some("tb".into()), w, cx));
    let tree = a11y(cx);
    assert!(
        tree.contains("Compare with") && !tree.contains("Only A"),
        "{tree}"
    );
    assert!(port.borrow().sent.is_empty(), "comparing sends nothing");
}

#[gpui::test]
fn compare_never_shows_or_prefers_changes_that_a_task_replaced(cx: &mut TestAppContext) {
    const APART: &str = "Only A 1 · Only B 1 · Both 0 · 0 overlap";
    const OVERLAP: &str = "Only A 0 · Only B 0 · Both 1 · 1 overlap";
    let (a, b1, b2) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
    let rows = |b: &str| {
        live(vec![
            with_diff(task("ta", "review"), &a),
            with_diff(task("tb", "review"), b),
        ])
    };
    let (page, port, cx) = open(cx, Kept::new(rows(&b1)));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("ta".into()), w, cx);
        p.working_open(Tab::Compare, w, cx);
    });
    let base = port.borrow().reads.len();
    let deliver =
        |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, n: u64, patch: &str| {
            let result = Ok(patch.to_owned());
            page.update_in(cx, |p, w, cx| {
                p.observe(
                    Event::Text {
                        ticket: 7_000 + base as u64 + n,
                        result,
                    },
                    w,
                    cx,
                )
            });
        };
    let prefs = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| p.working.desk.prefer.clone())
    };
    page.update(cx, |p, cx| p.working_compare_with("tb", cx));
    deliver(&page, cx, 1, PATCH_A);
    deliver(&page, cx, 2, PATCH_B_APART);
    assert!(a11y(cx).contains(APART), "ta and tb compared");

    // While the comparison is current, Prefer marks the shared file.
    let unmarked = prefs(&page, cx);
    page.update(cx, |p, cx| {
        if let Some(view) = &mut p.working.compare
            && let Some(comparison) = &view.comparison
        {
            assert!(view.view.select(comparison, "src/shared.rs"));
        }
        p.working_prefer(cx);
    });
    let marked = prefs(&page, cx);
    assert_ne!(marked, unmarked, "Prefer marks a current comparison");

    // With the tab hidden, tb gets a new candidate. Nobody chooses tb again.
    page.update_in(cx, |p, w, cx| p.working_hide(w, cx));
    port.borrow_mut().model = rows(&b2);
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert_eq!(
        port.borrow().reads.len(),
        base + 2,
        "a hidden comparison reads nothing"
    );
    let (kept, current) = page.update(cx, |p, _| {
        let live = p.port.borrow();
        let view = p.working.compare.as_ref().expect("ta's comparison stays");
        (
            view.comparison.is_some(),
            view.current(live.model()).is_some(),
        )
    });
    assert!(
        kept && !current,
        "the earlier comparison is kept, and it is not current"
    );
    // Had it acted, Prefer would clear the mark on the shared file of the earlier changes.
    page.update(cx, |p, cx| p.working_prefer(cx));
    assert_eq!(
        prefs(&page, cx),
        marked,
        "Prefer never acts on changes that are gone"
    );

    // Back on the tab, only tb's new changes are read, and the earlier rows never show.
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Compare, w, cx));
    assert_eq!(
        &port.borrow().reads[base + 2..],
        std::slice::from_ref(&b2),
        "reopening reads tb's new candidate"
    );
    let tree = a11y(cx);
    assert!(!tree.contains(APART) && !tree.contains("Only A"), "{tree}");
    deliver(&page, cx, 3, PATCH_B_OVERLAP);
    assert!(a11y(cx).contains(OVERLAP), "the new changes are compared");

    // A shown comparison follows the next candidate by itself.
    port.borrow_mut().model = rows(&b1);
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert_eq!(
        &port.borrow().reads[base + 3..],
        std::slice::from_ref(&b1),
        "the open tab reads tb's newest candidate"
    );
    assert!(
        !a11y(cx).contains(OVERLAP),
        "and hides the rows it replaced"
    );
    deliver(&page, cx, 4, PATCH_B_APART);
    assert!(a11y(cx).contains(APART));
    assert!(port.borrow().sent.is_empty(), "comparing sends nothing");
}

/// A task that has no candidate, as while it works on a follow-up.
fn without_candidate(mut row: Row) -> Row {
    for field in ["candidate", "decision"] {
        row.row.insert(field.into(), serde_json::Value::Null);
    }
    row.row.insert("proofs".into(), json!([]));
    row
}

#[gpui::test]
fn compare_recovers_by_itself_once_a_missing_or_failed_candidate_changes(cx: &mut TestAppContext) {
    const NEED: &str = "Both tasks need changes to compare.";
    const FAILED: &str = "The patch is unavailable.";
    const APART: &str = "Only A 1 · Only B 1 · Both 0 · 0 overlap";
    const OVERLAP: &str = "Only A 0 · Only B 0 · Both 1 · 1 overlap";
    let (a, b1, b2, b3, c) = (
        "a".repeat(64),
        "b".repeat(64),
        "c".repeat(64),
        "d".repeat(64),
        "e".repeat(64),
    );
    let rows = |b: Option<&str>| {
        let tb = match b {
            Some(b) => with_diff(task("tb", "review"), b),
            None => without_candidate(task("tb", "working")),
        };
        live(vec![
            with_diff(task("ta", "review"), &a),
            tb,
            with_diff(task("tc", "review"), &c),
        ])
    };
    let (page, port, cx) = open(cx, Kept::new(rows(Some(b1.as_str()))));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("ta".into()), w, cx);
        p.working_open(Tab::Compare, w, cx);
    });
    let base = port.borrow().reads.len();
    let answer = |page: &Entity<WorkingPage<Kept>>,
                  cx: &mut VisualTestContext,
                  n: u64,
                  result: Result<String, String>| {
        page.update_in(cx, |p, w, cx| {
            p.observe(
                Event::Text {
                    ticket: 7_000 + base as u64 + n,
                    result,
                },
                w,
                cx,
            )
        });
    };
    // Each update keeps the Compare tab open, and nobody chooses tb again after the first time.
    let publish =
        |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, b: Option<&str>| {
            port.borrow_mut().model = rows(b);
            page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
        };
    let reads = |from: usize| port.borrow().reads[base + from..].to_vec();
    page.update(cx, |p, cx| p.working_compare_with("tb", cx));
    answer(&page, cx, 1, Ok(PATCH_A.into()));
    answer(&page, cx, 2, Ok(PATCH_B_APART.into()));
    assert!(a11y(cx).contains(APART), "ta and tb compared");

    // tb's candidate disappears. The problem is said once, and another update reads nothing.
    publish(&page, cx, None);
    let tree = a11y(cx);
    assert!(tree.contains(NEED) && !tree.contains(APART), "{tree}");
    publish(&page, cx, None);
    assert_eq!(
        reads(2),
        Vec::<String>::new(),
        "a problem for unchanged candidates reads nothing"
    );
    assert!(a11y(cx).contains(NEED));

    // A new candidate returns. The obsolete problem clears and only that candidate is read.
    publish(&page, cx, Some(b2.as_str()));
    assert_eq!(
        reads(2),
        std::slice::from_ref(&b2),
        "the returning candidate is read by itself"
    );
    let tree = a11y(cx);
    assert!(!tree.contains(NEED) && !tree.contains(APART), "{tree}");
    answer(&page, cx, 3, Ok(PATCH_B_OVERLAP.into()));
    assert!(a11y(cx).contains(OVERLAP), "the new changes are compared");

    // The same candidate leaves and comes back. Its rows show again without another read.
    publish(&page, cx, None);
    assert!(a11y(cx).contains(NEED));
    publish(&page, cx, Some(b2.as_str()));
    assert_eq!(
        reads(3),
        Vec::<String>::new(),
        "a candidate already read is not read again"
    );
    let tree = a11y(cx);
    assert!(tree.contains(OVERLAP) && !tree.contains(NEED), "{tree}");

    // A failed read holds while the candidate stays, and clears once tb replaces it.
    publish(&page, cx, Some(b3.as_str()));
    assert_eq!(reads(3), std::slice::from_ref(&b3));
    answer(&page, cx, 4, Err(FAILED.into()));
    assert!(a11y(cx).contains(FAILED), "the failure is said");
    publish(&page, cx, Some(b3.as_str()));
    assert_eq!(
        reads(4),
        Vec::<String>::new(),
        "a failed candidate is not read in a loop"
    );
    assert!(a11y(cx).contains(FAILED));
    publish(&page, cx, Some(b1.as_str()));
    assert_eq!(
        reads(4),
        std::slice::from_ref(&b1),
        "the next candidate is read by itself"
    );
    assert!(!a11y(cx).contains(FAILED), "the obsolete failure clears");

    // A late failure for a candidate tb already replaced changes nothing.
    publish(&page, cx, Some(b2.as_str()));
    assert_eq!(reads(5), std::slice::from_ref(&b2));
    answer(&page, cx, 5, Err(FAILED.into()));
    answer(&page, cx, 6, Ok(PATCH_B_OVERLAP.into()));
    let tree = a11y(cx);
    assert!(tree.contains(OVERLAP) && !tree.contains(FAILED), "{tree}");

    // A late failure for a task no longer chosen says nothing about the comparison with tc.
    publish(&page, cx, Some(b3.as_str()));
    assert_eq!(reads(6), std::slice::from_ref(&b3));
    page.update(cx, |p, cx| p.working_compare_with("tc", cx));
    assert_eq!(
        reads(7),
        std::slice::from_ref(&c),
        "only tc's changes are read"
    );
    answer(&page, cx, 7, Err(FAILED.into()));
    answer(&page, cx, 8, Ok(PATCH_B_APART.into()));
    let tree = a11y(cx);
    assert!(tree.contains(APART) && !tree.contains(FAILED), "{tree}");
    assert!(port.borrow().sent.is_empty(), "comparing sends nothing");
}

#[gpui::test]
fn a_late_go_answer_never_moves_the_person_after_another_go_or_escape(cx: &mut TestAppContext) {
    use crate::working_set::items::Location;
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    let (one, two) = page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        let mut add = |path: &str, line: u32, quote: &str| {
            let note = NewNote {
                task: "a".into(),
                path: path.into(),
                start: line,
                end: line,
                quote: quote.into(),
                ..NewNote::default()
            };
            Stop::new(
                "a",
                items::NOTES,
                &p.working.desk.board.add_note(&note).expect("a note"),
            )
        };
        (
            add("src/one.rs", 2, "+fn one() {}"),
            add("src/two.rs", 5, "+fn two() {}"),
        )
    });
    // The ticket of the newest read of `path` through the approved reader.
    let asked = |port: &Rc<RefCell<Kept>>, path: &str| -> u64 {
        let port = port.borrow();
        let at = port
            .lookups
            .iter()
            .rposition(|l| matches!(l, Lookup::Text { path: got, .. } if got == path));
        1_001 + at.expect("read through the approved reader") as u64
    };
    let answer = |page: &Entity<WorkingPage<Kept>>,
                  cx: &mut VisualTestContext,
                  ticket: u64,
                  path: &str,
                  text: &str| {
        let result = Ok(Found::Text {
            path: path.to_owned(),
            text: text.to_owned(),
        });
        page.update_in(cx, |p, w, cx| {
            p.observe(Event::Found { ticket, result }, w, cx)
        });
        cx.run_until_parked();
    };
    let place = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, stop: &Stop| {
        page.update(cx, |p, _| {
            p.working
                .desk
                .board
                .item(stop)
                .map(|i| (i.location.clone(), i.stale))
        })
    };
    let at = |path: &str, line: u32| Some((Location::lines(path, line, line).unwrap(), false));

    // Go to one finding, then the other. The first answer arrives last.
    page.update_in(cx, |p, w, cx| p.working_go(one.clone(), false, w, cx));
    let first = asked(&port, "src/one.rs");
    page.update_in(cx, |p, w, cx| p.working_go(two.clone(), false, w, cx));
    let second = asked(&port, "src/two.rs");
    answer(
        &page,
        cx,
        second,
        "src/two.rs",
        "a\nb\nc\nd\ne\nfn two() {}\n",
    );
    assert_eq!(
        place(&page, cx, &two),
        at("src/two.rs", 6),
        "the newest Go finds its moved line"
    );
    // Had it been taken, this answer would move the first finding to line 4 and open it.
    answer(&page, cx, first, "src/one.rs", "a\nb\nc\nfn one() {}\n");
    assert_eq!(
        place(&page, cx, &one),
        at("src/one.rs", 2),
        "the earlier Go's late answer moves nothing"
    );

    // Esc after a traversal step ends it before its answer arrives.
    page.update_in(cx, |p, w, cx| {
        p.working_go(one.clone(), true, w, cx);
        w.focus(&p.root, cx);
    });
    let third = asked(&port, "src/one.rs");
    assert_ne!(third, first, "a new read");
    cx.simulate_keystrokes("escape");
    // Had it been taken, this answer would mark the finding stale.
    answer(&page, cx, third, "src/one.rs", "a\nb\n");
    assert_eq!(
        place(&page, cx, &one),
        at("src/one.rs", 2),
        "Esc cancels the Go it returns from"
    );
    let said = page.update(cx, |p, _| p.working.message.clone());
    assert!(
        !said
            .as_deref()
            .is_some_and(|m| m.contains("line is gone") || m.contains("did not match")),
        "{said:?}"
    );

    // Esc that only dismisses the panel cancels a Go from it that is still checking its line.
    page.update_in(cx, |p, w, cx| {
        p.working_open(Tab::Lists, w, cx);
        p.working_go(one.clone(), false, w, cx);
        // Return on the row keeps focus in the list, where Esc dismisses the panel.
        w.focus(&p.working.focus, cx);
    });
    let fourth = asked(&port, "src/one.rs");
    assert_ne!(fourth, third, "a new read");
    cx.simulate_keystrokes("escape");
    assert_eq!(
        page.update(cx, |p, _| p.working.panel),
        None,
        "Esc dismissed the panel"
    );
    // Had it been taken, this answer would move the finding to line 4 and open its file.
    answer(&page, cx, fourth, "src/one.rs", "a\nb\nc\nfn one() {}\n");
    assert_eq!(
        place(&page, cx, &one),
        at("src/one.rs", 2),
        "dismissing the panel cancels its Go"
    );
    let said = page.update(cx, |p, _| p.working.message.clone());
    assert!(
        !said.as_deref().is_some_and(|m| m.contains("did not match")),
        "the late answer is dropped quietly: {said:?}"
    );
    assert!(port.borrow().sent.is_empty(), "navigation sends nothing");
}

#[gpui::test]
fn list_keys_act_only_on_a_row_of_the_list_shown(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    // Two lists bound to one state array, as two Surface `lists[]` entries naming the same
    // pointer are, so each holds a row with the same key. Capture keys name their capture, so
    // two captures never share one.
    let (t, u) = ("failures", "triage");
    let bound =
        json!({ "findings": [{ "key": "fail-a", "title": "FAIL a", "severity": "error" }] });
    let key = page.update_in(cx, |p, w, cx| {
        for (id, title) in [(t, "Failures"), (u, "Triage")] {
            assert!(
                p.working
                    .desk
                    .board
                    .ensure("f", items::ListSpec::new(id, title).unwrap())
            );
            assert!(
                p.working
                    .desk
                    .harvest("f", id, &bound, "/findings")
                    .is_some_and(|h| h.new == 1)
            );
        }
        p.go(Some("f".into()), w, cx);
        p.working_open(Tab::Lists, w, cx);
        let rows = |list: &str| -> Vec<String> {
            p.working
                .desk
                .board
                .list("f", list)
                .map(|l| l.rows().iter().map(|i| i.key.clone()).collect())
                .unwrap_or_default()
        };
        let (left, right) = (rows(t), rows(u));
        assert_eq!(
            (left.len(), &left),
            (1, &right),
            "both lists hold one row with the same key"
        );
        left[0].clone()
    });
    let state = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, list: &str| {
        page.update(cx, |p, _| {
            p.working
                .desk
                .board
                .item(&Stop::new("f", list, &key))
                .map(|i| i.state)
        })
    };

    // A row of one list is selected, then the person shows the other list.
    page.update_in(cx, |p, w, cx| {
        p.working_show_list(t, cx);
        p.working_select(Some(Stop::new("f", t, &key)), cx);
        p.working_show_list(u, cx);
        w.focus(&p.working.focus, cx);
    });
    assert_eq!(
        page.update(cx, |p, _| p.working.cursor.clone()),
        None,
        "the shown list has no cursor of its own yet"
    );
    cx.simulate_keystrokes("d");
    assert_eq!(
        state(&page, cx, t),
        Some(items::State::Unread),
        "d never acts on a row no longer shown"
    );
    assert_eq!(state(&page, cx, u), Some(items::State::Unread));
    cx.simulate_keystrokes("j d");
    assert_eq!(
        state(&page, cx, u),
        Some(items::State::Dismissed),
        "only the shown row"
    );
    assert_eq!(state(&page, cx, t), Some(items::State::Unread));
    assert!(port.borrow().sent.is_empty());
}

#[gpui::test]
fn moving_the_caret_or_f2_reads_nothing_and_typing_reads_a_list_read_on_type(
    cx: &mut TestAppContext,
) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "failed")])));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        p.editor.focus(w, cx);
    });
    cx.simulate_input("hi");
    cx.run_until_parked();
    page.update(cx, |p, _| {
        p.working.desk.set_settings(
            items::ATTENTION,
            ListSettings {
                dismiss: Some(items::Dismiss::Type),
                silent: None,
            },
        );
    });
    let unread = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, cx| p.working_badge("f", cx).map_or(0, |(n, _)| n))
    };
    let before = unread(&page, cx);
    assert!(before > 0, "the failure is unread");
    cx.simulate_keystrokes("left right");
    cx.run_until_parked();
    assert_eq!(unread(&page, cx), before, "moving the caret is not typing");
    cx.simulate_keystrokes("f2");
    a11y(cx);
    assert!(
        page.update(cx, |p, _| p.working.step.is_some()),
        "F2 stepped to the failure"
    );
    assert_eq!(unread(&page, cx), before, "F2 is not typing either");
    page.update_in(cx, |p, w, cx| p.editor.focus(w, cx));
    cx.simulate_input("x");
    cx.run_until_parked();
    assert_eq!(
        unread(&page, cx),
        0,
        "typing reads a list that is read on type"
    );
    assert!(port.borrow().sent.is_empty());
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_press_on_the_working_set_brings_it_above_a_floated_part(cx: &mut TestAppContext) {
    use crate::working_set::view::PANEL;
    let (page, _, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    cx.simulate_resize(size(px(1280.), px(900.)));
    preview(&page, cx, bundle(FLOATER, &[("notes", NOTES_VIEW)]));
    page.update_in(cx, |p, w, cx| {
        p.working_open(Tab::Lists, w, cx);
        p.working_float_leaf("view:notes", w, cx);
    });
    a11y(cx);
    let top = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working.floating.open().last().map(str::to_owned)
        })
    };
    assert_eq!(
        top(&page, cx).as_deref(),
        Some("view:notes"),
        "the float opened last is on top"
    );
    let panel = cx.debug_bounds("working-set").expect("the panel is drawn");
    let float = cx
        .debug_bounds("float-view:notes")
        .expect("the float is drawn");
    // A corner of the panel that the cascaded float leaves uncovered.
    let spot = gpui::point(panel.right() - px(6.), panel.bottom() - px(6.));
    assert!(!float.contains(&spot), "{panel:?} {float:?}");
    cx.simulate_click(spot, Default::default());
    a11y(cx);
    assert_eq!(
        top(&page, cx).as_deref(),
        Some(PANEL),
        "the press raised the panel"
    );
}

#[gpui::test]
fn the_tray_holds_send_over_budget_and_shows_its_chip(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    assert!(!a11y(cx).contains("Tray ·"));
    page.update(cx, |p, cx| {
        let key = p.key.clone();
        let tray = p.working.desk.tray_mut(&key);
        tray.set_budget(Some(4_000)).unwrap();
        tray.add_file("src/big.rs", Role::Editable).unwrap();
        tray.feed("src/big.rs", "x".repeat(20_000)).unwrap();
        cx.notify();
    });
    let held = page
        .update(cx, |p, _| p.working_held())
        .expect("Send is held");
    assert!(held.contains("over by"), "{held}");
    assert!(
        a11y(cx).contains("Tray ·"),
        "the chip sits inside the request"
    );
    assert!(port.borrow().sent.is_empty());
}

#[gpui::test]
fn a_typed_recipe_fills_the_draft_and_sends_nothing(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![])));
    cx.simulate_input("/review a b");
    cx.simulate_keystrokes("tab");
    cx.run_until_parked();
    let opened = page.update(cx, |p, _| {
        (
            p.working.panel,
            p.working.recipe.form.as_ref().map(|f| f.plan.name.clone()),
        )
    });
    assert_eq!(opened, (Some(Tab::Recipes), Some("review".to_owned())));
    page.update_in(cx, |p, w, cx| p.working_insert_recipe(w, cx));
    let text = page.update(cx, |p, _| p.here.draft.text.clone());
    assert!(
        text.starts_with("Review ") && text.contains("correctness") && text.ends_with("a b"),
        "{text}"
    );
    assert!(
        port.borrow().sent.is_empty(),
        "a recipe only fills the draft"
    );
}

#[gpui::test]
fn an_aside_becomes_a_new_work_draft_and_leaves_the_task_draft(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "failed")])));
    page.update_in(cx, |p, w, cx| p.go(Some("f".into()), w, cx));
    cx.simulate_input("half written");
    let before = page.update(cx, |p, cx| {
        p.changed(cx);
        (p.here.draft.text.clone(), p.here.draft.selection.clone())
    });
    page.update_in(cx, |p, w, cx| p.working_verb(Verb::Aside, None, w, cx));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    let empty = page.update(cx, |p, _| {
        p.history
            .get(&None)
            .map(|place| place.draft.text.clone())
            .unwrap_or_default()
    });
    assert!(empty.is_empty(), "Esc creates nothing");
    page.update_in(cx, |p, w, cx| {
        p.working_verb(Verb::Aside, None, w, cx);
        p.working_aside_save("Why does this fail?", w, cx);
    });
    let (task_draft, aside) = page.update(cx, |p, cx| {
        p.changed(cx);
        (
            (p.here.draft.text.clone(), p.here.draft.selection.clone()),
            p.history
                .get(&None)
                .map(|place| place.draft.text.clone())
                .unwrap_or_default(),
        )
    });
    assert_eq!(
        task_draft, before,
        "the running task's draft and caret stay exactly"
    );
    assert!(
        aside.contains("[c-") && aside.ends_with("Why does this fail?"),
        "{aside}"
    );
    assert!(
        port.borrow().sent.is_empty(),
        "nothing is created until the person sends it"
    );
}

#[gpui::test]
fn the_working_set_saves_through_the_port_and_restores_in_a_new_window(cx: &mut TestAppContext) {
    let (page, port, window) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update(window, |p, _| {
        let note = NewNote {
            task: "f".into(),
            path: "src/a.rs".into(),
            start: 3,
            end: 4,
            body: "Rename this".into(),
            ..NewNote::default()
        };
        p.working.desk.board.add_note(&note).unwrap();
        p.working.desk.touch();
        p.working_save();
    });
    let state = port
        .borrow()
        .saves
        .last()
        .cloned()
        .expect("saved through the port");
    let mut again = Kept::new(live(vec![task("f", "working")]));
    again.snapshot.storage.state = Rc::new(state);
    again.snapshot.storage.loaded = Loaded::Restored;
    let (restored, _, window) = open(cx, again);
    let notes = restored.update(window, |p, _| p.working.desk.board.notes("f").len());
    assert_eq!(notes, 1, "the note is back after a restart");
}

/// Adds one review note to task `f`, a durable change, and saves as every verb does.
fn note_and_save(p: &mut WorkingPage<Kept>) {
    let note = NewNote {
        task: "f".into(),
        path: "src/a.rs".into(),
        start: 3,
        end: 4,
        body: "Rename this".into(),
        ..NewNote::default()
    };
    p.working.desk.board.add_note(&note).unwrap();
    p.working.desk.touch();
    p.working_save();
}

fn save_status(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
) -> Option<crate::working_set::desk::SaveStatus> {
    page.update(cx, |p, _| p.working_save_status())
}

#[gpui::test]
fn a_refused_save_stays_unsaved_until_retry_and_is_not_asked_on_every_update(
    cx: &mut TestAppContext,
) {
    use crate::working_set::desk::SaveStatus;
    let (page, port, window) = open(cx, Kept::new(live(vec![task("f", "working")])));
    port.borrow_mut().refuse = Some("The Working Set cannot be saved now.".into());
    let before = port.borrow().asked;
    page.update(window, |p, cx| {
        note_and_save(p);
        cx.notify();
    });
    assert_eq!(
        port.borrow().asked,
        before + 1,
        "the change is handed over once"
    );
    let status = save_status(&page, window);
    assert!(
        matches!(&status, Some(SaveStatus::Failed(why)) if why.contains("cannot be saved now")),
        "{status:?}"
    );
    let tree = a11y(window);
    assert!(
        tree.contains("Working Set not saved"),
        "the request says so while the panel is closed: {tree}"
    );

    // Updates and time ask nothing more, and the change stays unsaved.
    page.update_in(window, |p, w, cx| p.observe(Event::Updated, w, cx));
    let asked = port.borrow().asked;
    for _ in 0..3 {
        page.update_in(window, |p, w, cx| p.observe(Event::Updated, w, cx));
    }
    window.executor().advance_clock(Duration::from_secs(120));
    window.run_until_parked();
    assert_eq!(
        port.borrow().asked,
        asked,
        "a lasting refusal is not asked again on its own"
    );
    assert!(
        save_status(&page, window).is_some(),
        "the change is still unsaved"
    );
    page.update_in(window, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    let tree = a11y(window);
    assert!(
        tree.contains("The Working Set cannot be saved now.") && tree.contains("Retry"),
        "{tree}"
    );

    // Retry once saving works keeps the change made while it failed.
    port.borrow_mut().refuse = None;
    page.update(window, |p, cx| p.working_retry_save(cx));
    assert_eq!(port.borrow().asked, asked + 1);
    assert_eq!(
        save_status(&page, window),
        None,
        "accepted, nothing is unsaved"
    );
    assert!(!a11y(window).contains("Not saved"));
    let state = port.borrow().saves.last().cloned().expect("Retry saved");
    let mut again = Kept::new(live(vec![task("f", "working")]));
    again.snapshot.storage.state = Rc::new(state);
    again.snapshot.storage.loaded = Loaded::Restored;
    let (restored, _, second) = open(cx, again);
    assert_eq!(
        restored.update(second, |p, _| p.working.desk.board.notes("f").len()),
        1,
        "the note is back after a restart"
    );
}

#[gpui::test]
fn a_write_the_disk_refused_is_tried_a_few_times_then_waits_for_retry(cx: &mut TestAppContext) {
    use crate::working_set::desk::{self, SaveStatus};
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update(cx, |p, _| note_and_save(p));
    // The port accepted the save and its writer then failed. A new error is news, so the port
    // announces it once. It repeats the same error silently.
    port.borrow_mut().snapshot.storage.error =
        Some("This disk is full, so the Working Set is not saved.".into());
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    let accepted = port.borrow().saves.len();
    assert!(
        matches!(save_status(&page, cx), Some(SaveStatus::Retrying(_))),
        "{:?}",
        save_status(&page, cx)
    );

    let mut wait = desk::SAVE_RETRY_MS;
    for n in 1..=desk::SAVE_RETRIES as usize {
        cx.executor().advance_clock(Duration::from_millis(wait - 1));
        cx.run_until_parked();
        assert_eq!(
            port.borrow().saves.len(),
            accepted + n - 1,
            "try {n} waits its turn"
        );
        cx.executor().advance_clock(Duration::from_millis(1));
        cx.run_until_parked();
        assert_eq!(
            port.borrow().saves.len(),
            accepted + n,
            "try {n} hands the whole state over again"
        );
        wait *= 2;
    }
    let tried = accepted + desk::SAVE_RETRIES as usize;
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    cx.executor().advance_clock(Duration::from_secs(600));
    cx.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        tried,
        "the tries are bounded and an update does not start them again"
    );
    let status = save_status(&page, cx);
    assert!(
        matches!(&status, Some(SaveStatus::Failed(why)) if why.contains("disk is full")),
        "{status:?}"
    );
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    let tree = a11y(cx);
    assert!(
        tree.contains("This disk is full") && tree.contains("Retry"),
        "{tree}"
    );

    // Retry hands it over again. Once the newest save reaches the disk, nothing is said and no
    // try is left waiting.
    page.update(cx, |p, cx| p.working_retry_save(cx));
    assert_eq!(port.borrow().saves.len(), tried + 1);
    {
        let mut port = port.borrow_mut();
        port.snapshot.storage.error = None;
        port.snapshot.storage.saved = port.snapshot.storage.sequence;
    }
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert_eq!(save_status(&page, cx), None);
    assert!(!a11y(cx).contains("Not saved"));
    cx.executor().advance_clock(Duration::from_secs(600));
    cx.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        tried + 1,
        "a saved state is not written again"
    );
    let last = port.borrow().saves.last().cloned().unwrap();
    assert_eq!(
        desk::Desk::restore(&last).board.notes("f").len(),
        1,
        "what reached the disk holds the change"
    );
    assert!(port.borrow().sent.is_empty(), "saving never sends");
}

#[gpui::test]
fn a_failed_write_is_saved_on_its_own_once_the_disk_recovers(cx: &mut TestAppContext) {
    use crate::working_set::desk::{self, SaveStatus};
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update(cx, |p, _| note_and_save(p));
    port.borrow_mut().snapshot.storage.error =
        Some("This disk is full, so the Working Set is not saved.".into());
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    let accepted = port.borrow().saves.len();
    assert!(matches!(
        save_status(&page, cx),
        Some(SaveStatus::Retrying(_))
    ));

    // The first try of its own comes with no keystroke, and this time the disk takes it.
    cx.executor()
        .advance_clock(Duration::from_millis(desk::SAVE_RETRY_MS));
    cx.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        accepted + 1,
        "tried again on its own"
    );
    {
        let mut port = port.borrow_mut();
        port.snapshot.storage.error = None;
        port.snapshot.storage.saved = port.snapshot.storage.sequence;
    }
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert_eq!(save_status(&page, cx), None, "saved, so nothing is said");
    cx.executor().advance_clock(Duration::from_secs(600));
    cx.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        accepted + 1,
        "and nothing more is written"
    );
    let last = port.borrow().saves.last().cloned().unwrap();
    assert_eq!(
        desk::Desk::restore(&last).board.notes("f").len(),
        1,
        "a restart finds the change"
    );
}

#[gpui::test]
fn a_newer_working_set_file_is_never_written_and_the_page_says_so(cx: &mut TestAppContext) {
    use crate::working_set::desk::SaveStatus;
    let mut kept = Kept::new(live(vec![task("f", "working")]));
    kept.snapshot.storage.loaded = Loaded::Newer(2);
    kept.snapshot.storage.read_only = true;
    kept.snapshot.storage.error =
        Some("A newer Studio saved your Working Set. Update Studio to change it.".into());
    let (page, port, cx) = open(cx, kept);
    page.update(cx, |p, cx| {
        note_and_save(p);
        p.working_retry_save(cx);
    });
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    cx.executor().advance_clock(Duration::from_secs(600));
    cx.run_until_parked();
    assert_eq!(
        port.borrow().asked,
        0,
        "the newer file stays as it is, even after Retry"
    );
    let status = save_status(&page, cx).expect("the change is unsaved");
    assert!(
        matches!(&status, SaveStatus::Off(why) if why.contains("newer Studio"))
            && !status.retryable(),
        "{status:?}"
    );
    assert!(
        a11y(cx).contains("Working Set not saved"),
        "the request says so"
    );
}

#[gpui::test]
fn a_key_sequence_hints_after_400_ms_and_escape_runs_nothing(cx: &mut TestAppContext) {
    let (page, _, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    let refused = page.update(cx, |p, _| {
        p.working.conflicts.iter().any(|c| c.contains("ctrl-x"))
    });
    if refused {
        // Off a Mac, Ctrl+X is Cut, so Studio refuses the sequence and says why.
        assert!(page.update(cx, |p, _| p.working.chords.sequences().is_empty()));
        return;
    }
    page.update_in(cx, |p, w, cx| w.focus(&p.root, cx));
    cx.simulate_keystrokes("ctrl-x");
    cx.executor().advance_clock(Duration::from_millis(450));
    cx.run_until_parked();
    assert!(
        page.update(cx, |p, _| p.working.hinting),
        "the hint sheet appears"
    );
    cx.simulate_keystrokes("escape");
    assert!(
        page.update(cx, |p, _| p.working.panel.is_none() && !p.working.hinting),
        "Esc runs nothing"
    );
    cx.simulate_keystrokes("ctrl-x t");
    cx.run_until_parked();
    assert_eq!(page.update(cx, |p, _| p.working.panel), Some(Tab::Tray));
}

/// A model whose repository reads are proven and whose task's repository is ready, so the
/// file list and the Tray can read through the approved reader.
fn readable(row: Row) -> Model {
    let id = row.row["plan"]["repo"].as_str().unwrap().to_owned();
    let mut repo = Row {
        table: "repo".into(),
        id: id.clone(),
        rev: 1,
        row: Default::default(),
    };
    repo.row.insert("id".into(), id.into());
    repo.row
        .insert("base".into(), row.row["plan"]["base"].clone());
    repo.row.insert("name".into(), "project".into());
    repo.row.insert("branch".into(), "main".into());
    repo.row.insert("excluded".into(), 0.into());
    repo.row.insert("where".into(), "here".into());
    repo.row.insert("ready".into(), true.into());
    repo.row.insert("reason".into(), Default::default());
    let hello = studio_wire::HostFrame::Welcome {
        proto: studio_wire::Proto,
        door: Door::Person,
        epoch: "e1".into(),
        capabilities: vec![studio_wire::Capability {
            id: "repo.read".into(),
            state: studio_wire::CapabilityState::Proven,
        }],
    };
    projection(hello, vec![row, repo])
}

fn bundle(manifest: &str, views: &[(&str, &str)]) -> Rc<surface::ir::Bundle> {
    let mut files: Vec<(String, Vec<u8>)> =
        vec![("surface.json".to_owned(), manifest.as_bytes().to_vec())];
    files.extend(
        views
            .iter()
            .map(|(id, text)| (format!("views/{id}.json"), text.as_bytes().to_vec())),
    );
    let files: surface::ir::Files = files.into_iter().collect();
    Rc::new(
        surface::ir::parse(&files, &surface::canonical_hash(&files))
            .unwrap_or_else(|p| panic!("{p:?}")),
    )
}

fn preview(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
    bundle: Rc<surface::ir::Bundle>,
) {
    page.update(cx, |p, cx| {
        p.surfaces.preview = Some(Listing {
            bundle,
            origin: Origin::Preview,
        });
        cx.notify();
    });
    a11y(cx);
}

/// The same layout at every width: the conversation, and a summonable view with one field.
const FLOATER: &str = r#"{
  "surface": 1, "id": "floater", "version": "1.0.0", "title": "Floater",
  "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": {} },
  "layouts": {
    "compact": { "root": { "kind": "split", "axis": "column", "children": [ { "kind": "part", "part": "conversation" }, { "kind": "view", "view": "notes", "title": "Notes", "summonable": true } ] } },
    "regular": { "root": { "kind": "split", "axis": "column", "children": [ { "kind": "part", "part": "conversation" }, { "kind": "view", "view": "notes", "title": "Notes", "summonable": true } ] } },
    "wide": { "root": { "kind": "split", "axis": "column", "children": [ { "kind": "part", "part": "conversation" }, { "kind": "view", "view": "notes", "title": "Notes", "summonable": true } ] } }
  }
}"#;
const NOTES_VIEW: &str = r#"{ "view": 1, "id": "notes", "title": "Notes", "root": { "type": "input", "bind": "/memo", "label": "Memo" } }"#;

#[cfg(debug_assertions)]
fn inside(cx: &mut VisualTestContext, selector: &'static str, width: f32, height: f32) {
    let found = cx
        .debug_bounds(selector)
        .unwrap_or_else(|| panic!("{selector} is drawn at {width}×{height}"));
    assert!(
        found.left() >= px(0.) && found.top() >= px(0.),
        "{selector} on screen at {width}×{height}"
    );
    assert!(
        found.right() <= px(width) && found.bottom() <= px(height),
        "{selector} inside at {width}×{height}"
    );
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_summonable_view_floats_as_the_same_entity_and_docks_back(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    cx.simulate_resize(size(px(1280.), px(900.)));
    preview(&page, cx, bundle(FLOATER, &[("notes", NOTES_VIEW)]));
    let key = crate::surface::page::input_key("notes", "/root", None);
    let field = page
        .update(cx, |p, _| p.surfaces.field(&key).cloned())
        .expect("the view's field is made once");
    page.update_in(cx, |_, w, cx| w.focus(&field.focus_handle(cx), cx));
    cx.simulate_input("kept words");
    let offered = page.update_in(cx, |p, w, _| {
        let frame = p.working_frame(w);
        p.working_floatable(&frame)
    });
    assert_eq!(offered, vec![("view:notes".to_owned(), "Notes".to_owned())]);

    // Float it. Its place says where it went, and the float draws the very same field.
    page.update_in(cx, |p, w, cx| p.working_float_leaf("view:notes", w, cx));
    let tree = a11y(cx);
    assert!(
        tree.contains("Notes floats above the page") && tree.contains("Notes · floating"),
        "{tree}"
    );
    inside(cx, "float-view:notes", 1280., 900.);
    let same = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, cx| {
            let now = p.surfaces.field(&key).expect("the field survives").clone();
            (
                now.entity_id(),
                now.read(cx).text().to_owned(),
                p.working.leaf_focus.len(),
            )
        })
    };
    assert_eq!(
        same(&page, cx),
        (field.entity_id(), "kept words".to_owned(), 1)
    );

    // An update and a narrow window keep it floating on screen, with the same field.
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    for (width, height) in [(390., 544.), (720., 900.)] {
        cx.simulate_resize(size(px(width), px(height)));
        a11y(cx);
        inside(cx, "float-view:notes", width, height);
        assert_eq!(
            same(&page, cx).0,
            field.entity_id(),
            "one entity at {width}×{height}"
        );
    }

    // Move and Size are kept for this width class only and stay inside the body.
    page.update_in(cx, |p, w, cx| {
        let frame = p.working_frame(w);
        p.working_place(
            "view:notes",
            frame.class,
            frame.body,
            crate::working_set::view::Placement::Size,
        );
        p.working_place(
            "view:notes",
            frame.class,
            frame.body,
            crate::working_set::view::Placement::Corner,
        );
        cx.notify();
    });
    a11y(cx);
    inside(cx, "float-view:notes", 720., 900.);
    let kept = page.update(cx, |p, _| {
        p.working
            .desk
            .overlay
            .floats
            .get("view:notes")
            .map(|f| (f.regular.is_some(), f.compact.is_some()))
    });
    assert_eq!(
        kept,
        Some((true, false)),
        "a placement belongs to its width class"
    );

    // Esc on the float's own frame docks it, and floating it again reuses its one focus handle.
    page.update_in(cx, |p, w, cx| {
        let frame = p
            .working
            .leaf_focus
            .get("view:notes")
            .cloned()
            .expect("the frame has a focus handle");
        w.focus(&frame, cx);
    });
    cx.simulate_keystrokes("escape");
    let tree = a11y(cx);
    assert!(!tree.contains("Notes floats above the page"), "docked");
    assert!(page.update(cx, |p, _| !p.working.floating.is_open("view:notes")));
    page.update_in(cx, |p, w, cx| p.working_float_leaf("view:notes", w, cx));
    a11y(cx);
    assert_eq!(
        same(&page, cx),
        (field.entity_id(), "kept words".to_owned(), 1),
        "no second field or handle"
    );

    // The palette offers Dock while it floats.
    page.update_in(cx, |p, w, cx| p.open_commands(w, cx));
    cx.simulate_input("dock notes");
    assert!(a11y(cx).contains("Dock Notes"));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(
        page.update(cx, |p, _| !p.working.floating.is_open("view:notes")),
        "the palette docks it"
    );
    assert!(port.borrow().sent.is_empty(), "floating sends nothing");
}

#[gpui::test]
fn a_floated_leaf_never_draws_in_safe_layout(cx: &mut TestAppContext) {
    let (page, _, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    preview(&page, cx, bundle(FLOATER, &[("notes", NOTES_VIEW)]));
    page.update_in(cx, |p, w, cx| p.working_float_leaf("view:notes", w, cx));
    assert!(a11y(cx).contains("Notes · floating"));
    page.update(cx, |p, cx| p.surface_reset(cx));
    let tree = a11y(cx);
    assert!(
        !tree.contains("Notes · floating") && !tree.contains("floats above the page"),
        "{tree}"
    );
    page.update_in(cx, |p, w, cx| p.working_float_leaf("view:notes", w, cx));
    assert!(
        page.update(cx, |p, _| p.working.message.clone())
            .is_some_and(|m| m.contains("Safe layout"))
    );
}

const RAILED: &str = r#"{
  "surface": 1, "id": "railed", "version": "1.0.0", "title": "Railed",
  "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": {} },
  "layouts": {
    "compact": { "chrome": { "sidebar": false, "header": true, "rail": true }, "root": { "kind": "part", "part": "conversation" } },
    "regular": { "chrome": { "sidebar": false, "header": true, "rail": true }, "root": { "kind": "part", "part": "conversation" } },
    "wide": { "chrome": { "sidebar": false, "header": true, "rail": true }, "root": { "kind": "part", "part": "conversation" } }
  },
  "slots": [
    { "slot": "rail", "id": "alpha", "order": 100, "label": "Alpha", "icon": "check", "on": [{ "do": "studio.focusPart", "target": "part:composer" }] },
    { "slot": "rail", "id": "beta", "order": 200, "label": "Beta", "icon": "alert", "on": [{ "do": "studio.focusPart", "target": "part:composer" }] },
    { "slot": "rail", "id": "gamma", "order": 300, "label": "Gamma", "icon": "clock", "on": [{ "do": "studio.focusPart", "target": "part:composer" }] }
  ]
}"#;

fn rail(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
) -> (Vec<String>, Vec<String>) {
    page.update(cx, |p, _| {
        let bundle = p.surfaces.bundle().clone();
        let active = crate::surface::slots::active(&bundle, &p.surfaces.mounted);
        let entries = active
            .slot(SlotName::Rail)
            .iter()
            .map(|e| (*e).clone())
            .collect();
        let (shown, more) = p.working_slot_arranged(SlotName::Rail, entries, None);
        (
            shown.into_iter().map(|e| e.id).collect(),
            more.into_iter().map(|e| e.id).collect(),
        )
    })
}

#[gpui::test]
fn rail_entries_hide_reorder_persist_and_reset_and_stay_in_the_palette(cx: &mut TestAppContext) {
    let (page, port, window) = open(cx, Kept::new(live(vec![task("f", "working")])));
    preview(&page, window, bundle(RAILED, &[]));
    let tree = a11y(window);
    assert!(
        tree.contains("Alpha") && tree.contains("Beta") && tree.contains("Gamma"),
        "{tree}"
    );
    assert_eq!(
        rail(&page, window),
        (vec!["alpha".into(), "beta".into(), "gamma".into()], vec![]),
        "no choices is the Surface's order"
    );

    page.update(window, |p, cx| {
        let ids = ["alpha", "beta", "gamma"];
        p.working
            .desk
            .overlay
            .customize("railed", SlotName::Rail, |c| {
                c.set_hidden("beta", true);
                c.reorder(&ids, "gamma", 0);
            });
        p.working.desk.touch();
        p.working_save();
        cx.notify();
    });
    assert_eq!(
        rail(&page, window),
        (vec!["gamma".into(), "alpha".into()], vec!["beta".into()])
    );
    let tree = a11y(window);
    assert!(
        tree.contains("More · 1 item") && !tree.contains("Beta"),
        "hidden under More: {tree}"
    );
    page.update(window, |p, cx| p.working_toggle_more(SlotName::Rail, cx));
    assert!(a11y(window).contains("Beta"), "More opens it in place");

    // The palette still reaches it, and Layout arranges the rail.
    page.update_in(window, |p, w, cx| p.open_commands(w, cx));
    window.simulate_input("beta");
    assert!(a11y(window).contains("Beta · in More"));
    window.simulate_keystrokes("escape");
    page.update_in(window, |p, w, cx| {
        p.working.slot = SlotName::Rail;
        p.working_open(Tab::Layout, w, cx);
    });
    let tree = a11y(window);
    assert!(
        tree.contains("Rail · hide, pin and reorder") && tree.contains("Reset the rail slot"),
        "{tree}"
    );

    // A restart keeps it.
    let state = port
        .borrow()
        .saves
        .last()
        .cloned()
        .expect("saved through the port");
    let mut again = Kept::new(live(vec![task("f", "working")]));
    again.snapshot.storage.state = Rc::new(state);
    again.snapshot.storage.loaded = Loaded::Restored;
    let (restored, _, second) = open(cx, again);
    preview(&restored, second, bundle(RAILED, &[]));
    assert_eq!(
        rail(&restored, second),
        (vec!["gamma".into(), "alpha".into()], vec!["beta".into()]),
        "kept across a restart"
    );

    // Reset gives the Surface's order back exactly.
    restored.update(second, |p, cx| {
        p.working.desk.overlay.reset_slot("railed", SlotName::Rail);
        cx.notify();
    });
    assert_eq!(
        rail(&restored, second),
        (vec!["alpha".into(), "beta".into(), "gamma".into()], vec![])
    );
    assert!(!a11y(second).contains("More · "));
}

/// The role and accessible label of the control that has focus.
fn focused(cx: &mut VisualTestContext) -> (String, String) {
    let tree: serde_json::Value = serde_json::from_str(&a11y(cx)).unwrap();
    let aria = tree["gpui_focus"]
        .as_str()
        .map(|id| tree["nodes"][id]["aria"].clone())
        .unwrap_or_default();
    let text = |name: &str| aria[name].as_str().unwrap_or_default().to_owned();
    (text("role"), text("label"))
}

/// Presses Tab or ⇧Tab until the control with this label has focus, as a keyboard user does.
/// Every control is passed at most once.
fn tab_to(cx: &mut VisualTestContext, key: &str, label: &str) {
    let tree: serde_json::Value = serde_json::from_str(&a11y(cx)).unwrap();
    let stops = tree["nodes"].as_object().map_or(0, |nodes| nodes.len());
    for _ in 0..=stops {
        if focused(cx).1 == label {
            return;
        }
        cx.simulate_keystrokes(key);
    }
    panic!("{key} never reached {label:?}:\n{}", a11y(cx));
}

#[gpui::test]
fn tab_moves_through_the_file_list_and_never_changes_the_selection(cx: &mut TestAppContext) {
    let (page, port, cx) = listing_files(cx, &["src/one.rs", "src/two.rs"]);
    let picked = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| p.working.browse.selection().to_vec())
    };
    assert_eq!(
        focused(cx),
        ("SearchInput".to_owned(), "Search files".to_owned()),
        "the list opens in its search field"
    );
    // Space types in the search field and never selects there.
    cx.simulate_keystrokes("space backspace");
    assert!(picked(&page, cx).is_empty());

    // Tab walks from the search field past the Tray buttons to the list and selects nothing.
    tab_to(cx, "tab", "Matching files");
    assert!(
        picked(&page, cx).is_empty(),
        "reaching the list selects nothing"
    );
    // The list never holds on to Tab, so Back and every later control stay reachable.
    cx.simulate_keystrokes("tab");
    assert_ne!(focused(cx).1, "Matching files", "Tab leaves the list");
    tab_to(cx, "tab", "Back to request");
    tab_to(cx, "shift-tab", "Matching files");
    assert!(picked(&page, cx).is_empty() && page.update(cx, |p, _| p.files.is_some()));

    // Opened again, the list shows its rows at once, and Tab still reaches them.
    page.update_in(cx, |p, w, cx| p.show_files(w, cx));
    assert_eq!(focused(cx).1, "Search files");
    tab_to(cx, "tab", "Matching files");
    assert!(picked(&page, cx).is_empty());
    cx.simulate_keystrokes("end home enter");
    let opened = port.borrow().lookups.last().cloned();
    assert!(
        matches!(opened, Some(Lookup::Text { ref path, .. }) if path == "src/one.rs"),
        "Return opens the cursor row: {opened:?}"
    );
    assert!(
        picked(&page, cx).is_empty() && port.borrow().sent.is_empty(),
        "nothing was selected or sent"
    );
}

#[gpui::test]
fn esc_in_the_panel_gives_the_file_list_its_keys_back(cx: &mut TestAppContext) {
    let (page, port, cx) = listing_files(cx, &["src/one.rs", "src/two.rs"]);
    tab_to(cx, "tab", "Matching files");
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    assert_ne!(focused(cx).1, "Matching files", "the panel has focus");
    cx.simulate_keystrokes("escape");
    assert_eq!(focused(cx).1, "Matching files");
    assert!(page.update(cx, |p, _| p.working.panel.is_none() && p.files.is_some()));

    // A list that closed while the panel was open has no keys to give back, so the page does.
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    page.update(cx, |p, cx| {
        p.files = None;
        cx.notify();
    });
    a11y(cx);
    cx.simulate_keystrokes("escape");
    a11y(cx);
    let (closed, root) = page.update_in(cx, |p, w, _| {
        (p.working.panel.is_none(), p.root.is_focused(w))
    });
    assert!(closed && root, "closed {closed}, page focus {root}");
    assert!(port.borrow().sent.is_empty());
}

#[gpui::test]
fn the_file_list_selects_several_files_across_filters_and_hands_them_to_the_tray(
    cx: &mut TestAppContext,
) {
    const FILES: [&str; 5] = [
        "crates/ui/src/lib.rs",
        "crates/app/src/lib.rs",
        "README.md",
        "docs/a.md",
        "docs/b.md",
    ];
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.run_until_parked();
    let before = page.update(cx, |p, cx| p.editor.text(cx).to_owned());
    // The old `@` mention still opens the file list from the request.
    cx.simulate_input(" @");
    cx.simulate_keystrokes("tab");
    cx.run_until_parked();
    let ticket = {
        let port = port.borrow();
        assert!(
            matches!(port.lookups.last(), Some(Lookup::Files { .. })),
            "the list asks the approved reader"
        );
        1_000 + port.lookups.len() as u64
    };
    let paths = FILES.iter().map(|p| (*p).to_owned()).collect();
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files { paths, more: false }),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    let (invert, gather) = cx.update(|_, cx| {
        if cx.platform_info().is_mac() {
            ("cmd-i", "cmd-enter")
        } else {
            ("ctrl-i", "ctrl-enter")
        }
    });

    cx.simulate_input(".rs");
    // Tab reaches the list and selects nothing. Space there selects and moves down.
    tab_to(cx, "tab", "Matching files");
    assert!(page.update(cx, |p, _| p.working.browse.selection().is_empty()));
    cx.simulate_keystrokes("space space");
    let picked = page.update(cx, |p, _| p.working.browse.selection().to_vec());
    assert_eq!(
        picked,
        FILES[..2],
        "Space selects in the list and moves down"
    );
    // Back in the search field, a new filter keeps the selection and ⇧↓ selects from there.
    tab_to(cx, "shift-tab", "Search files");
    cx.simulate_keystrokes("backspace backspace backspace");
    cx.simulate_input(".md");
    cx.simulate_keystrokes("shift-down shift-down");
    assert!(a11y(cx).contains("5 selected, 2 hidden by the filter"));
    cx.simulate_keystrokes(invert);
    let picked = page.update(cx, |p, _| p.working.browse.selection().to_vec());
    assert_eq!(picked, FILES[..2], "⌘I inverts only the visible rows");

    cx.simulate_keystrokes(gather);
    cx.run_until_parked();
    let (tray, text, open) = page.update(cx, |p, cx| {
        let files: Vec<(String, Role)> = p
            .working
            .desk
            .tray(&Some("a".into()))
            .map(|t| t.files().iter().map(|f| (f.path.clone(), f.role)).collect())
            .unwrap_or_default();
        (files, p.editor.text(cx).to_owned(), p.files.is_some())
    });
    assert_eq!(
        tray,
        vec![
            (FILES[0].to_owned(), Role::Reference),
            (FILES[1].to_owned(), Role::Reference)
        ],
        "each once, in order"
    );
    assert_eq!(
        text,
        format!("{before} "),
        "the @ mention leaves the request, and every other word stays"
    );
    assert!(!open, "the list closes");
    let read = port
        .borrow()
        .lookups
        .iter()
        .filter(|l| matches!(l, Lookup::Text { .. }))
        .count();
    assert!(
        read >= 2,
        "the Tray reads each file through the approved reader"
    );
    // This draft edits the task's full request, so once the text is in, the Tray holds Send with
    // the same words as the refusal.
    let held = page.update(cx, |p, _| {
        let tray = p.working.desk.tray_mut(&Some("a".into()));
        tray.feed(FILES[0], "pub fn ui() {}\n".into()).unwrap();
        tray.feed(FILES[1], "pub fn app() {}\n".into()).unwrap();
        p.working_held()
    });
    assert_eq!(held.as_deref(), Some(TRAY_NEEDS_FOLLOW_UP));
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[gpui::test]
fn the_file_list_opens_the_tray_picker_with_its_filter_and_selection(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.show_files(w, cx);
    });
    cx.run_until_parked();
    let ticket = 1_000 + port.borrow().lookups.len() as u64;
    let paths = vec!["src/one.rs".to_owned(), "src/two.rs".to_owned()];
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files { paths, more: false }),
            },
            w,
            cx,
        )
    });
    cx.simulate_input("two");
    tab_to(cx, "tab", "Matching files");
    cx.simulate_keystrokes("space");
    page.update_in(cx, |p, w, cx| p.files_to_tray(w, cx));
    cx.run_until_parked();
    let (tab, filter, chosen, files) = page.update(cx, |p, cx| {
        (
            p.working.panel,
            p.working
                .input(Input::Find)
                .map(|f| f.read(cx).text().to_owned()),
            p.working
                .picker
                .as_ref()
                .map(|picker| picker.selection().to_vec()),
            p.files.is_some(),
        )
    });
    assert_eq!(tab, Some(Tab::Tray));
    assert_eq!(filter.as_deref(), Some("two"), "the filter comes along");
    assert_eq!(
        chosen,
        Some(vec!["src/two.rs".to_owned()]),
        "so does the selection"
    );
    assert!(!files, "one picker at a time");
    assert!(port.borrow().sent.is_empty());
}

/// Task `a` with the file list open over these paths, listed whole.
fn listing_files<'a>(
    cx: &'a mut TestAppContext,
    files: &[&str],
) -> (
    Entity<WorkingPage<Kept>>,
    Rc<RefCell<Kept>>,
    &'a mut VisualTestContext,
) {
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.show_files(w, cx);
    });
    cx.run_until_parked();
    let ticket = 1_000 + port.borrow().lookups.len() as u64;
    let paths = files.iter().map(|p| (*p).to_owned()).collect();
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files { paths, more: false }),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    (page, port, cx)
}

/// The ticket of the last listing asked, with its repository and filter.
fn last_listing(port: &Rc<RefCell<Kept>>) -> (u64, String, String) {
    let port = port.borrow();
    let at = port
        .lookups
        .iter()
        .rposition(|l| matches!(l, Lookup::Files { .. }))
        .expect("a listing was asked");
    let Some(Lookup::Files { repo, filter, .. }) = port.lookups.get(at) else {
        unreachable!()
    };
    (1_001 + at as u64, repo.clone(), filter.clone())
}

/// The paths in a task's Tray, in order.
fn tray_paths(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
    task: Option<&str>,
) -> Vec<String> {
    let key = task.map(str::to_owned);
    page.update(cx, |p, _| {
        p.working
            .desk
            .tray(&key)
            .map(|t| t.files().iter().map(|f| f.path.clone()).collect())
            .unwrap_or_default()
    })
}

#[gpui::test]
fn the_file_list_adds_a_hidden_selection_when_its_filter_lists_nothing(cx: &mut TestAppContext) {
    const FILES: [&str; 3] = ["src/one.rs", "src/two.rs", "README.md"];
    let (page, port, cx) = listing_files(cx, &FILES);
    let gather = cx.update(|_, cx| {
        if cx.platform_info().is_mac() {
            "cmd-enter"
        } else {
            "ctrl-enter"
        }
    });
    cx.simulate_input(".rs");
    // ⇧↓ selects a range without leaving the search field, so the next filter can be typed.
    cx.simulate_keystrokes("shift-down");
    assert_eq!(
        page.update(cx, |p, _| p.working.browse.selection().to_vec()),
        FILES[..2]
    );
    cx.simulate_input("zzz");
    assert!(
        a11y(cx).contains("2 selected, 2 hidden by the filter"),
        "the count follows the new filter at once"
    );
    cx.simulate_keystrokes(gather);
    cx.run_until_parked();
    assert_eq!(
        tray_paths(&page, cx, Some("a")),
        FILES[..2],
        "⌘↩ adds the hidden selection in order"
    );
    assert!(
        page.update(cx, |p, _| p.files.is_none()),
        "and the list closes"
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[gpui::test]
fn the_repository_switcher_drops_the_file_list_selection(cx: &mut TestAppContext) {
    let (page, _, cx) = listing_files(cx, &["src/one.rs", "src/two.rs"]);
    cx.simulate_keystrokes("shift-down");
    assert!(page.update(cx, |p, _| !p.working.browse.selection().is_empty()));
    page.update_in(cx, |p, w, cx| p.show(Some(Sheet::Repos), w, cx));
    let (selection, open) = page.update(cx, |p, _| {
        (p.working.browse.selection().to_vec(), p.files.is_some())
    });
    assert!(
        selection.is_empty() && !open,
        "another repository starts with nothing selected: {selection:?}"
    );
}

#[gpui::test]
fn a_typed_folder_joins_the_tray_on_the_first_return_from_a_whole_shorter_listing(
    cx: &mut TestAppContext,
) {
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
        p.working_load(Input::Find, "c", w, cx);
    });
    cx.run_until_parked();
    let (ticket, _, filter) = last_listing(&port);
    assert_eq!(filter, "c");
    let listed = vec!["crates/ui/lib.rs".to_owned(), "cmd/a.rs".to_owned()];
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files {
                    paths: listed,
                    more: false,
                }),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    let before = port.borrow().lookups.len();
    page.update_in(cx, |p, w, cx| {
        p.working_load(Input::Find, "@crates/ui/", w, cx);
        p.working_submit(Input::Find, "@crates/ui/".into(), w, cx);
    });
    cx.run_until_parked();
    assert_eq!(
        tray_paths(&page, cx, Some("a")),
        ["crates/ui/lib.rs"],
        "the first Return adds the folder"
    );
    let relisted = port.borrow().lookups[before..]
        .iter()
        .any(|l| matches!(l, Lookup::Files { .. }));
    assert!(
        !relisted,
        "the whole listing of c already held every path under it"
    );

    // A folder that no whole listing covers is listed first, and the next Return adds it.
    page.update_in(cx, |p, w, cx| p.working_load(Input::Find, "@app/", w, cx));
    cx.run_until_parked();
    page.update_in(cx, |p, w, cx| {
        p.working_submit(Input::Find, "@app/".into(), w, cx)
    });
    let message = page.update(cx, |p, _| p.working.message.clone());
    assert_eq!(
        message.as_deref(),
        Some("Listing the folder. Press Return again.")
    );
    let (ticket, _, filter) = last_listing(&port);
    assert_eq!(filter, "app");
    let listed = vec!["app/main.rs".to_owned(), "app/ui/view.rs".to_owned()];
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files {
                    paths: listed,
                    more: false,
                }),
            },
            w,
            cx,
        )
    });
    page.update_in(cx, |p, w, cx| {
        p.working_submit(Input::Find, "@app/".into(), w, cx)
    });
    assert_eq!(
        tray_paths(&page, cx, Some("a")),
        ["crates/ui/lib.rs", "app/main.rs", "app/ui/view.rs"]
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

/// A ready repository row.
fn repository(id: &str, base: &serde_json::Value) -> Row {
    let mut repo = Row {
        table: "repo".into(),
        id: id.into(),
        rev: 1,
        row: Default::default(),
    };
    repo.row.insert("id".into(), id.into());
    repo.row.insert("base".into(), base.clone());
    repo.row.insert("name".into(), id.into());
    repo.row.insert("branch".into(), "main".into());
    repo.row.insert("excluded".into(), 0.into());
    repo.row.insert("where".into(), "here".into());
    repo.row.insert("ready".into(), true.into());
    repo.row.insert("reason".into(), Default::default());
    repo
}

/// Tasks `a` and `b` on two readable repositories, and the id of `a`'s.
fn two_repositories() -> (Model, String) {
    let a = task("a", "review");
    let mut b = task("b", "review");
    b.row.get_mut("plan").unwrap()["repo"] = "elsewhere".into();
    let base = a.row["plan"]["base"].clone();
    let first = a.row["plan"]["repo"].as_str().unwrap().to_owned();
    let hello = studio_wire::HostFrame::Welcome {
        proto: studio_wire::Proto,
        door: Door::Person,
        epoch: "e1".into(),
        capabilities: vec![studio_wire::Capability {
            id: "repo.read".into(),
            state: studio_wire::CapabilityState::Proven,
        }],
    };
    let rows = vec![
        a,
        b,
        repository(&first, &base),
        repository("elsewhere", &base),
    ];
    (projection(hello, rows), first)
}

#[gpui::test]
fn the_tray_picker_never_shows_or_adds_another_repositorys_files(cx: &mut TestAppContext) {
    let (model, first) = two_repositories();
    let (page, port, cx) = open(cx, Kept::new(model));
    let rows = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working
                .picker
                .as_ref()
                .map(|k| k.rows().to_vec())
                .unwrap_or_default()
        })
    };
    // Task a lists src at its repository. The answer comes late.
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
        p.working_load(Input::Find, "src", w, cx);
    });
    cx.run_until_parked();
    let (late, repo, _) = last_listing(&port);
    assert_eq!(repo, first);
    page.update_in(cx, |p, w, cx| p.go(Some("b".into()), w, cx));
    cx.run_until_parked();
    let paths = vec!["src/a.rs".to_owned()];
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket: late,
                result: Ok(Found::Files { paths, more: false }),
            },
            w,
            cx,
        )
    });
    assert!(rows(&page, cx).is_empty(), "a's files never show for b");
    let message = page.update(cx, |p, _| p.working.message.clone());
    assert_ne!(
        message.as_deref(),
        Some("The answer did not match what was asked."),
        "a late answer is dropped quietly"
    );

    // Task b lists at its own repository, and Return adds only its file.
    page.update_in(cx, |p, w, cx| {
        p.working_open(Tab::Tray, w, cx);
        p.working_load(Input::Find, "src", w, cx);
    });
    cx.run_until_parked();
    let (ticket, repo, _) = last_listing(&port);
    assert_eq!(repo, "elsewhere", "b asks its own repository");
    let paths = vec!["src/b.rs".to_owned()];
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files { paths, more: false }),
            },
            w,
            cx,
        )
    });
    page.update_in(cx, |p, w, cx| {
        p.working_submit(Input::Find, "src".into(), w, cx)
    });
    assert_eq!(tray_paths(&page, cx, Some("b")), ["src/b.rs"]);
    assert!(tray_paths(&page, cx, Some("a")).is_empty());

    // Back on a, the same filter is listed at a's repository again, and b's rows are gone.
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
    });
    cx.run_until_parked();
    assert!(rows(&page, cx).is_empty(), "b's rows never show for a");
    let (_, repo, filter) = last_listing(&port);
    assert_eq!(
        (repo, filter.as_str()),
        (first, "src"),
        "the same filter is listed at a's repository"
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[gpui::test]
fn an_open_tray_hides_rows_listed_at_another_repository_at_once(cx: &mut TestAppContext) {
    const LISTED: &str = "src/listed_for_a.rs";
    let (model, first) = two_repositories();
    let (page, port, cx) = open(cx, Kept::new(model));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
        p.working_load(Input::Find, "src", w, cx);
    });
    cx.run_until_parked();
    let (ticket, repo, _) = last_listing(&port);
    assert_eq!(repo, first);
    let paths = vec![LISTED.to_owned()];
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files { paths, more: false }),
            },
            w,
            cx,
        )
    });
    page.update(cx, |p, cx| {
        if let Some(picker) = &mut p.working.picker {
            picker.toggle_path(LISTED);
        }
        cx.notify();
    });
    let tree = a11y(cx);
    assert!(
        tree.contains(LISTED) && tree.contains("Add 1 file to Tray"),
        "a's row is listed and chosen for a: {tree}"
    );

    // The person switches to b and the Tray stays open. Nothing is pressed before looking.
    page.update_in(cx, |p, w, cx| p.go(Some("b".into()), w, cx));
    assert_eq!(
        page.update(cx, |p, _| p.working.panel),
        Some(Tab::Tray),
        "the Tray stayed open"
    );
    let tree = a11y(cx);
    assert!(
        !tree.contains(LISTED) && !tree.contains("Add 1 file to Tray"),
        "a's row and choice never show for b: {tree}"
    );
    assert!(
        tree.contains("Add files"),
        "the picker's field is still there: {tree}"
    );

    // Back on a, the rows listed at a's own repository show again, and nothing was added.
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    assert!(
        a11y(cx).contains(LISTED),
        "the listing of this repository is a's"
    );
    assert!(
        tray_paths(&page, cx, Some("a")).is_empty() && tray_paths(&page, cx, Some("b")).is_empty()
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[gpui::test]
fn a_tray_file_that_the_reader_refuses_is_named_and_not_asked_again(cx: &mut TestAppContext) {
    const LOGO: &str = "assets/logo.png";
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    let asked = |port: &Rc<RefCell<Kept>>| {
        port.borrow()
            .lookups
            .iter()
            .filter(|l| matches!(l, Lookup::Text { path, .. } if path == LOGO))
            .count()
    };
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.run_until_parked();
    page.update(cx, |p, _| {
        p.working_add_paths(&[LOGO.to_owned()], None);
    });
    assert_eq!(
        asked(&port),
        1,
        "the Tray reads the file through the approved reader"
    );
    let ticket = 1_000 + port.borrow().lookups.len() as u64;
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Err("The file is not text.".into()),
            },
            w,
            cx,
        )
    });
    for _ in 0..2 {
        page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    }
    assert_eq!(
        asked(&port),
        1,
        "a refused file is not asked again on every update"
    );
    let held = page
        .update(cx, |p, _| p.working_held())
        .expect("Send is held");
    assert_eq!(
        held,
        format!("{LOGO}: The file is not text. Remove it or exclude it to send.")
    );
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Tray, w, cx));
    assert!(a11y(cx).contains(&held), "the Tray row says the same");

    // Excluded, it holds nothing. Put back, it is asked once more.
    page.update(cx, |p, cx| p.working_set_role(LOGO, Role::Excluded, cx));
    assert_eq!(
        page.update(cx, |p, _| p.working_held()),
        None,
        "an excluded file holds nothing"
    );
    page.update(cx, |p, cx| p.working_set_role(LOGO, Role::Reference, cx));
    assert_eq!(asked(&port), 2, "putting it back asks again");
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[gpui::test]
fn tray_edits_match_the_rules_again_before_the_next_send(cx: &mut TestAppContext) {
    let mut kept = Kept::new(live(vec![task("f", "working"), task("g", "working")]));
    let rule = |name: &str, text: &str| ws::Found {
        kind: ws::Kind::Rule,
        origin: ws::Origin::Personal,
        name: name.into(),
        path: format!("rules/{name}.json"),
        digest: ws::digest(text),
        text: text.into(),
        json: serde_json::from_str(text).unwrap(),
    };
    kept.snapshot.discovery = Rc::new(ws::Discovery {
        available: true,
        revision: 1,
        files: vec![
            rule(
                "rust",
                r#"{"id":"rust","text":"Keep Rust tidy.","globs":["**/*.rs"]}"#,
            ),
            rule(
                "perf",
                r#"{"id":"perf","text":"Measure first.","globs":["**/*.rs"],"optional":true}"#,
            ),
        ],
        ..ws::Discovery::default()
    });
    let (page, port, cx) = open(cx, kept);
    let key = Some("f".to_owned());
    page.update_in(cx, |p, w, cx| p.go(Some("f".into()), w, cx));
    page.update(cx, |p, cx| {
        let tray = p.working.desk.tray_mut(&key);
        for (path, text) in [("src/a.rs", "pub fn a() {}\n"), ("README.md", "# Readme\n")] {
            tray.add_file(path, Role::Reference).unwrap();
            tray.feed(path, text.into()).unwrap();
        }
        p.working_tray_changed(cx);
    });
    // The chip and the Tray's rule blocks, read without composing and without a port update.
    let rules = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            let blocks = p.working.desk.tray(&Some("f".into())).map_or(0, |t| {
                t.blocks()
                    .iter()
                    .filter(|b| b.kind == crate::working_set::tray::BlockKind::Rule)
                    .count()
            });
            (p.working.resolution.chip(), blocks)
        })
    };
    let composed = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working_compose("hi").map(|(text, _)| text).unwrap()
        })
    };
    assert_eq!(rules(&page, cx), (Some("1 rule".to_owned()), 1));
    let optional = page
        .update(cx, |p, _| {
            p.working.resolution.offered.first().map(|r| r.key.clone())
        })
        .expect("the optional rule is offered");

    page.update(cx, |p, cx| p.working_toggle_rule(&optional, cx));
    assert_eq!(
        rules(&page, cx).1,
        2,
        "turned on, it joins the Tray at once"
    );
    assert!(composed(&page, cx).contains("Measure first."));
    page.update(cx, |p, cx| p.working_toggle_rule(&optional, cx));
    assert_eq!(
        rules(&page, cx),
        (Some("1 rule".to_owned()), 1),
        "turned off, it leaves at once"
    );
    assert!(!composed(&page, cx).contains("Measure first."));

    page.update(cx, |p, cx| {
        p.working_set_role("src/a.rs", Role::Excluded, cx)
    });
    assert_eq!(
        rules(&page, cx),
        (None, 0),
        "excluding the only Rust file takes its rule out"
    );
    let text = composed(&page, cx);
    assert!(
        !text.contains("Keep Rust tidy.") && text.contains("# Readme"),
        "{text}"
    );
    page.update(cx, |p, cx| {
        p.working_set_role("src/a.rs", Role::Reference, cx)
    });
    assert_eq!(rules(&page, cx), (Some("1 rule".to_owned()), 1));
    page.update(cx, |p, cx| p.working_remove_file("src/a.rs", cx));
    assert_eq!(rules(&page, cx), (None, 0), "removing it does too");

    // Send matches the rules again itself, so a change made anywhere else cannot leave a rule behind.
    page.update(cx, |p, _| {
        let tray = p.working.desk.tray_mut(&Some("f".into()));
        tray.add_file("src/a.rs", Role::Reference).unwrap();
        tray.feed("src/a.rs", "pub fn a() {}\n".into()).unwrap();
    });
    assert_eq!(composed(&page, cx).matches("Keep Rust tidy.").count(), 1);
    page.update(cx, |p, _| {
        p.working
            .desk
            .tray_mut(&Some("f".into()))
            .remove("src/a.rs");
    });
    assert!(
        !composed(&page, cx).contains("Keep Rust tidy."),
        "a rule never outlives its file in a send"
    );

    // A Fit plan made before a change is dropped by it.
    page.update(cx, |p, cx| {
        let tray = p.working.desk.tray_mut(&Some("f".into()));
        tray.set_budget(Some(40)).unwrap();
        tray.add_file("src/big.rs", Role::Reference).unwrap();
        tray.feed(
            "src/big.rs",
            format!("pub fn big() {{}}\n{}\n", "x".repeat(2_000)),
        )
        .unwrap();
        p.working_tray_changed(cx);
        p.working_fit();
    });
    assert!(
        page.update(cx, |p, _| p.working.fit.is_some()),
        "Fit proposes a plan"
    );
    page.update(cx, |p, cx| p.working_remove_file("README.md", cx));
    assert!(
        page.update(cx, |p, _| p.working.fit.is_none()),
        "a change drops the plan"
    );

    // An untouched Tray of another task still shows its presets, and one fills it.
    let repo = page
        .update(cx, |p, _| p.working_repo_id())
        .expect("the task has a repository");
    let preset = crate::working_set::tray::Preset {
        name: "Docs".into(),
        files: vec![crate::working_set::tray::PresetFile {
            path: "README.md".into(),
            role: Role::Reference,
        }],
        budget: None,
    };
    page.update(cx, |p, _| {
        p.working.desk.presets.save(&repo, preset.clone()).unwrap()
    });
    page.update_in(cx, |p, w, cx| {
        p.go(Some("g".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
    });
    assert!(
        page.update(cx, |p, _| p.working.desk.tray(&Some("g".into())).is_none()),
        "g's Tray is untouched"
    );
    let tree = a11y(cx);
    assert!(
        tree.contains("Presets") && tree.contains("Add files to save them as a preset."),
        "{tree}"
    );
    page.update(cx, |p, cx| p.working_use_preset(&preset, cx));
    assert_eq!(tray_paths(&page, cx, Some("g")), ["README.md"]);
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[gpui::test]
fn an_optional_rule_is_offered_only_while_the_tray_carries_something(cx: &mut TestAppContext) {
    use crate::working_set::tray::BlockKind;
    // An optional personal rule without globs matches every Tray, even one that carries nothing.
    const BRIEF: &str = r#"{"id":"brief","text":"Be brief.","optional":true}"#;
    let mut kept = Kept::new(live(vec![task("f", "working")]));
    kept.snapshot.discovery = Rc::new(ws::Discovery {
        available: true,
        revision: 1,
        files: vec![ws::Found {
            kind: ws::Kind::Rule,
            origin: ws::Origin::Personal,
            name: "brief".into(),
            path: "rules/brief.json".into(),
            digest: ws::digest(BRIEF),
            text: BRIEF.into(),
            json: serde_json::from_str(BRIEF).unwrap(),
        }],
        ..ws::Discovery::default()
    });
    let (page, port, cx) = open(cx, kept);
    let key = Some("f".to_owned());
    page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
    });
    let composed = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working_compose("hi").map(|(text, _)| text).unwrap()
        })
    };

    // A gathered block carries, so the rule is offered. Cleared, the Tray offers nothing.
    page.update(cx, |p, cx| {
        p.working
            .desk
            .tray_mut(&key)
            .gather(BlockKind::Other, "q", "Question", "Why?")
            .unwrap();
        p.working_tray_changed(cx);
    });
    assert!(
        a11y(cx).contains("Add optional rule brief"),
        "a Tray that carries something offers it"
    );
    page.update(cx, |p, cx| p.working_clear_tray(cx));
    assert!(
        page.update(cx, |p, _| p
            .working
            .desk
            .tray(&key)
            .is_some_and(|t| t.is_empty())),
        "an emptied Tray"
    );
    let tree = a11y(cx);
    assert!(
        !tree.contains("Add optional rule") && !tree.contains("Leave out"),
        "nothing to turn on unseen: {tree}"
    );

    // A Tray of excluded files carries nothing either.
    page.update(cx, |p, cx| {
        let tray = p.working.desk.tray_mut(&key);
        tray.add_file("README.md", Role::Reference).unwrap();
        tray.feed("README.md", "# Readme\n".into()).unwrap();
        p.working_set_role("README.md", Role::Excluded, cx);
    });
    let tree = a11y(cx);
    assert!(
        !tree.contains("Add optional rule") && !tree.contains("Leave out"),
        "{tree}"
    );
    assert_eq!(composed(&page, cx), "hi", "the words go exactly as typed");

    // Sent again, the file brings the offer back, and turning the rule on shows it applied.
    page.update(cx, |p, cx| {
        p.working_set_role("README.md", Role::Reference, cx)
    });
    assert!(a11y(cx).contains("Add optional rule brief"));
    let rule = page
        .update(cx, |p, _| {
            p.working.resolution.offered.first().map(|r| r.key.clone())
        })
        .expect("offered");
    page.update(cx, |p, cx| p.working_toggle_rule(&rule, cx));
    let tree = a11y(cx);
    assert!(
        tree.contains("Leave out brief") && tree.contains("Rules · 1 rule"),
        "{tree}"
    );
    assert_eq!(composed(&page, cx).matches("Be brief.").count(), 1);

    // Excluded once more, the rule it turned on neither rides nor hides: it shows again with the file.
    page.update(cx, |p, cx| {
        p.working_set_role("README.md", Role::Excluded, cx)
    });
    assert!(!a11y(cx).contains("Leave out brief"));
    assert_eq!(composed(&page, cx), "hi");
    page.update(cx, |p, cx| {
        p.working_set_role("README.md", Role::Reference, cx)
    });
    assert!(
        a11y(cx).contains("Leave out brief"),
        "the rule the person turned on is shown where it rides"
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

/// One ready model.
fn route() -> Row {
    let mut route = Row {
        table: "route".into(),
        id: "opus".into(),
        rev: 1,
        row: Default::default(),
    };
    for (name, value) in [
        ("id", "opus"),
        ("name", "Opus"),
        ("provider", "anthropic"),
        ("model", "opus"),
        ("effort", "high"),
        ("account", "Main"),
        ("payer", "Plan"),
        ("destination", "US"),
        ("role", "build"),
    ] {
        route.row.insert(name.into(), value.into());
    }
    route.row.insert("ready".into(), true.into());
    route.row.insert("reason".into(), serde_json::Value::Null);
    route
}

/// Task `a` checking at this row and task revision, with its check running, so it takes a
/// follow-up now or after the check. `queued` holds one waiting follow-up. Its worker
/// acknowledged only revision 1, so a later revision, as an accepted follow-up makes, waits
/// for its worker, which is how the model requires such a row to say it.
fn checking_task(rev: u64, revision: u64, queued: bool) -> Row {
    let mut row = task("a", "checking");
    row.rev = rev;
    row.row.insert("rev".into(), rev.into());
    row.row.insert("revision".into(), revision.into());
    row.row.insert("updated".into(), 1.into());
    row.row
        .insert("workersUpdated".into(), (revision == 1).into());
    row.row.insert("decision".into(), serde_json::Value::Null);
    row.row.get_mut("proofs").unwrap()[0]["verdict"] = serde_json::Value::Null;
    let candidate = row.row["candidate"]["digest"].clone();
    let run = json!({
        "id": "check", "flow": "check", "ref": "unit", "revision": revision,
        "candidate": candidate, "status": "requested", "withdrawn": false, "at": 1
    });
    row.row.insert("runs".into(), json!([run]));
    if queued {
        row.row.insert(
            "queued".into(),
            json!({ "id": "q1", "text": "Queued words", "held": false }),
        );
    }
    row
}

/// These task rows on the one ready repository and model, with follow-ups and queueing
/// proven, so Send, Send later and new work really send through the port.
fn sendable(tasks: Vec<Row>) -> Model {
    sendable_with(tasks, None)
}

/// [`sendable`] on a host that also proves `more`. Rows of other tables may follow the tasks.
fn sendable_with(tasks: Vec<Row>, more: Option<&'static str>) -> Model {
    let base = tasks[0].row["plan"]["base"].clone();
    let repo = tasks[0].row["plan"]["repo"].as_str().unwrap().to_owned();
    let capabilities = [
        studio_model::FOLLOW_UP_CAPABILITY,
        studio_model::QUEUE_CAPABILITY,
    ]
    .into_iter()
    .chain(more)
    .map(|id| studio_wire::Capability {
        id: id.into(),
        state: studio_wire::CapabilityState::Proven,
    })
    .collect();
    let hello = studio_wire::HostFrame::Welcome {
        proto: studio_wire::Proto,
        door: Door::Person,
        epoch: "e1".into(),
        capabilities,
    };
    let mut rows = tasks;
    rows.push(repository(&repo, &base));
    rows.push(route());
    projection(hello, rows)
}

fn sending(model: Model) -> Kept {
    let mut kept = Kept::new(model);
    kept.accept = true;
    kept
}

/// Adds one loaded file to a Tray, as the approved reader would have filled it.
fn gather_file(
    page: &Entity<WorkingPage<Kept>>,
    cx: &mut VisualTestContext,
    task: Option<&str>,
    path: &str,
    role: Role,
) {
    let key = task.map(str::to_owned);
    page.update(cx, |p, _| {
        let tray = p.working.desk.tray_mut(&key);
        tray.add_file(path, role).unwrap();
        tray.feed(path, format!("// {path}\n")).unwrap();
    });
}

#[gpui::test]
fn new_work_settles_only_what_it_carried_and_a_refused_send_keeps_the_tray(
    cx: &mut TestAppContext,
) {
    let (page, port, cx) = open(cx, sending(sendable(vec![checking_task(5, 1, false)])));
    page.update_in(cx, |p, w, cx| p.go(None, w, cx));
    // The one repository and the one model, as New work chooses them.
    page.update(cx, |p, _| {
        let live = p.port.borrow();
        let model = live.model();
        p.here.draft.target = model
            .repos()
            .first()
            .map(|r| (r.id.clone(), r.base.clone()));
        p.here.draft.route = model.route("opus").cloned();
    });
    cx.simulate_input("Start the work");
    gather_file(&page, cx, None, "src/a.rs", Role::Editable);
    page.update_in(cx, |p, w, cx| p.submit(Delivery::Now, w, cx));
    let sent = port.borrow().sent.clone();
    assert_eq!(sent.len(), 1, "one real send");
    assert!(sent[0].starts_with("Start the work\n\n"), "{}", sent[0]);
    assert_eq!(
        sent[0].matches("Editable: src/a.rs").count(),
        1,
        "the manifest rides once: {}",
        sent[0]
    );

    // While the host answers, another file joins the Tray, and the sent file leaves and comes
    // back with the same role and text that this send never carried.
    gather_file(&page, cx, None, "src/b.rs", Role::Reference);
    page.update(cx, |p, _| {
        let tray = p.working.desk.tray_mut(&None);
        assert!(tray.remove("src/a.rs"));
        tray.add_file("src/a.rs", Role::Editable).unwrap();
        tray.feed("src/a.rs", "// src/a.rs, edited after the send\n".into())
            .unwrap();
    });
    port.borrow_mut().model = sendable(vec![checking_task(5, 1, false), task("n", "starting")]);
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Accepted {
                ticket: 501,
                task: "n".into(),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    assert_eq!(
        tray_paths(&page, cx, None),
        ["src/b.rs", "src/a.rs"],
        "only what the send carried left the Tray"
    );
    let (boundary, last) = page.update(cx, |p, _| {
        (
            p.working.desk.sent("n").cloned(),
            p.working
                .desk
                .tray(&None)
                .and_then(|t| t.last_sent().cloned()),
        )
    });
    assert!(
        boundary.is_some_and(|b| b.editable.contains("src/a.rs")),
        "the new task keeps its edit set"
    );
    assert_eq!(last, None, "the next new work starts without it");

    // A refused send takes nothing out.
    page.update_in(cx, |p, w, cx| p.go(None, w, cx));
    cx.simulate_input(" again");
    page.update_in(cx, |p, w, cx| p.submit(Delivery::Now, w, cx));
    assert_eq!(port.borrow().sent.len(), 2);
    assert!(port.borrow().sent[1].contains("// src/b.rs"));
    assert!(
        port.borrow().sent[1].contains("// src/a.rs, edited after the send"),
        "the new text goes with the next send"
    );
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Refused {
                ticket: 502,
                detail: "Not now.".into(),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    assert_eq!(
        tray_paths(&page, cx, None),
        ["src/b.rs", "src/a.rs"],
        "a refused send keeps the Tray"
    );
}

#[gpui::test]
fn a_follow_up_marks_its_notes_sent_only_once_accepted(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, sending(sendable(vec![checking_task(5, 1, false)])));
    let key = Some("a".to_owned());
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("Please address these");
    page.update(cx, |p, _| {
        assert!(p.here.draft.follow_up, "a follow-up carries the Tray");
        let note = NewNote {
            task: "a".into(),
            path: "src/a.rs".into(),
            start: 3,
            end: 4,
            body: "Rename this".into(),
            ..NewNote::default()
        };
        p.working.desk.board.add_note(&note).unwrap();
        p.working.desk.gather_notes(&key, "a").unwrap();
    });
    let open_notes = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working
                .desk
                .board
                .notes("a")
                .iter()
                .filter(|n| !n.sent)
                .count()
        })
    };
    let blocks = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working
                .desk
                .tray(&Some("a".into()))
                .map_or(0, |t| t.blocks().len())
        })
    };
    page.update_in(cx, |p, w, cx| p.submit(Delivery::Now, w, cx));
    assert_eq!(port.borrow().sent.len(), 1);
    assert!(
        port.borrow().sent[0].starts_with("Please address these\n\n"),
        "{}",
        port.borrow().sent[0]
    );
    assert!(
        port.borrow().sent[0].contains("Rename this"),
        "the note rides with the follow-up"
    );
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Refused {
                ticket: 501,
                detail: "Not now.".into(),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    assert_eq!(
        (open_notes(&page, cx), blocks(&page, cx)),
        (1, 1),
        "a refused follow-up keeps its note open and in the Tray"
    );

    page.update_in(cx, |p, w, cx| p.submit(Delivery::Now, w, cx));
    assert_eq!(port.borrow().sent.len(), 2, "sent again");
    port.borrow_mut().model = sendable(vec![checking_task(6, 2, false)]);
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Accepted {
                ticket: 502,
                task: "a".into(),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    assert_eq!(
        (open_notes(&page, cx), blocks(&page, cx)),
        (0, 0),
        "accepted, the note counts as sent and the Tray empties"
    );
}

#[gpui::test]
fn send_later_settles_only_what_it_queued(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, sending(sendable(vec![checking_task(5, 1, false)])));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("After this, tidy up");
    gather_file(&page, cx, Some("a"), "src/a.rs", Role::Reference);
    page.update_in(cx, |p, w, cx| p.submit(Delivery::After, w, cx));
    let sent = port.borrow().sent.clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        port.borrow().commands,
        ["queue"],
        "Send later really queues"
    );
    assert!(
        sent[0].starts_with("After this, tidy up\n\n"),
        "{}",
        sent[0]
    );
    assert_eq!(
        sent[0].matches("Reference: src/a.rs").count(),
        1,
        "{}",
        sent[0]
    );

    // A refused queue takes nothing out, and Send later queues the same Tray again.
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Refused {
                ticket: 501,
                detail: "Not now.".into(),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    assert_eq!(
        tray_paths(&page, cx, Some("a")),
        ["src/a.rs"],
        "a refused queue keeps the Tray"
    );
    page.update_in(cx, |p, w, cx| p.submit(Delivery::After, w, cx));
    assert_eq!(port.borrow().commands, ["queue", "queue"], "queued again");
    assert_eq!(
        port.borrow().sent[1].matches("Reference: src/a.rs").count(),
        1,
        "{}",
        port.borrow().sent[1]
    );

    // A block gathered while the queue waits stays for the next send.
    page.update(cx, |p, _| {
        let tray = p.working.desk.tray_mut(&Some("a".into()));
        tray.gather(
            crate::working_set::tray::BlockKind::Other,
            "later",
            "Later",
            "for the next one",
        )
        .unwrap();
    });
    port.borrow_mut().model = sendable(vec![checking_task(7, 1, true)]);
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Accepted {
                ticket: 502,
                task: "a".into(),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
    assert!(
        tray_paths(&page, cx, Some("a")).is_empty(),
        "the queued file left the Tray"
    );
    let blocks = page.update(cx, |p, _| {
        p.working
            .desk
            .tray(&Some("a".into()))
            .map(|t| {
                t.blocks()
                    .iter()
                    .map(|b| b.text.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    });
    assert_eq!(blocks, ["for the next one"]);
}

#[gpui::test]
fn a_follow_up_that_fills_the_request_with_the_tray_gets_the_size_sentence(
    cx: &mut TestAppContext,
) {
    let mut row = checking_task(5, 1, false);
    row.row.insert(
        "text".into(),
        "x".repeat(MAX_TEXT_BYTES - FOLLOW_UP_SEPARATOR.len() - 1)
            .into(),
    );
    let (page, port, cx) = open(cx, sending(sendable(vec![row])));
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("y");
    gather_file(&page, cx, Some("a"), "src/a.rs", Role::Reference);
    page.update_in(cx, |p, w, cx| p.submit(Delivery::Now, w, cx));
    let message = page.update(cx, |p, _| p.here.message.clone());
    assert_eq!(
        message.as_deref(),
        Some("With the Tray this request is over 16 KiB. Use Fit or exclude files.")
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
    assert_eq!(
        tray_paths(&page, cx, Some("a")),
        ["src/a.rs"],
        "the Tray stays"
    );
}

#[test]
fn only_new_work_and_a_follow_up_of_a_listed_task_may_carry_the_tray() {
    let model = live(vec![task("a", "working")]);
    let a = model.task("a");
    let key = Some("a".to_owned());
    assert_eq!(
        crate::tray_room(&None, None, false),
        Ok(MAX_TEXT_BYTES),
        "new work"
    );
    assert!(
        crate::tray_room(&key, a, true).is_ok_and(|room| room < MAX_TEXT_BYTES),
        "a follow-up shares the request's limit"
    );
    assert_eq!(
        crate::tray_room(&key, a, false),
        Err(TRAY_NEEDS_FOLLOW_UP),
        "an edit of the full request sends the words alone"
    );
    // A key and a revision with no listed task would pick a command that carries no Tray.
    for follow_up in [true, false] {
        assert_eq!(
            crate::tray_room(&key, None, follow_up),
            Err("This task is no longer listed.")
        );
    }
    assert_eq!(
        crate::tray_room(&Some("b".into()), a, true),
        Err(TRAY_NEEDS_FOLLOW_UP),
        "another task's row never lends its room"
    );
}

#[gpui::test]
fn a_send_for_a_task_that_left_the_list_keeps_its_tray_and_notes(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, sending(sendable(vec![checking_task(5, 1, false)])));
    let key = Some("a".to_owned());
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("Please address these");
    gather_file(&page, cx, Some("a"), "src/a.rs", Role::Reference);
    page.update(cx, |p, _| {
        let note = NewNote {
            task: "a".into(),
            path: "src/a.rs".into(),
            start: 3,
            end: 4,
            body: "Rename this".into(),
            ..NewNote::default()
        };
        p.working.desk.board.add_note(&note).unwrap();
        p.working.desk.gather_notes(&key, "a").unwrap();
        assert!(
            p.here.draft.revision.is_some(),
            "the draft is bound to the task's revision"
        );
    });
    // The task leaves the projection before the page hears of it, so the key and the revision stay.
    port.borrow_mut().model = sendable(vec![task("b", "checking")]);
    for delivery in [Delivery::Now, Delivery::After] {
        page.update_in(cx, |p, w, cx| p.submit(delivery, w, cx));
        assert!(
            port.borrow().sent.is_empty(),
            "nothing leaves for a task that is gone"
        );
        assert!(
            page.update(cx, |p, _| p.requests.is_empty()),
            "no request waits to settle the Tray"
        );
    }
    assert_eq!(
        page.update(cx, |p, _| p.here.message.clone()).as_deref(),
        Some("This task is no longer listed.")
    );
    assert_eq!(
        tray_paths(&page, cx, Some("a")),
        ["src/a.rs"],
        "the Tray keeps its file"
    );
    let (open_notes, blocks) = page.update(cx, |p, _| {
        (
            p.working
                .desk
                .board
                .notes("a")
                .iter()
                .filter(|n| !n.sent)
                .count(),
            p.working.desk.tray(&key).map_or(0, |t| t.blocks().len()),
        )
    });
    assert_eq!(
        (open_notes, blocks),
        (1, 1),
        "the note stays open and gathered"
    );
}

/// The patch of a task's own change, with the header that the review reads.
#[cfg(debug_assertions)]
const REVIEWED: &str = "diff --git a/src/shared.rs b/src/shared.rs\n--- a/src/shared.rs\n+++ b/src/shared.rs\n@@ -3 +3 @@\n-old\n+new in a\n";

/// A change to two files, so the review has a list of files with its lines.
#[cfg(debug_assertions)]
const TWO_FILES: &str = "diff --git a/src/one.rs b/src/one.rs\n--- a/src/one.rs\n+++ b/src/one.rs\n@@ -3 +3 @@\n-old\n+new in one\ndiff --git a/src/two.rs b/src/two.rs\n--- a/src/two.rs\n+++ b/src/two.rs\n@@ -7 +7 @@\n-before\n+after in two\n";

/// Opens task `ta`, whose change is loaded and under review.
#[cfg(debug_assertions)]
fn reviewing(
    cx: &mut TestAppContext,
) -> (
    Entity<WorkingPage<Kept>>,
    Rc<RefCell<Kept>>,
    &mut VisualTestContext,
) {
    reviewing_patch(cx, REVIEWED)
}

/// [`reviewing`] with this patch as the change.
#[cfg(debug_assertions)]
fn reviewing_patch<'a>(
    cx: &'a mut TestAppContext,
    patch: &str,
) -> (
    Entity<WorkingPage<Kept>>,
    Rc<RefCell<Kept>>,
    &'a mut VisualTestContext,
) {
    let rows = vec![
        with_diff(task("ta", "review"), &"a".repeat(64)),
        task("tb", "failed"),
    ];
    let (page, port, cx) = open(cx, Kept::new(live(rows)));
    page.update_in(cx, |p, w, cx| p.go(Some("ta".into()), w, cx));
    let ticket = 7_000 + port.borrow().reads.len() as u64;
    let result = Ok(patch.to_owned());
    page.update_in(cx, |p, w, cx| {
        p.observe(Event::Text { ticket, result }, w, cx)
    });
    cx.run_until_parked();
    assert!(
        page.update(cx, |p, _| p.review_span().is_some()),
        "the change is on screen"
    );
    (page, port, cx)
}

/// Draws at this size and answers where the conversation and the panel are, if they are drawn.
#[cfg(debug_assertions)]
fn seats(
    cx: &mut VisualTestContext,
    width: f32,
    height: f32,
) -> (
    Option<gpui::Bounds<gpui::Pixels>>,
    Option<gpui::Bounds<gpui::Pixels>>,
) {
    cx.simulate_resize(size(px(width), px(height)));
    a11y(cx);
    (
        cx.debug_bounds("part-conversation"),
        cx.debug_bounds("working-set"),
    )
}

/// Presses a control at its middle, as a pointer does.
#[cfg(debug_assertions)]
fn press(cx: &mut VisualTestContext, selector: &'static str) {
    a11y(cx);
    let at = cx
        .debug_bounds(selector)
        .unwrap_or_else(|| panic!("{selector} is drawn"))
        .center();
    cx.simulate_click(at, Default::default());
    cx.run_until_parked();
}

#[cfg(debug_assertions)]
#[gpui::test]
fn the_open_panel_has_its_own_room_and_never_covers_the_change_or_the_request(
    cx: &mut TestAppContext,
) {
    use crate::working_set::view::{PANEL, Placement};
    let (page, port, cx) = reviewing(cx);
    let (alone, closed) = seats(cx, 1_050., 800.);
    let alone = alone.expect("the page is drawn");
    assert_eq!(closed, None);
    assert_eq!(
        (f32::from(alone.left()), f32::from(alone.right())),
        (236., 1_050.),
        "a closed Working Set takes no room"
    );

    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    for (width, height, sidebar) in [
        (1_050., 800., false),
        (1_280., 900., true),
        (1_920., 1_080., true),
        (1_050., 800., false),
    ] {
        let at = format!("at {width}×{height}");
        let (Some(work), Some(panel)) = seats(cx, width, height) else {
            panic!("both are drawn {at}");
        };
        assert!(
            work.right() <= panel.left(),
            "side by side {at}: {work:?} {panel:?}"
        );
        assert!(
            work.size.width >= px(679.),
            "the change stays legible {at}: {work:?}"
        );
        assert!(
            panel.right() <= px(width) && panel.bottom() <= px(height),
            "inside {at}: {panel:?}"
        );
        let (change, request, shown) = page.update(cx, |p, _| {
            (
                p.here.surface.bounds(),
                p.here.dock.bounds(),
                !p.rail_hidden,
            )
        });
        assert!(
            change.right() <= panel.left() && request.right() <= panel.left(),
            "neither the change nor the request is covered {at}: {change:?} {request:?}"
        );
        assert_eq!(
            shown, sidebar,
            "the sidebar steps aside only while that makes the room {at}"
        );
    }

    // Closing gives back exactly the page from before, sidebar included.
    page.update_in(cx, |p, w, cx| p.working_hide(w, cx));
    assert_eq!(seats(cx, 1_050., 800.), (Some(alone), None));

    // ⌘B has the last word: the sidebar comes back, stays, and is not asked again.
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    a11y(cx);
    page.update_in(cx, |p, w, cx| p.toggle_rail(w, cx));
    let (work, panel) = seats(cx, 1_050., 800.);
    assert_eq!(work, None, "without room for both, the panel has the page");
    assert_eq!(panel.map(|b| f32::from(b.left())), Some(236.));
    page.update_in(cx, |p, w, cx| p.working_hide(w, cx));
    assert_eq!(seats(cx, 1_050., 800.), (Some(alone), None));

    // The person can still float it over the page, and Dock gives the page its room again.
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    let place = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext, to: Placement| {
        page.update_in(cx, |p, w, cx| {
            let frame = p.working_frame(w);
            p.working_place(PANEL, frame.class, frame.body, to);
            cx.notify();
        });
    };
    place(&page, cx, Placement::Float);
    let (work, panel) = seats(cx, 1_050., 800.);
    assert_eq!(work, Some(alone), "the page is whole under a float");
    inside(cx, "working-set", 1_050., 800.);
    assert!(panel.is_some_and(|b| b.left() < alone.right()));
    place(&page, cx, Placement::Reset);
    let (Some(work), Some(panel)) = seats(cx, 1_050., 800.) else {
        panic!("docked again");
    };
    assert!(work.right() <= panel.left());
    assert!(port.borrow().sent.is_empty());
}

#[cfg(debug_assertions)]
#[gpui::test]
fn without_room_the_panel_is_a_view_of_its_own_that_leads_straight_back(cx: &mut TestAppContext) {
    let (page, port, cx) = reviewing(cx);
    page.update_in(cx, |p, w, cx| {
        p.inspect(crate::workspace::View::Thread, w, cx);
        p.editor.focus(w, cx);
    });
    cx.simulate_input("half written");
    cx.simulate_keystrokes("shift-left shift-left");
    cx.run_until_parked();
    let draft = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update_in(cx, |p, w, cx| {
            p.changed(cx);
            (
                p.here.draft.text.clone(),
                p.here.draft.selection.clone(),
                p.editor.focused(w, cx),
            )
        })
    };
    let before = draft(&page, cx);
    assert!(before.0.contains("half written") && before.2);

    for (width, height) in [(390., 544.), (720., 900.)] {
        let at = format!("at {width}×{height}");
        page.update_in(cx, |p, w, cx| p.working_open(Tab::Tray, w, cx));
        let (work, panel) = seats(cx, width, height);
        let panel = panel.unwrap_or_else(|| panic!("the panel is drawn {at}"));
        assert_eq!(work, None, "nothing is left half covered {at}");
        assert_eq!(
            (f32::from(panel.left()), f32::from(panel.right())),
            (0., width),
            "it has the whole page {at}"
        );
        assert!(
            f32::from(panel.top()) >= 45. && (f32::from(panel.bottom()) - height).abs() < 0.5,
            "below the title row, down to the bottom {at}: {panel:?}"
        );
        let tree = a11y(cx);
        assert!(tree.contains("Back to task"), "{at}: {tree}");
        // By key and by press, one step leads back to the same words, selection and focus.
        if width < 400. {
            cx.simulate_keystrokes("escape");
            cx.run_until_parked();
        } else {
            press(cx, "ws-return");
        }
        let (work, panel) = seats(cx, width, height);
        assert!(work.is_some() && panel.is_none(), "the page is back {at}");
        assert_eq!(draft(&page, cx), before, "{at}");
    }

    // Going somewhere in the page shows the page, and the panel then opens where it was.
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
    a11y(cx);
    page.update_in(cx, |p, w, cx| p.go(Some("tb".into()), w, cx));
    let (work, panel) = seats(cx, 720., 900.);
    assert!(
        work.is_some() && panel.is_none(),
        "another task is never opened out of sight"
    );
    page.update_in(cx, |p, w, cx| p.working_summon(None, w, cx));
    assert_eq!(page.update(cx, |p, _| p.working.panel), Some(Tab::Lists));
    a11y(cx);
    page.update_in(cx, |p, w, cx| {
        p.working_go(Stop::new("tb", items::ATTENTION, "failure"), false, w, cx)
    });
    let (work, panel) = seats(cx, 720., 900.);
    assert!(
        work.is_some() && panel.is_none(),
        "Go reveals what it goes to"
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

/// How wide the lines of the open change were when they were last drawn.
#[cfg(debug_assertions)]
fn lines_width(page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext) -> f32 {
    page.update(cx, |p, _| {
        let drawn = p.here.diff.0.borrow().last_item_size;
        f32::from(drawn.expect("the change was drawn").item.width)
    })
}

/// The four widths that Studio is checked at, and whether the panel docks there beside the
/// change.
#[cfg(debug_assertions)]
const WIDTHS: [(f32, f32, bool); 4] = [
    (390., 544., false),
    (720., 900., false),
    (1_050., 800., true),
    (1_280., 900., true),
];

/// Beside the panel the change takes the form for the room it really has. Its lines get the whole
/// page instead of sharing it with the list of files, and the title row ends with the page. Where
/// both do not fit, Esc brings back the very same change, and its keys work at once.
#[cfg(debug_assertions)]
#[gpui::test]
fn the_change_stays_readable_with_the_panel_open_at_every_width(cx: &mut TestAppContext) {
    let (page, port, cx) = reviewing_patch(cx, TWO_FILES);
    page.update_in(cx, |p, w, cx| {
        p.inspect(crate::workspace::View::Change, w, cx)
    });
    for (width, height, docks) in WIDTHS {
        let at = format!("at {width}×{height}");
        let (alone, closed) = seats(cx, width, height);
        let alone = alone.unwrap_or_else(|| panic!("the change is drawn {at}"));
        assert_eq!(closed, None, "{at}");
        let before = lines_width(&page, cx);
        let switcher = cx.debug_bounds("layouts").expect("the switcher is drawn");

        page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
        let (work, panel) = seats(cx, width, height);
        let panel = panel.unwrap_or_else(|| panic!("the panel is drawn {at}"));
        if docks {
            let work = work.unwrap_or_else(|| panic!("the change stays beside it {at}"));
            assert!(
                work.right() <= panel.left(),
                "nothing is covered {at}: {work:?} {panel:?}"
            );
            let (lines, room) = (lines_width(&page, cx), f32::from(work.size.width));
            assert!(
                room >= 679. && (lines - room).abs() <= 2.,
                "the lines have the whole page {at}: {lines} of {room}"
            );
            let request = page.update(cx, |p, _| p.here.dock.bounds());
            assert!(
                request.right() <= panel.left(),
                "so has the request {at}: {request:?} {panel:?}"
            );
            for control in ["layouts", "models"] {
                let found = cx
                    .debug_bounds(control)
                    .unwrap_or_else(|| panic!("{control} is drawn {at}"));
                assert!(
                    found.left() >= work.left() && found.right() <= work.right(),
                    "{control} stays in the title row of the page {at}: {found:?} {work:?}"
                );
            }
            // The title row takes its form from the page too. At 1280 its switcher has a name
            // only while the page has the whole window.
            let compact = cx.debug_bounds("layouts").expect("the switcher is drawn");
            assert!(
                (f32::from(compact.size.width) - 30.).abs() <= 1.,
                "{at}: {compact:?}"
            );
            if width >= 1_280. {
                assert!(
                    switcher.size.width > compact.size.width,
                    "{at}: {switcher:?} {compact:?}"
                );
            }
        } else {
            assert_eq!(work, None, "nothing is left half covered {at}");
            assert_eq!(
                (f32::from(panel.left()), f32::from(panel.right())),
                (0., width),
                "{at}"
            );
        }

        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        assert_eq!(
            seats(cx, width, height),
            (Some(alone), None),
            "Esc brings back the same page {at}"
        );
        assert_eq!(lines_width(&page, cx), before, "{at}");
        // The change had focus when the panel opened, so the arrow keys move in it again.
        let mut moved = Vec::new();
        for key in ["home", "end"] {
            cx.simulate_keystrokes(key);
            moved.push(page.update(cx, |p, _| p.here.diff_cursor));
        }
        assert!(
            moved[0] < moved[1],
            "the change has its keys {at}: {moved:?}"
        );
    }
    assert!(port.borrow().sent.is_empty());
}

/// From 1280 points, the conversation beside a view of a fixed width. Narrower windows have the
/// conversation alone. Two header entries wait under More when the title row has no room.
#[cfg(debug_assertions)]
fn columns(notes: u32) -> Rc<surface::ir::Bundle> {
    let talk = json!({ "kind": "part", "part": "conversation" });
    let side = json!({ "kind": "view", "view": "notes", "size": { "px": notes } });
    let manifest = json!({
        "surface": 1, "id": "columns", "version": "1.0.0", "title": "Columns",
        "state": {
            "schemaVersion": 1, "schema": { "type": "object" }, "initial": { "n": 3 }
        },
        "layouts": {
            "compact": { "root": talk },
            "wide": { "root": { "kind": "split", "axis": "row", "children": [talk, side] } }
        },
        "slots": [
            { "slot": "header", "id": "first", "order": 850, "view": "tally" },
            { "slot": "header", "id": "second", "order": 860, "view": "tally" }
        ]
    });
    let tally = r#"{ "view": 1, "id": "tally", "title": "Tally", "root": { "type": "gauge", "value": { "$state": "/n" }, "max": 10, "label": "Tally three" } }"#;
    bundle(
        &manifest.to_string(),
        &[("notes", NOTES_VIEW), ("tally", tally)],
    )
}

/// A layout with columns of its own keeps them usable beside the panel. Otherwise the sidebar
/// steps aside, and if even that is not enough, the panel stands in for the page.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_custom_layout_keeps_its_columns_beside_the_panel_or_gives_it_the_page(
    cx: &mut TestAppContext,
) {
    use crate::surface::layout::Part;
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update_in(cx, |p, w, cx| p.go(Some("f".into()), w, cx));
    cx.simulate_resize(size(px(1_280.), px(900.)));
    let sidebar = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| !p.rail_hidden)
    };
    for (notes, docks, keeps_sidebar) in [(360, true, true), (420, true, false), (600, false, true)]
    {
        let at = format!("with a column of {notes}");
        preview(&page, cx, columns(notes));
        let (alone, closed) = seats(cx, 1_280., 900.);
        let alone = alone.unwrap_or_else(|| panic!("the page is drawn {at}"));
        assert!(closed.is_none() && sidebar(&page, cx), "{at}");

        page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
        let (work, panel) = seats(cx, 1_280., 900.);
        let panel = panel.unwrap_or_else(|| panic!("the panel is drawn {at}"));
        assert_eq!(sidebar(&page, cx), keeps_sidebar, "{at}");
        let side = cx.debug_bounds("view-notes");
        if docks {
            let (Some(work), Some(side)) = (work, side) else {
                panic!("both columns stay {at}");
            };
            assert!(
                work.right() <= side.left() && side.right() <= panel.left(),
                "side by side {at}: {work:?} {side:?} {panel:?}"
            );
            assert!(
                (f32::from(side.size.width) - notes as f32).abs() <= 1.
                    && work.size.width >= px(300.),
                "both columns stay usable {at}: {work:?} {side:?}"
            );
            // The conversation draws for the width it gets, with the panel taken off once.
            let told = page.update(cx, |p, _| {
                let live = p.port.borrow();
                f32::from(p.working_width(live.model(), Part::Conversation, px(1_280.)))
            });
            assert!(
                (told - f32::from(work.size.width)).abs() <= 1.,
                "{at}: {told} {work:?}"
            );

            // The header entries have no room in this title row. More is in it and opens them
            // inside the page.
            press(cx, "header-more");
            a11y(cx);
            for selector in [
                "header-more",
                "layouts",
                "models",
                "header-tray",
                "header-entry-first",
                "header-entry-second",
            ] {
                let found = cx
                    .debug_bounds(selector)
                    .unwrap_or_else(|| panic!("{selector} is drawn {at}"));
                assert!(
                    found.left() >= work.left() && found.right() <= panel.left(),
                    "{selector} stays in the page {at}: {found:?} {panel:?}"
                );
            }
            press(cx, "header-more");

            // The panel's own More stays in the panel.
            press(cx, "ws-views");
            a11y(cx);
            for selector in ["ws-views", "ws-keep-recipes", "ws-keep-layout"] {
                let found = cx
                    .debug_bounds(selector)
                    .unwrap_or_else(|| panic!("{selector} is drawn {at}"));
                assert!(
                    found.left() >= panel.left() && found.right() <= px(1_280.),
                    "{selector} stays in the panel {at}: {found:?} {panel:?}"
                );
            }
            press(cx, "ws-views");
        } else {
            assert!(
                work.is_none() && side.is_none(),
                "no column is cut off or covered {at}"
            );
            assert_eq!(
                (f32::from(panel.left()), f32::from(panel.right())),
                (236., 1_280.),
                "the panel has the page {at}"
            );
        }

        page.update_in(cx, |p, w, cx| p.working_hide(w, cx));
        assert_eq!(seats(cx, 1_280., 900.), (Some(alone), None), "{at}");
        assert!(sidebar(&page, cx), "the sidebar is back {at}");
    }

    // Reset with the panel open. Studio's own layout has room for both, with the sidebar.
    for notes in [420, 600] {
        let at = format!("after a column of {notes}");
        page.update(cx, |p, cx| p.surface_leave_safe(cx));
        preview(&page, cx, columns(notes));
        page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
        let (_, panel) = seats(cx, 1_280., 900.);
        assert!(panel.is_some(), "{at}");
        page.update(cx, |p, cx| p.surface_reset(cx));
        let (Some(work), Some(panel)) = seats(cx, 1_280., 900.) else {
            panic!("the panel docks again {at}");
        };
        assert!(
            work.right() <= panel.left() && work.size.width >= px(679.),
            "{at}: {work:?} {panel:?}"
        );
        assert!(
            sidebar(&page, cx) && cx.debug_bounds("view-notes").is_none(),
            "the sidebar comes back with Studio's layout {at}"
        );
        page.update_in(cx, |p, w, cx| p.working_hide(w, cx));
        a11y(cx);
    }
    assert!(port.borrow().sent.is_empty());
}

/// Over a zoomed terminal the panel docks beside it or takes its exact place. The title row stays
/// in reach either way, and every way back leads to the same zoomed terminal.
#[cfg(all(unix, debug_assertions))]
#[gpui::test]
fn the_panel_never_covers_the_title_row_over_a_zoomed_terminal(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    // Fail directory resolution before a login shell can run.
    page.update(cx, |p, cx| {
        p.terminal = crate::terminal::Dock::new(Some(std::sync::Arc::new(|_| None)));
        cx.notify();
    });
    page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        p.new_terminal(false, w, cx);
        p.zoom_terminal(w, cx);
    });
    // Draws at this size and answers where the terminal and the panel are, if they are drawn.
    let drawn = |cx: &mut VisualTestContext, width: f32, height: f32| {
        let (_, panel) = seats(cx, width, height);
        (cx.debug_bounds("terminal-panel"), panel)
    };
    // Whether the terminal fills the window and has focus.
    let holds = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update_in(cx, |p, w, cx| {
            p.terminal.expanded() && p.terminal_focused(w, cx)
        })
    };
    for (width, height, docks) in WIDTHS {
        let at = format!("at {width}×{height}");
        let (alone, closed) = drawn(cx, width, height);
        let alone = alone.unwrap_or_else(|| panic!("the terminal fills the window {at}"));
        assert!(closed.is_none() && holds(&page, cx), "{at}");

        page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
        let (terminal, panel) = drawn(cx, width, height);
        let panel = panel.unwrap_or_else(|| panic!("the panel is drawn {at}"));
        if docks {
            let terminal = terminal.unwrap_or_else(|| panic!("the terminal stays {at}"));
            assert!(
                terminal.right() <= panel.left() && terminal.size.width >= px(679.),
                "side by side {at}: {terminal:?} {panel:?}"
            );
        } else {
            assert_eq!(terminal, None, "no control is left behind the panel {at}");
            for (edge, was, is) in [
                ("left", alone.left(), panel.left()),
                ("top", alone.top(), panel.top()),
                ("right", alone.right(), panel.right()),
                ("bottom", alone.bottom(), panel.bottom()),
            ] {
                assert!(
                    (f32::from(was) - f32::from(is)).abs() <= 1.,
                    "the panel has the terminal's place, {edge} {at}: {was:?} {is:?}"
                );
            }
            assert!(a11y(cx).contains("Back to terminal"), "{at}");
        }

        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        assert_eq!(drawn(cx, width, height), (Some(alone), None), "{at}");
        assert!(holds(&page, cx), "Esc leads back to the terminal {at}");
        if docks {
            continue;
        }

        // A control that is gone once used leaves focus on the page. Esc still leads back.
        page.update_in(cx, |p, w, cx| {
            p.working_open(Tab::Lists, w, cx);
            w.focus(&p.root, cx);
        });
        a11y(cx);
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        assert_eq!(drawn(cx, width, height), (Some(alone), None), "{at}");
        assert!(holds(&page, cx), "{at}");

        // A terminal that takes focus is never typed into out of sight.
        page.update_in(cx, |p, w, cx| p.working_open(Tab::Lists, w, cx));
        a11y(cx);
        page.update_in(cx, |p, w, cx| {
            p.terminal_focus(w, cx);
            cx.notify();
        });
        assert_eq!(drawn(cx, width, height), (Some(alone), None), "{at}");
        assert!(holds(&page, cx), "{at}");
    }
    assert!(port.borrow().sent.is_empty());
}

/// The accessible labels of everything drawn.
fn labels_drawn(cx: &mut VisualTestContext) -> Vec<String> {
    let tree: serde_json::Value = serde_json::from_str(&a11y(cx)).unwrap();
    tree["nodes"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(_, node)| node["aria"]["label"].as_str().map(str::to_owned))
        .collect()
}

#[cfg(debug_assertions)]
#[gpui::test]
fn only_lists_and_tray_are_in_the_row_until_the_person_keeps_another_view(cx: &mut TestAppContext) {
    let (page, port, window) = open(cx, Kept::new(live(vec![task("f", "working")])));
    window.simulate_resize(size(px(1280.), px(900.)));
    page.update_in(window, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        p.working_open(Tab::Lists, w, cx);
    });
    let tabs = |cx: &mut VisualTestContext| -> Vec<&'static str> {
        let drawn = labels_drawn(cx);
        Tab::ALL
            .into_iter()
            .map(Tab::title)
            .filter(|title| drawn.iter().any(|label| label == title))
            .collect()
    };
    assert_eq!(tabs(window), ["Lists", "Tray"]);

    // More lists every other view, and Keep puts one in the row. Nothing is lost or renamed.
    press(window, "ws-views");
    let drawn = labels_drawn(window);
    for view in ["Recipes", "Capture", "Compare", "Aside", "Layout"] {
        assert!(
            drawn.contains(&format!("Open {view}"))
                && drawn.contains(&format!("Keep {view} beside Lists and Tray")),
            "{view} is under More: {drawn:?}"
        );
    }
    press(window, "ws-keep-recipes");
    window.simulate_keystrokes("escape");
    assert_eq!(
        page.update(window, |p, _| (p.working.panel, p.working.views)),
        (Some(Tab::Lists), false),
        "the first Esc closes only More"
    );
    assert_eq!(tabs(window), ["Lists", "Tray", "Recipes"]);

    // A view that is open shows in the row while it is open, kept or not.
    page.update_in(window, |p, w, cx| p.working_open(Tab::Layout, w, cx));
    assert_eq!(tabs(window), ["Lists", "Tray", "Recipes", "Layout"]);

    // The choice is the person's, so a restart keeps it.
    let state = port.borrow().saves.last().cloned().expect("saved");
    let mut again = Kept::new(live(vec![task("f", "working")]));
    again.snapshot.storage.state = Rc::new(state);
    again.snapshot.storage.loaded = Loaded::Restored;
    let (restored, _, second) = open(cx, again);
    restored.update_in(second, |p, w, cx| p.working_open(Tab::Tray, w, cx));
    assert_eq!(tabs(second), ["Lists", "Tray", "Recipes"]);
}

/// Answers the last listing asked with these paths, whole.
fn answer_listing(
    page: &Entity<WorkingPage<Kept>>,
    port: &Rc<RefCell<Kept>>,
    cx: &mut VisualTestContext,
    paths: Vec<String>,
) {
    let (ticket, _, _) = last_listing(port);
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Found {
                ticket,
                result: Ok(Found::Files { paths, more: false }),
            },
            w,
            cx,
        )
    });
    cx.run_until_parked();
}

#[gpui::test]
fn the_tray_picker_moves_focus_with_tab_and_selects_with_space_as_the_file_list_does(
    cx: &mut TestAppContext,
) {
    const LIST: &str = "Matching files for the Tray";
    const FIELD: &str = "Files to add";
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
        p.working_focus_input(Input::Find, w, cx);
    });
    cx.simulate_input("src");
    cx.run_until_parked();
    let files = vec!["src/one.rs".to_owned(), "src/two.rs".to_owned()];
    answer_listing(&page, &port, cx, files.clone());
    let picked = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.working
                .picker
                .as_ref()
                .map(|k| k.selection().to_vec())
                .unwrap_or_default()
        })
    };
    let typed = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, cx| {
            p.working
                .input(Input::Find)
                .map(|f| f.read(cx).text().to_owned())
        })
    };

    // In the field, Space types and Tab leaves. Neither selects.
    assert_eq!(focused(cx).1, FIELD);
    cx.simulate_keystrokes("space");
    assert_eq!(typed(&page, cx).as_deref(), Some("src "));
    cx.simulate_keystrokes("backspace");
    cx.run_until_parked();
    assert!(picked(&page, cx).is_empty());
    tab_to(cx, "tab", LIST);
    assert!(picked(&page, cx).is_empty(), "Tab selects nothing");

    // On the list, Space selects and moves down, and Tab still leaves it both ways.
    cx.simulate_keystrokes("space space");
    assert_eq!(picked(&page, cx), files);
    cx.simulate_keystrokes("home space");
    assert_eq!(picked(&page, cx), files[1..], "Space clears a file again");
    cx.simulate_keystrokes("tab");
    assert_ne!(focused(cx).1, LIST, "the list never holds on to Tab");
    tab_to(cx, "shift-tab", LIST);
    tab_to(cx, "shift-tab", FIELD);
    assert_eq!(
        picked(&page, cx),
        files[1..],
        "moving focus changes nothing"
    );
    assert_eq!(typed(&page, cx).as_deref(), Some("src"));

    // ⇧↑ selects a range from the field, and Return on the list adds the selection in order.
    cx.simulate_keystrokes("shift-up");
    assert_eq!(
        picked(&page, cx),
        ["src/two.rs", "src/one.rs"],
        "a range grows from the field and keeps what was chosen"
    );
    tab_to(cx, "tab", LIST);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(
        tray_paths(&page, cx, Some("a")),
        ["src/two.rs", "src/one.rs"]
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_long_listing_stays_short_follows_its_cursor_and_takes_a_press(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(readable(task("a", "review"))));
    cx.simulate_resize(size(px(1280.), px(900.)));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
        p.working_load(Input::Find, "src", w, cx);
    });
    cx.run_until_parked();
    let files: Vec<String> = (1..=45).map(|i| format!("src/f{i:02}.rs")).collect();
    answer_listing(&page, &port, cx, files);
    let tree = a11y(cx);
    assert!(
        tree.contains("Rows 1–10 of 45") && !tree.contains("src/f11.rs"),
        "{tree}"
    );

    // A press on the third row selects it and brings the cursor and the keyboard there.
    let list = cx.debug_bounds("working-picks").expect("the list is drawn");
    let third = gpui::point(list.left() + px(60.), list.top() + px(26. * 2.5));
    cx.simulate_click(third, Default::default());
    cx.run_until_parked();
    let (chosen, current) = page.update(cx, |p, _| {
        let picker = p.working.picker.as_ref().expect("the picker");
        (
            picker.selection().to_vec(),
            picker.current().map(str::to_owned),
        )
    });
    assert_eq!(chosen, ["src/f03.rs"]);
    assert_eq!(current.as_deref(), Some("src/f03.rs"));
    assert_eq!(focused(cx).1, "Matching files for the Tray");
    cx.simulate_keystrokes("end");
    let tree = a11y(cx);
    assert!(
        tree.contains("Rows 36–45 of 45") && tree.contains("src/f45.rs"),
        "the last row is in view: {tree}"
    );
    assert!(
        tree.contains("1 selected"),
        "the choice out of view still counts: {tree}"
    );
}

#[gpui::test]
fn the_tray_shows_the_very_text_that_the_next_send_adds(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        p.working_open(Tab::Tray, w, cx);
    });
    assert!(
        !a11y(cx).contains("Next send adds"),
        "an empty Tray says nothing about a send"
    );
    gather_file(&page, cx, Some("f"), "src/a.rs", Role::Reference);
    page.update(cx, |p, cx| p.working_tray_changed(cx));
    let tree = a11y(cx);
    assert!(
        tree.contains("Next send adds") && !tree.contains("// src/a.rs"),
        "the text waits until it is asked for: {tree}"
    );
    page.update(cx, |p, cx| {
        p.working.sending = true;
        cx.notify();
    });
    let sent = page.update(cx, |p, _| {
        p.working_compose("").map(|(text, _)| text).unwrap()
    });
    let drawn = labels_drawn(cx).join("\n");
    let tree = a11y(cx);
    for line in sent.lines().filter(|line| line.contains("src/a.rs")) {
        assert!(
            tree.contains(line),
            "the Tray shows {line:?} as it is sent: {drawn}"
        );
    }
    assert!(tree.contains("// src/a.rs"), "the file's own text too");
    assert!(
        page.update(cx, |p, _| p.working.desk.carries(&p.key)),
        "reading it takes nothing out"
    );
    assert!(port.borrow().sent.is_empty(), "and sends nothing");
}

#[cfg(debug_assertions)]
#[gpui::test]
fn built_in_recipes_insert_with_one_press_from_what_the_page_has(cx: &mut TestAppContext) {
    let (page, port, cx) = reviewing(cx);
    cx.simulate_resize(size(px(1280.), px(900.)));
    page.update_in(cx, |p, w, cx| p.editor.focus(w, cx));
    let text = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, cx| {
            p.changed(cx);
            p.here.draft.text.clone()
        })
    };
    cx.simulate_input("Look at this beta");
    let mut before = text(&page, cx);
    let item = page
        .update(cx, |p, cx| p.working_context(cx).active_item)
        .expect("the finished work still needs the person");

    // The change under review is the file and the lines. Each press adds to the draft and keeps
    // every word that was there.
    for (selector, added) in [
        ("ws-use-review", "Review src/shared.rs for correctness."),
        ("ws-use-explain", "how it can fail:\n\nsrc/shared.rs"),
        ("ws-use-fix-item", item.as_str()),
    ] {
        page.update_in(cx, |p, w, cx| p.working_open(Tab::Recipes, w, cx));
        press(cx, selector);
        let after = text(&page, cx);
        assert!(
            after.starts_with(&before) && after[before.len()..].contains(added),
            "{selector} adds {added:?} after {before:?}: {after:?}"
        );
        assert_eq!(
            page.update_in(cx, |p, w, cx| (p.working.panel, p.editor.focused(w, cx))),
            (None, true),
            "and leads back to the request"
        );
        before = after;
    }

    // Words selected in the request come first.
    page.update_in(cx, |p, w, cx| p.go(None, w, cx));
    cx.simulate_input("keep alpha beta");
    cx.simulate_keystrokes("shift-left shift-left shift-left shift-left");
    cx.run_until_parked();
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Recipes, w, cx));
    press(cx, "ws-use-explain");
    let after = text(&page, cx);
    assert!(
        after.starts_with("keep alpha beta") && after.ends_with("how it can fail:\n\nbeta"),
        "{after:?}"
    );
    assert!(port.borrow().sent.is_empty(), "a recipe never sends");
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_recipe_with_nothing_to_read_asks_for_the_words_and_then_inserts(cx: &mut TestAppContext) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![])));
    cx.simulate_resize(size(px(1280.), px(900.)));
    cx.simulate_input("my draft");
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Recipes, w, cx));
    let tree = a11y(cx);
    assert!(
        tree.contains("Select words in the request") && tree.contains("Choose an item in Lists"),
        "the tab says where each value comes from: {tree}"
    );
    press(cx, "ws-use-explain");
    let state = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            (
                p.here.draft.text.clone(),
                p.working
                    .recipe
                    .form
                    .as_ref()
                    .map(|form| form.blocked.clone()),
            )
        })
    };
    assert_eq!(
        state(&page, cx),
        (
            "my draft".to_owned(),
            Some(Some("Fill in selection.".to_owned()))
        ),
        "nothing is inserted yet"
    );
    assert_eq!(focused(cx).1, "Text", "the missing value is ready to type");
    cx.simulate_input("what a slug is");
    cx.simulate_keystrokes("cmd-enter");
    cx.run_until_parked();
    assert_eq!(
        state(&page, cx),
        ("my draft".to_owned(), Some(None)),
        "the recipe is ready"
    );
    page.update_in(cx, |p, w, cx| p.working_insert_recipe(w, cx));
    let (after, _) = state(&page, cx);
    assert!(
        after.starts_with("my draft\n\nExplain") && after.ends_with("what a slug is"),
        "{after:?}"
    );

    // Review needs nothing, and reads well without a file.
    page.update_in(cx, |p, w, cx| p.working_open(Tab::Recipes, w, cx));
    press(cx, "ws-use-review");
    let (after, _) = state(&page, cx);
    assert!(after.contains("\n\nReview for correctness."), "{after:?}");
    assert!(port.borrow().sent.is_empty(), "nothing was sent");
}

#[gpui::test]
fn a_note_half_written_waits_while_the_panel_is_hidden(cx: &mut TestAppContext) {
    use crate::working_set::view::Editing;
    let (page, _, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    let key = page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        let note = NewNote {
            task: "f".into(),
            path: "src/a.rs".into(),
            start: 3,
            end: 3,
            ..NewNote::default()
        };
        let key = p.working.desk.board.add_note(&note).expect("a note");
        p.working_open(Tab::Lists, w, cx);
        p.working_edit(Some(Editing::Note(key.clone())), Some(""), w, cx);
        p.working_focus_input(Input::Text, w, cx);
        key
    });
    cx.simulate_input("half a thought");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(page.update(cx, |p, _| p.working.panel), None);
    page.update_in(cx, |p, w, cx| {
        p.working_summon(None, w, cx);
        p.working_focus_input(Input::Text, w, cx);
    });
    assert_eq!(
        focused(cx).1,
        "Text",
        "the note is open again on the tab it was on"
    );
    cx.simulate_keystrokes("cmd-enter");
    cx.run_until_parked();
    let body = page.update(cx, |p, _| {
        let notes = p.working.desk.board.notes("f");
        notes.iter().find(|n| n.key == key).map(|n| n.body.clone())
    });
    assert_eq!(body.as_deref(), Some("half a thought"));
}

/// Adds a note on one file of task `f`. The caller decides when it is saved.
fn note_on(p: &mut WorkingPage<Kept>, path: &str) {
    let note = NewNote {
        task: "f".into(),
        path: path.into(),
        start: 1,
        end: 1,
        body: format!("About {path}"),
        ..NewNote::default()
    };
    p.working.desk.board.add_note(&note).unwrap();
    p.working.desk.touch();
}

const DISK_FULL: &str = "This disk is full, so the Working Set is not saved.";

/// The writer's news: every save so far reached the disk, or the newest did not.
fn disk(
    page: &Entity<WorkingPage<Kept>>,
    port: &Rc<RefCell<Kept>>,
    cx: &mut VisualTestContext,
    works: bool,
) {
    {
        let mut port = port.borrow_mut();
        let storage = &mut port.snapshot.storage;
        storage.error = (!works).then(|| DISK_FULL.to_owned());
        if works {
            storage.saved = storage.sequence;
        }
    }
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
}

#[gpui::test]
fn the_latest_edits_survive_a_failing_disk_and_a_restart(cx: &mut TestAppContext) {
    use crate::working_set::desk::{self, SaveStatus};
    let (page, port, window) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update(window, |p, _| {
        note_on(p, "src/a.rs");
        p.working_save();
    });
    disk(&page, &port, window, true);
    assert_eq!(save_status(&page, window), None);

    // The disk refuses the second note. The third is made just as the first try comes due.
    page.update(window, |p, _| {
        note_on(p, "src/b.rs");
        p.working_save();
    });
    disk(&page, &port, window, false);
    assert!(matches!(
        save_status(&page, window),
        Some(SaveStatus::Retrying(_))
    ));
    let before = port.borrow().saves.len();
    page.update(window, |p, _| note_on(p, "src/c.rs"));
    window
        .executor()
        .advance_clock(Duration::from_millis(desk::SAVE_RETRY_MS));
    window.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        before + 1,
        "the edit and the try are one save"
    );
    assert!(
        save_status(&page, window).is_some(),
        "and it is not on the disk yet"
    );

    disk(&page, &port, window, true);
    assert_eq!(save_status(&page, window), None);
    window.executor().advance_clock(Duration::from_secs(600));
    window.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        before + 1,
        "a saved state is not written again"
    );

    // What the disk holds is what a restart finds.
    let state = port.borrow().saves.last().cloned().expect("saved");
    let mut again = Kept::new(live(vec![task("f", "working")]));
    again.snapshot.storage.state = Rc::new(state);
    again.snapshot.storage.loaded = Loaded::Restored;
    let (restored, _, second) = open(cx, again);
    let mut bodies = restored.update(second, |p, _| {
        let notes = p.working.desk.board.notes("f");
        notes.iter().map(|n| n.body.clone()).collect::<Vec<_>>()
    });
    bodies.sort();
    assert_eq!(
        bodies,
        ["About src/a.rs", "About src/b.rs", "About src/c.rs"]
    );
}

#[gpui::test]
fn a_long_wait_of_an_earlier_failure_never_delays_a_new_one(cx: &mut TestAppContext) {
    use crate::working_set::desk;
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    page.update(cx, |p, _| {
        note_on(p, "src/a.rs");
        p.working_save();
    });
    disk(&page, &port, cx, false);
    // Two tries fail, so the next one waits four times as long as the first.
    for wait in [desk::SAVE_RETRY_MS, 2 * desk::SAVE_RETRY_MS] {
        cx.executor().advance_clock(Duration::from_millis(wait));
        cx.run_until_parked();
    }

    // The newest save lands, then another edit is lost, all before the page hears of either.
    {
        let mut port = port.borrow_mut();
        port.snapshot.storage.saved = port.snapshot.storage.sequence;
    }
    page.update(cx, |p, _| {
        note_on(p, "src/b.rs");
        p.working_save();
    });
    disk(&page, &port, cx, false);
    let before = port.borrow().saves.len();
    cx.executor()
        .advance_clock(Duration::from_millis(desk::SAVE_RETRY_MS - 1));
    cx.run_until_parked();
    assert_eq!(port.borrow().saves.len(), before);
    cx.executor().advance_clock(Duration::from_millis(1));
    cx.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        before + 1,
        "the new failure is tried after the first short wait"
    );
    disk(&page, &port, cx, true);
    cx.executor().advance_clock(Duration::from_secs(600));
    cx.run_until_parked();
    assert_eq!(
        port.borrow().saves.len(),
        before + 1,
        "and no wait of the earlier failure is left"
    );
}

#[gpui::test]
fn a_change_made_while_storage_was_closed_is_saved_once_it_opens(cx: &mut TestAppContext) {
    use crate::working_set::desk::{self, SaveStatus};
    let mut kept = Kept::new(live(vec![task("f", "working")]));
    kept.snapshot.storage.read_only = true;
    kept.snapshot.storage.error = Some("Saving is off for now.".into());
    let (page, port, cx) = open(cx, kept);
    page.update(cx, |p, _| {
        note_on(p, "src/a.rs");
        p.working_save();
    });
    assert_eq!(port.borrow().asked, 0);
    assert!(matches!(save_status(&page, cx), Some(SaveStatus::Off(_))));

    port.borrow_mut().snapshot.storage.read_only = false;
    disk(&page, &port, cx, true);
    assert_eq!(
        port.borrow().asked,
        1,
        "the first look at open storage hands the change over"
    );
    let last = port.borrow().saves.last().cloned().expect("saved");
    assert_eq!(desk::Desk::restore(&last).board.notes("f").len(), 1);
    disk(&page, &port, cx, true);
    assert_eq!(save_status(&page, cx), None);
    assert_eq!(port.borrow().asked, 1, "once");
}

/// The open palette's entries as `(title, key)`.
fn palette(page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext) -> Vec<(String, String)> {
    page.update(cx, |p, cx| p.palette_entries(cx))
}

fn key_of(entries: &[(String, String)], title: &str) -> Option<String> {
    entries
        .iter()
        .find(|(t, _)| t == title)
        .map(|(_, k)| k.clone())
}

#[gpui::test]
fn the_palette_lists_each_verb_once_and_capture_never_runs_without_a_terminal(
    cx: &mut TestAppContext,
) {
    let (page, port, cx) = open(cx, Kept::new(live(vec![task("f", "working")])));
    let mac = cx.update(|_, cx| cx.platform_info().is_mac());
    let capture = if mac { "cmd-alt-k" } else { "ctrl-alt-k" };
    let capturing = |page: &Entity<WorkingPage<Kept>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| p.working.panel == Some(Tab::Capture))
    };

    // At home, the verbs about a task are not offered, and a Surface step for one does nothing.
    page.update_in(cx, |p, w, cx| {
        p.go(None, w, cx);
        p.open_commands(w, cx);
    });
    let home = palette(&page, cx);
    for title in [
        "Defer current item",
        "Previous list",
        "Next list",
        "Gather review notes into Tray",
        "Compare with task…",
        "Ask an aside…",
    ] {
        assert_eq!(key_of(&home, title), None, "{title} needs a task: {home:?}");
    }
    page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        p.surface_dispatch(
            surface::Trigger::Command {
                id: "ask-aside".into(),
            },
            json!({}),
            w,
            cx,
        );
    });
    assert!(
        page.update(cx, |p, _| p.working.aside.is_none()
            && p.working.panel.is_none()),
        "no aside without a task"
    );

    // In a task each verb is listed once, under the Surface's own title and key.
    page.update_in(cx, |p, w, cx| {
        p.go(Some("f".into()), w, cx);
        p.open_commands(w, cx);
    });
    let entries = palette(&page, cx);
    let mut titles = std::collections::BTreeSet::new();
    for (title, _) in &entries {
        assert!(
            titles.insert(title.as_str()),
            "{title} is listed twice: {entries:?}"
        );
    }
    assert_eq!(
        key_of(&entries, "Next item that needs you").as_deref(),
        Some("F2"),
        "{entries:?}"
    );
    assert!(
        key_of(&entries, "Defer current item").is_some_and(|k| !k.is_empty()),
        "{entries:?}"
    );
    assert_eq!(
        key_of(&entries, "Fit Tray to budget").as_deref(),
        Some(""),
        "a verb the Surface does not bind keeps Studio's entry, with no key"
    );
    assert!(
        !entries.iter().any(|(t, _)| t.contains("terminal")),
        "no terminal, so nothing about one: {entries:?}"
    );

    // Neither the Surface's chord, its sequence, its step nor the verb itself opens Capture.
    page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        w.focus(&p.root, cx);
    });
    cx.simulate_keystrokes(capture);
    cx.run_until_parked();
    assert!(
        !capturing(&page, cx),
        "{capture} is not bound without a terminal"
    );
    if page.update(cx, |p, _| !p.working.chords.sequences().is_empty()) {
        page.update_in(cx, |p, w, cx| w.focus(&p.root, cx));
        cx.simulate_keystrokes("ctrl-x k");
        cx.run_until_parked();
        assert!(
            !capturing(&page, cx),
            "ctrl-x k runs nothing without a terminal"
        );
        let notice = page.update(cx, |p, _| p.surfaces.notice.clone());
        assert!(
            notice.is_some_and(|n| n.contains("terminal")),
            "and says why"
        );
    }
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(
            surface::Trigger::Command {
                id: "capture-terminal".into(),
            },
            json!({}),
            w,
            cx,
        );
        p.working_verb(Verb::Capture, None, w, cx);
    });
    assert!(
        !capturing(&page, cx),
        "a step or a direct call cannot open it either"
    );
    assert!(port.borrow().sent.is_empty(), "nothing was sent");

    // With a local terminal the Surface's command is listed once with its key, and the key works.
    #[cfg(unix)]
    {
        page.update(cx, |p, cx| {
            p.terminal = crate::terminal::Dock::new(Some(std::sync::Arc::new(|_| None)));
            cx.notify();
        });
        page.update_in(cx, |p, w, cx| p.open_commands(w, cx));
        let entries = palette(&page, cx);
        let found: Vec<&(String, String)> = entries
            .iter()
            .filter(|(t, _)| t == "Capture from terminal…")
            .collect();
        assert_eq!(found.len(), 1, "{entries:?}");
        assert!(!found[0].1.is_empty(), "with the Surface's key");
        page.update_in(cx, |p, w, cx| {
            p.show(None, w, cx);
            w.focus(&p.root, cx);
        });
        cx.simulate_keystrokes(capture);
        cx.run_until_parked();
        assert!(
            capturing(&page, cx),
            "{capture} opens Capture once a terminal exists"
        );
    }
}
