//! One host-owned follow-up, separate from the editable draft and the current scope.

use super::*;
use gpui::Entity;
use studio_composer::{Buffer, Composer, ComposerEvent, Mode};
use studio_model::{Plan, Queued, Rejection, Verdict};

/// The host can change a ticket without changing the scope revision. Capture
/// the actual target when rendering Edit and recheck it at both activations.
#[derive(Clone)]
struct Target {
    epoch: String,
    expect: Subject,
    plan: Plan,
    route: Route,
    ticket: String,
}

/// A held ticket can be copied into the original instruction, never into
/// another local edit. Keep both the selected terms and the live catalog
/// entry so a refresh cannot retarget a pending click.
#[derive(PartialEq, Eq)]
struct HeldDraft {
    epoch: String,
    expect: Subject,
    rev: u64,
    plan: Plan,
    queued: Queued,
    selected: Option<Route>,
    live: Option<Route>,
    token: editor::Token,
}

impl HeldDraft {
    fn button_id(&self) -> ElementId {
        let mut id = DefaultHasher::new();
        (
            &self.epoch,
            &self.expect.task,
            self.expect.revision,
            self.rev,
            &self.queued.id,
            self.selected.as_ref().map(|r| model_row_id(0, r)),
            self.live.as_ref().map(|r| model_row_id(0, r)),
        )
            .hash(&mut id);
        ("use-held", id.finish()).into()
    }
}

impl Target {
    fn new(model: &Model, task: &Task, queued: &Queued) -> Option<Self> {
        let route = model.route(&task.plan.route.id)?;
        if !model.is_live()
            || !model.allows_replace_queued(task)
            || route.provider != task.plan.route.provider
            || !runnable(route)
        {
            return None;
        }
        Some(Self {
            epoch: model.resume()?.epoch.clone(),
            expect: task.binding(),
            plan: task.plan.clone(),
            route: route.clone(),
            ticket: queued.id.clone(),
        })
    }

    fn current<'a>(&self, model: &'a Model) -> Result<&'a Queued, &'static str> {
        if !model.is_live() {
            return Err("Reconnect to check the queue. Your edit is still here.");
        }
        if model.resume().is_none_or(|r| r.epoch != self.epoch) {
            return Err("The workspace changed. Your edit belongs to the previous workspace.");
        }
        let Some(task) = model.task(&self.expect.task) else {
            return Err("This task is no longer listed. Your edit is still here.");
        };
        if task.revision != self.expect.revision {
            return Err("Work advanced. This edit belongs to the earlier revision.");
        }
        let Some(queued) = &task.queued else {
            return Err("Nothing is queued now. Your edit is still here.");
        };
        if queued.held {
            return Err("The follow-up is on hold. Copy your edit before cancelling.");
        }
        if queued.id != self.ticket {
            return Err(
                "The queue changed. Choose Copy edit, then Cancel. Review the current message, open Edit and paste.",
            );
        }
        if task.plan != self.plan
            || model
                .route(&self.route.id)
                .is_none_or(|r| !r.is_choice(&self.route))
        {
            return Err("The work plan or model changed. Your edit is still here.");
        }
        if !model.allows_replace_queued(task) {
            return Err("This follow-up can no longer be edited. Your edit is still here.");
        }
        Ok(queued)
    }
}

pub(crate) struct QueueEdit {
    target: Target,
    pub(crate) field: Entity<Composer>,
    error: Option<String>,
}

impl QueueEdit {
    pub(crate) fn marked(&self, cx: &App) -> bool {
        self.field.read(cx).is_composing()
    }

    fn blocked(&self, model: &Model, cx: &App) -> Option<String> {
        let queued = match self.target.current(model) {
            Ok(queued) => queued,
            Err(reason) => return Some(reason.into()),
        };
        let input = self.field.read(cx);
        if input.is_composing() {
            return Some("Finish editing this phrase.".into());
        }
        if input.text() == queued.text {
            return Some("Edit the follow-up to save a change.".into());
        }
        let target = &self.target;
        let error = model
            .check_replacement(
                &target.expect,
                &target.ticket,
                &target.route.id,
                input.text(),
            )
            .err()?;
        Some(match error {
            Rejection::TextMissing => "Enter a follow-up.".into(),
            Rejection::TextTooLong => {
                "Shorten the follow-up to fit the 16 KiB request limit.".into()
            }
            _ => error.to_string(),
        })
    }
}

