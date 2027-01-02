use super::*;
use studio_wire::{Capability, CapabilityState, Json};

fn checking(rev: u64, queue: CapabilityState, held: Option<bool>) -> Model {
    queue_model(checking_row(rev, held), queue)
}

fn checking_row(rev: u64, held: Option<bool>) -> Row {
    let mut row = task("a", "checking");
    row.rev = rev;
    row.row.insert("rev".into(), rev.into());
    row.row.insert("decision".into(), Json::Null);
    row.row.get_mut("proofs").unwrap()[0]["verdict"] = Json::Null;
    let mut run = Json::Null;
    run["id"] = "check".into();
    run["flow"] = "check".into();
    run["ref"] = "unit".into();
    run["revision"] = 1.into();
    run["candidate"] = row.row["candidate"]["digest"].clone();
    run["status"] = "requested".into();
    run["withdrawn"] = false.into();
    run["at"] = 1.into();
    row.row.insert("runs".into(), Json::Array(vec![run]));
    if let Some(held) = held {
        let mut queued = Json::Null;
        queued["id"] = "q1".into();
        queued["text"] = "Private next step".into();
        queued["held"] = held.into();
        row.row.insert("queued".into(), queued);
    }
    row
}

fn queue_model(row: Row, queue: CapabilityState) -> Model {
    queue_projection(row, queue, CapabilityState::Proven, "Plan")
}

fn queue_projection(
    row: Row,
    queue: CapabilityState,
    follow_up: CapabilityState,
    payer: &str,
) -> Model {
    let route = Row {
        id: "opus".into(),
        rev: 1,
        table: "route".into(),
        row: [
            ("id".into(), "opus".into()),
            ("name".into(), "Opus".into()),
            ("provider".into(), "anthropic".into()),
            ("model".into(), "opus".into()),
            ("effort".into(), "high".into()),
            ("account".into(), "Main".into()),
            ("payer".into(), payer.into()),
            ("destination".into(), "US".into()),
            ("role".into(), "build".into()),
            ("ready".into(), true.into()),
            ("reason".into(), Json::Null),
        ]
        .into_iter()
        .collect(),
    };
    let mut hello = welcome();
    if let HostFrame::Welcome { capabilities, .. } = &mut hello {
        capabilities.push(Capability {
            id: studio_model::FOLLOW_UP_CAPABILITY.into(),
            state: follow_up,
        });
        capabilities.push(Capability {
            id: studio_model::QUEUE_CAPABILITY.into(),
            state: queue,
        });
    }
    projection(hello, vec![row, route])
}

fn models(payer: &str) -> Model {
    queue_projection(
        checking_row(5, None),
        CapabilityState::Proven,
        CapabilityState::Proven,
        payer,
    )
}

fn review_stopped_model(payer: &str) -> Model {
    let mut row = task("a", "stopped");
    row.row.insert("decision".into(), Json::Null);
    row.row.insert("stopRequested".into(), true.into());
    queue_projection(row, CapabilityState::Proven, CapabilityState::Proven, payer)
}

fn review_stopped(cx: &mut TestAppContext) -> (Fixture, &mut VisualTestContext, Draft) {
    let (f, cx) = Fixture::mount(cx, review_stopped_model("Plan"));
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    assert!(accessible(cx).contains("Retry work"));
    cx.simulate_input(" plus a correction 🌱");
    cx.run_until_parked();
    let draft = f.page.update(cx, |p, _| p.here.draft.clone());
    press(cx, "cmd-enter");
    let tree = accessible(cx);
    assert!(tree.contains("A new worker starts r2") && tree.contains("Send correction"));
    assert!(!tree.contains("Retry work"));
    assert!(f.port.borrow().actions.is_empty());
    (f, cx, draft)
}

