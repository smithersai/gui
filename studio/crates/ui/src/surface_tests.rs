//! Surfaces in a real native test window with a mock port.
use super::*;
use crate::surface::{self, Answer, Catalog, Listing, Origin, Reply, Request, Scope, Trigger};
use gpui::size;
use serde_json::json;

/// A port with Surfaces. It records requests and never runs anything.
struct Surfaced {
    model: Model,
    catalog: Catalog,
    requests: Vec<Request>,
}

impl Port for Surfaced {
    type Ticket = u64;
    fn model(&self) -> &Model {
        &self.model
    }
    fn send(&mut self, _: Command<'_>) -> Result<u64, String> {
        Err("No commands in these tests.".into())
    }
    fn read_text(&mut self, _: &str) -> Result<u64, String> {
        Ok(1)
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
    fn surfaces(&self) -> Catalog {
        self.catalog.clone()
    }
    fn surface(&mut self, request: Request) -> Result<(), String> {
        if let Request::Default { scope, surface } = &request {
            self.catalog.defaults.set(scope.clone(), surface.clone());
        }
        self.requests.push(request);
        Ok(())
    }
}

fn installed(id: &str) -> Listing {
    let bundle = surface::example(id).unwrap().bundle().unwrap();
    Listing {
        bundle: Rc::new(bundle),
        origin: Origin::Installed,
    }
}

fn mount(
    cx: &mut TestAppContext,
    catalog: Catalog,
) -> (
    Entity<WorkingPage<Surfaced>>,
    Rc<RefCell<Surfaced>>,
    &mut VisualTestContext,
) {
    mount_with(cx, Model::default(), catalog)
}

fn mount_with(
    cx: &mut TestAppContext,
    model: Model,
    catalog: Catalog,
) -> (
    Entity<WorkingPage<Surfaced>>,
    Rc<RefCell<Surfaced>>,
    &mut VisualTestContext,
) {
    let port = Rc::new(RefCell::new(Surfaced {
        model,
        catalog,
        requests: Vec::new(),
    }));
    let (page, cx) = cx.add_window_view(|w, cx| WorkingPage::new(port.clone(), w, cx));
    cx.simulate_accessibility_activation();
    cx.update(|w, _| w.activate_window());
    cx.run_until_parked();
    (page, port, cx)
}

fn tree(cx: &mut VisualTestContext) -> String {
    cx.update(|w, _| w.refresh());
    cx.run_until_parked();
    cx.update(|w, _| w.debug_a11y_tree_json()).unwrap()
}

#[cfg(debug_assertions)]
#[gpui::test]
fn the_coding_layout_draws_the_rectangles_of_todays_page(cx: &mut TestAppContext) {
    let (page, _, cx) = mount(cx, Catalog::default());
    for (width, height) in [
        (390., 544.),
        (390., 900.),
        (720., 544.),
        (720., 900.),
        (1280., 544.),
        (1280., 900.),
    ] {
        cx.simulate_resize(size(px(width), px(height)));
        cx.update(|w, _| w.refresh());
        cx.run_until_parked();
        let shown = page.update(cx, |p, _| p.surface_snapshot());
        assert_eq!(shown.id, surface::CODING);
        let conversation = cx
            .debug_bounds("part-conversation")
            .expect("the conversation part is drawn");
        let left = if width >= 940. { 236. } else { 0. };
        assert_eq!(
            f32::from(conversation.origin.x),
            left,
            "left edge at {width}×{height}"
        );
        assert_eq!(
            f32::from(conversation.size.width),
            width - left,
            "width at {width}×{height}"
        );
        let bottom = f32::from(conversation.origin.y + conversation.size.height);
        assert!(
            (bottom - height).abs() < 0.5,
            "bottom at {width}×{height} is {bottom}"
        );
        assert!(
            f32::from(conversation.origin.y) >= 45.,
            "below the title row at {width}×{height}"
        );
    }
}

/// The exact rectangles of the page before Surfaces, measured with the same live task and its
/// loaded diff. New work at 390 keeps its 82 px title with the repository line. Open work at 390
/// keeps 70 px, because the layout switcher is an icon in the first title line and never makes
/// the second line taller. Each size is drawn once after the resize, as in the baseline probe,
/// because the request dock settles its height over redraws.
#[cfg(debug_assertions)]
#[gpui::test]
fn the_coding_layout_keeps_the_measured_title_work_and_request_rectangles(cx: &mut TestAppContext) {
    const DIFF: &str =
        "diff --git a/slug.ts b/slug.ts\n--- a/slug.ts\n+++ b/slug.ts\n@@ -1 +1 @@\n-old\n+new\n";
    let (f, cx) = Fixture::mount(cx, live(vec![built_in_pair("a")]));
    let sizes = [
        (390., 544.),
        (390., 900.),
        (720., 544.),
        (720., 900.),
        (1280., 544.),
        (1280., 900.),
    ];
    let switcher_fits = |cx: &mut VisualTestContext, width: f32, at: &str| {
        let switcher = cx
            .debug_bounds("layouts")
            .expect("the layout switcher is always drawn");
        assert!(
            switcher.top() >= px(0.) && switcher.bottom() <= px(44.),
            "the switcher sits in the first title line {at}"
        );
        assert!(
            switcher.left() >= px(0.) && switcher.right() <= px(width),
            "the switcher is inside the window {at}"
        );
    };
    for (width, height) in sizes {
        cx.simulate_resize(size(px(width), px(height)));
        cx.run_until_parked();
        let at = format!("for new work at {width}×{height}");
        let conversation = cx
            .debug_bounds("part-conversation")
            .expect("the conversation part is drawn");
        let top = if width < 646. { 82. } else { 45. };
        assert_eq!(
            f32::from(conversation.origin.y),
            top,
            "below the title {at}"
        );
        assert!(
            (f32::from(conversation.bottom()) - height).abs() < 0.5,
            "down to the bottom {at}"
        );
        assert!(
            conversation.left() >= px(0.) && conversation.right() <= px(width),
            "inside the window {at}"
        );
        switcher_fits(cx, width, &at);
    }
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    f.event(
        cx,
        Event::Text {
            ticket: 1,
            result: Ok(DIFF.into()),
        },
    );
    for (width, height) in sizes {
        cx.simulate_resize(size(px(width), px(height)));
        cx.run_until_parked();
        let at = format!("for open work at {width}×{height}");
        let (work, dock) = f
            .page
            .update(cx, |p, _| (p.here.surface.bounds(), p.here.dock.bounds()));
        let (work_y, work_h) = (f32::from(work.origin.y), f32::from(work.size.height));
        let (dock_y, dock_h) = (f32::from(dock.origin.y), f32::from(dock.size.height));
        let top = if width < 646. { 70. } else { 45. };
        assert_eq!(work_y, top, "work below the title {at}");
        assert!(
            work.bottom() <= dock.top(),
            "work ends above the request {at}"
        );
        assert!(
            (dock_y + dock_h - height).abs() < 0.5,
            "the request sits at the bottom {at}"
        );
        assert!(
            work.left() >= px(0.) && work.right() <= px(width),
            "work is inside the window {at}"
        );
        assert!(
            dock.left() >= px(0.) && dock.right() <= px(width),
            "the request is inside the window {at}"
        );
        match (width as u32, height as u32) {
            (390, 544) => assert_eq!((work_h, dock_y, dock_h), (298., 415., 129.), "{at}"),
            (390, 900) => assert_eq!((work_h, dock_y, dock_h), (612., 729., 171.), "{at}"),
            _ => {}
        }
        switcher_fits(cx, width, &at);
    }
    assert!(
        tree(cx).contains("Layout · "),
        "the compact switcher keeps its spoken name"
    );
}

#[gpui::test]
fn the_switcher_and_reset_are_always_reachable(cx: &mut TestAppContext) {
    let (page, _, cx) = mount(cx, Catalog::default());
    let shown = tree(cx);
    assert!(shown.contains("Layout · Studio"), "{shown}");
    page.update_in(cx, |p, w, cx| p.open_layouts(w, cx));
    let shown = tree(cx);
    for name in [
        "Add a layout",
        "Bug intake",
        "Examples and authoring",
        "Reset to Studio layout",
    ] {
        assert!(shown.contains(name), "{name} is missing");
    }
    for name in [
        "Release board",
        "Tic-tac-toe",
        "Focus gauge",
        "see the drafts",
        "Hash ",
    ] {
        assert!(
            !shown.contains(name),
            "{name} waits under Examples and authoring"
        );
    }

    page.update(cx, |p, cx| {
        p.surfaces.chooser.more = true;
        cx.notify();
    });
    let shown = tree(cx);
    for name in [
        "Bug intake",
        "Release board",
        "Focus gauge",
        "Tic-tac-toe",
        "see the drafts",
        "Hash ",
        "Reset to Studio layout",
    ] {
        assert!(shown.contains(name), "{name} is missing");
    }
    #[cfg(debug_assertions)]
    {
        let first = cx.debug_bounds("shipped-intake-form").expect("Bug intake");
        let second = cx
            .debug_bounds("shipped-release-board")
            .expect("Release board");
        assert!(first.bottom() <= second.top(), "Bug intake comes first");
    }

    // The sheet opens simple every time.
    page.update_in(cx, |p, w, cx| p.open_layouts(w, cx));
    let shown = tree(cx);
    assert!(!shown.contains("Tic-tac-toe") && !shown.contains("Release board"));
}

/// Layout, the Working Set's arrangement, My view and Apps each have one plain sentence. Apps
/// leave no sign without the capability.
#[gpui::test]
fn the_sheet_tells_a_layout_from_other_arrangements(cx: &mut TestAppContext) {
    let (page, _, cx) = mount(cx, Catalog::default());
    page.update_in(cx, |p, w, cx| p.open_layouts(w, cx));
    let shown = tree(cx);
    for words in [
        "A layout arranges this window",
        "Working Set › Layout moves controls",
        "My view, inside an open task",
    ] {
        assert!(shown.contains(words), "{words} is missing {shown}");
    }
    assert!(!shown.contains("Apps, inside"), "{shown}");
}

/// An installed layout has one plain action. Wider defaults and Remove are one step away, and a
/// layout that is installed as it ships is not offered a second time.
#[gpui::test]
fn wider_defaults_and_remove_wait_behind_more_choices(cx: &mut TestAppContext) {
    let catalog = Catalog {
        listings: vec![installed("intake-form")],
        ..Catalog::default()
    };
    let (page, port, cx) = mount(cx, catalog);
    page.update_in(cx, |p, w, cx| p.open_layouts(w, cx));
    let shown = tree(cx);
    assert!(
        shown.contains("Use for new work") && shown.contains("More choices"),
        "{shown}"
    );
    assert!(
        !shown.contains("Default everywhere") && !shown.contains("Remove"),
        "{shown}"
    );
    // Bug intake is the only layout offered there, so an installed one leaves no empty heading.
    assert!(!shown.contains("Add a layout"), "{shown}");
    #[cfg(debug_assertions)]
    {
        assert!(
            cx.debug_bounds("shipped-intake-form").is_none()
                && cx.debug_bounds("shipped-release-board").is_none(),
            "an installed layout is not offered again, and no sample takes its place"
        );
        page.update(cx, |p, cx| {
            p.surfaces.chooser.more = true;
            cx.notify();
        });
        tree(cx);
        assert!(
            cx.debug_bounds("shipped-intake-form").is_none()
                && cx.debug_bounds("shipped-release-board").is_some(),
            "only what is not installed is offered"
        );
    }
    page.update(cx, |p, cx| {
        p.surfaces.chooser.more = false;
        p.surfaces.chooser.options = Some("intake-form".into());
        cx.notify();
    });
    let shown = tree(cx);
    assert!(
        shown.contains("Default everywhere")
            && shown.contains("Remove")
            && shown.contains("Version 1."),
        "{shown}"
    );
    assert!(
        port.borrow().requests.is_empty(),
        "looking at the choices changes nothing"
    );
}

/// The label of the control that has the keyboard, as a screen reader says it.
#[cfg(debug_assertions)]
fn keyboard_on(cx: &mut VisualTestContext) -> String {
    let shown: serde_json::Value = serde_json::from_str(&tree(cx)).unwrap();
    let label = shown["gpui_focus"]
        .as_str()
        .and_then(|id| shown["nodes"][id]["aria"]["label"].as_str());
    label.unwrap_or_default().to_owned()
}

/// Tab until the control with this label has the keyboard.
#[cfg(debug_assertions)]
fn tab_until(cx: &mut VisualTestContext, label: &str) {
    for _ in 0..40 {
        if keyboard_on(cx) == label {
            return;
        }
        press(cx, "tab");
    }
    panic!("Tab never reached {label}: {}", tree(cx));
}

/// Bug intake is the only layout that the sheet features. Release board waits with the samples,
/// and its Preview and Install are reached, seen and used by keyboard in narrow and wide windows.
#[cfg(debug_assertions)]
#[gpui::test]
fn release_board_waits_with_the_samples_and_opens_by_keyboard(cx: &mut TestAppContext) {
    const MORE: &str = "Examples and authoring";
    let featured: Vec<&str> = surface::EXAMPLES
        .iter()
        .filter(|example| example.shelf == surface::Shelf::Ready)
        .map(|example| example.id)
        .collect();
    assert_eq!(featured, ["intake-form"]);

    let (page, port, cx) = mount(cx, Catalog::default());
    for (width, height) in [(390., 544.), (390., 900.), (1280., 544.), (1280., 900.)] {
        cx.simulate_resize(size(px(width), px(height)));
        for action in ["Preview", "Install…"] {
            let at = format!("for {action} at {width}×{height}");
            page.update_in(cx, |p, w, cx| p.open_layouts(w, cx));
            let shown = tree(cx);
            assert!(
                shown.contains("Bug intake") && !shown.contains("Release board"),
                "only Bug intake is featured {at}: {shown}"
            );
            let intake = inside(cx, "shipped-intake-form", width, &at);
            let more = inside(cx, "layouts-more", width, &at);
            assert!(intake.bottom() <= more.top(), "{at}");
            assert!(cx.debug_bounds("shipped-release-board").is_none(), "{at}");

            tab_until(cx, MORE);
            let more = inside(cx, "layouts-more", width, &at);
            assert!(
                more.top() >= px(44.) && more.bottom() <= px(height),
                "Tab scrolls the section into view {at}: {more:?}"
            );
            press(cx, "enter");
            assert_eq!(keyboard_on(cx), MORE, "opening keeps the keyboard {at}");
            let shown = tree(cx);
            assert!(
                shown.contains("It never tests a proposal, which has its own checkout."),
                "the sample says what it does not test {at}: {shown}"
            );

            // Release board is the first sample, so its two buttons are the next two stops.
            press(cx, "tab");
            assert_eq!(keyboard_on(cx), "Preview", "{at}");
            if action == "Install…" {
                press(cx, "tab");
                assert_eq!(keyboard_on(cx), action, "{at}");
            }
            let more = inside(cx, "layouts-more", width, &at);
            let board = inside(cx, "shipped-release-board", width, &at);
            assert!(more.bottom() <= board.top(), "{at}");
            // The buttons are the last 32 points of the entry.
            assert!(
                board.bottom() - px(32.) >= px(44.) && board.bottom() <= px(height),
                "the button with the keyboard is in view {at}: {board:?}"
            );
            press(cx, "enter");

            if action == "Preview" {
                tree(cx);
                let snapshot = page.update(cx, |p, _| p.surface_snapshot());
                assert_eq!(
                    (snapshot.id.as_str(), snapshot.origin),
                    ("release-board", Origin::Preview),
                    "{at}"
                );
                assert!(port.borrow().requests.is_empty(), "{at}");
                page.update(cx, |p, cx| {
                    p.surfaces.preview = None;
                    cx.notify();
                });
                continue;
            }
            let (source, hash) = page
                .update(cx, |p, _| match &p.sheet {
                    Some(crate::Sheet::SurfaceInstall(install)) => {
                        Some((install.source.clone(), install.bundle.hash.clone()))
                    }
                    _ => None,
                })
                .unwrap_or_else(|| panic!("the install review opens {at}"));
            assert_eq!(source, surface::Source::Example("release-board".into()));
            assert!(
                tree(cx).contains("terminal.run"),
                "the review names the grant {at}"
            );
            assert!(
                port.borrow().requests.is_empty(),
                "nothing is installed before the review ends {at}"
            );
            tab_until(cx, "Install");
            press(cx, "enter");
            let requests = std::mem::take(&mut port.borrow_mut().requests);
            assert_eq!(
                requests,
                [Request::Install {
                    source,
                    hash,
                    develop: false,
                }],
                "installing changes no default {at}"
            );
        }
    }
}

/// A person who already installed Release board keeps it. It stays in use and stays their default
/// with every choice, and opening the sheet installs, removes and changes nothing.
#[gpui::test]
fn an_installed_release_board_stays_the_default_with_every_choice(cx: &mut TestAppContext) {
    let (page, port, cx) = mount(cx, board_everywhere());
    tree(cx);
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(
        (snapshot.id.as_str(), snapshot.origin, snapshot.reason),
        ("release-board", Origin::Installed, surface::Reason::User)
    );
    page.update_in(cx, |p, w, cx| p.open_layouts(w, cx));
    let shown = tree(cx);
    for words in [
        "Release board · In use",
        "Your default · Installed",
        "Bug intake",
    ] {
        assert!(shown.contains(words), "{words} is missing {shown}");
    }
    #[cfg(debug_assertions)]
    assert!(
        cx.debug_bounds("shipped-release-board").is_none(),
        "the closed section offers no second copy"
    );
    page.update(cx, |p, cx| {
        p.surfaces.chooser.options = Some("release-board".into());
        cx.notify();
    });
    let shown = tree(cx);
    assert!(
        shown.contains("Use for new work")
            && shown.contains("Default everywhere")
            && shown.contains("Remove"),
        "{shown}"
    );
    let port = port.borrow();
    assert!(
        !port.requests.iter().any(|r| matches!(
            r,
            Request::Install { .. } | Request::Remove { .. } | Request::Default { .. }
        )),
        "{:?}",
        port.requests
    );
    assert_eq!(port.catalog.defaults.user.as_deref(), Some("release-board"));
}

/// A watched folder is named and can be stopped without a repository and with everything closed.
/// Drafts are counted, and nothing of them is named, until the person opens their place.
#[gpui::test]
fn a_watched_draft_and_waiting_drafts_are_never_out_of_sight(cx: &mut TestAppContext) {
    let draft = |name: &str| surface::DraftCard {
        repo: "orchard".into(),
        name: name.into(),
    };
    let catalog = Catalog {
        developing: Some(surface::Source::Draft {
            repo: "orchard".into(),
            name: "desk".into(),
        }),
        ..Catalog::default()
    };
    let (page, _, cx) = mount_with(cx, live(vec![built_in_pair("a")]), catalog);
    page.update_in(cx, |p, w, cx| p.open_layouts(w, cx));
    let shown = tree(cx);
    assert!(
        shown.contains("Studio watches .smithers/surfaces/desk")
            && shown.contains("Stop developing"),
        "{shown}"
    );

    page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        p.surfaces
            .drafts
            .insert("orchard".into(), vec![draft("triage"), draft("desk")]);
        p.open_layouts(w, cx);
    });
    let shown = tree(cx);
    assert!(
        shown.contains("2 drafts in") && !shown.contains("surfaces/triage"),
        "{shown}"
    );
    page.update(cx, |p, cx| {
        p.surfaces.chooser.more = true;
        cx.notify();
    });
    let shown = tree(cx);
    assert!(
        shown.contains("surfaces/triage") && shown.contains("surfaces/desk · Developing"),
        "{shown}"
    );
}

