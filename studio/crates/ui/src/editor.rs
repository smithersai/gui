//! The composer handles its own shortcuts. Only a settled edit crosses the
//! page boundary. Selection-only moves notify the entity without emitting
//! ComposerEvent::Changed, so observe those separately for Back and Forward.

use super::*;
use gpui::{Entity, EntityInputHandler};
use studio_composer::{Buffer, Composer, ComposerEvent, EditToken, Mode, Selection};

pub(super) type Token = EditToken;

pub(super) struct Editor(Entity<Composer>);

impl Editor {
    pub fn new<P: Port>(search: bool, window: &mut Window, cx: &mut Cx<P>) -> Self {
        let (mode, hint) = if search {
            (Mode::Search, "Search tasks, repositories and branches")
        } else {
            (Mode::Request, "What should change?")
        };
        let field = cx.new(|cx| {
            let field = Composer::new(Buffer::default(), mode, hint, cx);
            if search {
                field
            } else {
                field.with_preview(crate::files::compact_references)
            }
        });
        cx.subscribe_in(
            &field,
            window,
            move |page, field, event: &ComposerEvent, w, cx| {
                let input = field.read(cx);
                match event {
                    ComposerEvent::Changed(token) if *token == input.edit_token() => {
                        if search {
                            if !input.is_composing() {
                                page.rail_cursor = 0;
                                page.rail.scroll_to_item(0, gpui::ScrollStrategy::Top);
                                page.filter(cx);
                            }
                        } else {
                            // An update may have waited for the end of a composition.
                            page.follow(w, cx);
                            page.changed(cx);
                        }
                    }
                    ComposerEvent::SubmitRequested(token)
                        if *token == input.edit_token()
                            && !input.is_composing()
                            && field.focus_handle(cx).is_focused(w) =>
                    {
                        if search {
                            if matches!(page.sheet, Some(Sheet::Work)) {
                                page.open_result(w, cx);
                            }
                        } else if page.local_draft.is_some() {
                            page.open_setup(w, cx);
                        } else {
                            page.submit(Delivery::Now, w, cx);
                        }
                    }
                    ComposerEvent::QueueRequested(token)
                        if !search
                            && *token == input.edit_token()
                            && !input.is_composing()
                            && field.focus_handle(cx).is_focused(w) =>
                    {
                        page.submit(Delivery::After, w, cx);
                    }
                    ComposerEvent::Rejected(error) => {
                        if search {
                            page.notice = Some(error.to_string());
                        } else {
                            page.here.message = Some(error.to_string());
                        }
                        cx.notify();
                    }
                    _ => {}
                }
            },
        )
        .detach();
        if !search {
            cx.observe_in(&field, window, |page, entity, _, cx| {
                let input = entity.read(cx);
                let selection = input.selection();
                let draft = &page.here.draft;
                if !input.is_composing()
                    && (draft.selection != selection.range()
                        || draft.reversed != (selection.head < selection.anchor))
                {
                    page.changed(cx);
                }
            })
            .detach();
        }
        Self(field)
    }

    pub fn element(&self) -> Entity<Composer> {
        self.0.clone()
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        window.focus(&self.0.focus_handle(cx), cx);
    }

    pub fn focused(&self, window: &Window, cx: &App) -> bool {
        self.0.focus_handle(cx).is_focused(window)
    }

    pub fn text<'a>(&self, cx: &'a App) -> &'a str {
        self.0.read(cx).text()
    }

    pub fn marked(&self, cx: &App) -> bool {
        self.0.read(cx).is_composing()
    }

    pub fn token(&self, cx: &App) -> Token {
        self.0.read(cx).edit_token()
    }

    pub fn load(&self, draft: &Draft, full: bool, window: &mut Window, cx: &mut App) {
        let selection = if draft.reversed {
            Selection {
                anchor: draft.selection.end,
                head: draft.selection.start,
            }
        } else {
            Selection {
                anchor: draft.selection.start,
                head: draft.selection.end,
            }
        };
        let (mode, hint) = if draft.follow_up {
            let hint = if full {
                "No room for a follow-up"
            } else if controls::browser(cx) {
                "Write a follow-up…"
            } else {
                "Dictate or type a follow-up…"
            };
            (Mode::FollowUp, hint)
        } else if draft.revision.is_some() {
            (Mode::Correction, "Edit the complete instruction")
        } else {
            (Mode::Request, "What should change?")
        };
        self.0.update(cx, |input, cx| {
            // A corrupt oversized cache entry is read-only in the page. Clear
            // the previous task's buffer without ever saving over the cache.
            let text = if draft.oversized() { "" } else { &draft.text };
            if input.load_draft(text, selection, window, cx).is_ok() {
                input.set_mode(mode, hint, cx);
            }
        });
    }

    pub fn sync(&self, draft: &mut Draft, cx: &App) -> bool {
        let input = self.0.read(cx);
        let selection = input.selection();
        let reversed = selection.head < selection.anchor;
        if draft.text == input.text()
            && draft.selection == selection.range()
            && draft.reversed == reversed
        {
            return false;
        }
        if draft.text != input.text() {
            input.text().clone_into(&mut draft.text);
        }
        draft.selection = selection.range();
        draft.reversed = reversed;
        true
    }

    /// One undoable edit at the end, even when earlier text is selected.
    pub fn append(&self, token: &Token, text: &str, w: &mut Window, cx: &mut App) -> bool {
        self.append_text(token, text, true, w, cx)
    }

    /// Leave the caret after the new paragraph. Undo restores the old selection.
    pub fn append_paragraph(&self, text: &str, w: &mut Window, cx: &mut App) -> bool {
        self.append_text(&self.token(cx), text, false, w, cx)
    }

    fn append_text(
        &self,
        token: &Token,
        text: &str,
        keep_selection: bool,
        w: &mut Window,
        cx: &mut App,
    ) -> bool {
        self.0.update(cx, |input, cx| {
            let len = input.text().len();
            if input.is_composing()
                || &input.edit_token() != token
                || text.is_empty()
                || len.saturating_add(text.len()) > MAX_TEXT_BYTES
            {
                return false;
            }
            let saved = input.selection();
            let end = input.text().encode_utf16().count();
            input.replace_text_in_range(Some(end..end), text, w, cx);
            if input.text().len() != len + text.len() {
                return false;
            }
            if keep_selection && saved != Selection::caret(end) {
                input.set_selected_text_range(saved.anchor..saved.head, w, cx);
            }
            true
        })
    }

    // Replace the exact completed token as one undoable edit. Do not
    // delete text from an updated request after the picker has opened.
    pub fn replace_suffix(
        &self,
        token: &Token,
        range: Range<usize>,
        bytes: usize,
        text: &str,
        w: &mut Window,
        cx: &mut App,
    ) -> bool {
        self.0.update(cx, |input, cx| {
            let Some(len) = input.text().len().checked_sub(bytes) else {
                return false;
            };
            if input.is_composing()
                || &input.edit_token() != token
                || input.selection() != Selection::caret(range.end)
                || len.saturating_add(text.len()) > MAX_TEXT_BYTES
            {
                return false;
            }
            input.replace_text_in_range(Some(range), text, w, cx);
            input.text().len() == len + text.len()
        })
    }

    pub fn insert(&self, token: Token, text: &str, w: &mut Window, cx: &mut App) -> bool {
        self.0.update(cx, |input, cx| {
            input.insert_dictation(&token, text, w, cx).is_ok()
        })
    }
}
