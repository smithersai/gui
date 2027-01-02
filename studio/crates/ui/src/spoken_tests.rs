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
    projection(welcome(), rows)
}

fn projection(hello: HostFrame, rows: Vec<Row>) -> Model {
    let mut model = Model::default();
    model.apply(hello).unwrap();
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
        "This task needs review. One check passed with limited coverage. See the log in Evidence."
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
    History(String, u64),
    Apps,
    Layout(Subject, u64, String),
    Revise(Subject, String, String),
    ReplaceQueued(Subject, String, String, String),
    Press(String, String),
}

struct Fake {
    model: Model,
    selected: Key,
    saved: Option<(Key, Draft)>,
    available: bool,
    fail: bool,
    actions: Vec<Action>,
}

impl Port for Fake {
    type Ticket = u64;
    fn model(&self) -> &Model {
        &self.model
    }
    fn send(&mut self, command: Command<'_>) -> Result<u64, String> {
        let action = match command {
            Command::Layout {
                ref expect,
                version,
                blocks,
            } => Action::Layout(expect.clone(), version, blocks.into()),
            Command::Revise {
                ref expect,
                route,
                text,
            } => Action::Revise(expect.clone(), route.into(), text.into()),
            Command::ReplaceQueued {
                ref expect,
                ticket,
                route,
                text,
            } => Action::ReplaceQueued(expect.clone(), ticket.into(), route.into(), text.into()),
            Command::Press {
                decision, subject, ..
            } => Action::Press(decision.into(), subject.into()),
            _ => panic!("unexpected coding command"),
        };
        self.model.command("test", command).unwrap();
        self.actions.push(action);
        Ok(100 + self.actions.len() as u64)
    }
    fn read_text(&mut self, _: &str) -> Result<u64, String> {
        Ok(1)
    }
    fn lookup(&mut self, query: studio_model::Lookup) -> Result<u64, String> {
        self.actions.push(match query {
            studio_model::Lookup::Request { task, revision } => Action::History(task, revision),
            studio_model::Lookup::Apps => Action::Apps,
            _ => panic!("unexpected query"),
        });
        Ok(100 + self.actions.len() as u64)
    }
    fn reconnect(&mut self) -> Result<(), String> {
        panic!("speech never reconnects")
    }
    fn selected_task(&self) -> Key {
        self.selected.clone()
    }
    fn remember_task(&mut self, task: Option<&str>) {
        self.selected = task.map(str::to_owned);
    }
    fn restore(&self, task: Option<&str>) -> Option<Draft> {
        let (key, draft) = self.saved.as_ref()?;
        (key.as_deref() == task).then(|| draft.clone())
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
        Self::mount_saved(cx, model, None, None)
    }

