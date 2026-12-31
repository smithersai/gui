use super::*;

use gpui::{KeyDownEvent, KeyUpEvent, Keystroke, TestAppContext, VisualTestContext};

#[test]
fn setup_discloses_the_exact_codex_release_the_host_accepts() {
    let host = include_str!("../../../host/src/codex.ts");
    let expected = format!(r#"export const CODEX_VERSION = "{CODEX_VERSION}";"#);
    assert!(host.lines().any(|line| line.trim() == expected));
}

#[test]
fn each_selected_account_and_the_repository_need_separate_consent() {
    for claude in [false, true] {
        for codex in [false, true] {
            let login = claude.then_some("person@example.com");
            let profile = codex.then(|| PathBuf::from("/profile"));
            if !claude && !codex {
                assert!(Review::new(login, None, profile).is_err());
                continue;
            }
            for flags in 0..8 {
                let mut review = Review::new(login, None, profile.clone()).unwrap();
                review.claude = flags & 1 != 0;
                review.codex = flags & 2 != 0;
                review.source = flags & 4 != 0;
                let expected =
                    flags & 4 != 0 && (!claude || flags & 1 != 0) && (!codex || flags & 2 != 0);
                let result = review.choices();
                assert_eq!(result.is_some(), expected);
                if let Some(saved) = result {
                    assert!(saved.confirmed);
                    assert_eq!(saved.claude_login.as_deref(), login);
                    assert_eq!(saved.claude_profile, None);
                    assert_eq!(saved.codex_profile, profile);
                }
            }
        }
    }
}

#[test]
fn a_malformed_login_never_means_use_a_default_account() {
    for email in ["", "@example.com", "a@", "a b@example.com", "a@@b", "a@b\n"] {
        assert!(Review::new(Some(email), None, None).is_err());
    }
    assert!(Review::new(Some(&format!("{}@b", "a".repeat(199))), None, None).is_err());
}

fn setup_window(
    cx: &mut TestAppContext,
) -> (Entity<Welcome>, &mut VisualTestContext, Receiver<Outcome>) {
    let (send, receive) = async_channel::bounded(1);
    let (view, cx) = cx.add_window_view(|w, cx| Welcome::new(PathBuf::new(), send, w, cx));
    (view, cx, receive)
}

fn press(cx: &mut VisualTestContext, key: &'static str) {
    let keystroke = Keystroke::parse(key).unwrap();
    cx.simulate_event(KeyDownEvent {
        keystroke: keystroke.clone(),
        is_held: false,
        prefer_character_input: false,
    });
    cx.simulate_event(KeyUpEvent { keystroke });
    if matches!(key, "tab" | "shift-tab") {
        // Test windows have no display link. Deliver the focus anchor's
        // next frame without forcing a repaint on behalf of the app.
        cx.update(|w, cx| w.simulate_next_frame(cx));
    }
}

#[gpui::test]
fn cancelling_the_initial_picker_goes_directly_back_to_the_draft(cx: &mut TestAppContext) {
    let (view, cx, receive) = setup_window(cx);
    view.update(cx, |p, cx| p.pick(Folder::Repository, cx));
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|options| {
        assert!(options.directories);
        assert!(!options.files);
        assert!(!options.multiple);
        None
    });
    cx.run_until_parked();
    view.update(cx, |page, _| {
        assert_eq!(page.pending, Some(Pending::Returning));
        assert!(page.plan.is_none() && page.review.is_none() && page.error.is_none());
    });
    assert_eq!(receive.try_recv().unwrap(), Outcome::Cancelled);
}