impl Place {
    pub(crate) fn queue_error(&mut self, message: String) {
        if let Some(edit) = &mut self.queue_edit {
            edit.error = Some(message);
        }
    }
}

fn held_reason(task: &Task) -> &'static str {
    if task.stop_requested || matches!(task.phase, Phase::Stopped | Phase::Stopping) {
        "Work was stopped."
    } else if task.phase == Phase::Unknown {
        "The outcome is unknown."
    } else if task
        .proofs
        .iter()
        .any(|p| p.verdict == Some(Verdict::Failed))
    {
        "A check or review failed."
    } else if review::limited(task) {
        "Check coverage was limited."
    } else if task.problem.as_deref() == Some("plan_mismatch") {
        "The work plan changed."
    } else if task.phase == Phase::Failed {
        "Work failed."
    } else {
        // The ticket has no reason field. Never guess which earlier condition held it.
        "Studio couldn’t confirm a clean result."
    }
}

impl<P: Port> WorkingPage<P> {
    fn held_draft(&self, model: &Model, cx: &App) -> Option<HeldDraft> {
        let task = self.current(model)?;
        let queued = task.queued.as_ref()?;
        let draft = &self.here.draft;
        if !queued.held
            || task.phase != Phase::Stopped
            || !model.is_live()
            || !model.supports_queue()
            || !self.can_switch_composer(cx)
            || self.files.is_some()
            || self.search.marked(cx)
            || !draft.bound_to(task)
            || draft.follow_up
            || draft.has_edits(task)
            || self.editor.text(cx) != task.text
        {
            return None;
        }
        Some(HeldDraft {
            epoch: model.resume()?.epoch.clone(),
            expect: task.binding(),
            rev: task.rev,
            plan: task.plan.clone(),
            queued: queued.clone(),
            selected: draft.route.clone(),
            live: draft
                .route
                .as_ref()
                .and_then(|r| model.route(&r.id))
                .cloned(),
            token: self.editor.token(cx),
        })
    }

    fn use_held(&mut self, target: &HeldDraft, w: &mut Window, cx: &mut Cx<P>) {
        if !w.is_visible()
            || self.held_draft(self.port.borrow().model(), cx).as_ref() != Some(target)
        {
            cx.notify();
            return;
        }
        // Append in one undo step. The original ticket still blocks sending
        // until the person explicitly removes it.
        let addition = [FOLLOW_UP_SEPARATOR, &target.queued.text].concat();
        if self.editor.append_paragraph(&addition, w, cx) {
            self.interrupt();
            self.here.message = None;
            self.changed(cx);
            self.editor.focus(w, cx);
            reveal_focus(w, cx);
        }
    }

    pub(crate) fn edit_latest_queued(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        let target = {
            let live = self.port.borrow();
            let model = live.model();
            self.current(model)
                .and_then(|t| Target::new(model, t, t.queued.as_ref()?))
        };
        if let Some(target) = target {
            self.edit_queued(&target, w, cx);
            return self.here.queue_edit.is_some();
        }
        false
    }

    fn edit_queued(&mut self, target: &Target, w: &mut Window, cx: &mut Cx<P>) {
        if self.key.as_ref() != Some(&target.expect.task)
            || self.here.queue_edit.is_some()
            || self.sheet.is_some()
            || self.recording.is_some()
            || self.busy()
            || self.editing_phrase(cx)
        {
            return;
        }
        let buffer = {
            let port = self.port.borrow();
            let Ok(queued) = target.current(port.model()) else {
                return;
            };
            let Ok(buffer) = Buffer::new(&queued.text) else {
                return;
            };
            buffer
        };
        let field = cx.new(|cx| Composer::new(buffer, Mode::FollowUp, "Edit queued follow-up", cx));
        cx.subscribe_in(&field, w, |p, field, event: &ComposerEvent, w, cx| {
            let Some(edit) = &mut p.here.queue_edit else {
                return;
            };
            if field != &edit.field {
                return;
            }
            match event {
                ComposerEvent::Changed(_) => edit.error = None,
                ComposerEvent::Rejected(error) => edit.error = Some(error.to_string()),
                ComposerEvent::SubmitRequested(token)
                    if *token == field.read(cx).edit_token()
                        && field.focus_handle(cx).is_focused(w) =>
                {
                    p.save_queue_edit(field, w, cx);
                }
                // Shift-Command-Return must never add another follow-up here.
                _ => return,
            }
            cx.notify();
        })
        .detach();
        w.focus(&field.focus_handle(cx), cx);
        self.here.dock.set_offset(Default::default());
        self.here.queue_edit = Some(Box::new(QueueEdit {
            target: target.clone(),
            field,
            error: None,
        }));
        cx.notify();
    }