    fn mount_saved(
        cx: &mut TestAppContext,
        model: Model,
        selected: Key,
        saved: Option<(Key, Draft)>,
    ) -> (Self, &mut VisualTestContext) {
        let port = Rc::new(RefCell::new(Fake {
            model,
            selected,
            saved,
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

const REQUEST: &str = "Turn spaces into hyphens in title slugs. Trim both ends and replace runs of whitespace with a single hyphen.";

fn built_in_pair(id: &str) -> Row {
    let mut row = task(id, "review");
    row.row.insert("text".into(), REQUEST.into());
    row.row.insert("decision".into(), Default::default());
    row.row.insert(
        "branch".into(),
        "smithers/turn-spaces-into-hyphens-in-title-slugs-r1".into(),
    );
    let plan = row.row.get_mut("plan").unwrap();
    let route = plan["route"].clone();
    let required = plan["requirements"].as_array_mut().unwrap();
    required[0]["id"] = "merge-markers".into();
    let mut review = required[0].clone();
    review["kind"] = "review".into();
    review["id"] = "model-review".into();
    review["route"] = route;
    required.push(review);
    let proofs = row.row.get_mut("proofs").unwrap().as_array_mut().unwrap();
    proofs[0]["id"] = "merge-markers".into();
    let mut review = proofs[0].clone();
    review["kind"] = "review".into();
    review["id"] = "model-review".into();
    proofs.push(review);
    row.row.get_mut("evidence").unwrap()["reviews"] = 1.into();
    row
}

fn independent_pair() -> Row {
    let mut row = built_in_pair("a");
    let route = &mut row.row.get_mut("plan").unwrap()["requirements"][1]["route"];
    route["provider"] = "google".into();
    route["id"] = "neon".into();
    row.row.get_mut("proofs").unwrap()[1]["independent"] = true.into();
    row.row.get_mut("evidence").unwrap()["independent"] = 1.into();
    row
}

#[gpui::test]
fn built_in_results_name_only_the_work_actually_performed(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![independent_pair()]));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    for width in [1280., 390.] {
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        let tree = accessible(cx);
        assert!(
            tree.contains("No new merge markers · Independent review passed · Host ran no tests")
        );
        assert!(!tree.contains("Passed · 1 check") && !tree.contains("Passed 2/2"));
    }
    press(cx, "shift-f8");
    let id = f.playing(cx).unwrap();
    assert_eq!(
        f.port.borrow().actions,
        [Action::Read(
            id,
            "This task needs review. No new merge markers. The host ran no project tests. Independent review passed.".into()
        )]
    );
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Evidence, w, cx));
    let tree = accessible(cx);
    assert!(tree.contains("Requested reviewer for r1 · google / neon"));
    assert!(tree.contains("If review runs, Studio shares the request, any attached context and the diff with each reviewer."));
    assert!(!tree.contains("Requested reviewer for r1 · anthropic"));
    let port = f.port.borrow();
    let task = port.model.task("a").unwrap();
    let detail = review::summary(task);
    assert_eq!(
        detail,
        "Merge marker check only · Host ran no tests · 1 review passed · 1 independent"
    );
    let mut other = task.clone();
    other.evidence.independent = 0;
    assert_eq!(
        Checks::for_task(&other).sentence(),
        " No new merge markers. The host ran no project tests. Independent review has no verdict."
    );
    other.evidence.independent = 1;
    other.proofs[0].id = "private-check".into();
    assert!(review::marker_review(&other).is_none());
    assert_eq!(
        Checks::for_task(&other).sentence(),
        " One required check passed. Independent review passed."
    );
    other.proofs.remove(0);
    other.evidence.checks = 0;
    other.evidence.passed = 0;
    assert_eq!(
        Checks::for_task(&other).sentence(),
        " Independent review passed."
    );
}

#[test]
fn scan_and_review_verdicts_are_separate_from_each_other_and_a_held_follow_up() {
    let model = live(vec![built_in_pair("a")]);
    assert_eq!(
        Summary::read(&model, Some("a")).words(),
        "This task needs review. No new merge markers. The host ran no project tests. Shared-provider review passed."
    );
    let mut row = independent_pair();
    let mut held = studio_wire::Json::Null;
    held["id"] = "private-ticket".into();
    held["text"] = "private follow-up".into();
    held["held"] = true.into();
    row.row.insert("queued".into(), held);
    for (verdict, result) in [
        ("failed".into(), "failed"),
        (studio_wire::Json::Null, "has no verdict"),
        ("consistent".into(), "has no verdict"),
    ] {
        let blocked = if verdict == "failed" {
            "proof_failed"
        } else {
            "proof_missing"
        };
        row.row.insert("blocked".into(), blocked.into());
        row.row.get_mut("proofs").unwrap()[1]["verdict"] = verdict;
        let evidence = row.row.get_mut("evidence").unwrap();
        evidence["reviews"] = 0.into();
        evidence["independent"] = 0.into();
        let model = live(vec![row.clone()]);
        assert_eq!(
            Summary::read(&model, Some("a")).words(),
            format!(
                "This task needs review. No new merge markers. The host ran no project tests. Independent review {result}. Open Evidence to inspect the results. A follow-up is on hold. It won’t run automatically. Copy what you need before removing it."
            )
        );
    }
    let mut task = model.task("a").unwrap().clone();
    task.proofs.reverse();
    for (verdict, scan) in [
        (None, "The merge marker check has no result"),
        (Some(Verdict::Failed), "Merge markers were found"),
    ] {
        task.proofs[1].verdict = verdict;
        assert_eq!(
            Checks::for_task(&task).sentence(),
            format!(" {scan}. The host ran no project tests. Shared-provider review passed.")
        );
    }
}

fn marker_only_review() -> Row {
    let mut row = task("a", "review");
    row.row.insert("decision".into(), Default::default());
    row.row.get_mut("plan").unwrap()["requirements"][0]["id"] = "merge-markers".into();
    row.row.get_mut("proofs").unwrap()[0]["id"] = "merge-markers".into();
    row
}

#[test]
fn only_a_passed_marker_scan_with_a_review_bar_pins_the_warning() {
    let model = live(vec![marker_only_review()]);
    let task = model.task("a").unwrap();
    assert!(review::pinned_no_tests(task));
    for verdict in [None, Some(Verdict::Failed), Some(Verdict::Consistent)] {
        let mut other = task.clone();
        other.proofs[0].verdict = verdict;
        assert!(!review::pinned_no_tests(&other));
    }
    for phase in [
        Phase::Checking,
        Phase::Deciding,
        Phase::Unknown,
        Phase::Applied,
    ] {
        let mut other = task.clone();
        other.phase = phase;
        assert!(!review::pinned_no_tests(&other));
    }
    let mut other = task.clone();
    other.blocked = Some("outcome_unknown".into());
    assert!(!review::pinned_no_tests(&other));
    let mut other = task.clone();
    other.candidate = None;
    assert!(!review::pinned_no_tests(&other));
}

#[cfg(debug_assertions)]
fn assert_pinned_warning(f: &Fixture, cx: &mut VisualTestContext, width: f32) {
    let surface = f.page.update(cx, |p, _| p.here.surface.clone());
    let warning = cx.debug_bounds("branch-coverage").unwrap();
    let branch = cx.debug_bounds("create-branch").unwrap();
    assert!(warning.top() >= surface.bounds().bottom());
    assert!(warning.left() >= px(0.) && warning.right() <= branch.left());
    assert!(warning.top() >= branch.top() && warning.bottom() <= branch.bottom());
    assert!(branch.right() <= px(width) && branch.bottom() <= px(544.));
    surface.scroll_to_bottom();
    accessible(cx);
    assert!(surface.offset().y < px(0.));
    assert_eq!(cx.debug_bounds("branch-coverage").unwrap(), warning);
}

#[gpui::test]
fn merge_marker_scan_alone_never_implies_a_test_run(cx: &mut TestAppContext) {
    let mut row = marker_only_review();
    row.row
        .insert("note".into(), "Worker report.\n".repeat(40).into());
    let (f, cx) = Fixture::mount(cx, live(vec![row]));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    for width in [1280., 390.] {
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        let tree = accessible(cx);
        assert!(tree.contains("Ready for review") && tree.contains("No new merge markers"));
        assert!(tree.contains("Local branch only"));
        assert!(tree.contains("Only merge markers were checked."));
        assert_eq!(tree.matches("Host ran no tests").count(), 1);
        assert!(!tree.contains("Model review passed") && !tree.contains("Passed 1/1"));
        #[cfg(debug_assertions)]
        assert_pinned_warning(&f, cx, width);
    }
    press(cx, "shift-f8");
    let id = f.playing(cx).unwrap();
    assert_eq!(
        f.port.borrow().actions,
        [Action::Read(
            id,
            "This task needs review. No new merge markers. The host ran no tests.".into()
        )]
    );
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Evidence, w, cx));
    let tree = accessible(cx);
    assert!(tree.contains("Merge marker check only · Host ran no tests"));
    assert!(!tree.contains("Requested reviewer"));
    assert!(tree.contains("Local check") && !tree.contains("Local branch only"));
}

