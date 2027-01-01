//! The saved stack is part of a Place. Recall is ephemeral and only records
//! requests this window actually saw accepted, never arbitrary projected text.
use super::*;
use gpui::KeyDownEvent;
use std::collections::VecDeque;

pub fn valid_stash(stash: &[Draft]) -> bool {
    stash.len() <= 8
        && stash.iter().map(|d| d.text.len()).sum::<usize>() <= studio_composer::MAX_BYTES
}

#[derive(Default)]
pub(super) struct History {
    sent: VecDeque<Draft>,
    // An edit or a caret move ends a browsing session.
    current: Option<(editor::Token, usize)>,
}

impl History {
    pub fn remember(&mut self, sent: &Draft) {
        self.current = None;
        if sent.text.is_empty() || sent.oversized() {
            return;
        }
        self.sent.retain(|d| {
            d.text != sent.text || d.target != sent.target || d.follow_up != sent.follow_up
        });
        self.sent.push_front(sent.clone());
        self.sent.truncate(16);
    }
}

// Explicit Tab completion leaves an email, a pasted path or a literal
// slash command alone. No file query is made just because someone typed.
pub(super) struct Completion {
    token: editor::Token,
    range: Range<usize>,
    bytes: usize,
}

impl Completion {
    pub(super) fn replace(
        &self,
        editor: &Editor,
        text: &str,
        w: &mut Window,
        cx: &mut App,
    ) -> bool {
        editor.replace_suffix(&self.token, self.range.clone(), self.bytes, text, w, cx)
    }
}