#[gpui::test]
fn correction_names_the_current_review_plan_without_promising_the_next_one(
    cx: &mut TestAppContext,
) {
    let mut row = independent_pair();
    row.row.insert("phase".into(), "stopped".into());
    row.row.insert("stopRequested".into(), true.into());
    let (f, cx) = Fixture::mount(cx, queue_model(row.clone(), CapabilityState::Proven));
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input(" Keep both aliases.");
    cx.run_until_parked();
    press(cx, "cmd-enter");
    let tree = accessible(cx);
    assert!(tree.contains("Send correction"));
    assert!(tree.contains("Requested reviewer for r1 · google / neon"));
    assert!(tree.contains("If review runs, Studio shares the request, any attached context and the diff with each reviewer."));
    assert!(tree.contains("The next revision may use a different reviewer."));
    assert!(!tree.contains("Requested reviewer for r2"));
    row.row.get_mut("plan").unwrap()["requirements"][1]["route"]["id"] = "alternate".into();
    f.port.borrow_mut().model = queue_model(row, CapabilityState::Proven);
    let tree = accessible(cx);
    assert!(tree.contains("Review the correction again") && !tree.contains("Send correction"));
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn a_review_cannot_follow_a_new_payer_or_a_changed_task(cx: &mut TestAppContext) {
    let mut revised = task("a", "review");
    revised.row.insert("decision".into(), Json::Null);
    revised.row.insert("revision".into(), 2.into());
    revised.row.insert("updated".into(), 2.into());
    // Respect changes on the same revision as well as a whole new request.
    for next in [
        review_stopped_model("Team"),
        models("Plan"),
        queue_model(revised, CapabilityState::Proven),
    ] {
        let (f, cx, draft) = review_stopped(cx);
        f.port.borrow_mut().model = next;
        let tree = accessible(cx);
        assert!(tree.contains("Review the correction again") && !tree.contains("Send correction"));
        f.event(cx, Event::Updated);
        f.page.update_in(cx, |p, w, cx| {
            assert!(p.sheet.is_none() && p.editor.focused(w, cx));
            assert!(p.here.draft == draft && p.editor.text(cx) == draft.text);
        });
        assert!(f.port.borrow().actions.is_empty());
    }
}

fn open_models(f: &Fixture, cx: &mut VisualTestContext) {
    f.page
        .update_in(cx, |p, w, cx| p.show(Some(Sheet::Models), w, cx));
    cx.run_until_parked();
}

fn mount_models(cx: &mut TestAppContext) -> (Fixture, &mut VisualTestContext, Draft) {
    let model = models("Plan");
    let original = Draft {
        route: Some(model.route("opus").unwrap().clone()),
        ..Draft::default()
    };
    let (f, cx) = Fixture::mount(cx, model);
    // New work selects the sole ready model without saving a draft.
    f.event(cx, Event::Updated);
    open_models(&f, cx);
    let tree = accessible(cx);
    assert!(tree.contains("Plan pays") && tree.contains("Selected"));
    assert_model_unchanged(&f, cx, &original);
    (f, cx, original)
}

fn assert_model_unchanged(f: &Fixture, cx: &mut VisualTestContext, original: &Draft) {
    f.page.update(cx, |p, _| {
        assert!(matches!(p.sheet, Some(Sheet::Models)));
        assert!(p.here.draft == *original);
        assert!(p.here.storage.is_none());
        assert_eq!(p.sequence, 0);
    });
}

fn assert_model_saved(f: &Fixture, cx: &mut VisualTestContext, mut expected: Draft, payer: &str) {
    expected.route.as_mut().unwrap().payer = payer.into();
    f.page.update(cx, |p, _| {
        assert!(p.sheet.is_none());
        assert!(p.here.draft == expected);
        assert_eq!(p.sequence, 1);
        assert!(matches!(p.here.storage, Some((1, Storage::Queued))));
    });
}

#[gpui::test]
fn models_cancels_enter_and_space_when_the_payer_changes(cx: &mut TestAppContext) {
    for (key, payer) in [("enter", "Team"), ("space", "Work")] {
        let (f, cx, original) = mount_models(cx);
        press(cx, "tab"); // Back
        press(cx, "tab"); // Selected
        down(cx, key, false);
        f.port.borrow_mut().model = models(payer);
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(tree.contains(&format!("{payer} pays")) && tree.contains("Use this model"));
        cx.simulate_event(KeyUpEvent {
            keystroke: Keystroke::parse(key).unwrap(),
        });
        assert_model_unchanged(&f, cx, &original);

        open_models(&f, cx); // Return focus to the heading after the row changed.
        press(cx, "tab"); // Back
        press(cx, "tab"); // Use this model
        press(cx, key);
        assert_model_saved(&f, cx, original, payer);
    }
}

fn browser(cx: &mut TestAppContext) {
    cx.set_platform_info(gpui::PlatformInfo {
        os: gpui::OperatingSystem::Mac,
        target: gpui::PlatformTarget::Web,
    });
}

#[gpui::test]
fn browser_reopens_the_task_without_an_edit_and_tracks_new_work_and_history(
    cx: &mut TestAppContext,
) {
    browser(cx);
    let model = checking(5, CapabilityState::Proven, None);
    let new = Draft {
        text: "Other work".into(),
        ..Draft::default()
    };
    let (f, cx) = Fixture::mount_saved(cx, model, Some("a".into()), Some((None, new)));
    f.event(cx, Event::Updated);
    f.page.update_in(cx, |p, w, cx| {
        assert_eq!(p.key.as_deref(), Some("a"));
        assert!(p.back.is_empty() && p.here.draft.follow_up && p.editor.text(cx).is_empty());
        p.go(None, w, cx);
        assert_eq!(p.editor.text(cx), "Other work");
        assert!(f.port.borrow().selected.is_none());
        p.travel(true, w, cx);
        assert_eq!(f.port.borrow().selected.as_deref(), Some("a"));
        p.travel(false, w, cx);
        assert!(f.port.borrow().selected.is_none());
    });
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn missing_selection_never_opens_an_orphaned_follow_up_or_switches_later(cx: &mut TestAppContext) {
    browser(cx);
    let model = checking(5, CapabilityState::Proven, None);
    let mut draft = Draft::for_task(model.task("a").unwrap(), &model);
    draft.text = "Unsent follow-up".into();
    let key = Some("a".to_owned());
    let (f, cx) = Fixture::mount_saved(cx, live(vec![]), key.clone(), Some((key, draft)));
    assert!(f.port.borrow().selected.is_none());
    f.port.borrow_mut().model = model;
    f.event(cx, Event::Updated);
    f.page.update(cx, |p, cx| {
        assert!(p.key.is_none() && !p.here.draft.follow_up && p.editor.text(cx).is_empty());
    });
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn browser_reloads_stale_follow_up_for_review_without_rebinding_it(cx: &mut TestAppContext) {
    browser(cx);
    let model = checking(5, CapabilityState::Proven, None);
    let mut draft = Draft::for_task(model.task("a").unwrap(), &model);
    draft.text = "Unsent follow-up".into();
    let mut row = checking_row(6, None);
    row.row.insert("revision".into(), 2.into());
    row.row.insert("updated".into(), 2.into());
    let model = queue_model(row, CapabilityState::Proven);
    let key = Some("a".to_owned());
    let (f, cx) = Fixture::mount_saved(cx, model, key.clone(), Some((key, draft)));
    f.event(cx, Event::Updated);
    f.page.update(cx, |p, cx| {
        assert_eq!(p.key.as_deref(), Some("a"));
        assert!(p.here.draft.follow_up);
        assert_eq!(p.editor.text(cx), "Unsent follow-up");
        assert_eq!(p.here.draft.revision, Some(1));
        assert_eq!(
            p.blocked(&f.port.borrow().model, Delivery::Now, cx),
            Some("Review the new revision before sending.")
        );
    });
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn sidebar_title_follows_the_thread_and_preserves_literal_separators(cx: &mut TestAppContext) {
    let model = checking(5, CapabilityState::Proven, None);
    let mut task = model.task("a").unwrap().clone();
    let first = task.text.clone();
    let (f, cx) = Fixture::mount(cx, model);
    f.page.update_in(cx, |p, w, cx| {
        let title = |page: &WorkingPage<Fake>, task: &Task, model: &Model| {
            page.workspace.task_title(task, model).to_owned()
        };
        task.text = format!("{first}{FOLLOW_UP_SEPARATOR}Add tests");
        {
            let model = &f.port.borrow().model;
            assert_eq!(title(p, &task, model), first); // first revision
            task.revision = 2;
            assert_eq!(title(p, &task, model), "Add tests"); // after reload
            assert_eq!(title(p, &task, &live(vec![])), first); // no proven support
        }
        p.go(Some("a".into()), w, cx);
        let model = &f.port.borrow().model;
        task.text
            .push_str(&format!("{FOLLOW_UP_SEPARATOR}Literal example"));
        assert_eq!(title(p, &task, model), "Add tests");
        task.text = format!("Replacement{FOLLOW_UP_SEPARATOR}Another example");
        assert_eq!(title(p, &task, model), "Replacement");
    });
}

#[gpui::test]
fn mac_browser_retains_playback_and_leaves_navigation_to_the_browser(cx: &mut TestAppContext) {
    browser(cx);
    let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, None));
    cx.simulate_input("Draft");
    cx.run_until_parked();
    let sequence = f.page.update(cx, |p, _| p.sequence);
    f.event(
        cx,
        Event::Saved {
            task: None,
            sequence,
            result: Ok(()),
        },
    );
    for width in [1280., 390.] {
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        let tree = accessible(cx);
        assert!(tree.contains("Saved in this tab") && tree.contains("Read status"));
        assert!(tree.contains("Meta+Enter") && !tree.contains("Meta+N"));
        assert!(!tree.contains("Dictate") && !tree.contains("Hold F8"));
    }
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.run_until_parked();
    for key in ["cmd-k", "cmd-n", "cmd-shift-d", "cmd-shift-m", "f8"] {
        press(cx, key);
    }
    let tree = accessible(cx);
    assert!(tree.contains("Write a follow-up") && tree.contains("Meta+Shift+Enter"));
    f.page.update(cx, |p, cx| {
        p.here.details_open = true;
        cx.notify();
    });
    assert!(accessible(cx).contains("Open this task in Studio on Mac and choose ChatGPT Voice."));
    assert!(f.port.borrow().actions.is_empty());
    press(cx, "shift-f8");
    assert!(f.playing(cx).is_some());
}

#[gpui::test]
fn checking_offers_only_proven_actions_and_never_speaks_the_message(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Configured, None));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    assert!(!accessible(cx).contains("After this"));
    f.port.borrow_mut().model = checking(6, CapabilityState::Proven, None);
    f.event(cx, Event::Updated);
    for width in [1280., 390.] {
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        let tree = accessible(cx);
        for label in ["Send now", "After this", "Stop work"] {
            assert!(tree.contains(label), "missing {label}");
        }
        #[cfg(debug_assertions)]
        {
            let bounds = cx.debug_bounds("after-this").unwrap();
            assert!(bounds.left() >= px(0.) && bounds.right() <= px(width));
            assert!(bounds.bottom() <= px(544.));
        }
    }
    for (held, state) in [(false, "is queued"), (true, "is on hold")] {
        let model = checking(7 + u64::from(held), CapabilityState::Proven, Some(held));
        let spoken = Summary::read(&model, Some("a")).words();
        assert!(spoken.contains(state) && !spoken.contains("Private") && !spoken.contains("q1"));
        f.port.borrow_mut().model = model;
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(tree.contains("Private next step") && tree.contains("Remove queued follow-up"));
        assert!(tree.contains("Stop work") && !tree.contains("After this"));
        assert_eq!(tree.contains("Edit queued follow-up"), !held);
        #[cfg(debug_assertions)]
        {
            let remove = cx.debug_bounds("remove-queued").unwrap();
            assert!(remove.left() >= px(0.) && remove.right() <= px(390.));
            assert!(remove.bottom() <= px(544.));
        }
    }
}

