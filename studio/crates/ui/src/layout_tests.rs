use super::*;
use studio_wire::{Capability, CapabilityState, Json};

fn layout(version: u64, blocks: &str, previous: Option<&str>, suggestion: Option<&str>) -> Row {
    Row {
        id: "a".into(),
        rev: version,
        table: "layouts".into(),
        row: [
            ("id".into(), "a".into()),
            ("rev".into(), version.into()),
            ("blocks".into(), blocks.into()),
            ("previous".into(), previous.into()),
            ("suggestion".into(), suggestion.into()),
        ]
        .into_iter()
        .collect(),
    }
}

fn host(task: Row, view: Option<Row>) -> Model {
    let mut rows = vec![task, built_in_pair("b")];
    rows.extend(view);
    with_layout(rows)
}

fn with_layout(rows: Vec<Row>) -> Model {
    let hello = HostFrame::Welcome {
        proto: Proto,
        door: Door::Person,
        epoch: "e1".into(),
        capabilities: vec![Capability {
            id: "task.layout".into(),
            state: CapabilityState::Proven,
        }],
    };
    projection(hello, rows)
}

fn open(cx: &mut TestAppContext, view: Option<Row>) -> (Fixture, &mut VisualTestContext) {
    let (f, cx) = Fixture::mount(cx, host(built_in_pair("a"), view));
    cx.simulate_resize(gpui::size(px(1110.), px(930.)));
    assert!(cx.debug_bounds("my-view").is_none());
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.run_until_parked();
    (f, cx)
}

fn click(cx: &mut VisualTestContext, selector: &'static str) {
    cx.run_until_parked();
    let button = cx
        .debug_bounds(selector)
        .unwrap_or_else(|| panic!("missing {selector}"));
    cx.simulate_click(button.center(), Default::default());
    cx.run_until_parked();
}

fn update(f: &Fixture, cx: &mut VisualTestContext, view: Row) {
    f.port.borrow_mut().model = host(built_in_pair("a"), Some(view));
    f.event(cx, Event::Updated);
}

fn sent(version: u64, blocks: &str) -> Action {
    Action::Layout(
        Subject {
            task: "a".into(),
            revision: 1,
        },
        version,
        blocks.into(),
    )
}

fn accepted(ticket: u64) -> Event<u64> {
    Event::Accepted {
        ticket,
        task: "a".into(),
    }
}

fn ask_attention(f: &Fixture, cx: &mut VisualTestContext) {
    f.page.update_in(cx, |p, w, cx| {
        p.voice_intent(
            studio_model::spoken::Intent::Attention,
            "Smithers, what needs me?".into(),
            p.editor.token(cx),
            w,
            cx,
        );
    });
}