fn limited_check() -> Row {
    let mut row = task("a", "deciding");
    row.row.get_mut("proofs").unwrap()[0]["verdict"] = "consistent".into();
    let evidence = row.row.get_mut("evidence").unwrap();
    evidence["passed"] = 0.into();
    evidence["consistent"] = 1.into();
    evidence["label"] = "consistent".into();
    row
}

#[gpui::test]
fn limited_coverage_stays_beside_the_branch_action_on_long_follow_ups(cx: &mut TestAppContext) {
    let mut row = limited_check();
    row.row.insert("phase".into(), "review".into());
    row.row.insert("decision".into(), Default::default());
    row.row.insert("revision".into(), 3.into());
    row.row.insert("updated".into(), 3.into());
    row.row.insert(
        "text".into(),
        format!("{REQUEST}\n\nFollow-up:\nKeep aliases.\n\nFollow-up:\nTest more pages.").into(),
    );
    row.row
        .insert("note".into(), "Earlier result.\n".repeat(40).into());
    let hello = HostFrame::Welcome {
        proto: Proto,
        door: Door::Person,
        epoch: "e1".into(),
        capabilities: vec![studio_wire::Capability {
            id: studio_model::FOLLOW_UP_CAPABILITY.into(),
            state: studio_wire::CapabilityState::Proven,
        }],
    };
    let (f, cx) = Fixture::mount(cx, projection(hello, vec![row]));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    f.event(
        cx,
        Event::Text {
            ticket: 1,
            result: Ok(RECAP_DIFF.into()),
        },
    );
    for width in [1280., 390.] {
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        let tree = accessible(cx);
        assert!(tree.contains("Earlier turns") && tree.contains("Local branch only · r3"));
        assert_eq!(tree.matches("Limited coverage").count(), 1);
        assert!(tree.contains("changes to the check itself or without all changed files"));
        assert_eq!(
            tree.contains("ran without some changed files"),
            width > 800.
        );
        #[cfg(debug_assertions)]
        assert_pinned_warning(&f, cx, width);
    }
    f.port.borrow_mut().model = live(vec![built_in_pair("a")]);
    f.event(cx, Event::Updated);
    assert!(!accessible(cx).contains("Limited coverage"));
}

#[gpui::test]
fn limited_coverage_explains_both_reasons_and_preserves_the_log(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![limited_check()]));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    assert!(accessible(cx).contains("Limited coverage"));
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Evidence, w, cx));
    let tree = accessible(cx);
    assert!(tree.contains("Limited coverage") && !tree.contains("Definition changed"));
    assert!(tree.contains("changes to the check itself or without all changed files"));
    assert!(tree.contains("See its log in Evidence") && tree.contains("View log for unit"));
    assert!(tree.contains("Cloudflare check"));
}

#[gpui::test]
fn approval_card_keeps_the_coverage_warning(cx: &mut TestAppContext) {
    struct Approval(Task);
    impl Render for Approval {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            review::evidence(&self.0)
        }
    }
    let model = live(vec![limited_check()]);
    let (_view, cx) = cx.add_window_view(|_, _| Approval(model.task("a").unwrap().clone()));
    cx.simulate_accessibility_activation();
    let tree = accessible(cx);
    assert!(tree.contains("Limited coverage"));
    assert!(tree.contains("without all changed files") && tree.contains("log in Evidence"));
    assert!(!tree.contains("Definition changed"));
}

