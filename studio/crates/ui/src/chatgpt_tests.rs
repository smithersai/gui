use super::*;
use gpui::{Entity, TestAppContext, VisualTestContext, size};
use std::cell::Cell;
use studio_wire::{HostFrame, Json, Proto, Row};

const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
const COMMAND: &str = "registration command from the native adapter";
const PATCH: &str = "diff --git a/find b/find\n--- a/find\n+++ b/find\n@@ -1 +1 @@\n-old\n+new\n";
const PATCH_DIGEST: &str = "5c1eede666746e3d46a75d3c4f55b1dfa25f9d4fca9758a5c5d115bf54861598";

fn catalog(door: Door, payer: &str) -> Model {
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
            ("ready", true.into()),
            ("reason", Json::Null),
        ],
    );
    let mut live = Model::default();
    live.apply(HostFrame::Welcome {
        proto: Proto,
        door,
        epoch: "e1".into(),
        capabilities: vec![studio_wire::Capability {
            id: "task.layout".into(),
            state: studio_wire::CapabilityState::Proven,
        }],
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
    let mut live = catalog(Door::Person, "Personal");
    let example = include_str!("../../../protocol/TASKS.md")
        .split_once("```row\n")
        .unwrap()
        .1
        .lines()
        .next()
        .unwrap();
    let mut delta = studio_wire::decode_host(format!(
        r#"{{"changes":[{{"id":"t1","rev":5,"row":{example},"table":"task"}}],"epoch":"e1","from":"c1","t":"delta","to":"c2"}}"#
    ))
    .unwrap();
    let HostFrame::Delta { changes, .. } = &mut delta else {
        unreachable!()
    };
    let task = changes[0].row.as_mut().unwrap();
    task["candidate"]["diff"] = PATCH_DIGEST.into();
    task["plan"]["route"]["id"] = route.into();
    task.insert("revision".into(), revision.into());
    task.insert("updated".into(), revision.into());
    task.insert("text".into(), "Fix the search box".into());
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

struct Fake {
    model: Model,
    calls: RefCell<Vec<Request>>,
    active: RefCell<Option<Target>>,
    checked: Cell<Option<bool>>,
    desktop_available: bool,
    launches: Cell<usize>,
    hold_launch: bool,
    fail: bool,
}

impl Access for Fake {
    fn request(&self, request: Request) -> Reply {
        match &request {
            Request::Open(target) => *self.active.borrow_mut() = Some(target.clone()),
            Request::Close => {
                *self.active.borrow_mut() = None;
                self.checked.set(Some(false));
            }
            Request::Status => {}
        }
        let grant = self.active.borrow().clone().map(|target| Grant {
            target,
            expires: SystemTime::now() + Duration::from_secs(3570),
            status_checked: match &request {
                Request::Status => self.checked.get(),
                _ => None,
            },
        });
        self.calls.borrow_mut().push(request);
        Box::pin(std::future::ready((!self.fail).then_some(Status {
            grant,
            connect: COMMAND.into(),
        })))
    }

    fn desktop(&self) -> Option<&dyn Desktop> {
        self.desktop_available.then_some(self)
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
    fn save(&mut self, _: Option<&str>, _: &Draft, _: u64) -> Result<(), String> {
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
        let port = Rc::new(RefCell::new(Fake {
            model: catalog(door, "Personal"),
            calls: RefCell::default(),
            active: RefCell::default(),
            checked: Cell::new(Some(false)),
            desktop_available: true,
            launches: Cell::default(),
            hold_launch: false,
            fail: false,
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
        self.port.borrow_mut().model = with_task(2, "builder", false);
        self.page.update_in(cx, |p, w, cx| {
            p.go(Some("t1".into()), w, cx);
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
            p.show_chatgpt(w, cx);
        });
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
        p.voice_access(Request::Open(target()), w, cx);
        p.voice_access(Request::Close, w, cx);
    });
    assert!(tree(cx).contains("Allow for 1 hour"));
    f.calls(&[
        Request::Status,
        Request::Open(focused()),
        Request::Status,
        Request::Close,
    ]);
}

#[gpui::test]
fn a_task_with_a_branch_can_disconnect_but_cannot_grant_access(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.show_task_voice(cx);
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Open(focused()), w, cx)
    });
    assert!(tree(cx).contains("Access active"));
    f.port.borrow_mut().model = with_task(2, "builder", true);
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert!(tree(cx).contains("Disconnect"));
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Close, w, cx);
    });
    let closed = tree(cx);
    assert!(closed.contains("This task already has a branch."));
    assert!(!closed.contains("for 1 hour") && !closed.contains("any matching task"));
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Open(focused()), w, cx);
        p.voice_access(Request::Open(target()), w, cx);
    });
    f.calls(&[Request::Status, Request::Open(focused()), Request::Close]);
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
            p.voice_access(Request::Open(focused()), w, cx);
            p.voice_access(Request::Open(target()), w, cx);
        });
        let stale = tree(cx);
        assert!(!stale.contains("for 1 hour") && !stale.contains("any matching task"));
    }
    f.page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        p.here.draft.route = p.port.borrow().model.route("builder").cloned();
        p.show_chatgpt(w, cx);
    });
    assert!(!tree(cx).contains("for 1 hour"));
    f.calls(&[Request::Status, Request::Status]);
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
    cx.simulate_event(gpui::KeyDownEvent {
        keystroke: gpui::Keystroke::parse("f8").unwrap(),
        is_held: false,
        prefer_character_input: false,
    });
    let setup = tree(cx);
    assert!(setup.contains("One-time setup") && !setup.contains("Allow microphone"));
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "keep");
    click(cx, "chatgpt-copy");
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), COMMAND);
    assert!(tree(cx).contains("Command copied"));
    f.calls(&[Request::Status]);
    cx.simulate_resize(size(px(1280.), px(810.)));
    let shown = tree(cx);
    assert!(shown.contains("Orchard") && shown.contains("Personal pays"));
    assert!(shown.contains("Only you can approve") && shown.contains("Allow for 1 hour"));
    assert!(!shown.contains("suggest a view"));
    assert!(!shown.contains("Open ChatGPT"));
    click(cx, "chatgpt-allow");
    let active = tree(cx);
    assert!(active.contains("min left") && active.contains("Disconnect"));
    assert!(active.contains("fresh local chat") && active.contains("unsent status draft"));
    assert!(active.contains("Status check unconfirmed") && active.contains("Refresh here"));
    assert!(!active.contains(COMMAND) && !active.contains("codex://"));
    assert!(!active.contains("Allow for 1 hour") && active.contains("Open ChatGPT"));
    assert_eq!(f.port.borrow().launches.get(), 0);
    f.port.borrow_mut().fail = true;
    click(cx, "open-chatgpt");
    let failure = tree(cx);
    assert!(failure.contains("Applications") && failure.contains("Disconnect"));
    f.port.borrow_mut().fail = false;
    click(cx, "open-chatgpt");
    let opened = tree(cx);
    assert!(!opened.contains("Applications") && opened.contains("Status check unconfirmed"));
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), COMMAND);
    assert_eq!(f.port.borrow().launches.get(), 2);
    click(cx, "chatgpt-disconnect");
    let ended = tree(cx);
    assert!(ended.contains("Access off") && !ended.contains("Open ChatGPT"));
    f.calls(&[Request::Status, Request::Open(target()), Request::Close]);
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

    click(cx, "chatgpt-refresh");
    let unchecked = tree(cx);
    assert!(unchecked.contains("No status check at last refresh"));
    assert!(unchecked.contains("If an older chat stalls") && unchecked.contains("Open ChatGPT"));
    f.port.borrow().checked.set(Some(true));
    assert!(tree(cx).contains("No status check at last refresh"));
    f.calls(&[Request::Status, Request::Open(target()), Request::Status]);

    click(cx, "chatgpt-refresh");
    let checked = tree(cx);
    assert!(checked.contains("Studio handled a status check after you allowed access"));
    assert!(checked.contains("past activity") && checked.contains("whether a reply arrived"));
    assert!(checked.contains("repository and task") && checked.contains("Disconnect"));
    assert!(!checked.contains("No status check") && !checked.contains("unconfirmed"));
    assert_eq!(f.port.borrow().launches.get(), 0);
    click(cx, "chatgpt-disconnect");
    let closed = tree(cx);
    assert!(closed.contains("Access off") && !closed.contains("handled a status check"));
    assert!(!closed.contains("Open ChatGPT") && !closed.contains("status draft"));

    click(cx, "chatgpt-allow");
    assert!(tree(cx).contains("Status check unconfirmed"));
    click(cx, "chatgpt-refresh");
    assert!(tree(cx).contains("No status check at last refresh"));
    f.calls(&[
        Request::Status,
        Request::Open(target()),
        Request::Status,
        Request::Status,
        Request::Close,
        Request::Open(target()),
        Request::Status,
    ]);
}

