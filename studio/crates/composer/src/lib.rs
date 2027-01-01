//! The editable request on the Smithers working page.
//!
//! Register Geist before creating the first view. Construct a `Buffer` from
//! the initial draft, then use `cx.new(|cx| Composer::new(buffer, mode,
//! placeholder, cx))`. Keep that entity alive across parent renders. The
//! parent supplies the paper background, maximum width and initial focus.
//!
//! Subscribe to `ComposerEvent`. Read the current text on `Changed` and
//! retain the selection with the draft. Composition updates are provisional.
//! On `SubmitRequested`, compare the token with the current token, check the
//! task binding and readiness, and present the appropriate parent action.
//! A request never clears the field or authorizes an external effect.
//! Display `Rejected` errors alongside the draft.
//!
//! Capture `edit_token()` at speech onset together with the parent's task,
//! revision and subject identity. Revalidate those identities before calling
//! `insert_dictation`. Keep a rejected transcript available as a suggestion.
//! Never route a late result to whichever entity currently has focus.
//!
//! `load_draft` replaces the entire editing session. Finish native composition
//! before switching tasks. A failed load leaves the existing draft intact.
//! F8, Tab, Shift-Tab, Escape and application shortcuts belong to the parent.
//! Editing shortcuts are local to the focused field and need no global setup.
//!
//! On the web, keep a visible, labelled textarea as the editing authority.
//! The browser adapter can use `Buffer` independently of GPUI. Synchronize
//! native UTF-16 endpoints, including selection direction, and reconcile
//! composition through the buffer's marked-text operations. Do not mount a
//! second focused GPUI input over the textarea.
//!
//! Native accessibility and IME behavior require verification in a visible
//! window with the platform accessibility bridge enabled.

#![forbid(unsafe_code)]

mod buffer;
mod paint;

pub use buffer::{Buffer, Direction, EditError, EditToken, MAX_BYTES, Selection, Unit};

use std::ops::Range;

use gpui::{
    AccessibleAction, App, Bounds, ClipboardItem, Context, CursorStyle, ElementInputHandler,
    EntityInputHandler, EventEmitter, FocusHandle, Focusable, KeyDownEvent, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, Role, SharedString,
    UTF16Selection, Window, canvas, div, prelude::*, px, rgb, rgba,
};
use unicode_segmentation::UnicodeSegmentation;

use paint::Surface;

/// GPUI reports Command and Control separately even inside a browser.
/// Keep these bindings and the working page's key labels in agreement.
pub fn control_shortcuts(platform: gpui::PlatformInfo) -> bool {
    platform.target == gpui::PlatformTarget::Web
        && !matches!(
            platform.os,
            gpui::OperatingSystem::Mac | gpui::OperatingSystem::Ios
        )
}

/// The opening request reserves three rows. Compact fields start with one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Request,
    Correction,
    FollowUp,
    /// Return chooses a result. Unmodified Up and Down navigate in the parent.
    Search,
    /// Search the files in the current repository.
    FileSearch,
    Commands,
    FindFile,
    FindTerminal,
    FindChanges,
    /// Jump within a file using a one-based line number.
    LineNumber,
    /// Local client login. Return requests a review and never grants access.
    Email,
    /// A labelled field of a Surface view. Return submits it to the page.
    Field,
}

impl Mode {
    fn search(self) -> bool {
        matches!(
            self,
            Self::Search
                | Self::Commands
                | Self::FindFile
                | Self::FindChanges
                | Self::FindTerminal
                | Self::FileSearch
                | Self::LineNumber
        )
    }

    fn field(self) -> bool {
        self.search() || matches!(self, Self::Email | Self::Field)
    }

    fn font_size(self) -> Pixels {
        px(if self == Self::Request { 17. } else { 14. })
    }

    fn line_height(self) -> Pixels {
        px(if self == Self::Request { 25. } else { 21. })
    }

