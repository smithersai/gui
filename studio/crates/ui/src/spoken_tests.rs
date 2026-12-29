use super::*;
use gpui::{Entity, KeyUpEvent, Keystroke, TestAppContext, VisualTestContext, point, px};
use studio_wire::{HostFrame, Proto, Row, decode_host};

fn welcome() -> HostFrame {
    HostFrame::Welcome {
        proto: Proto,
        door: Door::Person,
        epoch: "e1".into(),
        capabilities: vec![],
    }
}

fn live(rows: Vec<Row>) -> Model {
    let mut model = Model::default();
    model.apply(welcome()).unwrap();
    model
        .apply(HostFrame::Snapshot {
            epoch: "e1".into(),
            cursor: "c1".into(),
            part: 0,
            parts: 1,
            rows,
        })
        .unwrap();
    assert!(model.is_live());
    model
}

// Exercise the actual projection, including its nested route, source and proof
// fields. A summary is a closed vocabulary, even if a note contains speech markup.
fn task(id: &str, phase: &str) -> Row {
    let example = include_str!("../../../protocol/TASKS.md")
        .split_once("```row\n")
        .unwrap()
        .1
        .lines()
        .next()
        .unwrap();
    let snapshot = format!(
        r#"{{"cursor":"c1","epoch":"e1","part":0,"parts":1,"rows":[{{"id":"t1","rev":5,"row":{example},"table":"task"}}],"t":"snapshot"}}"#
    );
    let HostFrame::Snapshot { mut rows, .. } = decode_host(snapshot).unwrap() else {
        unreachable!()
    };
    let mut row = rows.pop().unwrap();
    row.id = id.into();
    row.row.insert("id".into(), id.into());
    row.row.insert("phase".into(), phase.into());
    row.row
        .insert("branch".into(), "smithers/private-branch".into());
    row.row
        .insert("text".into(), "private prompt with source code".into());
    row.row
        .insert("note".into(), "[[private]] private note".into());
    row
}

#[test]
fn only_fixed_phrases_and_item_counts_leave_the_page() {
    let phases = [
        ("starting", "This task is starting."),
        ("working", "This task is in progress."),
        (
            "checking",
            "Checking the changes. One required check passed.",
        ),
        (
            "review",
            "This task needs review. One required check passed.",
        ),
        (
            "deciding",
            "This task needs your decision. One required check passed.",
        ),
        ("applying", "Creating a local branch."),
        ("applied", "A local branch was created."),
        ("stopping", "This task is stopping."),
        ("stopped", "This task has stopped."),
        ("failed", "This task failed."),
        ("unknown", "The outcome of this task is unknown."),
    ];
    let model = live(phases.iter().map(|(phase, _)| task(phase, phase)).collect());
    for (phase, expected) in phases {
        assert_eq!(Summary::read(&model, Some(phase)).words(), expected);
    }
    assert_eq!(
        Summary::read(&model, None).words(),
        "4 tasks need your attention. 5 tasks are in progress."
    );
    assert_eq!(
        Summary::read(&model, Some("unknown-id")).words(),
        "This task is no longer listed."
    );
    assert_eq!(Summary::read(&live(vec![]), None).words(), "No tasks yet.");
}

#[test]
fn statuses_respect_check_verdicts_and_hide_obsolete_rows() {
    let mut changed = task("changed", "review");
    changed.row.get_mut("proofs").unwrap()[0]["verdict"] = "consistent".into();
    let mut failed = task("failed", "review");
    failed.row.get_mut("proofs").unwrap()[0]["verdict"] = "failed".into();
    let mut model = live(vec![changed, failed]);
    assert_eq!(
        Summary::read(&model, Some("changed")).words(),
        "This task needs review. A check definition changed."
    );
    assert_eq!(
        Summary::read(&model, Some("failed")).words(),
        "This task needs review. One required check failed."
    );
    model
        .apply(HostFrame::Resync {
            reason: "private reason".into(),
        })
        .unwrap();
    assert_eq!(Summary::read(&model, None), Summary::Stale);
    model.disconnect();
    assert_eq!(Summary::read(&model, Some("failed")), Summary::Offline);
    model.apply(welcome()).unwrap();
    assert_eq!(Summary::read(&model, None), Summary::Syncing);
    assert_eq!(model.tasks().len(), 2);
}

#[derive(Debug, PartialEq, Eq)]
enum Action {
    Read(u64, String),
    Silence,
    Listen(u64),
    StopListening,
}

