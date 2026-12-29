use super::*;
use studio_model::{AppBlock, AppView, Found};
use studio_wire::{Capability, CapabilityState};

fn host(door: Door, state: CapabilityState, row: Row) -> Model {
    let hello = HostFrame::Welcome {
        proto: Proto,
        door,
        epoch: "e1".into(),
        capabilities: vec![Capability {
            id: "studio.apps".into(),
            state,
        }],
    };
    projection(hello, vec![row, built_in_pair("b")])
}

fn person(row: Row) -> Model {
    host(Door::Person, CapabilityState::Proven, row)
}

fn open(cx: &mut TestAppContext, model: Model) -> (Fixture, &mut VisualTestContext) {
    let (f, cx) = Fixture::mount(cx, model);
    cx.simulate_resize(gpui::size(px(390.), px(640.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.run_until_parked();
    assert!(f.port.borrow().actions.is_empty());
    (f, cx)
}

fn click(cx: &mut VisualTestContext, name: &'static str) {
    cx.run_until_parked();
    let control = cx.debug_bounds(name).expect("visible app action");
    cx.simulate_click(control.center(), Default::default());
    cx.run_until_parked();
}

fn handoff() -> AppView {
    AppView {
        id: "handoff/project".into(),
        title: "Project handoff".into(),
        blocks: vec![
            AppBlock::Request,
            AppBlock::Branch,
            AppBlock::Runs,
            AppBlock::Proofs,
            AppBlock::Text {
                text: "Review <local> & https://example.org".into(),
            },
            AppBlock::Changes,
            AppBlock::Evidence,
            AppBlock::Activity,
        ],
    }
}

fn reply(ticket: u64, views: Vec<AppView>) -> Event<u64> {
    Event::Found {
        ticket,
        result: Ok(Found::Apps { views }),
    }
}

#[gpui::test]
fn installed_apps_only_appear_for_a_live_person_with_proof(cx: &mut TestAppContext) {
    let (f, cx) = open(
        cx,
        host(Door::Frame, CapabilityState::Proven, built_in_pair("a")),
    );
    assert!(cx.debug_bounds("apps").is_none());
    f.port.borrow_mut().model = host(
        Door::Person,
        CapabilityState::Configured,
        built_in_pair("a"),
    );
    f.event(cx, Event::Updated);
    assert!(cx.debug_bounds("apps").is_none());
    f.port.borrow_mut().model = person(built_in_pair("a"));
    f.event(cx, Event::Updated);
    assert!(cx.debug_bounds("apps").is_some());
    assert!(f.port.borrow().actions.is_empty());
    click(cx, "apps");
    assert_eq!(f.port.borrow().actions, [Action::Apps]);
    f.port.borrow_mut().model.disconnect();
    f.event(cx, Event::Updated);
    f.event(cx, reply(101, vec![handoff()]));
    assert!(!accessible(cx).contains("Project handoff"));
    assert!(cx.debug_bounds("apps").is_none());
}

#[gpui::test]
fn handoff_follows_live_results_and_restores_the_unsent_editor(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, person(built_in_pair("a")));
    let draft = f.page.update_in(cx, |p, w, cx| {
        assert!(
            p.editor
                .append(&p.editor.token(cx), " Keep this unsent.", w, cx)
        );
        p.editor.text(cx).to_owned()
    });
    click(cx, "apps");
    f.event(cx, reply(101, vec![handoff()]));
    let page = accessible(cx);
    for expected in [
        "Project handoff",
        "handoff/project",
        REQUEST,
        "Unsent edits stay in your draft",
        "No new merge markers",
        "Model review passed",
        "Show changes",
        "Show evidence",
        "Show activity",
    ] {
        assert!(page.contains(expected), "missing {expected}");
    }
    let mut changed = built_in_pair("a");
    changed.row.get_mut("proofs").unwrap()[0]["verdict"] = "consistent".into();
    let runs = changed.row.get_mut("runs").unwrap().as_array_mut().unwrap();
    runs.push(Default::default());
    let run = &mut runs[0];
    run["id"] = "prior-worker".into();
    run["flow"] = "attempt".into();
    run["revision"] = 1.into();
    run["candidate"] = Default::default();
    run["ref"] = Default::default();
    run["status"] = "acknowledged".into();
    run["withdrawn"] = true.into();
    run["at"] = 1.into();
    f.port.borrow_mut().model = person(changed);
    f.event(cx, Event::Updated);
    let page = accessible(cx);
    assert!(page.contains("Limited coverage") && page.contains("every changed file"));
    assert!(!page.contains("No new merge markers"));
    assert!(page.contains("prior-worker") && page.contains("Withdrawn · Stop unconfirmed"));

    // Tab goes to Refresh view, then skips the unavailable changes action
    // and reveals the next control even below a narrow viewport.
    press(cx, "tab");
    cx.run_until_parked();
    press(cx, "tab");
    cx.run_until_parked();
    press(cx, "enter");
    cx.run_until_parked();
    let evidence = accessible(cx);
    assert!(!evidence.contains("Project handoff") && evidence.contains("Evidence"));
    press(cx, "escape");
    assert!(accessible(cx).contains("Project handoff"));
    press(cx, "escape");
    assert!(!accessible(cx).contains("Project handoff"));
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.editor.focused(w, cx));
        assert_eq!(p.editor.text(cx), draft);
    });
    assert_eq!(f.port.borrow().actions, [Action::Apps]);
}

