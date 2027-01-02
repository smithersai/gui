//! Test proposal on the real page, with a port that only records what it was asked.
//! No process runs here. `crates/app/src/proposal_tests.rs` covers the runner.

use super::*;
use crate::proposal::{COMMAND, Evidence, Identity, State};
use std::time::Duration;

struct Local {
    model: Model,
    supported: bool,
    cloud: Option<&'static str>,
    /// Returned for every question, whatever change it was about, as a broken port would.
    known: Option<Evidence>,
    active: Option<Identity>,
    tested: Vec<Identity>,
    stopped: Vec<Identity>,
    sent: Vec<&'static str>,
}

impl Port for Local {
    type Ticket = u64;
    fn model(&self) -> &Model {
        &self.model
    }
    fn send(&mut self, command: Command<'_>) -> Result<u64, String> {
        self.sent.push(match command {
            Command::Propose { .. } => "propose",
            Command::Press { .. } => "press",
            _ => panic!("unexpected command"),
        });
        Ok(100 + self.sent.len() as u64)
    }
    fn read_text(&mut self, _: &str) -> Result<u64, String> {
        Ok(1)
    }
    fn reconnect(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn restore(&self, _: Option<&str>) -> Option<Draft> {
        None
    }
    fn save(&mut self, _: Option<&str>, _: &Draft, _: u64) -> Result<(), String> {
        Ok(())
    }
    fn microphone(&self) -> Microphone {
        Microphone::NeedsPermission
    }
    fn request_permission(&mut self) -> Result<(), String> {
        panic!("a test needs no microphone")
    }
    fn start_listening(&mut self, _: u64) -> Result<(), String> {
        panic!("a test needs no microphone")
    }
    fn stop_listening(&mut self, _: u64) {}
    fn tests_proposals(&self) -> bool {
        self.supported
    }
    fn cloud_flow_command(&self, identity: &Identity) -> Option<String> {
        let command = self.cloud?;
        assert_eq!(
            Identity::of(self.model.task(&identity.task)?).as_ref(),
            Some(identity)
        );
        // Deliberately return the same command even when the sealed change differs.
        Some(command.to_owned())
    }
    fn proposal_evidence(&self, _: &Identity) -> Option<Evidence> {
        self.known.clone()
    }
    fn active_proposal(&self) -> Option<Identity> {
        self.active.clone()
    }
    fn test_proposal(&mut self, identity: Identity) -> Result<(), String> {
        self.tested.push(identity);
        Ok(())
    }
    fn stop_proposal_test(&mut self, identity: &Identity) {
        self.stopped.push(identity.clone());
    }
}

struct Desk {
    page: Entity<WorkingPage<Local>>,
    port: Rc<RefCell<Local>>,
}

impl Desk {
    /// The page of task `a` with its change loaded.
    fn open(cx: &mut TestAppContext, row: Row) -> (Self, &mut VisualTestContext) {
        Self::with(cx, recap_model(row))
    }

    fn with(cx: &mut TestAppContext, model: Model) -> (Self, &mut VisualTestContext) {
        let port = Rc::new(RefCell::new(Local {
            model,
            supported: true,
            cloud: None,
            known: None,
            active: None,
            tested: vec![],
            stopped: vec![],
            sent: vec![],
        }));
        let (page, cx) = cx.add_window_view(|w, cx| WorkingPage::new(port.clone(), w, cx));
        cx.simulate_accessibility_activation();
        cx.update(|w, _| w.activate_window());
        // Tall enough for a whole confirmation, so its button is never clipped.
        cx.simulate_resize(gpui::size(px(1110.), px(1200.)));
        let desk = Self { page, port };
        desk.page
            .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        desk.load(cx, RECAP_DIFF);
        (desk, cx)
    }

    fn event(&self, cx: &mut VisualTestContext, event: Event<u64>) {
        self.page.update_in(cx, |p, w, cx| p.observe(event, w, cx));
        cx.run_until_parked();
    }

    fn load(&self, cx: &mut VisualTestContext, diff: &str) {
        let result = Ok(diff.to_owned());
        self.event(cx, Event::Text { ticket: 1, result });
    }

    fn identity(&self) -> Identity {
        Identity::of(self.port.borrow().model.task("a").unwrap()).unwrap()
    }

    /// What the port says from now on about every change.
    fn say(&self, cx: &mut VisualTestContext, identity: Identity, state: State, unresolved: bool) {
        let active = matches!(state, State::Running | State::Stopping);
        {
            let mut port = self.port.borrow_mut();
            port.active = active.then(|| identity.clone());
            port.known = Some(Evidence {
                identity,
                state,
                summary: "Summary from the host.".into(),
                unresolved,
            });
        }
        self.event(cx, Event::Updated);
    }

    fn sent(&self) -> Vec<&'static str> {
        self.port.borrow().sent.clone()
    }
}

/// The accessible name of the one proposal line.
fn line(cx: &mut VisualTestContext) -> String {
    let tree = accessible(cx);
    let tree: studio_wire::Json = tree.parse().unwrap();
    let mut found = tree["nodes"]
        .as_object()
        .unwrap()
        .values()
        .filter(|node| node["aria"]["role"] == "Status")
        .filter_map(|node| node["aria"]["label"].as_str())
        .filter(|label| label.contains("roposal"));
    let line = found.next().expect("a proposal line").to_owned();
    assert!(found.next().is_none(), "one line only");
    line
}