#[gpui::test]
fn queue_receipts_do_not_clear_new_edits_or_treat_progress_as_a_ticket(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, None));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.run_until_parked();
    cx.simulate_input("Private next step");
    cx.run_until_parked();
    // Install an already sent request to deliver receipt, progress,
    // further typing and projection independently.
    f.page.update(cx, |p, _| {
        assert!(p.here.draft.follow_up);
        p.requests.push(Pending {
            ticket: 42,
            key: p.key.clone(),
            intent: Intent::Queue(Box::new(p.here.draft.clone())),
            rev: Some(5),
            accepted: None,
            tray: None,
        });
    });
    f.port.borrow_mut().model = checking(6, CapabilityState::Proven, None);
    f.event(cx, Event::Updated);
    f.event(
        cx,
        Event::Accepted {
            ticket: 42,
            task: "a".into(),
        },
    );
    assert!(f.page.update(cx, |p, _| p.busy()));
    cx.simulate_input(" and more");
    cx.run_until_parked();
    f.port.borrow_mut().model = checking(7, CapabilityState::Proven, Some(false));
    f.event(cx, Event::Updated);
    f.page.update(cx, |p, _| {
        assert!(!p.busy());
        assert_eq!(p.here.draft.text, "Private next step and more");
    });
    assert!(accessible(cx).contains("Your edits are still here."));
}

#[cfg(debug_assertions)]
mod editing {
    use super::*;

    fn click(cx: &mut VisualTestContext, selector: &'static str) {
        cx.run_until_parked();
        let bounds = cx.debug_bounds(selector).unwrap();
        assert!(bounds.left() >= px(0.) && bounds.right() <= px(390.));
        assert!(bounds.top() >= px(0.) && bounds.bottom() <= px(544.));
        cx.simulate_click(bounds.center(), Default::default());
        cx.run_until_parked();
    }

