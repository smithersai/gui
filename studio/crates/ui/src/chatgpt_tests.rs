use super::*;
use gpui::{Entity, TestAppContext, VisualTestContext, size};
use studio_wire::{HostFrame, Json, Proto, Row};

const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
const COMMAND: &str = "registration command from the native adapter";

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
        capabilities: vec![],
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

struct Fake {
    model: Model,
    calls: RefCell<Vec<Request>>,
    launches: std::cell::Cell<usize>,
    hold_launch: bool,
    fail: bool,
}

impl Access for Fake {
    fn request(&self, request: Request) -> Reply {
        let grant = match &request {
            Request::Open(target) => Some(Grant {
                target: target.clone(),
                expires: SystemTime::now() + Duration::from_secs(3570),
            }),
            _ => None,
        };
        self.calls.borrow_mut().push(request);
        Box::pin(std::future::ready((!self.fail).then_some(Status {
            grant,
            connect: COMMAND.into(),
        })))
    }

    fn desktop(&self) -> Option<&dyn Desktop> {
        Some(self)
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
    fn read_text(&mut self, _: &str) -> Result<u64, String> {
        panic!("no files")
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
            launches: std::cell::Cell::default(),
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

    fn calls(&self, expected: &[Request]) {
        assert_eq!(self.port.borrow().calls.borrow().as_slice(), expected);
    }
}

fn tree(cx: &mut VisualTestContext) -> String {
    cx.update(|w, _| w.refresh());
    cx.run_until_parked();
    cx.update(|w, _| w.debug_a11y_tree_json()).unwrap()
}

fn target() -> Target {
    Target {
        repository: "orchard".into(),
        route: "builder".into(),
        base: BASE.into(),
    }
}

#[cfg(debug_assertions)]
#[gpui::test]
fn separate_clicks_check_copy_allow_and_disconnect(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Door::Person);
    let click = |cx: &mut VisualTestContext, name: &'static str| {
        let bounds = cx.debug_bounds(name).unwrap();
        cx.simulate_click(bounds.center(), Default::default());
        cx.run_until_parked();
    };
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
    assert!(!shown.contains("Open ChatGPT"));
    click(cx, "chatgpt-allow");
    let active = tree(cx);
    assert!(active.contains("min left") && active.contains("Disconnect"));
    assert!(!active.contains("Allow for 1 hour") && active.contains("Open ChatGPT"));
    assert_eq!(f.port.borrow().launches.get(), 0);
    f.port.borrow_mut().fail = true;
    click(cx, "open-chatgpt");
    let failure = tree(cx);
    assert!(failure.contains("Applications") && failure.contains("Disconnect"));
    f.port.borrow_mut().fail = false;
    click(cx, "open-chatgpt");
    assert!(!tree(cx).contains("Applications"));
    assert_eq!(f.port.borrow().launches.get(), 2);
    click(cx, "chatgpt-disconnect");
    let ended = tree(cx);
    assert!(ended.contains("Access off") && !ended.contains("Open ChatGPT"));
    f.calls(&[Request::Status, Request::Open(target()), Request::Close]);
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
    f.port.borrow_mut().model = catalog(Door::Person, "Another");
    f.page
        .update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    let text = tree(cx);
    assert!(text.contains("Access unknown") && !text.contains("Access active"));
    f.calls(&[Request::Status, Request::Open(target())]);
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
    f.page.update_in(cx, |p, w, cx| {
        let State::Known(status) = &mut p.chatgpt.state else {
            panic!("missing grant")
        };
        status.grant.as_mut().unwrap().expires = SystemTime::UNIX_EPOCH;
        p.open_chatgpt(w, cx);
    });
    assert!(!tree(cx).contains("Open ChatGPT"));
    assert_eq!(f.port.borrow().launches.get(), 0);
}