fn click(cx: &mut VisualTestContext, selector: &'static str) {
    cx.run_until_parked();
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

#[gpui::test]
fn a_client_without_local_tests_looks_as_it_did_before(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    desk.port.borrow_mut().supported = false;
    desk.event(cx, Event::Updated);
    let tree = accessible(cx);
    assert!(tree.contains("Host ran no tests"));
    assert!(!tree.contains("Proposal tests") && !tree.contains("Test proposal"));
    assert!(cx.debug_bounds("proposal-tests").is_none());
    click(cx, "create-branch");
    assert_eq!(desk.sent(), ["propose"]);
}

#[gpui::test]
fn one_fresh_press_on_the_exact_identity_starts_one_test(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    let identity = desk.identity();
    let tree = accessible(cx);
    let offer = line(cx);
    assert!(offer.starts_with("Proposal tests not run."));
    assert!(
        offer.contains("Only for Bun tests that need no packages, network or other programs."),
        "{offer}"
    );
    assert!(tree.contains("Host checked merge markers only"));
    assert!(!tree.contains("Host ran no tests"));

    click(cx, "test-proposal");
    let sheet = accessible(cx);
    let revision = format!("a · r{}", identity.revision);
    // What a screen reader says at the button itself.
    let button = format!("Run {COMMAND} on this exact change.");
    for words in [
        "private project",
        &revision,
        &identity.base,
        &identity.candidate,
        &identity.tree,
        COMMAND,
        &button,
        "Bun tests on this exact sealed change, not on your checkout",
        "Only Bun’s own test runner",
        "No packages are installed",
        "macOS sandbox",
        "a pass is not proof",
        "The test stops after 90 seconds.",
        "Before any test starts, Studio looks in the copy for packages that the tests clearly need.",
        "If it finds one, it skips the run and there is no result.",
        "It cannot find every such package.",
        "There is one full run.",
        "If Bun cannot load a test file and gives no reason",
        "Studio may run that file once more by itself",
        "in the same sandbox and the same 90 seconds",
        "This can turn a failure into no result, but never into a pass.",
        "Required checks stay required",
        "need a package, the network or another program",
        "They can give no result, or fail and hold the branch.",
        "A failed test counts even if a package is also missing",
        "an unclear result can hold the branch too",
    ] {
        assert!(sheet.contains(words), "missing {words:?}");
    }
    // A missing package can also end in a failure, so nothing may promise a harmless end.
    assert!(!sheet.contains("tests that need one give no result"));
    // One file can run a second time, so nothing may promise that every test runs once.
    assert!(!sheet.contains("tests once") && !sheet.contains("test once"));
    // The same gesture that opened the sheet cannot also approve it.
    click(cx, "confirm-test");
    assert!(accessible(cx).contains("Release any held keys"));
    assert!(desk.port.borrow().tested.is_empty());

    wait_to_read(cx);
    click(cx, "confirm-test");
    assert_eq!(desk.port.borrow().tested, [identity]);
    assert!(desk.page.update(cx, |p, _| p.sheet.is_none()));
    // A test is neither a proposal nor a decision, so the host heard nothing.
    assert!(desk.sent().is_empty());
}

#[gpui::test]
fn a_change_under_the_finger_never_runs(cx: &mut TestAppContext) {
    for field in ["digest", "tree"] {
        let (desk, cx) = Desk::open(cx, marker_only_review());
        click(cx, "test-proposal");
        wait_to_read(cx);
        let point = cx.debug_bounds("confirm-test").unwrap().center();
        cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
        // No Updated event between the change and the release.
        let mut row = marker_only_review();
        let length = row.row["candidate"][field].as_str().unwrap().len();
        row.row.get_mut("candidate").unwrap()[field] = "e".repeat(length).into();
        desk.port.borrow_mut().model = recap_model(row);
        cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        assert!(desk.port.borrow().tested.is_empty(), "{field}");
        assert!(accessible(cx).contains("This proposal changed."));
    }
}

#[gpui::test]
fn leaving_the_window_closes_the_confirmation(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    click(cx, "test-proposal");
    assert!(desk.page.update(cx, |p, _| p.sheet.is_some()));
    cx.simulate_visibility_change(gpui::WindowVisibility::Hidden);
    cx.run_until_parked();
    assert!(desk.page.update(cx, |p, _| p.sheet.is_none()));
    assert!(desk.port.borrow().tested.is_empty());
}

#[gpui::test]
fn evidence_with_any_other_identity_neither_shows_nor_holds(cx: &mut TestAppContext) {
    /// The name of one field and an edit of only that field.
    type Change = (&'static str, fn(&mut Identity));
    let changes: [Change; 6] = [
        ("repo", |i| i.repo = "another".into()),
        ("task", |i| i.task = "b".into()),
        ("revision", |i| i.revision += 1),
        ("base", |i| i.base = "e".repeat(40)),
        ("candidate", |i| i.candidate = "e".repeat(64)),
        ("tree", |i| i.tree = "e".repeat(40)),
    ];
    let (desk, cx) = Desk::open(cx, marker_only_review());
    for (field, change) in changes {
        for state in [State::Passed, State::Failed] {
            let mut other = desk.identity();
            change(&mut other);
            desk.say(cx, other, state, true);
            assert!(line(cx).starts_with("Proposal tests not run."), "{field}");
            assert!(!accessible(cx).contains("Summary from the host"), "{field}");
            desk.page.update(cx, |p, _| {
                let port = p.port.borrow();
                assert!(!p.proposal_holds(port.model.task("a").unwrap()), "{field}");
            });
        }
    }
    click(cx, "create-branch");
    assert_eq!(desk.sent(), ["propose"]);
}

#[gpui::test]
fn only_an_ended_harmless_result_lets_a_branch_follow(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    for (state, unresolved, says) in [
        (State::Running, false, "Testing this proposal"),
        (State::Stopping, false, "Stopping the proposal test"),
        (State::Failed, false, "Proposal tests failed"),
        (State::Interrupted, false, "Proposal test interrupted"),
        (State::Unreadable, false, "Proposal test result unreadable"),
        // A later run that did not pass leaves the earlier failure in force.
        (State::Unavailable, true, "An earlier result is unresolved"),
        (State::Stopped, true, "An earlier result is unresolved"),
    ] {
        desk.say(cx, desk.identity(), state, unresolved);
        let line = line(cx);
        assert!(
            line.contains(says) && line.contains("Branch creation"),
            "{line}"
        );
        click(cx, "create-branch");
        assert!(desk.sent().is_empty(), "{state:?}");
    }
    for state in [State::Unavailable, State::Stopped, State::Passed] {
        desk.page.update(cx, |p, _| p.requests.clear());
        desk.say(cx, desk.identity(), state, false);
        assert!(!line(cx).contains("on hold"), "{state:?}");
        let before = desk.sent().len();
        click(cx, "create-branch");
        assert_eq!(desk.sent().len(), before + 1, "{state:?}");
    }
}

#[gpui::test]
fn a_failure_closes_an_open_branch_decision(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, task("a", "deciding"));
    desk.say(cx, desk.identity(), State::Passed, false);
    click(cx, "review-decision");
    let sheet = accessible(cx);
    assert!(sheet.contains("Create local branch"));
    assert!(sheet.contains("Proposal tests passed. Summary from the host"));
    wait_to_read(cx);
    desk.say(cx, desk.identity(), State::Failed, false);
    assert!(desk.page.update(cx, |p, _| p.sheet.is_none()));
    assert!(desk.sent().is_empty());

    desk.say(cx, desk.identity(), State::Passed, false);
    click(cx, "review-decision");
    wait_to_read(cx);
    click(cx, "confirm-local");
    assert_eq!(desk.sent(), ["press"]);
}

const NO_PASS: &str = "This approval does not rest on a passing proposal test.";
/// `REASONS.listed` in `host/src/proposal-test.ts`. Studio ended the run before any project code.
const SKIPPED: &str = "The tests import a package that package.json lists. Studio never installs packages, so nothing was run. Use your project's own tests for this change.";

/// What the open branch confirmation says about proposal tests, and the description of its button.
fn asked(cx: &mut VisualTestContext) -> (String, String) {
    let tree: studio_wire::Json = accessible(cx).parse().unwrap();
    let nodes = tree["nodes"].as_object().unwrap();
    let labels = nodes
        .values()
        .filter_map(|node| node["aria"]["label"].as_str());
    let found: Vec<_> = labels.filter(|l| l.starts_with("Proposal test")).collect();
    assert_eq!(found.len(), 1, "{found:?}");
    let button = nodes
        .values()
        .find(|node| {
            node["aria"]["role"] == "Button" && node["aria"]["label"] == "Create local branch"
        })
        .expect("the button that approves");
    let says = button["aria"]["description"].as_str().unwrap();
    (found[0].to_owned(), says.to_owned())
}

fn close_sheet(desk: &Desk, cx: &mut VisualTestContext) {
    desk.page.update_in(cx, |p, w, cx| p.show(None, w, cx));
    cx.run_until_parked();
}

/// A change with an open decision that the host checked for merge markers alone.
fn marker_only_decision() -> Row {
    let mut row = marker_only_review();
    row.row.insert("phase".into(), "deciding".into());
    let decision = task("a", "deciding").row["decision"].clone();
    row.row.insert("decision".into(), decision);
    row
}

#[gpui::test]
fn an_approval_without_a_pass_says_so_and_why_at_the_sheet_and_the_button(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_decision());
    for (state, summary, title) in [
        (
            None,
            "Studio has no record of a proposal test of this exact change.",
            "Proposal tests not run.",
        ),
        (
            Some(State::Unavailable),
            SKIPPED,
            "Proposal tests gave no result.",
        ),
        // These runs may have started project code, so nothing here may say that no test ran.
        (
            Some(State::Unavailable),
            "The test ran out of time.",
            "Proposal tests gave no result.",
        ),
        (
            Some(State::Unavailable),
            "The test helper gave no answer that Studio accepts.",
            "Proposal tests gave no result.",
        ),
        (
            Some(State::Stopped),
            "You stopped this test.",
            "Proposal tests stopped.",
        ),
    ] {
        if let Some(state) = state {
            desk.say(cx, desk.identity(), state, false);
            desk.port.borrow_mut().known.as_mut().unwrap().summary = summary.into();
            desk.event(cx, Event::Updated);
        }
        click(cx, "review-decision");
        let (sheet, button) = asked(cx);
        assert_eq!(sheet, format!("{title} {NO_PASS} {summary}"));
        assert!(
            button.ends_with(&format!(" on the host. {title} {NO_PASS}")),
            "{button}"
        );
        if state.is_some() && summary != SKIPPED {
            for claim in ["not run", "nothing was run", "no test ran"] {
                assert!(!sheet.contains(claim), "{summary}: {claim}");
            }
        }
        // All of it stands above the button, also in a narrow window.
        for width in [390., 1110.] {
            cx.simulate_resize(gpui::size(px(width), px(1200.)));
            accessible(cx);
            let tests = cx.debug_bounds("branch-tests").unwrap();
            let approve = cx.debug_bounds("confirm-local").unwrap();
            assert!(tests.left() >= px(0.) && tests.right() <= px(width));
            assert!(tests.top() >= px(0.) && tests.bottom() <= approve.top());
        }
        close_sheet(&desk, cx);
    }

    // A pass says only what it is.
    desk.say(cx, desk.identity(), State::Passed, false);
    click(cx, "review-decision");
    let (sheet, button) = asked(cx);
    assert_eq!(sheet, "Proposal tests passed. Summary from the host.");
    assert!(button.ends_with(" on the host. Proposal tests passed."));
    assert!(!accessible(cx).contains(NO_PASS));
    close_sheet(&desk, cx);

    // The words add no step. Proposal tests are optional, so one fresh press still approves.
    desk.say(cx, desk.identity(), State::Unavailable, false);
    assert!(desk.sent().is_empty());
    click(cx, "review-decision");
    wait_to_read(cx);
    click(cx, "confirm-local");
    assert_eq!(desk.sent(), ["press"]);
}

