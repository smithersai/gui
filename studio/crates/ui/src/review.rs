use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::controls::*;
use gpui::{
    ClickEvent, Div, FontFeatures, FontWeight, HighlightStyle, KeyDownEvent, KeyboardButton,
    MouseButton, MouseDownEvent, Role as Aria, Stateful, StyledText, div, px, rgb,
};
use studio_model::{Flow, ProofKind, Repo, RunStatus, Verdict};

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

/// These are the two built-in results, not a project test run. Name only the
/// known pair. Never insert an arbitrary proof id into the spoken summary.
pub(super) fn default_pair_passed(task: &Task) -> bool {
    let e = task.evidence;
    (e.checks, e.passed, e.consistent, e.reviews) == (1, 1, 0, 1)
        && task.proofs.len() == 2
        && task
            .proofs
            .iter()
            .all(|p| p.verdict == Some(Verdict::Passed))
        && task
            .proofs
            .iter()
            .any(|p| p.kind == ProofKind::Check && p.id == "merge-markers")
        && task
            .proofs
            .iter()
            .any(|p| p.kind == ProofKind::Review && p.id == "model-review")
}

pub(super) fn summary(task: &Task) -> String {
    let e = task.evidence;
    let checks = if e.checks == 0 {
        "No required checks".into()
    } else {
        let check = if e.checks == 1 { "check" } else { "checks" };
        let definition = if e.consistent == 1 {
            "definition"
        } else {
            "definitions"
        };
        format!(
            "{} of {} {check} passed unchanged · {} passed with changed {definition}",
            e.passed, e.checks, e.consistent
        )
    };
    let review = if e.reviews == 1 { "review" } else { "reviews" };
    let failure = if e.failures == 1 {
        "failure"
    } else {
        "failures"
    };
    format!(
        "{checks} · {} {review} passed · {} independent · {} earlier {failure}",
        e.reviews, e.independent, e.failures
    )
}