#[gpui::test]
fn going_back_voids_consent_but_keeps_the_account_and_repository(cx: &mut TestAppContext) {
    let (view, cx, receive) = setup_window(cx);
    view.update_in(cx, |page, w, cx| {
        page.plan = Some(Plan {
            repository: "/example".into(),
            folders: vec!["src/".into()],
            author_name: "Example".into(),
            author_email: "test@example.com".into(),
            claude: None,
            codex: Some("/client".into()),
        });
        page.codex_profile = Some("/profile".into());
        page.review(w, cx);
        let review = page.review.as_mut().unwrap();
        review.source = true;
        review.codex = true;
        assert!(review.allowed());
    });
    cx.run_until_parked();
    press(cx, "escape");
    view.update_in(cx, |page, w, cx| {
        assert!(page.review.is_none());
        assert!(page.plan.is_some());
        assert_eq!(page.codex_profile, Some("/profile".into()));
        page.review(w, cx);
        assert!(!page.review.as_ref().unwrap().allowed());
        page.save(cx);
        assert!(page.pending.is_none());
    });
    assert!(receive.is_empty());
}

#[gpui::test]
fn opening_a_local_draft_does_not_prompt_or_create_settings(cx: &mut TestAppContext) {
    use studio_app::{Host, Limits};

    cx.executor().allow_parking();
    let home = std::env::temp_dir().join(format!("studio-draft-{}", std::process::id()));
    std::fs::create_dir(&home).unwrap();
    let host = Host {
        home: home.clone(),
        program: None,
    };
    let (live, inbox) = Live::open(host, home.join("app"), None, Limits::HELPER).unwrap();
    let port = Rc::new(RefCell::new(live));
    let running = cx.update(|cx| open(cx, home.clone(), port.clone(), inbox));
    cx.run_until_parked();
    assert_eq!(cx.windows().len(), 1);
    let id = cx.windows()[0].window_id();
    let mut visual = VisualTestContext::from_window(cx.windows()[0], cx);
    visual.simulate_accessibility_activation();
    visual.update(|w, _| w.activate_window());
    assert!(!visual.did_prompt_for_paths());
    assert!(!visual.has_pending_prompt());
    check_local_draft(&mut visual, "");
    visual.simulate_input("StartHere");
    check_local_draft(&mut visual, "StartHere");
    assert!(!visual.did_prompt_for_paths());
    assert_eq!(cx.windows().len(), 1);
    let page = gpui::WindowHandle::<WorkingPage<Live>>::new(id);
    assert!(page.root(cx).is_ok());
    assert!(!home.join("settings.json").exists());
    port.borrow_mut().close();
    page.update(cx, |_, w, _| w.remove_window()).unwrap();
    drop(running);
    std::fs::remove_dir_all(home).unwrap();
}

#[gpui::test]
fn named_claude_profile_is_explicit_and_bound_to_the_review(cx: &mut TestAppContext) {
    use studio_composer::Selection;

    let (view, cx, receive) = setup_window(cx);
    let path = PathBuf::from("/example-user/Profiles/Max");
    assert!(Review::new(None, Some(path.clone()), None).is_err());
    view.update_in(cx, |page, w, cx| {
        page.plan = Some(Plan {
            repository: "/example".into(),
            folders: vec!["src/".into()],
            author_name: "Example".into(),
            author_email: "test@example.com".into(),
            claude: Some("/client".into()),
            codex: None,
        });
        page.toggle_login(w, cx);
        let input = page.login.as_ref().unwrap();
        input.update(cx, |input, cx| {
            input
                .load_draft("person@example.com", Selection::default(), w, cx)
                .unwrap();
        });
        page.pick(Folder::Claude, cx);
    });
    cx.simulate_path_prompt_response(|options| {
        assert!(options.directories && !options.files && !options.multiple);
        None
    });
    cx.run_until_parked();
    view.update(cx, |page, cx| {
        assert!(page.claude_profile.is_none());
        assert!(page.error.is_none());
        page.pick(Folder::Claude, cx);
    });
    cx.simulate_path_prompt_response(|_| Some(vec![path.clone()]));
    cx.run_until_parked();
    view.update_in(cx, |page, w, cx| {
        page.review(w, cx);
        let review = page.review.as_mut().unwrap();
        assert_eq!(review.claude_profile.as_ref(), Some(&path));
        assert!(review.choices().is_none());
        review.claude = true;
        review.source = true;
        let choices = review.choices().unwrap();
        assert_eq!(choices.claude_login.as_deref(), Some("person@example.com"));
        assert_eq!(choices.claude_profile, Some(path.clone()));
        assert!(choices.codex_profile.is_none());
        page.back(w, cx);
        assert_eq!(page.claude_profile, Some(path));
        page.toggle_login(w, cx);
        assert!(page.login.is_none() && page.claude_profile.is_none());
    });
    assert!(receive.is_empty());
}