#[gpui::test]
fn a_result_that_holds_the_branch_leaves_no_confirmation_to_approve(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_decision());
    for (state, unresolved) in [
        (State::Running, false),
        (State::Stopping, false),
        (State::Interrupted, false),
        (State::Unreadable, false),
        (State::Failed, false),
        (State::Unavailable, true),
        (State::Stopped, true),
    ] {
        desk.say(cx, desk.identity(), State::Passed, false);
        click(cx, "review-decision");
        assert!(sheet_open(&desk, cx), "{state:?}");
        wait_to_read(cx);
        desk.say(cx, desk.identity(), state, unresolved);
        assert!(!sheet_open(&desk, cx), "{state:?}");
        click(cx, "review-decision");
        assert!(!sheet_open(&desk, cx), "{state:?}");
    }
    assert!(desk.sent().is_empty());
}

#[gpui::test]
fn a_client_that_cannot_know_claims_neither_a_pass_nor_that_nothing_ran(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_decision());
    // The page in a paired browser, which has neither a runner nor a record.
    desk.port.borrow_mut().supported = false;
    desk.event(cx, Event::Updated);
    click(cx, "review-decision");
    let unseen = "Proposal test result unknown. This window does not know whether proposal tests ran on this change or passed.";
    let (sheet, button) = asked(cx);
    assert_eq!(
        sheet,
        format!(
            "{unseen} Proposal test results stay on the host’s computer. If one of them holds this change, the host creates no branch. A created branch does not mean that tests passed."
        )
    );
    assert!(button.ends_with(&format!(" on the host. {unseen}")));
    let tree = accessible(cx);
    assert!(tree.contains("Merge marker check only · Host ran no tests"));
    for claim in ["Proposal tests not run", "Proposal tests passed", NO_PASS] {
        assert!(!tree.contains(claim), "{claim}");
    }
    close_sheet(&desk, cx);

    // An app that joined a host runs no tests either, but it shows a record that it has.
    desk.say(cx, desk.identity(), State::Unavailable, false);
    click(cx, "review-decision");
    let (sheet, _) = asked(cx);
    assert_eq!(
        sheet,
        format!("Proposal tests gave no result. {NO_PASS} Summary from the host.")
    );
    wait_to_read(cx);
    click(cx, "confirm-local");
    assert_eq!(desk.sent(), ["press"]);
}