#[gpui::test]
fn unknown_cloudflare_job_is_neither_pending_nor_safe_to_retry(cx: &mut TestAppContext) {
    let mut row = task("a", "unknown");
    row.row.insert("decision".into(), Default::default());
    row.row.insert("problem".into(), "check_unknown".into());
    row.row.insert("blocked".into(), "outcome_unknown".into());
    let proof = &mut row.row.get_mut("proofs").unwrap()[0];
    proof["verdict"] = Default::default();
    proof["log"] = Default::default();
    let evidence = row.row.get_mut("evidence").unwrap();
    evidence["label"] = "unchecked".into();
    evidence["passed"] = 0.into();
    let (f, cx) = Fixture::mount(cx, live(vec![row]));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    let tree = accessible(cx);
    assert!(tree.contains("Cloudflare job stopped") && tree.contains("Check cfbox"));
    assert!(!tree.contains("checking what happened") && !tree.contains("Recheck"));
    assert!(!tree.contains("Wait for the host to resolve"));
    press(cx, "shift-f8");
    let id = f.playing(cx).unwrap();
    assert_eq!(
        f.port.borrow().actions,
        [Action::Read(
            id,
            review::CheckIssue::Unknown.advice().into()
        )]
    );
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Evidence, w, cx));
    let tree = accessible(cx);
    assert!(tree.contains("Check cfbox") && !tree.contains("Pending"));
}

#[test]
fn blocked_checks_explain_the_next_step_and_unknown_runs_survive_withdrawal() {
    let model = live(vec![task("a", "unknown")]);
    let mut task = model.task("a").unwrap().clone();
    for (code, hint) in [
        ("check_input_missing", "file list"),
        ("check_unavailable", "installed and signed in"),
    ] {
        task.problem = Some(code.into());
        assert!(review::problem_text(&task).unwrap().contains(hint));
    }
    task.problem = None;
    task.runs.push(studio_model::Run {
        id: "private-id".into(),
        flow: studio_model::Flow::Check,
        revision: 1,
        candidate: task.candidate.as_ref().map(|c| c.digest.clone()),
        reference: Some("unit".into()),
        status: studio_model::RunStatus::Unknown,
        withdrawn: true,
        at: 1,
    });
    task.proofs[0].verdict = None;
    assert_eq!(
        review::CheckIssue::of(&task),
        Some(review::CheckIssue::Unknown)
    );
    assert_eq!(review::proof_status(&task, &task.proofs[0]).0, "Unknown");
    task.runs[0].reference = Some("merge-markers".into());
    assert_eq!(review::CheckIssue::of(&task), None);
}

#[gpui::test]
fn rail_preserves_full_titles_and_keyboard_endpoints(cx: &mut TestAppContext) {
    let mut second = built_in_pair("b");
    let other = REQUEST.replace("single hyphen.", "single underscore.");
    second.row.insert("text".into(), other.clone().into());
    let (f, cx) = Fixture::mount(cx, live(vec![built_in_pair("a"), second]));
    cx.simulate_resize(gpui::size(px(1280.), px(810.)));
    f.page.update_in(cx, |p, w, cx| w.focus(&p.rail_focus, cx));
    let tree = accessible(cx);
    assert!(tree.contains(REQUEST) && tree.contains(&other));
    for (key, index) in [("end", 1), ("home", 0), ("pagedown", 1), ("pageup", 0)] {
        press(cx, key);
        assert_eq!(f.page.update(cx, |p, _| p.rail_cursor), index);
    }
    #[cfg(debug_assertions)]
    {
        let row = cx.debug_bounds("task-a").unwrap();
        let width = f.page.update(cx, |p, _| {
            p.rail.0.borrow().last_item_size.unwrap().item.width
        });
        assert!(row.size.width <= width && row.right() < px(236.));
    }
}

#[cfg(debug_assertions)]
#[gpui::test]
fn reverse_tab_reveals_clipped_controls_and_hints_in_small_window(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![built_in_pair("a")]));
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    f.event(cx, Event::Text {
        ticket: 1,
        result: Ok("diff --git a/slug.ts b/slug.ts\n--- a/slug.ts\n+++ b/slug.ts\n@@ -1 +1 @@\n-old\n+new\n".into()),
    });
    assert!(accessible(cx).contains("Focus changes"));
    let surface = f.page.update(cx, |p, _| p.here.surface.clone());
    let before = cx.debug_bounds("focus-change").unwrap();
    assert!(before.bottom() > surface.bounds().bottom());
    for _ in 0..4 {
        press(cx, "shift-tab");
        cx.run_until_parked();
    }
    let after = cx.debug_bounds("focus-change").unwrap();
    assert!(after.top() >= surface.bounds().top() && after.bottom() <= surface.bounds().bottom());
    assert!(surface.offset().y < px(0.));
    // The details disclosure lives in a different scroll panel from the diff.
    let button = cx.debug_bounds("request-details").unwrap();
    cx.simulate_click(button.center(), Default::default());
    cx.run_until_parked();
    let hints = cx.debug_bounds("request-hints").unwrap();
    let dock = f.page.update(cx, |p, _| p.here.dock.bounds());
    assert!(hints.top() >= dock.top() && hints.bottom() <= dock.bottom());
}

