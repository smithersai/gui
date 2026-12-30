//! One host-owned follow-up, separate from the editable draft and the current scope.

use super::*;
use studio_model::{Queued, Verdict};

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
        let hint =
            blocked.unwrap_or("Keep work running. Start this follow-up only after a clean result.");
        button(
            "after-this",
            "After this",
            blocked.is_none(),
            cx.listener(move |p, _, _, cx| {
                if p.key.as_ref() == Some(&expected.task)
                    && p.here.draft.revision == Some(expected.revision)
                    && p.editor.token(cx) == token
                {
                    p.submit(Delivery::After, cx);
                }
            }),
        )
        .debug_selector(|| "after-this".into())
        .flex_none()
        .border_color(rgb(if blocked.is_some() { RULE } else { EDGE }))
        .aria_description(hint.to_owned())
        .aria_keyshortcuts("Meta+Shift+Enter")
        .tooltip(tip(format!("{hint}   ⌘⇧↵")))
        .when(!narrow, |s| s.child(keycap("⌘⇧↵")))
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
                    .truncate()
                    .flex_1()
                    .child(workspace::reader::visible(
                        &preview.replace(['\r', '\n'], " "),
                    )),
            );
        if model.supports_queue() {
            let ticket = queued.id.clone();
            let expected = task.binding();
            let copied = ticket.clone();
            // Key both controls by ticket. A new instruction in the same revision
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
            .when(queued.held, |s| {
                let recovery = if model.supports_queue() {
                    " Copy before removing to keep the text."
                } else {
                    ""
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
