//! One conversation with a focused reader. Only projected host rows can supply a read target.
//! Reader content can inspect work or rearrange the person's own reading order.
//! Only the separate trusted controls can dispatch a flow or approve a decision.

use super::*;
use crate::controls::*;
use crate::files::compact_references;
use crate::review::{FOLDED_LINES, request_size, summary_with_caption};
use gpui::{Div, FontWeight, KeyDownEvent, Role as Aria, ScrollStrategy, Stateful, div, px, rgb};
use std::collections::VecDeque;
use std::hash::{DefaultHasher, Hash, Hasher};
use studio_model::{Proof, ProofKind, Verdict};

#[path = "apps.rs"]
mod apps;
#[path = "attached.rs"]
mod attached;
#[path = "changes.rs"]
mod changes;
#[path = "layout.rs"]
mod layout;
#[path = "past.rs"]
mod past;
#[path = "reader.rs"]
pub(crate) mod reader;

#[derive(Default)]
pub(super) struct Reader {
    digest: Option<String>,
    pub(super) revision: Option<u64>,
    file: usize,
    files: UniformListScrollHandle,
    show_files: Option<bool>,
    exact: bool,
    search: Option<changes::Search>,
    selection_start: Option<usize>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum View {
    #[default]
    Thread,
    Apps,
    Personal,
    Activity,
    Change,
    Evidence,
    Output,
}

struct Turn {
    task: String,
    revision: u64,
    request: String,
    acknowledged: bool,
    note: Option<String>,
}

// For display only. A person can type the separator, including within a message.
// Prefer an exact observed prefix. Never derive a command, revision or approval
// from this split. Activity and the full editor always use the literal scope.
fn split_turn<'a>(text: &'a str, previous: Option<&str>) -> Option<(&'a str, &'a str)> {
    let (earlier, latest) = if let Some(previous) = previous {
        let rest = text
            .strip_prefix(previous)?
            .strip_prefix(FOLLOW_UP_SEPARATOR)?;
        (&text[..previous.len()], rest)
    } else {
        text.rsplit_once(FOLLOW_UP_SEPARATOR)?
    };
    (!earlier.trim().is_empty() && !latest.trim().is_empty()).then_some((earlier, latest))
}

fn turn_parts<'a>(
    task: &'a Task,
    model: &Model,
    previous: Option<&Turn>,
) -> Option<(&'a str, &'a str)> {
    if task.revision > 1
        && model.capability(studio_model::FOLLOW_UP_CAPABILITY)
            == studio_wire::CapabilityState::Proven
    {
        split_turn(&task.text, previous.map(|t| t.request.as_str()))
    } else {
        None
    }
}

/// What an open text belongs to, so a row that no longer names it closes its reader.
enum Source {
    /// The log of a check or review of this candidate.
    Log { candidate: String },
    /// Context that a person attached to the task.
    Attached,
}

struct Output<T> {
    subject: Subject,
    source: Source,
    id: String,
    digest: String,
    excerpt: Option<Rc<str>>,
    ticket: Option<T>,
    error: Option<String>,
    data: Option<Diff>,
    scroll: UniformListScrollHandle,
    cursor: usize,
    indexing: Option<gpui::Task<()>>,
    /// Where Back leads.
    back: View,
}

impl<T> Output<T> {
    fn proof<'a>(&self, task: &'a Task) -> Option<&'a Proof> {
        let Source::Log { candidate } = &self.source else {
            return None;
        };
        if self.subject.task != task.id
            || self.subject.revision != task.revision
            || task.candidate.as_ref()?.digest != *candidate
        {
            return None;
        }
        task.proofs
            .iter()
            .find(|p| p.id == self.id && p.log.as_ref() == Some(&self.digest))
    }

    fn is_attached(&self) -> bool {
        matches!(self.source, Source::Attached)
    }

    /// Whether the rows still name this text.
    fn is_named(&self, task: &Task, model: &Model) -> bool {
        match self.source {
            Source::Log { .. } => self.proof(task).is_some(),
            Source::Attached => {
                self.subject.task == task.id
                    && model
                        .trays(&task.id)
                        .is_some_and(|row| row.all().any(|facts| facts.digest == self.digest))
            }
        }
    }

    fn failed_check(&self, task: &Task) -> bool {
        task.phase != Phase::Unknown
            && review::CheckIssue::of(task) != Some(review::CheckIssue::Unknown)
            && !task.runs.iter().any(|r| {
                r.revision == task.revision
                    && r.reference.as_ref() == Some(&self.id)
                    && r.status == studio_model::RunStatus::Unknown
            })
            && self
                .proof(task)
                .is_some_and(|p| p.kind == ProofKind::Check && p.verdict == Some(Verdict::Failed))
    }
}

#[derive(PartialEq, Eq, Hash)]
struct CloudFlow {
    epoch: String,
    identity: proposal::Identity,
    diff: String,
    command: String,
}

pub(super) struct Workspace<T> {
    view: View,
    epoch: Option<String>,
    copied_cloud: Option<u64>,
    turns: VecDeque<Turn>,
    earlier: Option<past::Earlier<T>>,
    apps: Option<apps::Installed<T>>,
    layout: Option<layout::Personal<T>>,
    // A closed reader can still have a receipt in flight or an interrupted edit.
    held_layout: Option<layout::Personal<T>>,
    details: ScrollHandle,
    output: Option<Output<T>>,
    file_focus: FocusHandle,
    output_focus: FocusHandle,
    pub indexing: Option<gpui::Task<()>>,
}