#[gpui::test]
fn a_preview_draws_views_and_refuses_flows(cx: &mut TestAppContext) {
    let (page, port, cx) = mount(cx, Catalog::default());
    cx.simulate_resize(size(px(1280.), px(900.)));
    page.update_in(cx, |p, w, cx| {
        p.surface_preview_example("release-board", w, cx)
    });
    let shown = tree(cx);
    assert!(
        shown.contains("Local release checklist") && shown.contains("Test checkout"),
        "{shown}"
    );
    // The card says which checkout it tests before anything runs, so a pass is never read as a
    // test of the proposal beside it.
    assert!(
        shown.contains("Test local checkout")
            && shown.contains("Local checkout only. Proposal untested here."),
        "{shown}"
    );
    assert!(
        !shown.contains("Run checks") && !shown.contains("Ship"),
        "{shown}"
    );
    assert!(shown.contains("Previewing Release board"), "{shown}");
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(
        (snapshot.id.as_str(), snapshot.origin),
        ("release-board", Origin::Preview)
    );
    assert!(
        snapshot.context["task"].is_null(),
        "a preview reads no task"
    );
    let key = board_key();
    let card = snapshot.state["lanes"][0]["cards"][0].clone();
    page.update_in(cx, |p, w, cx| {
        let trigger = Trigger::Element {
            view: "board".into(),
            key: key.clone(),
            handler: surface::Handler::Action(0),
        };
        p.surface_dispatch(
            trigger,
            json!({ "item": card, "lane": 0, "index": 0 }),
            w,
            cx,
        );
    });
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert!(snapshot.notice.unwrap().contains("not granted in Preview"));
    assert_eq!(snapshot.state["lanes"][1]["cards"], json!([]));
    assert!(
        port.borrow()
            .requests
            .iter()
            .all(|r| !matches!(r, Request::Call(_) | Request::Save { .. }))
    );
}

fn board_key() -> String {
    let bundle = surface::example("release-board").unwrap().bundle().unwrap();
    let Ok(view) = &bundle.views["board"] else {
        panic!()
    };
    let mut key = String::new();
    view.root.walk(&mut |el| {
        if matches!(el.kind, surface::ir::Kind::Board { .. }) {
            key = el.key.clone();
        }
    });
    key
}