    #[gpui::test]
    fn only_a_fresh_press_can_send_a_replacement_for_stopped_work(cx: &mut TestAppContext) {
        let (f, cx, draft) = review_stopped(cx);
        press(cx, "end");
        let point = cx.debug_bounds("send-correction").unwrap().center();
        cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
        // No Updated event or redraw between the host change and button release.
        f.port.borrow_mut().model = review_stopped_model("Other payer");
        cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
        assert!(f.port.borrow().actions.is_empty());
        assert!(
            f.page
                .update(cx, |p, _| p.sheet.is_none() && p.here.draft == draft)
        );

        f.port.borrow_mut().model = review_stopped_model("Plan");
        f.event(cx, Event::Updated);
        press(cx, "cmd-enter");
        press(cx, "end");
        let point = cx.debug_bounds("send-correction").unwrap().center();
        cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
        assert!(f.port.borrow().actions.is_empty());
        click(cx, "send-correction");
        assert_eq!(
            f.port.borrow().actions,
            [Action::Revise(
                Subject {
                    task: "a".into(),
                    revision: 1
                },
                "opus".into(),
                draft.text
            )]
        );
    }

    #[gpui::test]
    fn models_rejects_a_replacement_payer_before_and_after_redraw(cx: &mut TestAppContext) {
        let (f, cx, original) = mount_models(cx);
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        cx.run_until_parked();
        for (payer, redraw) in [("Team", true), ("Work", false)] {
            let point = cx.debug_bounds("choose-opus").unwrap().center();
            cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
            f.port.borrow_mut().model = models(payer);
            if redraw {
                f.event(cx, Event::Updated);
                // "Use this model" is wider than "Selected". Release over the new button.
                assert!(cx.debug_bounds("choose-opus").unwrap().contains(&point));
            }
            cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
            assert_model_unchanged(&f, cx, &original);
            let tree = accessible(cx);
            assert!(tree.contains(&format!("{payer} pays")) && tree.contains("Use this model"));
        }
        click(cx, "choose-opus");
        assert_model_saved(&f, cx, original, "Work");
    }

    fn with_follow_up_room(
        cx: &mut TestAppContext,
        bytes: usize,
    ) -> (Fixture, &mut VisualTestContext, String) {
        let request = "x".repeat(MAX_TEXT_BYTES - FOLLOW_UP_SEPARATOR.len() - bytes);
        let mut row = checking_row(5, None);
        row.row.insert("text".into(), request.clone().into());
        let (f, cx) = Fixture::mount(cx, queue_model(row, CapabilityState::Proven));
        cx.simulate_resize(gpui::size(px(1280.), px(544.)));
        click(cx, "task-a");
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        (f, cx, request)
    }

    fn copy_all(cx: &mut VisualTestContext) -> String {
        press(cx, "cmd-a");
        press(cx, "cmd-c");
        cx.read_from_clipboard().and_then(|c| c.text()).unwrap()
    }

    const HELD: &str = " Keep the old URLs.\nAdd a redirect test 🌱 ";

    fn stopped(rev: u64, ticket: Option<&str>, payer: &str) -> Model {
        let mut row = checking_row(rev, ticket.map(|_| true));
        row.row.insert("phase".into(), "stopped".into());
        row.row.insert("stopRequested".into(), true.into());
        row.row.insert("runs".into(), Json::Array(vec![]));
        if let Some(id) = ticket {
            let queued = row.row.get_mut("queued").unwrap();
            queued["id"] = id.into();
            queued["text"] = HELD.into();
        }
        queue_projection(row, CapabilityState::Proven, CapabilityState::Proven, payer)
    }