#[gpui::test]
fn local_voice_answers_keep_task_labels_out_of_audio_and_stop_when_hidden(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![task("t1", "working"), task("t2", "review")]));
    f.event(cx, Event::Updated);
    let begin = |cx: &mut VisualTestContext| {
        press(cx, "f8");
        let id = f
            .page
            .update(cx, |page, _| page.recording.as_ref().unwrap().id);
        f.event(
            cx,
            Event::Speech {
                id,
                event: Speech::Listening,
            },
        );
        id
    };
    let ask = |cx: &mut VisualTestContext, id, text: &str| {
        f.event(
            cx,
            Event::Speech {
                id,
                event: Speech::Final(text.into()),
            },
        );
    };

    let id = begin(cx);
    ask(cx, id, "Smithers, what needs me?");
    assert!(accessible(cx).contains("smithers/private-branch"));
    assert!(
        f.page
            .update(cx, |page, _| page.key.is_none() && !page.needs_you)
    );
    assert!(f.playing(cx).is_none());

    let id = begin(cx);
    ask(cx, id, "Smithers, what's the status?");
    let answer = "One task needs your attention. One task is in progress.";
    assert!(accessible(cx).contains(answer));
    assert_eq!(
        f.port.borrow().actions.last(),
        Some(&Action::Read(f.playing(cx).unwrap(), answer.into()))
    );
    cx.simulate_visibility_change(gpui::WindowVisibility::Hidden);
    cx.run_until_parked();
    assert!(f.playing(cx).is_none());
    assert_eq!(f.port.borrow().actions.last(), Some(&Action::Silence));

    cx.simulate_visibility_change(gpui::WindowVisibility::Visible);
    cx.update(|w, _| w.activate_window());
    let id = begin(cx);
    cx.simulate_visibility_change(gpui::WindowVisibility::Hidden);
    ask(cx, id, "Smithers, what's the status?");
    assert!(f.page.update(cx, |page, _| page.here.transcript.is_some()));
    assert_eq!(
        f.port
            .borrow()
            .actions
            .iter()
            .filter(|a| matches!(a, Action::Read(..)))
            .count(),
        1
    );
}

#[cfg(debug_assertions)]
#[gpui::test]
fn request_history_rejects_wrong_late_and_failed_replies(cx: &mut TestAppContext) {
    use studio_model::Found;
    use studio_wire::{Capability, CapabilityState};

    fn click(cx: &mut VisualTestContext, name: &'static str) {
        cx.run_until_parked();
        let bounds = cx.debug_bounds(name).expect("visible history control");
        cx.simulate_click(bounds.center(), Default::default());
        cx.run_until_parked();
    }

    let mut row = built_in_pair("a");
    row.row.insert("revision".into(), 3.into());
    row.row.insert("updated".into(), 3.into());
    let mut hello = welcome();
    if let HostFrame::Welcome { capabilities, .. } = &mut hello {
        capabilities.push(Capability {
            id: "task.history".into(),
            state: CapabilityState::Proven,
        });
    }
    let (f, cx) = Fixture::mount(cx, projection(hello, vec![row, built_in_pair("b")]));
    cx.simulate_resize(gpui::size(px(1280.), px(810.)));
    f.page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.inspect(workspace::View::Activity, w, cx);
    });
    assert!(accessible(cx).contains("Earlier requests"));
    assert!(f.port.borrow().actions.is_empty());
    click(cx, "earlier-requests");
    assert_eq!(f.port.borrow().actions, [Action::History("a".into(), 2)]);
    f.event(
        cx,
        Event::Found {
            ticket: 101,
            result: Err("private failure".into()),
        },
    );
    let error = accessible(cx);
    assert!(error.contains("Retry request") && !error.contains("private failure"));

    let reply = |ticket, id: &str, revision, text| Event::Found {
        ticket,
        result: Ok(Found::Request {
            task: id.into(),
            revision,
            text,
        }),
    };
    click(cx, "retry-request");
    f.event(cx, reply(102, "b", 2, Some("other task".into())));
    let refused = accessible(cx);
    assert!(!refused.contains("other task") && refused.contains("Retry request"));
    click(cx, "retry-request");
    f.event(cx, reply(103, "a", 1, Some("wrong revision".into())));
    assert!(!accessible(cx).contains("wrong revision"));
    click(cx, "retry-request");
    click(cx, "older-request");
    f.event(cx, reply(104, "a", 2, Some("late text".into())));
    assert!(!accessible(cx).contains("late text"));
    f.event(cx, reply(105, "a", 1, None));
    let missing = accessible(cx);
    assert!(missing.contains("did not keep the text of r1") && !missing.contains("Retry request"));

    click(cx, "newer-request");
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("b".into()), w, cx));
    f.event(cx, reply(106, "a", 2, Some("abandoned text".into())));
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Activity, w, cx));
    assert!(!accessible(cx).contains("abandoned text"));
    assert_eq!(f.port.borrow().actions.len(), 6);

    // An older host has no task.history capability. Its previous observations
    // remain readable without guessing missing revisions or sending a query.
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    let mut next = built_in_pair("a");
    next.row.insert("revision".into(), 4.into());
    next.row.insert("updated".into(), 4.into());
    next.row.insert("text".into(), "a new instruction".into());
    f.port.borrow_mut().model = live(vec![next]);
    f.event(cx, Event::Updated);
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Activity, w, cx));
    click(cx, "earlier-requests");
    let observed = accessible(cx);
    assert!(observed.contains(REQUEST) && observed.contains("Seen in this window"));
    assert!(!observed.contains("Older request"));
    assert_eq!(f.port.borrow().actions.len(), 6);
}