impl<T> Workspace<T> {
    pub(super) fn task_title<'a>(&self, task: &'a Task, model: &Model) -> &'a str {
        let previous = self.previous_turn(&task.id, task.revision);
        turn_parts(task, model, previous)
            .map_or(task.text.as_str(), |(_, latest)| latest)
            .lines()
            .find(|s| !s.trim().is_empty())
            .unwrap_or(&task.id)
    }

    fn previous_turn(&self, task: &str, revision: u64) -> Option<&Turn> {
        self.turns
            .iter()
            .find(|turn| turn.task == task && turn.revision == revision.saturating_sub(1))
    }

    pub fn new(cx: &mut App) -> Self {
        Self {
            view: View::Thread,
            epoch: None,
            copied_cloud: None,
            turns: VecDeque::new(),
            earlier: None,
            apps: None,
            layout: None,
            held_layout: None,
            details: ScrollHandle::new(),
            output: None,
            file_focus: cx.focus_handle().tab_stop(true),
            output_focus: cx.focus_handle().tab_stop(true),
            indexing: None,
        }
    }

    /// The route name that Surface bundles see in `$context`.
    pub(super) fn route(&self) -> &'static str {
        match self.view {
            View::Thread => "thread",
            View::Apps => "apps",
            View::Personal => "personal",
            View::Activity => "activity",
            View::Change => "changes",
            View::Evidence => "evidence",
            View::Output => "output",
        }
    }

    pub fn close(&mut self) {
        self.view = View::Thread;
        self.copied_cloud = None;
        self.apps = None;
        self.layout = None;
        self.clear_request();
        self.output = None;
        self.details = ScrollHandle::new();
    }

    fn view_scroll(&self) -> Option<&ScrollHandle> {
        match self.view {
            View::Apps => Some(&self.apps.as_ref()?.scroll),
            View::Personal => Some(&self.layout.as_ref()?.scroll),
            _ => None,
        }
    }

    fn scroll_view(&self, key: &str) -> bool {
        let Some(scroll) = self.view_scroll() else {
            return false;
        };
        let mut offset = scroll.offset();
        let bottom = -scroll.max_offset().y.max(px(0.));
        let page = (scroll.bounds().size.height - px(24.)).max(px(24.));
        offset.y = match key {
            "up" => offset.y + px(24.),
            "down" => offset.y - px(24.),
            "pageup" => offset.y + page,
            "pagedown" => offset.y - page,
            "home" => px(0.),
            "end" => bottom,
            _ => return false,
        }
        .clamp(bottom, px(0.));
        scroll.set_offset(offset);
        true
    }

    // Fold accepted updates of the same task and revision. Never infer a missing revision
    // from an unsent editor draft, or treat a gap in the observed rows as a finished run.
    fn remember(&mut self, task: &Task) {
        if let Some(old) = self
            .turns
            .iter_mut()
            .find(|t| t.task == task.id && t.revision == task.revision)
        {
            old.acknowledged = task.workers_updated;
            if old.note != task.note {
                old.note.clone_from(&task.note);
            }
            return;
        }
        if self.turns.len() == 32 {
            self.turns.pop_front();
        }
        self.turns.push_back(Turn {
            task: task.id.clone(),
            revision: task.revision,
            request: task.text.clone(),
            acknowledged: task.workers_updated,
            note: task.note.clone(),
        });
    }

    pub fn follow(&mut self, task: Option<&Task>, model: &Model, place: &mut Place) {
        if let Some(resume) = model.resume()
            && self.epoch.as_ref() != Some(&resume.epoch)
        {
            self.close();
            self.held_layout = None;
            self.turns.clear();
            self.epoch = Some(resume.epoch.clone());
        }
        let Some(task) = task else {
            self.close();
            self.held_layout = None;
            return;
        };
        if self.apps.as_ref().is_some_and(|a| !a.matches(task, model)) {
            self.close();
        }
        self.follow_layout(task, model);
        self.check_request(task, model);
        self.remember(task);
        let digest = task.candidate.as_ref().map(|c| &c.diff);
        if digest != place.reader.digest.as_ref() || place.reader.revision != Some(task.revision) {
            place.reader = Reader {
                digest: digest.cloned(),
                revision: Some(task.revision),
                ..Reader::default()
            };
            place.diff = UniformListScrollHandle::new();
            place.diff_cursor = 0;
            if self.layout.is_some() && self.view != View::Activity {
                self.output = None;
                self.view = View::Personal;
            } else if !matches!(self.view, View::Activity | View::Apps) {
                self.close();
            }
        }
        if let Some(out) = self.output.take_if(|out| !out.is_named(task, model)) {
            match out.back {
                View::Thread => self.close(),
                back => self.view = back,
            }
        }
    }
}

