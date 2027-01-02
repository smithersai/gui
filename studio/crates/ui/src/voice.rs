//! Exact, final dictation can ask for a local view. This layer has no command
//! builder or worker route. It only uses the same readers as the visible controls.

use super::*;
use crate::controls::{
    Attention, DIM, INK, VIEW_SUGGESTION, WASH, button, phase, queue_suffix, row, small, waits,
};
use gpui::{Div, Role as Aria, px, rgb};
use studio_model::{Status, spoken::Intent as Voice};

pub(super) const HELP: &str =
    "Try “Smithers, what changed?”, “Smithers, show changes” or “Smithers, go back”.";

/// In addition to the draft token and task binding, pin the host and repository
/// visible at capture. A return to the same host after connection loss is stale.
#[derive(PartialEq, Eq)]
pub(super) struct Scope {
    status: Status,
    epoch: Option<String>,
}

impl Scope {
    pub(super) fn current(model: &Model, draft: &Draft) -> Option<Self> {
        if model.is_live()
            && let Some((id, base)) = &draft.target
            && model
                .repo(id)
                .is_none_or(|repo| !repo.ready || &repo.base != base)
        {
            return None;
        }
        Some(Self {
            status: model.status(),
            epoch: model.resume().map(|r| r.epoch.clone()),
        })
    }
}

pub(super) struct Heard {
    token: editor::Token,
    words: String,
    intent: Voice,
    message: &'static str,
    recap: Option<Rc<spoken::Recap>>,
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn voice_intent(
        &mut self,
        intent: Voice,
        words: String,
        token: editor::Token,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let (live, files, evidence, changes) = {
            let port = self.port.borrow();
            let model = port.model();
            let candidate = self.current(model).and_then(|t| t.candidate.as_ref());
            let ready =
                candidate.is_some_and(|c| self.diff.as_ref().is_some_and(|d| d.digest == c.diff));
            (
                model.is_live(),
                self.can_show_files(model),
                candidate.is_some(),
                ready,
            )
        };
        let mut recap = None;
        let message = match intent {
            Voice::Recap => {
                recap = Some(self.read_recap(w, cx));
                ""
            }
            Voice::Status => {
                self.toggle_status(w, cx);
                ""
            }
            _ if !live => "Connect to the workspace to use this shortcut.",
            Voice::Attention => "",
            Voice::Back => {
                if self.leave_files(w, cx) || self.leave_reader(w, cx) {
                    ""
                } else {
                    "Already at the request."
                }
            }
            Voice::Files if !files => "Choose an available repository to open files.",
            Voice::Files if self.files.is_some() => "Files are already open.",
            Voice::Files => {
                self.show_files(w, cx);
                ""
            }
            Voice::Changes | Voice::Evidence if self.files.is_some() => {
                "Return to the request first."
            }
            Voice::Changes if !changes => "No change is ready to inspect.",
            Voice::Evidence if !evidence => "No evidence is available yet.",
            Voice::Changes | Voice::Evidence => {
                let view = if intent == Voice::Changes {
                    workspace::View::Change
                } else {
                    workspace::View::Evidence
                };
                self.inspect(view, w, cx);
                ""
            }
        };
        self.here.heard = Some(Heard {
            token,
            words,
            intent,
            message,
            recap,
        });
        cx.notify();
    }

    pub(super) fn voice_receipt(&self, model: &Model, narrow: bool, cx: &Cx<P>) -> Option<Div> {
        let heard = self.here.heard.as_ref()?;
        if self.editor.token(cx) != heard.token {
            return None;
        }
        let mut text = format!("“{}”", heard.words);
        let answer = match heard.intent {
            Voice::Recap => self.recap_words(model, heard.recap.as_deref()?),
            Voice::Status => self.status_words(model),
            Voice::Attention if model.is_live() && heard.message.is_empty() => attention(model),
            Voice::Attention if !model.is_live() => "Connect to see current work.".into(),
            _ => heard.message.to_owned(),
        };
        if !answer.is_empty() {
            text.push_str("   ");
            text.push_str(&answer);
        }
        let token = heard.token.clone();
        Some(
            row()
                .flex_none()
                .gap(px(5.))
                .rounded(px(5.))
                .bg(rgb(WASH))
                .px(px(8.))
                .when(narrow, |s| s.flex_col().items_start().gap_0().pt(px(6.)))
                .child(
                    small()
                        .id("voice-answer")
                        .role(Aria::Status)
                        .aria_label(text.clone())
                        .text_color(rgb(INK))
                        .min_w_0()
                        .when(!narrow, |s| s.flex_1())
                        .child(text),
                )
                .child(
                    row()
                        .gap_0()
                        .flex_none()
                        .child(button(
                            "voice-literal",
                            "Insert as text",
                            !self.files_marked(cx),
                            cx.listener(move |p, _, w, cx| {
                                if let Some(heard) = &p.here.heard
                                    && heard.token == token
                                    && !p.files_marked(cx)
                                    && !p.editor.marked(cx)
                                    && p.recording.is_none()
                                    && p.sheet.is_none()
                                    && p.editor.insert(token.clone(), &heard.words, w, cx)
                                {
                                    p.here.heard = None;
                                    p.silence();
                                    p.editor.focus(w, cx);
                                    p.changed(cx);
                                }
                            }),
                        ))
                        .child(
                            button(
                                "voice-dismiss",
                                "Dismiss",
                                true,
                                cx.listener(|p, _, _, cx| {
                                    p.here.heard = None;
                                    p.silence();
                                    cx.notify();
                                }),
                            )
                            .aria_label("Dismiss voice answer")
                            .text_color(rgb(DIM)),
                        ),
                ),
        )
    }
}

// Keep a spoken question from switching the task or changing the sidebar filter.
// Branch labels are display-only. They must never reach the status reader.
fn attention(model: &Model) -> String {
    let attention = Attention::new(model);
    // Optional suggestions must not displace decisions from the three visible rows.
    let tasks = model.tasks();
    let required = tasks
        .iter()
        .filter(|t| waits(t))
        .map(|t| (t, attention.suggested(t)));
    let optional = tasks
        .iter()
        .filter(|t| !waits(t) && attention.suggested(t))
        .map(|t| (t, true));
    let mut waiting = required.chain(optional);
    let mut text = spoken::cloud_notice(spoken::paused_repos(model));
    for (task, suggested) in waiting.by_ref().take(3) {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(phase(task));
        text.push_str(queue_suffix(task));
        if suggested {
            text.push_str(" · ");
            text.push_str(VIEW_SUGGESTION);
        }
        text.push_str(&format!(" · {} · r{}", task.branch, task.revision));
    }
    match waiting.count() {
        0 if text.is_empty() => "Nothing needs your attention.".into(),
        0 => text,
        n => format!("{text}\n{n} more in Needs you."),
    }
}