    fn minimum_rows(self) -> usize {
        if self == Self::Request { 3 } else { 1 }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Request => "Work request",
            Self::Correction => "Correction to running work",
            Self::FollowUp => "Follow-up message",
            Self::Search => "Search work",
            Self::FileSearch => "Search files",
            Self::Commands => "Search commands",
            Self::FindFile => "Find in file",
            Self::FindTerminal => "Find in terminal",
            Self::FindChanges => "Find in changes",
            Self::LineNumber => "Go to line",
            Self::Email => "Claude Max email",
            Self::Field => "Text field",
        }
    }
}

/// Events carry opaque identities instead of copies of sensitive draft text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComposerEvent {
    /// Content or composition state changed, including a successful load.
    Changed(EditToken),
    /// Command-Return (Ctrl+Enter in non-Apple browsers) requests this draft.
    /// In Search, Return opens the selected result.
    SubmitRequested(EditToken),
    /// Adding Shift in a follow-up is a separate request, never a fallback to Submit.
    QueueRequested(EditToken),
    /// An edit was refused without truncating or discarding the draft.
    Rejected(EditError),
}

/// A focusable multiline GPUI input. The parent owns task and voice state.
pub struct Composer {
    focus: FocusHandle,
    buffer: Buffer,
    mode: Mode,
    placeholder: SharedString,
    label: Option<SharedString>,
    surface: Surface,
    preview: Option<fn(&str) -> Option<String>>,
    previewing: bool,
    dragging: bool,
    guard_return: bool,
}

impl EventEmitter<ComposerEvent> for Composer {}

impl Focusable for Composer {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Composer {
    /// Create a field from a validated draft without moving keyboard focus.
    pub fn new(
        buffer: Buffer,
        mode: Mode,
        placeholder: impl Into<SharedString>,
        cx: &mut Context<Self>,
    ) -> Self {
        Self {
            // GPUI uses the tab stop on the explicit handle passed to track_focus.
            focus: cx.focus_handle().tab_stop(true),
            guard_return: buffer.is_composing(),
            buffer,
            mode,
            placeholder: placeholder.into(),
            label: None,
            surface: Surface::default(),
            preview: None,
            previewing: false,
            dragging: false,
        }
    }

    /// Names the field for assistive technology instead of the name of its mode.
    pub fn with_label(mut self, label: impl Into<SharedString>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// Supply a paint-only preview for an idle draft. The editor, native input
    /// services, clipboard and accessibility always read the original buffer.
    pub fn with_preview(mut self, preview: fn(&str) -> Option<String>) -> Self {
        self.preview = Some(preview);
        self
    }

    /// Current text, including any provisional native marked text.
    pub fn text(&self) -> &str {
        self.buffer.text()
    }

    /// Current directional selection in UTF-16 code units.
    pub fn selection(&self) -> Selection {
        self.buffer.selection()
    }

    /// Capture this identity before starting asynchronous dictated input.
    pub fn edit_token(&self) -> EditToken {
        self.buffer.edit_token()
    }

    /// True while native text services own a marked range.
    pub fn is_composing(&self) -> bool {
        self.buffer.is_composing()
    }

    /// Change presentation without modifying the text or undo history.
    pub fn set_mode(
        &mut self,
        mode: Mode,
        placeholder: impl Into<SharedString>,
        cx: &mut Context<Self>,
    ) {
        self.mode = mode;
        self.placeholder = placeholder.into();
        self.surface.invalidate();
        cx.notify();
    }

    /// Start an isolated draft with a directional UTF-16 selection.
    ///
    /// The parent must defer navigation on `Composing`. No part of the new
    /// draft is installed when validation fails.
    pub fn load_draft(
        &mut self,
        text: &str,
        selection: Selection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), EditError> {
        if self.is_composing() {
            return self.reject(EditError::Composing, window, cx);
        }
        if let Err(error) = self.buffer.load(text, selection) {
            return self.reject(error, window, cx);
        }
        self.dragging = false;
        self.guard_return = false;
        self.surface = Surface::default();
        self.changed(window, cx);
        Ok(())
    }

    /// Insert a final transcript only if its original editing context survives.
    pub fn insert_dictation(
        &mut self,
        token: &EditToken,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), EditError> {
        let result = self.buffer.insert_dictation(token, text);
        self.finish(result, window, cx)
    }

    fn reject(
        &self,
        error: EditError,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), EditError> {
        if error == EditError::TooLong {
            window.play_system_bell();
        }
        cx.emit(ComposerEvent::Rejected(error));
        Err(error)
    }

    fn finish(
        &mut self,
        result: Result<(), EditError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), EditError> {
        match result {
            Ok(()) => {
                self.changed(window, cx);
                Ok(())
            }
            Err(error) => self.reject(error, window, cx),
        }
    }

    fn changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.surface.invalidate();
        window.notify_text_input_changed(&self.focus);
        window.notify_text_selection_changed(&self.focus);
        cx.emit(ComposerEvent::Changed(self.edit_token()));
        cx.notify();
    }