#[gpui::test]
fn attention_shows_cloud_pause_once_alongside_pending_decisions(cx: &mut TestAppContext) {
    let model = |location, decision| {
        let work = task("a", "working");
        let repo = repo_at(&work, location);
        live(vec![
            repo,
            work,
            task("b", if decision { "deciding" } else { "working" }),
        ])
    };
    let (f, cx) = Fixture::mount(cx, model(PAUSED, false));
    ask_attention(&f, cx);
    let answer = |cx: &mut VisualTestContext| {
        let tree: Json = accessible(cx).parse().unwrap();
        aria(&tree, "voice-answer")["label"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let notice = format!("“Smithers, what needs me?”   {PAUSED_ONE}");
    assert_eq!(answer(cx), format!("{notice} 2 tasks are unfinished."));
    let suggested = task("a", "working");
    f.port.borrow_mut().model = with_layout(vec![
        repo_at(&suggested, PAUSED),
        suggested,
        layout(1, "", None, Some("activity")),
    ]);
    f.event(cx, Event::Updated);
    assert_eq!(
        answer(cx),
        format!(
            "{notice} One task needs your attention. One task is unfinished.\nUnfinished · View suggestion · smithers/private-branch · r1"
        )
    );
    f.port.borrow_mut().model = model(PAUSED, true);
    f.event(cx, Event::Updated);
    assert_eq!(
        answer(cx),
        format!(
            "{notice} One task needs your attention. One task is unfinished.\nDecision needed · smithers/private-branch · r1"
        )
    );
    f.port.borrow_mut().model = model(FLOWS, false);
    f.event(cx, Event::Updated);
    assert_eq!(
        answer(cx),
        "“Smithers, what needs me?”   Nothing needs your attention."
    );
    f.port.borrow_mut().model = model(PAUSED, false);
    f.port.borrow_mut().model.disconnect();
    f.event(cx, Event::Updated);
    assert_eq!(
        answer(cx),
        "“Smithers, what needs me?”   Connect to see current work."
    );
    assert!(f.port.borrow().actions.is_empty());
}

fn queued(id: &str, held: bool) -> Row {
    let mut row = task(id, if held { "stopped" } else { "working" });
    let mut queued = Json::Null;
    queued["id"] = "q1".into();
    queued["text"] = "Private follow-up".into();
    queued["held"] = held.into();
    row.row.insert("queued".into(), queued);
    row
}

#[gpui::test]
fn layout_only_updates_reach_work_and_attention_while_editing_elsewhere(cx: &mut TestAppContext) {
    let model = with_layout(vec![queued("a", false), task("b", "stopped")]);
    let (f, cx) = Fixture::mount(cx, model);
    cx.simulate_resize(gpui::size(px(1110.), px(930.)));
    let draft = f.page.update_in(cx, |p, w, cx| {
        p.go(Some("b".into()), w, cx);
        assert!(p.editor.append(&p.editor.token(cx), " Unsent edit", w, cx));
        p.changed(cx);
        p.here.draft.clone()
    });
    ask_attention(&f, cx);
    assert!(accessible(cx).contains("Nothing needs your attention."));

    let change = |cx: &mut VisualTestContext, rev, suggestion| {
        let row = layout(rev, "request", None, suggestion);
        f.port
            .borrow_mut()
            .model
            .apply(HostFrame::Delta {
                epoch: "e1".into(),
                from: format!("c{rev}"),
                to: format!("c{}", rev + 1),
                changes: vec![studio_wire::Change {
                    table: row.table,
                    id: row.id,
                    rev,
                    row: Some(row.row),
                }],
            })
            .unwrap();
        f.event(cx, Event::Updated);
    };
    change(cx, 1, Some("branch,runs"));
    let tree: Json = accessible(cx).parse().unwrap();
    assert_eq!(aria(&tree, "needs")["label"], "Needs you · 1");
    for id in ["task-a", "voice-answer"] {
        let label = aria(&tree, id)["label"].as_str().unwrap();
        assert!(
            label.contains("Working · Queued · View suggestion"),
            "{label}"
        );
    }
    assert!(
        !aria(&tree, "task-b")["label"]
            .as_str()
            .unwrap()
            .contains("suggestion")
    );
    let cue = cx.debug_bounds("view-suggestion").unwrap();
    let row = cx.debug_bounds("task-a").unwrap();
    assert!(cue.left() > row.left() && cue.right() <= row.right());
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.editor.focused(w, cx) && !p.needs_you);
        assert_eq!(p.key.as_deref(), Some("b"));
        assert!(p.here.draft == draft);
    });
    click(cx, "needs");
    assert!(cx.debug_bounds("task-a").is_some());
    assert!(cx.debug_bounds("task-b").is_none());
    assert!(f.port.borrow().actions.is_empty());

    // Only an explicit overview request may speak. The branch, prompt, queue
    // and suggested blocks never reach playback, even in the Work sheet.
    f.page
        .update_in(cx, |p, w, cx| p.show(Some(Sheet::Work), w, cx));
    cx.run_until_parked();
    press(cx, "shift-f8");
    let read = Action::Read(
        f.playing(cx).unwrap(),
        "One task needs your attention. One task is in progress.".into(),
    );
    change(cx, 2, None);
    assert_eq!(f.port.borrow().actions, [read, Action::Silence]);
    assert!(cx.debug_bounds("task-a").is_none());
    f.page.update_in(cx, |p, w, cx| {
        p.show(None, w, cx);
        assert!(p.needs_you && p.waiting == 0);
        assert_eq!(p.key.as_deref(), Some("b"));
        assert!(p.here.draft == draft && p.editor.text(cx) == draft.text);
    });
    let tree = accessible(cx);
    assert!(tree.contains("Nothing needs your attention.") && !tree.contains("View suggestion"));
}

