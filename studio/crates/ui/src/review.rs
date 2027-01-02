use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::controls::*;
use gpui::{
    ClickEvent, ClipboardItem, Div, FontFeatures, FontWeight, HighlightStyle, KeyDownEvent,
    KeyboardButton, MouseButton, MouseDownEvent, Role as Aria, Stateful, StyledText, div, px, rgb,
};
use studio_model::{Flow, Proof, ProofKind, Repo, Requirement, RunStatus, SentTray, Verdict};

/// Every character of code stays apart: the ligatures of Geist Mono join `--` and move it. They are
/// `liga`, so GPUI's own switch, `calt`, leaves them on.
fn apart() -> FontFeatures {
    FontFeatures(Arc::new(vec![("liga".into(), 0)]))
}

/// The look of code, without words for a screen reader.
pub fn code() -> Div {
    div()
        .font_family("Geist Mono")
        .font_features(apart())
        .text_size(px(14.))
        .line_height(px(22.))
}

#[track_caller]
fn mono(text: impl Into<String>) -> Div {
    code().child(words(text))
}

fn bracket() -> Div {
    div()
        .flex_none()
        .w(px(9.))
        .h(px(22.))
        .border_t_2()
        .border_b_2()
        .border_l_2()
        .border_color(rgb(INK))
}

/// Only fixed phrases may be read aloud. The host can request a model review with or without checks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ModelReview {
    pub kind: &'static str,
    pub result: &'static str,
}

pub(super) fn model_review(task: &Task) -> Option<ModelReview> {
    let review = task
        .proofs
        .iter()
        .find(|p| p.kind == ProofKind::Review && p.id == "model-review")?;
    Some(ModelReview {
        kind: proof_kind(review),
        result: match review.verdict {
            Some(Verdict::Passed)
                if task.evidence.reviews > 0
                    && (!review.independent || task.evidence.independent > 0) =>
            {
                "passed"
            }
            Some(Verdict::Failed) => "failed",
            _ => "has no verdict",
        },
    })
}

/// A marker scan and a model review alone tell us nothing about project tests.
pub(super) fn marker_review(task: &Task) -> Option<(&'static str, ModelReview)> {
    if task.proofs.len() != 2 || task.evidence.checks != 1 || task.evidence.consistent != 0 {
        return None;
    }
    let check = task
        .proofs
        .iter()
        .find(|p| p.kind == ProofKind::Check && p.id == "merge-markers")?;
    let scan = match check.verdict {
        Some(Verdict::Passed) if task.evidence.passed == 1 => "No new merge markers",
        Some(Verdict::Failed) => "Merge markers were found",
        Some(Verdict::Consistent) => return None,
        _ => "The merge marker check has no result",
    };
    Some((scan, model_review(task)?))
}

/// No user-supplied identifiers or command output enter these messages.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CheckIssue {
    Unknown,
    Input,
    Unavailable,
}

impl CheckIssue {
    pub(super) fn of(task: &Task) -> Option<Self> {
        // A withdrawn run can outlive its revision without setting task.problem.
        // Only merge-markers runs locally in this host.
        if task.phase == Phase::Unknown
            && task.runs.iter().any(|r| {
                r.flow == Flow::Check
                    && r.status == RunStatus::Unknown
                    && r.reference
                        .as_deref()
                        .is_some_and(|id| id != "merge-markers")
            })
        {
            return Some(Self::Unknown);
        }
        match task.problem.as_deref() {
            Some("check_unknown") => Some(Self::Unknown),
            Some("check_input_missing") => Some(Self::Input),
            Some("check_unavailable") => Some(Self::Unavailable),
            _ => None,
        }
    }

    pub(super) fn title(self) -> &'static str {
        match self {
            Self::Unknown => "Check outcome unknown",
            Self::Input => "Check input unavailable",
            Self::Unavailable => "Check unavailable",
        }
    }

    pub(super) fn advice(self) -> &'static str {
        match self {
            Self::Unknown => {
                "Studio can’t confirm that the Cloudflare job stopped. Check cfbox. The job may still incur charges."
            }
            Self::Input => {
                "A file was missing or couldn’t be sent. Review the check’s file list in settings.json."
            }
            Self::Unavailable => {
                "The Cloudflare check couldn’t run. Check that cfbox is installed and signed in."
            }
        }
    }
}

pub(super) fn problem_text(task: &Task) -> Option<String> {
    match CheckIssue::of(task) {
        Some(issue) => Some(issue.advice().to_owned()),
        None => task.problem_text(),
    }
}

// A seed records an earlier change, even when its files are no longer available.
pub(super) fn has_only_earlier_change(task: &Task) -> bool {
    matches!(task.phase, Phase::Failed | Phase::Stopped)
        && task.candidate.is_none()
        && task.seed.is_some()
}

const EARLIER_CHANGE: &str = "This attempt made no new change. Studio has an earlier change on record for the next revision.";

pub(super) fn task_notices(task: &Task) -> impl Iterator<Item = Div> {
    let problem = problem_text(task).map(|text| note(text).text_color(rgb(RED)));
    let earlier = has_only_earlier_change(task).then(|| note(EARLIER_CHANGE));
    problem.into_iter().chain(earlier)
}

pub(super) fn markers_only(task: &Task) -> bool {
    matches!(task.proofs.as_slice(), [proof] if proof.id == "merge-markers" && proof.kind == ProofKind::Check)
}

pub(super) fn limited(task: &Task) -> bool {
    task.evidence.consistent > 0
        || task
            .proofs
            .iter()
            .any(|p| p.verdict == Some(Verdict::Consistent))
}

/// Only move this warning out of Changes when the fixed branch bar can show it.
pub(super) fn pinned_coverage(task: &Task) -> bool {
    task.blocked.is_none() && matches!(task.phase, Phase::Review | Phase::Deciding) && limited(task)
}

/// The marker result stays in Changes. Move only the scope warning to the branch bar.
pub(super) fn pinned_no_tests(task: &Task) -> bool {
    task.phase == Phase::Review
        && task.candidate.is_some()
        && task.blocked.is_none()
        && !limited(task)
        && markers_only(task)
        && task.proofs[0].verdict == Some(Verdict::Passed)
}