    fn selection_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.surface.reveal = true;
        window.notify_text_selection_changed(&self.focus);
        cx.notify();
    }

    fn place(
        &mut self,
        target: paint::Target,
        extend: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let anchor = if extend {
            self.buffer.anchor()
        } else {
            target.byte
        };
        let moved = self.buffer.select_bytes(anchor, target.byte);
        let affinity_changed = self.surface.upstream != target.upstream;
        self.surface.upstream = target.upstream;
        if affinity_changed && !moved {
            self.buffer.touch();
        }
        if moved || affinity_changed {
            self.selection_changed(window, cx);
        }
    }

    fn mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        window.request_virtual_keyboard();
        if self.previewing {
            // The first click reveals the full text at the saved caret. Never
            // interpret coordinates in the preview as offsets in the buffer.
            cx.notify();
            cx.stop_propagation();
            return;
        }
        if self.is_composing() {
            return;
        }
        let Some(target) = self.surface.hit(event.position) else {
            return;
        };
        self.dragging = true;
        self.surface.goal_x = None;
        if event.modifiers.shift || event.click_count == 1 {
            self.place(target, event.modifiers.shift, window, cx);
        } else {
            let text = self.text();
            let at = target.byte.min(text.len());
            let range = if event.click_count >= 3 {
                let start = text[..at].rfind('\n').map_or(0, |i| i + 1);
                let end = text[at..].find('\n').map_or(text.len(), |i| at + i + 1);
                start..end
            } else {
                text.split_word_bound_indices()
                    .find(|(start, word)| *start + word.len() > at)
                    .map(|(start, word)| start..start + word.len())
                    .unwrap_or(at..at)
            };
            self.surface.upstream = false;
            if self.buffer.select_bytes(range.start, range.end) {
                self.selection_changed(window, cx);
            }
        }
        cx.stop_propagation();
    }

    fn mouse_move(&mut self, event: &MouseMoveEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.dragging || self.is_composing() {
            return;
        }
        if let Some(target) = self.surface.drag_target(event.position) {
            self.place(target, true, window, cx);
            cx.notify();
        }
    }

    fn mouse_up(&mut self, _: &MouseUpEvent, _: &mut Window, _: &mut Context<Self>) {
        self.dragging = false;
    }

    fn copy(&self, cx: &mut Context<Self>) {
        let selected = self.buffer.selected_text();
        if !selected.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(selected.to_owned()));
        }
    }

    fn move_horizontal(
        &mut self,
        direction: Direction,
        unit: Unit,
        extend: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let selection = self.buffer.byte_range();
        let byte = if !extend && !selection.is_empty() && unit == Unit::Grapheme {
            match direction {
                Direction::Backward => selection.start,
                Direction::Forward => selection.end,
            }
        } else {
            self.buffer.boundary(direction, unit)
        };
        self.place(paint::Target::at(byte), extend, window, cx);
    }

    fn key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let stroke = &event.keystroke;
        let key = stroke.key.as_str();
        let mut m = stroke.modifiers;
        if !self.focus.is_focused(window) {
            return;
        }

        let platform = cx.platform_info();
        // On non-Mac desktops these chords belong to the workspace.
        // Keep the Mac control-key editing commands and terminal input intact.
        if platform.target == gpui::PlatformTarget::Native
            && !platform.is_mac()
            && m.control
            && !m.alt
            && !m.platform
            && !m.function
            && (key == "p" || (!m.shift && matches!(key, "k" | "n")))
        {
            return;
        }
        if control_shortcuts(platform) {
            // Ctrl+K, Ctrl+P and friends belong to the browser. Do not
            // interpret them as Mac text editing commands or consume AltGr.
            if m.platform
                || (m.control && (m.alt || !matches!(key, "enter" | "a" | "c" | "x" | "z")))
            {
                return;
            }
            m.platform = m.control;
            m.control = false;
        }
        // GPUI Web reads paste from the DOM paste event. Cancelling the
        // preceding keydown would swallow it. Leave tab search and developer
        // tools alone as well.
        if platform.target == gpui::PlatformTarget::Web
            && m.platform
            && (key == "v" || (m.shift && matches!(key, "a" | "c" | "x")))
        {
            return;
        }

        if self.mode.field() && self.is_composing() {
            return;
        }
        if self.mode.search() && !m.modified() && matches!(key, "up" | "down") {
            return;
        }
        let queue = self.mode == Mode::FollowUp && m.platform && m.shift;
        if key == "enter"
            && (self.mode.field() || (m.platform && !m.control && !m.alt && (!m.shift || queue)))
        {
            if !event.is_held
                && !self.guard_return
                && !self.is_composing()
                && !m.control
                && !m.alt
                && (!m.shift || queue)
                && (self.mode.search() || !self.text().trim().is_empty())
            {
                cx.emit(if queue {
                    ComposerEvent::QueueRequested(self.edit_token())
                } else {
                    ComposerEvent::SubmitRequested(self.edit_token())
                });
            }
            window.prevent_default();
            cx.stop_propagation();
            return;
        }

        // Native candidate navigation and acceptance take precedence.
        if self.is_composing() {
            return;
        }

        let cmd = m.platform;
        let alt = m.alt;
        let ctrl = m.control;
        let shift = m.shift;
        let mut vertical = false;
        match (cmd, alt, ctrl, key) {
            (false, false, false, "enter") => {
                if !self.guard_return {
                    self.replace_text_in_range(None, "\n", window, cx);
                }
            }
            (true, false, false, "a") => {
                let len = self.text().len();
                self.surface.upstream = false;
                if self.buffer.select_bytes(0, len) {
                    self.selection_changed(window, cx);
                }
            }
            (true, false, false, "c") => self.copy(cx),
            (true, false, false, "x") => {
                if !self.buffer.byte_range().is_empty() {
                    self.copy(cx);
                    self.replace_text_in_range(None, "", window, cx);
                }
            }
            (true, false, false, "v") => {
                if let Some(item) = cx.read_from_clipboard() {
                    EntityInputHandler::paste(self, item, window, cx);
                }
            }
            (true, false, false, "z") => {
                let edited = if shift {
                    self.buffer.redo()
                } else {
                    self.buffer.undo()
                };
                if edited {
                    self.changed(window, cx);
                }
            }
            (true, false, true, "space") => window.show_character_palette(),
            (false, _, false, "left" | "right") | (false, false, true, "b" | "f") => {
                let direction = if matches!(key, "left" | "b") {
                    Direction::Backward
                } else {
                    Direction::Forward
                };
                let unit = if alt { Unit::Word } else { Unit::Grapheme };
                self.move_horizontal(direction, unit, shift, window, cx);
            }
            (false, false, false, "up" | "down" | "pageup" | "pagedown")
            | (false, false, true, "p" | "n") => {
                vertical = true;
                let distance = if matches!(key, "pageup" | "pagedown") {
                    self.surface.visible_rows(self.mode) as isize
                } else {
                    1
                };
                let delta = if matches!(key, "up" | "pageup" | "p") {
                    -distance
                } else {
                    distance
                };
                self.ensure_layout(window);
                if let Some(target) = self.surface.vertical(self.buffer.head(), delta) {
                    self.place(target, shift, window, cx);
                }
            }
            (true, false, false, "up" | "down" | "home" | "end") => {
                let byte = if matches!(key, "up" | "home") {
                    0
                } else {
                    self.text().len()
                };
                self.place(paint::Target::at(byte), shift, window, cx);
            }
            (true, false, false, "left" | "right")
            | (false, false, false, "home" | "end")
            | (false, false, true, "a" | "e") => {
                self.ensure_layout(window);
                let end = matches!(key, "right" | "end" | "e");
                if let Some(target) = self.surface.edge(self.buffer.head(), end) {
                    self.place(target, shift, window, cx);
                }
            }
            (false, _, false, "backspace" | "delete") | (false, false, true, "h" | "d") => {
                let direction = if matches!(key, "backspace" | "h") {
                    Direction::Backward
                } else {
                    Direction::Forward
                };
                let unit = if alt { Unit::Word } else { Unit::Grapheme };
                if self.buffer.delete(direction, unit) {
                    self.changed(window, cx);
                }
            }
            (true, false, false, "backspace" | "delete") | (false, false, true, "k") => {
                self.ensure_layout(window);
                let end = key != "backspace";
                let head = self.buffer.head();
                let target = self.surface.edge(head, end).map_or(head, |t| t.byte);
                if self.buffer.delete_to(target) {
                    self.changed(window, cx);
                }
            }
            _ => return,
        }
        if !vertical {
            self.surface.goal_x = None;
        }
        window.prevent_default();
        cx.stop_propagation();
    }
}