#[gpui::test]
fn a_follow_up_starts_without_the_evidence_of_the_earlier_change(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    let first = desk.identity();
    desk.say(cx, first.clone(), State::Failed, false);
    assert!(line(cx).starts_with("Proposal tests failed"));

    let mut row = marker_only_review();
    row.row.insert("revision".into(), 2.into());
    row.row.insert("updated".into(), 2.into());
    row.row.get_mut("candidate").unwrap()["digest"] = "d".repeat(64).into();
    row.row.get_mut("candidate").unwrap()["tree"] = "d".repeat(40).into();
    desk.port.borrow_mut().model = recap_model(row);
    desk.event(cx, Event::Updated);
    assert_ne!(desk.identity(), first);
    assert!(line(cx).starts_with("Proposal tests not run."));
    click(cx, "create-branch");
    assert_eq!(desk.sent(), ["propose"]);
}

#[gpui::test]
fn a_test_needs_a_live_person_a_loaded_change_and_an_idle_runner(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    let denied = |cx: &mut VisualTestContext, why: &str| {
        assert!(line(cx).contains(why), "{why}: {}", line(cx));
        click(cx, "test-proposal");
        assert!(desk.page.update(cx, |p, _| p.sheet.is_none()), "{why}");
        assert!(desk.port.borrow().tested.is_empty(), "{why}");
    };
    let mut other = desk.identity();
    other.task = "b".into();
    desk.port.borrow_mut().active = Some(other);
    desk.event(cx, Event::Updated);
    denied(cx, "Another proposal is being tested.");
    desk.port.borrow_mut().active = None;

    let diff = desk.page.update(cx, |p, _| p.diff.take());
    desk.page.update(cx, |_, cx| cx.notify());
    denied(cx, "Load the change before you test it.");
    desk.page.update(cx, |p, _| p.diff = diff);

    desk.port.borrow_mut().model.disconnect();
    desk.event(cx, Event::Updated);
    denied(cx, "Reconnect to test this proposal.");
}

#[gpui::test]
fn a_refused_repository_or_change_never_reaches_the_runner(cx: &mut TestAppContext) {
    // Names only. No code of the refused project is part of this test.
    let (desk, cx) = Desk::open(cx, marker_only_review());
    desk.page.update(cx, |p, _| {
        let digest = p.diff.as_ref().unwrap().digest.clone();
        let text = "diff --git a/list.txt b/list.txt\n@@ -0,0 +1 @@\n+@elizaos\n";
        p.diff = Some(Diff::new(digest, text.into()));
    });
    click(cx, "test-proposal");
    assert!(accessible(cx).contains(crate::proposal::REFUSED));
    assert!(desk.page.update(cx, |p, _| p.sheet.is_none()));

    let mut row = marker_only_review();
    row.row.get_mut("plan").unwrap()["repo"] = "eliza-sample".into();
    desk.port.borrow_mut().model = recap_model(row);
    desk.event(cx, Event::Updated);
    assert!(line(cx).contains(crate::proposal::REFUSED));
    click(cx, "test-proposal");
    assert!(desk.page.update(cx, |p, _| p.sheet.is_none()));
    assert!(desk.port.borrow().tested.is_empty());
}

#[gpui::test]
fn evidence_shows_the_result_beside_the_host_checks_and_can_stop_a_run(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    desk.page
        .update_in(cx, |p, w, cx| p.inspect(workspace::View::Evidence, w, cx));
    assert!(line(cx).starts_with("Proposal tests not run."));
    assert!(cx.debug_bounds("test-proposal").is_some());

    desk.say(cx, desk.identity(), State::Running, false);
    assert!(cx.debug_bounds("test-proposal").is_none());
    click(cx, "stop-proposal-test");
    assert_eq!(desk.port.borrow().stopped, [desk.identity()]);

    desk.say(cx, desk.identity(), State::Passed, false);
    assert!(line(cx).starts_with("Proposal tests passed. Summary from the host"));
    let tree = accessible(cx);
    assert!(tree.contains(COMMAND) && tree.contains("Merge marker check only"));
    assert!(!tree.contains("Host ran no tests"));
}

#[gpui::test]
fn spoken_status_names_the_test_and_never_says_its_summary(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    let words = |cx: &mut VisualTestContext| {
        desk.page.update(cx, |p, _| {
            let port = p.port.borrow();
            p.status_words(&port.model)
        })
    };
    let host = "This task needs review. No new merge markers. The host ran no tests.";
    assert_eq!(words(cx), host);
    for (state, unresolved, says, held) in [
        (
            State::Running,
            false,
            "A proposal test is running on this Mac.",
            true,
        ),
        (
            State::Stopping,
            false,
            "The proposal test is stopping.",
            true,
        ),
        (
            State::Passed,
            false,
            "Proposal tests passed on this Mac.",
            false,
        ),
        (
            State::Failed,
            false,
            "Proposal tests failed on this Mac.",
            true,
        ),
        (
            State::Unavailable,
            false,
            "Proposal tests gave no result.",
            false,
        ),
        (
            State::Unavailable,
            true,
            "Proposal tests gave no result.",
            true,
        ),
        (
            State::Stopped,
            false,
            "The proposal test was stopped.",
            false,
        ),
        (State::Stopped, true, "The proposal test was stopped.", true),
        (
            State::Interrupted,
            false,
            "The proposal test was interrupted.",
            true,
        ),
        (
            State::Unreadable,
            false,
            "The proposal test result is unreadable.",
            true,
        ),
    ] {
        desk.say(cx, desk.identity(), state, unresolved);
        let hold = if held {
            " Branch creation is on hold."
        } else {
            ""
        };
        assert_eq!(words(cx), format!("{host} {says}{hold}"));
    }
    // A test of any other change is no part of this status.
    let mut other = desk.identity();
    other.tree = "e".repeat(40);
    desk.say(cx, other, State::Failed, false);
    assert_eq!(words(cx), host);
}

#[gpui::test]
fn the_proposal_line_and_the_branch_action_fit_a_narrow_window(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    // First the hint about what these tests can do, then the longer words of a hold.
    for failed in [false, true] {
        if failed {
            desk.say(cx, desk.identity(), State::Failed, false);
        }
        for width in [1280., 390.] {
            cx.simulate_resize(gpui::size(px(width), px(544.)));
            accessible(cx);
            let line = cx.debug_bounds("proposal-tests").unwrap();
            let test = cx.debug_bounds("test-proposal").unwrap();
            let branch = cx.debug_bounds("create-branch").unwrap();
            for bounds in [line, test, branch] {
                assert!(bounds.left() >= px(0.) && bounds.right() <= px(width));
                assert!(bounds.bottom() <= px(544.));
            }
            assert!(line.right() <= test.left() || line.bottom() <= test.top());
            assert!(line.bottom() <= branch.top());
        }
    }
}