#[gpui::test]
fn an_installed_board_asks_the_person_and_rolls_back_when_declined(cx: &mut TestAppContext) {
    let mut catalog = Catalog {
        listings: vec![installed("release-board")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::User, Some("release-board".into()));
    let (page, port, cx) = mount_with(cx, live(vec![built_in_pair("a")]), catalog);
    // A command runs in a repository, so the flow starts in a task of one.
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_resize(size(px(1280.), px(900.)));
    let shown = tree(cx);
    assert!(
        shown.contains("Local release checklist") && shown.contains("Layout · Release board"),
        "{shown}"
    );
    // The request button only composes words, and its name says so.
    assert!(
        shown.contains("Draft notes") && !shown.contains("Ship"),
        "{shown}"
    );
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert!(
        snapshot.keys.iter().any(|k| k.ends_with("run-checks")),
        "{:?}",
        snapshot.keys
    );
    assert!(snapshot.slots.contains(&"header:readiness".to_owned()));

    let shortcut = cx.update(|_, cx| {
        if cx.platform_info().is_mac() {
            "cmd-shift-r"
        } else {
            "ctrl-shift-r"
        }
    });
    press(cx, shortcut);
    let call = port
        .borrow()
        .requests
        .iter()
        .find_map(|r| match r {
            Request::Call(call) => Some(call.clone()),
            _ => None,
        })
        .expect("the key ran the command");
    assert_eq!(call.flow, "checks");
    assert_eq!(call.repo.as_deref(), Some("orchard"));
    assert_eq!(
        call.execution,
        surface::runtime::execution_id(&call.instance, call.base, call.seq)
    );
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(snapshot.running, 1);
    assert_eq!(snapshot.state["lanes"][1]["cards"][0]["id"], "checks");

    let ask = ask_for(&call);
    page.update_in(cx, |p, w, cx| p.observe(Event::Surface(ask), w, cx));
    let shown = tree(cx);
    assert!(
        shown.contains("Run a command?") && shown.contains("bun test") && shown.contains("Decline"),
        "{shown}"
    );
    assert!(
        shown.contains("Step · Test the local checkout, not the proposal"),
        "the question names the checkout {shown}"
    );
    press(cx, "escape");
    let declined = port.borrow().requests.iter().any(|r| {
        matches!(r, Request::Answer { execution, answer: Answer::Denied(_), .. } if *execution == call.execution)
    });
    assert!(declined, "leaving the sheet declines the command");

    let failure = vec![
        json!({"op": "test", "path": "/lanes/0/cards/0/id", "value": "checks"}),
        json!({"op": "add", "path": "/lanes/0/cards/0/reason", "value": "You declined the command."}),
        json!({"op": "move", "from": "/lanes/0/cards/0", "path": "/lanes/3/cards/0"}),
    ];
    let settled = Reply::Settled {
        execution: call.execution.clone(),
        ok: false,
        patch: failure,
        reason: Some("You declined the command.".into()),
    };
    page.update_in(cx, |p, w, cx| p.observe(Event::Surface(settled), w, cx));
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(snapshot.running, 0);
    assert!(
        snapshot.state["lanes"][1]["cards"]
            .as_array()
            .unwrap()
            .is_empty(),
        "rolled back"
    );
    assert_eq!(
        snapshot.state["lanes"][3]["cards"][0]["reason"],
        "You declined the command."
    );
    assert!(tree(cx).contains("Needs work · You declined the command."));
    assert!(
        port.borrow()
            .requests
            .iter()
            .any(|r| matches!(r, Request::Save { stored, .. } if stored.rev == 1))
    );
}

fn board_everywhere() -> Catalog {
    let mut catalog = Catalog {
        listings: vec![installed("release-board")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::User, Some("release-board".into()));
    catalog
}

fn calls(port: &Rc<RefCell<Surfaced>>) -> Vec<surface::runtime::Call> {
    port.borrow()
        .requests
        .iter()
        .filter_map(|r| match r {
            Request::Call(call) => Some(call.clone()),
            _ => None,
        })
        .collect()
}

fn answers(port: &Rc<RefCell<Surfaced>>) -> Vec<(String, Answer)> {
    port.borrow()
        .requests
        .iter()
        .filter_map(|r| match r {
            Request::Answer {
                execution, answer, ..
            } => Some((execution.clone(), answer.clone())),
            _ => None,
        })
        .collect()
}

fn ask_for(call: &surface::runtime::Call) -> Reply {
    Reply::Ask {
        execution: call.execution.clone(),
        step: "tests".into(),
        title: "Test the local checkout, not the proposal".into(),
        command: vec!["bun".into(), "test".into()],
    }
}

fn shown_ask(
    page: &Entity<WorkingPage<Surfaced>>,
    cx: &mut VisualTestContext,
) -> Option<surface::page::Ask> {
    page.update(cx, |p, _| match &p.sheet {
        Some(crate::Sheet::SurfaceAsk(ask)) => Some((**ask).clone()),
        _ => None,
    })
}

/// Runs the release board's checks in task "a", whose repository is orchard.
fn start_checks(
    cx: &mut TestAppContext,
) -> (
    Entity<WorkingPage<Surfaced>>,
    Rc<RefCell<Surfaced>>,
    &mut VisualTestContext,
) {
    let (page, port, cx) = mount_with(cx, live(vec![built_in_pair("a")]), board_everywhere());
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_resize(size(px(1280.), px(900.)));
    tree(cx);
    let shortcut = cx.update(|_, cx| {
        if cx.platform_info().is_mac() {
            "cmd-shift-r"
        } else {
            "ctrl-shift-r"
        }
    });
    press(cx, shortcut);
    (page, port, cx)
}

/// The question names the call's instance, repository and version wherever the person went, a
/// restarted runner's repeat is not shown twice, and a command that cannot start fails its step.
#[cfg(unix)]
#[gpui::test]
fn a_late_question_runs_where_its_flow_started_once_or_not_at_all(cx: &mut TestAppContext) {
    let (page, port, cx) = start_checks(cx);
    let call = calls(&port).pop().expect("the key started the checks");
    assert_eq!(call.repo.as_deref(), Some("orchard"));
    // Before the question arrives, the person uses Studio's layout for the task and then new work.
    page.update_in(cx, |p, _, cx| {
        p.surface_choose(Scope::Task("a".into()), Some(surface::CODING.into()), cx)
    });
    page.update_in(cx, |p, w, cx| p.go(None, w, cx));
    tree(cx);
    assert_ne!(
        page.update(cx, |p, _| p.surface_snapshot()).instance,
        call.instance
    );

    page.update_in(cx, |p, w, cx| {
        p.observe(Event::Surface(ask_for(&call)), w, cx)
    });
    let ask = shown_ask(&page, cx).expect("the question is in front of the person");
    let board = installed("release-board").bundle;
    assert_eq!(
        (ask.instance.as_str(), ask.repo.as_deref()),
        (call.instance.as_str(), Some("orchard"))
    );
    assert_eq!(
        (ask.surface.as_str(), ask.version.as_str()),
        (
            board.manifest.title.as_str(),
            board.manifest.version.as_str()
        )
    );
    assert_eq!(
        (ask.hash.as_str(), ask.base),
        (call.hash.as_str(), call.base)
    );

    // A restarted runner asks the same step again. The question on the sheet answers it, once.
    page.update_in(cx, |p, w, cx| {
        p.observe(Event::Surface(ask_for(&call)), w, cx)
    });
    assert!(
        page.update(cx, |p, _| p.surfaces.asks.is_empty()),
        "the repeat is not queued"
    );
    assert!(answers(&port).is_empty(), "and it is not declined either");

    // The captured repository's checkout is gone. Nothing falls back to another folder.
    let wanted = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = wanted.clone();
    page.update(cx, |p, _| {
        p.terminal = crate::terminal::Dock::new(Some(std::sync::Arc::new(
            move |repo: Option<&str>| -> Option<std::path::PathBuf> {
                seen.lock().unwrap().push(repo.map(str::to_owned));
                None
            },
        )));
    });
    page.update_in(cx, |p, w, cx| p.surface_answer(true, w, cx));
    cx.run_until_parked();
    assert_eq!(*wanted.lock().unwrap(), vec![Some("orchard".to_owned())]);
    let answered = answers(&port);
    assert!(
        matches!(answered.as_slice(), [(e, Answer::Denied(why))] if *e == call.execution && why.contains("could not start")),
        "a start that failed fails the step instead of passing as an exit: {answered:?}"
    );
    assert!(!page.update(cx, |p, _| p.terminal.runs(&call.execution, "tests")));
}

#[gpui::test]
fn an_ended_flow_closes_its_question_and_a_removed_layout_declines_its_own(
    cx: &mut TestAppContext,
) {
    let (page, port, cx) = start_checks(cx);
    let first = calls(&port).pop().unwrap();
    page.update_in(cx, |p, w, cx| {
        p.observe(Event::Surface(ask_for(&first)), w, cx)
    });
    assert!(shown_ask(&page, cx).is_some());
    let stopped = Reply::Settled {
        execution: first.execution.clone(),
        ok: false,
        patch: vec![],
        reason: Some("The layout runner stopped. Nothing was applied.".into()),
    };
    page.update_in(cx, |p, w, cx| p.observe(Event::Surface(stopped), w, cx));
    assert!(
        shown_ask(&page, cx).is_none(),
        "nobody can answer a question of a flow that ended"
    );
    assert_eq!(page.update(cx, |p, _| p.surface_snapshot()).running, 0);

    let shortcut = cx.update(|_, cx| {
        if cx.platform_info().is_mac() {
            "cmd-shift-r"
        } else {
            "ctrl-shift-r"
        }
    });
    press(cx, shortcut);
    let second = calls(&port).pop().unwrap();
    assert_ne!(second.execution, first.execution);
    page.update_in(cx, |p, w, cx| {
        p.observe(Event::Surface(ask_for(&second)), w, cx)
    });
    assert!(shown_ask(&page, cx).is_some());
    // The person removes the layout. Its state, flows and questions leave the window with it.
    port.borrow_mut().catalog = Catalog::default();
    page.update_in(cx, |p, w, cx| {
        p.observe(Event::Surface(Reply::Catalog), w, cx)
    });
    tree(cx);
    assert!(shown_ask(&page, cx).is_none());
    let answered = answers(&port);
    assert!(
        matches!(answered.as_slice(), [(e, Answer::Denied(why))] if *e == second.execution && why.contains("removed")),
        "{answered:?}"
    );
    assert!(!page.update(cx, |p, _| p.surfaces.engine.is_open(&second.instance)));
    page.update_in(cx, |p, w, cx| {
        p.observe(Event::Surface(ask_for(&second)), w, cx)
    });
    assert!(
        shown_ask(&page, cx).is_none(),
        "a late question finds no running flow"
    );
    assert_eq!(answers(&port).len(), 2);
}

#[gpui::test]
fn a_preview_saves_no_choice_and_opens_nothing_outside_the_layout(cx: &mut TestAppContext) {
    let manifest = r#"{
      "surface": 1, "id": "hopper", "version": "1.0.0", "title": "Hopper",
      "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": {} },
      "layouts": { "compact": { "root": { "kind": "view", "view": "main" } } },
      "commands": [{ "id": "hop", "title": "Hop", "on": [{ "do": "studio.switchSurface", "id": "tic-tac-toe" }, { "do": "studio.openTerminal" }] }]
    }"#;
    let main = r#"{ "view": 1, "id": "main", "title": "Main", "root": { "type": "text", "text": "Hopper" } }"#;
    let files: surface::ir::Files = [("surface.json", manifest), ("views/main.json", main)]
        .iter()
        .map(|(name, text)| ((*name).to_owned(), text.as_bytes().to_vec()))
        .collect();
    let bundle = Rc::new(
        surface::ir::parse(&files, &surface::canonical_hash(&files))
            .unwrap_or_else(|p| panic!("{p:?}")),
    );
    let catalog = Catalog {
        listings: vec![installed("tic-tac-toe")],
        ..Catalog::default()
    };
    let (page, port, cx) = mount(cx, catalog);
    page.update(cx, |p, cx| {
        p.surfaces.preview = Some(Listing {
            bundle,
            origin: Origin::Preview,
        });
        cx.notify();
    });
    tree(cx);
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(Trigger::Command { id: "hop".into() }, json!({}), w, cx)
    });
    tree(cx);
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(snapshot.id, "hopper", "the preview stays in front");
    assert!(snapshot.notice.unwrap_or_default().contains("Install"));
    assert!(
        port.borrow()
            .requests
            .iter()
            .all(|r| !matches!(r, Request::Default { .. })),
        "no choice was saved"
    );
    #[cfg(unix)]
    assert!(
        !page.update(cx, |p, _| p.terminal.visible),
        "no shell opened"
    );
    // Leaving the preview forgets its state.
    page.update(cx, |p, cx| {
        p.surfaces.preview = None;
        cx.notify();
    });
    tree(cx);
    assert!(!page.update(cx, |p, _| {
        p.surfaces.engine.is_open("preview:hopper@global")
    }));
}

/// A binding that waited for a flow started in task a runs its Studio action only in task a. If
/// the person is in task b when the flow ends, the layout's state still changes, and the action,
/// here a layout choice for the open task, does not run, so task b never gets task a's choice.
#[gpui::test]
fn a_waiting_action_never_reaches_another_task(cx: &mut TestAppContext) {
    let manifest = r#"{
      "surface": 1, "id": "relay", "version": "1.0.0", "title": "Relay", "instance": "global", "grants": ["task.read"],
      "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": { "n": 0 } },
      "layouts": { "compact": { "root": { "kind": "view", "view": "main" } } },
      "commands": [
        { "id": "work", "title": "Work", "on": [{ "do": "local.inc", "path": "/n" }, { "do": "flow.work", "input": {} }] },
        { "id": "hop", "title": "Hop", "on": [{ "do": "local.inc", "path": "/n" }, { "do": "studio.switchSurface", "id": "tic-tac-toe" }] }
      ]
    }"#;
    let main = r#"{ "view": 1, "id": "main", "title": "Main", "root": { "type": "text", "text": "Relay" } }"#;
    let work = r#"{ "flow": 1, "id": "work", "title": "Work", "input": { "type": "object" },
      "steps": [{ "id": "read", "run": "task.read", "title": "Read the task" }], "success": [], "failure": [] }"#;
    let files: surface::ir::Files = [
        ("surface.json", manifest),
        ("views/main.json", main),
        ("flows/work.json", work),
    ]
    .iter()
    .map(|(name, text)| ((*name).to_owned(), text.as_bytes().to_vec()))
    .collect();
    let bundle = Rc::new(
        surface::ir::parse(&files, &surface::canonical_hash(&files))
            .unwrap_or_else(|p| panic!("{p:?}")),
    );
    let mut catalog = Catalog {
        listings: vec![Listing {
            bundle,
            origin: Origin::Installed,
        }],
        ..Catalog::default()
    };
    catalog.defaults.set(Scope::User, Some("relay".into()));
    let (page, port, cx) = mount_with(
        cx,
        live(vec![built_in_pair("a"), built_in_pair("b")]),
        catalog,
    );
    let chosen = |port: &Rc<RefCell<Surfaced>>| -> Vec<Scope> {
        port.borrow()
            .requests
            .iter()
            .filter_map(|r| match r {
                Request::Default { scope, .. } => Some(scope.clone()),
                _ => None,
            })
            .collect()
    };
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    tree(cx);
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(Trigger::Command { id: "work".into() }, json!({}), w, cx)
    });
    let call = calls(&port).pop().expect("the flow started in task a");
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(Trigger::Command { id: "hop".into() }, json!({}), w, cx)
    });
    assert_eq!(
        page.update(cx, |p, _| p.surfaces.engine.waiting(&call.instance)),
        1,
        "the choice waits for the flow"
    );

    page.update_in(cx, |p, w, cx| p.go(Some("b".into()), w, cx));
    tree(cx);
    assert_eq!(
        page.update(cx, |p, _| p.surface_snapshot()).instance,
        call.instance,
        "one layout instance for both tasks"
    );
    let settled = Reply::Settled {
        execution: call.execution.clone(),
        ok: true,
        patch: vec![],
        reason: None,
    };
    page.update_in(cx, |p, w, cx| p.observe(Event::Surface(settled), w, cx));
    tree(cx);
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(
        snapshot.state["n"], 2,
        "both bindings changed the layout's own state"
    );
    assert!(snapshot.notice.unwrap_or_default().contains("did not run"));
    assert!(chosen(&port).is_empty(), "nothing was chosen for task b");

    // In task a with nothing running, the same binding runs at once, for task a.
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    tree(cx);
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(Trigger::Command { id: "hop".into() }, json!({}), w, cx)
    });
    assert_eq!(chosen(&port), vec![Scope::Task("a".into())]);
}