impl EntityInputHandler for Composer {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let bytes = self.buffer.bytes_for_range(range);
        *adjusted = Some(self.buffer.utf16_range(bytes.clone()));
        Some(self.text()[bytes].to_owned())
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let selection = self.selection();
        Some(UTF16Selection {
            range: selection.range(),
            reversed: selection.head < selection.anchor,
        })
    }

    fn set_selected_text_range(
        &mut self,
        range: Range<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let before = self.edit_token();
        self.buffer.select(Selection {
            anchor: range.start,
            head: range.end,
        });
        self.surface.goal_x = None;
        self.surface.upstream = false;
        if before != self.edit_token() {
            self.selection_changed(window, cx);
        }
    }

    fn text_length_utf16(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        Some(self.text().encode_utf16().count())
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.buffer.marked_range()
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.guard_return |= self.is_composing();
        self.buffer.unmark();
        self.changed(window, cx);
    }

    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.guard_return |= self.is_composing();
        let result = self.buffer.replace(range, text);
        let _ = self.finish(result, window, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        relative_selection: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.dragging = false;
        self.guard_return = true;
        let result = self.buffer.mark(range, text, relative_selection);
        let _ = self.finish(result, window, cx);
    }

    fn paste(&mut self, item: ClipboardItem, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_composing() {
            let _ = self.reject(EditError::Composing, window, cx);
            return;
        }
        if let Some(text) = item.text()
            && !text.is_empty()
        {
            self.replace_text_in_range(None, &text, window, cx);
        }
    }

    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        bounds: Bounds<Pixels>,
        window: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        self.prepare(bounds, window);
        let bytes = self.buffer.bytes_for_range(range);
        self.surface.fragments(bytes, false).into_iter().next()
    }

    fn selection_bounds_for_range(
        &mut self,
        range: Range<usize>,
        bounds: Bounds<Pixels>,
        window: &mut Window,
        _: &mut Context<Self>,
    ) -> Vec<Bounds<Pixels>> {
        self.prepare(bounds, window);
        self.surface
            .fragments(self.buffer.bytes_for_range(range), false)
    }

    fn character_index_for_point(
        &mut self,
        position: Point<Pixels>,
        window: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        self.ensure_layout(window);
        self.surface.bounds?.localize(&position)?;
        let hit = self.surface.hit(position)?;
        Some(self.buffer.utf16_offset(hit.byte))
    }
}