fn controls(cx: &mut VisualTestContext) -> serde_json::Value {
    cx.update(|w, _| w.refresh());
    cx.run_until_parked();
    let json = cx.update(|w, _| w.debug_a11y_tree_json()).unwrap();
    serde_json::from_str(&json).unwrap()
}

fn activate(cx: &mut VisualTestContext, label: &str) {
    let count = controls(cx)["nodes"].as_object().unwrap().len();
    for _ in 0..=count {
        let tree = controls(cx);
        if let Some(focus) = tree["gpui_focus"].as_str() {
            let item = &tree["nodes"][focus]["aria"];
            if item["role"] == "Button" && item["label"] == label {
                press(cx, "enter");
                return;
            }
        }
        press(cx, "tab");
    }
    panic!("Could not reach {label} by keyboard");
}

fn check_local_draft(cx: &mut VisualTestContext, value: &str) {
    let tree = controls(cx);
    let content = tree.to_string();
    let nodes = tree["nodes"].as_object().unwrap();
    let field = nodes
        .values()
        .find(|node| node["aria"]["role"] == "MultilineTextInput")
        .unwrap();
    // Empty inputs may omit the accessible value.
    assert_eq!(field["aria"]["value"].as_str().unwrap_or_default(), value);
    let focus = tree["gpui_focus"].as_str().expect("focused editor");
    assert_eq!(nodes[focus]["aria"]["role"], "MultilineTextInput");
    assert!(nodes.values().any(|n| n["aria"]["label"] == "Set up"));
    for hidden in [
        "Reconnect",
        "Offline",
        "init --repo",
        "Copy command",
        "No repositories listed",
        "Welcome to Smithers",
        "Open a draft",
        "Skip setup",
        "Smithers setup",
    ] {
        assert!(!content.contains(hidden), "Local draft displayed {hidden}");
    }
}