#[gpui::test]
fn refresh_follows_the_view_id_and_never_reuses_a_removed_manifest(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, person(built_in_pair("a")));
    let draft = f.page.update_in(cx, |p, w, cx| {
        assert!(
            p.editor
                .append(&p.editor.token(cx), " Still editing.", w, cx)
        );
        p.editor.text(cx).to_owned()
    });
    let other = AppView {
        id: "handoff/other".into(),
        title: "Another view".into(),
        blocks: vec![AppBlock::Text {
            text: "Other content".into(),
        }],
    };
    let mut edited = handoff();
    edited.title = "Updated handoff".into();
    edited.blocks = vec![AppBlock::Text {
        text: "New local note".into(),
    }];
    click(cx, "apps");
    f.event(cx, reply(101, vec![handoff(), other.clone()]));
    click(cx, "app-action-0");
    assert!(accessible(cx).contains("Refresh view"));
    f.event(cx, Event::Updated);
    assert_eq!(f.port.borrow().actions, [Action::Apps]);

    click(cx, "refresh-view");
    assert_eq!(f.port.borrow().actions, [Action::Apps, Action::Apps]);
    let loading = accessible(cx);
    assert!(loading.contains("Refreshing view"));
    assert!(!loading.contains("Project handoff"));
    assert!(cx.debug_bounds("refresh-view").is_none());
    f.event(cx, reply(101, vec![handoff()]));
    assert!(!accessible(cx).contains("Project handoff"));
    f.event(cx, reply(102, vec![other.clone(), edited.clone()]));
    let updated = accessible(cx);
    assert!(updated.contains("Updated handoff") && updated.contains("New local note"));
    assert!(!updated.contains("Other content") && !updated.contains("Project handoff"));

    // Even a single remaining app cannot take the place of the selected one.
    click(cx, "refresh-view");
    f.event(cx, reply(103, vec![other]));
    let removed = accessible(cx);
    assert!(removed.contains("no longer available") && removed.contains("Another view"));
    assert!(!removed.contains("Other content") && !removed.contains("New local note"));
    click(cx, "refresh-apps");
    f.event(cx, reply(104, vec![edited]));
    assert!(accessible(cx).contains("New local note"));
    f.page
        .update(cx, |p, cx| assert_eq!(p.editor.text(cx), draft));
    assert_eq!(f.port.borrow().actions.len(), 4);
}

#[gpui::test]
fn refresh_refusals_drop_the_old_view_and_late_answers_stay_closed(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, person(built_in_pair("a")));
    click(cx, "apps");
    f.event(cx, reply(101, vec![handoff()]));
    press(cx, "tab");
    cx.run_until_parked();
    press(cx, "enter");
    cx.run_until_parked();
    assert_eq!(f.port.borrow().actions, [Action::Apps, Action::Apps]);
    f.event(
        cx,
        Event::Found {
            ticket: 102,
            result: Err("private detail".into()),
        },
    );
    let refused = accessible(cx);
    assert!(refused.contains("Retry apps") && refused.contains("unavailable"));
    assert!(!refused.contains("Project handoff") && !refused.contains("private detail"));
    click(cx, "retry-apps");
    f.event(cx, reply(103, vec![handoff(), handoff()]));
    assert!(accessible(cx).contains("damaged app list"));
    click(cx, "retry-apps");
    f.event(cx, reply(104, vec![handoff()]));
    click(cx, "refresh-view");
    press(cx, "escape");
    f.event(cx, reply(105, vec![handoff()]));
    assert!(!accessible(cx).contains("Project handoff"));
    assert_eq!(f.port.borrow().actions.len(), 5);
}

#[gpui::test]
fn rejected_or_abandoned_manifests_never_replace_current_work(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, person(built_in_pair("a")));
    click(cx, "apps");
    f.event(cx, reply(101, vec![handoff(), handoff()]));
    assert!(!accessible(cx).contains("Project handoff"));
    click(cx, "retry-apps");
    let mut bad = handoff();
    bad.title.push('\u{202e}');
    f.event(cx, reply(102, vec![bad]));
    assert!(accessible(cx).contains("Retry apps"));
    click(cx, "retry-apps");
    f.event(
        cx,
        Event::Found {
            ticket: 103,
            result: Err("private error".into()),
        },
    );
    assert!(!accessible(cx).contains("private error"));
    click(cx, "retry-apps");
    press(cx, "escape");
    click(cx, "apps");
    f.event(cx, reply(104, vec![handoff()]));
    assert!(!accessible(cx).contains("Project handoff"));
    let mut other = handoff();
    other.id = "handoff/other".into();
    other.title = "Other view".into();
    other.blocks = vec![
        AppBlock::Proofs,
        AppBlock::Proofs,
        AppBlock::Activity,
        AppBlock::Activity,
    ];
    f.event(cx, reply(105, vec![handoff(), other]));
    assert!(accessible(cx).contains("Installed apps"));
    click(cx, "app-action-1");
    assert!(accessible(cx).contains("Installed app · handoff/other"));
    press(cx, "escape");
    assert!(accessible(cx).contains("Installed apps"));
    press(cx, "escape");
    click(cx, "apps");
    let mut r2 = built_in_pair("a");
    r2.row.insert("revision".into(), 2.into());
    r2.row.insert("updated".into(), 2.into());
    f.port.borrow_mut().model = person(r2);
    f.event(cx, Event::Updated);
    f.event(cx, reply(106, vec![handoff()]));
    assert!(!accessible(cx).contains("Project handoff"));
    click(cx, "apps");
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("b".into()), w, cx));
    f.event(cx, reply(107, vec![handoff()]));
    assert!(!accessible(cx).contains("Project handoff"));
    assert_eq!(
        f.port.borrow().actions,
        [
            Action::Apps,
            Action::Apps,
            Action::Apps,
            Action::Apps,
            Action::Apps,
            Action::Apps,
            Action::Apps
        ]
    );
}