#[gpui::test]
fn reset_and_safe_layout_restore_studio_and_choices_persist(cx: &mut TestAppContext) {
    let mut catalog = Catalog {
        listings: vec![installed("tic-tac-toe")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::Home, Some("tic-tac-toe".into()));
    let (page, port, cx) = mount(cx, catalog);
    cx.simulate_resize(size(px(1280.), px(900.)));
    assert!(tree(cx).contains("Tic-tac-toe board"));
    page.update_in(cx, |p, _, cx| p.surface_reset(cx));
    let shown = tree(cx);
    assert!(
        shown.contains("Safe layout") && !shown.contains("Tic-tac-toe board"),
        "{shown}"
    );
    page.update_in(cx, |p, _, cx| p.surface_leave_safe(cx));
    assert!(tree(cx).contains("Tic-tac-toe board"));
    page.update_in(cx, |p, _, cx| p.surface_choose(Scope::Home, None, cx));
    let shown = tree(cx);
    assert!(!shown.contains("Tic-tac-toe board"), "{shown}");
    assert!(port.borrow().requests.iter().any(|r| matches!(
        r,
        Request::Default {
            scope: Scope::Home,
            surface: None
        }
    )));
}

#[gpui::test]
fn the_game_plays_by_keyboard_and_the_focus_timer_ticks(cx: &mut TestAppContext) {
    let mut catalog = Catalog {
        listings: vec![installed("tic-tac-toe"), installed("focus-gauge")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::Home, Some("tic-tac-toe".into()));
    let (page, port, cx) = mount(cx, catalog);
    cx.simulate_resize(size(px(1280.), px(900.)));
    tree(cx);
    let focus = page
        .update(cx, |p, _| p.surfaces.focus.values().next().cloned())
        .expect("the grid can take focus");
    cx.update(|w, cx| w.focus(&focus, cx));
    press(cx, "enter");
    press(cx, "right");
    press(cx, "enter");
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(
        snapshot.state["cells"].as_array().unwrap()[0..2],
        [json!("X"), json!("O")]
    );

    page.update_in(cx, |p, _, cx| {
        p.surface_choose(Scope::Home, Some("focus-gauge".into()), cx)
    });
    tree(cx);
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(
            Trigger::Command {
                id: "toggle".into(),
            },
            json!({}),
            w,
            cx,
        )
    });
    tree(cx);
    cx.executor()
        .advance_clock(std::time::Duration::from_millis(3_100));
    cx.run_until_parked();
    let snapshot = page.update(cx, |p, _| p.surface_snapshot());
    assert_eq!(snapshot.id, "focus-gauge");
    assert_eq!(snapshot.state["running"], true);
    assert_eq!(snapshot.state["elapsed"], 3, "one tick each second");
    assert!(
        port.borrow()
            .requests
            .iter()
            .filter(|r| matches!(r, Request::Save { .. }))
            .count()
            >= 4
    );
}

/// A drawn element that stays inside the window's width.
#[cfg(debug_assertions)]
fn inside(
    cx: &mut VisualTestContext,
    selector: &'static str,
    width: f32,
    at: &str,
) -> gpui::Bounds<gpui::Pixels> {
    let found = cx
        .debug_bounds(selector)
        .unwrap_or_else(|| panic!("{selector} is drawn {at}"));
    assert!(
        found.left() >= px(0.) && found.right() <= px(width),
        "{selector} stays inside the window {at}: {found:?}"
    );
    found
}

#[cfg(debug_assertions)]
fn release_board_default() -> Catalog {
    let mut catalog = Catalog {
        listings: vec![installed("release-board")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::User, Some("release-board".into()));
    catalog
}

/// Measure the actual controls against their natural widths in a roomy window. The accessible
/// names alone would still be complete if the labels visibly read “Stu…” and “Claude…”.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_long_branch_yields_to_the_layout_model_and_stop_controls(cx: &mut TestAppContext) {
    let branch = format!("smithers/{}-r1", "verify-native-rendering-".repeat(7));
    let mut work = task("a", "checking");
    work.row.insert("branch".into(), branch.clone().into());
    work.row.insert("decision".into(), json!(null));
    work.row.get_mut("proofs").unwrap()[0]["verdict"] = json!(null);
    let run = json!({
        "id": "check", "flow": "check", "ref": "unit", "revision": 1,
        "candidate": work.row["candidate"]["digest"], "status": "requested", "withdrawn": false, "at": 1
    });
    work.row.insert("runs".into(), json!([run]));
    let row = |table: &str, data: serde_json::Value| Row {
        table: table.into(),
        id: data["id"].as_str().unwrap().into(),
        rev: 1,
        row: data.as_object().unwrap().clone(),
    };
    let repo = row(
        "repo",
        json!({
            "id": work.row["plan"]["repo"], "base": work.row["plan"]["base"],
            "name": "Vite · Native Metal", "branch": "main", "excluded": 0,
            "where": "This Mac", "ready": true, "reason": null
        }),
    );
    let route = row(
        "route",
        json!({
            "id": "opus", "name": "Claude Opus", "provider": "anthropic", "model": "opus",
            "effort": "high", "account": "Main", "payer": "Plan", "destination": "US",
            "role": "build", "ready": true, "reason": null
        }),
    );
    let (page, _, cx) = mount_with(cx, live(vec![work, repo, route]), Catalog::default());
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    let mut measure = |width| {
        cx.simulate_resize(size(px(width), px(811.)));
        let shown = tree(cx);
        for name in [
            "Layout · Studio",
            "Models · Claude Opus",
            "Stop work",
            &branch,
        ] {
            assert!(shown.contains(name), "missing {name} at {width}");
        }
        let at = format!("at {width}");
        let branch = inside(cx, "header-branch", width, &at);
        let layout = inside(cx, "layouts", width, &at);
        let models = inside(cx, "models", width, &at);
        let stop = inside(cx, "header-stop", width, &at);
        assert!(layout.right() <= models.left(), "{at}");
        if width < 646. {
            assert!(
                branch.top() >= px(44.) && branch.right() <= stop.left(),
                "{at}"
            );
            assert!(models.bottom() <= px(44.) && stop.top() >= px(44.), "{at}");
        } else {
            assert!(
                branch.right() <= layout.left() && models.right() <= stop.left(),
                "{at}"
            );
            assert!(stop.bottom() <= px(44.), "{at}");
        }
        [layout, models, stop, branch].map(|b| b.size.width)
    };
    let wide = measure(1920.);
    let normal = measure(1280.);
    assert_eq!(&normal[..3], &wide[..3]);
    assert!(normal[3] > px(0.) && normal[3] < wide[3]);
    let compact = measure(390.);
    assert_eq!(compact[0], px(30.));
    assert_eq!(compact[2], wide[2]);
}

/// Header entries take only the room that Studio's own controls leave. A narrow header keeps
/// none in its title line. More holds the rest and opens them in a row under the header.
#[cfg(debug_assertions)]
#[gpui::test]
fn header_entries_never_crowd_studio_and_wait_under_more(cx: &mut TestAppContext) {
    let (page, _, cx) = mount_with(cx, live(vec![built_in_pair("a")]), release_board_default());

    cx.simulate_resize(size(px(390.), px(544.)));
    tree(cx);
    let at = "for new work at 390×544";
    assert!(
        cx.debug_bounds("header-entry-readiness").is_none(),
        "a narrow title line keeps no entry"
    );
    let repo = inside(cx, "repo", 390., at);
    let more = inside(cx, "header-more", 390., at);
    assert!(
        more.top() >= px(44.) && repo.right() <= more.left(),
        "More sits beside the repository {at}"
    );
    let switcher = inside(cx, "layouts", 390., at);
    let models = inside(cx, "models", 390., at);
    assert!(
        switcher.bottom() <= px(44.) && switcher.right() <= models.left(),
        "{at}"
    );
    assert!(
        cx.debug_bounds("header-tray").is_none(),
        "More starts closed"
    );
    cx.simulate_click(more.center(), Default::default());
    let shown = tree(cx);
    assert!(
        shown.contains("Local checklist 0/3"),
        "More shows the gauge {shown}"
    );
    assert!(page.update(cx, |p, _| p.surfaces.header_more));
    let tray = inside(cx, "header-tray", 390., at);
    let gauge = inside(cx, "header-entry-readiness", 390., at);
    assert!(
        tray.top() >= more.bottom() && gauge.top() >= tray.top() && gauge.bottom() <= tray.bottom(),
        "{at}"
    );

    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_resize(size(px(1920.), px(1000.)));
    tree(cx);
    let at = "for open work at 1920×1000";
    let switcher = inside(cx, "layouts", 1920., at);
    let gauge = inside(cx, "header-entry-readiness", 1920., at);
    let models = inside(cx, "models", 1920., at);
    assert!(
        gauge.bottom() <= px(44.),
        "the gauge sits in the title line {at}"
    );
    assert!(
        switcher.right() <= gauge.left() && gauge.right() <= models.left(),
        "order 850 sits between Layout and Models {at}"
    );
    assert!(
        gauge.size.width <= px(crate::surface::render::HEADER_ENTRY),
        "{at}"
    );
    assert!(
        cx.debug_bounds("header-more").is_none() && cx.debug_bounds("header-tray").is_none(),
        "{at}"
    );

    // Wherever the gauge goes, Studio's own controls keep their order and never overlap it.
    for (width, height) in [(1440., 900.), (1050., 800.), (720., 544.), (390., 544.)] {
        cx.simulate_resize(size(px(width), px(height)));
        tree(cx);
        let at = format!("for open work at {width}×{height}");
        let switcher = inside(cx, "layouts", width, &at);
        let models = inside(cx, "models", width, &at);
        assert!(
            switcher.bottom() <= px(44.) && switcher.right() <= models.left(),
            "{at}"
        );
        let gauge = inside(cx, "header-entry-readiness", width, &at);
        match cx.debug_bounds("header-more") {
            Some(more) => {
                assert!(
                    more.right() <= px(width)
                        && !more.intersects(&switcher)
                        && !more.intersects(&models),
                    "{at}"
                );
                assert!(
                    gauge.top() >= more.bottom(),
                    "an entry without room shows under the header {at}"
                );
            }
            None => {
                assert!(width >= 646., "a narrow title line keeps no entry {at}");
                assert!(
                    switcher.right() <= gauge.left() && gauge.right() <= models.left(),
                    "{at}"
                );
            }
        }
    }
}

/// The same view in two header entries draws twice without sharing an element id, inline and
/// under More.
#[cfg(debug_assertions)]
#[gpui::test]
fn one_view_in_two_header_entries_draws_twice(cx: &mut TestAppContext) {
    let manifest = r#"{
      "surface": 1, "id": "twice", "version": "1.0.0", "title": "Twice",
      "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": { "n": 3 } },
      "layouts": { "compact": { "chrome": { "sidebar": false, "header": true, "rail": false }, "root": { "kind": "part", "part": "conversation" } } },
      "slots": [
        { "slot": "header", "id": "first", "order": 850, "view": "tally" },
        { "slot": "header", "id": "second", "order": 860, "view": "tally" }
      ]
    }"#;
    let tally = r#"{ "view": 1, "id": "tally", "title": "Tally", "root": { "type": "gauge", "value": { "$state": "/n" }, "max": 10, "label": "Tally three" } }"#;
    let files: surface::ir::Files = [("surface.json", manifest), ("views/tally.json", tally)]
        .iter()
        .map(|(name, text)| ((*name).to_owned(), text.as_bytes().to_vec()))
        .collect();
    let bundle = surface::ir::parse(&files, &surface::canonical_hash(&files))
        .unwrap_or_else(|p| panic!("{p:?}"));
    let mut catalog = Catalog {
        listings: vec![Listing {
            bundle: Rc::new(bundle),
            origin: Origin::Installed,
        }],
        ..Catalog::default()
    };
    catalog.defaults.set(Scope::User, Some("twice".into()));
    let (page, _, cx) = mount(cx, catalog);

    cx.simulate_resize(size(px(1920.), px(1000.)));
    let shown = tree(cx);
    assert!(shown.matches("Tally three").count() >= 2, "{shown}");
    let first = inside(cx, "header-entry-first", 1920., "inline");
    let second = inside(cx, "header-entry-second", 1920., "inline");
    assert!(first.right() <= second.left() && second.bottom() <= px(44.));

    cx.simulate_resize(size(px(390.), px(544.)));
    tree(cx);
    page.update(cx, |p, cx| {
        p.surfaces.header_more = true;
        cx.notify();
    });
    let shown = tree(cx);
    assert!(shown.matches("Tally three").count() >= 2, "{shown}");
    let first = inside(cx, "header-entry-first", 390., "under More");
    let second = inside(cx, "header-entry-second", 390., "under More");
    assert!(!first.intersects(&second) && first.top() >= px(44.));
}

