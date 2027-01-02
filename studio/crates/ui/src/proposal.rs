//! Test proposal: a person runs the project's tests on one exact sealed change.
//!
//! The native app runs them and keeps the result. This module owns the identity that a result
//! belongs to, its words and the rule that holds a branch. See `protocol/PROPOSAL-UI.md`.
//!
//! A test is extra local evidence. It approves nothing and replaces no required check.
//!
//! A test that fails for any reason can hold a change for good. The person can then copy its whole
//! patch and go on elsewhere. That copy is no way around the hold, so it never touches the rule.

use super::*;
use crate::controls::*;
use gpui::{Div, FontWeight, Role as Aria, Stateful, div, px, rgb};
use serde::{Deserialize, Serialize};

/// The only command. The host fixes it, so no project and no task can add a word to it.
pub const COMMAND: &str = "bun --no-install test";

/// The longest summary that Studio shows or keeps, in characters.
const MAX_SUMMARY: usize = 600;
const NOT_RUN: &str = "Proposal tests not run";
const UNRESOLVED: &str =
    "An earlier result is unresolved. Branch creation is on hold until this proposal passes.";
pub const REFUSED: &str = "Studio does not run code from this repository on this Mac.";

/// What an approval lacks without a pass. A later run replaces an earlier pass, so this never says that
/// no test ever passed.
const NO_PASS: &str = "This approval does not rest on a passing proposal test.";
const NO_RECORD: &str = "Studio has no record of a proposal test of this exact change.";
const UNKNOWN: &str = "Proposal test result unknown";
// The confirmation in web/review.mjs has the same two, and web/test/proposal-hold-browser.test.ts
// compares them.
const UNSEEN: &str =
    "This window does not know whether proposal tests ran on this change or passed.";
const KEPT_THERE: &str = "Proposal test results stay on the host’s computer. If one of them holds this change, the host creates no branch. A created branch does not mean that tests passed.";

/// Everything that one result belongs to. A result with any other value says nothing here.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    pub repo: String,
    pub task: String,
    pub revision: u64,
    pub base: String,
    /// The digest of the sealed change.
    pub candidate: String,
    /// The Git tree of the sealed change.
    pub tree: String,
}