#[gpui::test]
fn suggestions_never_hide_decisions_failures_or_held_follow_ups(cx: &mut TestAppContext) {
    let mut held_view = layout(1, "", None, Some("branch"));
    held_view.id = "d".into();
    held_view.row.insert("id".into(), "d".into());
    let model = with_layout(vec![
        task("a", "working"),
        task("b", "deciding"),
        task("c", "failed"),
        queued("d", true),
        layout(1, "", None, Some("activity")),
        held_view,
    ]);
    assert_eq!(
        Summary::read(&model, None).words(),
        "4 tasks need your attention. One task is in progress."
    );
    let (f, cx) = Fixture::mount(cx, model);
    cx.simulate_resize(gpui::size(px(1110.), px(930.)));
    ask_attention(&f, cx);
    let tree: Json = accessible(cx).parse().unwrap();
    assert_eq!(aria(&tree, "needs")["label"], "Needs you · 4");
    let answer = aria(&tree, "voice-answer")["label"].as_str().unwrap();
    assert!(answer.contains("Decision needed") && answer.contains("Work failed"));
    assert!(answer.contains("Stopped · Held · View suggestion"));
    assert!(answer.ends_with("1 more in Needs you.") && !answer.contains("Working"));
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn retained_layouts_need_a_live_supported_host_to_offer_a_suggestion(cx: &mut TestAppContext) {
    let rows = || vec![task("a", "working"), layout(1, "", None, Some("branch"))];
    let (f, cx) = Fixture::mount(cx, with_layout(rows()));
    cx.simulate_resize(gpui::size(px(1110.), px(930.)));
    ask_attention(&f, cx);
    assert!(accessible(cx).contains("View suggestion"));
    let check_hidden = |cx: &mut VisualTestContext| {
        f.event(cx, Event::Updated);
        assert!(f.port.borrow().model.layout("a").is_some());
        let tree = accessible(cx);
        assert!(!tree.contains("View suggestion") && tree.contains("Needs you · 0"));
        assert!(cx.debug_bounds("view-suggestion").is_none());
    };
    f.port
        .borrow_mut()
        .model
        .apply(HostFrame::Resync {
            reason: "gap".into(),
        })
        .unwrap();
    check_hidden(cx);
    f.port.borrow_mut().model.disconnect();
    check_hidden(cx);
    f.port.borrow_mut().model = live(rows());
    check_hidden(cx);
    assert_eq!(
        Summary::read(&f.port.borrow().model, None).words(),
        "No tasks need your attention. One task is in progress."
    );
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn marker_warning_stays_in_the_branch_bar_with_or_without_evidence(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, host(marker_only_review(), None));
    cx.simulate_resize(gpui::size(px(1110.), px(930.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    click(cx, "my-view");
    for (version, blocks) in [(1, "evidence"), (2, "request")] {
        let saved = layout(version, blocks, None, None);
        f.port.borrow_mut().model = host(marker_only_review(), Some(saved));
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert_eq!(
            cx.debug_bounds("layout-block-evidence").is_some(),
            blocks == "evidence"
        );
        assert!(cx.debug_bounds("branch-coverage").is_some());
        assert!(tree.contains("Merge marker check only"));
        assert_eq!(tree.matches("Host ran no tests").count(), 1);
    }
}

#[gpui::test]
fn edit_preview_and_undo_preserve_selection_across_both_receipt_orders(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, None);
    let draft = f.page.update_in(cx, |p, w, cx| {
        assert!(
            p.editor
                .append(&p.editor.token(cx), " Keep my unsent edit.", w, cx)
        );
        p.changed(cx);
        p.here.draft.clone()
    });
    click(cx, "my-view");
    let tree = accessible(cx);
    assert!(tree.contains("No new merge markers") && tree.contains("Model review passed"));
    assert!(tree.contains("Unsent edits stay in your draft."));
    assert!(tree.contains("Create branch") && !tree.contains("Undo"));
    assert!(
        cx.debug_bounds("layout-block-proofs").unwrap().top()
            < cx.debug_bounds("layout-block-changes").unwrap().top()
    );

    // The reader heading is a keyboard entry point into editing.
    press(cx, "tab");
    cx.run_until_parked();
    press(cx, "enter");
    assert!(accessible(cx).contains("Live preview"));
    click(cx, "layout-down-proofs");
    assert!(
        cx.debug_bounds("layout-block-proofs").unwrap().top()
            > cx.debug_bounds("layout-block-changes").unwrap().top()
    );
    click(cx, "layout-remove-proofs");
    assert!(cx.debug_bounds("layout-block-proofs").is_none());
    click(cx, "layout-add-branch");
    assert!(accessible(cx).contains("Target branch"));
    click(cx, "layout-open-evidence");
    assert!(cx.debug_bounds("layout-save").is_none());
    press(cx, "escape");
    assert!(accessible(cx).contains("Live preview"));
    assert!(f.port.borrow().actions.is_empty());
    click(cx, "layout-save");
    let order = "changes,evidence,runs,request,branch";
    assert_eq!(f.port.borrow().actions, [sent(0, order)]);
    f.event(cx, accepted(101));
    assert!(accessible(cx).contains("Saving view"));
    update(&f, cx, layout(1, order, Some(""), None));
    click(cx, "layout-undo");
    assert_eq!(f.port.borrow().actions, [sent(0, order), sent(1, "")]);
    update(&f, cx, layout(2, "", Some(order), None));
    assert!(accessible(cx).contains("Saving view"));
    f.event(cx, accepted(102));
    assert!(cx.debug_bounds("layout-block-proofs").is_some());
    assert!(cx.debug_bounds("layout-undo").is_some());
    press(cx, "escape");
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.editor.focused(w, cx));
        assert_eq!(p.editor.text(cx), draft.text);
        assert!(p.here.draft == draft);
        assert!(!p.busy());
    });
}