#[cfg(debug_assertions)]
fn button_key(view: &str, text: &str) -> String {
    let bundle = surface::example("release-board").unwrap().bundle().unwrap();
    let Ok(found) = &bundle.views[view] else {
        panic!("{view} parses")
    };
    let mut key = String::new();
    found.root.walk(&mut |el| {
        if let surface::ir::Kind::Button { label, .. } = &el.kind
            && label == &json!(text)
        {
            key = el.key.clone();
        }
    });
    key
}

/// Lanes wrap instead of scrolling sideways, so no lane is cut at a side or narrower than a
/// readable card, and the board keeps practical done and reset actions.
#[cfg(debug_assertions)]
#[gpui::test]
fn the_board_wraps_its_lanes_so_every_lane_is_readable(cx: &mut TestAppContext) {
    let (page, _, cx) = mount(cx, release_board_default());
    const LANES: [&str; 4] = [
        "board-lane-0",
        "board-lane-1",
        "board-lane-2",
        "board-lane-3",
    ];
    for (width, height) in [(390., 900.), (1050., 800.), (1440., 900.)] {
        cx.simulate_resize(size(px(width), px(height)));
        let shown = tree(cx);
        let at = format!("at {width}×{height}");
        // Every width, the compact tab included, says that the board tests only the local checkout.
        for words in [
            "Local checklist · 0 of 3 done",
            "Test local checkout",
            "Local checkout only. Proposal untested here.",
            "Test checkout",
        ] {
            assert!(shown.contains(words), "{words} is missing {at}");
        }
        let panel = cx
            .debug_bounds("view-board")
            .unwrap_or_else(|| panic!("the board is drawn {at}"));
        let lanes: Vec<_> = LANES
            .iter()
            .map(|l| {
                cx.debug_bounds(l)
                    .unwrap_or_else(|| panic!("{l} is drawn {at}"))
            })
            .collect();
        for (i, lane) in lanes.iter().enumerate() {
            assert!(
                lane.left() >= panel.left() && lane.right() <= panel.right(),
                "lane {i} is not cut at a side {at}: {lane:?} in {panel:?}"
            );
            assert!(
                lane.size.width >= px(crate::surface::render::LANE),
                "lane {i} is wide enough for its cards {at}: {lane:?}"
            );
            for other in &lanes[i + 1..] {
                assert!(!lane.intersects(other), "lanes never overlap {at}");
            }
        }
        if width < 1000. {
            assert!(
                lanes
                    .windows(2)
                    .all(|pair| pair[1].top() >= pair[0].bottom()),
                "a narrow board stacks its lanes {at}"
            );
        }
    }

    let card = page.update(cx, |p, _| p.surface_snapshot()).state["lanes"][0]["cards"][1].clone();
    let key = board_key();
    page.update_in(cx, |p, w, cx| {
        let done = Trigger::Element {
            view: "board".into(),
            key: key.clone(),
            handler: surface::Handler::Action(1),
        };
        p.surface_dispatch(done, json!({ "item": card, "lane": 0, "index": 1 }), w, cx);
    });
    assert_eq!(
        page.update(cx, |p, _| p.surface_snapshot()).state["lanes"][2]["cards"][0]["id"],
        "changelog"
    );
    let shown = tree(cx);
    for label in [
        "Move to Running",
        "Move to Needs work",
        "Reopen",
        "Reset board",
        "Test checkout",
        "Local checklist · 1 of 3 done",
    ] {
        assert!(shown.contains(label), "{label} is missing");
    }
    let reset = button_key("board", "Reset board");
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(
            Trigger::Element {
                view: "board".into(),
                key: reset,
                handler: surface::Handler::On,
            },
            json!({}),
            w,
            cx,
        );
    });
    let state = page.update(cx, |p, _| p.surface_snapshot()).state;
    assert_eq!(
        state["lanes"][0]["cards"].as_array().unwrap().len(),
        3,
        "every card is back in To do"
    );
    assert!(state["lanes"][2]["cards"].as_array().unwrap().is_empty());
    // Reset restores the same words as a fresh board.
    let board = installed("release-board").bundle;
    assert_eq!(
        state["lanes"], board.manifest.initial["lanes"],
        "reset matches the first state"
    );
    assert_eq!(
        state["lanes"][0]["cards"][0]["detail"],
        "Local checkout only. Proposal untested here."
    );
}

/// A number field of a form shows its title once, above the stepper. The stepper keeps the
/// title for a screen reader.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_number_field_shows_its_title_once(cx: &mut TestAppContext) {
    let mut catalog = Catalog {
        listings: vec![installed("intake-form")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::User, Some("intake-form".into()));
    let (_, _, cx) = mount(cx, catalog);
    cx.simulate_resize(size(px(1280.), px(900.)));
    let shown = tree(cx);
    assert!(
        shown.contains("Decrease Effort in hours") && shown.contains("Effort in hours: "),
        "{shown}"
    );
    let field = cx
        .debug_bounds("surface-field-estimate")
        .expect("the estimate field is drawn");
    // One 19-point title, a 4-point gap and the 32-point stepper. A second title adds 23.
    assert!(field.size.height < px(70.), "{field:?}");
}

/// A manifest with one compact layout and no sidebar or rail. Tests add slots and state.
fn manifest(id: &str, root: serde_json::Value) -> serde_json::Value {
    json!({
        "surface": 1, "id": id, "version": "1.0.0", "title": id,
        "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": {} },
        "layouts": { "compact": { "chrome": { "sidebar": false, "header": true, "rail": false }, "root": root } }
    })
}

/// Parses `manifest` with views named by id, each given by its root element.
fn custom(
    manifest: serde_json::Value,
    views: Vec<(&str, serde_json::Value)>,
) -> Result<surface::Bundle, Vec<surface::Problem>> {
    let files: surface::Files =
        std::iter::once(("surface.json".to_owned(), manifest.to_string().into_bytes()))
            .chain(views.into_iter().map(|(name, root)| {
                let text =
                    json!({ "view": 1, "id": name, "title": name, "root": root }).to_string();
                (format!("views/{name}.json"), text.into_bytes())
            }))
            .collect();
    surface::ir::parse(&files, &surface::canonical_hash(&files))
}

/// A window whose layout is `bundle`, chosen for every place.
fn chosen(
    cx: &mut TestAppContext,
    bundle: surface::Bundle,
) -> (
    Entity<WorkingPage<Surfaced>>,
    Rc<RefCell<Surfaced>>,
    &mut VisualTestContext,
) {
    let id = bundle.id().to_owned();
    let mut catalog = Catalog {
        listings: vec![Listing {
            bundle: Rc::new(bundle),
            origin: Origin::Installed,
        }],
        ..Catalog::default()
    };
    catalog.defaults.set(Scope::User, Some(id));
    mount(cx, catalog)
}

fn replace(part: &str, view: &str) -> serde_json::Value {
    json!({ "replace": format!("part:{part}"), "view": view, "fallback": "builtin" })
}

/// A line of text above an embed of `part`.
fn wrapping(text: &str, part: &str) -> serde_json::Value {
    json!({ "type": "stack", "children": [{ "type": "text", "text": text }, { "type": "embed", "part": part }] })
}

/// The native parts drawn in the last frame.
fn parts(
    page: &Entity<WorkingPage<Surfaced>>,
    cx: &mut VisualTestContext,
) -> Vec<surface::layout::Part> {
    page.update(cx, |p, _| {
        p.surfaces.drawn.borrow().iter().copied().collect()
    })
}

/// A list of `count` numbers, one text element each, under one list element.
fn numbers(count: u64) -> serde_json::Value {
    json!({ "type": "list", "label": "Rows", "items": { "$range": count }, "item": { "type": "text", "text": { "$item": "" } } })
}

const STOPPED: &str = "This view draws more than 4,000 elements.";

/// Tab until `handle` has the keyboard. It fails when Tab never reaches it.
fn reach(cx: &mut VisualTestContext, handle: &gpui::FocusHandle) {
    for _ in 0..200 {
        if cx.update(|w, _| handle.is_focused(w)) {
            return;
        }
        press(cx, "tab");
    }
    panic!("Tab never reached the element");
}

#[cfg(debug_assertions)]
fn tap(cx: &mut VisualTestContext, selector: &'static str) {
    cx.run_until_parked();
    let bounds = cx
        .debug_bounds(selector)
        .unwrap_or_else(|| panic!("{selector} is drawn"));
    cx.simulate_click(bounds.center(), Default::default());
    cx.run_until_parked();
}

/// A view that replaces a part and embeds that same part once recursed until the window
/// crashed. Now the embed inside the replacement is the built-in part, and drawing ends.
#[gpui::test]
fn a_replacement_that_embeds_its_own_part_shows_the_built_in_part(cx: &mut TestAppContext) {
    let mut m = manifest("direct", json!({ "kind": "part", "part": "changesReview" }));
    m["slots"] = json!([replace("changesReview", "wrap")]);
    let bundle = custom(
        m,
        vec![("wrap", wrapping("Wrapped review", "changesReview"))],
    )
    .unwrap_or_else(|p| panic!("{p:?}"));
    let (page, _, cx) = chosen(cx, bundle);
    cx.simulate_resize(size(px(1280.), px(900.)));
    let shown = tree(cx);
    assert!(shown.contains("Wrapped review"), "{shown}");
    assert!(
        parts(&page, cx).contains(&surface::layout::Part::ChangesReview),
        "the built-in part draws inside its replacement"
    );
}

/// Two replacements that embed each other's part end at a built-in part too.
#[gpui::test]
fn a_cycle_through_two_replacements_ends_at_a_built_in_part(cx: &mut TestAppContext) {
    use surface::layout::Part;
    let mut m = manifest(
        "indirect",
        json!({ "kind": "part", "part": "changesReview" }),
    );
    m["slots"] = json!([
        replace("changesReview", "first"),
        replace("myView", "second")
    ]);
    let views = vec![
        ("first", wrapping("First wrapper", "myView")),
        ("second", wrapping("Second wrapper", "changesReview")),
    ];
    let (page, _, cx) = chosen(cx, custom(m, views).unwrap_or_else(|p| panic!("{p:?}")));
    cx.simulate_resize(size(px(1280.), px(900.)));
    let shown = tree(cx);
    assert!(
        shown.contains("First wrapper") && shown.contains("Second wrapper"),
        "{shown}"
    );
    let drawn = parts(&page, cx);
    assert!(
        drawn.contains(&Part::ChangesReview) && !drawn.contains(&Part::MyView),
        "{drawn:?}"
    );
}

/// A replacement whose root cannot draw leaves the built-in part in its place and says why.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_replacement_whose_root_fails_shows_the_built_in_part(cx: &mut TestAppContext) {
    let mut m = manifest("broken", json!({ "kind": "part", "part": "changesReview" }));
    m["slots"] = json!([replace("changesReview", "broken")]);
    let root = json!({ "type": "text", "text": { "$div": [1, 0] } });
    let (page, _, cx) = chosen(
        cx,
        custom(m, vec![("broken", root)]).unwrap_or_else(|p| panic!("{p:?}")),
    );
    cx.simulate_resize(size(px(1280.), px(900.)));
    let shown = tree(cx);
    assert!(
        shown.contains("broken could not be drawn, so Studio shows its own Changes here."),
        "{shown}"
    );
    assert!(cx.debug_bounds("surface-replacement-fallback").is_some());
    assert!(parts(&page, cx).contains(&surface::layout::Part::ChangesReview));
}

/// A replacement drawn inside another view spends that view's budget. A hundred embeds of a
/// replaced part, each a hundred elements, stop at 4,000, and the stopped drawing holds no part.
#[gpui::test]
fn a_replacement_spends_the_budget_of_the_view_that_embeds_it(cx: &mut TestAppContext) {
    let mut m = manifest("nested", json!({ "kind": "view", "view": "outer" }));
    m["slots"] = json!([replace("changesReview", "hundred")]);
    let outer = json!({ "type": "list", "label": "Embeds", "items": { "$range": 100 }, "item": { "type": "embed", "part": "changesReview" } });
    let (page, _, cx) = chosen(
        cx,
        custom(m, vec![("outer", outer), ("hundred", numbers(99))])
            .unwrap_or_else(|p| panic!("{p:?}")),
    );
    cx.simulate_resize(size(px(1280.), px(900.)));
    let shown = tree(cx);
    assert!(shown.contains(STOPPED), "{shown}");
    assert!(
        !parts(&page, cx).contains(&surface::layout::Part::ChangesReview),
        "nothing of a stopped drawing holds a part"
    );
}

