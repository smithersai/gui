//! A personal reading order, scoped to a single task. The preview lives only
//! in the reader. Nothing here writes to the conversation or its editor.
use super::*;
use studio_model::LayoutBlock as Block;

#[derive(Clone, PartialEq, Eq)]
struct Version {
    expect: Subject,
    layout: u64,
}

impl Version {
    fn current(task: &Task, model: &Model) -> Self {
        Self {
            expect: task.binding(),
            layout: model.layout(&task.id).map_or(0, |l| l.rev),
        }
    }
}

struct Preview {
    base: Version,
    blocks: String,
    editing: bool,
}

struct Save<T> {
    ticket: T,
    version: u64,
    blocks: String,
    accepted: bool,
}

pub(super) struct Personal<T> {
    task: String,
    epoch: String,
    // Invalidate a rendered action after even a purely local rearrangement.
    token: Rc<()>,
    preview: Option<Preview>,
    saving: Option<Save<T>>,
    error: Option<String>,
    pub(super) scroll: ScrollHandle,
}

impl<T> Personal<T> {
    pub(super) fn matches(&self, task: &Task, model: &Model) -> bool {
        model.supports_layout()
            && self.task == task.id
            && model.resume().is_some_and(|r| r.epoch == self.epoch)
    }

    fn reset(&mut self) {
        self.token = Rc::new(());
        self.preview = None;
        self.saving = None;
        self.error = None;
        self.scroll = ScrollHandle::new();
    }
}

impl<T> Workspace<T> {
    pub(super) fn follow_layout(&mut self, task: &Task, model: &Model) {
        if self
            .layout
            .as_ref()
            .is_some_and(|v| !v.matches(task, model))
        {
            if !model.is_live() {
                self.held_layout = self.layout.take().filter(|v| {
                    v.saving.is_some()
                        || v.error.is_some()
                        || v.preview.as_ref().is_some_and(|p| p.editing)
                });
            }
            self.close();
        }
        if let Some(held) = &mut self.held_layout {
            if held.task != task.id || (model.is_live() && !held.matches(task, model)) {
                self.held_layout = None;
            } else if model.status() == studio_model::Status::Offline
                && held.saving.as_ref().is_some_and(|save| !save.accepted)
            {
                // Never replay an unconfirmed write, even on the original host.
                held.saving = None;
                held.error = Some("Couldn’t confirm the save. Check the latest view.".into());
            }
        }
    }

    pub(super) fn return_to_layout(&mut self) -> bool {
        let Some(view) = &mut self.layout else {
            return false;
        };
        if self.view != View::Personal {
            return true;
        }
        if view.saving.is_some() {
            self.held_layout = self.layout.take();
            return false;
        }
        if view.preview.is_some() {
            view.reset();
            return true;
        }
        false
    }

    // Layout tickets are independent of coding tickets. In particular a save
    // neither disables Stop nor waits for an unrelated task row to advance.
    pub(crate) fn layout_event(&mut self, event: &Event<T>, model: &Model) -> bool
    where
        T: Eq,
    {
        let Some(view) = self.layout.as_mut().or(self.held_layout.as_mut()) else {
            return false;
        };
        let Some(save) = &mut view.saving else {
            return false;
        };
        match event {
            Event::Updated => {}
            Event::Accepted { ticket, task } if *ticket == save.ticket && *task == view.task => {
                save.accepted = true;
            }
            Event::Refused { ticket, detail } if *ticket == save.ticket => {
                view.error = Some(detail.clone());
                view.saving = None;
                return true;
            }
            Event::Accepted { ticket, .. } | Event::Unknown(ticket) if *ticket == save.ticket => {
                view.error = Some("Couldn’t confirm the save. Check the latest view.".into());
                view.saving = None;
                return true;
            }
            _ => return false,
        }
        // A slow client may skip straight to someone else's update. Keep the
        // stale preview for Reload unless the host shows this exact save.
        if save.accepted
            && let Some(layout) = model.layout(&view.task)
            && layout.rev > save.version
        {
            if layout.rev == save.version + 1
                && layout.blocks == save.blocks
                && layout.suggestion.is_none()
            {
                view.reset();
            } else {
                view.saving = None;
            }
        }
        !matches!(event, Event::Updated)
    }
}