#[gpui::test]
fn a_compact_voice_suggestion_requires_a_person_to_preview_and_choose(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, None);
    cx.simulate_resize(gpui::size(px(390.), px(680.)));
    update(&f, cx, layout(1, "request", None, Some("branch,runs")));
    assert!(accessible(cx).contains("My view · Suggestion"));
    let entry = cx.debug_bounds("my-view").unwrap();
    assert!(entry.left() >= px(0.) && entry.right() <= px(390.));
    f.page
        .update_in(cx, |p, w, cx| assert!(p.editor.focused(w, cx)));
    click(cx, "my-view");
    assert!(accessible(cx).contains("ChatGPT suggested a view"));
    assert!(cx.debug_bounds("layout-reset").is_none());
    assert!(cx.debug_bounds("layout-block-branch").is_none());
    click(cx, "layout-preview");
    let preview = accessible(cx);
    assert!(preview.contains("ChatGPT suggestion · Preview") && preview.contains("Use view"));
    assert!(cx.debug_bounds("layout-block-branch").is_some());
    assert!(cx.debug_bounds("layout-block-request").is_none());
    for name in ["layout-use", "layout-dismiss", "layout-edit"] {
        let b = cx.debug_bounds(name).unwrap();
        assert!(b.left() >= px(0.) && b.right() <= px(390.));
    }
    assert!(f.port.borrow().actions.is_empty());
    click(cx, "layout-use");
    assert_eq!(f.port.borrow().actions, [sent(1, "branch,runs")]);
    f.event(cx, accepted(101));
    update(&f, cx, layout(2, "branch,runs", Some("request"), None));
    update(
        &f,
        cx,
        layout(3, "branch,runs", Some("request"), Some("activity")),
    );
    assert!(cx.debug_bounds("layout-block-branch").is_some());
    click(cx, "layout-preview");
    click(cx, "layout-dismiss");
    assert_eq!(
        f.port.borrow().actions,
        [sent(1, "branch,runs"), sent(3, "branch,runs")]
    );
    f.event(cx, accepted(102));
    update(&f, cx, layout(4, "branch,runs", Some("request"), None));
    assert!(cx.debug_bounds("layout-undo").is_some());
}