fn coverage_reason(task: &Task) -> &'static str {
    if task
        .proofs
        .iter()
        .any(|p| p.verdict == Some(Verdict::Consistent) && p.log.is_some())
    {
        "A check passed with changes to the check itself or without all changed files. See its log in Evidence."
    } else {
        "A check passed with changes to the check itself or without all changed files."
    }
}

pub(super) fn coverage_note(task: &Task) -> Option<Div> {
    limited(task).then(|| note(coverage_reason(task)).text_color(rgb(GOLD)))
}

pub(super) fn proof_kind(proof: &Proof) -> &'static str {
    match proof.kind {
        ProofKind::Check if proof.id == "merge-markers" => "Local check",
        ProofKind::Check => "Cloudflare check",
        ProofKind::Review if proof.independent => "Independent review",
        ProofKind::Review => "Shared-provider review",
    }
}

pub(super) fn proof_status(task: &Task, proof: &Proof) -> (&'static str, u32) {
    match proof.verdict {
        Some(Verdict::Passed) => ("Passed", GREEN),
        Some(Verdict::Consistent) => ("Limited coverage", GOLD),
        Some(Verdict::Failed) => ("Failed", RED),
        None => {
            let run = task.runs.iter().find(|run| {
                run.reference.as_ref() == Some(&proof.id)
                    && run.revision == task.revision
                    && run.candidate.as_ref() == task.candidate.as_ref().map(|c| &c.digest)
            });
            match run {
                Some(r) if r.status == RunStatus::Unknown => ("Unknown", RED),
                Some(r) if !r.withdrawn => ("Pending", DIM),
                _ => ("No result", DIM),
            }
        }
    }
}

#[cfg(test)]
pub(super) fn summary(task: &Task) -> String {
    summary_with_caption(task, false)
}

pub(super) fn marker_scope(no_tests_pinned: bool) -> &'static str {
    if no_tests_pinned {
        "Merge marker check only"
    } else {
        "Merge marker check only · Host ran no tests"
    }
}

pub(super) fn summary_with_caption(task: &Task, no_tests_pinned: bool) -> String {
    let e = task.evidence;
    let mut parts = vec![if markers_only(task) || marker_review(task).is_some() {
        marker_scope(no_tests_pinned).to_owned()
    } else if e.checks == 0 {
        "No required checks".to_owned()
    } else {
        let check = if e.checks == 1 { "check" } else { "checks" };
        format!(
            "{} of {} {check} passed",
            e.passed.saturating_add(e.consistent),
            e.checks
        )
    }];
    if e.consistent > 0 {
        parts.push(format!("{} with limited coverage", e.consistent));
    }
    if task.proofs.iter().any(|p| p.kind == ProofKind::Review) {
        let review = if e.reviews == 1 { "review" } else { "reviews" };
        parts.push(format!("{} {review} passed", e.reviews));
        if e.independent > 0 {
            parts.push(format!("{} independent", e.independent));
        }
    }
    if e.failures > 0 {
        let failure = if e.failures == 1 {
            "failure"
        } else {
            "failures"
        };
        parts.push(format!("{} {failure} recorded", e.failures));
    }
    parts.join(" · ")
}

/// The catalog can include unused reviewers. Only this revision's plan names the requested ones.
pub(super) fn requested_reviewers(task: &Task, correcting: bool) -> Option<Div> {
    let routes = task
        .plan
        .requirements
        .iter()
        .filter_map(|requirement| match requirement {
            Requirement::Review { route, .. } => Some(format!("{} / {}", route.provider, route.id)),
            Requirement::Check { .. } => None,
        })
        .collect::<Vec<_>>();
    let who = match routes.len() {
        0 => return None,
        1 => "Requested reviewer",
        _ => "Requested reviewers",
    };
    let mut body = column()
        .w_full()
        .gap(px(4.))
        .child(
            note(format!("{who} for r{} · {}", task.revision, routes.join(" · ")))
                .w_full()
                .whitespace_normal(),
        )
        .child(note(
            "If review runs, Studio shares the request, any attached context and the diff with each reviewer.",
        ));
    if correcting {
        body = body.child(note("The next revision may use a different reviewer."));
    }
    Some(body)
}

/// Pure projection views. They can be used without the port or the working page.
pub fn evidence(task: &Task) -> Div {
    evidence_with_caption(task, false)
}

fn evidence_with_caption(task: &Task, no_tests_named: bool) -> Div {
    let mut body = column().child(
        row()
            .justify_between()
            .flex_wrap()
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .child(words(format!("Evidence · r{}", task.revision))),
            )
            .child(note(summary_with_caption(task, no_tests_named))),
    );
    body = body
        .children(coverage_note(task))
        .children(requested_reviewers(task, false));
    for (index, proof) in task.proofs.iter().enumerate() {
        let kind = proof_kind(proof);
        let (label, color) = proof_status(task, proof);
        body = body.child(
            row()
                .id(("proof", index))
                .flex_wrap()
                .justify_between()
                .child(words(format!("{} · {}", proof.id, kind)))
                .child(note(label).text_color(rgb(color))),
        );
    }
    body
}

/// The text of a note as it is drawn, and the byte ranges of the names in it. A name stands between
/// two backticks on one line and is not empty. Its backticks go. Every other backtick stays.
fn names(note: &str) -> (String, Vec<Range<usize>>) {
    let mut text = String::with_capacity(note.len());
    let mut ranges = Vec::new();
    let mut rest = note;
    while let Some(open) = rest.find('`') {
        let after = &rest[open + 1..];
        let close = after
            .find(['`', '\n'])
            .filter(|end| *end > 0 && after[*end..].starts_with('`'));
        text.push_str(&rest[..open]);
        if let Some(end) = close {
            let start = text.len();
            text.push_str(&after[..end]);
            ranges.push(start..text.len());
            rest = &after[end + 1..];
        } else {
            text.push('`');
            rest = after;
        }
    }
    text.push_str(rest);
    (text, ranges)
}