#[gpui::test]
fn reopening_inspects_again_and_older_hosts_never_imply_no_check(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.port.borrow_mut().desktop_available = false;
    f.show_task_voice(cx);
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Open(focused()), w, cx);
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
        Request::Open(focused()),
        Request::Status,
        Request::Status,
    ]);
}

#[cfg(debug_assertions)]
#[gpui::test]
fn disconnect_stays_reachable_during_a_slow_launch(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Open(target()), w, cx)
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
    f.calls(&[Request::Status, Request::Open(target()), Request::Close]);
}

#[gpui::test]
fn a_changed_payer_or_disconnection_invalidates_the_open_sheet(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    assert!(tree(cx).contains("Allow for 1 hour"));
    f.port.borrow_mut().model = catalog(Door::Person, "Another");
    f.page.update_in(cx, |p, w, cx| {
        p.observe(Event::Updated, w, cx);
        p.voice_access(Request::Open(target()), w, cx);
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
        p.editor.load(&p.here.draft, w, cx);
        p.show_chatgpt(w, cx);
        p.voice_access(Request::Status, w, cx);
    });
    let unknown = tree(cx);
    assert!(unknown.contains("Access unknown") && !unknown.contains("Allow for 1 hour"));
    f.port.borrow_mut().fail = false;
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Open(target()), w, cx);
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
        p.voice_access(Request::Open(target()), w, cx)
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
    f.calls(&[Request::Status, Request::Open(target()), Request::Status]);
}

#[gpui::test]
fn a_late_click_cannot_open_chatgpt_after_expiry(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    f.page.update_in(cx, |p, w, cx| p.show_chatgpt(w, cx));
    cx.run_until_parked();
    f.page.update_in(cx, |p, w, cx| {
        p.voice_access(Request::Open(target()), w, cx)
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
        Request::Open(target()),
        Request::Status,
        Request::Close,
    ]);
}