#[gpui::test]
fn a_superseded_save_keeps_the_preview_and_coding_draft_until_reload(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, Some(layout(1, "runs", None, None)));
    let draft = f.page.update_in(cx, |p, w, cx| {
        assert!(
            p.editor
                .append(&p.editor.token(cx), "Keep this draft.", w, cx)
        );
        p.changed(cx);
        p.here.draft.clone()
    });
    click(cx, "my-view");
    click(cx, "layout-edit");
    click(cx, "layout-add-branch");
    click(cx, "layout-save");
    f.event(cx, accepted(101));
    assert!(accessible(cx).contains("Saving view"));
    // The host coalesced our revision 2 into another client's revision 3.
    update(&f, cx, layout(3, "activity", Some("runs,branch"), None));
    assert!(accessible(cx).contains("Your preview is still here"));
    assert!(cx.debug_bounds("layout-block-branch").is_some());
    assert!(cx.debug_bounds("layout-block-activity").is_none());
    assert!(cx.debug_bounds("layout-save").is_none());
    assert!(cx.debug_bounds("layout-undo").is_none());
    click(cx, "layout-reload");
    assert!(cx.debug_bounds("layout-block-activity").is_some());
    assert!(cx.debug_bounds("layout-block-branch").is_none());
    f.page.update(cx, |p, cx| {
        assert_eq!(p.editor.text(cx), draft.text);
        assert!(p.here.draft == draft);
    });
    click(cx, "layout-undo");
    assert_eq!(
        f.port.borrow().actions,
        [sent(1, "runs,branch"), sent(3, "runs,branch")]
    );
}

#[gpui::test]
fn a_late_receipt_requires_the_exact_saved_view(cx: &mut TestAppContext) {
    for incoming in [
        layout(3, "runs,branch", Some("activity"), None),
        layout(2, "activity", Some("runs"), None),
        layout(2, "runs,branch", Some("runs"), Some("activity")),
    ] {
        let (f, cx) = open(cx, Some(layout(1, "runs", None, None)));
        click(cx, "my-view");
        click(cx, "layout-edit");
        click(cx, "layout-add-branch");
        click(cx, "layout-save");
        update(&f, cx, incoming);
        assert!(accessible(cx).contains("Saving view"));
        f.event(cx, accepted(101));
        assert!(accessible(cx).contains("Your preview is still here"));
        assert!(cx.debug_bounds("layout-reload").is_some());
        assert_eq!(f.port.borrow().actions, [sent(1, "runs,branch")]);
    }
}

#[gpui::test]
fn conflicts_keep_the_local_preview_and_coding_draft_until_reload(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, Some(layout(1, "runs", None, None)));
    let draft = f.page.update_in(cx, |p, w, cx| {
        assert!(
            p.editor
                .append(&p.editor.token(cx), " Keep this text.", w, cx)
        );
        p.changed(cx);
        p.here.draft.clone()
    });
    click(cx, "my-view");
    click(cx, "layout-edit");
    click(cx, "layout-add-branch");
    click(cx, "layout-save");
    f.event(
        cx,
        Event::Refused {
            ticket: 101,
            detail: "The view changed.".into(),
        },
    );
    assert!(accessible(cx).contains("The view changed."));
    update(&f, cx, layout(2, "activity", Some("runs"), None));
    assert!(accessible(cx).contains("Your preview is still here"));
    assert!(cx.debug_bounds("layout-save").is_none());
    assert!(cx.debug_bounds("layout-block-branch").is_some());
    click(cx, "layout-reload");
    assert!(cx.debug_bounds("layout-block-activity").is_some());
    assert!(cx.debug_bounds("layout-block-branch").is_none());
    click(cx, "layout-edit");
    click(cx, "layout-add-proofs");
    assert!(cx.debug_bounds("layout-block-proofs").is_some());
    // Change the task before the next UI event. An old button cannot bind its
    // pending action to a task revision that the person has never seen.
    let mut changed = built_in_pair("a");
    changed.row.insert("revision".into(), 2.into());
    changed.row.insert("updated".into(), 2.into());
    changed.row.get_mut("proofs").unwrap()[0]["verdict"] = "failed".into();
    f.port.borrow_mut().model = host(changed, Some(layout(2, "activity", Some("runs"), None)));
    click(cx, "layout-save");
    f.event(cx, Event::Updated);
    let conflict = accessible(cx);
    assert!(conflict.contains("Your preview is still here") && conflict.contains("Failed"));
    assert_eq!(f.port.borrow().actions, [sent(1, "runs,branch")]);
    f.page.update(cx, |p, cx| {
        assert_eq!(p.editor.text(cx), draft.text);
        assert!(p.here.draft == draft);
    });
    click(cx, "layout-reload");
    assert!(accessible(cx).contains("A required check or review failed."));
}