    #[gpui::test]
    fn held_words_are_one_undoable_local_edit_until_explicit_removal(cx: &mut TestAppContext) {
        let (f, cx) = Fixture::mount(cx, stopped(6, Some("q1"), "Plan"));
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.run_until_parked();
        let request = f.port.borrow().model.task("a").unwrap().text.clone();
        let combined = format!("{request}{FOLLOW_UP_SEPARATOR}{HELD}");
        press(cx, "cmd-a");
        click(cx, "use-held");
        let tree = accessible(cx);
        assert!(tree.contains("In your unsent draft") && tree.contains("Remove queued follow-up"));
        assert!(!tree.contains("Use in draft"));
        f.page.update_in(cx, |p, w, cx| {
            assert!(p.editor.focused(w, cx));
            assert_eq!(p.here.given.text, request);
            assert_eq!(p.here.draft.text, combined);
            assert!(!p.here.draft.follow_up && p.here.edited());
            assert!(matches!(p.here.storage, Some((_, Storage::Queued))));
            let end = combined.encode_utf16().count();
            assert_eq!(p.here.draft.selection, end..end);
        });
        press(cx, "cmd-enter");
        press(cx, "cmd-shift-enter");
        press(cx, "cmd-z");
        assert!(accessible(cx).contains("Use in draft"));
        f.page
            .update(cx, |p, cx| assert_eq!(p.editor.text(cx), request));
        click(cx, "use-held");
        f.port.borrow_mut().model = stopped(7, None, "Plan");
        f.event(cx, Event::Updated);
        assert_eq!(copy_all(cx), combined);
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn stopping_and_staging_do_not_accept_new_terms(cx: &mut TestAppContext) {
        let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, Some(false)));
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        f.port.borrow_mut().model = stopped(6, Some("q1"), "Changed");
        f.event(cx, Event::Updated);
        click(cx, "use-held");
        f.port.borrow_mut().model = stopped(7, None, "Changed");
        f.event(cx, Event::Updated);
        f.page.update(cx, |p, cx| {
            let model = &f.port.borrow().model;
            assert_eq!(p.here.draft.route.as_ref().unwrap().payer, "Plan");
            assert!(p.here.draft.text.ends_with(HELD));
            assert!(p.here.draft.chosen(model).is_none());
            assert!(p.blocked(model, Delivery::Now, cx).is_some());
        });
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn a_queue_receipt_after_stop_keeps_the_terms_of_the_sent_message(cx: &mut TestAppContext) {
        let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, None));
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.run_until_parked();
        cx.simulate_input(HELD);
        cx.run_until_parked();
        f.page.update(cx, |p, _| {
            p.requests.push(Pending {
                ticket: 101,
                key: p.key.clone(),
                intent: Intent::Queue(Box::new(p.here.draft.clone())),
                rev: Some(5),
                accepted: None,
                tray: None,
            });
        });
        f.port.borrow_mut().model = stopped(7, Some("q1"), "Changed");
        f.event(cx, Event::Updated);
        assert!(!accessible(cx).contains("Use in draft"));
        f.event(cx, accepted());
        click(cx, "use-held");
        f.page.update(cx, |p, _| {
            assert_eq!(p.here.draft.route.as_ref().unwrap().payer, "Plan");
            assert!(p.here.draft.text.ends_with(HELD));
            assert!(!p.busy());
        });
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn a_pending_press_cannot_adopt_a_replacement_ticket_or_payer(cx: &mut TestAppContext) {
        let (f, cx) = Fixture::mount(cx, stopped(6, Some("q1"), "Plan"));
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.run_until_parked();
        let original = f.page.update(cx, |p, _| p.here.draft.clone());
        for (rev, ticket, payer, redraw) in [
            (7, "q2", "Plan", false),
            (8, "q3", "Plan", true),
            // Catalog changes do not require a new task row.
            (8, "q3", "Team", false),
            (8, "q3", "Work", true),
        ] {
            let point = cx.debug_bounds("use-held").unwrap().center();
            cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
            f.port.borrow_mut().model = stopped(rev, Some(ticket), payer);
            if redraw {
                f.event(cx, Event::Updated);
            }
            cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
            f.event(cx, Event::Updated);
            f.page.update(cx, |p, _| assert!(p.here.draft == original));
        }
        // A composed phrase may arrive before the parent sees the edit.
        use gpui::EntityInputHandler;
        let point = cx.debug_bounds("use-held").unwrap().center();
        cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
        let editor = f.page.update(cx, |p, _| p.editor.element());
        editor.update_in(cx, |input, w, cx| {
            input.replace_and_mark_text_in_range(None, "仮", None, w, cx);
        });
        cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        f.page.update(cx, |p, cx| {
            assert!(p.editor.marked(cx));
            assert_eq!(p.editor.text(cx), format!("{}仮", original.text));
            assert!(p.here.draft == original);
        });
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn stopped_task_keeps_an_unsent_follow_up_separate_from_the_held_one(cx: &mut TestAppContext) {
        let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, Some(false)));
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.run_until_parked();
        cx.simulate_input("My own draft");
        cx.run_until_parked();
        f.port.borrow_mut().model = stopped(6, Some("q1"), "Changed");
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(tree.contains("Edit request") && !tree.contains("Use in draft"));
        click(cx, "edit-request");
        let request = f.port.borrow().model.task("a").unwrap().text.clone();
        assert_eq!(
            copy_all(cx),
            format!("{request}{FOLLOW_UP_SEPARATOR}My own draft")
        );
        let tree = accessible(cx);
        assert!(tree.contains("Remove queued follow-up") && !tree.contains("Use in draft"));
        f.page.update(cx, |p, _| {
            assert_eq!(p.here.draft.route.as_ref().unwrap().payer, "Plan");
        });
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn no_room_after_the_separator_offers_edit_before_typing(cx: &mut TestAppContext) {
        let (f, cx, request) = with_follow_up_room(cx, 0);
        let tree = accessible(cx);
        assert!(tree.contains("No room for a follow-up") && tree.contains("Edit request"));
        assert!(!tree.contains("Send now") && !tree.contains("After this"));
        click(cx, "edit-request");
        assert!(accessible(cx).contains("Correction to running work"));
        assert_eq!(copy_all(cx), request);
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn one_byte_fits_but_a_multibyte_follow_up_needs_the_full_draft(cx: &mut TestAppContext) {
        let (f, cx, request) = with_follow_up_room(cx, 1);
        cx.simulate_input("e");
        let tree = accessible(cx);
        assert!(tree.contains("Send now") && tree.contains("After this"));
        assert!(!tree.contains("Edit request"));

        press(cx, "cmd-a");
        cx.simulate_input("é");
        let tree = accessible(cx);
        assert!(tree.contains("Edit request") && tree.contains("16 KiB"));
        assert!(!tree.contains("Send now") && !tree.contains("After this"));
        press(cx, "cmd-enter");
        press(cx, "cmd-shift-enter");
        click(cx, "edit-request");
        assert!(accessible(cx).contains("Correction to running work"));
        assert_eq!(copy_all(cx), format!("{request}{FOLLOW_UP_SEPARATOR}é"));
        click(cx, "restore");
        let tree = accessible(cx);
        assert!(tree.contains("Follow-up message") && !tree.contains("Discard edits"));
        assert_eq!(f.port.borrow().model.task("a").unwrap().text, request);
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn carrying_a_follow_up_does_not_accept_a_new_payer_for_the_same_route(
        cx: &mut TestAppContext,
    ) {
        let (f, cx, request) = with_follow_up_room(cx, 1);
        cx.simulate_input("ab");
        cx.run_until_parked();
        let mut row = checking_row(6, None);
        row.row.insert("text".into(), request.clone().into());
        f.port.borrow_mut().model = queue_projection(
            row,
            CapabilityState::Proven,
            CapabilityState::Proven,
            "Another plan",
        );
        f.event(cx, Event::Updated);
        click(cx, "edit-request");
        press(cx, "backspace");
        cx.run_until_parked();
        f.page.update(cx, |p, cx| {
            let model = &f.port.borrow().model;
            assert_eq!(p.here.given.text, request);
            assert_eq!(
                p.here.draft.text,
                format!("{request}{FOLLOW_UP_SEPARATOR}a")
            );
            assert_eq!(p.here.draft.route.as_ref().unwrap().payer, "Plan");
            assert_eq!(model.route("opus").unwrap().payer, "Another plan");
            assert_eq!(
                p.blocked(model, Delivery::Now, cx),
                Some("Choose a ready model for implementation or interface work.")
            );
        });
        press(cx, "cmd-enter");
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn queue_only_follow_up_can_still_be_recovered_when_checks_finish(cx: &mut TestAppContext) {
        let queue_only = |row| {
            queue_projection(
                row,
                CapabilityState::Proven,
                CapabilityState::Configured,
                "Plan",
            )
        };
        let request = "x".repeat(MAX_TEXT_BYTES - FOLLOW_UP_SEPARATOR.len() - 1);
        let mut row = checking_row(5, None);
        row.row.insert("text".into(), request.clone().into());
        let (f, cx) = Fixture::mount(cx, queue_only(row));
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.run_until_parked();
        assert!(accessible(cx).contains("After this"));
        cx.simulate_input("ab");
        cx.run_until_parked();

        let mut review = task("a", "review");
        review.rev = 6;
        review.row.insert("rev".into(), 6.into());
        review.row.insert("decision".into(), Json::Null);
        review.row.insert("text".into(), request.clone().into());
        f.port.borrow_mut().model = queue_only(review);
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(tree.contains("Edit request") && !tree.contains("After this"));
        press(cx, "cmd-enter");
        press(cx, "cmd-shift-enter");
        click(cx, "edit-request");
        assert_eq!(copy_all(cx), format!("{request}{FOLLOW_UP_SEPARATOR}ab"));
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn a_paste_must_fit_the_full_editor_before_switching(cx: &mut TestAppContext) {
        let (f, cx, request) = with_follow_up_room(cx, 0);
        let fits = "y".repeat(studio_composer::MAX_BYTES - MAX_TEXT_BYTES);
        let pasted = format!("{fits}!");
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(pasted.clone()));
        press(cx, "cmd-v");
        assert!(accessible(cx).contains("64 KiB"));
        click(cx, "edit-request");
        assert!(accessible(cx).contains("Follow-up message"));
        f.page.update_in(cx, |p, w, cx| {
            assert!(p.editor.focused(w, cx));
            assert!(p.here.draft.follow_up && p.here.draft.text == pasted);
            assert!(p.editor.text(cx) == pasted);
        });

        press(cx, "backspace");
        let tree = accessible(cx);
        assert!(tree.contains("Edit request") && !tree.contains("64 KiB"));
        f.page.update(cx, |p, cx| {
            assert!(p.here.draft.follow_up && p.here.draft.text == fits);
            assert!(p.editor.text(cx) == fits);
        });

        click(cx, "edit-request");
        assert!(accessible(cx).contains("Correction to running work"));
        let combined = format!("{request}{FOLLOW_UP_SEPARATOR}{fits}");
        assert_eq!(combined.len(), studio_composer::MAX_BYTES);
        f.page.update_in(cx, |p, w, cx| {
            assert!(p.editor.focused(w, cx));
            assert!(!p.here.draft.follow_up && p.here.draft.text == combined);
            assert!(p.editor.text(cx) == combined);
        });
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(String::new()));
        assert!(copy_all(cx) == combined);
        assert!(f.port.borrow().actions.is_empty());
    }

    fn open(cx: &mut TestAppContext) -> (Fixture, &mut VisualTestContext, Draft) {
        let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, Some(false)));
        cx.simulate_resize(gpui::size(px(390.), px(544.)));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.run_until_parked();
        cx.simulate_input("Separate draft 🌱");
        cx.run_until_parked();
        press(cx, "left");
        cx.run_until_parked();
        let draft = f.page.update(cx, |p, _| p.here.draft.clone());
        assert_eq!(draft.text, "Separate draft 🌱");
        click(cx, "edit-queued");
        assert!(accessible(cx).contains("Save change"));
        press(cx, "cmd-enter");
        assert!(f.port.borrow().actions.is_empty());
        cx.simulate_input(" corrected");
        cx.run_until_parked();
        assert!(accessible(cx).contains("Private next step corrected"));
        (f, cx, draft)
    }

    fn newer(rev: u64, text: &str) -> Model {
        let mut row = checking_row(rev, Some(false));
        let queued = row.row.get_mut("queued").unwrap();
        queued["id"] = "q2".into();
        queued["text"] = text.into();
        queue_model(row, CapabilityState::Proven)
    }

    fn accepted() -> Event<u64> {
        Event::Accepted {
            ticket: 101,
            task: "a".into(),
        }
    }

    #[gpui::test]
    fn web_control_enter_keeps_repeat_and_composition_guards(cx: &mut TestAppContext) {
        use gpui::EntityInputHandler;

        cx.set_platform_info(gpui::PlatformInfo {
            os: gpui::OperatingSystem::Windows,
            target: gpui::PlatformTarget::Web,
        });
        let (f, cx, _) = open(cx);
        let tree = accessible(cx);
        assert!(tree.contains("Control+Enter") && !tree.contains("Meta+Enter"));
        down(cx, "ctrl-enter", true);
        press(cx, "cmd-enter");
        press(cx, "ctrl-shift-enter");
        let field = f
            .page
            .update(cx, |p, _| p.here.queue_edit.as_ref().unwrap().field.clone());
        field.update_in(cx, |input, w, cx| {
            input.replace_and_mark_text_in_range(None, "x", None, w, cx);
        });
        cx.run_until_parked();
        press(cx, "ctrl-enter");
        assert!(f.port.borrow().actions.is_empty());
        field.update_in(cx, |input, w, cx| input.unmark_text(w, cx));
        cx.run_until_parked();
        press(cx, "ctrl-enter");
        assert!(matches!(
            f.port.borrow().actions.as_slice(),
            [Action::ReplaceQueued(..)]
        ));
    }

    #[gpui::test]
    fn dictation_cannot_redirect_an_edit_to_the_separate_draft(cx: &mut TestAppContext) {
        let (f, cx, draft) = open(cx);
        let mac = cx.update(|_, cx| cx.platform_info().is_mac());
        assert!(accessible(cx).contains("Finish editing the queued follow-up before dictating"));
        press(cx, "f8");
        press(cx, if mac { "cmd-shift-m" } else { "ctrl-shift-m" });
        f.page.update_in(cx, |p, w, cx| {
            // Even a button activation from a previous render cannot capture.
            p.start_recording(false, w, cx);
            assert!(p.recording.is_none());
            assert!(p.here.draft == draft);
            let field = &p.here.queue_edit.as_ref().unwrap().field;
            assert!(field.focus_handle(cx).is_focused(w));
        });
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn escape_is_local_and_closing_search_returns_typing_to_the_edit(cx: &mut TestAppContext) {
        let (f, cx, draft) = open(cx);
        f.page.update_in(cx, |p, w, cx| p.editor.focus(w, cx));
        cx.run_until_parked();
        press(cx, "escape");
        assert!(accessible(cx).contains("Private next step corrected"));
        if cx.update(|_, cx| cx.platform_info().is_mac()) {
            press(cx, "cmd-k");
        } else {
            f.page
                .update_in(cx, |p, w, cx| p.show(Some(Sheet::Work), w, cx));
        }
        cx.run_until_parked();
        assert!(
            f.page
                .update(cx, |p, _| matches!(p.sheet, Some(Sheet::Work)))
        );
        press(cx, "escape");
        cx.run_until_parked();
        cx.simulate_input(" here");
        assert!(accessible(cx).contains("Private next step corrected here"));
        assert!(f.page.update(cx, |p, _| p.here.draft == draft));
        press(cx, "tab");
        cx.run_until_parked();
        press(cx, "escape");
        assert!(!accessible(cx).contains("Save change"));
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn composition_keeps_escape_and_prevents_save_or_navigation(cx: &mut TestAppContext) {
        use gpui::EntityInputHandler;

        let (f, cx, draft) = open(cx);
        let field = f
            .page
            .update(cx, |p, _| p.here.queue_edit.as_ref().unwrap().field.clone());
        field.update_in(cx, |input, w, cx| {
            input.replace_and_mark_text_in_range(None, "仮", None, w, cx);
        });
        cx.run_until_parked();
        press(cx, "escape");
        press(cx, "cmd-enter");
        f.page.update_in(cx, |p, w, cx| p.go(None, w, cx));
        assert!(accessible(cx).contains("Private next step corrected仮"));
        assert!(f.page.update(cx, |p, _| p.here.draft == draft));
        assert!(f.port.borrow().actions.is_empty());
        field.update_in(cx, |input, w, cx| input.unmark_text(w, cx));
        cx.run_until_parked();
        press(cx, "escape");
        assert!(!accessible(cx).contains("Save change"));
    }

    #[gpui::test]
    fn refused_save_away_from_task_announces_no_private_details(cx: &mut TestAppContext) {
        let (f, cx, draft) = open(cx);
        click(cx, "save-queued");
        f.page.update_in(cx, |p, w, cx| p.go(None, w, cx));
        f.event(
            cx,
            Event::Refused {
                ticket: 101,
                detail: "Private task detail".into(),
            },
        );
        let away = accessible(cx);
        assert!(away.contains("Return to that task to review it"));
        assert!(!away.contains("Private task detail") && !away.contains("Private next step"));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        let here = accessible(cx);
        assert!(
            here.contains("Private task detail") && here.contains("Private next step corrected")
        );
        assert!(f.page.update(cx, |p, _| p.here.draft == draft && !p.busy()));
    }

    #[gpui::test]
    fn a_correction_changes_only_the_named_ticket_and_waits_for_both_signals(
        cx: &mut TestAppContext,
    ) {
        let (f, cx, draft) = open(cx);
        press(cx, "cmd-shift-enter");
        press(cx, "left");
        assert!(f.port.borrow().actions.is_empty());
        click(cx, "save-queued");
        assert!(accessible(cx).contains("Saving change"));
        press(cx, "cmd-enter");
        press(cx, "escape");
        assert_eq!(
            f.port.borrow().actions,
            [Action::ReplaceQueued(
                Subject {
                    task: "a".into(),
                    revision: 1
                },
                "q1".into(),
                "opus".into(),
                "Private next step corrected".into(),
            )]
        );
        f.event(cx, accepted());
        // A check progressing on the same ticket isn't a save.
        f.port.borrow_mut().model = checking(6, CapabilityState::Proven, Some(false));
        f.event(cx, Event::Updated);
        assert!(accessible(cx).contains("Saving change"));
        f.port.borrow_mut().model = newer(7, "Private next step corrected");
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(tree.contains("Private next step corrected") && !tree.contains("Save change"));
        f.page.update_in(cx, |p, w, cx| {
            assert!(p.here.draft == draft && !p.busy());
            assert!(p.editor.focused(w, cx));
        });
    }

    #[gpui::test]
    fn stale_ticket_preserves_both_editors_and_never_retargets(cx: &mut TestAppContext) {
        let (f, cx, draft) = open(cx);
        // Change the host before the rendered click is delivered.
        f.port.borrow_mut().model = newer(6, "From another client");
        click(cx, "save-queued");
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(tree.contains("The queue changed"));
        assert!(
            tree.contains("From another client") && tree.contains("Private next step corrected")
        );
        press(cx, "cmd-enter");
        f.page.update_in(cx, |p, w, cx| p.go(None, w, cx));
        assert!(!accessible(cx).contains("Private next step corrected"));
        f.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        assert!(accessible(cx).contains("Private next step corrected"));
        press(cx, "escape");
        assert!(!accessible(cx).contains("Save change"));
        assert!(f.page.update(cx, |p, _| p.here.draft == draft));
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn refusal_disconnect_and_advancing_work_leave_recoverable_words(cx: &mut TestAppContext) {
        let (f, cx, draft) = open(cx);
        press(cx, "cmd-enter");
        cx.run_until_parked();
        f.event(
            cx,
            Event::Refused {
                ticket: 101,
                detail: "This host does not support that request.".into(),
            },
        );
        assert!(accessible(cx).contains("This host does not support that request."));
        cx.simulate_input(" again");
        cx.run_until_parked();
        press(cx, "cmd-enter");
        cx.run_until_parked();
        f.port.borrow_mut().model.disconnect();
        f.event(cx, Event::Unknown(102));
        f.event(cx, Event::Updated);
        press(cx, "cmd-enter");
        assert!(accessible(cx).contains("Private next step corrected again"));
        let mut row = checking_row(7, None);
        row.row.insert("revision".into(), 2.into());
        row.row.insert("updated".into(), 2.into());
        row.row.get_mut("runs").unwrap()[0]["revision"] = 2.into();
        f.port.borrow_mut().model = queue_model(row, CapabilityState::Proven);
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(
            tree.contains("Work advanced") && tree.contains("Private next step corrected again")
        );
        press(cx, "cmd-enter");
        click(cx, "cancel-queued");
        assert_eq!(f.port.borrow().actions.len(), 2);
        assert!(f.page.update(cx, |p, _| p.here.draft == draft));
    }

    #[gpui::test]
    fn a_hold_allows_copy_and_cancel_but_no_change(cx: &mut TestAppContext) {
        let (f, cx, draft) = open(cx);
        f.port.borrow_mut().model = checking(6, CapabilityState::Proven, Some(true));
        f.event(cx, Event::Updated);
        assert!(accessible(cx).contains("Copy your edit before cancelling"));
        press(cx, "cmd-enter");
        press(cx, "left");
        click(cx, "copy-queued-edit");
        assert_eq!(
            cx.read_from_clipboard().and_then(|c| c.text()).as_deref(),
            Some("Private next step corrected")
        );
        click(cx, "cancel-queued");
        let tree = accessible(cx);
        assert!(
            tree.contains("Remove queued follow-up") && !tree.contains("Edit queued follow-up")
        );
        assert!(f.page.update(cx, |p, _| p.here.draft == draft));
        assert!(f.port.borrow().actions.is_empty());
    }

    #[gpui::test]
    fn edits_after_saving_survive_projection_before_receipt(cx: &mut TestAppContext) {
        let (f, cx, draft) = open(cx);
        press(cx, "cmd-enter");
        cx.run_until_parked();
        cx.simulate_input(" plus more");
        cx.run_until_parked();
        f.port.borrow_mut().model = newer(6, "Private next step corrected");
        f.event(cx, Event::Updated);
        assert!(accessible(cx).contains("Saving change"));
        f.event(cx, accepted());
        let tree = accessible(cx);
        assert!(tree.contains("Private next step corrected plus more"));
        assert!(tree.contains("Earlier change saved") && tree.contains("Choose Copy edit"));
        press(cx, "cmd-enter");
        assert_eq!(f.port.borrow().actions.len(), 1);
        assert!(f.page.update(cx, |p, _| p.here.draft == draft && !p.busy()));

        // Same wording cannot prove who owns q2. Reopen it deliberately.
        click(cx, "copy-queued-edit");
        click(cx, "cancel-queued");
        click(cx, "edit-queued");
        press(cx, "cmd-a");
        press(cx, "cmd-v");
        cx.run_until_parked();
        click(cx, "save-queued");
        assert_eq!(f.port.borrow().actions.len(), 2);
        assert!(matches!(
            &f.port.borrow().actions[1],
            Action::ReplaceQueued(_, ticket, _, words)
                if ticket == "q2" && words == "Private next step corrected plus more"
        ));
        assert!(f.page.update(cx, |p, _| p.here.draft == draft));
    }
}

#[gpui::test]
fn option_up_only_opens_the_queued_edit_at_the_start_of_the_request(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, Some(false)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("Unsent text");
    press(cx, "alt-up");
    assert!(!accessible(cx).contains("Save change"));
    press(cx, "cmd-up");
    press(cx, "alt-up");
    assert!(accessible(cx).contains("Save change"));
    f.page
        .update(cx, |p, cx| assert_eq!(p.editor.text(cx), "Unsent text"));
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn send_later_waits_for_the_tray_with_the_same_reason_as_send(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, None));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.simulate_input("Private next step");
    cx.run_until_parked();
    assert!(accessible(cx).contains("After this"));
    let reason = f.page.update(cx, |p, cx| {
        assert!(p.here.draft.follow_up, "a follow-up carries the Tray");
        let key = p.key.clone();
        let tray = p.working.desk.tray_mut(&key);
        tray.set_budget(Some(4_000)).unwrap();
        tray.add_file("src/big.rs", crate::working_set::tray::Role::Editable)
            .unwrap();
        tray.feed("src/big.rs", "x".repeat(20_000)).unwrap();
        cx.notify();
        p.working_held()
            .expect("the Tray holds Send and Send later")
    });
    assert!(reason.contains("over by"), "{reason}");
    let tree = accessible(cx);
    assert!(tree.contains("After this") && tree.contains("Send now"));
    // Neither key nor the disabled button sends, and the draft stays as typed.
    press(cx, "cmd-enter");
    press(cx, "cmd-shift-enter");
    #[cfg(debug_assertions)]
    {
        let bounds = cx
            .debug_bounds("after-this")
            .expect("Send later stays visible");
        cx.simulate_click(bounds.center(), Default::default());
        cx.run_until_parked();
    }
    assert!(f.port.borrow().actions.is_empty(), "nothing was sent");
    f.page.update(cx, |p, cx| {
        p.changed(cx);
        assert_eq!(p.here.draft.text, "Private next step");
        assert!(p.requests.is_empty());
    });
}