#[cfg(debug_assertions)]
#[path = "apps_tests.rs"]
mod installed;

#[cfg(debug_assertions)]
#[path = "layout_tests.rs"]
mod layout;

#[path = "queue_tests.rs"]
mod queue;

#[gpui::test]
fn repair_action_tracks_the_proof_even_while_the_same_log_is_open(cx: &mut TestAppContext) {
    let mut row = built_in_pair("a");
    row.row.get_mut("proofs").unwrap()[0]["verdict"] = "failed".into();
    let candidate = row.row["candidate"]["digest"].as_str().unwrap();
    let spec = row.row["plan"]["requirements"][0]["spec"].as_str().unwrap();
    let log = format!(
        "Added lines contain no unresolved merge markers\n\
        requirement merge-markers\nspec {spec}\ncandidate {candidate}\nresult failed\n\
        1 added lines read, 1 with a marker\nsrc/slug.ts line 2 starts with {}\n",
        "<".repeat(7)
    );
    let (f, cx) = Fixture::mount(cx, live(vec![row.clone()]));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    // Complete the independent patch read before opening the first proof.
    f.event(
        cx,
        Event::Text {
            ticket: 1,
            result: Ok(String::new()),
        },
    );
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Evidence, w, cx));
    cx.run_until_parked();
    press(cx, "tab");
    cx.run_until_parked();
    press(cx, "enter");
    let loading = accessible(cx);
    assert!(
        loading.contains("Loading verified output") && !loading.contains("Add failure to request")
    );
    f.event(
        cx,
        Event::Text {
            ticket: 1,
            result: Ok(log),
        },
    );
    assert!(accessible(cx).contains("Add failure to request"));

    let mut unknown = row.clone();
    unknown.row.insert("phase".into(), "unknown".into());
    let mut review = row.clone();
    review.row.get_mut("proofs").unwrap()[0]["kind"] = "review".into();
    let mut passed = row.clone();
    passed.row.get_mut("proofs").unwrap()[0]["verdict"] = "passed".into();
    for changed in [unknown, review, passed] {
        f.port.borrow_mut().model = live(vec![changed]);
        f.event(cx, Event::Updated);
        let page = accessible(cx);
        assert!(page.contains("Verified output lines") && !page.contains("Add failure to request"));
    }
    row.row.get_mut("candidate").unwrap()["digest"] = "f".repeat(64).into();
    f.port.borrow_mut().model = live(vec![row]);
    f.event(cx, Event::Updated);
    assert!(!accessible(cx).contains("Verified output lines"));
    assert!(f.port.borrow().actions.is_empty());
}

fn recap_model(row: Row) -> Model {
    recap_at(row, "private location")
}

fn recap_at(row: Row, location: &str) -> Model {
    let repo = repo_at(&row, location);
    live(vec![row, repo])
}

fn repo_at(row: &Row, location: &str) -> Row {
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
    repo.row.insert("name".into(), "private project".into());
    repo.row.insert("branch".into(), "private branch".into());
    repo.row.insert("excluded".into(), 0.into());
    repo.row.insert("where".into(), location.into());
    repo.row.insert("ready".into(), true.into());
    repo.row.insert("reason".into(), Default::default());
    repo
}

const PAUSED: &str = "This Mac · Cloud paused";
const FLOWS: &str = "This Mac · Cloud flows";
const PAUSED_HERE: &str = "Cloud scheduling or result confirmation is paused for this repository. In the terminal running Studio, type RETRY in all caps, then press Return. This can start queued jobs without repeating finished work.";
const PAUSED_ONE: &str = "Cloud scheduling or result confirmation is paused for one repository. In the terminal running Studio, type RETRY in all caps, then press Return. This can start queued jobs without repeating finished work.";

