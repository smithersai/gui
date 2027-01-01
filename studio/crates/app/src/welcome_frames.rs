//! Opt-in first-run rendering using GPUI's native Metal and text backends.
//! STUDIO_WELCOME_FRAMES=/tmp/frames cargo test --locked -p studio-app --test welcome-frames
//! All data is local to this test. No host, repository, picker, client or microphone is opened.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    if let Some(dir) = std::env::var_os("STUDIO_WELCOME_FRAMES").filter(|dir| !dir.is_empty()) {
        screens::capture(std::path::Path::new(&dir));
    }
}

// Share the actual private binary view without exporting a production hook.
#[cfg(target_os = "macos")]
#[path = "welcome_fixture.rs"]
mod fixture;

#[cfg(target_os = "macos")]
#[allow(dead_code)]
mod screens {
    include!("welcome.rs");

    use gpui::{AnyWindowHandle, HeadlessAppContext, size};
    use std::sync::Arc;
    use studio_app::setup::Repository;
    use studio_composer::Selection;
    use studio_ui::{Event, Microphone};

    const CODEX: &str = "/opt/homebrew/Caskroom/codex/current/codex";

    fn repository(name: &str, folders: &[&str]) -> Repository {
        Repository {
            path: format!("/Users/ada/Projects/{name}").into(),
            name: name.into(),
            id: name.into(),
            folders: folders.iter().map(|folder| (*folder).into()).collect(),
        }
    }

    fn plan() -> Plan {
        Plan {
            repositories: vec![repository("orchard", &["src/", "tests/", "docs/"])],
            author_name: "Ada Example".into(),
            author_email: "ada@example.com".into(),
            claude: Some("/Users/ada/.local/bin/claude".into()),
            codex: Some(CODEX.into()),
        }
    }

    /// The longest kind of problem, with text like the one that setup writes.
    fn problem() -> Problem {
        Problem {
            message: "This repository uses a sparse checkout, which Studio cannot handle safely yet."
                .into(),
            repository: Some("/Users/ada/Projects/catalog".into()),
            steps: vec![
                "Studio needs every committed file in an ordinary checkout. Make one beside this folder with the command below. It copies committed work only, and this folder stays as it is.".into(),
                "Choose the new folder here and check the Git author, because settings of this folder are not copied.".into(),
                "Branches from Studio then appear in that copy. Use git fetch to bring one back.".into(),
            ],
            command: Some(
                "git clone --no-local /Users/ada/Projects/catalog /Users/ada/Projects/catalog-studio"
                    .into(),
            ),
        }
    }

    pub(super) fn capture(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        let platform = gpui_platform::current_platform(true);
        let mut screen = HeadlessAppContext::with_platform(
            platform.text_system(),
            Arc::new(window::Assets),
            gpui_platform::current_headless_renderer,
        );
        screen.allow_parking();
        screen.update(|cx| window::install_fonts(cx).unwrap());
        for (name, width, height) in [("wide", 1280., 810.), ("narrow", 390., 544.)] {
            let frame = |screen: &mut HeadlessAppContext, handle: AnyWindowHandle, label: &str| {
                screen.run_until_parked();
                screen.update_window(handle, |_, w, _| w.refresh()).unwrap();
                screen.run_until_parked();
                let pixels = screen.capture_screenshot(handle).unwrap();
                assert!(
                    pixels.pixels().any(|p| p.0[0] < 128),
                    "empty {name}-{label}"
                );
                let file = dir.join(format!("{name}-{label}.png"));
                pixels.save(&file).unwrap();
                println!("{}", file.display());
            };
            let home = PathBuf::from("/Users/ada/Library/Application Support/Smithers Studio");
            let port = Rc::new(RefCell::new(super::fixture::Preview::new()));
            let editor = screen
                .open_window(size(px(width), px(height)), |w, cx| {
                    cx.new(|cx| draft(home.clone(), port.clone(), w, cx))
                })
                .unwrap();
            frame(&mut screen, editor.into(), "open");
            port.borrow_mut().microphone = Microphone::Ready;
            editor
                .update(&mut screen, |page, w, cx| {
                    page.observe(Event::Updated, w, cx)
                })
                .unwrap();
            frame(&mut screen, editor.into(), "ready");
            assert!(port.borrow().capture.is_none());
            editor
                .update(&mut screen, |_, w, _| w.remove_window())
                .unwrap();
            let (send, entered) = async_channel::bounded(1);
            let handle = screen
                .open_window(size(px(width), px(height)), |w, cx| {
                    cx.new(|cx| Welcome::new(home, send, w, cx))
                })
                .unwrap();
            frame(&mut screen, handle.into(), "choose");
            handle
                .update(&mut screen, |page, w, cx| {
                    let again = Again::Inspect(vec!["/Users/ada/Projects/catalog".into()]);
                    page.fail(problem(), Some(again), w, cx);
                })
                .unwrap();
            frame(&mut screen, handle.into(), "error");
            handle
                .update(&mut screen, |page, w, cx| {
                    page.clear();
                    page.plan = Some(plan());
                    page.reset_focus(w, cx);
                })
                .unwrap();
            frame(&mut screen, handle.into(), "accounts");
            handle
                .update(&mut screen, |page, _, cx| {
                    page.checked = Some(CODEX.into());
                    page.scroll.scroll_to_bottom();
                    cx.notify();
                })
                .unwrap();
            frame(&mut screen, handle.into(), "version");
            handle
                .update(&mut screen, |page, w, cx| {
                    page.toggle_login(w, cx);
                    page.login.as_ref().unwrap().update(cx, |input, cx| {
                        input
                            .load_draft("ada@example.com", Selection::default(), w, cx)
                            .unwrap();
                    });
                    page.codex_profile = Some("/Users/ada/.config/studio/agent".into());
                    cx.notify();
                })
                .unwrap();
            frame(&mut screen, handle.into(), "selected");
            handle
                .update(&mut screen, |page, _, cx| {
                    page.claude_profile = Some("/Users/ada/Profiles/max".into());
                    cx.notify();
                })
                .unwrap();
            frame(&mut screen, handle.into(), "named");
            handle
                .update(&mut screen, |page, w, cx| {
                    let more = repository("storefront", &["apps/", "packages/"]);
                    page.plan.as_mut().unwrap().repositories.push(more);
                    page.reset_focus(w, cx);
                })
                .unwrap();
            frame(&mut screen, handle.into(), "several");
            handle
                .update(&mut screen, |page, w, cx| {
                    page.review(w, cx);
                    assert!(!page.review.as_ref().unwrap().allowed());
                })
                .unwrap();
            frame(&mut screen, handle.into(), "review");
            handle
                .update(&mut screen, |page, _, cx| {
                    let grants = page.review.as_mut().unwrap();
                    grants.claude = true;
                    grants.codex = true;
                    grants.source = true;
                    assert!(grants.allowed());
                    page.scroll.scroll_to_bottom();
                    cx.notify();
                })
                .unwrap();
            frame(&mut screen, handle.into(), "approved");
            // Never call save or finish. The fixture cannot become a real setup.
            assert!(entered.is_empty());
            handle
                .update(&mut screen, |_, w, _| w.remove_window())
                .unwrap();
        }
    }
}