    fn saving_queue_edit(&self) -> bool {
        self.requests
            .iter()
            .any(|p| p.key == self.key && matches!(p.intent, Intent::ReplaceQueued { .. }))
    }

    fn cancel_queue_edit(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if !self.saving_queue_edit() && !self.editing_phrase(cx) {
            self.here.queue_edit = None;
            self.editor.focus(w, cx);
            cx.notify();
        }
    }

    fn save_queue_edit(&mut self, field: &Entity<Composer>, w: &mut Window, cx: &mut Cx<P>) {
        let Some(edit) = &self.here.queue_edit else {
            return;
        };
        if self.key.as_ref() != Some(&edit.target.expect.task)
            || self.sheet.is_some()
            || self.recording.is_some()
            || self.busy()
            || self.editing_phrase(cx)
            || field != &edit.field
            || edit.blocked(self.port.borrow().model(), cx).is_some()
        {
            return;
        }
        let target = edit.target.clone();
        let text = edit.field.read(cx).text().to_owned();
        w.focus(&edit.field.focus_handle(cx), cx);
        self.enqueue(
            Command::ReplaceQueued {
                expect: target.expect,
                ticket: &target.ticket,
                route: &target.route.id,
                text: &text,
            },
            Intent::ReplaceQueued {
                ticket: target.ticket.clone(),
                text: text.clone(),
            },
            cx,
        );
    }

    pub(crate) fn finish_queue_edit(
        &mut self,
        key: &Key,
        sent: &str,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let current = self.key == *key && self.sheet.is_none();
        let Some(place) = self.place_mut(key) else {
            return;
        };
        let Some(edit) = &mut place.queue_edit else {
            return;
        };
        if edit.marked(cx) || edit.field.read(cx).text() != sent {
            edit.error = Some("Earlier change saved. Your newer edit is still here.".into());
            return;
        }
        let focused = edit.field.focus_handle(cx).is_focused(w);
        place.queue_edit = None;
        if current && focused {
            self.editor.focus(w, cx);
        }
    }