impl Identity {
    pub fn of(task: &Task) -> Option<Self> {
        let candidate = task.candidate.as_ref()?;
        Some(Self {
            repo: task.plan.repo.clone(),
            task: task.id.clone(),
            revision: task.revision,
            base: task.plan.base.clone(),
            candidate: candidate.digest.clone(),
            tree: candidate.tree.clone(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Running,
    /// A person asked to stop it, and it has not ended yet.
    Stopping,
    Passed,
    Failed,
    /// It ran out of time, could not run or gave no answer that Studio accepts.
    Unavailable,
    /// A person stopped it.
    Stopped,
    /// Studio ended first, so nobody knows the result.
    Interrupted,
    /// A record exists that Studio cannot read or does not trust.
    Unreadable,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Evidence {
    pub identity: Identity,
    pub state: State,
    /// Short and display-safe. See [`safe_summary`].
    pub summary: String,
    /// An earlier failure or unreadable record of this identity that no pass has replaced.
    pub unresolved: bool,
}

impl Evidence {
    pub fn active(&self) -> bool {
        matches!(self.state, State::Running | State::Stopping)
    }

    /// Whether the next run must pass before a branch can follow.
    pub fn sticks(&self) -> bool {
        self.unresolved || matches!(self.state, State::Failed | State::Unreadable)
    }

    /// Why this app creates no branch from this change now. A test that could not run holds
    /// nothing by itself, because proposal tests are optional.
    pub fn hold(&self) -> Option<&'static str> {
        match self.state {
            State::Passed => None,
            State::Running | State::Stopping => Some("Branch creation waits for this test."),
            State::Failed => Some("Branch creation is on hold until this proposal passes."),
            _ if self.unresolved => Some(UNRESOLVED),
            State::Interrupted | State::Unreadable => {
                Some("Branch creation is on hold until you test it again.")
            }
            State::Unavailable | State::Stopped => None,
        }
    }

    /// Whether an ended test holds this change until it passes, which it may never do. A test that
    /// was only interrupted does not count, because the end of the next run frees the branch.
    pub fn stuck(&self) -> bool {
        !self.active() && self.sticks() && self.hold().is_some()
    }

    fn label(&self) -> (&'static str, u32) {
        match self.state {
            State::Running => ("Testing this proposal", DIM),
            State::Stopping => ("Stopping the proposal test", DIM),
            State::Passed => ("Proposal tests passed", GREEN),
            State::Failed => ("Proposal tests failed", RED),
            State::Unavailable => ("Proposal tests gave no result", GOLD),
            State::Stopped => ("Proposal tests stopped", GOLD),
            State::Interrupted => ("Proposal test interrupted", RED),
            State::Unreadable => ("Proposal test result unreadable", RED),
        }
    }

    /// One fixed sentence for the spoken status, and whether the branch waits. The summary stays on
    /// the screen, so neither its words nor its counts are ever read aloud.
    pub(super) fn spoken(&self) -> (&'static str, bool) {
        let words = match self.state {
            State::Running => "A proposal test is running on this Mac.",
            State::Stopping => "The proposal test is stopping.",
            State::Passed => "Proposal tests passed on this Mac.",
            State::Failed => "Proposal tests failed on this Mac.",
            State::Unavailable => "Proposal tests gave no result.",
            State::Stopped => "The proposal test was stopped.",
            State::Interrupted => "The proposal test was interrupted.",
            State::Unreadable => "The proposal test result is unreadable.",
        };
        (words, self.hold().is_some())
    }

    /// Every summary is one or more whole sentences, so the hold can follow as the next one.
    fn detail(&self) -> String {
        match self.hold() {
            Some(hold) => format!("{} {hold}", self.summary),
            None => self.summary.clone(),
        }
    }
}

/// What the branch confirmation says about proposal tests. Everything but a pass also says what the
/// approval lacks. Whether any project code ran is in the detail alone, because only the summary knows.
pub(super) struct Basis {
    title: &'static str,
    color: u32,
    /// Nothing for a pass.
    lacks: Option<&'static str>,
    detail: String,
}

impl Basis {
    /// What a screen reader says at the button itself.
    pub(super) fn consequence(&self) -> String {
        match self.lacks {
            Some(lacks) => format!("{}. {lacks}", self.title),
            None => format!("{}.", self.title),
        }
    }

    pub(super) fn view(self) -> Stateful<Div> {
        // The group says all of it, so the parts are only drawn.
        column()
            .id("branch-tests")
            .debug_selector(|| "branch-tests".into())
            .role(Aria::Group)
            .aria_label(format!("{} {}", self.consequence(), self.detail))
            .w_full()
            .gap(px(4.))
            .when(self.lacks.is_some(), |s| {
                s.px(px(14.))
                    .py(px(12.))
                    .border_1()
                    .border_color(rgb(GOLD))
                    .rounded(px(6.))
            })
            .child(
                div()
                    .text_size(px(15.))
                    .line_height(px(22.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(self.color))
                    .child(self.title),
            )
            .children(
                self.lacks
                    .map(|lacks| small().text_color(rgb(INK)).child(lacks)),
            )
            .child(small().text_color(rgb(INK)).child(self.detail))
    }
}

/// The summary exactly as it came, if it is short and every character of it can be seen.
pub fn safe_summary(text: &str) -> Option<String> {
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '\u{61C}' | '\u{200B}'..='\u{200F}' | '\u{FEFF}')
            || matches!(c, '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{206F}')
            || matches!(c, '\u{E0000}'..='\u{E007F}')
    };
    let shown =
        !text.trim().is_empty() && text.chars().count() <= MAX_SUMMARY && !text.chars().any(hidden);
    shown.then(|| text.to_owned())
}

/// Names that the host refuses too, by the rule in `host/src/changes.ts`. The host also reads the
/// files. This only refuses earlier, before any process starts.
pub fn excluded(text: &str) -> bool {
    let found = |name: &str, tail: &str, letter: fn(&u8) -> bool| {
        text.match_indices(name).any(|(at, _)| {
            let rest = &text.as_bytes()[at + name.len()..];
            rest.starts_with(tail.as_bytes()) || !rest.first().is_some_and(letter)
        })
    };
    found("eliza", "os", u8::is_ascii_lowercase)
        || found("Eliza", "os", u8::is_ascii_lowercase)
        || found("ELIZA", "OS", u8::is_ascii_uppercase)
}

/// The values that name one change to a person.
fn named(identity: &Identity, destination: String) -> [(&'static str, String); 5] {
    [
        ("Repository", destination),
        (
            "Task",
            format!("{} · r{}", identity.task, identity.revision),
        ),
        ("Base", identity.base.clone()),
        ("Change", identity.candidate.clone()),
        ("Tree", identity.tree.clone()),
    ]
}

/// The whole value wraps, so a narrow window never cuts a digest.
fn fact(name: &'static str, value: String) -> Stateful<Div> {
    column()
        .id(name)
        .role(Aria::Group)
        .aria_label(format!("{name} {value}"))
        .w_full()
        .gap(px(2.))
        .child(small().child(name))
        .child(code().w_full().min_w_0().whitespace_normal().child(value))
}

/// Counts only. It names no file and repeats no line.
fn size(diff: &Diff) -> String {
    let bytes = diff.text().len();
    let Some(all) = diff.totals else {
        return format!("{bytes} bytes");
    };
    let files = if all.files == 1 { "file" } else { "files" };
    format!(
        "{} {files} · {} added · {} removed · {bytes} bytes",
        all.files, all.added, all.removed
    )
}

/// What a person reads before they allow one run.
pub(super) fn details(identity: &Identity, destination: String) -> Div {
    let mut body = column().w_full().gap(px(12.)).child(
        div()
            .text_size(px(17.))
            .line_height(px(26.))
            .child(words("Run this project’s Bun tests on this exact sealed change, not on your checkout. No branch is created.")),
    );
    for (name, value) in named(identity, destination) {
        body = body.child(fact(name, value));
    }
    body = body.child(fact("Command", COMMAND.to_owned()));
    for limit in [
        "Studio tests a temporary copy of the sealed change. Files that are only in your checkout are missing from it.",
        "The tests run in a macOS sandbox. They cannot use the network, start other programs or read your files outside the copy.",
        "The sandbox limits hostile code but does not make it safe, and a pass is not proof. A change can edit its own tests, so read the diff first.",
        "Only Bun’s own test runner works here. No packages are installed. The test stops after 90 seconds.",
        "Before any test starts, Studio looks in the copy for packages that the tests clearly need. If it finds one, it skips the run and there is no result. It cannot find every such package.",
        "There is one full run. If Bun cannot load a test file and gives no reason, Studio may run that file once more by itself to look for the cause, in the same sandbox and the same 90 seconds. This can turn a failure into no result, but never into a pass.",
        "Skip this if your project’s tests need a package, the network or another program. They can give no result, or fail and hold the branch.",
        "The result is local evidence for this change alone. Required checks stay required.",
        "While the test runs, and after a failure, this app does not create the branch. A failed test counts even if a package is also missing, and an unclear result can hold the branch too.",
    ] {
        body = body.child(note(limit));
    }
    body
}

impl<P: Port> WorkingPage<P> {
    /// What is known about exactly this change. An answer for any other one is dropped here, whatever
    /// the port returned.
    pub(super) fn proposal_evidence(&self, task: &Task) -> Option<Evidence> {
        let identity = Identity::of(task)?;
        self.port
            .borrow()
            .proposal_evidence(&identity)
            .filter(|evidence| evidence.identity == identity)
    }

    pub(super) fn proposal_holds(&self, task: &Task) -> bool {
        self.proposal_evidence(task)
            .is_some_and(|evidence| evidence.hold().is_some())
    }

    /// Whether the page has a proposal line for this task. A saved result stays visible in an app
    /// that can no longer run tests, because it can still hold the branch.
    pub(super) fn proposal_shown(&self, task: &Task) -> bool {
        task.candidate.is_some()
            && (self.port.borrow().tests_proposals() || self.proposal_evidence(task).is_some())
    }

    /// Whether the conversation or My view may leave out "Host ran no tests": the line in the branch
    /// bar says it better, or a test of this change did run.
    pub(super) fn proposal_named(&self, task: &Task) -> bool {
        if matches!(task.phase, Phase::Applying | Phase::Applied) {
            return self
                .proposal_evidence(task)
                .is_some_and(|e| matches!(e.state, State::Passed | State::Failed));
        }
        self.proposal_shown(task)
    }

    /// Why this change cannot be tested now.
    pub(super) fn proposal_block(&self, task: &Task, model: &Model) -> Option<&'static str> {
        let port = self.port.borrow();
        if !port.tests_proposals() {
            return Some("This app cannot test proposals.");
        }
        if !model.is_live() || model.door() != Some(Door::Person) {
            return Some("Reconnect to test this proposal.");
        }
        if self.key.as_ref() != Some(&task.id)
            || !matches!(task.phase, Phase::Review | Phase::Deciding)
        {
            return Some("Only a change in review can be tested.");
        }
        let Some(repo) = model.repo(&task.plan.repo) else {
            return Some("This repository is not listed.");
        };
        if [&repo.id, &repo.name, &repo.location]
            .into_iter()
            .any(|name| excluded(name))
        {
            return Some(REFUSED);
        }
        if port.active_proposal().is_some() {
            return Some("Another proposal is being tested.");
        }
        if self.busy() {
            return Some("Waiting for the host…");
        }
        self.loaded_diff(task)
            .is_none()
            .then_some("Load the change before you test it.")
    }

    /// The diff that the page shows for exactly this change.
    fn loaded_diff(&self, task: &Task) -> Option<&Diff> {
        let candidate = task.candidate.as_ref()?;
        self.diff
            .as_ref()
            .filter(|diff| diff.digest == candidate.diff)
    }

    /// The result that lets a person copy the patch: an ended test that holds a change in review.
    pub(super) fn patch_offer(&self, task: &Task) -> Option<Evidence> {
        self.proposal_evidence(task)
            .filter(|held| held.stuck() && matches!(task.phase, Phase::Review | Phase::Deciding))
    }

    /// Why an offered patch cannot be copied now.
    pub(super) fn patch_block(&self, task: &Task, model: &Model) -> Option<&'static str> {
        if !model.is_live() || model.door() != Some(Door::Person) {
            return Some("Reconnect to copy this patch.");
        }
        self.loaded_diff(task)
            .is_none()
            .then_some("Load the change before you copy its patch.")
    }

    /// The whole patch, only while its bytes match the digest that the host sealed. The port checked
    /// them when they came. This looks at all of them again, so call it for an action and never to
    /// draw.
    pub(super) fn whole_patch(&self, task: &Task) -> Option<&str> {
        let diff = self.loaded_diff(task)?;
        (working_set::port::digest(diff.text()) == diff.digest).then(|| diff.text())
    }

    /// Forgets a loaded text that is not the sealed one. The conversation then offers to load it, and
    /// no branch can rest on it either.
    pub(super) fn refuse_patch(&mut self, cx: &mut Cx<P>) {
        self.failed_blob = self.diff.take().map(|diff| diff.digest);
        self.here.message = Some(
            "This change did not load completely, so nothing was copied. Choose Load change in the conversation."
                .into(),
        );
        cx.notify();
    }

    /// What a person reads before the patch reaches the clipboard. It names the failure and the
    /// change, and shows nothing of the patch itself.
    pub(super) fn patch_details(
        &self,
        task: &Task,
        identity: &Identity,
        destination: String,
    ) -> Div {
        let mut body = column()
            .w_full()
            .gap(px(12.))
            .child(
                div().text_size(px(17.)).line_height(px(26.)).child(words(
                    "Copy the whole patch of this change to look into the result or to continue the work yourself.",
                )),
            )
            .children(self.proposal_badge(task))
            .child(note(
                "This creates no branch and approves nothing. The branch stays on hold until this same change passes.",
            ));
        for (name, value) in named(identity, destination) {
            body = body.child(fact(name, value));
        }
        if let Some(diff) = self.loaded_diff(task) {
            body = body
                .child(fact("Patch", diff.digest.clone()))
                .child(fact("Size", size(diff)));
        }
        for limit in [
            "The patch is the exact text of this change, so it can hold private code or secrets. Other apps can read the clipboard, and macOS can share it with your other devices.",
            "Studio has not checked whether Git can apply it. It describes the change from the base above.",
        ] {
            body = body.child(note(limit));
        }
        body
    }

    /// What a person reads once the patch is on the clipboard, with the way to continue here.
    pub(super) fn patch_copied(&self, task: &Task, model: &Model, cx: &Cx<P>) -> Div {
        let done = format!(
            "The clipboard has the whole patch of {} · r{}.",
            task.id, task.revision
        );
        let follows = self.here.draft.follow_up && model.allows_follow_up(task);
        let next = if follows {
            "To continue here, send a follow-up. It makes a new change, which starts untested."
        } else if task.decision.is_some() {
            "To continue here, decline the open decision first. Then ask for a fix."
        } else {
            "To continue here, change the request of this task."
        };
        let mut actions = row().justify_end().flex_wrap().child(
            button(
                "patch-done",
                "Done",
                true,
                cx.listener(|p, _, w, cx| p.show(None, w, cx)),
            )
            .debug_selector(|| "patch-done".into())
            .border_color(rgb(EDGE)),
        );
        if follows {
            // It opens the draft and sends nothing.
            actions = actions.child(
                primary(
                    control(
                        "patch-follow-up",
                        "Write a follow-up",
                        true,
                        cx.listener(|p, _, w, cx| {
                            p.show(None, w, cx);
                            p.inspect(workspace::View::Thread, w, cx);
                        }),
                    ),
                    true,
                )
                .debug_selector(|| "patch-follow-up".into()),
            );
        }
        column()
            .w_full()
            .gap(px(12.))
            .child(
                small()
                    .id("patch-copied")
                    .role(Aria::Status)
                    .aria_label(done.clone())
                    .text_color(rgb(GREEN))
                    .child(done),
            )
            .child(note(
                "No branch was created and nothing was approved. The branch stays on hold until this same change passes.",
            ))
            .child(note(next))
            .child(actions)
    }

    /// What the branch confirmation says about proposal tests of exactly this change. A client that
    /// neither runs them nor has a record does not know, and it never calls that "not run".
    pub(super) fn proposal_basis(&self, task: &Task) -> Basis {
        if !self.proposal_shown(task) {
            return Basis {
                title: UNKNOWN,
                color: GOLD,
                lacks: Some(UNSEEN),
                detail: KEPT_THERE.to_owned(),
            };
        }
        let Some(evidence) = self.proposal_evidence(task) else {
            return Basis {
                title: NOT_RUN,
                color: GOLD,
                lacks: Some(NO_PASS),
                detail: NO_RECORD.to_owned(),
            };
        };
        let (title, color) = evidence.label();
        Basis {
            title,
            color,
            lacks: (evidence.state != State::Passed).then_some(NO_PASS),
            detail: evidence.detail(),
        }
    }

    /// The result and its hold in one note, for the confirmation of a copy.
    pub(super) fn proposal_badge(&self, task: &Task) -> Option<Div> {
        if !self.proposal_shown(task) {
            return None;
        }
        let evidence = self.proposal_evidence(task);
        let (label, color) = evidence.as_ref().map_or((NOT_RUN, GOLD), Evidence::label);
        let text = match &evidence {
            Some(evidence) => format!("{label}. {}", evidence.detail()),
            None => format!("{label}."),
        };
        Some(note(text).text_color(rgb(color)))
    }

    /// The badge, its words and its action. `full` is for Evidence, which has room for the whole
    /// summary and the command, and which alone offers the patch of a held change.
    pub(super) fn proposal_line(
        &self,
        task: &Task,
        model: &Model,
        full: bool,
        cx: &Cx<P>,
    ) -> Option<Div> {
        if !self.proposal_shown(task) {
            return None;
        }
        let identity = Identity::of(task)?;
        let evidence = self.proposal_evidence(task);
        let block = self.proposal_block(task, model);
        let (label, color) = evidence.as_ref().map_or((NOT_RUN, GOLD), Evidence::label);
        let detail = match (&evidence, block) {
            (Some(evidence), _) => evidence.detail(),
            (None, Some(why)) => why.to_owned(),
            // The branch bar shows two lines at most, so this has to fit them in the smallest window.
            (None, None) => {
                "Only for Bun tests that need no packages, network or other programs.".to_owned()
            }
        };
        let status = column()
            .id("proposal-tests")
            .debug_selector(|| "proposal-tests".into())
            .role(Aria::Status)
            .aria_label(format!("{label}. {detail}"))
            .gap_0()
            .flex_1()
            .min_w(px(118.))
            .child(
                small()
                    .line_height(px(16.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(color))
                    .child(label),
            )
            .child(
                small()
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .when(!full, |s| s.line_clamp(2).max_h(px(32.)))
                    .child(detail),
            );
        let mut line = row().w_full().flex_wrap().child(status);
        if let Some(evidence) = evidence.as_ref().filter(|e| e.active()) {
            line = line.child(
                button(
                    "stop-proposal-test",
                    "Stop test",
                    evidence.state == State::Running,
                    cx.listener(move |p, _, _, cx| {
                        p.port.borrow_mut().stop_proposal_test(&identity);
                        cx.notify();
                    }),
                )
                .debug_selector(|| "stop-proposal-test".into())
                .border_color(rgb(EDGE)),
            );
        } else if self.port.borrow().tests_proposals()
            && matches!(task.phase, Phase::Review | Phase::Deciding)
        {
            let title = match (full, evidence.is_some()) {
                (true, true) => "Test proposal locally again…",
                (true, false) => "Test proposal locally…",
                (false, true) => "Test proposal again…",
                (false, false) => "Test proposal…",
            };
            line = line.child(
                button(
                    "test-proposal",
                    title,
                    block.is_none(),
                    cx.listener(|p, _, w, cx| p.review_proposal_test(w, cx)),
                )
                .debug_selector(|| "test-proposal".into())
                .border_color(rgb(EDGE))
                .when_some(block, |s, why| s.tooltip(tip(why))),
            );
        }
        if full && self.patch_offer(task).is_some() {
            let block = self.patch_block(task, model);
            line = line.child(
                button(
                    "copy-patch",
                    "Copy patch…",
                    block.is_none(),
                    cx.listener(|p, _, w, cx| p.review_patch_copy(w, cx)),
                )
                .debug_selector(|| "copy-patch".into())
                .border_color(rgb(EDGE))
                .when_some(block, |s, why| s.aria_description(why).tooltip(tip(why))),
            );
        }
        if !full {
            return Some(line);
        }
        Some(
            column()
                .gap(px(4.))
                .border_t_1()
                .border_color(rgb(RULE))
                .pt(px(12.))
                .child(line)
                .when(evidence.is_some(), |s| {
                    s.child(code().child(words(COMMAND)))
                }),
        )
    }

    /// The press on the confirmation. Nothing else on this page starts a test.
    pub(super) fn start_proposal_test(&mut self, identity: &Identity, cx: &mut Cx<P>) {
        let started = self.port.borrow_mut().test_proposal(identity.clone());
        self.here.message = started.err();
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refused_names_follow_the_rule_of_the_host() {
        for name in [
            "eliza",
            "Eliza",
            "ELIZA",
            "elizaos",
            "@elizaos/core",
            "ElizaOS",
            "elizaOS",
            "ELIZAOS",
            "my-eliza-fork",
            "eliza_2",
        ] {
            assert!(excluded(name), "{name}");
        }
        for name in [
            "",
            "orchard",
            "liza",
            "Elizabeth",
            "elizabeth-street",
            "ELIZABETH",
        ] {
            assert!(!excluded(name), "{name}");
        }
    }

    #[test]
    fn a_summary_is_short_and_has_no_hidden_characters() {
        let said = "12 passed, 0 failed · naïve ✓";
        assert_eq!(safe_summary(said).as_deref(), Some(said));
        assert!(safe_summary(&"é".repeat(MAX_SUMMARY)).is_some());
        for text in [
            String::new(),
            "  ".into(),
            "é".repeat(MAX_SUMMARY + 1),
            "two\nlines".into(),
            "\u{1b}[32m3 passed".into(),
            "3 \u{202E}passed".into(),
            "3\u{200B} passed".into(),
        ] {
            assert!(safe_summary(&text).is_none(), "{text:?}");
        }
    }

    fn evidence(state: State, unresolved: bool) -> Evidence {
        Evidence {
            identity: Identity {
                repo: "orchard".into(),
                task: "t1".into(),
                revision: 1,
                base: "a".repeat(40),
                candidate: "b".repeat(64),
                tree: "c".repeat(40),
            },
            state,
            summary: "3 passed".into(),
            unresolved,
        }
    }

    #[test]
    fn only_an_ended_result_that_needs_a_pass_is_stuck() {
        use State::*;
        for state in [Failed, Unreadable] {
            assert!(evidence(state, false).stuck(), "{state:?}");
        }
        // Without an earlier failure, the next run or nothing at all frees the branch.
        for state in [Unavailable, Stopped, Interrupted] {
            assert!(evidence(state, true).stuck(), "{state:?}");
            assert!(!evidence(state, false).stuck(), "{state:?}");
        }
        for state in [Running, Stopping, Passed] {
            for unresolved in [false, true] {
                assert!(!evidence(state, unresolved).stuck(), "{state:?}");
            }
        }
    }

    #[test]
    fn only_a_pass_ends_an_unresolved_hold() {
        use State::*;
        let held = |state, unresolved| evidence(state, unresolved).hold().is_some();
        for state in [Running, Stopping, Failed, Interrupted, Unreadable] {
            assert!(held(state, false) && held(state, true), "{state:?}");
        }
        for state in [Unavailable, Stopped] {
            assert!(!held(state, false) && held(state, true), "{state:?}");
        }
        assert!(!held(Passed, false) && !held(Passed, true));
    }
}