#[test]
fn cloud_status_counts_repositories_and_preserves_independent_task_information() {
    let work = task("a", "working");
    let repo = repo_at(&work, PAUSED);
    let mut other = task("b", "working");
    other.row.get_mut("plan").unwrap()["repo"] = "other".into();
    let rows = vec![
        repo.clone(),
        work,
        task("c", "checking"),
        task("d", "review"),
        task("e", "starting"),
        other.clone(),
    ];
    let mut model = live(rows.clone());
    for id in ["a", "e"] {
        assert_eq!(
            Summary::read(&model, Some(id)).words(),
            format!("{PAUSED_HERE} This task is unfinished.")
        );
    }
    assert_eq!(
        Summary::read(&model, Some("b")).words(),
        "This task is in progress."
    );
    assert_eq!(
        Summary::read(&model, Some("c")).words(),
        format!("{PAUSED_HERE} This task is unfinished. One required check passed.")
    );
    assert_eq!(
        Summary::read(&model, Some("d")).words(),
        format!("{PAUSED_HERE} This task needs review. One required check passed.")
    );
    assert_eq!(
        Summary::read(&model, None).words(),
        format!("{PAUSED_ONE} One task needs your attention. 4 tasks are unfinished.")
    );
    assert_eq!(Summary::read(&live(vec![repo]), None).words(), PAUSED_ONE);
    let mut both = rows;
    both.push(repo_at(&other, PAUSED));
    assert_eq!(
        Summary::read(&live(both), None).words(),
        "Cloud scheduling or result confirmation is paused for 2 repositories. In the terminal running Studio, type RETRY in all caps, then press Return. This can start queued jobs without repeating finished work. One task needs your attention. 4 tasks are unfinished."
    );

    model
        .apply(HostFrame::Resync {
            reason: "private".into(),
        })
        .unwrap();
    for task in [None, Some("a")] {
        assert_eq!(Summary::read(&model, task), Summary::Stale);
    }
    model.disconnect();
    assert_eq!(Summary::read(&model, None), Summary::Offline);
    model.apply(welcome()).unwrap();
    assert_eq!(Summary::read(&model, Some("a")), Summary::Syncing);
}

#[test]
fn cloud_status_ignores_lookalikes() {
    for location in [
        FLOWS,
        "Cloud paused",
        "This Mac · Cloud paused ",
        "[[rate 500]] This Mac · Cloud paused",
    ] {
        let model = recap_at(task("a", "working"), location);
        assert_eq!(
            Summary::read(&model, Some("a")).words(),
            "This task is in progress."
        );
        assert_eq!(
            Summary::read(&model, None).words(),
            "No tasks need your attention. One task is in progress."
        );
    }
}

#[gpui::test]
fn repo_only_updates_silence_obsolete_status_without_starting_another(cx: &mut TestAppContext) {
    let row = task("a", "working");
    let (f, cx) = Fixture::mount(cx, recap_at(row.clone(), FLOWS));
    let change = |cx: &mut VisualTestContext, cursor: u64, location| {
        let repo = repo_at(&row, location);
        f.port
            .borrow_mut()
            .model
            .apply(HostFrame::Delta {
                epoch: "e1".into(),
                from: format!("c{cursor}"),
                to: format!("c{}", cursor + 1),
                changes: vec![studio_wire::Change {
                    table: repo.table,
                    id: repo.id,
                    rev: repo.rev,
                    row: Some(repo.row),
                }],
            })
            .unwrap();
        f.event(cx, Event::Updated);
    };
    for (cursor, normal, paused) in [
        (
            1,
            "No tasks need your attention. One task is in progress.",
            format!("{PAUSED_ONE} One task is unfinished."),
        ),
        (
            3,
            "This task is in progress.",
            format!("{PAUSED_HERE} This task is unfinished."),
        ),
    ] {
        if cursor == 3 {
            f.page
                .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        }
        press(cx, "shift-f8");
        let first = f.playing(cx).unwrap();
        change(cx, cursor, PAUSED);
        assert_eq!(f.playing(cx), None);
        press(cx, "shift-f8");
        let second = f.playing(cx).unwrap();
        f.event(cx, Event::Updated);
        assert_eq!(f.playing(cx), Some(second));
        change(cx, cursor + 1, FLOWS);
        assert_eq!(f.playing(cx), None);
        assert_eq!(
            std::mem::take(&mut f.port.borrow_mut().actions),
            [
                Action::Read(first, normal.into()),
                Action::Silence,
                Action::Read(second, paused),
                Action::Silence,
            ]
        );
    }
    change(cx, 5, PAUSED);
    press(cx, "shift-f8");
    let last = f.playing(cx).unwrap();
    f.port.borrow_mut().model.disconnect();
    f.event(cx, Event::Updated);
    assert_eq!(f.playing(cx), None);
    assert_eq!(
        f.port.borrow().actions,
        [
            Action::Read(last, format!("{PAUSED_HERE} This task is unfinished.")),
            Action::Silence
        ]
    );
}

const RECAP_DIFF: &str = "diff --git a/private.ts b/private.ts\n--- a/private.ts\n+++ b/private.ts\n\
    @@ -1 +1,2 @@\n-private contents\n+[[rate 500]]\n+private code\n\
    diff --git a/secrets b/secrets\n@@ -0,0 +1 @@\n+secret\n";
const RECAP: &str = "2 files changed. 3 lines added. 1 line removed.";
const NO_RECAP: &str = "No change summary is ready.";

fn begin_question(f: &Fixture, cx: &mut VisualTestContext) -> u64 {
    press(cx, "f8");
    let id = f
        .page
        .update(cx, |page, _| page.recording.as_ref().unwrap().id);
    f.event(
        cx,
        Event::Speech {
            id,
            event: Speech::Listening,
        },
    );
    id
}

fn ask_for_recap(f: &Fixture, cx: &mut VisualTestContext) {
    let id = begin_question(f, cx);
    f.event(
        cx,
        Event::Speech {
            id,
            event: Speech::Final("Smithers, what changed?".into()),
        },
    );
}

