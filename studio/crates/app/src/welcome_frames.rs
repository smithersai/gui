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
#[allow(dead_code)]
mod screens {
    include!("welcome.rs");

    use gpui::{HeadlessAppContext, size};
    use std::{path::Path, sync::Arc};
    use studio_composer::Selection;

    fn plan() -> Plan {
        Plan {
            repository: "/Users/ada/Projects/orchard".into(),
            folders: vec!["src/".into(), "tests/".into(), "docs/".into()],
            author_name: "Ada Example".into(),
            author_email: "ada@example.com".into(),
            claude: Some("/Users/ada/.local/bin/claude".into()),
            codex: Some("/opt/homebrew/Caskroom/codex/current/codex".into()),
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
            let (send, entered) = async_channel::bounded(1);
            let home = "/Users/ada/Library/Application Support/Smithers Studio".into();
            let handle = screen
                .open_window(size(px(width), px(height)), |w, cx| {
                    cx.new(|cx| Welcome::new(home, send, w, cx))
                })
                .unwrap();
            let frame = |screen: &mut HeadlessAppContext, label: &str| {
                screen.run_until_parked();
                handle.update(screen, |_, w, _| w.refresh()).unwrap();
                screen.run_until_parked();
                let pixels = screen.capture_screenshot(handle.into()).unwrap();
                assert!(
                    pixels.pixels().any(|p| p.0[0] < 128),
                    "empty {name}-{label}"
                );
                let file = dir.join(format!("{name}-{label}.png"));
                pixels.save(&file).unwrap();
                println!("{}", file.display());
            };
            frame(&mut screen, "open");
            handle
                .update(&mut screen, |page, _, cx| {
                    page.error =
                        Some("That folder is not the main checkout of a Git repository.".into());
                    cx.notify();
                })
                .unwrap();
            frame(&mut screen, "error");
            handle
                .update(&mut screen, |page, w, cx| {
                    page.error = None;
                    page.plan = Some(plan());
                    page.reset_focus(w, cx);
                })
                .unwrap();
            frame(&mut screen, "accounts");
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
            frame(&mut screen, "selected");
            handle
                .update(&mut screen, |page, _, cx| {
                    page.claude_profile = Some("/Users/ada/Profiles/max".into());
                    cx.notify();
                })
                .unwrap();
            frame(&mut screen, "named");
            handle
                .update(&mut screen, |page, w, cx| {
                    page.review(w, cx);
                    assert!(!page.review.as_ref().unwrap().allowed());
                })
                .unwrap();
            frame(&mut screen, "review");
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
            frame(&mut screen, "approved");
            // Never call save or enter. The fixture cannot become a real setup.
            assert!(entered.is_empty());
            handle
                .update(&mut screen, |_, w, _| w.remove_window())
                .unwrap();
        }
    }
}