fn label(text: impl Into<String>) -> Div {
    div()
        .text_size(px(13.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(words(text))
}

impl<P: Port> WorkingPage<P> {
    /// Both readers use verified text from the port. For large replies, build the index off
    /// the UI thread. A closed view drops its task and rejects any late ticket as well.
    pub(super) fn received_text(
        &mut self,
        ticket: P::Ticket,
        result: Result<String, String>,
        cx: &mut Cx<P>,
    ) {
        let mut attached = false;
        let (digest, plain, failure) =
            if let Some((_, digest)) = self.blob.as_ref().filter(|(t, _)| *t == ticket) {
                (digest.clone(), false, None)
            } else if let Some(out) = self
                .workspace
                .output
                .as_ref()
                .filter(|o| o.ticket == Some(ticket))
            {
                let port = self.port.borrow();
                let failure = match &out.source {
                    Source::Log { candidate } => self
                        .current(port.model())
                        .filter(|t| out.failed_check(t))
                        .map(|t| (out.id.clone(), t.revision, candidate.clone())),
                    Source::Attached => None,
                };
                attached = out.is_attached();
                (out.digest.clone(), true, failure)
            } else {
                return;
            };
        let text = match result {
            Ok(text) => text,
            Err(error) => {
                if plain {
                    if let Some(out) = self.workspace.output.as_mut() {
                        out.ticket = None;
                        out.error = Some(error);
                    }
                } else {
                    self.blob = None;
                    self.failed_blob = Some(digest);
                    self.here.message = Some(error);
                }
                return;
            }
        };
        // Parse once from the exact verified bytes, before splitting long rows for display.
        // Large logs follow the same background path as the reader's index.
        let small = text.len() < 64 * 1024;
        let index = move || {
            let excerpt = failure.and_then(|(id, revision, candidate)| {
                studio_model::failure_excerpt(&id, revision, &candidate, &text)
            });
            let build = if plain { Diff::output } else { Diff::new };
            // The digest names the stored text. An attachment is then laid out for reading.
            let text = if attached {
                attached::readable(text)
            } else {
                text
            };
            (build(digest, text), excerpt)
        };
        if small {
            self.indexed(ticket, index());
            return;
        }
        let background = cx.background_executor().spawn(async move { index() });
        let job = cx.spawn(async move |page, cx| {
            let data = background.await;
            let _ = page.update(cx, |page, cx| {
                page.indexed(ticket, data);
                cx.notify();
            });
        });
        if plain {
            if let Some(out) = &mut self.workspace.output {
                out.indexing = Some(job);
            }
        } else {
            self.workspace.indexing = Some(job);
        }
    }

    fn indexed(&mut self, ticket: P::Ticket, (data, excerpt): (Diff, Option<String>)) {
        if self
            .blob
            .take_if(|(t, d)| *t == ticket && *d == data.digest)
            .is_some()
        {
            self.diff = Some(data);
            self.check_playback();
        } else if let Some(out) = &mut self.workspace.output
            && out.ticket == Some(ticket)
            && out.digest == data.digest
        {
            out.ticket = None;
            out.excerpt = excerpt.map(Rc::from);
            out.data = Some(data);
        }
    }

    pub(super) fn inspect(&mut self, view: View, w: &mut Window, cx: &mut Cx<P>) {
        if self.editor.marked(cx) || self.sheet.is_some() || self.recording.is_some() {
            return;
        }
        if view != View::Change {
            self.here.reader.search = None;
        }
        if view == View::Thread {
            self.workspace.close();
            self.editor.focus(w, cx);
        } else {
            if view != View::Apps {
                self.workspace.cancel_loading_apps();
            }
            if self.workspace.view != View::Output && self.workspace.view != view {
                self.workspace.details = ScrollHandle::new();
            }
            if view != View::Output {
                self.workspace.output = None;
            }
            if view != View::Activity {
                self.workspace.clear_request();
            }
            if view != View::Evidence {
                self.workspace.copied_cloud = None;
            }
            self.workspace.view = view;
            let focus = match view {
                View::Change => &self.diff_focus,
                View::Output => &self.workspace.output_focus,
                _ => &self.heading,
            };
            w.focus(focus, cx);
        }
        cx.notify();
    }

    pub(super) fn leave_reader(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        if self.workspace.view == View::Thread {
            return false;
        }
        self.back_to_work(w, cx);
        true
    }

    fn back_to_work(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        // Returning to the installed-app list can also change its selection.
        if self.editor.marked(cx) || self.sheet.is_some() || self.recording.is_some() {
            return;
        }
        let target = if self.workspace.view == View::Output {
            let output = self.workspace.output.as_ref();
            output.map_or(View::Evidence, |out| out.back)
        } else if self.workspace.return_to_apps() {
            View::Apps
        } else if self.workspace.return_to_layout() {
            View::Personal
        } else {
            View::Thread
        };
        self.inspect(target, w, cx);
    }

    fn open_log(&mut self, id: String, digest: String, w: &mut Window, cx: &mut Cx<P>) {
        if self.editor.marked(cx) || self.sheet.is_some() || self.recording.is_some() {
            return;
        }
        let live = self.port.borrow();
        let model = live.model();
        let Some(task) = self.current(model) else {
            return;
        };
        let Some(candidate) = &task.candidate else {
            return;
        };
        if !model.is_live()
            || !task
                .proofs
                .iter()
                .any(|p| p.id == id && p.log.as_ref() == Some(&digest))
        {
            return;
        }
        let subject = task.binding();
        let candidate = candidate.digest.clone();
        drop(live);
        let ticket = self.port.borrow_mut().read_text(&digest);
        self.workspace.output = Some(Output {
            subject,
            source: Source::Log { candidate },
            excerpt: None,
            id,
            digest,
            ticket: ticket.as_ref().ok().copied(),
            error: ticket.err(),
            data: None,
            scroll: UniformListScrollHandle::new(),
            cursor: 0,
            indexing: None,
            back: View::Evidence,
        });
        self.inspect(View::Output, w, cx);
    }

    pub(super) fn workspace_key(
        &mut self,
        e: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) -> bool {
        if self.files.is_some() {
            return self.files_key(e, w, cx);
        }
        if self.sheet.is_some()
            || self.key.is_none()
            || self.editor.marked(cx)
            || self.recording.is_some()
        {
            return false;
        }
        let key = e.keystroke.key.as_str();
        let m = e.keystroke.modifiers;
        if self.change_keys(e, w, cx) {
            return true;
        }
        if !e.is_held
            && self.workspace.view != View::Thread
            && ((key == "escape" && !m.modified()) || (key == "[" && m.secondary(cx)))
        {
            self.back_to_work(w, cx);
            return true;
        }
        if m.secondary(cx) && m.shift && !e.is_held {
            let view = match key {
                "e" => View::Evidence,
                "d" if self.diff.is_some() => View::Change,
                _ => return false,
            };
            self.inspect(view, w, cx);
            return true;
        }
        if !m.modified()
            && matches!(self.workspace.view, View::Apps | View::Personal)
            && self.heading.is_focused(w)
            && self.workspace.scroll_view(key)
        {
            w.refresh();
            return true;
        }
        if !m.modified() && self.workspace.file_focus.is_focused(w) {
            return self.file_key(key, w, cx);
        }
        if !m.modified()
            && self.workspace.output_focus.is_focused(w)
            && let Some(out) = &mut self.workspace.output
            && let Some(data) = &out.data
        {
            let Some(row) = move_cursor(key, out.cursor, data.len()) else {
                return false;
            };
            out.cursor = row;
            out.scroll.scroll_to_item(row, ScrollStrategy::Nearest);
            return true;
        }
        false
    }

    fn inspect_button(
        &self,
        id: &'static str,
        title: impl Into<String>,
        view: View,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        button(
            id,
            title,
            self.recording.is_none(),
            cx.listener(move |p, _, w, cx| {
                p.inspect(view, w, cx);
            }),
        )
        .debug_selector(|| id.to_owned())
        .child(icon(Glyph::ChevronRight).size(px(13.)))
    }

    pub(super) fn review(&self, task: &Task, model: &Model, wide: bool, cx: &Cx<P>) -> Div {
        let inset = px(if wide { 24. } else { 14. });
        let view = self.workspace.view;
        let mut page = column().flex_1().min_h_0().gap_0();
        if view != View::Thread {
            let title = match view {
                View::Apps => "Apps",
                View::Personal => "My view",
                View::Activity => "Activity",
                View::Evidence => "Evidence",
                View::Change => "Changes",
                View::Output if self.reads_attached() => "Attached context",
                View::Output => "Output",
                View::Thread => unreachable!(),
            };
            let request = self.workspace.task_title(task, model);
            let heading = row()
                .flex_none()
                .h(px(42.))
                .px(inset)
                .border_b_1()
                .border_color(rgb(RULE))
                .child(
                    button(
                        "leave-reader",
                        "‹  Back",
                        true,
                        cx.listener(|p, _, w, cx| {
                            p.back_to_work(w, cx);
                        }),
                    )
                    .aria_label("Back to previous view")
                    .aria_keyshortcuts("Escape"),
                )
                .child(
                    div()
                        .id("reader-heading")
                        .track_focus(&self.heading)
                        .role(Aria::Heading)
                        .aria_label(title)
                        .aria_level(1)
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(title),
                )
                .child(note(format!("r{}", task.revision)))
                .child(
                    small()
                        .id("reader-request")
                        .role(Aria::Label)
                        .aria_value(request.to_owned())
                        .child(compact_references(request).unwrap_or_else(|| request.to_owned()))
                        .truncate()
                        .min_w_0()
                        .flex_1(),
                );
            page = page.child(heading);
        }
        if view == View::Output {
            return page.child(self.output_view(model, cx));
        }
        if view == View::Change
            && let Some(diff) = self.diff.as_ref()
        {
            page = page.child(self.change(diff, wide, true, cx));
        } else {
            let content = match view {
                View::Apps => self.installed_view(task, model, cx),
                View::Personal => self.personal_view(task, model, cx),
                View::Activity => self.activity(task, model, cx),
                View::Evidence => self.results(task, model, cx),
                _ => self.conversation(task, model, wide, cx),
            };
            let scroll = if view == View::Thread {
                &self.here.surface
            } else if let Some(scroll) = self.workspace.view_scroll() {
                scroll
            } else {
                &self.workspace.details
            };
            page = page.child(
                scrolling(column().id("surface"), scroll)
                    .role(Aria::Group)
                    .aria_label("Current work")
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .items_center()
                    .px(inset)
                    .py(px(16.))
                    .child(content.w_full().max_w(px(1200.)).flex_none()),
            );
        }
        if task.candidate.is_some()
            && matches!(view, View::Thread | View::Personal)
            && !matches!(task.phase, Phase::Applying | Phase::Applied)
        {
            page = page.child(
                column()
                    .items_center()
                    .border_t_1()
                    .border_color(rgb(RULE))
                    .px(inset)
                    .py(px(7.))
                    .flex_none()
                    .children(
                        self.attached_line(task, model)
                            .map(|line| line.w_full().max_w(px(1200.)).pb(px(4.))),
                    )
                    .children(
                        self.proposal_line(task, model, false, cx)
                            .map(|line| line.max_w(px(1200.))),
                    )
                    .child(
                        self.review_actions(task, model, wide, cx)
                            .w_full()
                            .max_w(px(1200.)),
                    ),
            );
        }
        page
    }

    fn conversation(&self, task: &Task, model: &Model, wide: bool, cx: &Cx<P>) -> Div {
        let previous = self.workspace.previous_turn(&task.id, task.revision);
        let parts = turn_parts(task, model, previous);
        let latest = parts.map_or(task.text.as_str(), |(_, latest)| latest);
        let (long, folds) = request_size(latest);
        let preview = compact_references(latest);
        let has_preview = preview.is_some();
        let shown = preview
            .filter(|_| !self.whole)
            .unwrap_or_else(|| latest.to_owned());
        let (size, line) = if long { (15., 22.) } else { (18., 25.) };
        let request = div()
            .id("scope")
            .debug_selector(|| "scope".into())
            .role(Aria::Heading)
            .aria_level(1)
            .aria_label(latest.to_owned())
            .min_w_0()
            .text_size(px(size))
            .line_height(px(line))
            .when(folds && !self.whole, |s| {
                s.line_clamp(FOLDED_LINES)
                    .max_h(px(line * FOLDED_LINES as f32))
            })
            .child(shown);
        let apps = self.apps_button(task, model, cx);
        let personal = self.layout_button(task, model, cx);
        let mut work = column()
            .gap(px(7.))
            .children(parts.map(|(earlier, _)| self.turn_history(earlier, previous, cx)))
            .child(
                row()
                    .gap(px(7.))
                    .when(apps.is_some() || personal.is_some(), |bar| bar.flex_wrap())
                    .child(label("You"))
                    .child(note(format!("r{}", task.revision)))
                    .child(div().flex_1())
                    .when(has_preview && !folds, |bar| {
                        bar.child(
                            button(
                                "source-ids",
                                if self.whole {
                                    "Hide source IDs"
                                } else {
                                    "Show source IDs"
                                },
                                true,
                                cx.listener(|p, _, _, cx| {
                                    p.whole = !p.whole;
                                    cx.notify();
                                }),
                            )
                            .aria_expanded(self.whole)
                            .text_color(rgb(DIM)),
                        )
                    })
                    .children(personal)
                    .children(apps)
                    .child(self.inspect_button("activity", "Activity", View::Activity, cx)),
            )
            .child(request)
            .when(folds, |s| {
                s.child(
                    row().child(
                        button(
                            "whole",
                            if self.whole {
                                "Show less"
                            } else {
                                "Show the whole request"
                            },
                            true,
                            cx.listener(|p, _, _, cx| {
                                p.whole = !p.whole;
                                cx.notify();
                            }),
                        )
                        .aria_expanded(self.whole)
                        .border_color(rgb(EDGE)),
                    ),
                )
            })
            .children(self.attached_context(task, model, false, cx));
        let acknowledged = if task.workers_updated {
            format!("Worker acknowledged r{}", task.revision)
        } else if task.updated > 0 {
            format!("Last acknowledged r{}", task.updated)
        } else {
            "No acknowledgement yet".into()
        };
        let color = match task.phase {
            Phase::Unknown | Phase::Failed => RED,
            Phase::Review | Phase::Applied => GREEN,
            _ => DIM,
        };
        let status = row()
            .mt(px(6.))
            .flex_wrap()
            .child(label(if task.note.is_some() {
                "Before checks"
            } else {
                "Smithers"
            }))
            .child(note(acknowledged).text_color(rgb(color)))
            .children(
                model
                    .repo(&task.plan.repo)
                    .and_then(|repo| repo_coordination(model, repo)),
            );
        work = work.child(status);
        if let Some(note) = &task.note {
            work = work.child(summary_of_model(note).line_height(px(22.)));
        }
        work = work.children(review::task_notices(task));
        if let Some(applied) = &task.applied {
            work = work.child(
                column()
                    .gap(px(2.))
                    .child(
                        label(format!("Local branch created · r{}", applied.revision))
                            .text_color(rgb(GREEN)),
                    )
                    .child(code().child(words(&applied.branch)))
                    .child(code().child(words(&applied.commit))),
            );
        }
        if let Some(candidate) = &task.candidate {
            let digest = candidate.diff.clone();
            let shown = self.diff.as_ref().filter(|d| d.digest == digest);
            if !task.runs.is_empty() {
                work = work.child(self.running(task));
            }
            let counts = task.proofs.iter().map(|p| p.verdict);
            let failed = counts
                .clone()
                .filter(|v| *v == Some(Verdict::Failed))
                .count();
            let passed = counts
                .clone()
                .filter(|v| *v == Some(Verdict::Passed))
                .count();
            let total = task.proofs.len();
            let pair = review::marker_review(task);
            let markers = review::markers_only(task);
            let named = pair.is_some() || markers;
            let show_result = failed > 0 || !review::pinned_coverage(task);
            let (status, tint) = if task.phase == Phase::Unknown {
                ("Outcome unknown".to_owned(), RED)
            } else if total == 0 {
                ("No checks required".to_owned(), DIM)
            } else if let Some((scan, review)) = pair {
                let scope = if self.proposal_named(task) {
                    ""
                } else {
                    " · Host ran no tests"
                };
                (
                    format!("{scan} · {} {}{scope}", review.kind, review.result),
                    if failed > 0 { RED } else { DIM },
                )
            } else if markers && failed > 0 {
                ("Merge markers found".to_owned(), RED)
            } else if failed > 0 {
                (format!("{failed} failed"), RED)
            } else if review::limited(task) {
                ("Limited coverage".to_owned(), GOLD)
            } else if review::pinned_no_tests(task)
                || (markers && passed == 1 && self.proposal_named(task))
            {
                ("No new merge markers".to_owned(), DIM)
            } else if markers && passed == 1 {
                ("No new merge markers · Host ran no tests".to_owned(), DIM)
            } else if markers {
                ("Merge marker check · No result yet".to_owned(), DIM)
            } else if passed == total && wide {
                let checks = task.evidence.passed;
                let reviews = task.evidence.reviews;
                let check = if checks == 1 { "check" } else { "checks" };
                let review = if reviews == 1 { "review" } else { "reviews" };
                (
                    format!("Passed · {checks} {check} · {reviews} {review}"),
                    GREEN,
                )
            } else if passed == total {
                (format!("Passed {passed}/{total}"), GREEN)
            } else {
                (format!("{passed}/{total} passed"), DIM)
            };
            work = work.child(
                row()
                    .mt(px(4.))
                    .flex_wrap()
                    .child(label("Changes"))
                    .when(wide, |s| {
                        s.child(note(format!(
                            "{} → r{}",
                            &task.plan.base[..8],
                            task.revision
                        )))
                    })
                    .child(div().flex_1())
                    .when(show_result && (wide || !named), |s| {
                        s.child(note(&status).text_color(rgb(tint)))
                    })
                    .child(
                        self.inspect_button("evidence", "Evidence", View::Evidence, cx)
                            .when(!browser(cx), |s| s.aria_keyshortcuts("Meta+Shift+E")),
                    ),
            );
            if show_result && named && !wide {
                work = work.child(note(status).text_color(rgb(tint)));
            }
            work = work.child(if let Some(diff) = shown {
                focus_target(self.change(diff, wide, false, cx))
            } else if self.blob.is_some() {
                note("Loading change…")
            } else {
                row().child(button(
                    "fetch",
                    "Load change",
                    model.is_live(),
                    cx.listener(move |p, _, _, cx| {
                        p.load_diff(digest.clone());
                        cx.notify();
                    }),
                ))
            });
        } else {
            // The task snapshot includes only outstanding runs. Leave finished runs out.
            work = work.child(self.running(task));
        }
        work.children(self.surface_run_slot(cx))
    }

    /// The changes part of a Surface layout. It draws the same reader as Changes.
    pub(super) fn changes_part(&self, model: &Model, wide: bool, cx: &Cx<P>) -> Div {
        let Some(task) = self.current(model) else {
            return note("Changes appear here when work returns a change.");
        };
        match &self.diff {
            Some(diff)
                if task
                    .candidate
                    .as_ref()
                    .is_some_and(|c| c.diff == diff.digest) =>
            {
                self.change(diff, wide, false, cx)
            }
            _ if task.candidate.is_some() && self.blob.is_some() => note("Loading change…"),
            _ if task.candidate.is_some() => note("Load the change from the conversation."),
            _ => note("This task has no change yet."),
        }
    }

    /// The My view part of a Surface layout, once the person opened My view for this task.
    pub(super) fn my_view_part(&self, model: &Model, cx: &Cx<P>) -> Div {
        let Some(task) = self.current(model) else {
            return note("My view belongs to an open task.");
        };
        if self.workspace.view == View::Personal && self.workspace.layout.is_some() {
            return self.personal_view(task, model, cx);
        }
        match self.layout_button(task, model, cx) {
            Some(open) => column()
                .child(note("Open My view to arrange this task."))
                .child(row().child(open)),
            None => note("This host does not keep a personal view."),
        }
    }

    fn turn_history(&self, earlier: &str, previous: Option<&Turn>, cx: &Cx<P>) -> Div {
        let open = self.earlier_turns;
        let mut header = row().child(
            button(
                "earlier-turns",
                if open {
                    "Hide earlier turns"
                } else {
                    "Earlier turns"
                },
                true,
                cx.listener(|p, _, _, cx| {
                    p.earlier_turns = !p.earlier_turns;
                    cx.notify();
                }),
            )
            .aria_expanded(open)
            .px(px(5.))
            .h(px(26.))
            .flex_none()
            .text_color(rgb(DIM))
            .child(
                icon(if open {
                    Glyph::ChevronDown
                } else {
                    Glyph::ChevronRight
                })
                .size(px(13.)),
            ),
        );
        if !open {
            let last = earlier
                .rsplit(FOLLOW_UP_SEPARATOR)
                .next()
                .unwrap_or(earlier);
            let line = last.trim().lines().next().unwrap_or_default();
            header = header.child(
                small()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .child(compact_references(line).unwrap_or_else(|| line.to_owned())),
            );
        }
        let mut turns = column()
            .gap(px(5.))
            .border_b_1()
            .border_color(rgb(RULE))
            .pb(px(7.))
            .child(header);
        if open {
            // Walk only adjacent snapshots in the bounded local history. A gap
            // leaves the full earlier request intact, without a guessed reply.
            let mut rows = Vec::new();
            let mut current = previous;
            while let Some(turn) = current {
                let prior = self.workspace.previous_turn(&turn.task, turn.revision);
                let pair = prior.and_then(|t| split_turn(&turn.request, Some(&t.request)));
                let text = pair.map_or(turn.request.as_str(), |(_, message)| message);
                let mut row = column()
                    .id(("earlier-turn", rows.len()))
                    .gap(px(4.))
                    .child(note(format!("You · r{}", turn.revision)))
                    .child(div().child(words(text)));
                if let Some(reply) = &turn.note {
                    row = row
                        .child(note(format!("Before checks · r{}", turn.revision)))
                        .child(summary_of_model(reply));
                }
                rows.push(row);
                current = prior.filter(|_| pair.is_some());
            }
            turns = turns.child(
                column()
                    .border_l_2()
                    .border_color(rgb(RULE))
                    .pl(px(12.))
                    .when(rows.is_empty(), |s| s.child(div().child(words(earlier))))
                    .children(rows.into_iter().rev()),
            );
        }
        turns
    }

    fn running(&self, task: &Task) -> Div {
        use studio_model::{Flow, RunStatus};
        let mut rows = column()
            .mt(px(10.))
            .gap_0()
            .border_l_2()
            .border_color(rgb(RULE))
            .pl(px(14.))
            .child(
                row()
                    .flex_wrap()
                    .child(label(phase(task)))
                    .child(note(format!(
                        "Requested {} / {}",
                        task.plan.route.provider, task.plan.route.id
                    ))),
            );
        for (i, run) in task.runs.iter().enumerate() {
            let kind = match run.flow {
                Flow::Attempt => "Worker",
                Flow::Check => "Check",
                Flow::Review => "Review",
                Flow::Apply => "Branch",
            };
            let (state, tint) = match run.status {
                RunStatus::Unknown => ("Outcome unknown", RED),
                _ if run.withdrawn => ("Stop not confirmed", RED),
                RunStatus::Requested => ("Requested", DIM),
                RunStatus::Acknowledged => ("Acknowledged", GREEN),
            };
            rows = rows.child(
                row()
                    .id(("live", i))
                    .py(px(5.))
                    .flex_wrap()
                    .child(note(format!("r{}", run.revision)))
                    .child(label(kind))
                    .child(
                        note(run.reference.as_deref().unwrap_or(&run.id))
                            .flex_1()
                            .min_w_0()
                            .truncate(),
                    )
                    .child(note(state).text_color(rgb(tint))),
            );
        }
        if !task.plan.requirements.is_empty() {
            let after = task
                .plan
                .requirements
                .iter()
                .map(|r| r.id())
                .collect::<Vec<_>>()
                .join("  ·  ");
            rows = rows.child(note(format!("Required checks and reviews   {after}")));
        }
        rows
    }

    fn activity(&self, task: &Task, model: &Model, cx: &Cx<P>) -> Div {
        let mut list = column()
            .gap(px(12.))
            .children(self.earlier_requests(task, model, cx))
            .child(label(format!("Current request · r{}", task.revision)))
            .child(div().child(words(&task.text)))
            .children(self.attached_context(task, model, true, cx))
            .child(runs(task))
            .child(note(format!("Task {} · Host update {}", task.id, task.rev)))
            .child(code().child(words(format!("Base {}", task.plan.base))));
        if let Some(candidate) = &task.candidate {
            list = list.child(code().child(words(format!("Change {}", candidate.digest))));
        }
        list
    }

    fn cloud_flow(&self, model: &Model) -> Option<CloudFlow> {
        let task = self.current(model)?;
        let epoch = &model.resume()?.epoch;
        let diff = &task.candidate.as_ref()?.diff;
        if self.workspace.view != View::Evidence
            || self.workspace.epoch.as_ref() != Some(epoch)
            || !model.is_live()
            || model.door() != Some(Door::Person)
            || !matches!(task.phase, Phase::Review | Phase::Deciding)
            || !model.repo(&task.plan.repo)?.ready
            || &self.diff.as_ref()?.digest != diff
            || self.local_draft.is_some()
            || self.busy()
        {
            return None;
        }
        let identity = proposal::Identity::of(task)?;
        let command = self.port.borrow().cloud_flow_command(&identity)?;
        (!command.trim().is_empty()).then(|| CloudFlow {
            epoch: epoch.clone(),
            identity,
            diff: diff.clone(),
            command,
        })
    }

    fn cloud_flow_line(&self, model: &Model, cx: &Cx<P>) -> Option<Div> {
        const HELP: &str = "Copying sends nothing. Paste in Terminal to choose a sandbox and files, then confirm the upload and compute use.";
        let shown = self.cloud_flow(model)?;
        // A redraw between press and release must not retarget the gesture. Without
        // a redraw, check the full identity and the port's current offer on release.
        let mut hash = DefaultHasher::new();
        shown.hash(&mut hash);
        let id = hash.finish();
        let copy = button(
            ("copy-cloud-flow", id),
            "Copy Cloud flow command",
            self.recording.is_none(),
            cx.listener(move |page, _, w, cx| {
                if !w.is_visible()
                    || !w.is_window_active()
                    || page.sheet.is_some()
                    || page.files.is_some()
                    || page.recording.is_some()
                    || page.cloud_flow(page.port.borrow().model()).as_ref() != Some(&shown)
                {
                    return;
                }
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(shown.command.clone()));
                page.workspace.copied_cloud = Some(id);
                cx.notify();
            }),
        )
        .debug_selector(|| "copy-cloud-flow".into())
        .aria_description(HELP)
        .border_color(rgb(EDGE))
        .flex_none();
        let copied = self.workspace.copied_cloud == Some(id);
        let title = if copied {
            "Command copied"
        } else {
            "Smithers Cloud"
        };
        let status = small()
            .id("cloud-flow-status")
            .role(Aria::Status)
            .aria_label(title)
            .min_w(px(114.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgb(if copied { GREEN } else { INK }))
            .child(title);
        Some(
            column()
                .gap(px(4.))
                .pt(px(12.))
                .border_t_1()
                .border_color(rgb(RULE))
                .child(
                    row()
                        .flex_wrap()
                        .justify_between()
                        .child(status)
                        .child(copy),
                )
                .child(note(HELP)),
        )
    }

    fn results(&self, task: &Task, model: &Model, cx: &Cx<P>) -> Div {
        let mut body = column()
            .gap(px(12.))
            .child(label(phase(task)))
            .children(review::requested_reviewers(task, false));
        if let Some(issue) = review::CheckIssue::of(task) {
            body = body.child(note(issue.advice()).text_color(rgb(RED)));
        }
        if task.candidate.is_none() {
            return body
                .child(note("Results appear when the worker returns a change."))
                .child(self.running(task));
        }
        let named = self.proposal_shown(task);
        body = body
            .child(note(summary_with_caption(task, named)))
            .children(review::coverage_note(task))
            .children(self.proposal_line(task, model, true, cx))
            .children(self.cloud_flow_line(model, cx));
        for (i, proof) in task.proofs.iter().enumerate() {
            let kind = review::proof_kind(proof);
            let (state, color) = review::proof_status(task, proof);
            let mut result = row()
                .id(("result", i))
                .flex_wrap()
                .pt(px(12.))
                .border_t_1()
                .border_color(rgb(RULE))
                .child(
                    column()
                        .gap(px(2.))
                        .flex_1()
                        .min_w(px(135.))
                        .child(label(&proof.id))
                        .child(note(kind))
                        .when(proof.failures > 0, |s| {
                            s.child(note(format!("Failures recorded · {}", proof.failures)))
                        }),
                )
                .child(note(state).text_color(rgb(color)));
            if let Some(digest) = &proof.log {
                let (id, log) = (proof.id.clone(), digest.clone());
                result = result.child(
                    button(
                        "log",
                        "View log",
                        model.is_live() && self.recording.is_none(),
                        cx.listener(move |p, _, w, cx| p.open_log(id.clone(), log.clone(), w, cx)),
                    )
                    .aria_label(format!("View log for {}", proof.id))
                    .border_color(rgb(RULE)),
                );
            }
            body = body.child(result);
        }
        body
    }
}

pub(crate) fn move_cursor(key: &str, cursor: usize, len: usize) -> Option<usize> {
    let last = len.checked_sub(1)?;
    let cursor = cursor.min(last);
    Some(match key {
        "up" => cursor.saturating_sub(1),
        "down" => (cursor + 1).min(last),
        "pageup" => cursor.saturating_sub(10),
        "pagedown" => (cursor + 10).min(last),
        "home" => 0,
        "end" => last,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_preview_keeps_literal_text_and_never_borrows_a_different_reply() {
        let previous = "First\n\nFollow-up:\nNext";
        let last = "Keep this literal\n\nFollow-up:\n🌱";
        let text = format!("{previous}{FOLLOW_UP_SEPARATOR}{last}");
        assert_eq!(split_turn(&text, Some(previous)), Some((previous, last)));
        assert_eq!(split_turn(&text, Some("Another request")), None);
        assert_eq!(split_turn(previous, None), Some(("First", "Next")));
        assert_eq!(split_turn("Only one", None), None);
        assert_eq!(split_turn("One\n\nFollow-up:\n ", None), None);
    }

    #[test]
    fn navigating_a_replaced_result_clamps_the_cursor() {
        assert_eq!(move_cursor("up", 8000, 0), None);
        assert_eq!(move_cursor("end", 0, 16), Some(15));
        assert_eq!(move_cursor("down", 400, 9), Some(8));
        assert_eq!(move_cursor("pageup", 9, 3), Some(0));
        assert_eq!(move_cursor("enter", 1, 3), None);
    }
}
