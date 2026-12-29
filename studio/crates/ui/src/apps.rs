//! Installed views describe a reading order. Data and destinations always come
//! from this page. App text is literal, and never reaches the draft or a command.
use super::*;
use studio_model::{AppBlock, AppView, Flow, Found, Lookup, ProofKind, RunStatus, Verdict};
use studio_wire::CapabilityState;

fn available(model: &Model) -> bool {
    model.is_live()
        && model.door() == Some(Door::Person)
        && model.capability("studio.apps") == CapabilityState::Proven
}

// A Port can also be supplied by an embedder. Reject the entire response if a
// value is malformed, including invisible direction changes in labels.
fn valid(views: &[AppView]) -> bool {
    fn literal(s: &str, limit: usize) -> bool {
        s.len() <= limit && !s.trim_matches(' ').is_empty()
            && !s.chars().any(|c| c.is_control() || matches!(c,
                '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    }
    fn part(s: &str, min: usize) -> bool {
        (min..=40).contains(&s.len())
            && s.as_bytes()[0].is_ascii_lowercase()
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }
    (1..=8).contains(&views.len())
        && views.iter().enumerate().all(|(i, v)| {
            v.id.split_once('/')
                .is_some_and(|(a, b)| part(a, 2) && part(b, 1))
                && !views[..i].iter().any(|other| other.id == v.id)
                && literal(&v.title, 64)
                && (1..=8).contains(&v.blocks.len())
                && v.blocks.iter().all(|b| match b {
                    AppBlock::Text { text } => literal(text, 384),
                    _ => true,
                })
        })
}

pub(super) struct Installed<T> {
    subject: Subject,
    epoch: String,
    pending: Option<T>,
    views: Rc<[AppView]>,
    // Keep only the ID across a refresh. The host can reorder or remove every view.
    selected: Option<String>,
    damaged: bool,
    pub(super) scroll: ScrollHandle,
}

impl<T> Installed<T> {
    fn view(&self) -> Option<&AppView> {
        let id = self.selected.as_deref()?;
        self.views.iter().find(|view| view.id == id)
    }

    pub(super) fn matches(&self, task: &Task, model: &Model) -> bool {
        available(model)
            && self.subject.task == task.id
            && self.subject.revision == task.revision
            && model.resume().is_some_and(|r| r.epoch == self.epoch)
    }
}

impl<T> Workspace<T> {
    pub(crate) fn waiting_for_apps(&self, ticket: T) -> bool
    where
        T: Copy + Eq,
    {
        self.apps
            .as_ref()
            .is_some_and(|a| a.pending == Some(ticket))
    }

    pub(crate) fn cancel_loading_apps(&mut self) {
        if self.apps.as_ref().is_some_and(|a| a.pending.is_some()) {
            self.close();
        }
    }

    pub(super) fn return_to_apps(&mut self) -> bool {
        let Some(a) = &mut self.apps else {
            return false;
        };
        if self.view != View::Apps {
            return true;
        }
        if a.views.len() > 1 && a.view().is_some() {
            a.selected = None;
            a.scroll = ScrollHandle::new();
            return true;
        }
        false
    }

    pub(super) fn scroll_apps(&self, key: &str) -> bool {
        let Some(a) = &self.apps else { return false };
        let mut offset = a.scroll.offset();
        let bottom = -a.scroll.max_offset().y.max(px(0.));
        let page = (a.scroll.bounds().size.height - px(24.)).max(px(24.));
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
        a.scroll.set_offset(offset);
        true
    }
}

impl<P: Port> WorkingPage<P> {
    fn apps_ready(&self, w: &Window, cx: &Cx<P>) -> bool {
        w.is_visible()
            && self.files.is_none()
            && self.sheet.is_none()
            && self.recording.is_none()
            && !self.editor.marked(cx)
    }

    pub(super) fn apps_button(
        &self,
        task: &Task,
        model: &Model,
        cx: &Cx<P>,
    ) -> Option<Stateful<Div>> {
        if !available(model) {
            return None;
        }
        let subject = task.binding();
        let epoch = model.resume()?.epoch.clone();
        let open = self.workspace.apps.as_ref();
        let (id, title) = match open {
            None => ("apps", "Apps"),
            Some(a) if a.pending.is_some() || !a.matches(task, model) => return None,
            Some(a) if a.views.is_empty() => ("retry-apps", "Retry apps"),
            Some(a) if a.view().is_some() => ("refresh-view", "Refresh view"),
            Some(_) => ("refresh-apps", "Refresh apps"),
        };
        let origin = open.map(|a| (a.views.clone(), a.selected.clone()));
        Some(
            button(
                id,
                title,
                self.recording.is_none() && !self.editor.marked(cx),
                cx.listener(move |p, _, w, cx| {
                    if !p.apps_ready(w, cx) {
                        return;
                    }
                    // A second click, or a click queued before a selection change,
                    // cannot start another read or replace a newer view.
                    let selected = match (&origin, p.workspace.view, &p.workspace.apps) {
                        (None, View::Thread, None) => None,
                        (Some((views, id)), View::Apps, Some(a))
                            if a.pending.is_none()
                                && Rc::ptr_eq(views, &a.views)
                                && *id == a.selected =>
                        {
                            id.clone()
                        }
                        _ => return,
                    };
                    let mut a = Installed {
                        subject: subject.clone(),
                        epoch: epoch.clone(),
                        pending: None,
                        views: Rc::from([]),
                        selected,
                        damaged: false,
                        scroll: ScrollHandle::new(),
                    };
                    let mut port = p.port.borrow_mut();
                    let model = port.model();
                    if !p.current(model).is_some_and(|t| a.matches(t, model)) {
                        return;
                    }
                    a.pending = port.lookup(Lookup::Apps).ok();
                    drop(port);
                    p.workspace.apps = Some(a);
                    p.inspect(View::Apps, w, cx);
                }),
            )
            .debug_selector(move || id.to_owned())
            .when(open.is_none(), |s| {
                s.child(icon(Glyph::Layers).size(px(14.)))
            })
            .when(open.is_some(), |s| {
                s.border_color(rgb(RULE))
                    .tooltip(tip("Read installed views from the host again"))
            }),
        )
    }

    pub(crate) fn found_apps(&mut self, result: Result<Found, String>, w: &Window) {
        let Some(a) = &mut self.workspace.apps else {
            return;
        };
        let live = self.port.borrow();
        let model = live.model();
        if self.workspace.view != View::Apps
            || !w.is_visible()
            || self.files.is_some()
            || self.sheet.is_some()
            || !self
                .key
                .as_deref()
                .and_then(|id| model.task(id))
                .is_some_and(|t| a.matches(t, model))
        {
            self.workspace.close();
            return;
        }
        a.pending = None;
        match result {
            Ok(Found::Apps { views }) if valid(&views) => {
                if a.selected.is_none()
                    && let [only] = views.as_slice()
                {
                    a.selected = Some(only.id.clone());
                }
                a.views = views.into();
            }
            Ok(_) => a.damaged = true,
            Err(_) => {}
        }
    }

    // Preserve the originating view and scroll position through the trusted
    // readers. A click queued by a previous app instance has no destination.
    fn app_action(
        &self,
        a: &Installed<P::Ticket>,
        index: usize,
        title: &str,
        target: View,
        enabled: bool,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let views = a.views.clone();
        let selected = a.selected.clone();
        button(
            ("app-action", index),
            title,
            enabled && self.recording.is_none(),
            cx.listener(move |p, _, w, cx| {
                if p.workspace.view != View::Apps || !p.apps_ready(w, cx) {
                    return;
                }
                let Some(open) = &p.workspace.apps else {
                    return;
                };
                let live = p.port.borrow();
                let model = live.model();
                let Some(task) = p.current(model) else { return };
                if !Rc::ptr_eq(&open.views, &views)
                    || selected != open.selected
                    || !open.matches(task, model)
                    || !p.can_inspect(target, task)
                {
                    return;
                }
                drop(live);
                if target == View::Apps
                    && let Some(open) = &mut p.workspace.apps
                {
                    open.selected = Some(views[index].id.clone());
                    open.scroll = ScrollHandle::new();
                }
                p.inspect(target, w, cx);
            }),
        )
        .debug_selector(move || format!("app-action-{index}"))
        .border_color(rgb(RULE))
        .child(icon(Glyph::ChevronRight).size(px(13.)))
    }

    fn can_inspect(&self, target: View, task: &Task) -> bool {
        match target {
            View::Change => task
                .candidate
                .as_ref()
                .is_some_and(|c| self.diff.as_ref().is_some_and(|d| d.digest == c.diff)),
            View::Evidence => task.candidate.is_some(),
            View::Activity | View::Apps => true,
            _ => false,
        }
    }

    pub(super) fn installed_view(&self, task: &Task, model: &Model, cx: &Cx<P>) -> Div {
        let Some(a) = self
            .workspace
            .apps
            .as_ref()
            .filter(|a| a.matches(task, model))
        else {
            return column().child(note("Apps are unavailable."));
        };
        let mut body = column().gap(px(12.));
        if a.pending.is_some() {
            return body.child(note(if a.selected.is_some() {
                "Refreshing view…"
            } else {
                "Opening installed apps…"
            }));
        }
        if a.views.is_empty() {
            return body.child(
                row()
                    .flex_wrap()
                    .child(note(if a.damaged {
                        "The host returned a damaged app list."
                    } else {
                        "Installed apps are unavailable."
                    }))
                    .children(self.apps_button(task, model, cx)),
            );
        }
        let Some(view) = a.view() else {
            body = body.child(
                row()
                    .flex_wrap()
                    .child(label("Installed apps"))
                    .child(div().flex_1())
                    .children(self.apps_button(task, model, cx)),
            );
            if a.selected.is_some() {
                body = body.child(note("This view is no longer available."));
            }
            for (i, view) in a.views.iter().enumerate() {
                body = body.child(
                    row()
                        .id(("installed", i))
                        .flex_wrap()
                        .child(
                            self.app_action(a, i, &view.title, View::Apps, true, cx)
                                .aria_label(format!("Open {} · {}", view.title, view.id)),
                        )
                        .child(note(&view.id)),
                );
            }
            return body;
        };
        body = body.child(
            row()
                .flex_wrap()
                .child(
                    row()
                        .flex_none()
                        .justify_center()
                        .size(px(34.))
                        .rounded(px(7.))
                        .bg(rgb(0xffda45))
                        .child(icon(Glyph::Layers).size(px(20.))),
                )
                .child(
                    column()
                        .flex_1()
                        .min_w(px(155.))
                        .gap(px(2.))
                        .child(
                            div()
                                .id("app-title")
                                .role(Aria::Heading)
                                .aria_level(2)
                                .aria_label(view.title.clone())
                                .text_size(px(19.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(view.title.clone()),
                        )
                        .child(
                            row()
                                .flex_wrap()
                                .child(note(format!("Installed app · {}", view.id)))
                                .child(label(phase(task))),
                        ),
                )
                .children(self.apps_button(task, model, cx)),
        );
        let mut actions = None;
        for (i, block) in view.blocks.iter().enumerate() {
            let link = match block {
                AppBlock::Changes => Some(("Show changes", View::Change)),
                AppBlock::Evidence => Some(("Show evidence", View::Evidence)),
                AppBlock::Activity => Some(("Show activity", View::Activity)),
                _ => None,
            };
            if let Some((name, target)) = link {
                let buttons = actions.take().unwrap_or_else(|| row().flex_wrap());
                actions = Some(buttons.child(self.app_action(
                    a,
                    i,
                    name,
                    target,
                    self.can_inspect(target, task),
                    cx,
                )));
                continue;
            }
            body = body.children(actions.take());
            let section = match block {
                AppBlock::Text { text } => column()
                    .gap(px(3.))
                    .pl(px(12.))
                    .py(px(3.))
                    .border_l_2()
                    .border_color(rgb(EDGE))
                    .child(note("App note"))
                    .child(words(text)),
                AppBlock::Request => section("Request")
                    .child(words(&task.text))
                    .when(self.here.edited(), |s| {
                        s.child(note("Unsent edits stay in your draft."))
                    }),
                AppBlock::Branch => {
                    let (title, branch, revision) = match &task.applied {
                        Some(done) => ("Local branch", &done.branch, done.revision),
                        None => ("Target branch", &task.branch, task.revision),
                    };
                    section(title).child(
                        row()
                            .child(icon(Glyph::Branch))
                            .child(
                                code()
                                    .min_w_0()
                                    .flex_1()
                                    .whitespace_normal()
                                    .child(words(branch)),
                            )
                            .child(note(format!("r{revision}"))),
                    )
                }
                AppBlock::Runs => runs_block(task),
                AppBlock::Proofs => proofs_block(task),
                _ => unreachable!(),
            };
            body = body.child(section.id(("app-block", i)));
        }
        column()
            .items_center()
            .child(body.children(actions).w_full().max_w(px(880.)))
    }
}

fn section(title: &str) -> Div {
    column()
        .gap(px(6.))
        .pt(px(10.))
        .border_t_1()
        .border_color(rgb(RULE))
        .child(label(title).text_color(rgb(DIM)))
}

fn runs_block(task: &Task) -> Div {
    let mut body = section("Open runs");
    if task.runs.is_empty() {
        return body.child(note("No open runs."));
    }
    for (i, run) in task.runs.iter().enumerate() {
        let kind = match run.flow {
            Flow::Attempt => "Worker",
            Flow::Check => "Check",
            Flow::Review => "Review",
            Flow::Apply => "Branch",
        };
        let (state, tint) = match run.status {
            _ if run.withdrawn => ("Withdrawn · Stop unconfirmed", RED),
            RunStatus::Unknown => ("Outcome unknown", RED),
            RunStatus::Requested => ("Requested", DIM),
            RunStatus::Acknowledged => ("Acknowledged", INK),
        };
        body = body.child(
            row()
                .id(("app-run", i))
                .flex_wrap()
                .child(label(format!("{kind} · r{}", run.revision)))
                .child(
                    note(run.reference.as_deref().unwrap_or(&run.id))
                        .flex_1()
                        .min_w(px(95.)),
                )
                .child(note(state).text_color(rgb(tint))),
        );
    }
    body
}

fn proofs_block(task: &Task) -> Div {
    const AMBER: u32 = 0x8b5604;
    let mut body = section("Checks and reviews");
    if task.proofs.is_empty() {
        body = body.child(note("No results reported."))
    }
    let mut limited = task.evidence.consistent > 0;
    for (i, p) in task.proofs.iter().enumerate() {
        let kind = match p.kind {
            ProofKind::Check => "Check",
            ProofKind::Review if p.independent => "Independent review",
            ProofKind::Review => "Shared-provider review",
        };
        let (state, tint) = match p.verdict {
            Some(Verdict::Consistent) => {
                limited = true;
                ("Limited coverage", AMBER)
            }
            Some(Verdict::Failed) => ("Failed", RED),
            Some(Verdict::Passed) => match (p.kind, p.id.as_str()) {
                (ProofKind::Check, "merge-markers") => ("No new merge markers", GREEN),
                (ProofKind::Review, "model-review") => ("Model review passed", GREEN),
                _ => ("Passed", GREEN),
            },
            None => ("Pending", DIM),
        };
        body = body.child(
            row()
                .id(("app-proof", i))
                .flex_wrap()
                .child(
                    column()
                        .id("proof-info")
                        .flex_1()
                        .min_w(px(145.))
                        .gap(px(1.))
                        .child(label(&p.id))
                        .child(note(kind))
                        .when(p.failures > 0, |s| {
                            s.child(note(format!("Recorded failures · {}", p.failures)))
                        }),
                )
                .child(label(state).text_color(rgb(tint))),
        );
    }
    if limited {
        body = body.child(note("Limited coverage · The check definition changed or the check did not receive every changed file.").text_color(rgb(AMBER)));
    }
    body
}