#[gpui::test]
fn the_test_can_be_confirmed_below_its_limits_in_a_small_window(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, marker_only_review());
    for (index, width) in [1280., 390.].into_iter().enumerate() {
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        accessible(cx);
        click(cx, "test-proposal");
        assert!(sheet_open(&desk, cx), "{width}");
        wait_to_read(cx);
        desk.page.update(cx, |p, _| p.dialog.scroll_to_bottom());
        let sheet = accessible(cx);
        assert!(sheet.contains("run that file once more"), "{width}");
        assert!(sheet.contains("it skips the run"), "{width}");
        let bounds = cx.debug_bounds("confirm-test").unwrap();
        assert!(
            bounds.left() >= px(0.) && bounds.right() <= px(width),
            "{width}"
        );
        assert!(
            bounds.top() >= px(0.) && bounds.bottom() <= px(544.),
            "{width}"
        );
        click(cx, "confirm-test");
        assert!(!sheet_open(&desk, cx), "{width}");
        assert_eq!(desk.port.borrow().tested.len(), index + 1, "{width}");
    }
    assert!(desk.sent().is_empty());
}

/// What was on the clipboard before anyone asked Studio for a patch.
const KEPT: &str = "text of another app";

/// The digest of the change belongs to the text that these tests load, as the host seals it.
fn sealed(mut row: Row) -> Row {
    let digest = crate::working_set::port::digest(RECAP_DIFF);
    row.row.get_mut("candidate").unwrap()["diff"] = digest.into();
    row
}

fn sealed_review() -> Model {
    recap_model(sealed(marker_only_review()))
}

/// Evidence of a change that its failed test holds.
fn held(cx: &mut TestAppContext, model: Model) -> (Desk, &mut VisualTestContext) {
    let (desk, cx) = Desk::with(cx, model);
    cx.write_to_clipboard(gpui::ClipboardItem::new_string(KEPT.into()));
    desk.say(cx, desk.identity(), State::Failed, false);
    look(&desk, cx, workspace::View::Evidence);
    (desk, cx)
}

fn look(desk: &Desk, cx: &mut VisualTestContext, view: workspace::View) {
    desk.page.update_in(cx, |p, w, cx| p.inspect(view, w, cx));
    cx.run_until_parked();
}

fn clipboard(cx: &mut VisualTestContext) -> String {
    cx.read_from_clipboard()
        .and_then(|item| item.text())
        .unwrap()
}

const CLOUD: &str = "'/private host/preview' 'a' '1'";

#[gpui::test]
fn cloud_coordination_is_a_live_host_label_and_never_a_proposal_test(cx: &mut TestAppContext) {
    let at = |location| recap_at(marker_only_review(), location);
    let (desk, cx) = Desk::with(cx, at("This Mac"));
    cx.write_to_clipboard(gpui::ClipboardItem::new_string(KEPT.into()));
    let before = accessible(cx);
    assert!(before.contains("This Mac") && !before.contains("Cloud flows"));
    let evidence = line(cx);

    desk.port.borrow_mut().model = at("This Mac · Cloud flows");
    desk.event(cx, Event::Updated);
    let place = cx.debug_bounds("host-coordination").unwrap();
    assert!(place.size.height <= px(36.) && place.right() <= px(236.));
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    cx.run_until_parked();
    assert!(cx.debug_bounds("host-coordination").is_none());
    for selector in ["task-coordination", "request-details"] {
        let bounds = cx.debug_bounds(selector).unwrap();
        assert!(bounds.left() >= px(0.) && bounds.right() <= px(390.));
    }
    click(cx, "request-details");
    assert!(cx.debug_bounds("request-hints").is_some());
    let shown = accessible(cx);
    for words in [
        "This Mac · Cloud flows",
        "Smithers Cloud picks the next jobs from the Mac’s queue",
        "A Cloud flow must start before each attempt, check or review and confirm its result",
        "The Mac runs agent clients and Git and enforces approvals and stops",
        "anonymous queue data, job types and hashes",
        "never source code or client credentials",
        "Cloud proposal tests need separate upload approval",
    ] {
        assert!(shown.contains(words), "{words}");
    }
    look(&desk, cx, workspace::View::Evidence);
    assert!(cx.debug_bounds("copy-cloud-flow").is_none());
    assert_eq!(line(cx), evidence);
    look(&desk, cx, workspace::View::Thread);

    desk.port.borrow_mut().model.disconnect();
    desk.event(cx, Event::Updated);
    assert!(!accessible(cx).contains("Cloud flows"));
    for location in ["This Mac · Cloud flows ", "Cloud flows", "This Mac", CLOUD] {
        desk.port.borrow_mut().model = at(location);
        desk.event(cx, Event::Updated);
        assert!(cx.debug_bounds("task-coordination").is_none(), "{location}");
        let shown = accessible(cx);
        assert!(!shown.contains("Cloud flows") && !shown.contains("Smithers Cloud picks"));
    }
    assert_eq!(clipboard(cx), KEPT);
    assert!(desk.sent().is_empty());
    assert!(desk.port.borrow().tested.is_empty() && desk.port.borrow().stopped.is_empty());
}