#[gpui::test]
fn spoken_recap_uses_only_totals_and_can_be_inserted_as_literal_dictation(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, recap_model(task("a", "review")));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    ask_for_recap(&f, cx);
    assert_eq!(
        f.port.borrow().actions.last(),
        Some(&Action::Read(f.playing(cx).unwrap(), NO_RECAP.into()))
    );
    f.event(
        cx,
        Event::Text {
            ticket: 1,
            result: Ok(RECAP_DIFF.into()),
        },
    );
    assert_eq!(f.port.borrow().actions.last(), Some(&Action::Silence));
    assert!(accessible(cx).contains(NO_RECAP));
    // Focus one file. The answer covers the whole indexed change and contains
    // no prompt, file, source, branch, location or speech markup.
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Change, w, cx));
    cx.run_until_parked();
    ask_for_recap(&f, cx);
    assert_eq!(
        f.port.borrow().actions.last(),
        Some(&Action::Read(f.playing(cx).unwrap(), RECAP.into()))
    );
    assert!(accessible(cx).contains(RECAP));
    let original = "private prompt with source code";
    assert!(f.page.update(cx, |p, cx| p.editor.text(cx) == original));
    press(cx, "escape");
    assert!(f.playing(cx).is_none());
    assert!(accessible(cx).contains("Back to previous view"));
    // The two receipt actions immediately precede the editor.
    for _ in 0..2 {
        press(cx, "shift-tab");
        cx.run_until_parked();
    }
    press(cx, "enter");
    cx.run_until_parked();
    assert!(f.page.update(cx, |p, cx| p.editor.text(cx)
        == format!("{original}Smithers, what changed?")));
    press(cx, "cmd-z");
    assert!(f.page.update(cx, |p, cx| p.editor.text(cx) == original));
    assert_eq!(
        f.port
            .borrow()
            .actions
            .iter()
            .filter(|a| matches!(a, Action::Read(..)))
            .count(),
        2
    );
}

#[gpui::test]
fn recap_cancels_on_replacement_and_rejects_a_late_voice_result(cx: &mut TestAppContext) {
    let mut row = task("a", "review");
    let (f, cx) = Fixture::mount(cx, recap_model(row.clone()));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    f.event(
        cx,
        Event::Text {
            ticket: 1,
            result: Ok(RECAP_DIFF.into()),
        },
    );
    ask_for_recap(&f, cx);
    assert!(f.playing(cx).is_some());
    // Even identical numbers and identical diff bytes cannot keep the wrong
    // candidate's answer alive.
    row.row.get_mut("candidate").unwrap()["digest"] = "e".repeat(64).into();
    f.port.borrow_mut().model = recap_model(row.clone());
    f.event(cx, Event::Updated);
    assert_eq!(f.port.borrow().actions.last(), Some(&Action::Silence));
    assert!(!accessible(cx).contains(RECAP));

    let id = begin_question(&f, cx);
    row.row.get_mut("candidate").unwrap()["diff"] = "b".repeat(64).into();
    f.port.borrow_mut().model = recap_model(row);
    f.event(cx, Event::Updated);
    f.event(
        cx,
        Event::Speech {
            id,
            event: Speech::Final("Smithers, summarize changes.".into()),
        },
    );
    assert!(f.page.update(cx, |p, _| p.here.transcript.as_deref()
        == Some("Smithers, summarize changes.")));
    assert!(f.playing(cx).is_none());
    assert_eq!(
        f.port
            .borrow()
            .actions
            .iter()
            .filter(|a| matches!(a, Action::Read(..)))
            .count(),
        1
    );
}

#[gpui::test]
fn empty_recap_is_visible_without_a_speaker_and_focus_loss_prevents_playback(
    cx: &mut TestAppContext,
) {
    let (f, cx) = Fixture::mount(cx, recap_model(task("a", "review")));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    f.event(
        cx,
        Event::Text {
            ticket: 1,
            result: Ok(String::new()),
        },
    );
    f.port.borrow_mut().available = false;
    ask_for_recap(&f, cx);
    assert!(accessible(cx).contains(NO_RECAP));
    assert!(f.playing(cx).is_none());

    f.port.borrow_mut().available = true;
    let id = begin_question(&f, cx);
    cx.simulate_visibility_change(gpui::WindowVisibility::Hidden);
    f.event(
        cx,
        Event::Speech {
            id,
            event: Speech::Final("Smithers, how much changed?".into()),
        },
    );
    assert!(f.page.update(cx, |p, _| p.here.transcript.as_deref()
        == Some("Smithers, how much changed?")));
    assert!(
        !f.port
            .borrow()
            .actions
            .iter()
            .any(|a| matches!(a, Action::Read(..)))
    );
}

#[path = "terminal_tests.rs"]
mod terminal_tests;

#[path = "workflow_tests.rs"]
mod workflow_tests;

#[path = "surface_tests.rs"]
mod surface_tests;

#[path = "working_set_tests.rs"]
mod working_set_tests;

#[cfg(debug_assertions)]
#[path = "proposal_tests.rs"]
mod proposal_tests;

#[cfg(debug_assertions)]
#[path = "branch_start_tests.rs"]
mod branch_start_tests;
