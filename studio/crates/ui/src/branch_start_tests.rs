//! What the native confirmation says about the commit that a new branch starts from. A person reads it
//! before they approve, and no words make an approval look harmless. See `protocol/BASE.md`.
//! `web/test/branch-start-browser.test.ts` covers the browser.

use super::*;
use std::time::Duration;

const HEAD: &str = "fedcba9876543210fedcba9876543210fedcba98";
const MOVED: &str = "Your repository has moved to another commit";

/// The commit that the task of these tests starts from.
fn base() -> String {
    let row = task("a", "deciding");
    row.row["plan"]["base"].as_str().unwrap().to_owned()
}

/// Task `a` with an open decision, and its repository at the commit where the host last saw it.
fn deciding(head: Option<&str>, problem: Option<&str>) -> Model {
    let mut row = task("a", "deciding");
    row.row.insert("problem".into(), problem.into());
    let Some(head) = head else {
        return live(vec![row]);
    };
    let id = row.row["plan"]["repo"].as_str().unwrap().to_owned();
    let mut repo = Row {
        table: "repo".into(),
        id: id.clone(),
        rev: 1,
        row: Default::default(),
    };
    for (name, value) in [
        ("id", id.as_str()),
        ("name", "Orchard"),
        ("base", head),
        ("branch", "main"),
        ("where", "This Mac"),
    ] {
        repo.row.insert(name.into(), value.into());
    }
    repo.row.insert("excluded".into(), 0.into());
    repo.row.insert("ready".into(), true.into());
    repo.row.insert("reason".into(), Default::default());
    live(vec![row, repo])
}

/// The page of task `a` with its change loaded, so that a decision can be reviewed.
fn open(cx: &mut TestAppContext, model: Model) -> (Fixture, &mut VisualTestContext) {
    let (f, cx) = Fixture::mount(cx, model);
    // Tall enough for a whole confirmation, so its button is never clipped.
    cx.simulate_resize(gpui::size(px(1110.), px(1100.)));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    let result = Ok(RECAP_DIFF.into());
    f.event(cx, Event::Text { ticket: 1, result });
    (f, cx)
}

fn click(cx: &mut VisualTestContext, selector: &'static str) {
    accessible(cx);
    let bounds = cx
        .debug_bounds(selector)
        .unwrap_or_else(|| panic!("missing {selector}"));
    cx.simulate_click(bounds.center(), Default::default());
    cx.run_until_parked();
}

fn wait_to_read(cx: &mut VisualTestContext) {
    cx.executor().advance_clock(Duration::from_millis(450));
    cx.run_until_parked();
}

/// The decision and subject of every approval that left the page.
fn presses(f: &Fixture) -> Vec<(String, String)> {
    let port = f.port.borrow();
    let mut found = vec![];
    for action in &port.actions {
        if let Action::Press(decision, subject) = action {
            found.push((decision.clone(), subject.clone()));
        }
    }
    found
}

#[gpui::test]
fn a_moved_repository_is_named_before_one_unchanged_approval(cx: &mut TestAppContext) {
    let base = base();
    let (f, cx) = open(cx, deciding(Some(HEAD), None));
    click(cx, "review-decision");
    let place = format!(
        "The branch still starts from commit {}. Studio last saw your repository at commit {} and looks again when you approve.",
        &base[..12],
        &HEAD[..12]
    );
    let closed = format!(
        "If your current branch does not contain commit {}, no approval creates the branch.",
        &base[..12]
    );
    let button = format!("from {base} on the host. {MOVED}.");
    for width in [390., 1110.] {
        cx.simulate_resize(gpui::size(px(width), px(1100.)));
        let sheet = accessible(cx);
        for words in [
            MOVED,
            &place,
            "Later commits are not in the branch and can conflict with it.",
            "Creating it needs two approvals.",
            "so this approval can create the branch",
            &closed,
            &button,
        ] {
            assert!(sheet.contains(words), "missing {words:?}");
        }
        assert!(!sheet.contains("The branch starts from commit"));
        // The warning comes before the button, and no part of it leaves a narrow window.
        let start = cx.debug_bounds("branch-start").unwrap();
        let approve = cx.debug_bounds("confirm-local").unwrap();
        assert!(start.top() >= px(0.) && start.bottom() <= approve.top());
        assert!(start.left() >= px(0.) && start.right() <= px(width));
    }
    assert!(presses(&f).is_empty());

    // The warning adds no step of its own. The host still decides, for exactly this decision.
    wait_to_read(cx);
    click(cx, "confirm-local");
    let decision = {
        let port = f.port.borrow();
        port.model.task("a").unwrap().decision.clone().unwrap()
    };
    assert_eq!(presses(&f), [(decision.id, decision.subject)]);
}

