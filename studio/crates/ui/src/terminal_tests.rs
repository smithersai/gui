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