#[gpui::test]
fn cancel_disconnect_and_task_changes_cannot_leak_a_preview(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, Some(layout(1, "activity", None, None)));
    click(cx, "my-view");
    click(cx, "layout-edit");
    click(cx, "layout-add-branch");
    click(cx, "layout-cancel");
    assert!(cx.debug_bounds("layout-block-branch").is_none());
    click(cx, "layout-reset");
    assert_eq!(f.port.borrow().actions, [sent(1, "")]);
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("b".into()), w, cx));
    cx.run_until_parked();
    click(cx, "my-view");
    f.event(cx, accepted(101));
    assert!(cx.debug_bounds("layout-block-proofs").is_some());
    assert!(cx.debug_bounds("layout-block-activity").is_none());
    f.port.borrow_mut().model.disconnect();
    f.event(cx, Event::Updated);
    assert!(cx.debug_bounds("my-view").is_none() && cx.debug_bounds("layout-edit").is_none());
    f.port.borrow_mut().model = live(vec![built_in_pair("b")]);
    f.event(cx, Event::Updated);
    assert!(cx.debug_bounds("my-view").is_none());
    assert_eq!(f.port.borrow().actions, [sent(1, "")]);
}

#[gpui::test]
fn compact_reset_is_immediate_and_back_keeps_the_receipt(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, Some(layout(2, "runs", Some("activity"), None)));
    cx.simulate_resize(gpui::size(px(390.), px(680.)));
    click(cx, "my-view");
    for name in ["layout-reset", "layout-undo", "layout-edit"] {
        let b = cx.debug_bounds(name).unwrap();
        assert!(b.left() >= px(0.) && b.right() <= px(390.));
    }
    click(cx, "layout-reset");
    assert_eq!(f.port.borrow().actions, [sent(2, "")]);
    press(cx, "escape");
    assert!(accessible(cx).contains("My view · Saving"));
    f.event(cx, accepted(101));
    update(&f, cx, layout(3, "", Some("runs"), None));
    assert!(!accessible(cx).contains("My view · Saving"));
    click(cx, "my-view");
    assert!(cx.debug_bounds("layout-reset").is_none());
    assert!(cx.debug_bounds("layout-undo").is_some());
    click(cx, "layout-edit");
    click(cx, "layout-add-branch");
    click(cx, "layout-save");
    press(cx, "escape");
    assert!(accessible(cx).contains("My view · Saving"));
    f.event(
        cx,
        Event::Refused {
            ticket: 102,
            detail: "Save declined.".into(),
        },
    );
    assert!(accessible(cx).contains("My view · Check save"));
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.editor.focused(w, cx));
        assert!(!p.busy());
    });
    click(cx, "my-view");
    assert!(accessible(cx).contains("Save declined."));
    assert!(cx.debug_bounds("layout-block-branch").is_some());
    assert_eq!(f.port.borrow().actions.len(), 2);
}

#[gpui::test]
fn interrupted_edits_reopen_only_on_request_for_the_same_task_and_epoch(cx: &mut TestAppContext) {
    let (f, cx) = open(cx, Some(layout(1, "runs", None, None)));
    let disconnect = |cx: &mut VisualTestContext| {
        f.port.borrow_mut().model.disconnect();
        f.event(cx, Event::Updated);
        assert!(cx.debug_bounds("my-view").is_none() && cx.debug_bounds("layout-save").is_none());
    };
    click(cx, "my-view");
    click(cx, "layout-edit");
    click(cx, "layout-add-branch");
    disconnect(cx);
    update(&f, cx, layout(1, "runs", None, None));
    assert!(accessible(cx).contains("My view · Unsaved"));
    assert!(cx.debug_bounds("layout-save").is_none());
    click(cx, "my-view");
    assert!(cx.debug_bounds("layout-save").is_some());
    assert!(cx.debug_bounds("layout-block-branch").is_some());
    disconnect(cx);
    update(&f, cx, layout(2, "activity", Some("runs"), None));
    click(cx, "my-view");
    assert!(accessible(cx).contains("Your preview is still here"));
    assert!(cx.debug_bounds("layout-save").is_none());
    disconnect(cx);
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("b".into()), w, cx));
    update(&f, cx, layout(2, "activity", Some("runs"), None));
    click(cx, "my-view");
    assert!(cx.debug_bounds("layout-block-branch").is_none());
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    click(cx, "my-view");
    assert!(cx.debug_bounds("layout-block-branch").is_none());
    click(cx, "layout-edit");
    click(cx, "layout-add-branch");
    disconnect(cx);
    {
        let mut port = f.port.borrow_mut();
        port.model
            .apply(HostFrame::Welcome {
                proto: Proto,
                door: Door::Person,
                epoch: "different".into(),
                capabilities: vec![Capability {
                    id: "task.layout".into(),
                    state: CapabilityState::Proven,
                }],
            })
            .unwrap();
        port.model
            .apply(HostFrame::Snapshot {
                epoch: "different".into(),
                cursor: "c1".into(),
                part: 0,
                parts: 1,
                rows: vec![built_in_pair("a"), layout(2, "request", None, None)],
            })
            .unwrap();
    }
    f.event(cx, Event::Updated);
    click(cx, "my-view");
    assert!(cx.debug_bounds("layout-block-request").is_some());
    assert!(cx.debug_bounds("layout-block-branch").is_none());
    assert!(f.port.borrow().actions.is_empty());
}