/// The words of a model, with its names in the look of code.
pub fn summary_of_model(note: &str) -> Stateful<Div> {
    let (text, ranges) = names(note);
    // GPUI changes the font of whole runs only. An empty highlight makes a run of each name.
    let runs = ranges.clone().into_iter();
    let runs = runs.map(|name| (name, HighlightStyle::default()));
    let fonts = ranges.into_iter().map(|name| (name, "Geist Mono".into()));
    // Styled text is only drawn, so the element around it speaks for it. A font override keeps the
    // font features of that element.
    div()
        .id("note")
        .role(Aria::Label)
        .aria_value(text.clone())
        .font_features(apart())
        .child(
            StyledText::new(text)
                .with_highlights(runs)
                .with_font_family_overrides(fonts),
        )
}

pub fn runs(task: &Task) -> Div {
    let ack = if task.workers_updated {
        "Worker acknowledged"
    } else {
        "No acknowledgement"
    };
    let mut body = column().gap(px(4.)).child(note(format!(
        "{} · {ack} · Requested {} / {} · Served model not reported",
        phase(task),
        task.plan.route.provider,
        task.plan.route.id
    )));
    for (index, run) in task.runs.iter().enumerate() {
        let job = match run.flow {
            Flow::Attempt => "Worker",
            Flow::Check => "Check",
            Flow::Review => "Review",
            Flow::Apply => "Branch creation",
        };
        let status = match run.status {
            RunStatus::Unknown => "Outcome unknown",
            _ if run.withdrawn => "Stop not confirmed",
            RunStatus::Requested => "Requested",
            RunStatus::Acknowledged => "Acknowledged",
        };
        let line = format!(
            "r{} · {} {} · {status}",
            run.revision,
            job,
            run.reference.as_deref().unwrap_or(&run.id)
        );
        body = body.child(note(line).id(("run", index)));
    }
    if let Some(message) = &task.note {
        body = body.child(summary_of_model(message).line_height(px(25.)));
    }
    body = body.children(task_notices(task));
    if let Some(applied) = &task.applied {
        body = body
            .child(
                note(format!("Local branch created · r{}", applied.revision))
                    .text_color(rgb(GREEN)),
            )
            .child(mono(&applied.branch))
            .child(mono(&applied.commit));
    }
    body
}

/// Why no branch can be created now. The result above already says when one exists.
fn hold<'a>(task: &Task, code: &'a str) -> Option<&'a str> {
    Some(match code {
        "outcome_unknown" if CheckIssue::of(task) == Some(CheckIssue::Unknown) => {
            "Branch creation on hold."
        }
        "outcome_unknown" => "An earlier outcome is unknown. Branch creation is on hold.",
        "busy" if task.runs.iter().any(|run| run.withdrawn) => {
            "Earlier workers have not confirmed they stopped. Branch creation is on hold."
        }
        "busy" => "The required evidence is not complete yet.",
        "stopped" => "Work was stopped. Send the request again to start a new revision.",
        "proof_failed" => {
            "Required evidence failed. Read the results, then recheck or change the request."
        }
        "proof_missing" => "A required result is missing.",
        "already_applied" => return None,
        other => other,
    })
}

#[derive(PartialEq, Eq)]
enum Gesture {
    Mouse,
    Space,
    Enter,
}

enum Review {
    Branch {
        exact: bool,
    },
    Correction {
        draft: Box<Draft>,
        token: editor::Token,
        /// The attachments that the sheet names. They have a row of their own, which can change
        /// while the task stays the same.
        carried: Vec<SentTray>,
    },
    /// One local test run of exactly this change.
    Test(proposal::Identity),
    /// The whole patch of a change that exactly this result holds. It is no decision, and the hold
    /// stays. After the press the same sheet says what was copied.
    Copy {
        held: proposal::Evidence,
        copied: bool,
    },
}

pub(super) struct Confirmation {
    task: Task,
    epoch: String,
    repository: Option<Repo>,
    review: Review,
    ready: Box<dyn Fn(&App) -> bool>,
    gesture: Option<Gesture>,
    retry: bool,
}

impl Confirmation {
    fn open(task: &Task, model: &Model, review: Review, cx: &App) -> Option<Self> {
        let entered = cx.background_executor().now();
        // A new branch, a run of project code and a copy of private code all need time to read first.
        let waits = !matches!(review, Review::Correction { .. });
        Some(Self {
            task: task.clone(),
            epoch: model.resume()?.epoch.clone(),
            repository: model.repo(&task.plan.repo).cloned(),
            review,
            gesture: None,
            retry: false,
            ready: Box::new(move |cx| {
                !waits || cx.background_executor().now() - entered >= Duration::from_millis(400)
            }),
        })
    }

    pub(super) fn corrects(&self) -> bool {
        matches!(self.review, Review::Correction { .. })
    }

    pub(super) fn title(&self) -> &'static str {
        match self.review {
            Review::Branch { .. } => "Create local branch",
            Review::Correction { .. } => "Review correction",
            Review::Test(_) => "Test proposal",
            Review::Copy { copied: false, .. } => "Copy patch",
            Review::Copy { copied: true, .. } => "Patch copied",
        }
    }

    pub(super) fn stale_message(&self) -> &'static str {
        match self.review {
            Review::Branch { .. } => "This decision changed. Review the current change.",
            Review::Correction { .. } => {
                "The work or destination changed. Review the correction again."
            }
            Review::Test(_) => "This proposal changed. Review it again before you test it.",
            Review::Copy { copied: false, .. } => {
                "This proposal or its test result changed. Nothing was copied. Review it again."
            }
            Review::Copy { copied: true, .. } => {
                "This proposal changed after you copied its patch. Review it before you use the copy."
            }
        }
    }

    fn destination(&self) -> String {
        self.repository.as_ref().map_or_else(
            || self.task.plan.repo.clone(),
            |r| format!("{} · {} · {}", r.name, r.location, r.id),
        )
    }
}

const LATER_COMMITS: &str = "Later commits are not in the branch and can conflict with it.";
const TWO_APPROVALS: &str = "Creating it needs two approvals. An earlier one can already count as the first, even if you saw no warning, so this approval can create the branch.";
const ASKED_AGAIN: &str = "The last approval created no branch, because your repository had moved. This approval can create it. If your repository has moved again since then, Studio asks once more.";
const SEEN_THERE: &str = "Studio last saw your repository at this commit and looks again when you approve. If your repository has moved by then, Studio can refuse or ask for a second approval.";
const NOT_SEEN: &str = "Studio does not know which commit your repository is at and looks when you approve. If your repository has moved, Studio can refuse or ask for a second approval.";