    pub(super) fn queue_editor(
        &self,
        edit: &QueueEdit,
        model: &Model,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let saving = self.saving_queue_edit();
        let idle = !self.busy() && self.recording.is_none() && !self.editing_phrase(cx);
        let blocked = edit.blocked(model, cx);
        let enabled = idle && blocked.is_none();
        let status = match (&edit.error, blocked) {
            _ if saving => "Saving change…".into(),
            (Some(error), Some(reason)) => format!("{error} {reason}"),
            (Some(error), None) => error.clone(),
            (None, Some(reason)) => reason,
            (None, None) => "Current work continues.".into(),
        };
        let input = edit.field.read(cx);
        // Moving the caret changes a composer token without emitting Changed.
        // Button activations belong to the entire edit, not one selection.
        let save = edit.field.clone();
        let cancel = edit.field.clone();
        let copy = edit.field.clone();
        let id = &edit.target.ticket;
        let (key, aria) = send_key(cx, false);
        let actions = row()
            .flex_wrap()
            .gap(px(4.))
            .px(px(6.))
            .child(
                button(
                    format!("copy-edit-{id}"),
                    "Copy edit",
                    !edit.marked(cx) && !input.text().is_empty(),
                    cx.listener(move |p, _, _, cx| {
                        if let Some(edit) = &p.here.queue_edit
                            && edit.field == copy
                            && !edit.marked(cx)
                        {
                            cx.write_to_clipboard(ClipboardItem::new_string(
                                edit.field.read(cx).text().to_owned(),
                            ));
                        }
                    }),
                )
                .debug_selector(|| "copy-queued-edit".into())
                .aria_label("Copy edited follow-up"),
            )
            .child(div().flex_1())
            .child(
                button(
                    format!("cancel-edit-{id}"),
                    "Cancel",
                    !saving && !self.editing_phrase(cx),
                    cx.listener(move |p, _, w, cx| {
                        if p.here
                            .queue_edit
                            .as_ref()
                            .is_some_and(|e| e.field == cancel)
                        {
                            p.cancel_queue_edit(w, cx);
                        }
                    }),
                )
                .debug_selector(|| "cancel-queued".into())
                .aria_keyshortcuts("Escape"),
            )
            .child(primary(
                control(
                    format!("save-edit-{id}"),
                    "Save change",
                    enabled,
                    cx.listener(move |p, _, w, cx| p.save_queue_edit(&save, w, cx)),
                )
                .debug_selector(|| "save-queued".into())
                .aria_description(status.clone())
                .aria_keyshortcuts(aria)
                .tooltip(tip(if enabled {
                    format!("Save change   {key}")
                } else {
                    status.clone()
                })),
                enabled,
            ));
        column()
            .id("edit-queued-message")
            .role(Aria::Group)
            .aria_label("Edit queued follow-up")
            // Escape belongs to this field and its controls. A different surface
            // may use the same key to go back without discarding the edit.
            .on_key_down(cx.listener(|p, ev: &KeyDownEvent, w, cx| {
                if ev.keystroke.key == "escape"
                    && !ev.keystroke.modifiers.modified()
                    && !p.editing_phrase(cx)
                {
                    if !ev.is_held {
                        p.cancel_queue_edit(w, cx);
                    }
                    w.prevent_default();
                    cx.stop_propagation();
                }
            }))
            .flex_none()
            .gap(px(5.))
            .rounded(px(7.))
            .border_1()
            .border_color(rgb(EDGE))
            .bg(rgb(SHEET))
            .py(px(6.))
            .child(
                small()
                    .id("queue-edit-status")
                    .role(Aria::Status)
                    .aria_label(status.clone())
                    .px(px(12.))
                    .text_color(rgb(if edit.error.is_some() && !saving {
                        RED
                    } else {
                        DIM
                    }))
                    .child(status),
            )
            .child(focus_target(div()).child(edit.field.clone()))
            .child(actions)
    }

    pub(super) fn after_button(
        &self,
        model: &Model,
        task: &Task,
        narrow: bool,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let expected = task.binding();
        let token = self.editor.token(cx);
        let blocked = self.blocked(model, Delivery::After, cx);
        // The Tray holds Send later for the same reason it holds Send, in the same words.
        let held = blocked.is_none().then(|| self.working_held()).flatten();
        let enabled = blocked.is_none() && held.is_none();
        let (key, aria) = send_key(cx, true);
        let hint = blocked.map(str::to_owned).or(held).unwrap_or_else(|| {
            "Keep work running. Start this follow-up only after a clean result.".to_owned()
        });
        button(
            "after-this",
            "After this",
            enabled,
            cx.listener(move |p, _, w, cx| {
                if p.key.as_ref() == Some(&expected.task)
                    && p.here.draft.revision == Some(expected.revision)
                    && p.editor.token(cx) == token
                {
                    p.submit(Delivery::After, w, cx);
                }
            }),
        )
        .debug_selector(|| "after-this".into())
        .flex_none()
        .border_color(rgb(if enabled { EDGE } else { RULE }))
        .aria_description(hint.clone())
        .aria_keyshortcuts(aria)
        .tooltip(tip(format!("{hint}   {key}")))
        .when(!narrow, |s| s.child(keycap(key)))
    }

