//! Use the same native test window and fake host as the navigation tests.
use super::*;
use crate::terminal::Dock;

#[gpui::test]
fn commands_filter_locally_and_a_port_without_shell_support_cannot_launch(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    cx.simulate_input("untouched");
    press(cx, "ctrl-`");
    assert!(!accessible(cx).contains("New terminal"));
    f.page.update_in(cx, |p, w, cx| p.open_commands(w, cx));
    assert!(accessible(cx).contains("Search commands"));
    cx.simulate_input("terminal");
    assert!(accessible(cx).contains("No matching commands"));
    press(cx, "enter");
    assert!(accessible(cx).contains("Command palette"));
    press(cx, "escape");
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.editor.focused(w, cx));
        assert_eq!(p.editor.text(cx), "untouched");
    });
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn a_focused_terminal_keeps_function_keys_that_a_surface_binds(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    // Fail directory resolution before a user's login shell can run.
    f.page.update(cx, |p, cx| {
        p.terminal = Dock::new(Some(std::sync::Arc::new(|_| None)));
        cx.notify();
    });
    f.page
        .update_in(cx, |p, w, cx| p.new_terminal(false, w, cx));
    cx.run_until_parked();
    assert!(f.page.update_in(cx, |p, w, cx| p.terminal_focused(w, cx)));
    // studio.coding binds F2 and ⇧F2, and a program in the terminal still gets them.
    press(cx, "f2");
    press(cx, "shift-f2");
    // A frame runs any Surface action that waits for one, so nothing here is still pending.
    accessible(cx);
    f.page.update(cx, |p, _| {
        assert!(p.working.message.is_none(), "{:?}", p.working.message);
        assert!(p.working.step.is_none() && p.working.panel.is_none());
    });
    // Outside the terminal the same key reaches the Working Set.
    f.page.update_in(cx, |p, w, cx| w.focus(&p.root, cx));
    press(cx, "f2");
    accessible(cx);
    assert!(
        f.page.update(cx, |p, _| p.working.message.is_some()),
        "F2 runs Next outside the terminal"
    );
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn tabs_survive_hiding_and_split_without_sending_keys_to_the_draft(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    cx.simulate_input("private draft");
    // Fail directory resolution before a user's login shell can run.
    f.page.update(cx, |p, cx| {
        p.terminal = Dock::new(Some(std::sync::Arc::new(|_| None)));
        cx.notify();
    });
    let shortcut = cx.update(|_, cx| {
        if cx.platform_info().is_mac() {
            "cmd-shift-p"
        } else {
            "ctrl-shift-p"
        }
    });
    press(cx, shortcut);
    assert!(accessible(cx).contains("Command palette"));
    cx.simulate_input("new term");
    press(cx, "enter");
    let tree = accessible(cx);
    assert!(
        tree.contains("1 · Home") && tree.contains("Checkout unavailable"),
        "{tree}"
    );
    press(cx, "cmd-d");
    let tree = accessible(cx);
    assert!(tree.contains("2 · Home") && tree.contains("Single"));
    press(cx, "ctrl-tab");
    press(cx, "cmd-enter");
    assert!(accessible(cx).contains("Restore"));
    press(cx, "ctrl-`");
    assert!(!accessible(cx).contains("1 · Home"));
    press(cx, "ctrl-`");
    assert!(accessible(cx).contains("2 · Home"));
    press(cx, "cmd-l");
    f.page.update_in(cx, |p, w, cx| {
        assert!(p.editor.focused(w, cx));
        assert_eq!(p.editor.text(cx), "private draft");
    });
    assert!(f.port.borrow().actions.is_empty());
}

/// A tab stays in the checkout that it opened in. The line above it says which one that is, with its
/// folder, while the person goes to a task of another repository and back, and in a split each
/// terminal says its own.
#[gpui::test]
fn every_terminal_names_its_own_checkout_while_tasks_change(cx: &mut TestAppContext) {
    let mut other = task("b", "review");
    other.row.get_mut("plan").unwrap()["repo"] = "grove".into();
    let (f, cx) = Fixture::mount(cx, live(vec![task("a", "review"), other]));
    cx.simulate_resize(gpui::size(px(1280.), px(900.)));
    // These folders do not exist, so no login shell starts in them.
    f.page.update(cx, |p, cx| {
        p.terminal = Dock::new(Some(std::sync::Arc::new(|repo: Option<&str>| {
            repo.map(|id| std::path::PathBuf::from(format!("/nonexistent-studio/{id}")))
        })));
        cx.notify();
    });
    let go = |cx: &mut VisualTestContext, task: &str| {
        f.page
            .update_in(cx, |p, w, cx| p.go(Some(task.into()), w, cx));
        cx.run_until_parked();
    };
    go(cx, "a");
    f.page
        .update_in(cx, |p, w, cx| p.new_terminal(false, w, cx));
    let tree = accessible(cx);
    assert!(tree.contains("orchard checkout on this "), "{tree}");
    assert!(
        tree.contains(", not the proposal · /nonexistent-studio/orchard"),
        "{tree}"
    );
    assert!(!tree.contains("You are viewing"), "{tree}");

    go(cx, "b");
    let tree = accessible(cx);
    assert!(tree.contains("orchard checkout on this "), "{tree}");
    assert!(
        tree.contains(" · You are viewing grove · /nonexistent-studio/orchard"),
        "the tab stays where it opened: {tree}"
    );

    // A new terminal beside it belongs to the task in view.
    f.page.update_in(cx, |p, w, cx| p.new_terminal(true, w, cx));
    let tree = accessible(cx);
    assert!(
        tree.contains(" · You are viewing grove · /nonexistent-studio/orchard")
            && tree.contains(", not the proposal · /nonexistent-studio/grove"),
        "{tree}"
    );

    go(cx, "a");
    let tree = accessible(cx);
    assert!(
        tree.contains(", not the proposal · /nonexistent-studio/orchard")
            && tree.contains(" · You are viewing orchard · /nonexistent-studio/grove"),
        "{tree}"
    );
}

/// Bug intake places no terminal part at any width. The terminal that ⌃` opens still shows,
/// docked below the layout, and ⌃` hides and shows it as in Studio's own layout.
#[gpui::test]
fn a_layout_without_a_terminal_still_docks_the_one_that_the_toggle_opens(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    // Fail directory resolution before a user's login shell can run.
    f.page.update(cx, |p, cx| {
        p.terminal = Dock::new(Some(std::sync::Arc::new(|_| None)));
        cx.notify();
    });
    f.page.update_in(cx, |p, w, cx| {
        p.surface_preview_example("intake-form", w, cx)
    });
    f.page
        .update_in(cx, |p, w, cx| p.new_terminal(false, w, cx));
    cx.run_until_parked();
    for (width, height) in [(1280., 900.), (390., 544.)] {
        cx.simulate_resize(gpui::size(px(width), px(height)));
        let tree = accessible(cx);
        assert_eq!(
            f.page.update(cx, |p, _| p.surface_snapshot().id),
            "intake-form"
        );
        assert!(
            tree.contains("1 · Home"),
            "the terminal docks at {width}×{height}: {tree}"
        );
    }
    press(cx, "ctrl-`");
    assert!(!accessible(cx).contains("1 · Home"), "⌃` hides it");
    press(cx, "ctrl-`");
    assert!(accessible(cx).contains("1 · Home"), "⌃` shows it again");
    assert!(f.port.borrow().actions.is_empty());
}

/// Zoom means one thing in every layout. In Bug intake, which has no terminal part, the docked
/// terminal fills the pane below the title row on ⌘↵, keeps focus, and docks again at 38% on
/// the next ⌘↵. The title row stays, with its switcher.
#[cfg(debug_assertions)]
#[gpui::test]
fn zooming_a_terminal_docked_below_a_layout_fills_the_pane(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    // Fail directory resolution before a user's login shell can run.
    f.page.update(cx, |p, cx| {
        p.terminal = Dock::new(Some(std::sync::Arc::new(|_| None)));
        cx.notify();
    });
    f.page.update_in(cx, |p, w, cx| {
        p.surface_preview_example("intake-form", w, cx)
    });
    f.page
        .update_in(cx, |p, w, cx| p.new_terminal(false, w, cx));
    cx.run_until_parked();
    let title = crate::surface::layout::TITLE;
    let span = |b: gpui::Bounds<gpui::Pixels>| {
        (
            f32::from(b.top()),
            f32::from(b.bottom()),
            f32::from(b.size.height),
        )
    };
    // The layout leaves that labels would offer now.
    let labels = |cx: &mut gpui::VisualTestContext| {
        f.page
            .update_in(cx, |p, w, _| p.working_label_parts(&p.working_frame(w)))
    };
    for (width, height) in [(1280f32, 900f32), (390., 544.)] {
        let at = format!("at {width}×{height}");
        cx.simulate_resize(gpui::size(px(width), px(height)));
        accessible(cx);
        assert_eq!(
            f.page.update(cx, |p, _| p.surface_snapshot().id),
            "intake-form",
            "{at}"
        );
        let (docked_top, _, docked) = span(
            cx.debug_bounds("terminal-panel")
                .unwrap_or_else(|| panic!("the terminal docks {at}")),
        );
        assert!(
            (docked - height * 0.38).abs() <= 1.,
            "it docks at 38% {at}: {docked}"
        );
        assert!(
            cx.debug_bounds("part-conversation").is_some(),
            "the layout is drawn above it {at}"
        );
        assert!(
            f.page.update_in(cx, |p, w, cx| p.terminal_focused(w, cx)),
            "the terminal has focus {at}"
        );
        assert!(
            !labels(cx).is_empty(),
            "labels reach the layout above the dock {at}"
        );

        press(cx, "cmd-enter");
        let tree = accessible(cx);
        assert!(
            f.page.update(cx, |p, _| p.terminal.expanded()),
            "⌘↵ zooms {at}"
        );
        assert!(
            tree.contains("Restore") && tree.contains("1 · Home"),
            "the zoomed panel offers Restore {at}: {tree}"
        );
        let zoomed = cx
            .debug_bounds("terminal-panel")
            .unwrap_or_else(|| panic!("the zoomed terminal is drawn {at}"));
        let (top, bottom, tall) = span(zoomed);
        assert!(
            top >= title && top < docked_top,
            "it grows up to the title row and preview line {at}: {zoomed:?}"
        );
        assert!(
            bottom >= height - 1.,
            "it reaches the bottom of the window {at}: {zoomed:?}"
        );
        assert!(tall > docked, "it is taller than the dock {at}: {zoomed:?}");
        assert!(
            f32::from(zoomed.right()) <= width,
            "it stays inside the window {at}: {zoomed:?}"
        );
        assert!(
            cx.debug_bounds("part-conversation").is_none(),
            "the layout is not drawn under it {at}"
        );
        assert!(
            cx.debug_bounds("layouts").is_some(),
            "the title row keeps its switcher {at}"
        );
        assert!(
            f.page.update_in(cx, |p, w, cx| p.terminal_focused(w, cx)),
            "the zoomed terminal keeps focus {at}"
        );
        assert_eq!(
            labels(cx),
            Vec::<String>::new(),
            "labels offer no part of the layout under it {at}"
        );

        press(cx, "cmd-enter");
        let tree = accessible(cx);
        assert!(
            !f.page.update(cx, |p, _| p.terminal.expanded()),
            "⌘↵ restores {at}"
        );
        assert!(
            tree.contains("Expand"),
            "the docked panel offers Expand again {at}: {tree}"
        );
        let (_, _, restored) = span(
            cx.debug_bounds("terminal-panel")
                .unwrap_or_else(|| panic!("the terminal docks again {at}")),
        );
        assert!(
            (restored - docked).abs() <= 1.,
            "it docks where it was {at}: {restored}"
        );
        assert!(
            cx.debug_bounds("part-conversation").is_some(),
            "the layout is back {at}"
        );
        assert!(
            f.page.update_in(cx, |p, w, cx| p.terminal_focused(w, cx)),
            "the restored terminal keeps focus {at}"
        );
        assert!(!labels(cx).is_empty(), "labels reach the layout again {at}");
    }
    // A hidden terminal never takes the pane, even while zoom is on.
    f.page.update_in(cx, |p, w, cx| p.zoom_terminal(w, cx));
    press(cx, "ctrl-`");
    accessible(cx);
    assert!(
        !f.page.update(cx, |p, _| p.terminal.expanded()),
        "hidden means not zoomed"
    );
    assert!(
        cx.debug_bounds("terminal-panel").is_none(),
        "nothing of it is drawn"
    );
    assert!(
        cx.debug_bounds("part-conversation").is_some(),
        "the layout shows"
    );
    assert!(
        !labels(cx).is_empty(),
        "labels reach the layout while the terminal is hidden"
    );
    press(cx, "ctrl-`");
    accessible(cx);
    let (_, bottom, _) = span(
        cx.debug_bounds("terminal-panel")
            .expect("⌃` shows it again"),
    );
    assert!(
        bottom >= 544. - 1.,
        "it fills the pane as it was left: {bottom}"
    );
    assert!(
        cx.debug_bounds("part-conversation").is_none(),
        "zoomed as it was left"
    );
    assert!(
        labels(cx).is_empty(),
        "labels offer nothing under the zoomed terminal"
    );
    assert!(f.port.borrow().actions.is_empty());
}