impl Render for Composer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.ensure_layout(window);
        let rows = self.surface.visible_rows(self.mode);
        let height = self.mode.line_height() * rows;
        let entity = cx.entity();
        let input_focus = self.focus.clone();
        let accessible_focus = self.focus.clone();

        div()
            .id("studio-composer")
            .key_context("StudioComposer")
            .track_focus(&self.focus)
            .role(match self.mode {
                Mode::Search
                | Mode::Commands
                | Mode::FindFile
                | Mode::FindChanges
                | Mode::FindTerminal
                | Mode::FileSearch => Role::SearchInput,
                Mode::Email => Role::EmailInput,
                Mode::LineNumber | Mode::Field => Role::TextInput,
                Mode::Request | Mode::Correction | Mode::FollowUp => Role::MultilineTextInput,
            })
            .aria_label(
                self.label
                    .clone()
                    .unwrap_or_else(|| self.mode.label().into()),
            )
            .aria_placeholder(self.placeholder.clone())
            .when(self.mode.search(), |field| {
                field.aria_description(if self.mode == Mode::LineNumber {
                    "Return jumps to this line."
                } else {
                    "Use Up and Down to choose a result. Return opens it."
                })
            })
            .aria_value(SharedString::new(self.text()))
            .on_a11y_action(AccessibleAction::Focus, move |_, window, cx| {
                window.focus(&accessible_focus, cx);
            })
            .w_full()
            .flex_none()
            .bg(rgb(0xfffefa))
            .when(self.mode.field(), |s| {
                s.rounded(px(6.))
                    .p(px(10.))
                    .border_1()
                    .border_color(rgb(0x85877e))
                    .focus(|s| s.border_color(rgb(0x20211e)))
            })
            .when(!self.mode.field(), |s| {
                // The surrounding frame owns the tools and outline. The
                // insertion column stays still when keyboard focus changes.
                s.px(px(if self.mode == Mode::Request { 14. } else { 10. }))
                    .py(px(if self.mode == Mode::Request { 5. } else { 2. }))
                    .border_l_2()
                    .border_color(rgba(0))
                    .focus(|s| s.border_color(rgb(0xffcf29)))
            })
            .font_family("Geist")
            .text_size(self.mode.font_size())
            .line_height(self.mode.line_height())
            .text_color(rgb(0x20211e))
            .cursor(CursorStyle::IBeam)
            .on_key_down(cx.listener(Self::key_down))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::mouse_down))
            .on_mouse_move(cx.listener(Self::mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::mouse_up))
            .on_scroll(cx.listener(Self::scroll))
            .child(
                div().w_full().h(height).overflow_hidden().child(
                    canvas(
                        |_, _, _| (),
                        move |bounds, _, window, cx| {
                            window.handle_input(
                                &input_focus,
                                ElementInputHandler::new(bounds, entity.clone()),
                                cx,
                            );
                            entity.update(cx, |this, cx| {
                                this.prepare(bounds, window);
                                this.paint(window, cx);
                                if !this.is_composing() {
                                    this.guard_return = false;
                                }
                                if rows != this.surface.visible_rows(this.mode) {
                                    cx.notify();
                                }
                            });
                        },
                    )
                    .size_full(),
                ),
            )
    }
}