/// Where a new branch starts and what an approval can do, as far as this page knows. The host alone
/// decides. After a crash or another problem it can count a refusal that the person never saw, so no
/// line here promises that an approval creates nothing. `branchStart` in web/diff.mjs has the same
/// words, and web/test/branch-start.test.ts compares them. See protocol/BASE.md.
struct BranchStart {
    moved: bool,
    title: String,
    lines: Vec<String>,
}

impl BranchStart {
    fn of(open: &Confirmation) -> Self {
        fn short(commit: &str) -> &str {
            commit.get(..12).unwrap_or(commit)
        }
        let task = &open.task;
        let base = short(&task.plan.base);
        // Zeros until the host has read the repository, and in one without a commit.
        let seen = open
            .repository
            .as_ref()
            .map(|repo| repo.base.as_str())
            .filter(|commit| commit.bytes().any(|digit| digit != b'0'));
        if let Some(seen) = seen.filter(|commit| *commit != task.plan.base.as_str()) {
            let head = short(seen);
            let place = format!(
                "The branch still starts from commit {base}. Studio last saw your repository at commit {head} and looks again when you approve."
            );
            let approval = if task.problem.as_deref() == Some("base_unconfirmed") {
                ASKED_AGAIN
            } else {
                TWO_APPROVALS
            };
            let closed = format!(
                "If your current branch does not contain commit {base}, no approval creates the branch. Switch to a branch that contains it, or start new work."
            );
            return Self {
                moved: true,
                title: "Your repository has moved to another commit".into(),
                lines: vec![place, LATER_COMMITS.into(), approval.into(), closed],
            };
        }
        let look = if seen.is_some() { SEEN_THERE } else { NOT_SEEN };
        Self {
            moved: false,
            title: format!("The branch starts from commit {base}"),
            lines: vec![look.into()],
        }
    }

    /// What a screen reader says at the button itself.
    fn consequence(&self, task: &Task) -> String {
        let action = format!(
            "Create {} from {} on the host.",
            task.branch, task.plan.base
        );
        if self.moved {
            format!("{action} {}.", self.title)
        } else {
            action
        }
    }

    fn view(self) -> Stateful<Div> {
        let moved = self.moved;
        // The group says the title, so here it is only drawn.
        let title = div()
            .text_size(px(15.))
            .line_height(px(22.))
            .font_weight(FontWeight::SEMIBOLD)
            .when(moved, |s| s.text_color(rgb(GOLD)))
            .child(self.title.clone());
        let mut body = column()
            .id("branch-start")
            .debug_selector(|| "branch-start".into())
            .role(Aria::Group)
            .aria_label(self.title)
            .w_full()
            .gap(px(4.))
            .when(moved, |s| {
                s.px(px(14.))
                    .py(px(12.))
                    .border_1()
                    .border_color(rgb(GOLD))
                    .rounded(px(6.))
            })
            .child(title);
        for line in self.lines {
            body = body.child(note(line).when(moved, |s| s.text_color(rgb(INK))));
        }
        body
    }
}

/// The attachments that every later revision of this task sends again.
fn sent<'a>(task: &Task, model: &'a Model) -> &'a [SentTray] {
    model
        .trays(&task.id)
        .map(|row| row.sent.as_slice())
        .unwrap_or_default()
}

fn correction_details(open: &Confirmation, draft: &Draft, carried: Option<Stateful<Div>>) -> Div {
    let task = &open.task;
    let Some(route) = &draft.route else {
        return div();
    };
    let next = task.revision + 1;
    let consequence = if matches!(task.phase, Phase::Stopped | Phase::Failed) {
        format!("A new worker starts r{next} with the full replacement.")
    } else {
        format!(
            "Sending withdraws any active work and closes any open branch decision. A new worker starts r{next} with the full replacement."
        )
    };
    let mut body = column().w_full().gap(px(18.)).child(
        div()
            .w_full()
            .text_size(px(16.))
            .line_height(px(24.))
            .child(words(consequence)),
    );
    if files::incomplete_scope(task) && !draft.text.contains("[Source ") {
        body =
            body.child(note("The full request will use all approved files.").text_color(rgb(GOLD)));
    }
    let mut facts = column().w_full().gap(px(4.));
    for (name, value) in [
        ("Repository", open.destination()),
        ("Base", task.plan.base.clone()),
        (
            "Worker",
            format!("{} · {} · {}", route.name, route.model, route.effort),
        ),
        ("Account", format!("{} · {}", route.provider, route.account)),
        ("Paid by", route.payer.clone()),
        ("Destination", route.destination.clone()),
    ] {
        facts = facts.child(
            row()
                .id(name)
                .w_full()
                .items_start()
                .child(note(name).w(px(90.)).flex_none())
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .w_full()
                        .whitespace_normal()
                        .child(words(value)),
                ),
        );
    }
    // What goes along comes before the words, because comparing the words cannot show it.
    body = body
        .child(facts)
        .children(requested_reviewers(task, true))
        .children(carried);
    // Show literal text, including source references and every earlier turn.
    // One scrolling sheet keeps the keyboard and pointer on the same reading path.
    for (label, revision, text) in [
        ("Current request", task.revision, &task.text),
        ("Complete replacement", next, &draft.text),
    ] {
        body = body.child(
            column()
                .id(label)
                .w_full()
                .border_t_1()
                .border_color(rgb(RULE))
                .pt(px(14.))
                .child(
                    row()
                        .child(
                            div()
                                .id("request-heading")
                                .role(Aria::Heading)
                                .aria_level(2)
                                .aria_label(label)
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(label),
                        )
                        .child(note(format!("r{revision}"))),
                )
                .child(
                    div()
                        .w_full()
                        .min_w_0()
                        .whitespace_normal()
                        .text_size(px(15.))
                        .line_height(px(23.))
                        .child(words(text)),
                ),
        );
    }
    body
}

/// How many lines of a folded request stay in view.
pub(super) const FOLDED_LINES: usize = 6;

