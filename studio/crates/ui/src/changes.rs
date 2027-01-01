//! Find in the complete, verified patch. A search match moves the cursor but
//! never changes the draft's selected reference or the approved file scope.
use super::*;
use gpui::Entity;
use studio_composer::{Buffer, Composer, ComposerEvent, Mode};

pub(super) struct Search {
    field: Entity<Composer>,
    hits: Vec<usize>,
}

/// A reviewed range of one changed file, as a Working Set note records it.
pub(crate) struct Span {
    pub(crate) path: String,
    /// One-based new-side lines. Zero when the rows are only removals.
    pub(crate) start: u32,
    pub(crate) end: u32,
    /// The rows as shown. File text, so it is never stored.
    pub(crate) quote: String,
    /// The verified patch digest.
    pub(crate) patch: String,
}

impl<P: Port> WorkingPage<P> {
    pub(crate) fn change_marked(&self, cx: &App) -> bool {
        self.here
            .reader
            .search
            .as_ref()
            .is_some_and(|s| s.field.read(cx).is_composing())
    }

    pub(crate) fn find_changes(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.files.is_some()
            || self.diff.is_none()
            || self.editing_phrase(cx)
            || self.sheet.is_some()
            || self.recording.is_some()
        {
            return;
        }
        self.inspect(View::Change, w, cx);
        if let Some(search) = &self.here.reader.search {
            w.focus(&search.field.focus_handle(cx), cx);
            return;
        }
        let field = cx.new(|cx| {
            Composer::new(
                Buffer::default(),
                Mode::FindChanges,
                "Find in all changes",
                cx,
            )
        });
        cx.subscribe_in(&field, w, |p, field, event: &ComposerEvent, w, cx| {
            let Some(s) = &p.here.reader.search else {
                return;
            };
            if &s.field != field
                || p.workspace.view != View::Change
                || field.read(cx).is_composing()
            {
                return;
            }
            match event {
                ComposerEvent::Changed(token) if *token == field.read(cx).edit_token() => {
                    p.match_change(true, false, cx)
                }
                ComposerEvent::SubmitRequested(token)
                    if *token == field.read(cx).edit_token()
                        && field.focus_handle(cx).is_focused(w) =>
                {
                    p.match_change(false, false, cx)
                }
                _ => {}
            }
        })
        .detach();
        w.focus(&field.focus_handle(cx), cx);
        self.here.reader.search = Some(Search {
            field,
            hits: vec![],
        });
        cx.notify();
    }

    fn end_search(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.change_marked(cx) {
            return;
        }
        self.here.reader.search = None;
        w.focus(&self.diff_focus, cx);
        cx.notify();
    }

    fn match_change(&mut self, fresh: bool, previous: bool, cx: &mut Cx<P>) {
        let Some(diff) = &self.diff else {
            return;
        };
        let reader = &mut self.here.reader;
        let Some(s) = &mut reader.search else {
            return;
        };
        if fresh {
            s.hits = diff.matching_rows(s.field.read(cx).text());
        }
        cx.notify();
        if s.hits.is_empty() {
            return;
        }
        let cursor = self.here.diff_cursor;
        let at = if previous {
            let i = s.hits.partition_point(|&hit| hit < cursor);
            i.checked_sub(1).unwrap_or(s.hits.len() - 1)
        } else {
            s.hits
                .partition_point(|&hit| hit < cursor || (!fresh && hit == cursor))
                % s.hits.len()
        };
        let index = s.hits[at];
        let file = diff
            .files
            .partition_point(|f| f.first <= index)
            .saturating_sub(1);
        let exact = reader.exact || !diff.range(file, false).contains(&index);
        if reader.file != file || reader.exact != exact {
            self.here.diff = UniformListScrollHandle::new();
        }
        reader.selection_start = None;
        reader.file = file;
        reader.exact = exact;
        reader.files.scroll_to_item(file, ScrollStrategy::Nearest);
        self.here.diff_cursor = index;
        self.here.diff.scroll_to_item_strict(
            index - diff.range(file, exact).start,
            ScrollStrategy::Center,
        );
    }

    pub(super) fn change_search_bar(&self, cx: &Cx<P>) -> Option<Div> {
        let s = self.here.reader.search.as_ref()?;
        let total = s.hits.len();
        let status = if s.field.read(cx).text().is_empty() {
            String::new()
        } else if total == 0 {
            "No match".into()
        } else if let Ok(at) = s.hits.binary_search(&self.here.diff_cursor) {
            format!("{} of {total}", at + 1)
        } else {
            format!("{total} rows")
        };
        Some(
            row()
                .bg(rgb(PAPER))
                .gap(px(4.))
                .p(px(6.))
                .flex_none()
                .child(div().flex_1().min_w_0().child(s.field.clone()))
                .child(note(status))
                .child(
                    button(
                        "change-prev",
                        "↑",
                        total > 0,
                        cx.listener(|p, _, _, cx| p.match_change(false, true, cx)),
                    )
                    .aria_label("Previous change match"),
                )
                .child(
                    button(
                        "change-next",
                        "↓",
                        total > 0,
                        cx.listener(|p, _, _, cx| p.match_change(false, false, cx)),
                    )
                    .aria_label("Next change match"),
                )
                .child(button(
                    "change-done",
                    "Done",
                    true,
                    cx.listener(|p, _, w, cx| p.end_search(w, cx)),
                )),
        )
    }