/// Every element and every control that an element builds from data pays before it is built,
/// in a layout's views and in a slot's views alike. Exactly 4,000 elements draw. One more stops,
/// and so does a list of a hundred selects that would build ten thousand buttons.
#[gpui::test]
fn every_drawing_pays_for_the_controls_it_builds(cx: &mut TestAppContext) {
    let selects = json!({ "type": "list", "label": "Picks", "items": { "$range": 100 },
        "item": { "type": "select", "bind": "/pick", "label": "Pick", "options": { "$range": 100 } } });
    let small = json!({ "type": "text", "text": "Small" });
    let cases = [
        ("exact", numbers(3_999), None, false),
        ("over", numbers(4_000), None, true),
        ("generated", selects, None, true),
        ("header", small, Some(numbers(4_000)), true),
    ];
    for (name, root, header, stops) in cases {
        let mut m = manifest(name, json!({ "kind": "view", "view": "main" }));
        let mut views = vec![("main", root)];
        if let Some(entry) = header {
            m["slots"] = json!([{ "slot": "header", "id": "big", "order": 850, "view": "entry" }]);
            views.push(("entry", entry));
        }
        let (_, _, window) = chosen(cx, custom(m, views).unwrap_or_else(|p| panic!("{p:?}")));
        window.simulate_resize(size(px(1920.), px(1000.)));
        let shown = tree(window);
        assert_eq!(shown.contains(STOPPED), stops, "{name}");
    }
}

/// A field with only a negative maximum draws, steps below the maximum and never above it.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_number_field_with_only_a_negative_maximum_steps_below_it(cx: &mut TestAppContext) {
    let mut m = manifest("below", json!({ "kind": "view", "view": "main" }));
    m["state"]["schema"] = json!({ "type": "object", "properties": { "entry": { "type": "object", "properties": {
        "depth": { "type": "integer", "title": "Depth", "maximum": -1 } } } } });
    let form = json!({ "type": "form", "label": "Entry", "schema": "/properties/entry", "fields": ["depth"] });
    let bundle = custom(m, vec![("main", form)]).unwrap_or_else(|p| panic!("{p:?}"));
    let key = match &bundle.views["main"] {
        Ok(view) => view.root.key.clone(),
        Err(why) => panic!("{why}"),
    };
    let (page, _, cx) = chosen(cx, bundle);
    cx.simulate_resize(size(px(1280.), px(900.)));
    assert!(tree(cx).contains("Decrease Depth"), "the field draws");
    let less: &'static str = Box::leak(format!("surface-main-{key}-depth-less").into_boxed_str());
    let more: &'static str = Box::leak(format!("surface-main-{key}-depth-more").into_boxed_str());
    let depth = |page: &Entity<WorkingPage<Surfaced>>, cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.surfaces
                .forms
                .get(&surface::page::form_key("main", &key))
                .and_then(|f| f.value.get("depth").and_then(serde_json::Value::as_f64))
        })
    };
    tap(cx, less);
    tap(cx, more);
    tap(cx, more);
    assert_eq!(
        depth(&page, cx),
        Some(-1.),
        "a step never passes the maximum"
    );
    tap(cx, less);
    assert_eq!(depth(&page, cx), Some(-2.), "and steps freely below it");
}

/// Bounds that hold no value are refused when the bundle is read, so no form draws them.
#[test]
fn a_number_field_whose_bounds_hold_no_value_is_refused() {
    let form = || json!({ "type": "form", "label": "Entry", "schema": "/properties/entry", "fields": ["n"] });
    let with = |field: serde_json::Value| {
        let mut m = manifest("bounds", json!({ "kind": "view", "view": "main" }));
        m["state"]["schema"] = json!({ "type": "object", "properties": { "entry": { "type": "object", "properties": { "n": field } } } });
        custom(m, vec![("main", form())])
    };
    for field in [
        json!({ "type": "number", "minimum": 10, "maximum": 5 }),
        json!({ "type": "integer", "minimum": 0.2, "maximum": 0.8 }),
    ] {
        let Err(problems) = with(field.clone()) else {
            panic!("{field} holds no value and is refused")
        };
        assert!(
            problems
                .iter()
                .any(|p| p.pointer.ends_with("/fields/0") && p.message.contains("minimum")),
            "{problems:?}"
        );
    }
    for field in [
        json!({ "type": "integer", "minimum": 1, "maximum": 1 }),
        json!({ "type": "number", "maximum": -1 }),
    ] {
        assert!(with(field.clone()).is_ok(), "{field} holds a value");
    }
}

/// A centered layer larger than the smallest window keeps 12 points from every edge of its
/// overlay, exactly as the solver places it, instead of leaving the window.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_large_centered_layer_stays_whole_in_the_smallest_window(cx: &mut TestAppContext) {
    let root = json!({ "kind": "overlay", "anchor": "center", "width": 1200, "height": 2000,
        "base": { "kind": "view", "view": "base" }, "layer": { "kind": "view", "view": "pop" } });
    let views = vec![
        ("base", json!({ "type": "text", "text": "Under the layer" })),
        ("pop", json!({ "type": "text", "text": "The layer" })),
    ];
    let (_, _, cx) = chosen(
        cx,
        custom(manifest("center", root), views).unwrap_or_else(|p| panic!("{p:?}")),
    );
    cx.simulate_resize(size(px(390.), px(544.)));
    tree(cx);
    let base = cx.debug_bounds("view-base").expect("the base is drawn");
    let layer = cx.debug_bounds("view-pop").expect("the layer is drawn");
    // 12 points of room, then the layer's 1-point border.
    let near = |a: gpui::Pixels, b: gpui::Pixels| (f32::from(a) - f32::from(b)).abs() <= 1.5;
    assert!(
        near(layer.left(), base.left() + px(13.)) && near(layer.right(), base.right() - px(13.)),
        "{layer:?} in {base:?}"
    );
    assert!(
        near(layer.top(), base.top() + px(13.)) && near(layer.bottom(), base.bottom() - px(13.)),
        "{layer:?} in {base:?}"
    );
    assert!(
        layer.left() >= px(0.) && layer.right() <= px(390.) && layer.bottom() <= px(544.),
        "{layer:?}"
    );
}

/// A key whose task the model no longer lists is no task to the solver, to the drawing and to
/// the mounted views alike, so a `task` condition never draws a leaf the solver left out.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_key_without_a_listed_task_is_no_task_anywhere(cx: &mut TestAppContext) {
    let root = json!({ "kind": "split", "axis": "row", "children": [
        { "kind": "view", "view": "open", "when": { "task": true } },
        { "kind": "view", "view": "none", "when": { "task": false } } ] });
    let views = vec![
        ("open", json!({ "type": "text", "text": "With a task" })),
        ("none", json!({ "type": "text", "text": "Without a task" })),
    ];
    let (page, port, cx) = chosen(
        cx,
        custom(manifest("tasks", root), views).unwrap_or_else(|p| panic!("{p:?}")),
    );
    cx.simulate_resize(size(px(1280.), px(900.)));
    page.update(cx, |p, cx| {
        p.key = Some("gone".into());
        cx.notify();
    });
    tree(cx);
    let (task, solved, drawn, mounted) = page.update(cx, |p, _| {
        let live = port.borrow();
        let frame = p.surface_frame(
            live.model(),
            px(1280.),
            px(900.),
            surface::layout::TITLE + 1.,
        );
        let solved: Vec<String> = frame.leaf_rects().map(|(id, _)| id.clone()).collect();
        let mut drawn: Vec<String> = p
            .surface_drawn_leaves(&frame)
            .iter()
            .map(|n| n.id.clone())
            .collect();
        drawn.sort();
        (frame.task, solved, drawn, p.surfaces.mounted.clone())
    });
    assert!(!task, "a key whose task is gone is no task");
    assert_eq!(solved, drawn, "the drawing shows what the solver placed");
    assert!(
        mounted.contains("none") && !mounted.contains("open"),
        "{mounted:?}"
    );
    assert!(cx.debug_bounds("view-none").is_some() && cx.debug_bounds("view-open").is_none());
}

#[cfg(debug_assertions)]
fn lanes_of(page: &Entity<WorkingPage<Surfaced>>, cx: &mut VisualTestContext) -> serde_json::Value {
    page.update(cx, |p, _| p.surface_snapshot()).state["lanes"].clone()
}

#[cfg(debug_assertions)]
fn card_ids(lanes: &serde_json::Value, lane: usize) -> Vec<String> {
    lanes[lane]["cards"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap().to_owned())
        .collect()
}

/// The person drags Changelog out of Green while the checks run. The checks pass and put their
/// card first in Green, where Changelog was. The drop then moves Changelog, never the checks.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_card_dragged_before_a_flow_settled_is_the_card_that_moves(cx: &mut TestAppContext) {
    let (page, port, cx) = mount_with(cx, live(vec![built_in_pair("a")]), board_everywhere());
    page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_resize(size(px(1920.), px(1200.)));
    tree(cx);
    let key = board_key();
    let changelog = lanes_of(&page, cx)[0]["cards"][1].clone();
    assert_eq!(changelog["id"], "changelog");
    page.update_in(cx, |p, w, cx| {
        let done = Trigger::Element {
            view: "board".into(),
            key: key.clone(),
            handler: surface::Handler::Action(1),
        };
        p.surface_dispatch(
            done,
            json!({ "item": changelog, "lane": 0, "index": 1 }),
            w,
            cx,
        );
    });
    let shortcut = cx.update(|_, cx| {
        if cx.platform_info().is_mac() {
            "cmd-shift-r"
        } else {
            "ctrl-shift-r"
        }
    });
    press(cx, shortcut);
    let call = calls(&port).pop().expect("the checks started");
    tree(cx);
    assert_eq!(card_ids(&lanes_of(&page, cx), 2), ["changelog"]);

    let card = cx
        .debug_bounds("board-card-2-0")
        .expect("Changelog is first in Green");
    let start = card.origin + gpui::point(px(24.), px(12.));
    cx.simulate_mouse_down(start, gpui::MouseButton::Left, Default::default());
    cx.simulate_mouse_move(
        start + gpui::point(px(40.), px(40.)),
        gpui::MouseButton::Left,
        Default::default(),
    );

    let passed = vec![
        json!({"op": "test", "path": "/lanes/1/cards/0/id", "value": "checks"}),
        json!({"op": "move", "from": "/lanes/1/cards/0", "path": "/lanes/2/cards/0"}),
    ];
    let settled = Reply::Settled {
        execution: call.execution.clone(),
        ok: true,
        patch: passed,
        reason: None,
    };
    page.update_in(cx, |p, w, cx| p.observe(Event::Surface(settled), w, cx));
    tree(cx);
    assert_eq!(
        card_ids(&lanes_of(&page, cx), 2),
        ["checks", "changelog"],
        "the checks took Green's first place"
    );

    let todo = cx
        .debug_bounds("board-lane-0")
        .expect("To do is drawn")
        .center();
    cx.simulate_mouse_move(todo, gpui::MouseButton::Left, Default::default());
    cx.simulate_mouse_up(todo, gpui::MouseButton::Left, Default::default());
    cx.run_until_parked();
    let after = lanes_of(&page, cx);
    assert_eq!(card_ids(&after, 2), ["checks"], "the checks stay green");
    assert_eq!(
        card_ids(&after, 0).last().map(String::as_str),
        Some("changelog"),
        "the dragged card moved"
    );
}