/// Whether a request is long, so its text is smaller, and whether it folds. `requestSize` in
/// web/diff.mjs has the same limits.
pub(super) fn request_size(text: &str) -> (bool, bool) {
    let chars = text.chars().count();
    let lines = text.trim_end().split('\n').count();
    (chars > 240, chars > 600 || lines > FOLDED_LINES)
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn select_line(
        &mut self,
        digest: &str,
        index: usize,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let live = self.port.borrow();
        if self.editor.marked(cx)
            || self
                .diff
                .as_ref()
                .is_none_or(|d| d.digest != digest || index >= d.len())
            || self.current(live.model()).is_none_or(|t| {
                !self.here.draft.bound_to(t)
                    || t.candidate.as_ref().is_none_or(|c| c.diff != digest)
            })
        {
            return;
        }
        drop(live);
        self.interrupt();
        self.clear_review_range();
        self.here.diff_cursor = index;
        self.here.draft.line = Some(Reference {
            digest: digest.into(),
            line: self.diff.as_ref().map_or(index, |d| d.logical(index).0) + 1,
        });
        self.save(&self.key.clone());
        self.editor.focus(w, cx);
        cx.notify();
    }

    pub(super) fn reference(&self, r: &Reference, task: &Task, cx: &Cx<P>) -> Div {
        let valid = self.here.draft.bound_to(task)
            && task.candidate.as_ref().is_some_and(|c| c.diff == r.digest);
        let line = self
            .diff
            .as_ref()
            .filter(|d| d.digest == r.digest)
            .and_then(|d| d.line(r.line.saturating_sub(1)))
            .filter(|_| valid);
        let reference = format!("r{} · Diff line {} · {}", task.revision, r.line, r.digest);
        let expected = task.binding();
        let original = r.clone();
        let preview = line
            .map(crate::workspace::reader::visible)
            .unwrap_or_else(|| "Earlier change".into());
        row()
            .flex_wrap()
            .child(bracket())
            .child(mono(format!("{}   {preview}", r.line)).flex_1().truncate())
            .child(button(
                "cite",
                "Insert reference",
                line.is_some(),
                cx.listener(move |p, _, w, cx| {
                    let valid = {
                        let live = p.port.borrow();
                        p.current(live.model()).is_some_and(|t| {
                            t.binding() == expected
                                && p.here.draft.bound_to(t)
                                && t.candidate
                                    .as_ref()
                                    .is_some_and(|c| c.diff == original.digest)
                        })
                    };
                    if valid
                        && p.here.draft.line.as_ref() == Some(&original)
                        && p.editor
                            .insert(p.editor.token(cx), &format!(" [{reference}] "), w, cx)
                    {
                        p.here.draft.line = None;
                        p.editor.focus(w, cx);
                        p.changed(cx);
                    }
                }),
            ))
            .child(
                button(
                    "remove",
                    "×",
                    true,
                    cx.listener(|p, _, _, cx| {
                        p.interrupt();
                        p.here.draft.line = None;
                        p.save(&p.key.clone());
                        cx.notify();
                    }),
                )
                .aria_label("Clear line selection"),
            )
    }

    fn ready_for_branch(&self, task: &Task, model: &Model, cx: &App) -> bool {
        let draft = &self.here.draft;
        model.is_live()
            && model.door() == Some(Door::Person)
            && self.key.as_ref() == Some(&task.id)
            && task.queued.is_none()
            && task.blocked.is_none()
            && draft.bound_to(task)
            && !draft.has_edits(task)
            && draft.line.is_none()
            && !self.editor.marked(cx)
            && self.editor.text(cx) == draft.text
            && !self.busy()
            && self.recording.is_none()
            && self.here.transcript.is_none()
            && task
                .candidate
                .as_ref()
                .is_some_and(|c| self.diff.as_ref().is_some_and(|d| d.digest == c.diff))
            && !self.proposal_holds(task)
    }

    pub(super) fn review_actions(&self, task: &Task, model: &Model, wide: bool, cx: &Cx<P>) -> Div {
        let Some(candidate) = &task.candidate else {
            return div();
        };
        let expect = task.binding();
        let digest = candidate.digest.clone();
        let ready = self.ready_for_branch(task, model, cx);
        let local = note(format!("Local branch only · r{}", task.revision))
            .min_w_0()
            .truncate();
        let coverage = if pinned_coverage(task) {
            let warning = if wide {
                "Limited coverage · The check changed or ran without some changed files."
            } else {
                "Limited coverage"
            };
            Some((warning, coverage_reason(task)))
        } else if pinned_no_tests(task) {
            // The proposal line above says whether project tests ran.
            Some(if self.proposal_shown(task) {
                (
                    "Host checked merge markers only",
                    "Proposal tests are separate evidence from this Mac.",
                )
            } else {
                // A browser cannot know what was tested in the Mac app, so this speaks for the host.
                ("Host ran no tests", "Only merge markers were checked.")
            })
        } else {
            None
        };
        let caption = if let Some((warning, reason)) = coverage {
            // Two compact lines fit the height of the existing action buttons.
            column()
                .gap_0()
                .flex_1()
                .min_w(px(118.))
                .child(
                    small()
                        .id("branch-coverage")
                        .debug_selector(|| "branch-coverage".into())
                        .role(Aria::Label)
                        .aria_value(warning)
                        .aria_description(reason)
                        .tooltip(tip(reason))
                        .line_height(px(16.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(GOLD))
                        .child(warning),
                )
                .child(local.text_size(px(12.)).line_height(px(16.)))
        } else {
            local.flex_1()
        };
        let mut actions = row().flex_wrap().justify_between().child(caption);
        if task
            .proofs
            .iter()
            .any(|p| matches!(p.verdict, None | Some(Verdict::Failed)))
            && !matches!(
                task.phase,
                Phase::Checking | Phase::Stopping | Phase::Unknown
            )
        {
            let candidate = digest.clone();
            let expected = expect.clone();
            let remote = task.proofs.iter().any(|proof| {
                proof.kind == ProofKind::Check
                    && proof.id != "merge-markers"
                    && matches!(proof.verdict, None | Some(Verdict::Failed))
            });
            actions = actions.child(
                button(
                    "recheck",
                    "Recheck",
                    model.is_live() && !self.busy() && task.queued.is_none(),
                    cx.listener(move |page, _, _, cx| {
                        page.enqueue(
                            Command::Recheck {
                                expect: expected.clone(),
                                candidate: &candidate,
                            },
                            Intent::Recheck,
                            cx,
                        );
                    }),
                )
                .when(remote, |s| {
                    let warning =
                        "Rechecking sends the listed files again and may incur Cloudflare charges.";
                    s.aria_description(warning).tooltip(tip(warning))
                }),
            );
        }
        if let Some(decision) = &task.decision {
            let id = decision.id.clone();
            let subject = decision.subject.clone();
            let enabled = ready && task.phase == Phase::Deciding;
            let deny = id.clone();
            let expected = expect.clone();
            actions = actions
                .child(button(
                    "deny",
                    "Decline",
                    !self.busy() && model.is_live(),
                    cx.listener(move |p, _, _, cx| {
                        p.enqueue(
                            Command::Deny {
                                expect: expected.clone(),
                                decision: &deny,
                            },
                            Intent::Deny,
                            cx,
                        )
                    }),
                ))
                .child(primary(
                    control(
                        "review-decision",
                        "Review decision…",
                        enabled,
                        cx.listener(move |p, _, w, cx| {
                            let port = p.port.clone();
                            let live = port.borrow();
                            let model = live.model();
                            let Some(task) = p.current(model) else { return };
                            if !p.ready_for_branch(task, model, cx)
                                || task.binding() != expect
                                || task
                                    .decision
                                    .as_ref()
                                    .is_none_or(|d| d.id != id || d.subject != subject)
                            {
                                return;
                            }
                            let Some(confirmation) = Confirmation::open(
                                task,
                                model,
                                Review::Branch { exact: false },
                                cx,
                            ) else {
                                return;
                            };
                            drop(live);
                            p.show(Some(Sheet::Confirm(Box::new(confirmation))), w, cx);
                        }),
                    )
                    .debug_selector(|| "review-decision".into()),
                    enabled,
                ));
        } else if task.queued.is_some() {
            // Keep the evidence and any coverage warning visible. The composer owns dismissal.
            return actions;
        } else if let Some(code) = &task.blocked {
            if let Some(reason) = hold(task, code) {
                actions = actions.child(note(reason.to_owned()));
            }
        } else {
            let enabled = ready && task.phase == Phase::Review;
            actions = actions.child(primary(
                control(
                    "propose",
                    "Create branch…",
                    enabled,
                    cx.listener(move |p, _, _, cx| {
                        {
                            let live = p.port.borrow();
                            let model = live.model();
                            let Some(task) = p.current(model) else { return };
                            if !p.ready_for_branch(task, model, cx)
                                || task.phase != Phase::Review
                                || task.binding() != expect
                                || task.decision.is_some()
                            {
                                return;
                            }
                        }
                        p.enqueue(
                            Command::Propose {
                                expect: expect.clone(),
                                candidate: &digest,
                            },
                            Intent::Propose,
                            cx,
                        );
                    }),
                )
                .debug_selector(|| "create-branch".into()),
                enabled,
            ));
        }
        actions
    }

    pub(super) fn review_correction(&mut self, window: &mut Window, cx: &mut Cx<P>) {
        let live = self.port.borrow();
        let model = live.model();
        let Some(task) = self.current(model) else {
            return;
        };
        let review = Review::Correction {
            draft: Box::new(self.here.draft.clone()),
            token: self.editor.token(cx),
            carried: sent(task, model).to_vec(),
        };
        let Some(open) = Confirmation::open(task, model, review, cx) else {
            return;
        };
        if !self.confirmation_current(&open, model, cx) {
            return;
        }
        drop(live);
        self.show(Some(Sheet::Confirm(Box::new(open))), window, cx);
    }

    /// Opens the confirmation of one test run. It starts nothing.
    pub(super) fn review_proposal_test(&mut self, window: &mut Window, cx: &mut Cx<P>) {
        let port = self.port.clone();
        let live = port.borrow();
        let model = live.model();
        let Some(task) = self.current(model) else {
            return;
        };
        let Some(identity) = proposal::Identity::of(task) else {
            return;
        };
        let Some(open) = Confirmation::open(task, model, Review::Test(identity), cx) else {
            return;
        };
        if !self.confirmation_current(&open, model, cx) {
            return;
        }
        // The digest fixes this text, so one look is enough for as long as the sheet is current.
        if self
            .diff
            .as_ref()
            .is_none_or(|diff| proposal::excluded(diff.text()))
        {
            self.here.message = Some(proposal::REFUSED.into());
            cx.notify();
            return;
        }
        drop(live);
        self.show(Some(Sheet::Confirm(Box::new(open))), window, cx);
    }

    /// Opens the confirmation of one copy. Nothing reaches the clipboard here.
    pub(super) fn review_patch_copy(&mut self, window: &mut Window, cx: &mut Cx<P>) {
        let port = self.port.clone();
        let live = port.borrow();
        let model = live.model();
        let Some(task) = self.current(model) else {
            return;
        };
        let Some(held) = self.patch_offer(task) else {
            return;
        };
        let review = Review::Copy {
            held,
            copied: false,
        };
        let Some(open) = Confirmation::open(task, model, review, cx) else {
            return;
        };
        if !self.confirmation_current(&open, model, cx) {
            return;
        }
        let whole = self.whole_patch(task).is_some();
        drop(live);
        if whole {
            self.show(Some(Sheet::Confirm(Box::new(open))), window, cx);
        } else {
            self.refuse_patch(cx);
        }
    }

    /// The press on that confirmation. Nothing else puts a patch on the clipboard, and it changes
    /// neither the record of the test nor the hold.
    fn copy_patch(
        &mut self,
        task: &Task,
        held: &proposal::Evidence,
        window: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let Some(patch) = self.whole_patch(task).map(str::to_owned) else {
            self.refuse_patch(cx);
            return;
        };
        cx.write_to_clipboard(ClipboardItem::new_string(patch));
        let review = Review::Copy {
            held: held.clone(),
            copied: true,
        };
        let done = Confirmation::open(task, self.port.borrow().model(), review, cx);
        if let Some(done) = done {
            // Its heading takes the focus, so a screen reader says that the patch was copied.
            self.show(Some(Sheet::Confirm(Box::new(done))), window, cx);
        }
    }

    // A projection can change between drawing the button and receiving its click.
    // Recheck the snapshot, including same-revision work, at both boundaries.
    pub(super) fn confirmation_current(
        &self,
        open: &Confirmation,
        model: &Model,
        cx: &App,
    ) -> bool {
        let task = &open.task;
        model.is_live()
            && model.door() == Some(Door::Person)
            && model.resume().is_some_and(|r| r.epoch == open.epoch)
            && model.repo(&task.plan.repo) == open.repository.as_ref()
            && self.current(model) == Some(task)
            && match &open.review {
                Review::Branch { .. } => {
                    task.decision.is_some()
                        && task.phase == Phase::Deciding
                        && self.ready_for_branch(task, model, cx)
                }
                Review::Correction {
                    draft,
                    token,
                    carried,
                } => {
                    !draft.follow_up
                        && draft.has_edits(task)
                        && carried.as_slice() == sent(task, model)
                        && draft.as_ref() == &self.here.draft
                        && *token == self.editor.token(cx)
                        && self.editor.text(cx) == draft.text
                        && self.blocked(model, Delivery::Now, cx).is_none()
                }
                Review::Test(identity) => {
                    proposal::Identity::of(task).as_ref() == Some(identity)
                        && self.proposal_block(task, model).is_none()
                }
                Review::Copy { held, .. } => {
                    self.patch_offer(task).as_ref() == Some(held)
                        && self.patch_block(task, model).is_none()
                }
            }
    }

    fn branch_details(&self, open: &Confirmation, exact: bool, cx: &Cx<P>) -> Div {
        let task = &open.task;
        let (Some(candidate), Some(decision)) = (&task.candidate, &task.decision) else {
            return div();
        };
        let mut body = column().w_full().gap(px(12.))
            .child(div().text_size(px(17.)).line_height(px(26.))
                .child(words("Create a new local branch from this sealed change. Your checkout stays as it is. Nothing is pushed.")))
            .child(BranchStart::of(open).view())
            .child(note(open.destination()))
            .child(mono(&task.branch).w_full().min_w_0().whitespace_normal().font_weight(FontWeight::MEDIUM))
            .child(note(format!("Task {} · r{} · Requested by {}", task.id, task.revision, decision.by)))
            .child(words(&task.text))
            .child(evidence_with_caption(task, self.proposal_shown(task)))
            .child(self.proposal_basis(task).view());
        // The decision is about the words above. The identifiers are for whoever compares them.
        let label = if exact {
            "Hide exact identifiers"
        } else {
            "Show exact identifiers"
        };
        body = body.child(row().child(button(
            "exact",
            label,
            true,
            cx.listener(|p, _, _, cx| {
                if let Some(Sheet::Confirm(open)) = &mut p.sheet
                    && let Review::Branch { exact } = &mut open.review
                {
                    *exact = !*exact;
                    cx.notify();
                }
            }),
        )));
        let identifiers = [
            ("Exact base", &task.plan.base),
            ("Change", &candidate.digest),
            ("Tree", &candidate.tree),
            ("Diff", &candidate.diff),
            ("Decision", &decision.id),
            ("Subject", &decision.subject),
        ];
        for (name, value) in identifiers.into_iter().filter(|_| exact) {
            // Keep tokens intact for assistive technology. An explicit width
            // lets GPUI wrap an unbroken digest at grapheme boundaries.
            body = body.child(
                column()
                    .id(name)
                    .role(Aria::Group)
                    .aria_label(format!("{name} {value}"))
                    .w_full()
                    .gap(px(2.))
                    .child(small().child(name))
                    .child(
                        code()
                            .w_full()
                            .min_w_0()
                            .whitespace_normal()
                            .child(value.clone()),
                    ),
            );
        }
        body
    }

    pub(super) fn confirmation(&self, open: &Confirmation, model: &Model, cx: &Cx<P>) -> Div {
        if !self.confirmation_current(open, model, cx) {
            return note(open.stale_message()).text_color(rgb(RED));
        }
        if let Review::Copy { copied: true, .. } = open.review {
            return self.patch_copied(&open.task, model, cx);
        }
        let (mut body, id, label, cancel, description) = match &open.review {
            Review::Branch { exact } => (
                self.branch_details(open, *exact, cx),
                "confirm-local",
                "Create local branch",
                "Cancel",
                format!(
                    "{} {}",
                    BranchStart::of(open).consequence(&open.task),
                    self.proposal_basis(&open.task).consequence()
                ),
            ),
            Review::Correction { draft, .. } => (
                correction_details(open, draft, self.correction_carries(&open.task, model, cx)),
                "send-correction",
                "Send correction",
                "Keep editing",
                format!("Replace the full request for r{}.", open.task.revision),
            ),
            Review::Test(identity) => (
                proposal::details(identity, open.destination()),
                "confirm-test",
                "Test proposal",
                "Cancel",
                format!("Run {} on this exact change.", proposal::COMMAND),
            ),
            Review::Copy { held, .. } => (
                self.patch_details(&open.task, &held.identity, open.destination()),
                "confirm-copy",
                "Copy patch",
                "Cancel",
                format!(
                    "Put the whole patch of r{} on the clipboard. No branch is created.",
                    open.task.revision
                ),
            ),
        };
        // A branch rests on this context. A correction names all of it above its words.
        if matches!(open.review, Review::Branch { .. }) {
            body = body.children(self.attached_line(&open.task, model));
        }
        let retry = "Release any held keys. Click once, press Return or Space, or activate with a screen reader.";
        if open.retry {
            body = body.child(note(retry).text_color(rgb(RED)));
        }
        let press = primary(control(id, label, true, cx.listener(Self::press)), true)
            .debug_selector(move || id.into())
            .aria_description(if open.retry {
                retry.into()
            } else {
                description
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|p, ev: &MouseDownEvent, w, cx| {
                    let valid = !ev.first_mouse && ev.click_count == 1 && !ev.modifiers.modified();
                    p.arm(valid.then_some(Gesture::Mouse), w, cx);
                }),
            )
            .on_key_down(cx.listener(|p, ev: &KeyDownEvent, w, cx| {
                let gesture = match ev.keystroke.key.as_str() {
                    "enter" => Some(Gesture::Enter),
                    "space" => Some(Gesture::Space),
                    _ => None,
                };
                let clean = !ev.is_held && !ev.keystroke.modifiers.modified();
                p.arm(gesture.filter(|_| clean), w, cx);
            }));
        body.child(
            row()
                .justify_end()
                .flex_wrap()
                .child(button(
                    "cancel",
                    cancel,
                    true,
                    cx.listener(|p, _, w, cx| p.show(None, w, cx)),
                ))
                .child(press),
        )
    }

    fn arm(&mut self, gesture: Option<Gesture>, window: &Window, cx: &App) {
        if let Some(Sheet::Confirm(open)) = &mut self.sheet {
            open.gesture = gesture.filter(|_| window.is_window_active() && (open.ready)(cx));
        }
    }

    fn press(&mut self, ev: &ClickEvent, w: &mut Window, cx: &mut Cx<P>) {
        let Some(Sheet::Confirm(open)) = &mut self.sheet else {
            return;
        };
        let gesture = open.gesture.take();
        let fresh = match ev {
            ClickEvent::Mouse(m) => {
                gesture == Some(Gesture::Mouse)
                    && m.up.button == MouseButton::Left
                    && m.up.click_count == 1
            }
            ClickEvent::Keyboard(k) => matches!(
                (gesture, k.button),
                (Some(Gesture::Enter), KeyboardButton::Enter)
                    | (Some(Gesture::Space), KeyboardButton::Space)
            ),
            // GPUI 0.3.0 sends recognized taps and AccessKit Click through
            // MouseDown/MouseUp. Never infer a fresh press from a bare release.
            ClickEvent::Touch(t) => {
                gesture == Some(Gesture::Mouse) && t.tap_count == 1 && !t.long_press
            }
        };
        if !fresh || ev.modifiers().modified() || !w.is_window_active() || !(open.ready)(cx) {
            open.retry = true;
            cx.notify();
            return;
        }
        let Some(Sheet::Confirm(open)) = self.sheet.take() else {
            return;
        };
        let valid = {
            let live = self.port.borrow();
            let model = live.model();
            self.confirmation_current(&open, model, cx)
        };
        self.show(None, w, cx);
        if !valid {
            self.here.message = Some(open.stale_message().into());
            return;
        }
        let expect = open.task.binding();
        match &open.review {
            Review::Branch { .. } => {
                let Some(d) = &open.task.decision else { return };
                self.enqueue(
                    Command::Press {
                        expect,
                        decision: &d.id,
                        subject: &d.subject,
                    },
                    Intent::Press,
                    cx,
                );
            }
            Review::Correction { draft, .. } => {
                let Some(route) = &draft.route else { return };
                self.enqueue(
                    Command::Revise {
                        expect,
                        route: &route.id,
                        text: &draft.text,
                    },
                    Intent::Submit(draft.clone()),
                    cx,
                );
            }
            Review::Test(identity) => self.start_proposal_test(identity, cx),
            Review::Copy { held, .. } => self.copy_patch(&open.task, held, w, cx),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::patch::Kind;

    #[test]
    fn the_place_of_a_diff_line_decides_what_it_is() {
        let patch = "diff --git a/q.sql b/q.sql\nindex 1..2 100644\n--- a/q.sql\n+++ b/q.sql\n\
            @@ -1,3 +1,3 @@\n--- old comment\n+++ counter\n same\n-gone\n\\ No newline at end of file\n\
            diff --git a/r b/r\nnew file mode 100644\n--- /dev/null\n+++ b/r\n@@ -0,0 +1 @@\n+x";
        let diff = Diff::new("d".into(), patch.into());
        use Kind::*;
        assert_eq!(
            diff.kinds,
            [
                File, Heading, Heading, Heading, Hunk, Removed, Added, Same, Removed, Marker, File,
                Heading, Heading, Heading, Hunk, Added
            ]
        );
        assert_eq!(diff.kinds.len(), diff.starts.len());
        assert_eq!(diff.line(5), Some("--- old comment"));
        assert_eq!(diff.line(diff.widest), Some("\\ No newline at end of file"));
        assert_eq!(diff.line(16), None);
    }

    #[test]
    fn a_request_shrinks_and_folds_only_past_its_limits() {
        for (text, size) in [
            ("😀".repeat(240), (false, false)),
            ("😀".repeat(241), (true, false)),
            ("😀".repeat(600), (true, false)),
            ("😀".repeat(601), (true, true)),
            (["line"; 6].join("\n"), (false, false)),
            ("line\n".repeat(6), (false, false)),
            (["line"; 7].join("\n"), (false, true)),
        ] {
            assert_eq!(request_size(&text), size, "{text:?}");
        }
    }

    /// The drawn text and the part of it that each range covers.
    fn split(note: &str) -> (String, Vec<String>) {
        let (text, ranges) = names(note);
        let found = ranges
            .into_iter()
            .map(|range| text[range].to_owned())
            .collect();
        (text, found)
    }

    #[test]
    fn a_name_between_backticks_loses_them() {
        for (note, text, found) in [
            ("", "", vec![]),
            ("No names here.", "No names here.", vec![]),
            ("`all`", "all", vec!["all"]),
            ("Pass `--all`.", "Pass --all.", vec!["--all"]),
            (
                "Moved `parse` to `lib.rs`.",
                "Moved parse to lib.rs.",
                vec!["parse", "lib.rs"],
            ),
            ("`a``b`", "ab", vec!["a", "b"]),
            ("Größe → `naïve_é` ✓", "Größe → naïve_é ✓", vec!["naïve_é"]),
            ("One\n`two`\nthree", "One\ntwo\nthree", vec!["two"]),
        ] {
            let found: Vec<String> = found.into_iter().map(str::to_owned).collect();
            assert_eq!(split(note), (text.to_owned(), found), "{note:?}");
        }
    }

    #[test]
    fn every_other_backtick_stays() {
        for note in [
            "`",
            "a ` b",
            "``",
            "an empty `` name",
            "`two\nlines`",
            "```\n",
        ] {
            assert_eq!(split(note), (note.to_owned(), vec![]), "{note:?}");
        }
        assert_eq!(
            split("`open\n`name` and `"),
            ("`open\nname and `".to_owned(), vec!["name".to_owned()])
        );
        assert_eq!(split("``x``"), ("`x`".to_owned(), vec!["x".to_owned()]));
    }
}