/// Task a after the host accepted each message as its own revision. The saved
/// view shows only Checks and Changes.
fn followed_up(state: CapabilityState, messages: &[&str]) -> Model {
    let mut task = built_in_pair("a");
    let revision = messages.len() as u64;
    task.row.insert("revision".into(), revision.into());
    task.row.insert("updated".into(), revision.into());
    let text = messages.join(FOLLOW_UP_SEPARATOR);
    task.row.insert("text".into(), text.into());
    let hello = HostFrame::Welcome {
        proto: Proto,
        door: Door::Person,
        epoch: "e1".into(),
        capabilities: [
            ("task.layout", CapabilityState::Proven),
            (studio_model::FOLLOW_UP_CAPABILITY, state),
        ]
        .map(|(id, state)| Capability {
            id: id.into(),
            state,
        })
        .into(),
    };
    projection(hello, vec![task, layout(1, "proofs,changes", None, None)])
}

fn open_reader(cx: &mut TestAppContext, model: Model) -> (Fixture, &mut VisualTestContext) {
    let (f, cx) = Fixture::mount(cx, model);
    cx.simulate_resize(gpui::size(px(1110.), px(930.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    click(cx, "my-view");
    (f, cx)
}

fn says(tree: &Json, text: &str) -> bool {
    let nodes = tree["nodes"].as_object().unwrap();
    nodes.values().any(|node| node["aria"]["value"] == text)
}

#[track_caller]
fn aria<'a>(tree: &'a Json, id: &'static str) -> &'a Json {
    let id = format!("{:?}", gpui::ElementId::from(id));
    let mut nodes = tree["nodes"].as_object().unwrap().values();
    let node = nodes.find(|node| node["element_id"] == id);
    &node.unwrap_or_else(|| panic!("missing {id}"))["aria"]
}

/// Reads the two elements by id. Work already has the right title, so a search
/// of the whole page would pass with the wrong request beside the revision.
#[track_caller]
fn names_request(cx: &mut VisualTestContext, title: &str, revision: u64) -> Json {
    let tree: Json = accessible(cx).parse().unwrap();
    let work = aria(&tree, "task-a")["label"].as_str().unwrap();
    assert!(work.starts_with(&format!("{title}, ")), "{work}");
    assert!(says(&tree, &format!("r{revision}")));
    assert_eq!(aria(&tree, "reader-request")["value"], title);
    tree
}

#[gpui::test]
fn readers_name_the_latest_request_beside_its_revision(cx: &mut TestAppContext) {
    // The screen may shorten a source ID. Its accessible text may not.
    let base = "0".repeat(40);
    let source = format!("Add one regression for [Source src/slug.ts:12 · orchard@{base}]");
    let literal = format!("Keep the public API{FOLLOW_UP_SEPARATOR}Literal example");
    let messages: [&str; 3] = ["Fix duplicate slugs", &source, &literal];

    // After a break, the page opens on revision 2 without having seen revision 1.
    let (f, cx) = open_reader(cx, followed_up(CapabilityState::Proven, &messages[..2]));
    assert!(cx.debug_bounds("layout-block-proofs").is_some());
    assert!(cx.debug_bounds("layout-block-request").is_none());
    names_request(cx, &source, 2);

    // The next message contains the separator and arrives while My view is open.
    f.port.borrow_mut().model = followed_up(CapabilityState::Proven, &messages);
    f.event(cx, Event::Updated);
    assert!(cx.debug_bounds("layout-block-proofs").is_some());
    names_request(cx, "Keep the public API", 3);

    // Activity uses the same heading and keeps the literal text of every message.
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Activity, w, cx));
    let activity = names_request(cx, "Keep the public API", 3);
    assert!(says(&activity, &messages.join(FOLLOW_UP_SEPARATOR)));
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn a_reader_splits_no_request_without_a_proven_follow_up(cx: &mut TestAppContext) {
    // A person can type the separator while editing the full request.
    let messages = ["Fix duplicate slugs", "Literal example"];
    let (_f, cx) = open_reader(cx, followed_up(CapabilityState::Configured, &messages));
    names_request(cx, messages[0], 2);
}

const EARLIER_CHANGE: &str = "earlier change on record";

/// Revision 2 without a change of its own. Only its seed names the change of an earlier revision.
fn unchanged(phase: &str, blocked: &str, problem: Option<&str>) -> Row {
    let mut row = task("a", phase);
    for (field, value) in [
        ("revision", 2.into()),
        ("updated", 2.into()),
        ("seed", "e".repeat(64).into()),
        ("stopRequested", (phase == "stopped").into()),
        ("problem", problem.into()),
        ("blocked", blocked.into()),
        ("candidate", Json::Null),
        ("proofs", Json::Array(vec![])),
        ("decision", Json::Null),
    ] {
        row.row.insert(field.into(), value);
    }
    row
}

/// Opens the task and reads the accessible text of each view that describes its latest attempt.
fn attempt_views(cx: &mut TestAppContext, row: Row) -> [(&'static str, String); 3] {
    let (f, cx) = Fixture::mount(cx, host(row, None));
    cx.simulate_resize(gpui::size(px(1110.), px(930.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    let conversation = accessible(cx);
    click(cx, "my-view");
    assert!(cx.debug_bounds("layout-block-request").is_some());
    let personal = accessible(cx);
    f.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Activity, w, cx));
    let activity = accessible(cx);
    assert!(activity.contains("Current request · r2"));
    assert!(f.port.borrow().actions.is_empty());
    [
        ("conversation", conversation),
        ("My view", personal),
        ("Activity", activity),
    ]
}

#[gpui::test]
fn every_view_of_ended_work_mentions_the_earlier_change(cx: &mut TestAppContext) {
    // The work list repeats only the first sentence, so the advice must come from the view.
    let timeout =
        "The model did not answer in time. Send the request again, or choose another model.";
    for (row, status) in [
        (
            unchanged("failed", "no_candidate", Some("timeout")),
            timeout,
        ),
        // A stop records no problem. The earlier change must not depend on one.
        (unchanged("stopped", "stopped", None), "Stopped"),
    ] {
        for (view, tree) in attempt_views(cx, row) {
            assert!(tree.contains(status), "{view} lost: {status}");
            assert!(tree.contains(EARLIER_CHANGE), "{view} of: {status}");
        }
    }
}

#[gpui::test]
fn no_view_mentions_an_earlier_change_without_a_seed_or_a_known_end(cx: &mut TestAppContext) {
    // An earlier revision may have sealed nothing, so its number proves no change.
    let mut unseeded = unchanged("failed", "no_candidate", Some("timeout"));
    unseeded.row.insert("seed".into(), Json::Null);
    // Work can stop during its checks, after it sealed a change of its own.
    let mut sealed = unchanged("stopped", "stopped", None);
    let current = task("a", "stopped");
    for field in ["candidate", "proofs"] {
        sealed.row.insert(field.into(), current.row[field].clone());
    }
    for (case, row) in [
        ("no seed", unseeded),
        ("current change", sealed),
        (
            "unknown outcome",
            unchanged("unknown", "outcome_unknown", Some("host_lost")),
        ),
        ("still working", unchanged("working", "busy", None)),
    ] {
        for (view, tree) in attempt_views(cx, row) {
            assert!(!tree.contains(EARLIER_CHANGE), "{view} with {case}");
        }
    }
}