    pub(super) fn queued_message(
        &self,
        model: &Model,
        task: &Task,
        queued: &Queued,
        cx: &Cx<P>,
    ) -> Div {
        let (state, color, glyph) = if queued.held {
            ("Held", GOLD, Glyph::Alert)
        } else {
            ("Queued", INK, Glyph::Clock)
        };
        let trimmed = queued.text.trim();
        let preview = match trimmed.char_indices().nth(200) {
            Some((end, _)) => format!("{}…", &trimmed[..end]),
            None => trimmed.to_owned(),
        };
        let mut line = row()
            .gap(px(5.))
            .child(icon(glyph).size(px(15.)).flex_none().text_color(rgb(color)))
            .child(
                small()
                    .id("queue-status")
                    .role(Aria::Status)
                    .aria_label(format!("{state} follow-up"))
                    .flex_none()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(color))
                    .child(state),
            )
            .child(
                small()
                    .id("queue-preview")
                    .role(Aria::Label)
                    .aria_value(queued.text.clone())
                    .min_w_0()
                    .truncate()
                    .flex_1()
                    .child(workspace::reader::visible(
                        &preview.replace(['\r', '\n'], " "),
                    )),
            );
        if model.supports_queue() && self.here.queue_edit.is_none() {
            let ticket = queued.id.clone();
            let expected = task.binding();
            let copied = ticket.clone();
            if let Some(target) = self.held_draft(model, cx) {
                let hint =
                    "Add the held follow-up to the full request without sending or removing it.";
                line = line.child(
                    button(
                        target.button_id(),
                        "Use in draft",
                        true,
                        cx.listener(move |p, _, w, cx| p.use_held(&target, w, cx)),
                    )
                    .debug_selector(|| "use-held".into())
                    .aria_description(hint)
                    .tooltip(tip(hint))
                    .px(px(5.))
                    .flex_none(),
                );
            }
            if let Some(target) = Target::new(model, task, queued) {
                line = line.child(
                    button(
                        format!("edit-queued-{ticket}"),
                        "Edit",
                        !self.busy() && self.recording.is_none() && !self.editing_phrase(cx),
                        cx.listener(move |p, _, w, cx| p.edit_queued(&target, w, cx)),
                    )
                    .debug_selector(|| "edit-queued".into())
                    .aria_label("Edit queued follow-up")
                    .tooltip(tip(
                        "Change only the next follow-up. Current work continues.",
                    ))
                    .px(px(5.))
                    .flex_none(),
                );
            }
            // Key controls by ticket. A new instruction in the same revision
            // cannot inherit a key-down, focus or pending click from the old one.
            line = line
                .child(
                    button(
                        format!("copy-queued-{ticket}"),
                        "Copy",
                        true,
                        cx.listener(move |p, _, _, cx| {
                            let port = p.port.borrow();
                            if let Some(next) =
                                p.current(port.model()).and_then(|t| t.queued.as_ref())
                                && next.id == copied
                            {
                                cx.write_to_clipboard(ClipboardItem::new_string(next.text.clone()));
                            }
                        }),
                    )
                    .aria_label("Copy queued follow-up")
                    .tooltip(tip("Copy the full follow-up without changing your draft"))
                    .px(px(5.))
                    .flex_none(),
                )
                .child(
                    button(
                        format!("remove-queued-{ticket}"),
                        "Remove",
                        model.is_live() && !self.busy(),
                        cx.listener(move |p, _, _, cx| {
                            if p.key.as_ref() == Some(&expected.task) {
                                p.enqueue(
                                    Command::Unqueue {
                                        expect: expected.clone(),
                                        ticket: &ticket,
                                    },
                                    Intent::Unqueue(ticket.clone()),
                                    cx,
                                );
                            }
                        }),
                    )
                    .debug_selector(|| "remove-queued".into())
                    .aria_label("Remove queued follow-up")
                    .tooltip(tip(
                        "Remove only this follow-up. Current work and drafts stay in place.",
                    ))
                    .px(px(5.))
                    .flex_none(),
                );
        }
        column()
            .gap_0()
            .px(px(8.))
            .rounded(px(5.))
            .bg(rgb(if queued.held { 0xfff1cb } else { WASH }))
            .flex_none()
            .child(line)
            .children(self.attached_to_queue(task, queued, model, cx))
            .when(queued.held, |s| {
                let draft = &self.here.draft;
                let staged = !draft.follow_up
                    && draft.bound_to(task)
                    && draft.text.strip_prefix(&task.text)
                        .and_then(|tail| tail.strip_prefix(FOLLOW_UP_SEPARATOR))
                        == Some(queued.text.as_str());
                let recovery = if !model.supports_queue() || self.here.queue_edit.is_some() {
                    ""
                } else if staged {
                    " In your unsent draft. Choose Remove to clear the held copy, then review the request."
                } else if task.phase == Phase::Stopped && !draft.follow_up && !draft.has_edits(task) {
                    " The held message stays until you choose Remove."
                } else {
                    " Copy before removing to keep the text."
                };
                s.child(
                    note(format!(
                        "{} This won’t run automatically.{recovery}",
                        held_reason(task)
                    ))
                    .text_color(rgb(GOLD))
                    .pb(px(5.)),
                )
            })
    }
}