struct Fake {
    model: Model,
    available: bool,
    fail: bool,
    actions: Vec<Action>,
}

impl Port for Fake {
    type Ticket = u64;
    fn model(&self) -> &Model {
        &self.model
    }
    fn send(&mut self, _: Command<'_>) -> Result<u64, String> {
        panic!("speech never sends commands")
    }
    fn read_text(&mut self, _: &str) -> Result<u64, String> {
        Ok(1)
    }
    fn reconnect(&mut self) -> Result<(), String> {
        panic!("speech never reconnects")
    }
    fn restore(&self, _: Option<&str>) -> Option<Draft> {
        None
    }
    fn save(&mut self, _: Option<&str>, _: &Draft, _: u64) -> Result<(), String> {
        Ok(())
    }
    fn microphone(&self) -> Microphone {
        Microphone::Ready
    }
    fn request_permission(&mut self) -> Result<(), String> {
        panic!("speech needs no microphone")
    }
    fn start_listening(&mut self, id: u64) -> Result<(), String> {
        self.actions.push(Action::Listen(id));
        Ok(())
    }
    fn stop_listening(&mut self, _: u64) {
        self.actions.push(Action::StopListening)
    }
    fn can_speak(&self) -> bool {
        self.available
    }
    fn speak(&mut self, id: u64, text: &str) -> Result<(), String> {
        self.actions.push(Action::Read(id, text.into()));
        if self.fail {
            Err("private process details".into())
        } else {
            Ok(())
        }
    }
    fn silence(&mut self) {
        self.actions.push(Action::Silence)
    }
}

struct Fixture {
    page: Entity<WorkingPage<Fake>>,
    port: Rc<RefCell<Fake>>,
}

impl Fixture {
    fn mount(cx: &mut TestAppContext, model: Model) -> (Self, &mut VisualTestContext) {
        let port = Rc::new(RefCell::new(Fake {
            model,
            available: true,
            fail: false,
            actions: vec![],
        }));
        let (page, cx) = cx.add_window_view(|w, cx| WorkingPage::new(port.clone(), w, cx));
        cx.simulate_accessibility_activation();
        cx.update(|w, _| w.activate_window());
        cx.run_until_parked();
        (Self { page, port }, cx)
    }

    fn event(&self, cx: &mut VisualTestContext, event: Event<u64>) {
        self.page.update_in(cx, |p, w, cx| p.observe(event, w, cx));
        cx.run_until_parked();
    }

    fn playing(&self, cx: &mut VisualTestContext) -> Option<u64> {
        self.page
            .update(cx, |p, _| p.reading.as_ref().map(|r| r.id))
    }
}

fn down(cx: &mut VisualTestContext, key: &'static str, repeat: bool) {
    cx.simulate_event(KeyDownEvent {
        keystroke: Keystroke::parse(key).unwrap(),
        is_held: repeat,
        prefer_character_input: false,
    });
}

fn press(cx: &mut VisualTestContext, key: &'static str) {
    down(cx, key, false);
    cx.simulate_event(KeyUpEvent {
        keystroke: Keystroke::parse(key).unwrap(),
    });
}

fn accessible(cx: &mut VisualTestContext) -> String {
    cx.update(|w, _| w.refresh());
    cx.run_until_parked();
    cx.update(|w, _| w.debug_a11y_tree_json()).unwrap()
}

#[gpui::test]
fn toggle_is_explicit_and_late_completions_are_inert(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    f.event(cx, Event::Updated);
    assert!(accessible(cx).contains("Read status"));
    down(cx, "shift-f8", true);
    assert!(f.port.borrow().actions.is_empty());
    press(cx, "shift-f8");
    let first = f.playing(cx).unwrap();
    assert_eq!(
        f.port.borrow().actions,
        [Action::Read(
            first,
            "Offline. Current status is unavailable.".into()
        )]
    );
    assert!(accessible(cx).contains("Stop speaking"));
    down(cx, "shift-f8", true);
    assert_eq!(f.playing(cx), Some(first));
    press(cx, "shift-f8");
    assert!(f.playing(cx).is_none());
    assert_eq!(f.port.borrow().actions.last(), Some(&Action::Silence));
    press(cx, "shift-f8");
    let second = f.playing(cx).unwrap();
    assert_ne!(first, second);
    f.event(
        cx,
        Event::Spoken {
            id: first,
            result: Err("private error".into()),
        },
    );
    assert_eq!(f.playing(cx), Some(second));
    f.event(
        cx,
        Event::Spoken {
            id: second,
            result: Ok(()),
        },
    );
    assert!(f.playing(cx).is_none());
    assert!(f.page.update(cx, |p, _| p.notice.is_none()));
    assert_eq!(f.port.borrow().actions.len(), 3);
}

