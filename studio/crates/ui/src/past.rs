//! Only an explicit disclosure in Activity can ask for an earlier instruction.
//! It stays in this reader and never becomes an editor draft or a worker prompt.

use super::*;
use studio_model::{Found, Lookup};
use studio_wire::CapabilityState;

const RETAINED: u64 = 32;

fn supported(model: &Model) -> bool {
    model.is_live()
        && model.door() == Some(Door::Person)
        && model.capability("task.history") == CapabilityState::Proven
}

fn first(current: u64) -> u64 {
    current.saturating_sub(RETAINED - 1).max(1)
}

enum Reply<T> {
    Observed,
    Reading(T),
    Text(String),
    Missing,
    Failed,
}

pub(super) struct Earlier<T> {
    task: String,
    current: u64,
    revision: u64,
    reply: Reply<T>,
}

impl<T> Earlier<T> {
    fn matches(&self, task: &Task) -> bool {
        self.task == task.id
            && self.current == task.revision
            && (first(self.current)..self.current).contains(&self.revision)
    }

    fn finish(&mut self, result: Result<Found, String>) {
        self.reply = match result {
            Ok(Found::Request {
                task,
                revision,
                text,
            }) if task == self.task && revision == self.revision => match text {
                Some(s) if (1..=MAX_TEXT_BYTES).contains(&s.len()) => Reply::Text(s),
                None => Reply::Missing,
                _ => Reply::Failed,
            },
            // A malformed response or a refusal is not evidence of a gap.
            _ => Reply::Failed,
        };
    }
}

impl<T> Workspace<T> {
    pub(crate) fn clear_request(&mut self) {
        self.earlier = None;
    }

    pub(super) fn check_request(&mut self, task: &Task, model: &Model) {
        if self.earlier.as_ref().is_some_and(|r| {
            !r.matches(task) || (!matches!(r.reply, Reply::Observed) && !supported(model))
        }) {
            self.clear_request();
        }
    }

    pub(crate) fn waiting_for_request(&self, ticket: T) -> bool
    where
        T: Copy + Eq,
    {
        self.earlier
            .as_ref()
            .is_some_and(|r| matches!(r.reply, Reply::Reading(t) if t == ticket))
    }

    fn observed(&self, task: &str, revision: u64) -> Option<&Turn> {
        self.turns
            .iter()
            .find(|t| t.task == task && t.revision == revision)
    }
}

impl<P: Port> WorkingPage<P> {
    fn in_activity(&self, model: &Model) -> bool {
        self.workspace.view == View::Activity
            && model.door() == Some(Door::Person)
            && self.sheet.is_none()
            && self.files.is_none()
            && self.workspace.epoch.as_deref() == model.resume().map(|r| r.epoch.as_str())
    }

    fn read_request(&mut self, task: &str, current: u64, revision: u64, cx: &mut Cx<P>) {
        if self.recording.is_some() || self.editor.marked(cx) {
            return;
        }
        let mut port = self.port.borrow_mut();
        let model = port.model();
        if !self.in_activity(model)
            || self
                .current(model)
                .is_none_or(|t| t.id != task || t.revision != current)
            || !(first(current)..current).contains(&revision)
        {
            return;
        }
        let reply = if self.workspace.observed(task, revision).is_some() {
            Reply::Observed
        } else if supported(model) {
            match port.lookup(Lookup::Request {
                task: task.to_owned(),
                revision,
            }) {
                Ok(ticket) => Reply::Reading(ticket),
                Err(_) => Reply::Failed,
            }
        } else {
            return;
        };
        self.workspace.earlier = Some(Earlier {
            task: task.to_owned(),
            current,
            revision,
            reply,
        });
        cx.notify();
    }

    pub(crate) fn found_request(&mut self, result: Result<Found, String>, w: &Window) {
        // The caller has already matched the unique port ticket, including on errors.
        let Some(mut read) = self.workspace.earlier.take() else {
            return;
        };
        let live = self.port.borrow();
        let model = live.model();
        if self.in_activity(model)
            && w.is_visible()
            && supported(model)
            && self.current(model).is_some_and(|task| read.matches(task))
        {
            read.finish(result);
            self.workspace.earlier = Some(read);
        }
    }