enum Action {
    Preview { blocks: String, editing: bool },
    Arrange(Adjustment),
    Save(String),
    Cancel,
    Open(View),
}

#[derive(Clone, Copy)]
enum Adjustment {
    Add(Block),
    Up(usize),
    Down(usize),
    Remove(usize),
}

impl Adjustment {
    // Apply only at activation. A redraw needn't compute all possible orders.
    fn apply(self, blocks: &mut String) {
        let Some(mut order) = Block::parse(blocks) else {
            return;
        };
        match self {
            Self::Add(block) if !order.contains(&block) => order.push(block),
            Self::Up(i) if i > 0 && i < order.len() => order.swap(i, i - 1),
            Self::Down(i) if i + 1 < order.len() => order.swap(i, i + 1),
            Self::Remove(i) if order.len() > 1 && i < order.len() => {
                order.remove(i);
            }
            _ => return,
        }
        blocks.clear();
        for b in order {
            if !blocks.is_empty() {
                blocks.push(',');
            }
            blocks.push_str(b.token());
        }
    }
}

fn title(block: Block) -> &'static str {
    match block {
        Block::Request => "Request",
        Block::Branch => "Branch",
        Block::Runs => "Runs",
        Block::Proofs => "Checks",
        Block::Changes => "Changes",
        Block::Evidence => "Evidence",
        Block::Activity => "Activity",
    }
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn layout_button(
        &self,
        task: &Task,
        model: &Model,
        cx: &Cx<P>,
    ) -> Option<Stateful<Div>> {
        if !model.supports_layout() {
            return None;
        }
        let epoch = model.resume()?.epoch.clone();
        let version = Version::current(task, model);
        let suggested = model
            .layout(&task.id)
            .is_some_and(|l| l.suggestion.is_some());
        let held = self
            .workspace
            .held_layout
            .as_ref()
            .filter(|v| v.matches(task, model));
        let text = match held {
            Some(v) if v.saving.is_some() => "My view · Saving…",
            Some(v) if v.error.is_some() => "My view · Check save",
            Some(v) if v.preview.is_some() => "My view · Unsaved",
            _ if suggested => "My view · Suggestion",
            _ => "My view",
        };
        Some(
            button(
                format!("my-view-{}-{}-{}", task.id, task.revision, version.layout),
                text,
                self.recording.is_none() && !self.editor.marked(cx),
                cx.listener(move |p, _, w, cx| {
                    if p.workspace.view != View::Thread || !p.apps_ready(w, cx) {
                        return;
                    }
                    let live = p.port.borrow();
                    let model = live.model();
                    let Some(task) = p.current(model) else { return };
                    if !model.supports_layout()
                        || model.resume().is_none_or(|r| r.epoch != epoch)
                        || Version::current(task, model) != version
                    {
                        return;
                    }
                    let mut view = p
                        .workspace
                        .held_layout
                        .take()
                        .filter(|v| v.matches(task, model))
                        .unwrap_or_else(|| Personal {
                            task: task.id.clone(),
                            epoch: epoch.clone(),
                            token: Rc::new(()),
                            preview: None,
                            saving: None,
                            error: None,
                            scroll: ScrollHandle::new(),
                        });
                    view.token = Rc::new(());
                    p.workspace.layout = Some(view);
                    drop(live);
                    p.inspect(View::Personal, w, cx);
                }),
            )
            .debug_selector(|| "my-view".into())
            .when(suggested || held.is_some_and(|v| v.error.is_some()), |s| {
                s.bg(rgb(0xfff1cb)).text_color(rgb(GOLD))
            })
            .child(icon(Glyph::ChevronRight).size(px(13.))),
        )
    }

    fn layout_action(
        &mut self,
        token: &Rc<()>,
        version: &Version,
        action: &Action,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        if self.workspace.view != View::Personal || !self.apps_ready(w, cx) {
            return;
        }
        let port = self.port.clone();
        let live = port.borrow();
        let model = live.model();
        let Some(task) = self.current(model) else {
            return;
        };
        let Some(view) = &self.workspace.layout else {
            return;
        };
        if !view.matches(task, model)
            || !Rc::ptr_eq(&view.token, token)
            || view.saving.is_some()
            || &Version::current(task, model) != version
        {
            return;
        }
        if let Action::Open(target) = action {
            if self.can_inspect(*target, task) {
                drop(live);
                self.inspect(*target, w, cx);
            }
            return;
        }
        drop(live);
        let Some(view) = &mut self.workspace.layout else {
            return;
        };
        if view.preview.as_ref().is_some_and(|p| &p.base != version)
            && !matches!(action, Action::Cancel)
        {
            return;
        }
        view.token = Rc::new(());
        view.error = None;
        match action {
            Action::Preview { blocks, editing } => {
                view.preview = Some(Preview {
                    base: version.clone(),
                    blocks: blocks.clone(),
                    editing: *editing,
                });
                view.scroll = ScrollHandle::new();
                w.focus(&self.heading, cx);
            }
            Action::Arrange(step) => {
                if let Some(preview) = &mut view.preview {
                    step.apply(&mut preview.blocks);
                }
            }
            Action::Cancel => {
                view.reset();
                w.focus(&self.heading, cx);
            }
            Action::Save(blocks) => {
                match port.borrow_mut().send(Command::Layout {
                    expect: version.expect.clone(),
                    version: version.layout,
                    blocks,
                }) {
                    Ok(ticket) => {
                        view.saving = Some(Save {
                            ticket,
                            version: version.layout,
                            blocks: blocks.clone(),
                            accepted: false,
                        })
                    }
                    Err(message) => view.error = Some(message),
                }
                w.focus(&self.heading, cx);
            }
            Action::Open(_) => unreachable!(),
        }
        cx.notify();
    }

    pub(super) fn personal_view(&self, task: &Task, model: &Model, cx: &Cx<P>) -> Div {
        let Some(view) = self
            .workspace
            .layout
            .as_ref()
            .filter(|v| v.matches(task, model))
        else {
            return note("This view is unavailable.");
        };
        let version = Version::current(task, model);
        let layout = model.layout(&task.id);
        let saved = layout.map_or("", |l| l.blocks.as_str());
        let suggestion = layout.and_then(|l| l.suggestion.as_deref());
        let preview = view.preview.as_ref();
        let blocks = preview.map_or(saved, |p| p.blocks.as_str());
        let editing = preview.is_some_and(|p| p.editing);
        let stale = preview.is_some_and(|p| p.base != version);
        let saving = view.saving.is_some();
        let Some(order) = Block::parse(blocks) else {
            return note("Couldn’t read this view.");
        };

        let action = |id: &str, name: &str, enabled: bool, act: Action| {
            let token = view.token.clone();
            let version = version.clone();
            let selector = format!("layout-{id}");
            let key = format!(
                "{selector}-{}-{}-{}",
                task.id, task.revision, version.layout
            );
            let enabled = enabled && !saving && self.recording.is_none() && !self.editor.marked(cx);
            let main = matches!(id, "save" | "use");
            // Never let a pointer-down or a focused Save survive a change of order.
            let key = if main { format!("{key}-{blocks}") } else { key };
            let listener =
                cx.listener(move |p, _, w, cx| p.layout_action(&token, &version, &act, w, cx));
            let button = if main {
                primary(control(key, name, enabled, listener), enabled)
            } else {
                button(key, name, enabled, listener)
            };
            button.debug_selector(move || selector.clone()).flex_none()
        };

        let mut body = column().gap(px(10.));
        let edit = || {
            action(
                "edit",
                "Edit view",
                true,
                Action::Preview {
                    blocks: blocks.into(),
                    editing: true,
                },
            )
        };
        let mut bar = row().flex_wrap().gap(px(5.));
        let heading = if saving {
            "Saving view…"
        } else if editing {
            "Live preview"
        } else if preview.is_some() {
            "ChatGPT suggestion · Preview"
        } else {
            phase(task)
        };
        bar = bar.child(label(heading).text_size(px(15.)));
        if preview.is_some() || saving {
            bar = bar.child(note(phase(task)));
        }
        bar = bar.child(div().flex_1());
        if saving {
            // Keep the pending preview intact until both the receipt and row arrive.
        } else if stale {
            bar = bar.child(
                action("reload", "Reload view", true, Action::Cancel).border_color(rgb(EDGE)),
            );
        } else if editing {
            bar = bar
                .child(action("cancel", "Cancel", true, Action::Cancel))
                .child(action(
                    "save",
                    "Save view",
                    blocks != saved,
                    Action::Save(blocks.into()),
                ));
        } else if preview.is_some() {
            bar = bar
                .child(edit())
                .child(action(
                    "dismiss",
                    "Dismiss",
                    true,
                    Action::Save(saved.into()),
                ))
                .child(action("use", "Use view", true, Action::Save(blocks.into())));
        } else {
            if suggestion.is_none() && !saved.is_empty() {
                bar = bar.child(
                    action("reset", "Reset", true, Action::Save(String::new()))
                        .tooltip(tip("Restore Studio’s default order for this task")),
                );
            }
            if suggestion.is_none()
                && let Some(previous) = layout.and_then(|l| l.previous.as_ref())
            {
                bar = bar.child(
                    action("undo", "Undo", true, Action::Save(previous.clone()))
                        .tooltip(tip("Restore the previous order for this task")),
                );
            }
            bar = bar.child(edit().border_color(rgb(RULE)));
        }
        body = body.child(bar);
        if stale && !saving {
            body = body.child(note("The task or its view changed. Your preview is still here. Reload to see the latest view and discard this preview.").text_color(rgb(GOLD)));
        } else if let Some(error) = &view.error {
            body = body.child(note(error).text_color(rgb(RED)));
        }
        if let Some(suggested) = suggestion
            && !stale
            && !saving
        {
            if preview.is_none() {
                body = body.child(
                    row()
                        .flex_wrap()
                        .px(px(9.))
                        .py(px(4.))
                        .rounded(px(5.))
                        .bg(rgb(0xfff1cb))
                        .child(label("ChatGPT suggested a view").text_color(rgb(GOLD)))
                        .child(div().flex_1())
                        .child(
                            action(
                                "preview",
                                "Preview",
                                true,
                                Action::Preview {
                                    blocks: suggested.into(),
                                    editing: false,
                                },
                            )
                            .child(icon(Glyph::ChevronRight).size(px(13.))),
                        ),
                );
            } else if editing {
                body = body.child(note("Saving this view will clear the ChatGPT suggestion."));
            }
        }
        body = body.children(review::task_notices(task));
        if !order.contains(&Block::Proofs) {
            if task
                .proofs
                .iter()
                .any(|proof| proof.verdict == Some(Verdict::Failed))
            {
                body = body.child(note("A required check or review failed.").text_color(rgb(RED)));
            } else if task.evidence.failures > 0 {
                body = body.child(
                    note(format!("Recorded failures · {}", task.evidence.failures))
                        .text_color(rgb(GOLD)),
                );
            }
            body = body.children(review::coverage_note(task));
        }
        if !order.contains(&Block::Runs)
            && task
                .runs
                .iter()
                .any(|r| r.withdrawn || r.status == studio_model::RunStatus::Unknown)
        {
            body = body.child(
                note("A run may still be active. Check Activity for details.").text_color(rgb(RED)),
            );
        }
        let no_tests_pinned = review::pinned_no_tests(task) || self.proposal_named(task);
        if review::markers_only(task) && !order.contains(&Block::Evidence) {
            body = body.child(note(review::marker_scope(no_tests_pinned)));
        }
        let changing = editing && !saving && !stale;
        if changing && order.len() < Block::ALL.len() {
            let mut add = row().flex_wrap().gap(px(4.)).child(note("Add"));
            for block in Block::ALL.into_iter().filter(|b| !order.contains(b)) {
                add = add.child(
                    action(
                        &format!("add-{}", block.token()),
                        title(block),
                        true,
                        Action::Arrange(Adjustment::Add(block)),
                    )
                    .aria_label(format!("Add {}", title(block)))
                    .border_color(rgb(RULE)),
                );
            }
            body = body.child(add);
        }

        for (i, &block) in order.iter().enumerate() {
            let name = title(block);
            let token = block.token();
            let mut head = row().gap(px(4.)).flex_wrap();
            let target = match block {
                Block::Changes => Some(View::Change),
                Block::Evidence => Some(View::Evidence),
                Block::Activity => Some(View::Activity),
                _ => None,
            };
            if let Some(target) = target {
                head = head.child(
                    action(
                        &format!("open-{token}"),
                        name,
                        self.can_inspect(target, task),
                        Action::Open(target),
                    )
                    .aria_label(format!("Show {}", name.to_lowercase()))
                    .pl(px(0.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(icon(Glyph::ChevronRight).size(px(13.))),
                );
            } else {
                head = head.child(label(if block == Block::Branch {
                    apps::branch_title(task)
                } else {
                    name
                }));
            }
            if changing {
                let up = format!("Move {name} up");
                let down = format!("Move {name} down");
                head = head
                    .child(div().flex_1())
                    .child(
                        action(
                            &format!("up-{token}"),
                            "↑",
                            i > 0,
                            Action::Arrange(Adjustment::Up(i)),
                        )
                        .aria_label(up.clone())
                        .tooltip(tip(up))
                        .px(px(4.)),
                    )
                    .child(
                        action(
                            &format!("down-{token}"),
                            "↓",
                            i + 1 < order.len(),
                            Action::Arrange(Adjustment::Down(i)),
                        )
                        .aria_label(down.clone())
                        .tooltip(tip(down))
                        .px(px(4.)),
                    )
                    .child(
                        action(
                            &format!("remove-{token}"),
                            "Remove",
                            order.len() > 1,
                            Action::Arrange(Adjustment::Remove(i)),
                        )
                        .aria_label(format!("Remove {name}"))
                        .text_color(rgb(DIM)),
                    );
            }
            let section = column()
                .gap(px(5.))
                .border_t_1()
                .border_color(rgb(RULE))
                .pt(px(8.))
                .child(head);
            let section = match block {
                Block::Request => self.request_block(section, task),
                Block::Branch => apps::branch_block(section, task),
                Block::Runs => apps::runs_block(section, task),
                Block::Proofs => apps::proofs_block(section, task),
                Block::Changes => {
                    let counts = self
                        .diff
                        .as_ref()
                        .filter(|d| task.candidate.as_ref().is_some_and(|c| d.digest == c.diff))
                        .and_then(|d| d.totals);
                    let detail = match counts {
                        Some(c) => format!(
                            "{} {}   +{}   −{}",
                            c.files,
                            if c.files == 1 { "file" } else { "files" },
                            c.added,
                            c.removed
                        ),
                        None if review::has_only_earlier_change(task) => {
                            "No new change to review.".into()
                        }
                        None if task.candidate.is_none() => "No changes yet.".into(),
                        None if self.blob.is_some() => "Loading changes…".into(),
                        None if self.diff.is_none() => {
                            "Changes unavailable. Retry from the conversation.".into()
                        }
                        None => format!("From {} · r{}", &task.plan.base[..8], task.revision),
                    };
                    section.child(note(detail))
                }
                Block::Evidence => section.child(note(if task.candidate.is_some() {
                    review::summary_with_caption(task, no_tests_pinned)
                } else if review::has_only_earlier_change(task) {
                    "No results for this attempt.".into()
                } else {
                    "Results appear when the worker returns a change.".into()
                })),
                Block::Activity => section.child(note(format!(
                    "{} · r{} · Host update {}",
                    task.id, task.revision, task.rev
                ))),
            };
            body = body.child(
                section
                    .id(format!("layout-block-{token}"))
                    .debug_selector(move || format!("layout-block-{token}")),
            );
        }
        column().items_center().child(body.w_full().max_w(px(880.)))
    }
}