/// A submitted report in the table is reached with Tab and opened with Return, and its row is
/// named by its cells.
#[gpui::test]
fn a_submitted_report_is_reached_and_opened_by_keyboard(cx: &mut TestAppContext) {
    let mut catalog = Catalog {
        listings: vec![installed("intake-form")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::User, Some("intake-form".into()));
    let (page, _, cx) = mount(cx, catalog);
    cx.simulate_resize(size(px(1280.), px(900.)));
    tree(cx);
    let bundle = installed("intake-form").bundle;
    let Ok(view) = &bundle.views["intake"] else {
        panic!("the intake view parses")
    };
    let (mut form, mut table) = (String::new(), String::new());
    view.root.walk(&mut |el| match el.kind {
        surface::ir::Kind::Form { .. } => form = el.key.clone(),
        surface::ir::Kind::Table { .. } => table = el.key.clone(),
        _ => {}
    });
    let report = json!({ "title": "Crash on save", "severity": "high", "reproducible": true, "steps": "", "estimate": 2 });
    page.update_in(cx, |p, w, cx| {
        let submit = Trigger::Element {
            view: "intake".into(),
            key: form.clone(),
            handler: surface::Handler::Submit,
        };
        p.surface_dispatch(submit, json!({ "value": report }), w, cx);
    });
    let shown = tree(cx);
    assert!(
        shown.contains("Crash on save · high · 2"),
        "the row is named by its cells {shown}"
    );
    let table_key = surface::page::input_key("intake", &table, None);
    let handle = page
        .update(cx, |p, _| p.surfaces.focus.get(&table_key).cloned())
        .expect("the table takes the keyboard");
    // A table that runs steps is a keyboard stop and still scrolls its rows.
    assert!(
        page.update(cx, |p, _| p.surfaces.lists.contains_key(&table_key)),
        "the table keeps its scroll"
    );
    reach(cx, &handle);
    let before = page.update(cx, |p, cx| p.editor.text(cx).to_owned());
    assert!(!before.contains("Look at the bug report"), "{before}");
    press(cx, "enter");
    let after = page.update(cx, |p, cx| p.editor.text(cx).to_owned());
    assert!(
        after.contains("Look at the bug report “Crash on save” again."),
        "{after}"
    );
}

/// A list that runs steps is one keyboard stop. Up and Down move, Return opens the row. The
/// layout has no request, so the keyboard starts from the page and not from a hidden editor.
/// A view with the request that only the wide layout draws changes nothing at other widths.
#[gpui::test]
fn a_list_that_runs_steps_is_one_keyboard_stop(cx: &mut TestAppContext) {
    let list = json!({ "type": "list", "label": "Fruit", "items": ["apple", "pear", "plum"],
        "item": { "type": "text", "text": { "$item": "" } },
        "on": [{ "do": "local.set", "path": "/picked", "value": { "$event": "/item" } }] });
    let mut m = manifest("fruit", json!({ "kind": "view", "view": "main" }));
    m["layouts"]["wide"] = json!({ "chrome": { "sidebar": false, "header": true, "rail": false }, "root": { "kind": "view", "view": "chat" } });
    let bundle = custom(
        m,
        vec![("main", list), ("chat", wrapping("Chat", "composer"))],
    )
    .unwrap_or_else(|p| panic!("{p:?}"));
    let key = match &bundle.views["main"] {
        Ok(view) => view.root.key.clone(),
        Err(why) => panic!("{why}"),
    };
    let (page, _, cx) = chosen(cx, bundle);
    // Compact and regular draw the list alone. Wide draws the view with the request.
    for (width, request) in [(390., false), (1280., true), (720., false)] {
        cx.simulate_resize(size(px(width), px(900.)));
        page.update_in(cx, |p, w, cx| p.editor.focus(w, cx));
        tree(cx);
        let kept = page.update_in(cx, |p, w, cx| p.editor.focused(w, cx));
        assert_eq!(
            kept, request,
            "the request keeps the keyboard at {width} wide"
        );
    }
    let handle = page
        .update(cx, |p, _| {
            p.surfaces
                .focus
                .get(&surface::page::input_key("main", &key, None))
                .cloned()
        })
        .expect("the list takes the keyboard");
    reach(cx, &handle);
    press(cx, "down");
    press(cx, "down");
    press(cx, "up");
    press(cx, "enter");
    assert_eq!(
        page.update(cx, |p, _| p.surface_snapshot()).state["picked"],
        "pear"
    );
}

/// A click on a cell gives the grid the keyboard, so arrows and the game's own keys reach it and
/// never the request that had focus.
#[cfg(debug_assertions)]
#[gpui::test]
fn a_click_on_a_cell_gives_the_grid_the_keyboard(cx: &mut TestAppContext) {
    let mut catalog = Catalog {
        listings: vec![installed("tic-tac-toe")],
        ..Catalog::default()
    };
    catalog
        .defaults
        .set(Scope::Home, Some("tic-tac-toe".into()));
    let (page, _, cx) = mount(cx, catalog);
    cx.simulate_resize(size(px(1280.), px(900.)));
    tree(cx);
    page.update_in(cx, |p, w, cx| p.editor.focus(w, cx));
    tap(cx, "cell-0");
    let grid = page
        .update(cx, |p, _| p.surfaces.focus.values().next().cloned())
        .expect("the grid can take focus");
    assert!(
        cx.update(|w, _| grid.is_focused(w)),
        "the grid has the keyboard"
    );
    press(cx, "right");
    press(cx, "enter");
    let cells = page.update(cx, |p, _| p.surface_snapshot()).state["cells"].clone();
    assert_eq!(cells.as_array().unwrap()[0..2], [json!("X"), json!("O")]);
    press(cx, "n");
    let cells = page.update(cx, |p, _| p.surface_snapshot()).state["cells"].clone();
    assert!(
        cells.as_array().unwrap().iter().all(|c| c == ""),
        "N reached the grid: {cells}"
    );
    assert_eq!(
        page.update(cx, |p, cx| p.editor.text(cx).to_owned()),
        "",
        "nothing reached the request"
    );
}

/// A replacement whose root cannot work out its own label, state or value is a fault, so the
/// built-in part stays. Before, a button showed the error as its name and still ran its steps.
#[gpui::test]
fn a_replacement_whose_root_expression_fails_shows_the_built_in_part(cx: &mut TestAppContext) {
    let broken = json!({ "$div": [1, 0] });
    let set = json!([{ "do": "local.set", "path": "/pressed", "value": true }]);
    let roots = [
        (
            "label",
            json!({ "type": "button", "label": broken, "on": set }),
        ),
        (
            "enabled",
            json!({ "type": "button", "label": "Go", "enabled": broken, "on": set }),
        ),
        (
            "value",
            json!({ "type": "button", "label": "Go", "value": broken, "on": set }),
        ),
        (
            "gauge",
            json!({ "type": "gauge", "value": 1, "label": broken }),
        ),
        (
            "progress",
            json!({ "type": "progress", "value": 1, "label": broken }),
        ),
        (
            "sparkline",
            json!({ "type": "sparkline", "values": [1, 2], "label": broken }),
        ),
    ];
    for (name, root) in roots {
        let mut m = manifest(name, json!({ "kind": "part", "part": "changesReview" }));
        m["slots"] = json!([replace("changesReview", "broken")]);
        let (page, _, window) = chosen(
            cx,
            custom(m, vec![("broken", root)]).unwrap_or_else(|p| panic!("{p:?}")),
        );
        window.simulate_resize(size(px(1280.), px(900.)));
        let shown = tree(window);
        assert!(
            shown.contains("broken could not be drawn, so Studio shows its own Changes here."),
            "{name}: {shown}"
        );
        assert!(
            parts(&page, window).contains(&surface::layout::Part::ChangesReview),
            "{name}"
        );
    }
}

/// A table's rows draw after its view, as they scroll into view, and spend what the view's
/// drawing left. A view that used its last element leaves a table no rows, and two tables share
/// what it left instead of each starting a budget of its own.
#[gpui::test]
fn the_rows_of_every_table_spend_what_their_drawing_left(cx: &mut TestAppContext) {
    let table = |name: &str| {
        json!({ "type": "table", "label": name, "rows": [format!("{name} row")], "height": 80,
            "columns": [{ "title": "Name", "value": { "$item": "" } }] })
    };
    const ROWS_STOPPED: &str = "Studio stopped drawing these rows.";
    // The stack, each table and its one title, the list of numbers and its numbers: 3,998 or
    // 4,000 elements. Each row with its cell costs two more.
    let cases = [
        ("room", vec![table("Alder")], 3_994, 1),
        ("spent", vec![table("Alder")], 3_996, 0),
        ("shared", vec![table("Alder"), table("Birch")], 3_992, 1),
    ];
    for (name, mut children, count, rows) in cases {
        let tables = children.len();
        children.push(numbers(count));
        let root = json!({ "type": "stack", "children": children });
        let m = manifest(name, json!({ "kind": "view", "view": "main" }));
        let (_, _, window) = chosen(
            cx,
            custom(m, vec![("main", root)]).unwrap_or_else(|p| panic!("{p:?}")),
        );
        window.simulate_resize(size(px(1920.), px(1000.)));
        let shown = tree(window);
        assert!(
            !shown.contains("Studio stopped drawing it."),
            "{name}: the view itself draws whole {shown}"
        );
        let drawn = ["Alder row", "Birch row"]
            .iter()
            .filter(|row| shown.contains(*row))
            .count();
        assert_eq!(drawn, rows, "{name}: {shown}");
        assert_eq!(
            shown.contains(ROWS_STOPPED),
            rows < tables,
            "{name}: the rows that did not fit say so {shown}"
        );
    }
}

/// What Studio keeps by its place in a view cannot repeat in a list's item, so no copy of it is
/// left without the keyboard and no card move reaches the wrong copy. The bundle is refused with
/// a problem at that element. Text, buttons, choices, embeds and lists that run no steps repeat.
#[test]
fn a_list_item_refuses_what_studio_keeps_by_place() {
    let step = json!([{ "do": "local.set", "path": "/picked", "value": { "$event": "/value" } }]);
    let text = json!({ "type": "text", "text": { "$item": "" } });
    let outer = |item: serde_json::Value| json!({ "type": "list", "label": "Groups", "items": { "$state": "/groups" }, "item": item });
    let refused = [
        (
            json!({ "type": "list", "items": { "$item": "/fruit" }, "item": text, "on": step }),
            "/root/item",
            "cannot run steps",
        ),
        (
            json!({ "type": "stack", "children": [text, { "type": "board", "lanes": { "$item": "/lanes" } }] }),
            "/root/item/children/1",
            "A board",
        ),
        (
            json!({ "type": "table", "rows": { "$item": "/rows" }, "columns": [{ "title": "A", "value": text["text"] }] }),
            "/root/item",
            "A table",
        ),
        (
            json!({ "type": "cellgrid", "cells": { "$item": "/cells" } }),
            "/root/item",
            "A grid",
        ),
        (
            json!({ "type": "input", "bind": "/note", "label": "Note" }),
            "/root/item",
            "one draft",
        ),
        (
            json!({ "type": "scroll", "children": [text] }),
            "/root/item",
            "A scroll",
        ),
        (
            json!({ "type": "timer", "every": 1000 }),
            "/root/item",
            "A timer",
        ),
        // A board two lists deep is named once, by the list whose item holds it.
        (
            json!({ "type": "list", "items": { "$item": "/boards" }, "item": { "type": "board", "lanes": { "$item": "/lanes" } } }),
            "/root/item/item",
            "A board",
        ),
    ];
    for (item, pointer, says) in refused {
        let m = manifest("nested", json!({ "kind": "view", "view": "main" }));
        let Err(problems) = custom(m, vec![("main", outer(item.clone()))]) else {
            panic!("{item} is refused")
        };
        assert_eq!(problems.len(), 1, "{problems:?}");
        assert!(
            problems[0].pointer == pointer && problems[0].message.contains(says),
            "{problems:?}"
        );
    }
    let repeats = json!({ "type": "stack", "children": [
        text,
        { "type": "button", "label": { "$item": "" }, "value": { "$item": "" }, "on": step },
        { "type": "select", "bind": "/pick", "label": "Pick", "options": ["a", "b"], "on": step },
        { "type": "list", "items": { "$item": "/fruit" }, "item": text },
        { "type": "embed", "part": "changesReview" }
    ] });
    let m = manifest("repeats", json!({ "kind": "view", "view": "main" }));
    assert!(
        custom(m, vec![("main", outer(repeats))]).is_ok(),
        "what holds no state of its own repeats"
    );
}

/// Return on a table never opens a row that its view's budget stopped. With room the row draws
/// and opens. With none the table still takes the keyboard and shows its stopped line, and
/// Return leaves the state alone with a notice that says why.
#[gpui::test]
fn a_row_the_budget_stopped_never_opens_by_keyboard(cx: &mut TestAppContext) {
    let pick = json!([{ "do": "local.set", "path": "/picked", "value": { "$event": "/item" } }]);
    let table = json!({ "type": "table", "label": "Alder", "rows": ["Alder row"], "height": 80,
        "columns": [{ "title": "Name", "value": { "$item": "" } }], "on": pick });
    // As in `the_rows_of_every_table_spend_what_their_drawing_left`, 3,994 numbers leave the row
    // its two elements and 3,996 leave none.
    for (name, count, opens) in [("room", 3_994, true), ("spent", 3_996, false)] {
        let root = json!({ "type": "stack", "children": [table.clone(), numbers(count)] });
        let m = manifest(name, json!({ "kind": "view", "view": "main" }));
        let bundle = custom(m, vec![("main", root)]).unwrap_or_else(|p| panic!("{p:?}"));
        let key = match &bundle.views["main"] {
            Ok(view) => view.root.children()[0].key.clone(),
            Err(why) => panic!("{why}"),
        };
        let (page, _, window) = chosen(cx, bundle);
        window.simulate_resize(size(px(1920.), px(1000.)));
        let shown = tree(window);
        assert_eq!(shown.contains("Alder row"), opens, "{name}: {shown}");
        assert_eq!(
            shown.contains(
                "This view draws more than 4,000 elements. Studio stopped drawing these rows."
            ),
            !opens,
            "{name}: the elements ran out {shown}"
        );
        let handle = page
            .update(window, |p, _| {
                p.surfaces
                    .focus
                    .get(&surface::page::input_key("main", &key, None))
                    .cloned()
            })
            .expect("the table takes the keyboard");
        reach(window, &handle);
        press(window, "enter");
        let picked = page
            .update(window, |p, _| p.surface_snapshot())
            .state
            .get("picked")
            .cloned();
        assert_eq!(
            picked,
            opens.then(|| json!("Alder row")),
            "{name}: only a drawn row opens"
        );
        if !opens {
            let notice = page.update(window, |p, _| p.surfaces.notice.clone());
            assert!(
                notice
                    .as_deref()
                    .is_some_and(|n| n.contains("did not open")),
                "{name}: {notice:?}"
            );
        }
    }
}

/// An embed in a list's item draws the view that replaces its part once for every item, so that
/// view is held to the same rule, directly or through another replacement. A replacement that
/// holds nothing by place still repeats, and one that embeds its own part ends there.
#[test]
fn a_list_of_embeds_refuses_a_replacement_studio_keeps_by_place() {
    let text = json!({ "type": "text", "text": { "$item": "" } });
    let picker = json!({ "type": "list", "label": "Picks", "items": ["a", "b"], "item": text,
        "on": [{ "do": "local.set", "path": "/picked", "value": { "$event": "/item" } }] });
    let outer = |item: serde_json::Value| json!({ "type": "list", "label": "Groups", "items": { "$range": 2 }, "item": item });
    let embed = |part: &str| json!({ "type": "embed", "part": part });
    let refused = [
        (
            "direct",
            vec![replace("changesReview", "picker")],
            embed("changesReview"),
            "/root/item",
        ),
        (
            "indirect",
            vec![
                replace("myView", "wrap"),
                replace("changesReview", "picker"),
            ],
            json!({ "type": "stack", "children": [text, embed("myView")] }),
            "/root/item/children/1",
        ),
    ];
    for (name, slots, item, pointer) in refused {
        let mut m = manifest(name, json!({ "kind": "view", "view": "main" }));
        m["slots"] = json!(slots);
        let views = vec![
            ("main", outer(item)),
            ("wrap", wrapping("Wrap", "changesReview")),
            ("picker", picker.clone()),
        ];
        let Err(problems) = custom(m, views) else {
            panic!("{name} is refused")
        };
        assert_eq!(problems.len(), 1, "{name}: {problems:?}");
        let found = &problems[0];
        assert!(
            found.file == "views/main.json"
                && found.pointer == pointer
                && found.message.contains("views/picker.json")
                && found.message.contains("cannot run steps"),
            "{name}: {problems:?}"
        );
    }
    for (name, view) in [
        ("plain", numbers(3)),
        ("own", wrapping("Own", "changesReview")),
    ] {
        let mut m = manifest(name, json!({ "kind": "view", "view": "main" }));
        m["slots"] = json!([replace("changesReview", "inner")]);
        let views = vec![("main", outer(embed("changesReview"))), ("inner", view)];
        assert!(custom(m, views).is_ok(), "{name} repeats");
    }
}

/// `bundle` for every place, in a window with task a open and task b beside it. Both belong to
/// one repository.
fn in_task_a(
    cx: &mut TestAppContext,
    bundle: surface::Bundle,
) -> (
    Entity<WorkingPage<Surfaced>>,
    Rc<RefCell<Surfaced>>,
    &mut VisualTestContext,
) {
    let id = bundle.id().to_owned();
    let mut catalog = Catalog {
        listings: vec![Listing {
            bundle: Rc::new(bundle),
            origin: Origin::Installed,
        }],
        ..Catalog::default()
    };
    catalog.defaults.set(Scope::User, Some(id));
    let model = live(vec![built_in_pair("a"), built_in_pair("b")]);
    let (page, port, cx) = mount_with(cx, model, catalog);
    cx.simulate_resize(size(px(1280.), px(900.)));
    visit(&page, cx, "a");
    (page, port, cx)
}

fn visit(page: &Entity<WorkingPage<Surfaced>>, cx: &mut VisualTestContext, task: &str) {
    page.update_in(cx, |p, w, cx| p.go(Some(task.into()), w, cx));
    tree(cx);
}

/// The small sample of `surface/limits.rs`.
fn sample() -> surface::Bundle {
    (*surface::limits::sample(4, 0).0).clone()
}

fn note_key() -> String {
    surface::page::input_key("desk", surface::limits::NOTE, None)
}

/// Types into the note of the sample, which sends what is typed after 100 ms.
fn type_note(page: &Entity<WorkingPage<Surfaced>>, cx: &mut VisualTestContext, text: &str) {
    page.update_in(cx, |p, w, cx| {
        let field = p.surfaces.field(&note_key()).expect("the note is a field");
        w.focus(&field.focus_handle(cx), cx);
    });
    tree(cx);
    cx.simulate_input(text);
    cx.run_until_parked();
}

fn noted(page: &Entity<WorkingPage<Surfaced>>, cx: &mut VisualTestContext) -> String {
    page.update(cx, |p, cx| {
        let field = p.surfaces.field(&note_key()).expect("the note is a field");
        field.read(cx).text().to_owned()
    })
}

fn state_of(
    page: &Entity<WorkingPage<Surfaced>>,
    cx: &mut VisualTestContext,
    instance: &str,
) -> serde_json::Value {
    page.update(cx, |p, _| p.surfaces.engine.view(instance).cloned())
        .unwrap_or_default()
}

fn command(page: &Entity<WorkingPage<Surfaced>>, cx: &mut VisualTestContext, id: &str) {
    page.update_in(cx, |p, w, cx| {
        p.surface_dispatch(Trigger::Command { id: id.into() }, json!({ "n": 1 }), w, cx)
    });
    cx.run_until_parked();
}

fn settle(
    page: &Entity<WorkingPage<Surfaced>>,
    cx: &mut VisualTestContext,
    call: &surface::runtime::Call,
) {
    let settled = Reply::Settled {
        execution: call.execution.clone(),
        ok: true,
        patch: vec![],
        reason: None,
    };
    page.update_in(cx, |p, w, cx| p.observe(Event::Surface(settled), w, cx));
    tree(cx);
}

fn wait(cx: &mut VisualTestContext, ms: u64) {
    cx.executor()
        .advance_clock(std::time::Duration::from_millis(ms));
    cx.run_until_parked();
}

/// Words typed in task a belong to task a, also when the person opens task b before the words
/// were sent. They used to go to whichever task was open when the delay ended.
#[gpui::test]
fn typed_words_land_in_the_task_they_were_typed_in(cx: &mut TestAppContext) {
    let mut bundle = sample();
    bundle.manifest.instance = surface::ir::Instance::Task;
    let (page, port, cx) = in_task_a(cx, bundle);
    type_note(&page, cx, "for a");
    assert_eq!(state_of(&page, cx, "sample@task:a")["note"], "");
    visit(&page, cx, "b");
    assert_eq!(state_of(&page, cx, "sample@task:a")["note"], "for a");
    assert_eq!(noted(&page, cx), "", "task b has its own note");
    wait(cx, 500);
    assert_eq!(state_of(&page, cx, "sample@task:b")["note"], "");
    assert!(
        port.borrow().requests.iter().any(|r| matches!(
            r,
            Request::Save { instance, stored } if instance == "sample@task:a" && stored.value["note"] == "for a"
        )),
        "the words are saved for task a"
    );
    visit(&page, cx, "a");
    assert_eq!(noted(&page, cx), "for a");
}

/// While a flow runs, only the newest words of a field wait, outside the queue of actions. An
/// action sends them first, so it never runs before the words that were typed before it.
#[gpui::test]
fn typed_words_wait_for_a_flow_and_keep_their_place(cx: &mut TestAppContext) {
    let (page, port, cx) = in_task_a(cx, sample());
    let instance = surface::limits::INSTANCE;
    let waiting = |cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.surfaces.engine.waiting(surface::limits::INSTANCE)
        })
    };
    command(&page, cx, "launch");
    let call = calls(&port).pop().expect("the flow started");
    for word in ["one", " two", " three"] {
        type_note(&page, cx, word);
        wait(cx, 150);
    }
    assert_eq!(waiting(cx), 0, "typing takes no room from actions");
    assert_eq!(state_of(&page, cx, instance)["note"], "");
    // The field keeps the words without the keyboard, although the state does not have them yet.
    page.update_in(cx, |p, w, cx| {
        let root = p.root.clone();
        w.focus(&root, cx);
    });
    tree(cx);
    assert_eq!(noted(&page, cx), "one two three");
    settle(&page, cx, &call);
    let state = state_of(&page, cx, instance);
    assert_eq!(
        (&state["note"], &state["typed"]),
        (&json!("one two three"), &json!(1)),
        "the newest words are one edit"
    );

    command(&page, cx, "launch");
    let call = calls(&port).pop().unwrap();
    type_note(&page, cx, " four");
    command(&page, cx, "copy");
    assert_eq!(waiting(cx), 2, "the words, then the copy of them");
    page.update_in(cx, |p, w, cx| {
        let root = p.root.clone();
        w.focus(&root, cx);
    });
    tree(cx);
    assert_eq!(noted(&page, cx), "one two three four");
    settle(&page, cx, &call);
    settle(&page, cx, &call);
    let state = state_of(&page, cx, instance);
    assert_eq!(state["copied"], "one two three four");
    assert_eq!(state["typed"], 2, "a repeated answer sends nothing again");
    assert_eq!(calls(&port).len(), 2);
}