    pub(super) fn earlier_requests(&self, task: &Task, model: &Model, cx: &Cx<P>) -> Option<Div> {
        if task.revision <= 1 || !self.in_activity(model) {
            return None;
        }
        let remote = supported(model);
        // Iterate at most 31 numbers regardless of the task's age. Use the
        // observed version in preference to a second copy from the host.
        let current = task.revision;
        let revisions = (first(current)..current)
            .filter(|&r| remote || self.workspace.observed(&task.id, r).is_some())
            .collect::<Vec<_>>();
        let &latest = revisions.last()?;
        let active = self
            .workspace
            .earlier
            .as_ref()
            .filter(|read| read.matches(task));
        let open = active.is_some();
        let enabled = self.recording.is_none() && !self.editor.marked(cx);
        let id = task.id.clone();
        let mut bar = row().flex_wrap().gap(px(3.)).child(
            button(
                "earlier-requests",
                "Earlier requests",
                enabled,
                cx.listener(move |p, _, _, cx| {
                    if open {
                        p.workspace.clear_request();
                        cx.notify();
                    } else {
                        p.read_request(&id, current, latest, cx);
                    }
                }),
            )
            .debug_selector(|| "earlier-requests".into())
            .aria_expanded(open)
            .aria_label(if open {
                "Hide earlier requests"
            } else {
                "Earlier requests"
            })
            .child(
                icon(if open {
                    Glyph::ChevronDown
                } else {
                    Glyph::ChevronRight
                })
                .size(px(13.)),
            ),
        );
        let panel = column()
            .gap(px(6.))
            .border_b_1()
            .border_color(rgb(RULE))
            .pb(px(8.));
        let Some(read) = active else {
            return Some(panel.child(bar.child(note(format!("View r{latest}")))));
        };
        let r = read.revision;
        let navigate = |name: &'static str, label: &'static str, to: u64| {
            let id = task.id.clone();
            button(
                name,
                label,
                enabled,
                cx.listener(move |p, _, _, cx| {
                    p.read_request(&id, current, to, cx);
                }),
            )
            .debug_selector(move || name.into())
            .aria_label(format!("{label} request · r{to}"))
            .px(px(7.))
        };
        bar = bar.child(label(format!("r{r}"))).child(div().flex_1());
        if let Some(&older) = revisions.iter().rev().find(|&&n| n < r) {
            bar = bar.child(navigate("older-request", "Older", older));
        }
        if let Some(&newer) = revisions.iter().find(|&&n| n > r) {
            bar = bar.child(navigate("newer-request", "Newer", newer));
        }
        // The current and observed worker notes each have their own accessibility path.
        let mut body = column()
            .id("earlier-request-body")
            .gap(px(6.))
            .border_l_2()
            .border_color(rgb(RULE))
            .pl(px(12.));
        body = match &read.reply {
            Reply::Observed => {
                let turn = self.workspace.observed(&task.id, r)?;
                let status = if turn.acknowledged {
                    "Worker acknowledged"
                } else {
                    "No acknowledgement observed"
                };
                body.child(note(format!("{status} · Seen in this window")))
                    .child(div().child(words(&turn.request)))
                    .children(turn.note.as_ref().map(|text| summary_of_model(text)))
            }
            Reply::Reading(_) => body.child(note(format!("Reading request r{r}…"))),
            Reply::Text(text) => body.child(div().child(words(text))),
            Reply::Missing => body.child(note(format!("The host did not keep the text of r{r}."))),
            Reply::Failed => body.child(
                row()
                    .flex_wrap()
                    .child(note(format!("Could not read request r{r}.")).text_color(rgb(RED)))
                    .child(navigate("retry-request", "Retry", r).border_color(rgb(EDGE))),
            ),
        };
        if !remote {
            body = body.child(note("Only requests seen in this window are available."));
        } else if first(current) > 1 {
            body = body.child(note(
                "The host keeps the latest 32 requests, including the current one.",
            ));
        }
        Some(panel.child(bar).child(body))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_retained_window_includes_current_and_never_underflows() {
        assert_eq!(first(1), 1);
        assert_eq!(first(32), 1);
        assert_eq!(first(33), 2);
        assert_eq!(u64::MAX - first(u64::MAX), 31);
    }

    #[test]
    fn request_limits_are_bytes_and_never_silently_truncate_a_source_id() {
        let mut read = Earlier {
            task: "t".into(),
            current: 2,
            revision: 1,
            reply: Reply::Reading(9),
        };
        for len in [0, MAX_TEXT_BYTES / 4, MAX_TEXT_BYTES / 4 + 1] {
            let text = "🌱".repeat(len);
            read.finish(Ok(Found::Request {
                task: "t".into(),
                revision: 1,
                text: Some(text.clone()),
            }));
            if text.len() == MAX_TEXT_BYTES {
                assert!(matches!(&read.reply, Reply::Text(full) if full == &text));
            } else {
                assert!(matches!(read.reply, Reply::Failed));
            }
        }
    }
}
