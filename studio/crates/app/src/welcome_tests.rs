use super::*;
use gpui::{KeyDownEvent, KeyUpEvent, Keystroke, TestAppContext, VisualTestContext};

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
) -> (Entity<Welcome>, &mut VisualTestContext, Receiver<()>) {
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
}

#[gpui::test]
fn canceling_the_native_picker_keeps_setup_available(cx: &mut TestAppContext) {
    let (view, cx, receive) = setup_window(cx);
    press(cx, "enter");
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|options| {
        assert!(options.directories);
        assert!(!options.files);
        assert!(!options.multiple);
        None
    });
    cx.run_until_parked();
    view.update(cx, |page, _| {
        assert_eq!(page.pending, None);
        assert!(page.plan.is_none() && page.review.is_none() && page.error.is_none());
    });
    assert!(receive.is_empty());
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
fn skipping_setup_preserves_the_window_and_creates_no_settings(cx: &mut TestAppContext) {
    use studio_app::{Host, Limits};

    cx.executor().allow_parking();
    let home = std::env::temp_dir().join(format!("studio-skip-{}", std::process::id()));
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
    let setup = WindowHandle::<Welcome>::new(id);
    setup.update(cx, |page, _, _| page.enter()).unwrap();
    cx.run_until_parked();
    assert_eq!(cx.windows().len(), 1);
    let page = WindowHandle::<WorkingPage<Live>>::new(id);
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