/// A button that follows typing at once reads the words that were just typed.
#[gpui::test]
fn an_action_reads_the_words_typed_just_before_it(cx: &mut TestAppContext) {
    let (page, _, cx) = in_task_a(cx, sample());
    type_note(&page, cx, "quick");
    command(&page, cx, "copy");
    let state = state_of(&page, cx, surface::limits::INSTANCE);
    assert_eq!(
        (&state["note"], &state["copied"], &state["typed"]),
        (&json!("quick"), &json!("quick"), &json!(1))
    );
    wait(cx, 500);
    let state = state_of(&page, cx, surface::limits::INSTANCE);
    assert_eq!(state["typed"], 1, "the delay does not send them again");
}

/// A report that is half filled in stays with its task and never shows in another one.
#[gpui::test]
fn a_half_filled_form_stays_with_its_task(cx: &mut TestAppContext) {
    let mut bundle = (*installed("intake-form").bundle).clone();
    bundle.manifest.instance = surface::ir::Instance::Task;
    let Ok(view) = &bundle.views["intake"] else {
        panic!("the intake view parses")
    };
    let mut form = String::new();
    view.root.walk(&mut |el| {
        if matches!(el.kind, surface::ir::Kind::Form { .. }) {
            form = el.key.clone();
        }
    });
    let (page, _, cx) = in_task_a(cx, bundle);
    let title = |cx: &mut VisualTestContext| {
        page.update(cx, |p, cx| {
            let drafted =
                p.surfaces.forms[&surface::page::form_key("intake", &form)].value["title"].clone();
            let key = surface::page::input_key("intake", &form, Some("title"));
            let field = p.surfaces.field(&key).expect("the title is a field");
            (drafted, field.read(cx).text().to_owned())
        })
    };
    page.update(cx, |p, cx| {
        p.surface_form_set("intake", &form, "title", json!("Crash on save"), cx)
    });
    tree(cx);
    assert_eq!(title(cx), (json!("Crash on save"), "Crash on save".into()));
    visit(&page, cx, "b");
    assert_eq!(title(cx).1, "", "task b starts its own report");
    visit(&page, cx, "a");
    assert_eq!(title(cx), (json!("Crash on save"), "Crash on save".into()));
}

/// A timer that ticks while a flow runs leaves half of the queue to the person.
#[gpui::test]
fn a_timer_never_takes_the_whole_queue(cx: &mut TestAppContext) {
    let (page, port, cx) = in_task_a(cx, sample());
    command(&page, cx, "launch");
    let call = calls(&port).pop().unwrap();
    for _ in 0..80 {
        wait(cx, 1_000);
    }
    let waiting = |cx: &mut VisualTestContext| {
        page.update(cx, |p, _| {
            p.surfaces.engine.waiting(surface::limits::INSTANCE)
        })
    };
    assert_eq!(waiting(cx), 32);
    command(&page, cx, "add");
    assert_eq!(waiting(cx), 33, "an action of the person still has room");
    settle(&page, cx, &call);
    let state = state_of(&page, cx, surface::limits::INSTANCE);
    assert_eq!(state["log"], json!([1]));
}

/// Leaving while a layout holds something that is not saved.
#[path = "surface/leave_tests.rs"]
mod leave;

/// The lines of a `scroll`, built only in sight.
#[cfg(debug_assertions)]
#[path = "surface/lines_tests.rs"]
mod lines;

/// The opt-in benchmark, and its fast runs in every test run.
#[cfg(unix)]
#[path = "surface/bench.rs"]
mod bench;