#[gpui::test]
fn cloud_paused_explains_both_reasons_to_retry_while_connected(cx: &mut TestAppContext) {
    let at = |location| recap_at(marker_only_review(), location);
    let (desk, cx) = Desk::with(cx, at("This Mac · Cloud flows"));
    let evidence = line(cx);
    cx.write_to_clipboard(gpui::ClipboardItem::new_string(KEPT.into()));
    desk.port.borrow_mut().model = at("This Mac · Cloud paused");
    desk.event(cx, Event::Updated);
    let shown = accessible(cx);
    assert!(shown.contains("Connected") && shown.contains("This Mac · Cloud paused"));
    assert!(!shown.contains("Cloud flows"));
    let place = cx.debug_bounds("host-coordination").unwrap();
    assert!(place.size.height <= px(36.) && place.right() <= px(236.));
    let full = cx.debug_bounds("task-coordination").unwrap();

    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    cx.run_until_parked();
    let narrow = cx.debug_bounds("task-coordination").unwrap();
    assert_eq!(narrow.size, full.size);
    assert!(narrow.left() >= px(0.) && narrow.right() <= px(390.));
    click(cx, "request-details");
    let shown = accessible(cx);
    for words in [
        "This Mac · Cloud paused",
        "Work is waiting for Smithers Cloud to schedule a job or confirm a saved result",
        "In the terminal running Studio, type RETRY and press Return",
        "This can start queued jobs without repeating finished work",
        "“Stop work” cancels the job and discards any pending result",
        "Cloud proposal tests need separate upload approval",
    ] {
        assert!(shown.contains(words), "{words}");
    }
    assert!(!shown.contains("A result for this repository is saved"));
    assert!(cx.debug_bounds("copy-cloud-flow").is_none());
    assert_eq!(line(cx), evidence);

    desk.port.borrow_mut().model.disconnect();
    desk.event(cx, Event::Updated);
    let offline = accessible(cx);
    assert!(offline.contains("Offline") && !offline.contains("Cloud paused"));
    assert!(!offline.contains("type RETRY"));
    for location in [
        "This Mac · Cloud paused ",
        "Cloud paused",
        "This Mac · Cloud flows",
    ] {
        desk.port.borrow_mut().model = at(location);
        desk.event(cx, Event::Updated);
        let shown = accessible(cx);
        assert!(!shown.contains("Cloud paused") && !shown.contains("type RETRY"));
        assert_eq!(
            shown.contains("This Mac · Cloud flows"),
            location == "This Mac · Cloud flows"
        );
    }
    assert_eq!(clipboard(cx), KEPT);
    assert!(desk.sent().is_empty());
    assert!(desk.port.borrow().tested.is_empty() && desk.port.borrow().stopped.is_empty());
}

#[gpui::test]
fn copying_a_cloud_flow_preserves_local_evidence_and_submits_nothing(cx: &mut TestAppContext) {
    let (desk, cx) = held(cx, sealed_review());
    assert!(cx.debug_bounds("copy-cloud-flow").is_none());
    desk.port.borrow_mut().cloud = Some(CLOUD);
    desk.event(cx, Event::Updated);
    let before = accessible(cx);
    for words in [
        "Test proposal locally again",
        "Copy Cloud flow command",
        "Copying sends nothing",
        "Paste in Terminal",
        "sandbox and files",
        "confirm the upload and compute use",
    ] {
        assert!(before.contains(words), "{words}");
    }
    assert!(!before.contains(CLOUD) && !before.contains("Command copied"));
    assert_eq!(clipboard(cx), KEPT);
    let evidence = line(cx);
    click(cx, "copy-cloud-flow");
    assert_eq!(clipboard(cx), CLOUD);
    assert!(accessible(cx).contains("Command copied"));
    assert!(!sheet_open(&desk, cx));
    assert_eq!(line(cx), evidence);
    assert!(cx.debug_bounds("copy-patch").is_some());
    assert!(desk.sent().is_empty());
    assert!(desk.port.borrow().tested.is_empty() && desk.port.borrow().stopped.is_empty());

    look(&desk, cx, workspace::View::Thread);
    assert!(cx.debug_bounds("copy-cloud-flow").is_none());
    look(&desk, cx, workspace::View::Evidence);
    assert!(!accessible(cx).contains("Command copied"));
}

#[gpui::test]
fn cloud_copy_rechecks_the_live_offer_even_before_an_update(cx: &mut TestAppContext) {
    for change in [
        "repo",
        "task",
        "revision",
        "base",
        "digest",
        "tree",
        "diff",
        "phase",
        "offline",
        "frame",
        "withdrawn",
        "command",
        "redrawn",
    ] {
        let (desk, cx) = Desk::open(cx, marker_only_review());
        desk.port.borrow_mut().cloud = Some(CLOUD);
        look(&desk, cx, workspace::View::Evidence);
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(KEPT.into()));
        let point = cx.debug_bounds("copy-cloud-flow").unwrap().center();
        cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
        let mut row = marker_only_review();
        match change {
            "repo" => row.row.get_mut("plan").unwrap()["repo"] = "another".into(),
            "task" => {
                row.id = "b".into();
                row.row.insert("id".into(), "b".into());
            }
            "revision" => {
                row.row.insert("revision".into(), 2.into());
                row.row.insert("updated".into(), 2.into());
            }
            "base" => row.row.get_mut("plan").unwrap()["base"] = "e".repeat(40).into(),
            "digest" | "tree" | "diff" => {
                let length = row.row["candidate"][change].as_str().unwrap().len();
                row.row.get_mut("candidate").unwrap()[change] = "e".repeat(length).into();
            }
            "phase" => {
                row.row.insert("phase".into(), "applying".into());
            }
            "redrawn" => row.row.get_mut("candidate").unwrap()["tree"] = "e".repeat(40).into(),
            "command" => desk.port.borrow_mut().cloud = Some("another preview"),
            "withdrawn" => desk.port.borrow_mut().cloud = None,
            "offline" | "frame" => {}
            _ => unreachable!(),
        }
        let mut model = recap_model(row);
        if change == "offline" {
            model.disconnect();
        } else if change == "frame" {
            // The same rows can remain visible after a reconnect with a different door.
            model
                .apply(HostFrame::Welcome {
                    proto: Proto,
                    door: Door::Frame,
                    epoch: "e1".into(),
                    capabilities: vec![],
                })
                .unwrap();
            model
                .apply(HostFrame::Delta {
                    epoch: "e1".into(),
                    from: "c1".into(),
                    to: "c2".into(),
                    changes: vec![],
                })
                .unwrap();
            assert!(model.is_live());
        }
        desk.port.borrow_mut().model = model;
        if change == "redrawn" {
            desk.event(cx, Event::Updated);
            assert!(cx.debug_bounds("copy-cloud-flow").unwrap().contains(&point));
        }
        cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        assert_eq!(clipboard(cx), KEPT, "{change}");
        assert!(!accessible(cx).contains("Command copied"), "{change}");
        if matches!(change, "phase" | "offline" | "frame" | "withdrawn" | "diff") {
            assert!(cx.debug_bounds("copy-cloud-flow").is_none(), "{change}");
        }
        assert!(desk.sent().is_empty() && desk.port.borrow().tested.is_empty());
    }
}

#[gpui::test]
fn a_cloud_flow_needs_no_local_runner_and_fits_a_narrow_window(cx: &mut TestAppContext) {
    let (desk, cx) = Desk::open(cx, task("a", "deciding"));
    desk.port.borrow_mut().supported = false;
    desk.port.borrow_mut().cloud = Some(CLOUD);
    cx.simulate_resize(gpui::size(px(390.), px(544.)));
    look(&desk, cx, workspace::View::Evidence);
    assert!(cx.debug_bounds("test-proposal").is_none());
    press(cx, "tab");
    cx.run_until_parked();
    let bounds = cx.debug_bounds("copy-cloud-flow").unwrap();
    assert!(bounds.left() >= px(0.) && bounds.right() <= px(390.));
    assert!(bounds.top() >= px(0.) && bounds.bottom() <= px(544.));
    press(cx, "enter");
    cx.run_until_parked();
    assert_eq!(clipboard(cx), CLOUD);
    assert!(accessible(cx).contains("Command copied"));
    assert_eq!(cx.debug_bounds("copy-cloud-flow").unwrap(), bounds);
    assert!(desk.sent().is_empty() && desk.port.borrow().tested.is_empty());
}