#[gpui::test]
fn read_and_stop_are_keyboard_controls_and_esc_or_pointer_interrupts(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![]));
    f.page
        .update_in(cx, |p, w, cx| w.focus(&p.speaker_focus, cx));
    cx.run_until_parked();
    press(cx, "enter");
    assert!(f.playing(cx).is_some());
    press(cx, "enter");
    assert!(f.playing(cx).is_none());
    press(cx, "shift-f8");
    press(cx, "escape");
    assert!(f.playing(cx).is_none());
    press(cx, "shift-f8");
    cx.simulate_click(point(px(4.), px(360.)), Default::default());
    assert!(f.playing(cx).is_none());
    assert_eq!(f.port.borrow().actions.len(), 6);
}

#[gpui::test]
fn playback_finishes_before_capture_and_cannot_overlap_it(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![]));
    press(cx, "shift-f8");
    let first = f.playing(cx).unwrap();
    down(cx, "f8", false);
    let mic = f
        .page
        .update(cx, |page, _| page.recording.as_ref().unwrap().id);
    assert_eq!(
        f.port.borrow().actions,
        [
            Action::Read(first, "No tasks yet.".into()),
            Action::Silence,
            Action::Listen(mic)
        ]
    );
    down(cx, "shift-f8", false);
    assert!(f.playing(cx).is_none());
    f.event(
        cx,
        Event::Spoken {
            id: first,
            result: Ok(()),
        },
    );
    cx.simulate_event(KeyUpEvent {
        keystroke: Keystroke::parse("f8").unwrap(),
    });
    press(cx, "shift-f8");
    assert!(f.playing(cx).is_none());
    assert_eq!(f.port.borrow().actions.len(), 4);
    f.event(
        cx,
        Event::Speech {
            id: mic,
            event: Speech::Final(String::new()),
        },
    );
    press(cx, "shift-f8");
    assert!(f.playing(cx).is_some());
}

#[gpui::test]
fn task_navigation_and_stale_data_cancel_without_rereading(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![task("t1", "working"), task("t2", "review")]));
    press(cx, "shift-f8");
    let id = f.playing(cx).unwrap();
    assert_eq!(
        f.port.borrow().actions,
        [Action::Read(
            id,
            "One task needs your attention. One task is in progress.".into()
        )]
    );
    f.event(cx, Event::Updated);
    assert_eq!(f.playing(cx), Some(id));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("t1".into()), w, cx));
    assert!(f.playing(cx).is_none());
    press(cx, "shift-f8");
    let id = f.playing(cx).unwrap();
    assert_eq!(
        f.port.borrow().actions.last(),
        Some(&Action::Read(id, "This task is in progress.".into()))
    );
    f.port.borrow_mut().model.disconnect();
    f.event(cx, Event::Updated);
    assert!(f.playing(cx).is_none());
    assert_eq!(f.port.borrow().actions.len(), 4);
}

#[gpui::test]
fn failures_are_private_and_loss_of_capability_silences(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![]));
    f.port.borrow_mut().fail = true;
    press(cx, "shift-f8");
    assert!(f.playing(cx).is_none());
    assert!(!accessible(cx).contains("private process details"));
    f.port.borrow_mut().fail = false;
    press(cx, "shift-f8");
    let id = f.playing(cx).unwrap();
    f.event(
        cx,
        Event::Spoken {
            id,
            result: Err("private error".into()),
        },
    );
    assert!(f.playing(cx).is_none());
    assert!(!accessible(cx).contains("private error"));
    press(cx, "shift-f8");
    f.port.borrow_mut().available = false;
    f.event(cx, Event::Updated);
    assert_eq!(f.port.borrow().actions.last(), Some(&Action::Silence));
    assert!(!accessible(cx).contains("Read status"));
    press(cx, "shift-f8");
    assert_eq!(f.port.borrow().actions.len(), 4);
}

#[gpui::test]
fn closing_the_page_stops_playback(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![]));
    press(cx, "shift-f8");
    assert!(f.playing(cx).is_some());
    drop(f.page);
    cx.update(|w, _| w.remove_window());
    cx.run_until_parked();
    assert_eq!(f.port.borrow().actions.last(), Some(&Action::Silence));
}