#[gpui::test]
fn every_setup_entry_opens_the_picker_and_cancel_preserves_the_draft(cx: &mut TestAppContext) {
    use studio_app::{Host, Limits, Program};

    cx.executor().allow_parking();
    let home = std::env::temp_dir().join(format!("studio-return-{}", std::process::id()));
    std::fs::create_dir(&home).unwrap();
    let host = Host {
        home: home.clone(),
        program: Some(Program {
            bun: home.join("unused-bun"),
            entry: home.join("unused-host"),
        }),
    };
    let (live, inbox) = Live::open(host, home.join("app"), None, Limits::HELPER).unwrap();
    let port = Rc::new(RefCell::new(live));
    let running = cx.update(|cx| open(cx, home.clone(), port.clone(), inbox));
    cx.run_until_parked();
    let window = cx.windows()[0];
    let mut visual = VisualTestContext::from_window(window, cx);
    visual.simulate_accessibility_activation();
    visual.update(|w, _| w.activate_window());
    let visual = &mut visual;
    let page = gpui::WindowHandle::<WorkingPage<Live>>::new(window.window_id());
    let original = page.root(cx).unwrap();
    visual.simulate_input("DraftX");
    press(visual, "left");
    check_local_draft(visual, "DraftX");

    let open = if visual.update(|_, cx| cx.platform_info().is_mac()) {
        "cmd-o"
    } else {
        "ctrl-o"
    };
    press(visual, open);
    assert!(visual.did_prompt_for_paths());
    assert!(!controls(visual).to_string().contains("MultilineTextInput"));
    // A second shortcut cannot stack another picker.
    press(visual, open);
    visual.simulate_path_prompt_response(|_| None);
    visual.run_until_parked();
    assert!(!visual.did_prompt_for_paths());
    check_local_draft(visual, "DraftX");
    // Proves the caret and the native input handler returned to the same editor.
    visual.simulate_input("!");
    check_local_draft(visual, "Draft!X");
    for button in ["Choose repository", "Set up models", "Set up"] {
        activate(visual, button);
        assert!(
            visual.did_prompt_for_paths(),
            "{button} should open the picker"
        );
        visual.simulate_path_prompt_response(|options| {
            assert!(options.directories && !options.files && !options.multiple);
            None
        });
        visual.run_until_parked();
        check_local_draft(visual, "Draft!X");
    }
    visual.simulate_input("Y");
    check_local_draft(visual, "Draft!YX");
    assert_eq!(page.root(cx).unwrap().entity_id(), original.entity_id());
    assert_eq!(cx.windows().len(), 1);
    assert!(!home.join("settings.json").exists());
    assert!(!home.join("run").exists());
    port.borrow_mut().close();
    page.update(cx, |_, w, _| w.remove_window()).unwrap();
    drop(running);
    let host = Host {
        home: home.clone(),
        program: None,
    };
    let (mut reopened, _) = Live::open(host, home.join("app"), None, Limits::HELPER).unwrap();
    let saved = reopened.restore(None).expect("local draft persisted");
    assert_eq!(saved.text, "Draft!YX");
    assert_eq!(saved.selection, 7..7);
    reopened.close();
    std::fs::remove_dir_all(home).unwrap();
}

#[gpui::test]
fn dictation_before_setup_is_explicit_and_the_result_stays_editable(cx: &mut TestAppContext) {
    use studio_ui::{Event, Microphone, Speech};

    let port = Rc::new(RefCell::new(crate::fixture::Preview::new()));
    let (page, cx) = cx.add_window_view(|w, cx| draft(PathBuf::new(), port.clone(), w, cx));
    cx.simulate_accessibility_activation();
    cx.update(|w, _| w.activate_window());
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    check_local_draft(cx, "");
    let tree = controls(cx).to_string();
    assert!(tree.contains("Speak or type a request"));
    assert!(tree.contains("Set up a repository and model to start."));
    assert!(!cx.did_prompt_for_paths() && port.borrow().capture.is_none());
    press(cx, "f8");
    assert!(controls(cx).to_string().contains("Allow microphone"));
    assert!(!cx.did_prompt_for_paths() && port.borrow().capture.is_none());
    press(cx, "escape");
    check_local_draft(cx, "");

    // Only the fixture changes capability. Never ask the OS for permission.
    port.borrow_mut().microphone = Microphone::Ready;
    page.update_in(cx, |p, w, cx| p.observe(Event::Updated, w, cx));
    assert!(controls(cx).to_string().contains("Hold F8 to speak"));
    assert!(port.borrow().capture.is_none());
    press(cx, "f8");
    let id = port.borrow().capture.unwrap();
    assert_eq!(port.borrow().stopped, Some(id));
    let words = "Make project slugs unique and show how the schema changes.";
    page.update_in(cx, |p, w, cx| {
        p.observe(
            Event::Speech {
                id,
                event: Speech::Final(words.into()),
            },
            w,
            cx,
        );
    });
    check_local_draft(cx, words);
    assert!(!cx.did_prompt_for_paths());
    activate(cx, "Set up");
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|_| None);
    cx.run_until_parked();
    check_local_draft(cx, words);
    cx.simulate_input("!");
    check_local_draft(cx, &format!("{words}!"));
}