#[derive(Clone, Copy)]
pub(super) enum Trigger<'a> {
    File(&'a str),
    Command(&'a str),
}

impl Trigger<'_> {
    pub(super) fn hint(self) -> &'static str {
        match self {
            Trigger::File(_) => "Tab  ·  Choose a file and line, or several for the Tray",
            Trigger::Command(_) => "Tab  ·  Browse commands",
        }
    }
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn trigger(&self, model: &Model) -> Option<Trigger<'_>> {
        let d = &self.here.draft;
        if self.files.is_some()
            || self.here.queue_edit.is_some()
            || self.recording.is_some()
            || self.busy()
            || !d.selection.is_empty()
            || d.text.is_empty()
        {
            return None;
        }
        let word = d.text.rsplit(char::is_whitespace).next()?;
        if word.len() > studio_model::MAX_FILTER_BYTES
            || !word.starts_with(['/', '@'])
            || d.selection.end != d.text.encode_utf16().count()
        {
            return None;
        }
        if let Some(query) = word.strip_prefix('@')
            && self.can_show_files(model)
            && !d.follow_up
            && !query.chars().any(char::is_control)
        {
            return Some(Trigger::File(query));
        }
        word.strip_prefix('/')
            .filter(|q| word == d.text && q.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
            .map(Trigger::Command)
    }

    fn complete_prompt(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        let Some(trigger) = self.trigger(self.port.borrow().model()) else {
            return false;
        };
        let (file, query) = match trigger {
            Trigger::File(q) => (true, q.to_owned()),
            Trigger::Command(q) => (false, q.to_owned()),
        };
        let end = self.here.draft.selection.end;
        let completion = Completion {
            token: self.editor.token(cx),
            range: end - query.encode_utf16().count() - 1..end,
            bytes: query.len() + 1,
        };
        if file {
            self.mention_file(&query, completion, w, cx);
        } else {
            self.slash_command(&query, completion, w, cx);
        }
        true
    }

    fn prompt_ready(&self, cx: &App) -> bool {
        self.sheet.is_none()
            && self.recording.is_none()
            && self.here.queue_edit.is_none()
            && !self.busy()
            && !self.editing_phrase(cx)
            && !self.here.draft.oversized()
            && !controls::browser(cx)
    }

    fn can_restore(&self) -> bool {
        self.here.draft.text.is_empty() || (self.key.is_some() && !self.here.edited())
    }

    pub(super) fn stash_action(&self) -> Option<&'static str> {
        let d = &self.here.draft;
        if self.here.queue_edit.is_some() || d.oversized() {
            return None;
        }
        if self.can_restore() {
            (!self.here.stash.is_empty()).then_some("Restore stashed prompt")
        } else {
            Some("Stash prompt")
        }
    }

    pub(super) fn stash_prompt(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if !self.prompt_ready(cx) {
            return;
        }
        self.changed(cx);
        if self.stash_action().is_none() {
            return;
        }
        let restoring = self.can_restore();
        let place = &mut self.here;
        if !restoring {
            place.stash.push(place.draft.clone());
            if !valid_stash(&place.stash) {
                place.stash.pop();
                place.message = Some(
                    "The stash holds eight prompts or 64 KiB. Your draft is unchanged.".into(),
                );
                cx.notify();
                return;
            }
            place.draft.text.clear();
            place.draft.selection = 0..0;
            place.draft.reversed = false;
            place.draft.line = None;
        } else if let Some(saved) = place.stash.pop() {
            // Restore the original binding, even if it needs fresh review.
            // Never reuse a new route, commit or revision for an old prompt.
            place.draft = saved;
        }
        place.prompts.current = None;
        self.load_editor(w, cx);
        self.save(&self.key.clone());
        self.editor.focus(w, cx);
        cx.notify();
    }

    fn recall(&mut self, up: bool, w: &mut Window, cx: &mut Cx<P>) -> bool {
        let place = &mut self.here;
        let draft = &mut place.draft;
        let history = &mut place.prompts;
        let previous = history
            .current
            .as_ref()
            .filter(|(t, _)| *t == self.editor.token(cx))
            .map(|(_, i)| *i);
        let at = if draft.text.is_empty() {
            if !up {
                return false;
            }
            0
        } else if let Some(i) = previous {
            if !draft.selection.is_empty()
                || draft.selection.end != draft.text.encode_utf16().count()
            {
                return false;
            }
            if up { i + 1 } else { i.saturating_sub(1) }
        } else {
            return false;
        };
        if !up && previous == Some(0) {
            draft.text.clear();
        } else {
            let Some(sent) = history
                .sent
                .iter()
                .filter(|d| d.target == draft.target && d.follow_up == draft.follow_up)
                .nth(at)
            else {
                return previous.is_some();
            };
            draft.text.clone_from(&sent.text);
        }
        let end = draft.text.encode_utf16().count();
        draft.selection = end..end;
        draft.reversed = false;
        self.load_editor(w, cx);
        self.here.prompts.current = Some((self.editor.token(cx), at));
        self.save(&self.key.clone());
        cx.notify();
        true
    }

    pub(super) fn prompt_keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        if !self.editor.focused(w, cx) || !self.prompt_ready(cx) {
            return;
        }
        let key = e.keystroke.key.as_str();
        let m = e.keystroke.modifiers;
        if key == "tab" && !m.modified() && !e.is_held {
            self.changed(cx);
            // A draft that is exactly `/name args` for a recipe opens its form. It only fills
            // the draft.
            if !self.working_slash(w, cx) && !self.complete_prompt(w, cx) {
                return;
            }
        } else if key == "s" && m.secondary(cx) && !m.alt && !m.shift {
            if !e.is_held {
                self.stash_prompt(w, cx);
            }
        } else if key == "up"
            && m.alt
            && m.number_of_modifiers() == 1
            && !e.is_held
            && self.here.draft.selection == (0..0)
        {
            if !self.edit_latest_queued(w, cx) {
                return;
            }
        } else if !m.modified() && matches!(key, "up" | "down") {
            self.changed(cx);
            if !self.recall(key == "up", w, cx) {
                return;
            }
        } else {
            return;
        }
        w.prevent_default();
        cx.stop_propagation();
    }
}
