use super::*;
use gpui::{Entity, TestAppContext, VisualTestContext, WindowVisibility, size};
use std::cell::Cell;
use std::task::{Poll, Waker};
use studio_wire::{HostFrame, Json, Proto, Row};

#[cfg(debug_assertions)]
#[gpui::test]
fn show_task_follows_later_turns_and_back_restores_new_work(cx: &mut TestAppContext) {
    let turns = ["Fix search", "Keep shortcuts", "Add tests"];
    let (f, cx) = Fixture::mount_with(cx, followed_up(WITH_FOLLOW_UP, &turns[..2]));
    f.port.borrow().active.replace(Some(focused()));
    f.page
        .update_in(cx, |p, w, cx| assert!(p.editor.focused(w, cx)));
    cx.simulate_input("An unrelated draft 🌱");
    cx.run_until_parked();
    press(cx, "left");
    let draft = f.page.update(cx, |p, _| p.here.draft.clone());
    assert_eq!(draft.text, "An unrelated draft 🌱");
    click(cx, "chatgpt-voice");
    cx.simulate_resize(size(px(390.), px(544.)));
    assert!(f.names_task(cx, "Keep shortcuts", 2).contains("Show task"));
    f.publish(cx, followed_up(WITH_FOLLOW_UP, &turns));
    f.names_task(cx, "Add tests", 3);
    fits_narrow_sheet(cx, "chatgpt-show-task");
    for _ in 0..4 {
        press(cx, "tab"); // Back, Refresh, Disconnect, Show task.
    }
    press(cx, "enter");
    f.page.update_in(cx, |p, w, cx| {
        assert_eq!(p.key.as_deref(), Some("t1"));
        assert_eq!(p.here.draft.revision, Some(3));
        assert!(p.sheet.is_none() && p.editor.focused(w, cx));
        assert!(p.chatgpt.active());
        p.travel(true, w, cx);
        assert!(p.key.is_none() && p.here.draft == draft);
        assert!(p.editor.focused(w, cx) && p.editor.text(cx) == draft.text);
    });
    f.calls(&[Request::Status]);
    assert_eq!(*f.port.borrow().active.borrow(), Some(focused()));
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn show_task_navigates_from_another_task_only_once(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let both = task_on(
        with_task(2, "builder", true),
        "t2",
        1,
        "builder",
        false,
        "Other work",
    );
    f.select_task(cx, "t2", both);
    f.port.borrow().active.replace(Some(focused()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(tree(cx).contains("Show task"));
    click(cx, "chatgpt-show-task");
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.sheet.is_none());
        assert_eq!(p.key.as_deref(), Some("t1"));
        p.show_chatgpt(w, cx);
    });
    let same = tree(cx);
    assert!(same.contains("One task only · t1") && !same.contains("Show task"));
    f.calls(&[Request::Status, Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn show_task_rechecks_the_grant_and_host_on_release(cx: &mut TestAppContext) {
    let model = || with_task(2, "builder", false);
    let (f, cx) = Fixture::mount_with(cx, model());
    f.port.borrow().active.replace(Some(focused()));
    click(cx, "chatgpt-voice");
    let point = cx.debug_bounds("chatgpt-show-task").unwrap().center();
    cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
    let hold = f.hold_return(cx);
    assert!(!tree(cx).contains("Show task"));
    hold.release();
    assert!(tree(cx).contains("Show task"));
    cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
    f.page.update(cx, |p, _| assert!(p.key.is_none()));

    let mut offline = model();
    offline.disconnect();
    for changed in [
        offline,
        catalog(Door::Person, "Personal"),
        with_task(1, "builder", false),
        with_task(2, "another", false),
        task_on(
            catalog(Door::Person, "Other"),
            "t1",
            2,
            "builder",
            false,
            "Fix search",
        ),
    ] {
        // The model may already have changed before Studio observes the update.
        cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
        f.port.borrow_mut().model = changed;
        cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
        f.page.update(cx, |p, _| {
            assert!(p.key.is_none() && matches!(p.sheet, Some(Sheet::ChatGpt)));
        });
        f.publish(cx, model());
        assert!(tree(cx).contains("Show task"));
    }
    cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
    f.page.update(cx, |p, _| {
        let State::Known(status) = &mut p.chatgpt.state else {
            panic!("missing grant")
        };
        status.grant.as_mut().unwrap().expires = SystemTime::UNIX_EPOCH;
    });
    cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
    assert!(tree(cx).contains("Access expired"));
    f.page.update(cx, |p, _| assert!(p.key.is_none()));
    f.calls(&[Request::Status, Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
const COMMAND: &str = "registration command from the native adapter";
const MANUAL_PROMPT: &str = "Check task status in Smithers Studio once now. Check again for each status question. Change nothing.";
const PATCH: &str = "diff --git a/find b/find\n--- a/find\n+++ b/find\n@@ -1 +1 @@\n-old\n+new\n";
const PATCH_DIGEST: &str = "5c1eede666746e3d46a75d3c4f55b1dfa25f9d4fca9758a5c5d115bf54861598";
const WITHOUT_FOLLOW_UP: &[&str] = &["task.layout", "task.queue"];
const WITH_FOLLOW_UP: &[&str] = &["task.layout", "task.queue", "task.followup"];

fn catalog(door: Door, payer: &str) -> Model {
    catalog_with(door, payer, &["task.layout"], None)
}

fn catalog_with(
    door: Door,
    payer: &str,
    capabilities: &[&str],
    model_issue: Option<&str>,
) -> Model {
    let row = |table: &str, id: &str, fields: &[(&str, Json)]| Row {
        table: table.into(),
        id: id.into(),
        rev: 1,
        row: fields
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect(),
    };
    let repo = row(
        "repo",
        "orchard",
        &[
            ("id", "orchard".into()),
            ("name", "Orchard".into()),
            ("base", BASE.into()),
            ("branch", "main".into()),
            ("excluded", 0.into()),
            ("where", "This Mac".into()),
            ("ready", true.into()),
            ("reason", Json::Null),
        ],
    );
    let model = row(
        "route",
        "builder",
        &[
            ("id", "builder".into()),
            ("name", "Builder".into()),
            ("model", "opus".into()),
            ("provider", "anthropic".into()),
            ("effort", "high".into()),
            ("account", "My plan".into()),
            ("payer", payer.into()),
            ("destination", "US".into()),
            ("role", "build".into()),
            ("ready", model_issue.is_none().into()),
            ("reason", model_issue.map_or(Json::Null, Json::from)),
        ],
    );
    let mut live = Model::default();
    live.apply(HostFrame::Welcome {
        proto: Proto,
        door,
        epoch: "e1".into(),
        capabilities: capabilities
            .iter()
            .map(|&id| studio_wire::Capability {
                id: id.into(),
                state: studio_wire::CapabilityState::Proven,
            })
            .collect(),
    })
    .unwrap();
    live.apply(HostFrame::Snapshot {
        epoch: "e1".into(),
        cursor: "c1".into(),
        part: 0,
        parts: 1,
        rows: vec![repo, model],
    })
    .unwrap();
    live
}

fn with_task(revision: u64, route: &str, applied: bool) -> Model {
    task_with_text("t1", revision, route, applied, "Fix the search box")
}

#[cfg(debug_assertions)]
fn with_alternate(mut live: Model, payer: &str) -> Model {
    let fields = [
        ("id", "alternate".into()),
        ("name", "Designer".into()),
        ("model", "gemini".into()),
        ("provider", "google".into()),
        ("effort", "medium".into()),
        ("account", "Team plan".into()),
        ("payer", payer.into()),
        ("destination", "EU".into()),
        ("role", "ui".into()),
        ("ready", true.into()),
        ("reason", Json::Null),
    ];
    live.apply(HostFrame::Delta {
        epoch: "e1".into(),
        from: live.resume().unwrap().cursor.clone(),
        to: "c3".into(),
        changes: vec![studio_wire::Change {
            table: "route".into(),
            id: "alternate".into(),
            rev: 1,
            row: Some(fields.into_iter().map(|(k, v)| (k.into(), v)).collect()),
        }],
    })
    .unwrap();
    live
}

fn task_with_text(id: &str, revision: u64, route: &str, applied: bool, text: &str) -> Model {
    let live = catalog_with(Door::Person, "Personal", WITHOUT_FOLLOW_UP, None);
    task_on(live, id, revision, route, applied, text)
}

/// Task t1 after the host accepted each message as its own revision.
fn followed_up(capabilities: &[&str], messages: &[&str]) -> Model {
    let revision = messages.len() as u64;
    let text = messages.join(FOLLOW_UP_SEPARATOR);
    let live = catalog_with(Door::Person, "Personal", capabilities, None);
    task_on(live, "t1", revision, "builder", false, &text)
}

fn task_on(
    mut live: Model,
    id: &str,
    revision: u64,
    route: &str,
    applied: bool,
    text: &str,
) -> Model {
    let example = include_str!("../../../protocol/TASKS.md")
        .split_once("```row\n")
        .unwrap()
        .1
        .lines()
        .next()
        .unwrap();
    let from = &live.resume().unwrap().cursor;
    let next = live.tasks().len() + 2;
    let mut delta = studio_wire::decode_host(format!(
        r#"{{"changes":[{{"id":"t1","rev":5,"row":{example},"table":"task"}}],"epoch":"e1","from":"{from}","t":"delta","to":"c{next}"}}"#
    ))
    .unwrap();
    let HostFrame::Delta { changes, .. } = &mut delta else {
        unreachable!()
    };
    changes[0].id = id.into();
    let task = changes[0].row.as_mut().unwrap();
    task.insert("id".into(), id.into());
    task["candidate"]["diff"] = PATCH_DIGEST.into();
    task["plan"]["route"]["id"] = route.into();
    task.insert("revision".into(), revision.into());
    task.insert("updated".into(), revision.into());
    task.insert("text".into(), text.into());
    if applied {
        task["phase"] = "applied".into();
        task["blocked"] = "already_applied".into();
        task["applied"]["revision"] = revision.into();
        task["applied"]["candidate"] = task["candidate"]["digest"].clone();
        task["applied"]["branch"] = task["branch"].clone();
        task["applied"]["commit"] = "89abcdef0123456789abcdef0123456789abcdef".into();
        task["applied"]["decision"] = task["decision"]["id"].clone();
        task["decision"] = Json::Null;
    }
    live.apply(delta).unwrap();
    live
}

#[derive(Default)]
struct HeldRead {
    released: Cell<bool>,
    wake: RefCell<Option<Waker>>,
}

impl HeldRead {
    async fn wait(&self) {
        std::future::poll_fn(|cx| {
            if self.released.get() {
                Poll::Ready(())
            } else {
                self.wake.replace(Some(cx.waker().clone()));
                Poll::Pending
            }
        })
        .await
    }

    fn release(&self) {
        self.released.set(true);
        self.wake.take().expect("read in progress").wake();
    }
}

struct Fake {
    model: Model,
    calls: RefCell<Vec<Request>>,
    saved: Vec<(Key, Draft)>,
    active: RefCell<Option<Target>>,
    expires: Cell<SystemTime>,
    checked: Cell<Option<bool>>,
    hold_read: RefCell<Option<Rc<HeldRead>>>,
    desktop_available: bool,
    launches: Cell<usize>,
    hold_launch: bool,
    fail: bool,
    cloud: Option<FakeCloud>,
}

#[derive(Default)]
struct FakeCloud {
    previews: RefCell<Vec<(Subject, SystemTime, String)>>,
    hold_preview: RefCell<Option<Rc<HeldRead>>>,
    answer: RefCell<Option<CloudPreview>>,
    calls: RefCell<Vec<(Subject, SystemTime, String, String)>>,
    hold: RefCell<Option<Rc<HeldRead>>>,
    fail: Cell<bool>,
}

impl Cloud for FakeCloud {
    fn preview(
        &self,
        subject: Subject,
        expires: SystemTime,
        confirmation: String,
    ) -> Pin<Box<dyn Future<Output = Option<CloudPreview>>>> {
        self.previews
            .borrow_mut()
            .push((subject, expires, confirmation));
        let hold = self.hold_preview.take();
        let answer = self.answer.borrow().clone();
        Box::pin(async move {
            if let Some(hold) = hold {
                hold.wait().await;
            }
            answer
        })
    }

    fn share(
        &self,
        subject: Subject,
        expires: SystemTime,
        confirmation: String,
        ticket: String,
    ) -> Pin<Box<dyn Future<Output = bool>>> {
        self.calls
            .borrow_mut()
            .push((subject, expires, confirmation, ticket));
        let hold = self.hold.take();
        let accepted = !self.fail.get();
        Box::pin(async move {
            if let Some(hold) = hold {
                hold.wait().await;
            }
            accepted
        })
    }
}

impl Access for Fake {
    fn request(&self, request: Request) -> Reply {
        match &request {
            Request::Open(target, life) => {
                *self.active.borrow_mut() = Some(target.clone());
                let left = Duration::from_secs(life.minutes() * 60 - 30);
                self.expires.set(SystemTime::now() + left);
            }
            Request::Close => {
                *self.active.borrow_mut() = None;
                self.checked.set(Some(false));
            }
            Request::Status => {}
        }
        let grant = self.active.borrow().clone().map(|target| Grant {
            target,
            expires: self.expires.get(),
            status_checked: match &request {
                Request::Status => self.checked.get(),
                _ => None,
            },
        });
        let hold = if matches!(request, Request::Status) {
            self.hold_read.take()
        } else {
            None
        };
        self.calls.borrow_mut().push(request);
        let answer = (!self.fail).then_some(Status {
            grant,
            connect: COMMAND.into(),
        });
        Box::pin(async move {
            if let Some(hold) = hold {
                hold.wait().await;
            }
            answer
        })
    }

    fn desktop(&self) -> Option<&dyn Desktop> {
        self.desktop_available.then_some(self)
    }

    fn cloud(&self) -> Option<&dyn Cloud> {
        self.cloud.as_ref().map(|cloud| cloud as &dyn Cloud)
    }
}

impl Desktop for Fake {
    fn open(&self) -> Pin<Box<dyn Future<Output = bool>>> {
        self.launches.set(self.launches.get() + 1);
        if self.hold_launch {
            Box::pin(std::future::pending())
        } else {
            Box::pin(std::future::ready(!self.fail))
        }
    }
}

impl Port for Fake {
    type Ticket = u64;

    fn model(&self) -> &Model {
        &self.model
    }
    fn chatgpt_voice(&self) -> Option<&dyn Access> {
        Some(self)
    }
    fn send(&mut self, _: Command<'_>) -> Result<u64, String> {
        panic!("no task or approval")
    }
    fn read_text(&mut self, digest: &str) -> Result<u64, String> {
        assert_eq!(digest, PATCH_DIGEST);
        Ok(1)
    }
    fn reconnect(&mut self) -> Result<(), String> {
        panic!("no reconnect")
    }
    fn restore(&self, _: Option<&str>) -> Option<Draft> {
        None
    }
    fn save(&mut self, task: Option<&str>, draft: &Draft, _: u64) -> Result<(), String> {
        self.saved.push((task.map(str::to_owned), draft.clone()));
        Ok(())
    }
    fn microphone(&self) -> Microphone {
        Microphone::NeedsPermission
    }
    fn request_permission(&mut self) -> Result<(), String> {
        panic!("no microphone permission")
    }
    fn start_listening(&mut self, _: u64) -> Result<(), String> {
        panic!("no recording")
    }
    fn stop_listening(&mut self, _: u64) {
        panic!("no recording")
    }
}

struct Fixture {
    page: Entity<WorkingPage<Fake>>,
    port: Rc<RefCell<Fake>>,
}

impl Fixture {
    fn mount(cx: &mut TestAppContext, door: Door) -> (Self, &mut VisualTestContext) {
        Self::mount_with(cx, catalog(door, "Personal"))
    }

    fn mount_with(cx: &mut TestAppContext, model: Model) -> (Self, &mut VisualTestContext) {
        let port = Rc::new(RefCell::new(Fake {
            model,
            calls: RefCell::default(),
            saved: Vec::new(),
            active: RefCell::default(),
            expires: Cell::new(SystemTime::now() + Duration::from_secs(3570)),
            checked: Cell::new(Some(false)),
            hold_read: RefCell::default(),
            desktop_available: true,
            launches: Cell::default(),
            hold_launch: false,
            fail: false,
            cloud: None,
        }));
        let (page, cx) = cx.add_window_view(|w, cx| WorkingPage::new(port.clone(), w, cx));
        cx.simulate_accessibility_activation();
        cx.simulate_resize(size(px(1280.), px(810.)));
        cx.update(|w, _| w.activate_window());
        cx.run_until_parked();
        page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
        cx.run_until_parked();
        (Self { page, port }, cx)
    }

    fn show_task_voice(&self, cx: &mut VisualTestContext) {
        self.show_task_voice_with_text(cx, "t1", "Fix the search box");
    }

    fn show_task_voice_with_text(&self, cx: &mut VisualTestContext, id: &str, text: &str) {
        self.select_task(cx, id, task_with_text(id, 2, "builder", false, text));
        self.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    }

    fn select_task(&self, cx: &mut VisualTestContext, id: &str, model: Model) {
        self.port.borrow_mut().model = model;
        self.page.update_in(cx, |p, w, cx| {
            p.go(Some(id.into()), w, cx);
            // Selecting the task independently requests its candidate diff.
            p.observe(
                Event::Text {
                    ticket: 1,
                    result: Ok(PATCH.into()),
                },
                w,
                cx,
            );
            assert!(p.diff.is_some() && p.blob.is_none());
        });
    }

    fn publish(&self, cx: &mut VisualTestContext, model: Model) {
        self.port.borrow_mut().model = model;
        self.page
            .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    }

    fn access(&self, cx: &mut VisualTestContext, request: Request) -> String {
        self.page
            .update_in(cx, |p, w, cx| p.voice_access(request, w, cx));
        tree(cx)
    }

    /// The open sheet replaces Work, so only the sheet can supply this text.
    #[track_caller]
    fn names_task(&self, cx: &mut VisualTestContext, title: &str, revision: u64) -> String {
        let shown = tree(cx);
        let work = self.page.update(cx, |p, _| {
            let live = p.port.borrow();
            let task = live.model.task("t1").unwrap();
            p.workspace.task_title(task, &live.model).to_owned()
        });
        assert_eq!(work, title);
        assert!(shown.contains(title) && shown.contains("One task only · t1"));
        assert!(shown.contains(&format!("Revision {revision}")));
        shown
    }

    fn hold_return(&self, cx: &mut VisualTestContext) -> Rc<HeldRead> {
        let hold = Rc::new(HeldRead::default());
        self.port.borrow().hold_read.replace(Some(hold.clone()));
        self.port.borrow().checked.set(Some(true));
        self.page
            .update_in(cx, |p, w, cx| p.refresh_chatgpt_on_return(w, cx));
        cx.run_until_parked();
        hold
    }

    fn calls(&self, expected: &[Request]) {
        assert_eq!(self.port.borrow().calls.borrow().as_slice(), expected);
    }
}

fn tree(cx: &mut VisualTestContext) -> String {
    cx.update(|w, _| w.refresh());
    cx.run_until_parked();
    cx.update(|w, _| w.debug_a11y_tree_json()).unwrap()
}

#[cfg(debug_assertions)]
fn click(cx: &mut VisualTestContext, name: &'static str) {
    let bounds = cx.debug_bounds(name).unwrap();
    cx.simulate_click(bounds.center(), Default::default());
    cx.run_until_parked();
}

#[cfg(debug_assertions)]
#[track_caller]
fn fits_narrow_sheet(cx: &mut VisualTestContext, name: &'static str) {
    let bounds = cx.debug_bounds(name).unwrap();
    assert!(
        bounds.left() >= px(0.) && bounds.right() <= px(390.),
        "{name}"
    );
    assert!(
        bounds.top() >= px(44.) && bounds.bottom() <= px(544.),
        "{name}"
    );
}

#[cfg(debug_assertions)]
fn press(cx: &mut VisualTestContext, key: &'static str) {
    cx.simulate_event(gpui::KeyDownEvent {
        keystroke: gpui::Keystroke::parse(key).unwrap(),
        is_held: false,
        prefer_character_input: false,
    });
    cx.simulate_event(gpui::KeyUpEvent {
        keystroke: gpui::Keystroke::parse(key).unwrap(),
    });
    cx.run_until_parked();
}

fn target() -> Target {
    Target {
        repository: "orchard".into(),
        route: "builder".into(),
        base: BASE.into(),
        focus: None,
    }
}

fn focused() -> Target {
    Target {
        focus: Some(Subject {
            task: "t1".into(),
            revision: 2,
        }),
        ..target()
    }
}

/// The request of the recommended Allow button.
fn allow_quarter(target: Target) -> Request {
    Request::Open(target, Life::Quarter)
}

/// The Refresh button is always there. Only longer text can tell a person to use it.
fn says_refresh(shown: &str) -> bool {
    shown.matches("Refresh").count() > shown.matches("\"Refresh\"").count()
}

#[track_caller]
fn awaiting_foreground(cx: &mut VisualTestContext) {
    let waiting = tree(cx);
    assert!(waiting.contains("Bring Studio forward"));
    assert!(!waiting.contains("Access active") && !waiting.contains("Access off"));
    assert!(!waiting.contains("for 1 hour") && !waiting.contains("Open ChatGPT"));
}

/// Allowing access inspects nothing, so it says nothing about the host's age.
#[track_caller]
fn just_opened(shown: &str) {
    assert!(shown.contains("Access active") && !shown.contains("Older hosts"));
    assert!(shown.contains("Status check unconfirmed") && says_refresh(shown));
}

#[track_caller]
fn older_host(shown: &str) {
    assert!(shown.contains("Older hosts can’t report status checks."));
    assert!(shown.contains("Status check unconfirmed") && !says_refresh(shown));
}

/// Holds for an offer and for a live grant. With its branch created, the task
/// has no work left to steer, and a view suggestion is still possible.
fn explains_branch(shown: &str) {
    assert!(shown.contains("Studio created a local branch") && shown.contains("can’t resume"));
    assert!(shown.contains("One task only · t1") && shown.contains("suggest a view"));
    let shown = shown.to_lowercase();
    for wrong in [
        "follow up",
        "follow-up",
        "queue",
        "give the next step",
        "any matching task",
        "read-only",
    ] {
        assert!(!shown.contains(wrong), "{wrong}");
    }
}

#[cfg(debug_assertions)]
#[gpui::test]
fn review_and_allow_fit_before_setup_with_a_full_task_id(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let id = "12345678-90ab-4cde-a123-456789abcdef";
    let title = "Fix the search box and keep its keyboard shortcuts. ".repeat(10);
    f.show_task_voice_with_text(cx, id, title.trim());
    for (width, height) in [(390., 664.), (1280., 810.)] {
        cx.simulate_resize(size(px(width), px(height)));
        let offered = tree(cx);
        assert!(offered.contains(title.trim()) && offered.contains(id));
        assert!(offered.contains(&format!("One task only · {id}")));
        assert!(offered.contains("Revision 2"));
        assert!(offered.contains("Orchard · main · 0123456789"));
        assert!(offered.contains("Personal pays"));
        assert!(offered.contains("file counts"));
        assert!(offered.contains("paths and source code from the diff"));
        assert!(offered.contains("queue or remove") && offered.contains("replace one"));
        assert!(offered.contains("Disconnecting leaves running and queued work in place"));
        assert!(offered.contains("First time?") && offered.contains("One-time setup"));
        assert!(offered.contains("codex mcp list") && offered.contains("overwrite an entry"));
        let title = cx.debug_bounds("chatgpt-task").unwrap();
        let permissions = cx.debug_bounds("chatgpt-permissions").unwrap();
        let allow = cx.debug_bounds("chatgpt-allow").unwrap();
        let copy = cx.debug_bounds("chatgpt-copy").unwrap();
        assert!(title.bottom() <= permissions.top());
        assert!(permissions.bottom() <= allow.top() && allow.bottom() <= copy.top());
        assert!(allow.left() >= px(0.) && allow.right() <= px(width));
        assert!(allow.top() >= px(44.) && allow.bottom() <= px(height));
    }

    // From the heading, reach setup even when it is below the viewport.
    cx.simulate_resize(size(px(390.), px(390.)));
    cx.run_until_parked();
    for _ in 0..6 {
        press(cx, "tab"); // Back, Refresh, the three times to allow, Copy setup command.
    }
    let copy = cx.debug_bounds("chatgpt-copy").unwrap();
    assert!(copy.top() >= px(44.) && copy.bottom() <= px(390.));
    press(cx, "enter");
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), COMMAND);
    f.calls(&[Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn task_access_follows_revisions_and_stays_on_that_task_in_new_work(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    let offered = tree(cx);
    assert!(offered.contains("Fix the search box") && offered.contains("One task only · t1"));
    assert!(offered.contains("Allow this task for 1 hour"));
    assert!(offered.contains("can’t start new tasks or access other tasks"));
    assert!(
        offered.contains("ChatGPT can suggest a view") && offered.contains("Only you can accept")
    );
    assert!(!offered.contains("any matching task"));
    let bounds = cx.debug_bounds("chatgpt-allow").unwrap();
    cx.simulate_click(bounds.center(), Default::default());
    assert!(tree(cx).contains("Access active"));
    f.port.borrow_mut().model = with_task(3, "builder", false);
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert!(tree(cx).contains("Access active"));
    f.page.update_in(cx, |p, w, cx| {
        p.go(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    let active = tree(cx);
    assert!(active.contains("One task only · t1") && active.contains("Open ChatGPT"));
    assert!(active.contains("Match the reply to the task above"));
    assert!(active.contains("file counts") && active.contains("same chat"));
    assert!(!active.contains("any matching task"));
    cx.simulate_resize(size(px(390.), px(544.)));
    assert!(tree(cx).contains("Fix the search box"));
    for id in ["chatgpt-refresh", "chatgpt-disconnect", "open-chatgpt"] {
        let bounds = cx.debug_bounds(id).unwrap();
        assert!(
            bounds.left() >= px(0.) && bounds.right() <= px(390.),
            "{id}"
        );
        assert!(
            bounds.top() >= px(44.) && bounds.bottom() <= px(544.),
            "{id}"
        );
    }
    cx.simulate_resize(size(px(1280.), px(810.)));
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(target()), w, cx);
        p.voice_access(Request::Close, w, cx);
    });
    assert!(tree(cx).contains("Allow for 1 hour"));
    f.calls(&[
        Request::Status,
        allow_quarter(focused()),
        Request::Status,
        Request::Close,
    ]);
}

#[gpui::test]
fn voice_names_the_latest_instruction_as_follow_ups_advance_a_grant(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let literal = format!("Keep the shortcuts{FOLLOW_UP_SEPARATOR}Literal example");
    let source = format!("Check [Source src/find.rs:12 · orchard@{BASE}] on a narrow screen");
    let messages: [&str; 4] = ["Fix the search box", &literal, &source, "Add tests"];
    f.select_task(cx, "t1", followed_up(WITH_FOLLOW_UP, &messages[..1]));
    f.publish(cx, followed_up(WITH_FOLLOW_UP, &messages[..2]));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    let offered = f.names_task(cx, "Keep the shortcuts", 2);
    assert!(offered.contains("Allow this task for 1 hour"));
    assert!(!offered.contains("Fix the search box") && !offered.contains("Literal example"));

    // The grant was reviewed at revision 2. The sheet follows the task it allows.
    f.access(cx, allow_quarter(focused()));
    f.publish(cx, followed_up(WITH_FOLLOW_UP, &messages[..3]));
    let active = f.names_task(cx, &source, 3);
    assert!(active.contains("Access active") && !active.contains("Revision 2"));
    assert!(!active.contains("Keep the shortcuts"));

    // Voice can continue the same task while the person has New work open.
    f.page.update_in(cx, |p, w, cx| {
        p.go(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    f.names_task(cx, &source, 3);
    f.publish(cx, followed_up(WITH_FOLLOW_UP, &messages));
    let elsewhere = f.names_task(cx, "Add tests", 4);
    assert!(elsewhere.contains("Access active") && !elsewhere.contains("Revision 3"));
    f.calls(&[Request::Status, allow_quarter(focused()), Request::Status]);
}

#[gpui::test]
fn voice_points_to_a_pending_view_only_for_the_active_task_grant(cx: &mut TestAppContext) {
    let suggestion = |id: &str| {
        let mut model = with_task(2, "builder", false);
        let fields = [
            ("id", Json::from(id)),
            ("rev", 1.into()),
            ("blocks", "activity,runs".into()),
            ("previous", Json::Null),
            ("suggestion", "changes,branch".into()),
        ];
        model
            .apply(HostFrame::Delta {
                epoch: "e1".into(),
                from: "c2".into(),
                to: "c3".into(),
                changes: vec![studio_wire::Change {
                    table: "layouts".into(),
                    id: id.into(),
                    rev: 1,
                    row: Some(fields.into_iter().map(|(k, v)| (k.into(), v)).collect()),
                }],
            })
            .unwrap();
        model
    };
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.select_task(cx, "t1", suggestion("t1"));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(!tree(cx).contains("My view"));
    let active = f.access(cx, allow_quarter(focused()));
    assert!(active.contains("Only you can accept") && active.contains("View suggestion pending"));
    assert!(!active.contains("changes,branch") && !active.contains("activity,runs"));

    f.page.update_in(cx, |p, w, cx| {
        p.go(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    assert!(tree(cx).contains("My view. Choose Preview when available, then Use view or Dismiss"));
    f.publish(cx, suggestion("t2"));
    let other = tree(cx);
    assert!(other.contains("Access active") && !other.contains("My view"));
    f.calls(&[Request::Status, allow_quarter(focused()), Request::Status]);
}

#[gpui::test]
fn voice_splits_no_title_without_a_proven_follow_up(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let first = "Fix the search box";
    let typed = format!("{first}{FOLLOW_UP_SEPARATOR}Literal example");
    f.select_task(cx, "t1", with_task(1, "builder", false));
    // A person can type the separator in a first request. A host without the
    // capability gives no reason to read it as a new instruction.
    for (capabilities, messages) in [
        (WITH_FOLLOW_UP, &[typed.as_str()][..]),
        (WITHOUT_FOLLOW_UP, &[first, "Literal example"][..]),
    ] {
        f.publish(cx, followed_up(capabilities, messages));
        f.page.update_in(cx, |p, w, cx| {
            p.show(None, w, cx);
            p.show_chatgpt(w, cx);
        });
        let shown = f.names_task(cx, first, messages.len() as u64);
        assert!(shown.contains("Allow this task for 1 hour"));
        assert!(!shown.contains("Literal example"));
    }
    f.calls(&[Request::Status, Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_finished_task_opened_afresh_grants_only_itself_until_disconnected(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.select_task(cx, "t1", with_task(2, "builder", true));
    assert!(tree(cx).contains("ChatGPT Voice"));
    f.calls(&[]);
    click(cx, "chatgpt-voice");
    let offered = tree(cx);
    assert!(offered.contains("Access off") && offered.contains("Allow this task for 1 hour"));
    assert!(offered.contains("Fix the search box") && offered.contains("Personal pays"));
    assert!(offered.contains("Orchard · main · 0123456789"));
    explains_branch(&offered);

    // The repository was never on offer. Only the reviewed task can be allowed.
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(target()), w, cx)
    });
    cx.run_until_parked();
    f.calls(&[Request::Status]);
    click(cx, "chatgpt-allow");
    let active = tree(cx);
    assert!(active.contains("Access active") && active.contains("Open ChatGPT"));
    assert!(!active.contains("for 1 hour"));
    explains_branch(&active);
    assert_eq!(f.port.borrow().launches.get(), 0);

    click(cx, "chatgpt-disconnect");
    let ended = tree(cx);
    assert!(ended.contains("Access off") && !ended.contains("Access active"));
    f.calls(&[Request::Status, allow_quarter(focused()), Request::Close]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn an_old_allow_button_cannot_grant_a_finished_task_until_reopened(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    assert!(tree(cx).contains("Allow this task for 1 hour"));
    // The branch arrives at the same revision, before the sheet is drawn again.
    f.port.borrow_mut().model = with_task(2, "builder", true);
    click(cx, "chatgpt-allow");
    f.calls(&[Request::Status]);
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert!(!tree(cx).contains("for 1 hour"));

    // Refresh checks access. It does not review the finished task.
    click(cx, "chatgpt-refresh");
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(focused()), w, cx)
    });
    let stale = tree(cx);
    assert!(stale.contains("Access off") && !stale.contains("for 1 hour"));
    f.calls(&[Request::Status, Request::Status]);

    f.page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    explains_branch(&tree(cx));
    click(cx, "chatgpt-allow");
    assert!(tree(cx).contains("Access active"));
    f.calls(&[
        Request::Status,
        Request::Status,
        Request::Status,
        allow_quarter(focused()),
    ]);
}

#[gpui::test]
fn a_stale_sheet_can_disconnect_a_finished_task_but_cannot_grant_it_again(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(focused()), w, cx)
    });
    assert!(tree(cx).contains("Access active"));
    f.port.borrow_mut().model = with_task(2, "builder", true);
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    // The grant from before the branch stays, and its permissions catch up.
    let finished = tree(cx);
    assert!(finished.contains("Access active") && finished.contains("Disconnect"));
    explains_branch(&finished);
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Close, w, cx);
    });
    let closed = tree(cx);
    assert!(closed.contains("Access off") && closed.contains("This task already has a branch."));
    assert!(closed.to_lowercase().contains("reopen"));
    assert!(!closed.contains("for 1 hour") && !closed.contains("any matching task"));
    // Permissions without anything to allow would read like access.
    assert!(!closed.contains("follow up") && !closed.contains("Studio created a local branch"));
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(focused()), w, cx);
        p.voice_access(allow_quarter(target()), w, cx);
    });
    assert!(tree(cx).contains("Access off"));
    assert!(f.port.borrow().active.borrow().is_none());
    f.calls(&[Request::Status, allow_quarter(focused()), Request::Close]);
}

#[gpui::test]
fn a_stale_or_rerouted_task_never_offers_repository_access(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    assert!(tree(cx).contains("Allow this task for 1 hour"));
    for model in [with_task(3, "builder", false), with_task(3, "other", false)] {
        f.port.borrow_mut().model = model;
        f.page.update_in(cx, |p, w, cx| {
            p.observe(Event::Updated, w, cx);
            p.voice_access(allow_quarter(focused()), w, cx);
            p.voice_access(allow_quarter(target()), w, cx);
        });
        let stale = tree(cx);
        assert!(!stale.contains("for 1 hour") && !stale.contains("any matching task"));
    }
    // Reopening cannot pair a task with another model, even once it has a branch.
    for applied in [false, true] {
        f.port.borrow_mut().model = with_task(3, "other", applied);
        f.page.update_in(cx, |p, w, cx| {
            p.observe(Event::Updated, w, cx);
            p.show(None, w, cx);
            p.here.draft.route = p.port.borrow().model.route("builder").cloned();
            p.show_chatgpt(w, cx);
        });
        assert!(!tree(cx).contains("for 1 hour"));
    }
    f.calls(&[Request::Status, Request::Status, Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn separate_clicks_check_copy_allow_and_disconnect(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    cx.write_to_clipboard(ClipboardItem::new_string("keep".into()));
    cx.simulate_resize(size(px(390.), px(544.)));
    assert!(tree(cx).contains("ChatGPT Voice"));
    let entry = cx.debug_bounds("chatgpt-voice").unwrap();
    assert!(entry.left() >= px(0.) && entry.right() <= px(390.));
    f.calls(&[]);
    click(cx, "chatgpt-voice");
    press(cx, "f8");
    let setup = tree(cx);
    assert!(setup.contains("One-time setup") && !setup.contains("Allow microphone"));
    // Told before anything is allowed, without taking room from the choices below.
    assert!(setup.contains("Experimental") && setup.contains("Access off"));
    assert!(setup.contains("haven’t verified a complete spoken session"));
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "keep");
    // Studio allows no smaller window. Every time to allow and the setup command
    // fit in it without scrolling.
    for name in ["Allow for 15 min", "Allow for 30 min", "Allow for 1 hour"] {
        assert!(setup.contains(name), "{name}");
    }
    for id in [
        "chatgpt-allow",
        "chatgpt-allow-30",
        "chatgpt-allow-60",
        "chatgpt-copy",
    ] {
        fits_narrow_sheet(cx, id);
    }
    let copy = cx.debug_bounds("chatgpt-copy").unwrap();
    click(cx, "chatgpt-copy");
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), COMMAND);
    assert!(tree(cx).contains("Command copied"));
    // The confirmation is in view too, and the button stays under the pointer.
    fits_narrow_sheet(cx, "chatgpt-copy-result");
    assert_eq!(cx.debug_bounds("chatgpt-copy").unwrap(), copy);
    f.calls(&[Request::Status]);
    cx.simulate_resize(size(px(1280.), px(810.)));
    let shown = tree(cx);
    assert!(shown.contains("Orchard") && shown.contains("Personal pays"));
    assert!(shown.contains("Only you can approve") && shown.contains("Allow for 1 hour"));
    assert!(shown.contains("Running tasks continue") && !shown.contains("file counts"));
    assert!(!shown.contains("suggest a view"));
    assert!(!shown.contains("Open ChatGPT"));
    click(cx, "chatgpt-allow");
    let active = tree(cx);
    // Repository access has no single task to put a revision on.
    assert!(!shown.contains("Revision") && !active.contains("Revision"));
    assert!(active.contains("min left") && active.contains("Disconnect"));
    assert!(active.contains("same chat") && !active.contains("file counts"));
    assert!(active.contains("fresh local chat") && active.contains("unsent status draft"));
    assert!(
        active.contains("Status check unconfirmed") && active.contains("switch back to Studio")
    );
    assert!(!active.contains(COMMAND) && !active.contains("codex://"));
    assert!(!active.contains("Allow for 1 hour") && active.contains("Open ChatGPT"));
    assert_eq!(f.port.borrow().launches.get(), 0);
    f.port.borrow_mut().fail = true;
    click(cx, "open-chatgpt");
    let failure = tree(cx);
    assert!(failure.contains("Applications") && failure.contains("Disconnect"));
    assert!(failure.contains(MANUAL_PROMPT));
    f.port.borrow_mut().fail = false;
    click(cx, "open-chatgpt");
    let opened = tree(cx);
    assert!(!opened.contains("Applications") && opened.contains("Status check unconfirmed"));
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), COMMAND);
    assert_eq!(f.port.borrow().launches.get(), 2);
    click(cx, "chatgpt-disconnect");
    let ended = tree(cx);
    assert!(ended.contains("Access off") && !ended.contains("Open ChatGPT"));
    f.calls(&[Request::Status, allow_quarter(target()), Request::Close]);
}

/// A task has more to review than the smallest window shows at once.
#[cfg(debug_assertions)]
#[gpui::test]
fn the_smallest_window_reaches_copy_allow_and_disconnect_for_a_task(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    cx.simulate_resize(size(px(390.), px(544.)));
    let offered = tree(cx);
    for name in [
        "Allow this task for 15 min",
        "Allow this task for 30 min",
        "Allow this task for 1 hour",
    ] {
        assert!(offered.contains(name), "{name}");
    }
    let below = cx.debug_bounds("chatgpt-copy").unwrap();
    assert!(below.top() >= px(544.));
    press(cx, "tab"); // Back.
    press(cx, "tab"); // Refresh.
    for id in [
        "chatgpt-allow",
        "chatgpt-allow-30",
        "chatgpt-allow-60",
        "chatgpt-copy",
    ] {
        press(cx, "tab");
        tree(cx);
        fits_narrow_sheet(cx, id);
    }
    click(cx, "chatgpt-copy");
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), COMMAND);
    assert!(tree(cx).contains("Command copied"));
    fits_narrow_sheet(cx, "chatgpt-copy-result");

    // The choice is still in view from here. Allowing access returns to the top.
    fits_narrow_sheet(cx, "chatgpt-allow");
    click(cx, "chatgpt-allow");
    assert!(tree(cx).contains("Access active · 15 min left"));
    fits_narrow_sheet(cx, "chatgpt-disconnect");

    // After reading to the end, the keyboard brings Disconnect back into view.
    f.page.update_in(cx, |p, w, cx| {
        p.dialog.scroll_to_bottom();
        w.focus(&p.heading, cx);
    });
    tree(cx);
    let above = cx.debug_bounds("chatgpt-disconnect").unwrap();
    assert!(above.bottom() <= px(44.));
    for _ in 0..3 {
        press(cx, "tab"); // Back, Refresh, Disconnect.
    }
    tree(cx);
    fits_narrow_sheet(cx, "chatgpt-disconnect");
    press(cx, "enter");
    assert!(tree(cx).contains("Access off"));
    f.calls(&[Request::Status, allow_quarter(focused()), Request::Close]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn each_allow_button_grants_exactly_its_own_time_and_says_how_access_ends(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    assert!(tree(cx).contains("ChatGPT Voice"));
    click(cx, "chatgpt-voice");
    let mut expected = vec![Request::Status];
    for (id, life, left) in [
        ("chatgpt-allow", Life::Quarter, "15 min left"),
        ("chatgpt-allow-30", Life::Half, "30 min left"),
        ("chatgpt-allow-60", Life::Hour, "60 min left"),
    ] {
        let offered = tree(cx);
        for name in ["Allow for 15 min", "Allow for 30 min", "Allow for 1 hour"] {
            assert!(offered.contains(name), "{name}");
        }
        assert!(offered.contains("when the time is up or you disconnect"));
        assert!(offered.contains("Closing the chat or quitting Studio doesn’t end it"));
        click(cx, id);
        let active = tree(cx);
        assert!(active.contains(&format!("Access active · {left}")), "{id}");
        assert!(active.contains("Closing the chat or quitting Studio doesn’t end access"));
        assert!(!active.contains("Allow for"));
        expected.push(Request::Open(target(), life));
        click(cx, "chatgpt-disconnect");
        let ended = tree(cx);
        assert!(ended.contains("Access off") && ended.contains("Disconnected. Running tasks"));
        assert!(ended.contains("start a new chat") && !ended.contains("doesn’t end access"));
        expected.push(Request::Close);
    }
    f.calls(&expected);

    // The confirmation belongs to that one click. A later look only says that access is off.
    f.page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    let later = tree(cx);
    assert!(later.contains("Access off") && !later.contains("Disconnected."));
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn access_stays_visible_beside_the_request_and_one_click_ends_it(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| {
        p.here.draft.text = "Keep this unsent".into();
        p.load_editor(w, cx);
        p.show_chatgpt(w, cx);
    });
    cx.run_until_parked();
    f.access(cx, allow_quarter(target()));
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    for (width, height) in [(1280., 810.), (390., 664.)] {
        cx.simulate_resize(size(px(width), px(height)));
        let work = tree(cx);
        assert!(work.contains("ChatGPT Voice · 15 min left"));
        assert!(work.contains("Disconnect ChatGPT"));
        for id in ["chatgpt-voice", "chatgpt-end"] {
            let bounds = cx.debug_bounds(id).unwrap();
            assert!(
                bounds.left() >= px(0.) && bounds.right() <= px(width),
                "{id}"
            );
            assert!(
                bounds.top() >= px(44.) && bounds.bottom() <= px(height),
                "{id}"
            );
        }
    }
    click(cx, "chatgpt-end");
    let off = tree(cx);
    assert!(off.contains("ChatGPT Voice · Access off at last check"));
    assert!(!off.contains("Disconnect ChatGPT"));
    assert!(f.port.borrow().active.borrow().is_none());
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.sheet.is_none() && p.editor.focused(w, cx));
        assert_eq!(p.here.draft.text, "Keep this unsent");
        // Only ending access works without the sheet and its review.
        p.voice_access(allow_quarter(target()), w, cx);
        p.voice_access(Request::Status, w, cx);
    });
    cx.run_until_parked();
    f.calls(&[Request::Status, allow_quarter(target()), Request::Close]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn an_unconfirmed_disconnect_beside_the_request_can_be_repeated(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.access(cx, allow_quarter(target()));
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    f.port.borrow_mut().fail = true;
    assert!(tree(cx).contains("Disconnect ChatGPT"));
    click(cx, "chatgpt-end");
    let unknown = tree(cx);
    assert!(unknown.contains("Disconnect ChatGPT") && !unknown.contains("Access off"));
    assert!(!unknown.contains("min left"));
    f.port.borrow_mut().fail = false;
    click(cx, "chatgpt-end");
    assert!(tree(cx).contains("ChatGPT Voice · Access off at last check"));
    f.calls(&[
        Request::Status,
        allow_quarter(target()),
        Request::Close,
        Request::Close,
    ]);
}

#[gpui::test]
fn expired_access_says_so_beside_the_request_and_in_the_sheet(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.access(cx, allow_quarter(target()));
    f.page.update(cx, |p, _| {
        let State::Known(status) = &mut p.chatgpt.state else {
            panic!("missing grant")
        };
        status.grant.as_mut().unwrap().expires = SystemTime::UNIX_EPOCH;
    });
    let sheet = tree(cx);
    assert!(sheet.contains("The time you allowed is over") && sheet.contains("start a new chat"));
    assert!(!sheet.contains("doesn’t end access"));
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    let work = tree(cx);
    assert!(work.contains("ChatGPT Voice · Access expired"));
    assert!(!work.contains("min left") && !work.contains("Disconnect ChatGPT"));
    f.calls(&[Request::Status, allow_quarter(target())]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_refused_short_time_never_becomes_an_hour_without_a_click(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.port.borrow_mut().fail = true;
    let unknown = f.access(cx, allow_quarter(target()));
    assert!(unknown.contains("Access unknown") && unknown.contains("only knows 1 hour"));
    assert!(unknown.contains("Disconnect") && !unknown.contains("Allow for"));

    // An older host opened nothing. The advice stays until the person has chosen again.
    f.port.borrow_mut().fail = false;
    f.port.borrow().active.take();
    let off = f.access(cx, Request::Status);
    assert!(off.contains("Access off") && off.contains("only knows 1 hour"));
    f.calls(&[Request::Status, allow_quarter(target()), Request::Status]);
    click(cx, "chatgpt-allow-60");
    let active = tree(cx);
    assert!(active.contains("60 min left") && !active.contains("only knows 1 hour"));
    f.calls(&[
        Request::Status,
        allow_quarter(target()),
        Request::Status,
        Request::Open(target(), Life::Hour),
    ]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn checks_only_change_on_inspection_and_end_with_the_grant(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    assert!(tree(cx).contains("ChatGPT Voice"));
    click(cx, "chatgpt-voice");
    assert!(tree(cx).contains("Allow for 1 hour"));
    click(cx, "chatgpt-allow");
    let allowed = tree(cx);
    assert!(allowed.contains("Access active") && allowed.contains("Status check unconfirmed"));
    assert!(!allowed.contains("No status check") && !allowed.contains("handled a status check"));
    just_opened(&allowed);

    click(cx, "chatgpt-refresh");
    let unchecked = tree(cx);
    assert!(unchecked.contains("No status check at last refresh"));
    assert!(unchecked.contains("If an older chat stalls") && unchecked.contains("Open ChatGPT"));
    f.port.borrow().checked.set(Some(true));
    assert!(tree(cx).contains("No status check at last refresh"));
    f.calls(&[Request::Status, allow_quarter(target()), Request::Status]);

    click(cx, "chatgpt-refresh");
    let checked = tree(cx);
    assert!(checked.contains("Studio handled a status check after you allowed access"));
    assert!(checked.contains("past activity") && checked.contains("whether a reply arrived"));
    assert!(checked.contains("repository and task") && checked.contains("Disconnect"));
    assert!(!checked.contains("No status check") && !checked.contains("unconfirmed"));
    for inspected in [&unchecked, &checked] {
        assert!(!inspected.contains("Older hosts") && !says_refresh(inspected));
    }
    assert_eq!(f.port.borrow().launches.get(), 0);
    click(cx, "chatgpt-disconnect");
    let closed = tree(cx);
    assert!(closed.contains("Access off") && !closed.contains("handled a status check"));
    assert!(!closed.contains("Open ChatGPT") && !closed.contains("status draft"));

    click(cx, "chatgpt-allow");
    assert!(tree(cx).contains("Status check unconfirmed"));
    just_opened(&tree(cx));
    click(cx, "chatgpt-refresh");
    assert!(tree(cx).contains("No status check at last refresh"));
    f.calls(&[
        Request::Status,
        allow_quarter(target()),
        Request::Status,
        Request::Status,
        Request::Close,
        allow_quarter(target()),
        Request::Status,
    ]);
}

#[gpui::test]
fn an_unready_task_model_points_to_models_without_offering_access(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let live = catalog_with(Door::Person, "Personal", WITHOUT_FOLLOW_UP, Some("Offline"));
    let task = task_on(live, "t1", 2, "builder", false, "Fix the search box");
    f.select_task(cx, "t1", task);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    let shown = tree(cx);
    assert!(shown.contains("Access off") && shown.contains("Open Models"));
    assert!(shown.contains("Builder") && shown.contains("Offline"));
    assert!(!shown.contains("for 1 hour") && !shown.contains("Open ChatGPT"));
    f.calls(&[Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn voice_inspects_models_without_switching_a_blocked_task(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let reason = "Sign in again on the host";
    let live = catalog_with(Door::Person, "Personal", WITHOUT_FOLLOW_UP, Some(reason));
    let task = task_on(live, "t1", 2, "builder", false, "Fix the search box");
    f.select_task(cx, "t1", with_alternate(task, "Studio"));
    cx.simulate_resize(size(px(390.), px(544.)));
    assert!(tree(cx).contains("ChatGPT Voice"));
    click(cx, "chatgpt-voice");
    let blocked = tree(cx);
    assert!(blocked.contains("Builder") && blocked.contains(reason));
    assert!(blocked.contains("Open Models") && !blocked.contains("Use this model"));
    assert!(!blocked.contains("for 1 hour") && !blocked.contains("any matching task"));
    fits_narrow_sheet(cx, "chatgpt-models");
    click(cx, "chatgpt-models");
    let models = tree(cx);
    assert!(models.contains("Back to Voice") && models.contains("original model"));
    assert!(models.contains("Builder") && models.contains(reason));
    assert!(models.contains("Designer") && models.contains("Studio pays"));
    assert!(!models.contains("Use this model") && !models.contains("Allow microphone"));
    f.calls(&[Request::Status]);

    press(cx, "escape");
    let back = tree(cx);
    assert!(back.contains("ChatGPT Voice") && back.contains(reason));
    assert!(back.contains("Access off") && !back.contains("for 1 hour"));
    f.calls(&[Request::Status, Request::Status]);

    // Inspecting the catalog is not consent to a replacement under the same id.
    click(cx, "chatgpt-models");
    let replacement = catalog_with(Door::Person, "Another", WITHOUT_FOLLOW_UP, None);
    f.publish(
        cx,
        task_on(replacement, "t1", 2, "builder", false, "Fix the search box"),
    );
    assert!(tree(cx).contains("Another pays"));
    press(cx, "escape");
    let stale = tree(cx);
    assert!(stale.contains("Access off") && !stale.contains("for 1 hour"));
    assert!(!stale.contains("Use this model") && !stale.contains("any matching task"));
    f.page.update(cx, |p, _| {
        assert_eq!(p.key.as_deref(), Some("t1"));
        let route = p.here.draft.route.as_ref().unwrap();
        assert_eq!(route.id, "builder");
        assert_eq!(route.payer, "Personal");
    });
    f.calls(&[Request::Status, Request::Status, Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn voice_models_scroll_by_keyboard_and_held_escape_returns_only_to_voice(cx: &mut TestAppContext) {
    let reason = "Sign in again on the host.\n".repeat(48);
    let live = catalog_with(Door::Person, "Personal", WITHOUT_FOLLOW_UP, Some(&reason));
    let (f, cx) = Fixture::mount_with(cx, live);
    cx.simulate_resize(size(px(390.), px(544.)));
    assert!(tree(cx).contains("ChatGPT Voice"));
    click(cx, "chatgpt-voice");
    assert!(tree(cx).contains("Open Models"));
    click(cx, "chatgpt-models");
    assert!(tree(cx).contains("Back to Voice"));
    let dialog = f.page.update(cx, |p, _| p.dialog.clone());
    press(cx, "shift-down");
    assert_eq!(dialog.offset().y, px(0.));
    press(cx, "down");
    assert_eq!(dialog.offset().y, -px(24.));
    press(cx, "up");
    assert_eq!(dialog.offset().y, px(0.));
    press(cx, "pagedown");
    assert!(dialog.offset().y < -px(24.));
    press(cx, "pageup");
    assert_eq!(dialog.offset().y, px(0.));
    press(cx, "end");
    assert_eq!(dialog.offset().y, -dialog.max_offset().y);
    press(cx, "home");
    assert_eq!(dialog.offset().y, px(0.));

    for is_held in [false, true] {
        cx.simulate_event(gpui::KeyDownEvent {
            keystroke: gpui::Keystroke::parse("escape").unwrap(),
            is_held,
            prefer_character_input: false,
        });
        cx.run_until_parked();
    }
    cx.simulate_event(gpui::KeyUpEvent {
        keystroke: gpui::Keystroke::parse("escape").unwrap(),
    });
    assert!(tree(cx).contains("Open Models"));
    f.page
        .update(cx, |p, _| assert!(p.here.draft.route.is_none()));
    assert!(f.port.borrow().saved.is_empty());
    f.calls(&[Request::Status, Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn a_model_becoming_ready_does_not_choose_it_for_new_work_in_voice(cx: &mut TestAppContext) {
    let live = catalog_with(Door::Person, "Personal", WITHOUT_FOLLOW_UP, Some("Offline"));
    let (f, cx) = Fixture::mount_with(cx, live);
    assert!(tree(cx).contains("ChatGPT Voice"));
    click(cx, "chatgpt-voice");
    let blocked = tree(cx);
    assert!(blocked.contains("No coding models are ready") && blocked.contains("Open Models"));
    assert!(!blocked.contains("Use this model") && !blocked.contains("for 1 hour"));
    click(cx, "chatgpt-models");
    assert!(tree(cx).contains("Offline"));
    f.publish(cx, catalog(Door::Person, "Personal"));
    assert!(!tree(cx).contains("Use this model"));
    press(cx, "escape");
    let back = tree(cx);
    assert!(back.contains("Builder") && back.contains("Use this model"));
    assert!(!back.contains("for 1 hour"));
    assert!(f.port.borrow().saved.is_empty());
    f.calls(&[Request::Status, Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn reopening_voice_in_new_work_during_disconnect_offers_models(cx: &mut TestAppContext) {
    let models = || with_alternate(with_task(2, "builder", false), "Studio");
    let (f, cx) = Fixture::mount_with(cx, models());
    f.port.borrow().active.replace(Some(focused()));
    f.select_task(cx, "t1", models());
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(tree(cx).contains("Access active"));

    // Stay in one update so the disconnect reply arrives after reopening.
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Close, w, cx);
        p.show(None, w, cx);
        p.go(None, w, cx);
        p.show_chatgpt(w, cx);
        assert!(matches!(p.chatgpt.state, State::Pending(_)));
    });
    let shown = tree(cx);
    assert!(shown.contains("Access off") && shown.contains("Use this model"));
    assert!(cx.debug_bounds("chatgpt-choose-builder").is_some());
    assert!(cx.debug_bounds("chatgpt-choose-alternate").is_some());
    assert!(!shown.contains("for 1 hour"));
    f.page
        .update(cx, |p, _| assert!(p.here.draft.route.is_none()));
    f.calls(&[Request::Status, Request::Close]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn new_work_can_choose_and_review_a_model_in_voice_before_allowing(cx: &mut TestAppContext) {
    let live = with_alternate(catalog(Door::Person, "Personal"), "Studio");
    let (f, cx) = Fixture::mount_with(cx, live);
    let mut expected = f.page.update_in(cx, |p, w, cx| {
        assert!(p.here.draft.route.is_none());
        p.here.draft.text = "Keep this unsent".into();
        p.load_editor(w, cx);
        p.here.draft.clone()
    });
    expected.route = f.port.borrow().model.route("alternate").cloned();
    cx.simulate_resize(size(px(390.), px(544.)));
    assert!(tree(cx).contains("ChatGPT Voice"));
    click(cx, "chatgpt-voice");
    press(cx, "f8");
    let choices = tree(cx);
    assert!(choices.contains("Access off") && choices.contains("Use this model"));
    let builder = "opus · high · My plan · Personal pays · US · Implementation · anthropic";
    let designer = "gemini · medium · Team plan · Studio pays · EU · Interface · google";
    assert!(choices.contains("Builder") && choices.contains(builder));
    assert!(choices.contains("Designer") && choices.contains(designer));
    assert!(!choices.contains("for 1 hour") && !choices.contains("Allow microphone"));
    for id in ["chatgpt-choose-builder", "chatgpt-choose-alternate"] {
        fits_narrow_sheet(cx, id);
    }
    click(cx, "chatgpt-choose-alternate");
    let review = tree(cx);
    assert!(review.contains("ChatGPT Voice") && review.contains("Access off"));
    assert!(review.contains("Orchard · main · 0123456789"));
    assert!(review.contains(&format!("Designer · {designer}")));
    assert!(!review.contains("Personal pays") && !review.contains("Open ChatGPT"));
    assert!(review.contains("any matching task") && review.contains("Allow for 1 hour"));
    fits_narrow_sheet(cx, "chatgpt-allow");
    assert!(f.port.borrow().saved.as_slice() == [(None, expected)]);
    f.calls(&[Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);

    click(cx, "chatgpt-allow");
    assert!(tree(cx).contains("Access active"));
    f.calls(&[
        Request::Status,
        allow_quarter(Target {
            route: "alternate".into(),
            ..target()
        }),
    ]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn stale_voice_buttons_cannot_select_or_allow_a_replacement_payer(cx: &mut TestAppContext) {
    let models = |payer| with_alternate(catalog(Door::Person, "Personal"), payer);
    let (f, cx) = Fixture::mount_with(cx, models("Studio"));
    assert!(tree(cx).contains("ChatGPT Voice"));
    click(cx, "chatgpt-voice");
    assert!(tree(cx).contains("Studio pays"));

    // The catalog moves before the press. GPUI can redraw the same button
    // with a new listener between mouse-down and mouse-up.
    f.port.borrow_mut().model = models("Another");
    click(cx, "chatgpt-choose-alternate");
    assert!(f.port.borrow().saved.is_empty());
    f.page
        .update(cx, |p, _| assert!(p.here.draft.route.is_none()));
    let stale = tree(cx);
    assert!(stale.contains("Reopen ChatGPT Voice"));
    assert!(!stale.contains("Use this model") && !stale.contains("for 1 hour"));
    f.calls(&[Request::Status]);

    // Review the new terms, then change the payer again under the Allow button.
    press(cx, "escape");
    click(cx, "chatgpt-voice");
    assert!(tree(cx).contains("Another pays"));
    click(cx, "chatgpt-choose-alternate");
    let review = tree(cx);
    assert!(review.contains("Another pays") && review.contains("Allow for 1 hour"));
    f.port.borrow_mut().model = models("Studio");
    click(cx, "chatgpt-allow");
    let stale = tree(cx);
    assert!(stale.contains("Reopen ChatGPT Voice") && !stale.contains("for 1 hour"));
    let port = f.port.borrow();
    assert_eq!(port.saved.len(), 1);
    assert_eq!(port.saved[0].1.route.as_ref().unwrap().payer, "Another");
    f.calls(&[Request::Status, Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[track_caller]
fn neutral_composer(cx: &mut VisualTestContext) {
    let shown = tree(cx);
    assert!(shown.contains("ChatGPT Voice") && !shown.contains("ChatGPT Voice ·"));
    assert!(!shown.contains("Access off") && !shown.contains("Disconnect ChatGPT"));
}

#[track_caller]
fn review_composer(cx: &mut VisualTestContext) {
    let shown = tree(cx);
    assert!(
        shown.contains("ChatGPT Voice · Review access") && shown.contains("Disconnect ChatGPT")
    );
    assert!(!shown.contains("min left") && !shown.contains("Access off"));
    assert!(!shown.contains("Access expired") && !shown.contains("At last check, ChatGPT"));
}

#[gpui::test]
fn returning_to_work_tracks_external_grants_only_after_the_first_check(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount_with(cx, with_task(2, "builder", false));
    cx.deactivate_window();
    cx.update(|w, _| w.activate_window());
    assert!(!tree(cx).contains("Disconnect ChatGPT"));
    f.calls(&[]);

    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(tree(cx).contains("Access off"));
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    cx.run_until_parked();
    cx.simulate_input("Still typing");
    // There is no host notification for a terminal grant while frontmost.
    // A previous "off" answer must not appear to be a live status.
    f.port.borrow().active.replace(Some(focused()));
    neutral_composer(cx);
    cx.deactivate_window();
    cx.simulate_visibility_change(WindowVisibility::Hidden);
    cx.update(|w, _| w.activate_window());
    cx.run_until_parked();
    f.calls(&[Request::Status]);
    cx.simulate_visibility_change(WindowVisibility::Visible);
    review_composer(cx);
    f.calls(&[Request::Status, Request::Status]);

    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(tree(cx).contains("One task only · t1"));
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    let active = tree(cx);
    assert!(
        active.contains("ChatGPT Voice · 60 min left") && active.contains("Disconnect ChatGPT")
    );
    assert!(active.contains("At last check, ChatGPT had access to task t1 only"));
    f.calls(&[Request::Status, Request::Status, Request::Status]);

    cx.deactivate_window();
    f.port.borrow().active.take();
    cx.update(|w, _| w.activate_window());
    neutral_composer(cx);
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.sheet.is_none() && p.key.is_none() && p.editor.focused(w, cx));
        assert_eq!(p.editor.text(cx), "Still typing");
        assert!(p.chatgpt.timer.is_none());
    });
    f.calls(&[
        Request::Status,
        Request::Status,
        Request::Status,
        Request::Status,
    ]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[gpui::test]
fn a_slow_composer_check_cannot_hide_a_later_revocation(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(target()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    let hold = f.hold_return(cx);
    cx.deactivate_window();
    f.port.borrow().active.take();
    cx.update(|w, _| w.activate_window());
    assert!(tree(cx).contains("Disconnect ChatGPT"));
    f.calls(&[Request::Status, Request::Status]);
    hold.release();
    neutral_composer(cx);
    f.calls(&[Request::Status, Request::Status, Request::Status]);
}

#[gpui::test]
fn a_return_during_a_discarded_check_waits_for_the_slot_after_disconnect(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(target()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    let hold = f.hold_return(cx);
    assert!(
        f.access(cx, Request::Close)
            .contains("Access off at last check")
    );
    cx.deactivate_window();
    f.port.borrow().active.replace(Some(target()));
    cx.update(|w, _| w.activate_window());
    cx.run_until_parked();
    f.calls(&[Request::Status, Request::Status, Request::Close]);
    hold.release();
    review_composer(cx);
    f.calls(&[
        Request::Status,
        Request::Status,
        Request::Close,
        Request::Status,
    ]);
}

#[gpui::test]
fn composer_checks_handle_expiry_before_or_during_an_inspection(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    for during in [false, true] {
        f.port.borrow().active.replace(Some(target()));
        f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
        cx.run_until_parked();
        f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
        assert!(
            tree(cx).contains(
                "At last check, ChatGPT had access to matching tasks in repository orchard"
            )
        );
        let hold = during.then(|| {
            f.port.borrow().active.take();
            f.hold_return(cx)
        });
        f.page.update(cx, |p, _| {
            let State::Known(status) = &mut p.chatgpt.state else {
                panic!("missing grant")
            };
            status.grant.as_mut().unwrap().expires = SystemTime::UNIX_EPOCH;
        });
        assert!(tree(cx).contains("Access expired"));
        if let Some(hold) = hold {
            hold.release();
            neutral_composer(cx);
        } else {
            // Same target, later expiry. Only an explicit review may show the new time.
            cx.deactivate_window();
            cx.update(|w, _| w.activate_window());
            review_composer(cx);
        }
    }
    f.calls(&[
        Request::Status,
        Request::Status,
        Request::Status,
        Request::Status,
    ]);
}

#[gpui::test]
fn a_composer_check_never_widens_the_last_reviewed_task(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount_with(cx, with_task(2, "builder", false));
    f.port.borrow().active.replace(Some(focused()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(tree(cx).contains("One task only · t1"));
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    cx.deactivate_window();
    f.port.borrow().active.replace(Some(target()));
    cx.update(|w, _| w.activate_window());
    review_composer(cx);
    f.page
        .update(cx, |p, _| assert!(p.chatgpt.grant().is_none()));
    f.calls(&[Request::Status, Request::Status]);
}

#[gpui::test]
fn a_failed_composer_check_keeps_disconnect_until_confirmed_off(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(target()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    f.port.borrow_mut().fail = true;
    cx.deactivate_window();
    cx.update(|w, _| w.activate_window());
    review_composer(cx);
    f.port.borrow_mut().fail = false;
    f.port.borrow().active.take();
    cx.deactivate_window();
    cx.update(|w, _| w.activate_window());
    neutral_composer(cx);
    f.calls(&[Request::Status, Request::Status, Request::Status]);
}

#[gpui::test]
fn a_hidden_voice_sheet_checks_once_when_studio_is_active_and_visible(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    cx.deactivate_window();
    cx.simulate_visibility_change(WindowVisibility::Hidden);
    f.show_task_voice(cx);
    f.publish(cx, with_task(2, "builder", false));

    // Activation can arrive before the window is visible.
    cx.update(|w, _| w.activate_window());
    awaiting_foreground(cx);
    f.calls(&[]);

    cx.simulate_visibility_change(WindowVisibility::Visible);
    let offered = f.names_task(cx, "Fix the search box", 2);
    assert!(offered.contains("Access off") && offered.contains("Allow this task for 1 hour"));
    assert!(!offered.contains("Open ChatGPT"));
    f.calls(&[Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[gpui::test]
fn dismissing_a_hidden_voice_sheet_cancels_the_check(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    cx.simulate_visibility_change(WindowVisibility::Hidden);
    f.show_task_voice(cx);
    f.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    cx.simulate_visibility_change(WindowVisibility::Visible);
    cx.run_until_parked();
    f.calls(&[]);
}

#[gpui::test]
fn reopening_inspects_again_and_older_hosts_never_imply_no_check(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow_mut().desktop_available = false;
    f.show_task_voice(cx);
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(focused()), w, cx);
    });
    cx.run_until_parked();
    f.port.borrow().checked.set(Some(true));
    f.page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    let checked = tree(cx);
    assert!(checked.contains("handled a status check") && checked.contains("One task only · t1"));
    assert!(checked.contains("In a new local chat") && !checked.contains("Open ChatGPT"));
    assert!(checked.contains(MANUAL_PROMPT));

    f.port.borrow().checked.set(None);
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Status, w, cx);
    });
    let older = tree(cx);
    assert!(older.contains("Status check unconfirmed") && older.contains("Older hosts"));
    assert!(!older.contains("No status check") && !older.contains("handled a status check"));
    assert!(older.contains("Disconnect") && !older.contains("unsent status draft"));
    f.calls(&[
        Request::Status,
        allow_quarter(focused()),
        Request::Status,
        Request::Status,
    ]);
}

#[gpui::test]
fn a_new_grant_never_inherits_an_older_host_result(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    cx.run_until_parked();
    for _ in 0..2 {
        just_opened(&f.access(cx, allow_quarter(focused())));
        f.port.borrow().checked.set(None);
        older_host(&f.access(cx, Request::Status));
        assert!(f.access(cx, Request::Close).contains("Access off"));
    }
    f.calls(&[
        Request::Status,
        allow_quarter(focused()),
        Request::Status,
        Request::Close,
        allow_quarter(focused()),
        Request::Status,
        Request::Close,
    ]);
}

#[gpui::test]
fn entry_and_return_can_each_reveal_an_older_host(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(focused()));
    f.port.borrow().checked.set(None);
    f.show_task_voice(cx);
    older_host(&tree(cx));

    f.access(cx, Request::Close);
    just_opened(&f.access(cx, allow_quarter(focused())));
    f.port.borrow().checked.set(None);
    f.page
        .update_in(cx, |p, w, cx| p.refresh_chatgpt_on_return(w, cx));
    older_host(&tree(cx));
    f.calls(&[
        Request::Status,
        Request::Close,
        allow_quarter(focused()),
        Request::Status,
    ]);
}

#[gpui::test]
fn a_new_grant_keeps_its_next_step_until_the_return_answers(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    cx.run_until_parked();
    f.access(cx, allow_quarter(focused()));
    let hold = f.hold_return(cx);
    just_opened(&tree(cx));
    hold.release();
    let checked = tree(cx);
    assert!(checked.contains("handled a status check") && !checked.contains("unconfirmed"));
    assert!(!checked.contains("Older hosts") && !says_refresh(&checked));
    f.calls(&[Request::Status, allow_quarter(focused()), Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn returning_inspects_once_in_place_without_opening_chatgpt(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let title = "Review the long list of changes to the search box. ".repeat(10);
    f.port.borrow().active.replace(Some(focused()));
    f.show_task_voice_with_text(cx, "t1", title.trim());
    cx.simulate_resize(size(px(390.), px(544.)));
    let before = tree(cx);
    assert!(before.contains(title.trim()) && before.contains("One task only · t1"));
    assert!(before.contains("No status check") && before.contains("Personal pays"));
    let name = cx.debug_bounds("chatgpt-task").unwrap();
    assert!(name.right() <= px(390.) && name.bottom() - name.top() <= px(25.));
    let disconnect = cx.debug_bounds("chatgpt-disconnect").unwrap();
    let hold = f.hold_return(cx);
    f.page.update_in(cx, |p, w, cx| {
        p.refresh_chatgpt_on_return(w, cx);
        p.voice_access(Request::Status, w, cx);
        p.observe(Event::Updated, w, cx);
    });
    let pending = tree(cx);
    assert!(pending.contains("No status check") && pending.contains("Open ChatGPT"));
    assert_eq!(cx.debug_bounds("chatgpt-disconnect").unwrap(), disconnect);
    assert!(cx.debug_bounds("open-chatgpt").unwrap().bottom() <= px(544.));
    f.calls(&[Request::Status, Request::Status]);
    hold.release();
    let after = tree(cx);
    assert!(after.contains("handled a status check") && after.contains("past activity"));
    assert!(!after.contains("No status check"));
    f.page.update_in(cx, |p, w, cx| {
        p.observe(Event::Updated, w, cx);
        p.show(None, w, cx);
        p.refresh_chatgpt_on_return(w, cx);
    });
    cx.run_until_parked();
    assert_eq!(f.port.borrow().launches.get(), 0);
    f.calls(&[Request::Status, Request::Status, Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn disconnect_preempts_a_return_even_if_the_same_target_is_allowed_again(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(target()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    let hold = f.hold_return(cx);
    click(cx, "chatgpt-disconnect");
    assert!(tree(cx).contains("Access off"));
    click(cx, "chatgpt-allow");
    hold.release();
    let shown = tree(cx);
    assert!(
        shown.contains("Status check unconfirmed") && !shown.contains("handled a status check")
    );
    just_opened(&shown);
    f.calls(&[
        Request::Status,
        Request::Status,
        Request::Close,
        allow_quarter(target()),
    ]);
}

#[gpui::test]
fn reopening_during_a_read_waits_for_a_fresh_inspection(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(target()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    let hold = f.hold_return(cx);
    f.port.borrow().checked.set(Some(false));
    f.page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    assert!(!tree(cx).contains("Open ChatGPT"));
    f.calls(&[Request::Status, Request::Status]);
    hold.release();
    let reopened = tree(cx);
    assert!(reopened.contains("No status check") && !reopened.contains("handled a status check"));
    f.calls(&[Request::Status, Request::Status, Request::Status]);
}

#[gpui::test]
fn a_reopened_voice_sheet_waits_for_activation_when_the_old_read_finishes(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(focused()));
    f.show_task_voice(cx);
    cx.run_until_parked();
    let hold = f.hold_return(cx);
    cx.deactivate_window();
    f.page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    f.port.borrow().active.take();
    hold.release();
    awaiting_foreground(cx);
    f.calls(&[Request::Status, Request::Status]);

    cx.update(|w, _| w.activate_window());
    assert!(tree(cx).contains("Access off"));
    f.calls(&[Request::Status, Request::Status, Request::Status]);
    assert_eq!(f.port.borrow().launches.get(), 0);
}

#[gpui::test]
fn a_return_cannot_reveal_a_replacement_grant_or_revive_an_expired_one(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(focused()));
    f.show_task_voice(cx);
    cx.run_until_parked();
    f.port.borrow().active.replace(Some(target()));
    f.port.borrow().checked.set(Some(true));
    f.page
        .update_in(cx, |p, w, cx| p.refresh_chatgpt_on_return(w, cx));
    let changed = tree(cx);
    assert!(changed.contains("Access unknown") && changed.contains("Disconnect"));
    assert!(!changed.contains("any matching task") && !changed.contains("handled a status check"));
    f.page.update_in(cx, |p, w, cx| {
        p.refresh_chatgpt_on_return(w, cx); // Unknown access requires a manual check.
        p.voice_access(Request::Status, w, cx);
    });
    assert!(tree(cx).contains("any matching task"));
    let hold = f.hold_return(cx);
    f.page.update(cx, |p, _| {
        let State::Known(status) = &mut p.chatgpt.state else {
            panic!("missing grant")
        };
        status.grant.as_mut().unwrap().expires = SystemTime::UNIX_EPOCH;
    });
    hold.release();
    let expired = tree(cx);
    assert!(expired.contains("Access expired") && !expired.contains("Open ChatGPT"));
    f.page
        .update_in(cx, |p, w, cx| p.refresh_chatgpt_on_return(w, cx));
    f.calls(&[
        Request::Status,
        Request::Status,
        Request::Status,
        Request::Status,
    ]);
}

#[gpui::test]
fn a_late_read_cannot_outlive_a_host_disconnect_and_resume(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.refresh_chatgpt_on_return(w, cx); // Access is off.
        p.voice_access(allow_quarter(target()), w, cx);
    });
    cx.run_until_parked();
    let hold = f.hold_return(cx);
    f.port.borrow_mut().model.disconnect();
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    f.port.borrow_mut().model = catalog(Door::Person, "Personal");
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    hold.release();
    let shown = tree(cx);
    assert!(shown.contains("Access unknown") && shown.contains("Disconnect"));
    assert!(!shown.contains("handled a status check") && !shown.contains("Open ChatGPT"));
    f.calls(&[Request::Status, allow_quarter(target()), Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn disconnect_stays_reachable_during_a_slow_launch(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(target()), w, cx)
    });
    cx.run_until_parked();
    f.port.borrow_mut().hold_launch = true;
    f.page.update_in(cx, |p, w, cx| {
        p.open_chatgpt(w, cx);
        p.open_chatgpt(w, cx);
    });
    assert_eq!(f.port.borrow().launches.get(), 1);
    cx.simulate_resize(size(px(390.), px(544.)));
    assert!(tree(cx).contains("Disconnect"));
    let bounds = cx.debug_bounds("chatgpt-disconnect").unwrap();
    assert!(bounds.top() >= px(44.) && bounds.bottom() <= px(544.));
    cx.simulate_click(bounds.center(), Default::default());
    assert!(tree(cx).contains("Access off"));
    f.calls(&[Request::Status, allow_quarter(target()), Request::Close]);
}

#[gpui::test]
fn a_changed_payer_or_disconnection_invalidates_the_open_sheet(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(tree(cx).contains("Allow for 1 hour"));
    f.port.borrow_mut().model = catalog(Door::Person, "Another");
    f.page.update_in(cx, |p, w, cx| {
        p.observe(Event::Updated, w, cx);
        p.voice_access(allow_quarter(target()), w, cx);
    });
    assert!(!tree(cx).contains("Allow for 1 hour"));
    f.port.borrow_mut().model.disconnect();
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert!(tree(cx).contains("Access unknown"));
    f.calls(&[Request::Status]);
}

#[gpui::test]
fn an_unknown_outcome_cannot_authorize_and_back_preserves_the_draft(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow_mut().fail = true;
    f.page.update_in(cx, |p, w, cx| {
        p.here.draft.text = "private draft".into();
        p.load_editor(w, cx);
        p.show_chatgpt(w, cx);
        p.voice_access(Request::Status, w, cx);
    });
    let unknown = tree(cx);
    assert!(unknown.contains("Access unknown") && !unknown.contains("Allow for 1 hour"));
    f.port.borrow_mut().fail = false;
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(target()), w, cx);
        p.voice_access(Request::Close, w, cx);
        p.show(None, w, cx);
    });
    cx.run_until_parked();
    f.page
        .update(cx, |p, _| assert_eq!(p.here.draft.text, "private draft"));
    f.calls(&[Request::Status, Request::Close]);
}

#[gpui::test]
fn no_access_from_an_agent_frame(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Frame);
    assert!(!tree(cx).contains("ChatGPT Voice"));
    f.calls(&[]);
}

#[test]
fn countdown_reaches_zero_without_scheduling_another_wakeup() {
    let now = SystemTime::UNIX_EPOCH;
    for (seconds, minutes, delay) in [(3600, 60, 60), (61, 2, 1), (60, 1, 60), (1, 1, 1)] {
        assert_eq!(
            countdown(now + Duration::from_secs(seconds), now),
            Some((minutes, Duration::from_secs(delay))),
        );
    }
    assert!(countdown(now, now).is_none());
    assert!(countdown(now, now + Duration::from_secs(1)).is_none());
}

#[gpui::test]
fn the_same_route_id_cannot_transfer_active_access_to_a_different_payer(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(target()), w, cx)
    });
    assert!(tree(cx).contains("Access active"));
    f.port.borrow().checked.set(Some(true));
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Status, w, cx);
    });
    assert!(tree(cx).contains("handled a status check"));
    f.port.borrow_mut().model = catalog(Door::Person, "Another");
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    let text = tree(cx);
    assert!(text.contains("Access unknown") && !text.contains("Access active"));
    assert!(text.contains("Disconnect") && !text.contains("handled a status check"));
    assert!(!text.contains("Open ChatGPT") && !text.contains("unconfirmed"));
    f.calls(&[Request::Status, allow_quarter(target()), Request::Status]);
}

#[gpui::test]
fn a_late_click_cannot_open_chatgpt_after_expiry(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(allow_quarter(target()), w, cx)
    });
    assert!(tree(cx).contains("Open ChatGPT"));
    f.port.borrow().checked.set(Some(true));
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Status, w, cx);
    });
    assert!(tree(cx).contains("handled a status check"));
    f.page.update_in(cx, |p, w, cx| {
        let State::Known(status) = &mut p.chatgpt.state else {
            panic!("missing grant")
        };
        status.grant.as_mut().unwrap().expires = SystemTime::UNIX_EPOCH;
        p.open_chatgpt(w, cx);
    });
    let expired = tree(cx);
    assert!(expired.contains("Access expired") && expired.contains("Disconnect"));
    assert!(!expired.contains("Open ChatGPT") && !expired.contains("handled a status check"));
    assert!(!expired.contains("No status check") && !expired.contains("unconfirmed"));
    assert_eq!(f.port.borrow().launches.get(), 0);
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Close, w, cx);
    });
    assert!(tree(cx).contains("Access off"));
    f.calls(&[
        Request::Status,
        allow_quarter(target()),
        Request::Status,
        Request::Close,
    ]);
}

#[gpui::test]
fn voice_guidance_follows_the_granted_task_after_a_check(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    cx.run_until_parked();
    let opened = f.access(cx, allow_quarter(focused()));
    assert!(opened.contains("Match the reply") && !opened.contains("decide about the branch"));
    let unchecked = f.access(cx, Request::Status);
    assert!(unchecked.contains("Send it or use Voice") && !unchecked.contains("New chat"));

    // A status check says nothing about the task selected behind the sheet.
    f.port.borrow().checked.set(Some(true));
    f.page.update_in(cx, |p, w, cx| {
        p.go(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    let checked = tree(cx);
    assert!(checked.contains("same chat") && checked.contains("decide about the branch in Studio"));
    assert!(
        checked.contains("Open ChatGPT · New chat") && !checked.contains("Send it or use Voice")
    );
    assert!(checked.contains("past activity") && !checked.contains("start or continue work"));

    f.publish(cx, with_task(2, "builder", true));
    let created = tree(cx);
    explains_branch(&created);
    assert!(created.contains("Which branch and commit did Studio record?"));
    assert!(!created.contains("decide about the branch"));
    assert_eq!(f.port.borrow().launches.get(), 0);
    f.calls(&[
        Request::Status,
        allow_quarter(focused()),
        Request::Status,
        Request::Status,
    ]);
}

#[test]
fn voice_guidance_respects_queue_capacity_and_held_message_recovery() {
    let model = followed_up(WITH_FOLLOW_UP, &["Fix the search box"]);
    let next = |task: &Task| WorkingPage::<Fake>::voice_next_step(&model, task);
    let mut task = model.task("t1").unwrap().clone();
    task.decision = None;
    task.phase = Phase::Review;
    assert!(next(&task).contains("give a follow-up on this task"));
    task.phase = Phase::Working;
    task.runs.push(studio_model::Run {
        id: "run".into(),
        flow: studio_model::Flow::Attempt,
        revision: task.revision,
        candidate: None,
        reference: None,
        status: studio_model::RunStatus::Acknowledged,
        withdrawn: false,
        at: 1,
    });
    assert!(next(&task).contains("Queue this"));
    let older = catalog(Door::Person, "Personal");
    for phase in [Phase::Starting, Phase::Working, Phase::Checking] {
        task.phase = phase;
        assert_eq!(
            WorkingPage::<Fake>::voice_next_step(&older, &task),
            "Ask “How’s this task going?” for a quick update."
        );
    }
    task.phase = Phase::Working;
    task.text = "x".repeat(MAX_TEXT_BYTES - FOLLOW_UP_SEPARATOR.len());
    assert!(next(&task).contains("request is full"));

    task.text = "Fix the search box".into();
    task.queued = Some(studio_model::Queued {
        id: "q1".into(),
        text: "Private instruction".into(),
        held: false,
    });
    assert!(next(&task).contains("Did the queued follow-up start?"));
    task.queued.as_mut().unwrap().held = true;
    task.runs.clear();
    task.phase = Phase::Stopped;
    let held = next(&task);
    assert!(held.contains("Use in draft if shown") && held.contains("Copy before removing"));
    assert!(!held.contains("Private instruction"));
    assert!(!WorkingPage::<Fake>::voice_next_step(&older, &task).contains("Use in draft"));

    task.phase = Phase::Failed;
    assert!(next(&task).contains("held follow-up") && !next(&task).contains("Use in draft"));
    task.queued = None;
    assert!(next(&task).contains("failure in Studio"));
    task.problem = Some("reference_incomplete".into());
    assert!(next(&task).contains("source references"));
}

const CLOUD_ID: &str = "a1b2c3d4abcdef0123456789abcdef0123456789abcdef0123456789abcdef01";

fn cloud_json() -> String {
    format!(
        r#"{{"status":"exited","code":123,"confirmation":"{CLOUD_ID}","source":"saved_report","historical":true,"guidance":"private text"}}"#
    )
}

#[test]
fn cloud_paste_accepts_only_one_small_exit_record() {
    let parse = |text| cloud_confirmation(&ClipboardItem::new_string(text));
    let json = cloud_json();
    assert_eq!(parse(json.clone()).as_deref(), Some(CLOUD_ID));
    let sent = format!(
        r#"{{"status":"exited","code":0,"confirmation":"{CLOUD_ID}","source":"this_call"}}"#
    );
    assert_eq!(parse(format!(" {sent}\n")).as_deref(), Some(CLOUD_ID));
    assert_eq!(parse(format!("{sent:4096}")).as_deref(), Some(CLOUD_ID));
    for invalid in [
        "pairing-token".into(),
        CLOUD_ID.into(),
        format!("{sent:4097}"),
        format!("{sent}\n{sent}"),
        format!(r#"["exited",0,"{CLOUD_ID}"]"#),
        json.replace("exited", "preview"),
        json.replace("exited", "unknown"),
        json.replace(r#""code":123,"#, ""),
        json.replace("123,", "-1,"),
        json.replace("123,", "124,"),
        json.replace("123,", "1.0,"),
        json.replace("123,", r#""0","#),
        json.replace("123,", r#"123,"code":0,"#),
        json.replace(CLOUD_ID, "pairing-token"),
        json.replace(CLOUD_ID, &CLOUD_ID.to_uppercase()),
        json.replace(CLOUD_ID, &CLOUD_ID[1..]),
        json.replace(CLOUD_ID, &format!("{CLOUD_ID}0")),
        json.replace(CLOUD_ID, &"g".repeat(64)),
        json.replace("guidance", "token"),
        json.replace("confirmation", "missing"),
    ] {
        assert!(parse(invalid).is_none());
    }
    let multiple = ClipboardItem {
        entries: vec![sent.into(), " ".to_owned().into()],
    };
    assert!(cloud_confirmation(&multiple).is_none());
}

#[cfg(debug_assertions)]
impl Fixture {
    fn cloud_sheet(&self, cx: &mut VisualTestContext) {
        self.port.borrow_mut().cloud = Some(FakeCloud {
            answer: RefCell::new(Some(CloudPreview {
                code: 7,
                ticket: "b".repeat(64),
            })),
            ..Default::default()
        });
        self.port.borrow().active.replace(Some(focused()));
        self.show_task_voice(cx);
        assert!(tree(cx).contains("Paste Cloud result"));
        cx.write_to_clipboard(ClipboardItem::new_string(cloud_json()));
    }

    fn hold_cloud_preview(
        &self,
        cx: &mut VisualTestContext,
        answer: Option<CloudPreview>,
    ) -> Rc<HeldRead> {
        let hold = Rc::new(HeldRead::default());
        {
            let port = self.port.borrow();
            let cloud = port.cloud.as_ref().unwrap();
            cloud.hold_preview.replace(Some(hold.clone()));
            cloud.answer.replace(answer);
        }
        click(cx, "chatgpt-cloud-paste");
        let checking = tree(cx);
        assert!(checking.contains("Checking the local record"));
        assert!(!checking.contains("Share exit code") && !checking.contains("Exit code 123"));
        assert!(self.shares().is_empty());
        hold
    }

    fn shares(&self) -> Vec<(Subject, SystemTime, String, String)> {
        self.port
            .borrow()
            .cloud
            .as_ref()
            .unwrap()
            .calls
            .borrow()
            .clone()
    }
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_paste_previews_the_hosts_code_and_share_pins_the_displayed_turn(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    f.publish(cx, with_task(3, "builder", false));
    let sheet = tree(cx);
    assert!(sheet.contains("Smithers Cloud · Revision 3"));
    assert!(sheet.contains("doesn’t verify tests or change the project"));
    assert!(sheet.contains("until this task changes or access ends. Disconnect ends sharing."));
    assert!(!sheet.contains("Share exit code") && !sheet.contains(&CLOUD_ID[..8]));
    assert!(
        f.port
            .borrow()
            .cloud
            .as_ref()
            .unwrap()
            .previews
            .borrow()
            .is_empty()
    );
    click(cx, "chatgpt-cloud-paste");
    let preview = tree(cx);
    assert!(preview.contains("Receipt a1b2c3d4…") && preview.contains("Share exit code"));
    assert!(preview.contains("Exit code 7 · Revision 3"));
    assert!(!preview.contains(&"b".repeat(8)));
    assert!(!preview.contains(CLOUD_ID) && !preview.contains("private text"));
    assert!(
        !preview.to_lowercase().contains("exit code 123") && !preview.contains("Exit code shared")
    );
    assert!(f.shares().is_empty());
    assert_eq!(
        cx.read_from_clipboard().unwrap().text().unwrap(),
        cloud_json()
    );
    // The clipboard can change while the person reviews. Never read it again on Share.
    cx.write_to_clipboard(ClipboardItem::new_string("private now".into()));
    click(cx, "chatgpt-cloud-share");
    let shared = tree(cx);
    assert!(shared.contains("Exit code shared") && shared.contains("Access active"));
    assert!(!shared.contains("Share exit code") && !shared.contains("private now"));
    let port = f.port.borrow();
    assert_eq!(
        port.cloud.as_ref().unwrap().previews.borrow().as_slice(),
        [(
            port.model.task("t1").unwrap().binding(),
            port.expires.get(),
            CLOUD_ID.into()
        )]
    );
    assert_eq!(
        f.shares(),
        [(
            port.model.task("t1").unwrap().binding(),
            port.expires.get(),
            CLOUD_ID.into(),
            "b".repeat(64)
        )]
    );
    assert_eq!(
        cx.read_from_clipboard().unwrap().text().unwrap(),
        "private now"
    );
    assert_eq!(port.launches.get(), 0);
    assert!(port.saved.is_empty());
    f.calls(&[Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_paste_replaces_the_preview_and_a_refusal_never_changes_access(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    click(cx, "chatgpt-cloud-paste");
    cx.write_to_clipboard(ClipboardItem::new_string("private token".into()));
    click(cx, "chatgpt-cloud-paste");
    let bad = tree(cx);
    assert!(bad.contains("Copy the full JSON"));
    assert!(!bad.contains("private token") && !bad.contains("Share exit code"));
    assert!(!bad.contains(&CLOUD_ID[..8]) && f.shares().is_empty());
    assert_eq!(
        f.port
            .borrow()
            .cloud
            .as_ref()
            .unwrap()
            .previews
            .borrow()
            .len(),
        1
    );
    f.port.borrow().cloud.as_ref().unwrap().fail.set(true);
    cx.write_to_clipboard(ClipboardItem::new_string(cloud_json()));
    click(cx, "chatgpt-cloud-paste");
    click(cx, "chatgpt-cloud-share");
    let refused = tree(cx);
    assert!(refused.contains("Sharing unconfirmed") && refused.contains("Access active"));
    assert!(!refused.contains("Exit code shared") && !refused.contains(&CLOUD_ID[..8]));
    assert_eq!(f.shares().len(), 1);
    f.calls(&[Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_failed_or_malformed_previews_cannot_offer_sharing(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    for answer in [
        None,
        Some(CloudPreview {
            code: 124,
            ticket: "a".repeat(64),
        }),
        Some(CloudPreview {
            code: 0,
            ticket: "a".repeat(63),
        }),
        Some(CloudPreview {
            code: 0,
            ticket: "B".repeat(64),
        }),
        Some(CloudPreview {
            code: 0,
            ticket: "g".repeat(64),
        }),
    ] {
        let hold = f.hold_cloud_preview(cx, answer);
        hold.release();
        let refused = tree(cx);
        assert!(
            refused.contains("couldn’t match this receipt") && refused.contains("Access active")
        );
        assert!(!refused.contains("Share exit code") && !refused.contains("Exit code "));
        assert!(!refused.contains(&CLOUD_ID[..8]) && f.shares().is_empty());
    }
    f.calls(&[Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_only_the_latest_paste_can_supply_a_preview_and_ticket(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    let first = f.hold_cloud_preview(
        cx,
        Some(CloudPreview {
            code: 5,
            ticket: "d".repeat(64),
        }),
    );
    let replacement = "e".repeat(64);
    cx.write_to_clipboard(ClipboardItem::new_string(
        cloud_json().replace(CLOUD_ID, &replacement),
    ));
    let second = f.hold_cloud_preview(
        cx,
        Some(CloudPreview {
            code: 0,
            ticket: "f".repeat(64),
        }),
    );
    second.release();
    let latest = tree(cx);
    assert!(latest.contains("Receipt eeeeeeee… · Exit code 0 · Revision 2"));
    first.release();
    let stable = tree(cx);
    assert!(stable.contains("Receipt eeeeeeee… · Exit code 0 · Revision 2"));
    assert!(!stable.contains("Exit code 5") && !stable.contains(&"f".repeat(8)));
    assert!(f.shares().is_empty());
    click(cx, "chatgpt-cloud-share");
    assert_eq!(
        f.shares(),
        [(
            focused().focus.unwrap(),
            f.port.borrow().expires.get(),
            replacement,
            "f".repeat(64)
        )]
    );
    f.calls(&[Request::Status]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_late_previews_cannot_survive_a_new_revision_or_disconnect(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    let answer = Some(CloudPreview {
        code: 10,
        ticket: "d".repeat(64),
    });
    let old = f.hold_cloud_preview(cx, answer.clone());
    f.publish(cx, with_task(3, "builder", false));
    old.release();
    let newer = tree(cx);
    assert!(newer.contains("Smithers Cloud · Revision 3") && !newer.contains("Share exit code"));
    assert!(!newer.contains("Exit code 10"));
    let pending = f.hold_cloud_preview(cx, answer);
    click(cx, "chatgpt-disconnect");
    pending.release();
    let off = tree(cx);
    assert!(off.contains("Access off") && !off.contains("Smithers Cloud"));
    assert!(!off.contains("Exit code 10") && f.shares().is_empty());
    f.calls(&[Request::Status, Request::Close]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_preview_is_discarded_on_turn_change_close_and_replacement_grant(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    click(cx, "chatgpt-cloud-paste");
    let point = cx.debug_bounds("chatgpt-cloud-share").unwrap().center();
    cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
    // A click can arrive before Studio observes the host update.
    f.port.borrow_mut().model = with_task(3, "builder", false);
    cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
    f.publish(cx, with_task(3, "builder", false));
    assert!(!tree(cx).contains("Share exit code"));
    f.page.update(cx, |p, _| assert!(p.chatgpt.cloud.is_none()));
    click(cx, "chatgpt-cloud-paste");
    press(cx, "escape");
    f.page.update(cx, |p, _| {
        assert!(p.sheet.is_none() && p.chatgpt.cloud.is_none())
    });
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(!tree(cx).contains("Share exit code"));
    click(cx, "chatgpt-cloud-paste");
    f.port
        .borrow()
        .expires
        .set(SystemTime::now() + Duration::from_secs(600));
    click(cx, "chatgpt-refresh");
    let changed = tree(cx);
    assert!(changed.contains("Access unknown") && !changed.contains("Smithers Cloud"));
    f.page.update(cx, |p, _| assert!(p.chatgpt.cloud.is_none()));
    assert!(f.shares().is_empty());
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_preview_lasts_only_for_the_exact_sealed_candidate_and_live_host(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    let altered = |sealed| {
        let mut model = with_task(2, "builder", false);
        let mut task = model.task("t1").unwrap().clone();
        task.rev += 1;
        task.decision = None;
        if sealed {
            task.candidate.as_mut().unwrap().tree = "a".repeat(40);
            task.phase = Phase::Review;
        } else {
            task.candidate = None;
            task.proofs.clear();
            task.phase = Phase::Working;
        }
        let row = serde_json::to_value(&task).unwrap();
        model
            .apply(HostFrame::Delta {
                epoch: "e1".into(),
                from: "c2".into(),
                to: "c3".into(),
                changes: vec![studio_wire::Change {
                    table: "task".into(),
                    id: task.id,
                    rev: task.rev,
                    row: Some(row.as_object().unwrap().clone()),
                }],
            })
            .unwrap();
        model
    };
    click(cx, "chatgpt-cloud-paste");
    f.publish(cx, altered(true));
    let changed = tree(cx);
    assert!(changed.contains("Paste Cloud result") && !changed.contains("Share exit code"));
    f.page.update(cx, |p, _| assert!(p.chatgpt.cloud.is_none()));
    f.publish(cx, altered(false));
    let unsealed = tree(cx);
    assert!(unsealed.contains("Access active") && !unsealed.contains("Smithers Cloud"));
    f.publish(cx, with_task(2, "builder", false));
    assert!(tree(cx).contains("Paste Cloud result"));
    click(cx, "chatgpt-cloud-paste");
    assert!(tree(cx).contains("Share exit code"));
    let mut offline = with_task(2, "builder", false);
    offline.disconnect();
    f.publish(cx, offline);
    assert!(!tree(cx).contains("Smithers Cloud"));
    f.page.update(cx, |p, _| assert!(p.chatgpt.cloud.is_none()));
    assert!(f.shares().is_empty());
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_sharing_needs_a_capable_port_and_the_granted_task_in_front(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow().active.replace(Some(focused()));
    f.show_task_voice(cx);
    assert!(!tree(cx).contains("Smithers Cloud"));
    f.port.borrow_mut().cloud = Some(FakeCloud::default());
    f.page.update_in(cx, |p, w, cx| {
        p.go(None, w, cx);
        p.show_chatgpt(w, cx);
    });
    let other = tree(cx);
    assert!(other.contains("Show task") && !other.contains("Smithers Cloud"));
    click(cx, "chatgpt-show-task");
    f.port.borrow().active.replace(Some(target()));
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    let repo = tree(cx);
    assert!(repo.contains("Access active") && !repo.contains("Smithers Cloud"));
    assert!(f.shares().is_empty());
}

#[cfg(debug_assertions)]
#[gpui::test]
fn cloud_sharing_stays_reachable_by_keyboard_and_never_blocks_disconnect(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.cloud_sheet(cx);
    let hold = Rc::new(HeldRead::default());
    f.port
        .borrow()
        .cloud
        .as_ref()
        .unwrap()
        .hold
        .replace(Some(hold.clone()));
    cx.simulate_resize(size(px(390.), px(544.)));
    for _ in 0..5 {
        press(cx, "tab"); // Back, Refresh, Disconnect, Open ChatGPT, Paste.
    }
    fits_narrow_sheet(cx, "chatgpt-cloud-paste");
    press(cx, "enter");
    press(cx, "tab");
    fits_narrow_sheet(cx, "chatgpt-cloud-share");
    press(cx, "enter");
    assert!(tree(cx).contains("Sharing the exit code"));
    assert_eq!(f.shares().len(), 1);
    cx.simulate_resize(size(px(1280.), px(1000.)));
    cx.run_until_parked();
    click(cx, "chatgpt-disconnect");
    assert!(tree(cx).contains("Access off"));
    hold.release();
    let off = tree(cx);
    assert!(!off.contains("Smithers Cloud") && !off.contains("Exit code shared"));
    f.calls(&[Request::Status, Request::Close]);
}