fn coding_models(
    cx: &mut TestAppContext,
) -> (Entity<Welcome>, &mut VisualTestContext, Receiver<Outcome>) {
    let (view, cx, outcome) = setup_window(cx);
    cx.simulate_accessibility_activation();
    cx.update(|w, _| w.activate_window());
    view.update(cx, |p, cx| {
        p.plan = Some(Plan {
            repository: "/example".into(),
            folders: vec!["src/".into()],
            author_name: "Example".into(),
            author_email: "test@example.com".into(),
            claude: Some("/claude".into()),
            codex: Some("/codex".into()),
        });
        cx.notify();
    });
    (view, cx, outcome)
}

#[gpui::test]
fn claude_alone_can_reach_review_without_a_codex_profile(cx: &mut TestAppContext) {
    let (view, cx, outcome) = coding_models(cx);
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    let offered = controls(cx).to_string();
    assert!(offered.contains("Claude Code alone") && offered.contains("ChatGPT Voice"));
    assert!(offered.contains("MCP separately for the desktop app"));
    activate(cx, "Use Claude Code");
    cx.run_until_parked();
    cx.simulate_input("person@example.com");
    press(cx, "enter");
    let review = controls(cx).to_string();
    assert!(review.contains("person@example.com") && review.contains("0 of 2 confirmed"));
    assert!(review.contains("to Anthropic") && !review.contains("OpenAI"));
    assert!(!review.contains("Astra") && !review.contains("Codex"));
    assert!(!cx.did_prompt_for_paths());
    view.update(cx, |page, _| {
        let grants = page.review.as_ref().unwrap();
        assert!(grants.codex_profile.is_none() && grants.choices().is_none());
    });
    assert!(outcome.is_empty());
}