fn sheet_open(desk: &Desk, cx: &mut VisualTestContext) -> bool {
    desk.page.update(cx, |p, _| p.sheet.is_some())
}

fn copy(cx: &mut VisualTestContext) {
    click(cx, "copy-patch");
    wait_to_read(cx);
    click(cx, "confirm-copy");
}

#[gpui::test]
fn a_held_patch_is_copied_whole_by_one_deliberate_press_and_frees_nothing(cx: &mut TestAppContext) {
    let (desk, cx) = held(cx, sealed_review());
    let identity = desk.identity();
    click(cx, "copy-patch");
    let sheet = accessible(cx);
    let revision = format!("a · r{}", identity.revision);
    let digest = crate::working_set::port::digest(RECAP_DIFF);
    let size = format!("2 files · 3 added · 1 removed · {} bytes", RECAP_DIFF.len());
    for words in [
        "private project",
        &revision,
        &identity.base,
        &identity.candidate,
        &identity.tree,
        &digest,
        &size,
        "Proposal tests failed. Summary from the host. Branch creation is on hold until this proposal passes.",
        "This creates no branch and approves nothing.",
        "it can hold private code or secrets",
        "share it with your other devices",
        "Studio has not checked whether Git can apply it.",
    ] {
        assert!(sheet.contains(words), "missing {words:?}");
    }
    // The sheet names no file of the patch and shows no line of it.
    for private in ["private.ts", "rate 500", "private contents"] {
        assert!(!sheet.contains(private), "{private}");
    }
    // The gesture that opened the sheet cannot also copy.
    click(cx, "confirm-copy");
    assert!(accessible(cx).contains("Release any held keys"));
    assert_eq!(clipboard(cx), KEPT);

    wait_to_read(cx);
    click(cx, "confirm-copy");
    assert_eq!(clipboard(cx), RECAP_DIFF);
    let done = accessible(cx);
    let copied = format!("The clipboard has the whole patch of {revision}.");
    for words in [
        "Patch copied",
        &copied,
        "No branch was created and nothing was approved.",
    ] {
        assert!(done.contains(words), "missing {words:?}");
    }
    assert!(cx.debug_bounds("confirm-copy").is_none());

    // A copy is no pass. The line and the branch stay as they were.
    click(cx, "patch-done");
    assert!(!sheet_open(&desk, cx));
    assert!(line(cx).contains("Branch creation is on hold"));
    look(&desk, cx, workspace::View::Thread);
    click(cx, "create-branch");
    assert!(desk.sent().is_empty());
    assert!(desk.port.borrow().tested.is_empty());
}

#[gpui::test]
fn only_evidence_of_an_ended_hold_offers_the_patch(cx: &mut TestAppContext) {
    let (desk, cx) = held(cx, sealed_review());
    let offered = |cx: &mut VisualTestContext| {
        accessible(cx);
        cx.debug_bounds("copy-patch").is_some()
    };
    for (state, unresolved, offer) in [
        (State::Failed, false, true),
        (State::Unreadable, false, true),
        (State::Unavailable, true, true),
        (State::Stopped, true, true),
        (State::Interrupted, true, true),
        // The next run frees these, or nothing holds them.
        (State::Interrupted, false, false),
        (State::Unavailable, false, false),
        (State::Stopped, false, false),
        (State::Passed, false, false),
        // Nobody knows the result yet.
        (State::Running, true, false),
        (State::Stopping, true, false),
    ] {
        desk.say(cx, desk.identity(), state, unresolved);
        assert_eq!(offered(cx), offer, "{state:?} {unresolved}");
    }
    // An app that joined a host can test nothing, but its record still holds the branch.
    desk.port.borrow_mut().supported = false;
    desk.say(cx, desk.identity(), State::Failed, false);
    assert!(offered(cx) && cx.debug_bounds("test-proposal").is_none());

    let mut other = desk.identity();
    other.tree = "e".repeat(40);
    desk.say(cx, other, State::Failed, false);
    assert!(!offered(cx));

    // The branch bar keeps its one action.
    desk.say(cx, desk.identity(), State::Failed, false);
    look(&desk, cx, workspace::View::Thread);
    assert!(!offered(cx));
    assert_eq!(clipboard(cx), KEPT);
}

#[gpui::test]
fn a_changed_proposal_or_result_never_reaches_the_clipboard(cx: &mut TestAppContext) {
    for change in ["digest", "tree", "diff", "result"] {
        let (desk, cx) = held(cx, sealed_review());
        click(cx, "copy-patch");
        wait_to_read(cx);
        let point = cx.debug_bounds("confirm-copy").unwrap().center();
        cx.simulate_mouse_down(point, gpui::MouseButton::Left, Default::default());
        // No Updated event between the change and the release.
        if change == "result" {
            let mut port = desk.port.borrow_mut();
            port.known.as_mut().unwrap().state = State::Passed;
        } else {
            let mut row = sealed(marker_only_review());
            let length = row.row["candidate"][change].as_str().unwrap().len();
            row.row.get_mut("candidate").unwrap()[change] = "e".repeat(length).into();
            desk.port.borrow_mut().model = recap_model(row);
        }
        cx.simulate_mouse_up(point, gpui::MouseButton::Left, Default::default());
        cx.run_until_parked();
        assert_eq!(clipboard(cx), KEPT, "{change}");
        assert!(!sheet_open(&desk, cx), "{change}");
        assert!(accessible(cx).contains("This proposal or its test result changed."));
    }

    let (desk, cx) = held(cx, sealed_review());
    click(cx, "copy-patch");
    desk.say(cx, desk.identity(), State::Running, true);
    assert!(!sheet_open(&desk, cx));
    assert_eq!(clipboard(cx), KEPT);

    // A copy that was current when the person made it is named once it is not.
    desk.say(cx, desk.identity(), State::Failed, false);
    copy(cx);
    assert_eq!(clipboard(cx), RECAP_DIFF);
    desk.say(cx, desk.identity(), State::Passed, false);
    assert!(!sheet_open(&desk, cx));
    assert!(accessible(cx).contains("This proposal changed after you copied its patch."));
}

