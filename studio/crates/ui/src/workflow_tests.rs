use super::*;
use crate::workspace::View;

fn shortcut(cx: &mut VisualTestContext, cmd: &'static str, ctrl: &'static str) {
    let mac = cx.update(|_, cx| cx.platform_info().is_mac());
    press(cx, if mac { cmd } else { ctrl });
    cx.run_until_parked();
}

#[gpui::test]
fn multiple_stashes_restore_the_original_utf16_caret_in_each_place(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![task("a", "working")]));
    cx.simulate_input("next 🌱");
    press(cx, "left");
    shortcut(cx, "cmd-s", "ctrl-s");
    assert!(accessible(cx).contains("1 stashed"));
    cx.simulate_input("aside");
    shortcut(cx, "cmd-s", "ctrl-s");
    assert!(accessible(cx).contains("2 stashed"));
    shortcut(cx, "cmd-1", "ctrl-1");
    assert!(!accessible(cx).contains("stashed"));
    f.page.update_in(cx, |p, w, cx| p.go(None, w, cx));
    shortcut(cx, "cmd-s", "ctrl-s");
    f.page
        .update(cx, |p, cx| assert_eq!(p.editor.text(cx), "aside"));
    press(cx, "cmd-a");
    press(cx, "backspace");
    shortcut(cx, "cmd-s", "ctrl-s");
    cx.simulate_input("local ");
    f.page.update(cx, |p, cx| {
        assert_eq!(p.editor.text(cx), "next local 🌱");
        assert!(p.here.stash.is_empty());
    });
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn recall_is_local_bounded_and_cannot_replace_new_typing(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    f.page.update(cx, |p, _| {
        for text in ["first", "second", "second"] {
            p.here.prompts.remember(&Draft {
                text: text.into(),
                ..Draft::default()
            });
        }
        p.here.prompts.remember(&Draft {
            text: "other repo".into(),
            target: Some(("b".into(), "hash".into())),
            ..Draft::default()
        });
    });
    for (key, expected) in [
        ("up", "second"),
        ("up", "first"),
        ("down", "second"),
        ("down", ""),
        ("up", "second"),
    ] {
        press(cx, key);
        cx.run_until_parked();
        f.page
            .update(cx, |p, cx| assert_eq!(p.editor.text(cx), expected));
    }
    cx.simulate_input(" edit");
    press(cx, "up");
    f.page
        .update(cx, |p, cx| assert_eq!(p.editor.text(cx), "second edit"));
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn a_pin_reorders_numbered_shortcuts_and_search_matches_across_fields(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![task("a", "working"), task("b", "review")]));
    shortcut(cx, "cmd-2", "ctrl-2");
    let id = f.page.update(cx, |p, cx| {
        p.toggle_pin(cx);
        p.key.clone().unwrap()
    });
    f.page.update_in(cx, |p, w, cx| p.go(None, w, cx));
    shortcut(cx, "cmd-1", "ctrl-1");
    f.page
        .update(cx, |p, _| assert_eq!(p.key.as_ref(), Some(&id)));
    assert!(accessible(cx).contains("Pinned ·"));
    shortcut(cx, "cmd-k", "ctrl-k");
    cx.simulate_input("private-branch \"prompt with\"");
    assert!(accessible(cx).contains("Pinned ·"));
    cx.simulate_input(" nowhere");
    assert!(accessible(cx).contains("No matching work"));
    press(cx, "escape");
    f.page.update_in(cx, |p, w, cx| {
        p.next_waiting(w, cx);
        assert_eq!(p.key.as_deref(), Some("b"));
    });
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn find_across_files_select_a_range_and_add_an_undoable_review_note(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, live(vec![task("a", "review")]));
    let patch = "diff --git a/one b/one\n@@ -1 +1 @@\n-x\n+apple\ndiff --git a/two b/two\n@@ -1 +1,2 @@\n-y\n+apple\n+pear\n";
    let before = f.page.update_in(cx, |p, w, cx| {
        p.go(Some("a".into()), w, cx);
        let digest = p
            .port
            .borrow()
            .model()
            .task("a")
            .unwrap()
            .candidate
            .as_ref()
            .unwrap()
            .diff
            .clone();
        p.diff = Some(Diff::new(digest, patch.into()));
        p.inspect(View::Change, w, cx);
        p.editor.text(cx).to_owned()
    });
    cx.run_until_parked();
    shortcut(cx, "cmd-f", "ctrl-f");
    cx.simulate_input("apple");
    assert!(accessible(cx).contains("1 of 2"));
    press(cx, "enter");
    assert!(accessible(cx).contains("2 of 2"));
    shortcut(cx, "cmd-shift-g", "ctrl-shift-g");
    assert!(accessible(cx).contains("1 of 2"));
    shortcut(cx, "cmd-g", "ctrl-g");
    press(cx, "escape");
    press(cx, "shift-down");
    let at = f.page.update_in(cx, |p, w, cx| {
        assert_eq!(p.editor.text(cx), before);
        assert!(p.here.draft.line.is_none());
        let location = p.review_location().unwrap();
        assert!(
            location.contains("two:1") && location.contains("lines 8–9"),
            "{location}"
        );
        p.add_review_note(&location, w, cx);
        assert!(p.editor.text(cx).ends_with(&location));
        location
    });
    press(cx, "cmd-z");
    f.page.update_in(cx, |p, w, cx| {
        assert_eq!(p.editor.text(cx), before);
        p.diff = None;
        p.add_review_note(&at, w, cx);
        assert_eq!(p.editor.text(cx), before);
    });
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn slash_completion_is_explicit_and_cancellable(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, Model::default());
    cx.simulate_input("/work");
    assert!(accessible(cx).contains("Browse commands"));
    press(cx, "tab");
    assert!(accessible(cx).contains("Command palette"));
    press(cx, "escape");
    f.page
        .update(cx, |p, cx| assert_eq!(p.editor.text(cx), "/work"));
    press(cx, "tab");
    press(cx, "enter");
    f.page.update(cx, |p, cx| {
        assert!(matches!(p.sheet, Some(Sheet::Work)));
        assert_eq!(p.editor.text(cx), "");
    });
    press(cx, "escape");
    press(cx, "cmd-z");
    f.page
        .update(cx, |p, cx| assert_eq!(p.editor.text(cx), "/work"));
    assert!(f.port.borrow().actions.is_empty());
}

#[gpui::test]
fn native_workspace_shortcuts_do_not_delete_text_in_the_composer(cx: &mut TestAppContext) {
    cx.set_platform_info(gpui::PlatformInfo {
        os: gpui::OperatingSystem::Linux,
        target: gpui::PlatformTarget::Native,
    });
    let (f, cx) = Fixture::mount(cx, Model::default());
    cx.simulate_input("preserve the end");
    press(cx, "cmd-left");
    press(cx, "ctrl-k");
    f.page.update(cx, |p, cx| {
        assert!(matches!(p.sheet, Some(Sheet::Work)));
        assert_eq!(p.editor.text(cx), "preserve the end");
    });
    press(cx, "escape");
    f.page.update_in(cx, |p, w, cx| w.focus(&p.root, cx));
    press(cx, "cmd-l");
    f.page
        .update_in(cx, |p, w, cx| assert!(p.editor.focused(w, cx)));
    assert!(f.port.borrow().actions.is_empty());
}