#[cfg(debug_assertions)]
#[gpui::test]
fn backing_out_of_astra_keeps_claude_but_voids_all_grants(cx: &mut TestAppContext) {
    let (view, cx, outcome) = coding_models(cx);
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    let offered = controls(cx).to_string();
    assert!(
        offered.contains(&format!("Codex CLI {CODEX_VERSION} exactly")),
        "missing exact Codex version before profile selection"
    );
    assert!(
        offered.contains("Setup doesn’t check the installed version"),
        "missing version check warning"
    );
    assert!(
        offered.contains("separate from chat and MCP"),
        "missing profile isolation instructions"
    );
    assert!(
        offered.contains("Astra · Optional") && offered.contains("Choose profile"),
        "missing optional Astra choice"
    );
    assert!(
        !cx.did_prompt_for_paths(),
        "opened a picker before selecting Astra"
    );

    activate(cx, "Use Claude Code");
    cx.run_until_parked();
    cx.simulate_input("person@example.com");
    activate(cx, "Choose profile");
    assert!(
        cx.did_prompt_for_paths(),
        "Choose profile did not open the picker"
    );
    cx.simulate_path_prompt_response(|options| {
        assert!(
            options.directories && !options.files && !options.multiple,
            "expected a single profile folder"
        );
        Some(vec!["/studio-only".into()])
    });
    cx.run_until_parked();
    activate(cx, "Review access");
    let review = controls(cx);
    let consent = review["nodes"]
        .as_object()
        .unwrap()
        .values()
        .filter_map(|node| node["aria"]["label"].as_str())
        .find(|label| label.contains(&format!("Codex CLI {CODEX_VERSION}")))
        .expect("version in the Astra confirmation");
    for fact in [
        "Setup doesn’t check",
        "extra usage off",
        "Only Studio",
        "MCP servers",
        "automatic updates",
    ] {
        assert!(
            consent.contains(fact),
            "missing {fact:?} in Astra confirmation {consent:?}"
        );
    }
    let review = review.to_string();
    assert!(
        review.contains("/studio-only") && review.contains("remove Astra"),
        "review must show the profile and how to remove Astra"
    );
    assert!(
        review.contains("0 of 3 confirmed") && review.contains("saves these choices once"),
        "review must begin with three unconfirmed choices and explain saving"
    );

    let grants = |cx: &VisualTestContext| {
        view.read_with(cx, |page, _| {
            let review = page.review.as_ref().expect("still reviewing access");
            [review.claude, review.codex, review.source]
        })
    };
    let mut expected = [false; 3];
    for (index, id) in ["allow-claude", "allow-codex", "source-access"]
        .into_iter()
        .enumerate()
    {
        press(cx, "tab");
        cx.run_until_parked();
        // Read the painted frame directly. The controls helper would refresh it
        // and hide a missing redraw between keyboard navigation and a click.
        let bounds = cx
            .debug_bounds(id)
            .unwrap_or_else(|| panic!("{id} was not painted after Tab"));
        view.update_in(cx, |page, w, cx| {
            let target = [&page.claude, &page.codex, &page.source][index];
            assert!(
                target.focus.is_focused(w),
                "Tab to {id} expected {:?}, got {:?}",
                target.focus,
                w.focused(cx)
            );
            // The title bar and wrapping footer sit outside the scroll area.
            let visible = page.scroll.bounds().intersect(&w.fully_visible_bounds());
            assert!(
                !bounds.is_empty() && bounds.intersect(&visible) == bounds,
                "{id} clipped after Tab: {bounds:?} in {visible:?}, offset {:?}, max {:?}",
                page.scroll.offset(),
                page.scroll.max_offset()
            );
        });
        assert_eq!(grants(cx), expected, "Tab to {id} changed consent");
        cx.simulate_click(bounds.center(), Default::default());
        cx.run_until_parked();
        expected[index] = true;
        assert_eq!(
            grants(cx),
            expected,
            "clicking {id} at {:?} must grant only that permission",
            bounds.center()
        );
    }
    assert!(
        controls(cx).to_string().contains("3 of 3 confirmed"),
        "footer did not count all three clicks"
    );
    activate(cx, "Back");
    activate(cx, "Remove Astra");
    activate(cx, "Review access");
    let review = controls(cx).to_string();
    assert!(
        review.contains("0 of 2 confirmed") && review.contains("person@example.com"),
        "returning to review should keep Claude and clear all confirmations"
    );
    assert!(
        !review.contains("OpenAI") && !review.contains("/studio-only"),
        "removed Astra profile leaked into Claude-only review"
    );
    assert_eq!(grants(cx), [false; 3], "Back must invalidate every grant");
    view.update(cx, |page, _| {
        let grants = page.review.as_ref().expect("Claude-only review");
        assert!(
            grants.codex_profile.is_none() && grants.choices().is_none(),
            "Claude-only setup must await fresh consent"
        );
    });
    assert!(
        !cx.did_prompt_for_paths() && outcome.is_empty(),
        "removing Astra must not prompt for a folder or finish setup"
    );
}

#[gpui::test]
fn cancelling_a_repository_change_keeps_existing_choices(cx: &mut TestAppContext) {
    let (view, cx, outcome) = coding_models(cx);
    view.update(cx, |p, cx| {
        p.codex_profile = Some("/profile".into());
        cx.notify();
    });
    let tree = controls(cx).to_string();
    assert!(tree.contains("Claude Opus for implementation and Astra for UI work"));
    assert!(tree.contains("Only Astra is selected"));
    activate(cx, "Change");
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|_| None);
    cx.run_until_parked();
    view.update(cx, |p, _| {
        assert_eq!(
            p.plan.as_ref().unwrap().repository,
            PathBuf::from("/example")
        );
        assert_eq!(p.codex_profile, Some("/profile".into()));
        assert!(p.pending.is_none() && p.review.is_none());
    });
    assert!(outcome.is_empty());
    activate(cx, "Back to draft");
    assert_eq!(outcome.try_recv().unwrap(), Outcome::Cancelled);
}