/// Pure projection views. They can be used without the port or the working page.
pub fn evidence(task: &Task) -> Div {
    let mut body = column().child(
        row()
            .justify_between()
            .flex_wrap()
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .child(words(format!("Evidence · r{}", task.revision))),
            )
            .child(note(summary(task))),
    );
    for (index, proof) in task.proofs.iter().enumerate() {
        let kind = match proof.kind {
            ProofKind::Check => "Check",
            ProofKind::Review if proof.independent => "Independent review",
            ProofKind::Review => "Shared-provider review",
        };
        let (label, color) = match proof.verdict {
            Some(Verdict::Passed) => ("Passed", GREEN),
            Some(Verdict::Consistent) => ("Passed · Definition changed", DIM),
            Some(Verdict::Failed) => ("Failed", RED),
            None => ("Unchecked", DIM),
        };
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
    if let Some(problem) = task.problem_text() {
        body = body.child(note(problem).text_color(rgb(RED)));
    }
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
        "outcome_unknown" => {
            "Studio is checking what happened. New work can start when the check ends."
        }
        "busy" if task.runs.iter().any(|run| run.withdrawn) => {
            "Earlier workers have not confirmed they stopped. Branch creation is on hold."
        }
        "busy" => "The required evidence is not complete yet.",
        "stopped" => "Work was stopped. Send the request again to start a new revision.",
        "proof_failed" => {
            "Required evidence failed. Read the results, then recheck or change the request."
        }
        "proof_missing" => "Required evidence is incomplete. Recheck the missing results.",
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

pub(super) struct Confirmation {
    task: Task,
    epoch: String,
    repository: Option<Repo>,
    ready: Box<dyn Fn(&App) -> bool>,
    gesture: Option<Gesture>,
    retry: bool,
    exact: bool,
}

impl Confirmation {
    fn open(task: &Task, epoch: String, repository: Option<Repo>, cx: &App) -> Self {
        let entered = cx.background_executor().now();
        Self {
            task: task.clone(),
            epoch,
            repository,
            gesture: None,
            retry: false,
            exact: false,
            ready: Box::new(move |cx| {
                cx.background_executor().now() - entered >= Duration::from_millis(400)
            }),
        }
    }

    pub fn matches(&self, model: &Model, task: Option<&Task>) -> bool {
        model.is_live()
            && model.door() == Some(Door::Person)
            && model.resume().is_some_and(|r| r.epoch == self.epoch)
            && model.repo(&self.task.plan.repo) == self.repository.as_ref()
            && task == Some(&self.task)
            && self.task.decision.is_some()
            && self.task.blocked.is_none()
            && self.task.phase == Phase::Deciding
    }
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
            && task.blocked.is_none()
            && draft.bound_to(task)
            && draft.text == task.text
            && !self.editor.marked(cx)
            && self.editor.text(cx) == task.text
            && !self.busy()
            && self.recording.is_none()
            && self.here.transcript.is_none()
            && task
                .candidate
                .as_ref()
                .is_some_and(|c| self.diff.as_ref().is_some_and(|d| d.digest == c.diff))
    }

    pub(super) fn review_actions(&self, task: &Task, model: &Model, cx: &Cx<P>) -> Div {
        let Some(candidate) = &task.candidate else {
            return div();
        };
        let expect = task.binding();
        let digest = candidate.digest.clone();
        let ready = self.ready_for_branch(task, model, cx);
        let mut actions = row().flex_wrap().justify_between().child(
            note(format!("Local branch only · r{}", task.revision))
                .min_w_0()
                .flex_1()
                .truncate(),
        );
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
            actions = actions.child(button(
                "recheck",
                "Recheck",
                model.is_live() && !self.busy(),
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
            ));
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
                            let Some(epoch) = model.resume().map(|r| r.epoch.clone()) else {
                                return;
                            };
                            if !p.ready_for_branch(task, model, cx)
                                || task.binding() != expect
                                || task
                                    .decision
                                    .as_ref()
                                    .is_none_or(|d| d.id != id || d.subject != subject)
                            {
                                return;
                            }
                            let repo = model.repo(&task.plan.repo).cloned();
                            let confirmation = Confirmation::open(task, epoch, repo, cx);
                            drop(live);
                            p.show(Some(Sheet::Confirm(Box::new(confirmation))), w, cx);
                        }),
                    ),
                    enabled,
                ));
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
                ),
                enabled,
            ));
        }
        actions
    }

    pub(super) fn confirmation(&self, open: &Confirmation, cx: &Cx<P>) -> Div {
        let task = &open.task;
        let (Some(candidate), Some(decision)) = (&task.candidate, &task.decision) else {
            return div();
        };
        let repo = open.repository.as_ref();
        let destination = repo.map_or_else(
            || task.plan.repo.clone(),
            |r| format!("{} · {} · {}", r.name, r.location, r.id),
        );
        let mut body = column().w_full().gap(px(12.))
            .child(div().text_size(px(17.)).line_height(px(26.))
                .child(words("Create a new local branch from this sealed change. Your checkout stays as it is. Nothing is pushed.")))
            .child(note(destination))
            .child(mono(&task.branch).w_full().min_w_0().whitespace_normal().font_weight(FontWeight::MEDIUM))
            .child(note(format!("Task {} · r{} · Requested by {}", task.id, task.revision, decision.by)))
            .child(words(&task.text)).child(evidence(task));
        // The decision is about the words above. The identifiers are for whoever compares them.
        let label = if open.exact {
            "Hide exact identifiers"
        } else {
            "Show exact identifiers"
        };
        body = body.child(row().child(button(
            "exact",
            label,
            true,
            cx.listener(|p, _, _, cx| {
                if let Some(Sheet::Confirm(open)) = &mut p.sheet {
                    open.exact = !open.exact;
                    cx.notify();
                }
            }),
        )));
        let exact = [
            ("Exact base", &task.plan.base),
            ("Change", &candidate.digest),
            ("Tree", &candidate.tree),
            ("Diff", &candidate.diff),
            ("Decision", &decision.id),
            ("Subject", &decision.subject),
        ];
        for (name, value) in exact.into_iter().filter(|_| open.exact) {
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
        let retry = "Release any held keys. Click once, press Return or Space, or activate with a screen reader.";
        if open.retry {
            body = body.child(note(retry).text_color(rgb(RED)));
        }
        let press = primary(
            control(
                "confirm-local",
                "Create local branch",
                true,
                cx.listener(Self::press),
            ),
            true,
        )
        .aria_description(if open.retry {
            retry.into()
        } else {
            format!(
                "Create {} from {} on the host.",
                task.branch, task.plan.base
            )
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
                    "Cancel",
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
            ClickEvent::Mouse(m) => gesture == Some(Gesture::Mouse) && m.up.click_count == 1,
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
            open.matches(model, self.current(model)) && self.ready_for_branch(&open.task, model, cx)
        };
        self.show(None, w, cx);
        if valid && let Some(d) = &open.task.decision {
            self.enqueue(
                Command::Press {
                    expect: open.task.binding(),
                    decision: &d.id,
                    subject: &d.subject,
                },
                Intent::Press,
                cx,
            );
        } else {
            self.here.message = Some("The change needs another review.".into());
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