#[gpui::test]
fn a_missing_or_truncated_patch_is_never_copied(cx: &mut TestAppContext) {
    let (desk, cx) = held(cx, sealed_review());
    let digest = crate::working_set::port::digest(RECAP_DIFF);
    let load = |cx: &mut VisualTestContext, result: Result<String, String>| {
        desk.page.update(cx, |p, _| {
            p.diff = None;
            p.load_diff(digest.clone());
        });
        desk.event(cx, Event::Text { ticket: 1, result });
    };
    load(cx, Err("This text arrived damaged.".into()));
    assert!(accessible(cx).contains("Load the change before you copy its patch."));
    click(cx, "copy-patch");
    assert!(!sheet_open(&desk, cx));

    // A broken port hands over the first part of the text under the digest of the whole.
    for end in [0, RECAP_DIFF.len() / 2, RECAP_DIFF.len() - 1] {
        load(cx, Ok(RECAP_DIFF[..end].to_owned()));
        click(cx, "copy-patch");
        assert!(accessible(cx).contains("did not load completely"), "{end}");
        assert!(!sheet_open(&desk, cx), "{end}");
        assert!(desk.page.update(cx, |p, _| p.diff.is_none()), "{end}");
    }

    // The text is checked at the press too.
    load(cx, Ok(RECAP_DIFF.to_owned()));
    click(cx, "copy-patch");
    assert!(sheet_open(&desk, cx));
    wait_to_read(cx);
    desk.page.update(cx, |p, _| {
        p.diff = Some(Diff::new(digest.clone(), RECAP_DIFF[..40].into()));
    });
    click(cx, "confirm-copy");
    assert!(!sheet_open(&desk, cx));
    assert!(accessible(cx).contains("did not load completely"));
    assert_eq!(clipboard(cx), KEPT);

    // The conversation can load it again, and then the whole patch is there.
    look(&desk, cx, workspace::View::Thread);
    let tree: studio_wire::Json = accessible(cx).parse().unwrap();
    let mut nodes = tree["nodes"].as_object().unwrap().values();
    assert!(nodes.any(|node| node["aria"]["label"] == "Load change"));
    load(cx, Ok(RECAP_DIFF.to_owned()));
    look(&desk, cx, workspace::View::Evidence);
    copy(cx);
    assert_eq!(clipboard(cx), RECAP_DIFF);
    assert!(desk.sent().is_empty());
}

#[gpui::test]
fn a_copy_needs_a_live_person_in_this_window(cx: &mut TestAppContext) {
    {
        let (desk, cx) = held(cx, sealed_review());
        desk.port.borrow_mut().model.disconnect();
        desk.event(cx, Event::Updated);
        assert!(accessible(cx).contains("Reconnect to copy this patch."));
        click(cx, "copy-patch");
        assert!(!sheet_open(&desk, cx));
        assert_eq!(clipboard(cx), KEPT);
    }
    let (desk, cx) = held(cx, sealed_review());
    click(cx, "copy-patch");
    wait_to_read(cx);
    cx.simulate_visibility_change(gpui::WindowVisibility::Hidden);
    cx.run_until_parked();
    assert!(!sheet_open(&desk, cx));
    assert_eq!(clipboard(cx), KEPT);
}

#[gpui::test]
fn a_copied_patch_leads_to_a_follow_up_that_only_a_person_sends(cx: &mut TestAppContext) {
    let mut hello = welcome();
    if let HostFrame::Welcome { capabilities, .. } = &mut hello {
        capabilities.push(studio_wire::Capability {
            id: studio_model::FOLLOW_UP_CAPABILITY.into(),
            state: studio_wire::CapabilityState::Proven,
        });
    }
    let model = projection(hello, vec![sealed(marker_only_review())]);
    let (desk, cx) = held(cx, model);
    copy(cx);
    assert_eq!(clipboard(cx), RECAP_DIFF);
    assert!(accessible(cx).contains("To continue here, send a follow-up."));
    click(cx, "patch-follow-up");
    desk.page.update_in(cx, |p, w, cx| {
        assert!(p.sheet.is_none() && p.editor.focused(w, cx));
        assert_eq!(p.workspace.route(), "thread");
        assert!(p.here.draft.follow_up && p.here.draft.text.is_empty());
    });
    // The port refuses every command that these tests do not expect, and it got none.
    assert!(desk.sent().is_empty());
}

#[gpui::test]
fn a_copy_beside_an_open_decision_approves_nothing(cx: &mut TestAppContext) {
    let (desk, cx) = held(cx, recap_model(sealed(task("a", "deciding"))));
    copy(cx);
    assert_eq!(clipboard(cx), RECAP_DIFF);
    assert!(accessible(cx).contains("decline the open decision first"));
    assert!(cx.debug_bounds("patch-follow-up").is_none());
    click(cx, "patch-done");
    look(&desk, cx, workspace::View::Thread);
    click(cx, "review-decision");
    assert!(!sheet_open(&desk, cx));
    assert!(desk.sent().is_empty());
}

#[gpui::test]
fn the_patch_can_be_reached_and_copied_in_a_small_window(cx: &mut TestAppContext) {
    let (desk, cx) = held(cx, sealed_review());
    for width in [1280., 390.] {
        let inside = |cx: &mut VisualTestContext, selector: &'static str| {
            accessible(cx);
            let bounds = cx.debug_bounds(selector).unwrap();
            assert!(
                bounds.left() >= px(0.) && bounds.right() <= px(width),
                "{selector} {width}"
            );
            assert!(
                bounds.top() >= px(0.) && bounds.bottom() <= px(544.),
                "{selector} {width}"
            );
        };
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(KEPT.into()));
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        accessible(cx);
        // The keyboard brings the action into view, also below the fold.
        desk.page.update_in(cx, |p, w, cx| w.focus(&p.heading, cx));
        cx.run_until_parked();
        press(cx, "tab"); // Test proposal again.
        cx.run_until_parked();
        press(cx, "tab"); // Copy patch.
        cx.run_until_parked();
        inside(cx, "copy-patch");
        press(cx, "enter");
        cx.run_until_parked();
        assert!(sheet_open(&desk, cx), "{width}");

        wait_to_read(cx);
        desk.page.update(cx, |p, _| p.dialog.scroll_to_bottom());
        inside(cx, "confirm-copy");
        click(cx, "confirm-copy");
        assert_eq!(clipboard(cx), RECAP_DIFF, "{width}");
        inside(cx, "patch-done");
        click(cx, "patch-done");
        assert!(!sheet_open(&desk, cx), "{width}");
    }
    assert!(desk.sent().is_empty());
}