#[gpui::test]
fn no_approval_looks_harmless_when_a_refusal_was_never_seen(cx: &mut TestAppContext) {
    // After a crash the task says `host_lost`, and another problem can replace an earlier refusal. The
    // host still counts the notice that it kept, so the next approval can create the branch.
    for problem in [
        None,
        Some("host_lost"),
        Some("unsupported"),
        Some("base_diverged"),
        Some("a_newer_code"),
        Some("base_unconfirmed"),
    ] {
        let (_f, cx) = open(cx, deciding(Some(HEAD), problem));
        click(cx, "review-decision");
        let sheet = accessible(cx);
        assert!(sheet.contains(MOVED), "{problem:?}");
        // Only a refusal that the host reported may be named as one.
        let told = problem == Some("base_unconfirmed");
        assert_eq!(
            sheet.contains("The last approval created no branch"),
            told,
            "{problem:?}"
        );
        let can_create = if told {
            "This approval can create it."
        } else {
            "even if you saw no warning, so this approval can create the branch."
        };
        assert!(sheet.contains(can_create), "{problem:?}");
        for promise in ["creates nothing", "The first approval", "will not create"] {
            assert!(!sheet.contains(promise), "{problem:?}: {promise}");
        }
    }
}

#[gpui::test]
fn without_a_known_move_the_source_is_named_and_nothing_is_claimed(cx: &mut TestAppContext) {
    let base = base();
    let zeros = "0".repeat(40);
    let source = format!("The branch starts from commit {}", &base[..12]);
    let seen = "Studio last saw your repository at this commit and looks again when you approve.";
    let unseen =
        "Studio does not know which commit your repository is at and looks when you approve.";
    for (head, says) in [
        (Some(base.as_str()), seen),
        (Some(zeros.as_str()), unseen),
        (None, unseen),
    ] {
        // An earlier refusal says nothing about where the repository is now.
        for problem in [None, Some("base_unconfirmed")] {
            let (_f, cx) = open(cx, deciding(head, problem));
            click(cx, "review-decision");
            let sheet = accessible(cx);
            assert!(sheet.contains(&source) && sheet.contains(says), "{head:?}");
            assert!(sheet.contains("Studio can refuse or ask for a second approval."));
            assert!(!sheet.contains(MOVED), "{head:?}");
            assert!(!sheet.contains("The last approval created no branch"));
        }
    }
}

#[gpui::test]
fn a_commit_under_an_open_question_closes_it_and_the_next_one_warns(cx: &mut TestAppContext) {
    let base = base();
    let (f, cx) = open(cx, deciding(Some(&base), None));
    click(cx, "review-decision");
    wait_to_read(cx);
    f.port.borrow_mut().model = deciding(Some(HEAD), None);
    f.event(cx, Event::Updated);
    assert!(f.page.update(cx, |p, _| p.sheet.is_none()));
    assert!(accessible(cx).contains("This decision changed. Review the current change."));

    click(cx, "review-decision");
    assert!(accessible(cx).contains(MOVED));
    // The commit can also arrive between the press and the release, before the page draws it.
    wait_to_read(cx);
    let point = cx.debug_bounds("confirm-local").unwrap().center();
    cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
    f.port.borrow_mut().model = deciding(Some(&"e".repeat(40)), None);
    cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
    cx.run_until_parked();
    assert!(f.page.update(cx, |p, _| p.sheet.is_none()));
    assert!(presses(&f).is_empty());
}
