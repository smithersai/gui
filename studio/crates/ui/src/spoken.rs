//! Read a short status only on an explicit local action. The summary contains
//! enums and counts, never text from a person, a repository or a worker.

use super::*;
use gpui::KeyDownEvent;
use studio_model::{ProofKind, Status, Verdict};

pub(super) struct Playback {
    id: u64,
    answer: Answer,
}

enum Answer {
    Status(Summary),
    Recap(Rc<Recap>),
}

// Keep the identity separate from the formatter. Two different revisions or
// even unrelated changes can have identical totals.
#[derive(PartialEq, Eq)]
pub(super) struct Recap {
    scope: Option<voice::Scope>,
    subject: Option<Subject>,
    candidate: Option<(String, String)>,
    totals: Option<patch::Totals>,
}

fn change_words(totals: Option<patch::Totals>) -> String {
    let Some(patch::Totals {
        files,
        added,
        removed,
    }) = totals
    else {
        return "No change summary is ready.".into();
    };
    let file = if files == 1 { "file" } else { "files" };
    let line = |n| if n == 1 { "line" } else { "lines" };
    format!(
        "{files} {file} changed. {added} {} added. {removed} {} removed.",
        line(added),
        line(removed)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Summary {
    LocalDraft,
    Offline,
    Syncing,
    Stale,
    Unlisted,
    Empty,
    Overview {
        waiting: usize,
        unfinished: usize,
        paused_repos: usize,
    },
    Current {
        phase: Phase,
        repo_paused: bool,
        // Cancels playback if the scope changes, even in the same phase.
        revision: u64,
        checks: Checks,
        /// A test of exactly this change that this app knows about. A new state cancels playback too.
        proposal: Option<(&'static str, bool)>,
        held: Option<bool>,
    },
}

// Only the repository is marked. A sibling task can still be running.
fn paused_repos(model: &Model) -> usize {
    model
        .repos()
        .iter()
        .filter(|repo| controls::cloud_paused(model, repo))
        .count()
}

fn repo_paused(model: &Model, task: &Task) -> bool {
    model
        .repo(&task.plan.repo)
        .is_some_and(|repo| controls::cloud_paused(model, repo))
}

pub(super) fn attention_phase(model: &Model, task: &Task) -> &'static str {
    match task.phase {
        Phase::Starting | Phase::Working | Phase::Checking if repo_paused(model, task) => {
            "Unfinished"
        }
        _ => controls::phase(task),
    }
}

fn cloud_notice(scope: &str) -> String {
    format!(
        "Cloud scheduling or result confirmation is paused for {scope}. In the terminal running Studio, type RETRY in all caps, then press Return. This can start queued jobs without repeating finished work."
    )
}

pub(super) fn paused_overview(model: &Model) -> String {
    match paused_repos(model) {
        0 => String::new(),
        count => Summary::overview(model, count).words(),
    }
}

fn add_sentence(status: &mut String, sentence: &str) {
    if !sentence.is_empty() {
        if !status.is_empty() {
            status.push(' ');
        }
        status.push_str(sentence);
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Checks {
    issue: Option<review::CheckIssue>,
    paired_scan: Option<&'static str>,
    review: Option<review::ModelReview>,
    inspect: bool,
    markers_only: bool,
    total: usize,
    passed: usize,
    limited: usize,
    limited_log: bool,
    failed: usize,
    failed_review: bool,
}

impl Checks {
    fn for_task(task: &Task) -> Self {
        let mut counts = Self {
            issue: review::CheckIssue::of(task),
            paired_scan: review::marker_review(task).map(|(scan, _)| scan),
            review: review::model_review(task),
            inspect: matches!(
                task.blocked.as_deref(),
                Some("proof_failed" | "proof_missing")
            ),
            markers_only: review::markers_only(task),
            ..Self::default()
        };
        for proof in &task.proofs {
            if proof.kind != ProofKind::Check {
                counts.failed_review |=
                    proof.id != "model-review" && proof.verdict == Some(Verdict::Failed);
                continue;
            }
            counts.total += 1;
            match proof.verdict {
                Some(Verdict::Passed) => counts.passed += 1,
                Some(Verdict::Consistent) => {
                    counts.limited += 1;
                    counts.limited_log |= proof.log.is_some();
                }
                Some(Verdict::Failed) => counts.failed += 1,
                None => {}
            }
        }
        counts
    }

    fn sentence(self) -> String {
        let mut words = self.checks();
        if let Some(review) = self.review {
            words.push_str(&format!(" {} {}.", review.kind, review.result));
            if self.inspect {
                words.push_str(" Open Evidence to inspect the results.");
            }
        }
        words
    }

    fn checks(self) -> String {
        if let Some(scan) = self.paired_scan {
            return format!(" {scan}. The host ran no project tests.");
        }
        if self.markers_only {
            return match (self.passed, self.failed) {
                // The host alone. What was tested on this Mac follows as a sentence of its own.
                (1, _) => " No new merge markers. The host ran no tests.".into(),
                (_, 1) => " Merge markers were found. The host ran no tests.".into(),
                _ => " The merge marker check has no result.".into(),
            };
        }
        let mut issues = String::new();
        if self.failed == 1 {
            issues.push_str(" One required check failed.");
        } else if self.failed > 1 {
            issues.push_str(&format!(" {} required checks failed.", self.failed));
        }
        if self.failed_review {
            issues.push_str(" A required review failed.");
        }
        if self.limited > 0 {
            if self.limited == 1 {
                issues.push_str(" One check passed with limited coverage.");
            } else {
                issues.push_str(&format!(
                    " {} checks passed with limited coverage.",
                    self.limited
                ));
            }
            if self.limited_log {
                issues.push_str(" See the log in Evidence.");
            }
        }
        if !issues.is_empty() {
            return issues;
        }
        match (self.passed, self.total) {
            (_, 0) => String::new(),
            (1, 1) => " One required check passed.".into(),
            (0, 1) => " One required check is pending.".into(),
            (passed, total) => format!(" {passed} of {total} required checks passed."),
        }
    }
}

impl Summary {
    fn read(model: &Model, task: Option<&str>) -> Self {
        // A disconnected model retains old rows. Never read them as live.
        match model.status() {
            Status::Offline => return Self::Offline,
            Status::Syncing => return Self::Syncing,
            Status::Stale(_) => return Self::Stale,
            Status::Live => {}
        }
        if let Some(id) = task {
            let Some(task) = model.task(id) else {
                return Self::Unlisted;
            };
            return Self::Current {
                phase: task.phase,
                repo_paused: repo_paused(model, task),
                revision: task.revision,
                checks: Checks::for_task(task),
                // The row of the host says nothing about it. See `spoken_summary`.
                proposal: None,
                held: task.queued.as_ref().map(|queued| queued.held),
            };
        }
        Self::overview(model, paused_repos(model))
    }

    fn overview(model: &Model, paused_repos: usize) -> Self {
        if model.tasks().is_empty() && paused_repos == 0 {
            return Self::Empty;
        }
        let (mut waiting, mut unfinished) = (0, 0);
        let attention = controls::Attention::new(model);
        for task in model.tasks() {
            // A task can keep running while its suggested view awaits review.
            waiting += usize::from(attention.needs_you(task));
            if matches!(
                task.phase,
                Phase::Starting
                    | Phase::Working
                    | Phase::Checking
                    | Phase::Applying
                    | Phase::Stopping
            ) {
                unfinished += 1;
            }
        }
        Self::Overview {
            waiting,
            unfinished,
            paused_repos,
        }
    }

    fn words(self) -> String {
        match self {
            Self::LocalDraft => "Local draft. Set up a workspace to start work.".into(),
            Self::Offline => "Offline. Current status is unavailable.".into(),
            Self::Syncing => "Syncing. Current status is unavailable.".into(),
            Self::Stale => "Status is out of date. Reconnect for an update.".into(),
            Self::Unlisted => "This task is no longer listed.".into(),
            Self::Empty => "No tasks yet.".into(),
            Self::Overview {
                waiting,
                unfinished,
                paused_repos,
            } => {
                let mut status = match paused_repos {
                    0 => String::new(),
                    1 => cloud_notice("one repository"),
                    n => cloud_notice(&format!("{n} repositories")),
                };
                match waiting {
                    0 if paused_repos > 0 => {}
                    0 => status.push_str("No tasks need your attention."),
                    1 => add_sentence(&mut status, "One task needs your attention."),
                    n => add_sentence(&mut status, &format!("{n} tasks need your attention.")),
                }
                let state = if paused_repos == 0 {
                    "in progress"
                } else {
                    "unfinished"
                };
                match unfinished {
                    0 => {}
                    1 => status.push_str(&format!(" One task is {state}.")),
                    n => status.push_str(&format!(" {n} tasks are {state}.")),
                }
                status
            }
            Self::Current {
                phase,
                repo_paused,
                checks,
                proposal,
                held,
                ..
            } => {
                let mut status = if repo_paused {
                    cloud_notice("this repository")
                } else {
                    String::new()
                };
                let follow_up = match held {
                    Some(true) => {
                        " A follow-up is on hold. It won’t run automatically. Copy what you need before removing it."
                    }
                    Some(false) => " A follow-up is queued.",
                    None => "",
                };
                if let Some(issue) = checks.issue {
                    add_sentence(&mut status, issue.advice());
                    status.push_str(follow_up);
                    return status;
                }
                let state = match phase {
                    Phase::Starting | Phase::Working | Phase::Checking if repo_paused => {
                        "This task is unfinished."
                    }
                    Phase::Starting => "This task is starting.",
                    Phase::Working => "This task is in progress.",
                    Phase::Checking => "Checking the changes.",
                    Phase::Review => "This task needs review.",
                    Phase::Deciding => "This task needs your decision.",
                    Phase::Applying => "Creating a local branch.",
                    Phase::Applied => "A local branch was created.",
                    Phase::Stopping => "This task is stopping.",
                    Phase::Stopped => "This task has stopped.",
                    Phase::Failed => "This task failed.",
                    Phase::Unknown => "The outcome of this task is unknown.",
                };
                add_sentence(&mut status, state);
                if matches!(phase, Phase::Checking | Phase::Review | Phase::Deciding) {
                    status.push_str(&checks.sentence());
                    if let Some((words, hold)) = proposal {
                        add_sentence(&mut status, words);
                        if hold {
                            status.push_str(" Branch creation is on hold.");
                        }
                    }
                }
                status.push_str(follow_up);
                status
            }
        }
    }
}

fn shortcut(e: &KeyDownEvent) -> bool {
    let m = e.keystroke.modifiers;
    e.keystroke.key == "f8" && m.shift && !m.alt && !m.platform && !m.control
}

impl<P: Port> WorkingPage<P> {
    fn spoken_summary(&self, model: &Model) -> Summary {
        if self.local_draft.is_some() {
            return Summary::LocalDraft;
        }
        let task = if matches!(self.sheet, Some(Sheet::Work)) {
            None
        } else {
            self.key.as_deref()
        };
        let mut summary = Summary::read(model, task);
        if let Summary::Current { proposal, .. } = &mut summary {
            *proposal = task
                .and_then(|id| model.task(id))
                .and_then(|task| self.proposal_evidence(task))
                .map(|evidence| evidence.spoken());
        }
        summary
    }

    /// The same local answer remains visible with the speaker disabled.
    pub(super) fn status_words(&self, model: &Model) -> String {
        self.spoken_summary(model).words()
    }

    fn recap(&self, model: &Model) -> Recap {
        let scope = voice::Scope::current(model, &self.here.draft);
        let task = self.current(model);
        let candidate = task.and_then(|t| t.candidate.as_ref());
        let totals = candidate.and_then(|c| {
            let diff = self.diff.as_ref()?;
            if !model.is_live()
                || model.door() != Some(Door::Person)
                || scope.is_none()
                || self.local_draft.is_some()
                || !self.here.draft.bound_to(task?)
                || diff.digest != c.diff
                || self.blob.is_some()
            {
                return None;
            }
            diff.totals
        });
        Recap {
            scope,
            subject: task.map(Task::binding),
            candidate: candidate.map(|c| (c.digest.clone(), c.diff.clone())),
            totals,
        }
    }

    pub(super) fn recap_words(&self, model: &Model, heard: &Recap) -> String {
        // A later load must not quietly replace the answer to a past question.
        if self.recap(model) == *heard {
            change_words(heard.totals)
        } else {
            change_words(None)
        }
    }

    pub(super) fn read_recap(&mut self, w: &mut Window, cx: &mut Cx<P>) -> Rc<Recap> {
        let answer = Rc::new(self.recap(self.port.borrow().model()));
        self.read_aloud(Some(answer.clone()), w, cx);
        answer
    }

    pub(super) fn toggle_status(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        self.read_aloud(None, w, cx);
    }

    /// Called only by a speaker activation, keyboard shortcut or explicit voice request.
    fn read_aloud(&mut self, recap: Option<Rc<Recap>>, w: &mut Window, cx: &mut Cx<P>) {
        if self.reading.is_some() {
            self.silence();
            cx.notify();
            return;
        }
        if !w.is_window_active()
            || !w.is_visible()
            || self.recording.is_some()
            || !matches!(self.sheet, None | Some(Sheet::Work))
            || self.editor.marked(cx)
            || self.search.marked(cx)
            || self.files_marked(cx)
        {
            return;
        }
        let answer = {
            let live = self.port.borrow();
            if !live.can_speak() {
                return;
            }
            match recap {
                Some(snapshot) => Answer::Recap(snapshot),
                None => Answer::Status(self.spoken_summary(live.model())),
            }
        };
        let words = match &answer {
            Answer::Status(summary) => summary.words(),
            Answer::Recap(snapshot) => change_words(snapshot.totals),
        };
        self.sequence += 1;
        let id = self.sequence;
        let result = self.port.borrow_mut().speak(id, &words);
        if result.is_ok() {
            self.reading = Some(Playback { id, answer });
        } else {
            self.speech_problem();
        }
        cx.notify();
    }

    pub(super) fn silence(&mut self) {
        if self.reading.take().is_some() {
            self.port.borrow_mut().silence();
        }
    }

    pub(super) fn spoken(&mut self, id: u64, result: Result<(), String>) {
        if self.reading.take_if(|active| active.id == id).is_some() && result.is_err() {
            self.speech_problem();
        }
    }

    fn speech_problem(&mut self) {
        // Do not surface a local process error or replace a host warning.
        self.notice
            .get_or_insert_with(|| "Could not read status aloud. Try again.".into());
    }

    /// A host update may end an obsolete summary. It never starts another.
    pub(super) fn check_playback(&mut self) {
        let Some(active) = &self.reading else { return };
        let obsolete = {
            let live = self.port.borrow();
            !live.can_speak()
                || match &active.answer {
                    Answer::Status(summary) => *summary != self.spoken_summary(live.model()),
                    Answer::Recap(snapshot) => **snapshot != self.recap(live.model()),
                }
        };
        if obsolete {
            self.silence();
        }
    }

    /// Typing interrupts playback without consuming the edit. Leave Tab and
    /// keyboard activation of the stop control available to assistive users.
    pub(super) fn status_keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        if shortcut(e) && matches!(self.sheet, None | Some(Sheet::Work)) {
            if !e.is_held {
                self.toggle_status(w, cx);
            }
            w.prevent_default();
            cx.stop_propagation();
            return;
        }
        if self.reading.is_none() {
            return;
        }
        let key = e.keystroke.key.as_str();
        if key == "tab" || (matches!(key, "enter" | "space") && self.speaker_focus.is_focused(w)) {
            return;
        }
        if key == "escape" {
            w.prevent_default();
            cx.stop_propagation();
            if e.is_held {
                return;
            }
        }
        self.silence();
        cx.notify();
    }
}

#[cfg(all(test, unix))]
#[path = "spoken_tests.rs"]
mod tests;