    pub(super) fn change_keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) -> bool {
        if self.diff.is_none()
            || (self.workspace.view != View::Change && !self.diff_focus.is_focused(w))
        {
            return false;
        }
        let k = &e.keystroke;
        let m = k.modifiers;
        let key = k.key.as_str();
        if self.change_marked(cx) {
            return false;
        }
        if self.here.reader.search.is_some() && key == "escape" && !m.modified() && !e.is_held {
            self.end_search(w, cx);
        } else if m.secondary(cx) && !m.alt && !m.shift && key == "f" && !e.is_held {
            self.find_changes(w, cx);
        } else if self.here.reader.search.is_some() && m.secondary(cx) && !m.alt && key == "g" {
            self.match_change(false, m.shift, cx);
        } else if self.diff_focus.is_focused(w)
            && m.shift
            && m.number_of_modifiers() == 1
            && matches!(key, "up" | "down")
        {
            self.here
                .reader
                .selection_start
                .get_or_insert(self.here.diff_cursor);
            self.diff_key(e, w, cx);
        } else if m.secondary(cx) && m.alt && !m.shift && key == "m" && !e.is_held {
            if let Some(at) = self.review_location() {
                self.add_review_note(&at, w, cx);
            }
        } else {
            return false;
        }
        true
    }

    pub(crate) fn clear_review_range(&mut self) {
        self.here.reader.selection_start = None;
    }

    pub(crate) fn review_location(&self) -> Option<String> {
        let diff = self.diff.as_ref()?;
        let reader = &self.here.reader;
        let range = diff.range(reader.file, reader.exact);
        if range.is_empty() || reader.digest.as_ref() != Some(&diff.digest) {
            return None;
        }
        let cursor = self.here.diff_cursor.clamp(range.start, range.end - 1);
        let anchor = reader.selection_start.unwrap_or(cursor);
        let (first, last) = (anchor.min(cursor), anchor.max(cursor));
        let start = diff.logical(first).0 + 1;
        let end = diff.logical(last).0 + 1;
        let lines = if start == end {
            format!("line {start}")
        } else {
            format!("lines {start}–{end}")
        };
        let location = diff
            .files
            .iter()
            .rev()
            .find(|f| f.first <= first)
            .filter(|f| f.path.len() <= 512)
            .map(|f| {
                let path = reader::visible(&f.path)
                    .replace("[Source", "［Source")
                    .replace('·', "•");
                let numbers = diff.numbers(first);
                if numbers.new != 0 {
                    format!("{path}:{} · ", numbers.new)
                } else if numbers.old != 0 {
                    format!("{path}:{} (removed) · ", numbers.old)
                } else {
                    format!("{path} · ")
                }
            })
            .unwrap_or_default();
        Some(format!("Review {location}patch {} {lines} — ", diff.digest))
    }

    /// The changed file and new-side lines under the review cursor or selection, with the rows
    /// as shown, for a Working Set note. `None` without a verified change on screen.
    pub(crate) fn review_span(&self) -> Option<Span> {
        let diff = self.diff.as_ref()?;
        let reader = &self.here.reader;
        let range = diff.range(reader.file, reader.exact);
        if range.is_empty() || reader.digest.as_ref() != Some(&diff.digest) {
            return None;
        }
        let cursor = self.here.diff_cursor.clamp(range.start, range.end - 1);
        let anchor = reader.selection_start.unwrap_or(cursor);
        let (first, last) = (anchor.min(cursor), anchor.max(cursor));
        let file = diff.files.iter().rev().find(|f| f.first <= first)?;
        let lines: Vec<u32> = (first..=last)
            .map(|row| diff.numbers(row).new)
            .filter(|n| *n != 0)
            .collect();
        let start = lines.iter().copied().min().unwrap_or(0);
        let end = lines.iter().copied().max().unwrap_or(0);
        let quote: Vec<&str> = (first..=last.min(first + 23))
            .filter_map(|row| diff.piece(row))
            .collect();
        Some(Span {
            path: file.path.clone(),
            start,
            end,
            quote: quote.join("\n"),
            patch: diff.digest.clone(),
        })
    }

    pub(super) fn review_note_button(&self, cx: &Cx<P>) -> Option<Stateful<Div>> {
        let at = self.review_location()?;
        Some(
            button(
                "review-note",
                "Add review note",
                !self.busy() && self.here.queue_edit.is_none(),
                cx.listener(move |p, _, w, cx| p.add_review_note(&at, w, cx)),
            )
            .tooltip(tip("Append this location to the draft  ⌥⌘M")),
        )
    }

    pub(crate) fn add_review_note(&mut self, at: &str, w: &mut Window, cx: &mut Cx<P>) {
        if self.review_location().as_deref() != Some(at)
            || self.editing_phrase(cx)
            || self.busy()
            || self.sheet.is_some()
            || self.recording.is_some()
            || self.here.queue_edit.is_some()
            || self.here.draft.oversized()
            || self.files.is_some()
        {
            return;
        }
        let live = self.port.borrow();
        let model = live.model();
        let Some(task) = self.current(model) else {
            return;
        };
        if !model.is_live()
            || !self.here.draft.bound_to(task)
            || task.candidate.as_ref().map(|c| &c.diff) != self.diff.as_ref().map(|d| &d.digest)
        {
            return;
        }
        drop(live);
        let sep = if self.editor.text(cx).is_empty() {
            ""
        } else {
            "

"
        };
        if self.editor.append_paragraph(&format!("{sep}{at}"), w, cx) {
            self.changed(cx);
            self.editor.focus(w, cx);
        } else {
            self.here.message = Some("Shorten the draft to make room for a review note.".into());
        }
        cx.notify();
    }
}
