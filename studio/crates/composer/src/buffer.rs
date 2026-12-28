//! Platform-independent draft state. Public offsets count UTF-16 code units.
//! Internal offsets are UTF-8 byte boundaries. Native replacement ranges may
//! address individual scalars within a grapheme. Keyboard navigation operates
//! on extended graphemes and Unicode word boundaries.

use std::{collections::VecDeque, fmt, ops::Range, sync::Arc};

use unicode_segmentation::UnicodeSegmentation;

/// Maximum UTF-8 size of a draft, including provisional composition text.
pub const MAX_BYTES: usize = 64 * 1024;

const HISTORY_LIMIT: usize = 64;

/// Anchor stays fixed when extending a selection. Head is the active caret.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Selection {
    pub anchor: usize,
    pub head: usize,
}

impl Selection {
    /// A collapsed selection at a UTF-16 offset.
    pub const fn caret(offset: usize) -> Self {
        Self {
            anchor: offset,
            head: offset,
        }
    }

    /// Ordered half-open range suitable for native text services.
    pub fn range(self) -> Range<usize> {
        self.anchor.min(self.head)..self.anchor.max(self.head)
    }
}

/// A process-local identity. Tokens from different buffers never compare equal.
#[derive(Clone, Debug)]
pub struct EditToken(Arc<()>);

impl EditToken {
    fn fresh() -> Self {
        Self(Arc::new(()))
    }
}

impl PartialEq for EditToken {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for EditToken {}

/// Recoverable failures. The caller retains ownership of rejected input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditError {
    TooLong,
    StaleToken,
    Composing,
    EmptyDictation,
}

impl fmt::Display for EditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::TooLong => "The draft exceeds 64 KiB. Shorten it and try again.",
            Self::StaleToken => "The draft or selection changed. Review the transcript.",
            Self::Composing => "Finish composing text before continuing.",
            Self::EmptyDictation => "No spoken text was received.",
        })
    }
}

impl std::error::Error for EditError {}

/// Logical direction in the draft.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Backward,
    Forward,
}

/// Unit used by keyboard movement and deletion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unit {
    Grapheme,
    Word,
}

#[derive(Clone, Default)]
struct Snapshot {
    text: String,
    anchor: usize,
    head: usize,
}

impl Snapshot {
    fn range(&self) -> Range<usize> {
        self.anchor.min(self.head)..self.anchor.max(self.head)
    }
}

/// A bounded, independently usable text buffer with transactional IME undo.
///
/// Loading a draft drops all prior history. Each completed composition creates
/// at most one undo entry. Undo and redo never restore an active IME mark.
pub struct Buffer {
    current: Snapshot,
    marked: Option<Range<usize>>,
    before_mark: Option<Snapshot>,
    undo: VecDeque<Snapshot>,
    redo: VecDeque<Snapshot>,
    token: EditToken,
}

impl Default for Buffer {
    fn default() -> Self {
        Self {
            current: Snapshot::default(),
            marked: None,
            before_mark: None,
            undo: VecDeque::new(),
            redo: VecDeque::new(),
            token: EditToken::fresh(),
        }
    }
}

impl Buffer {
    /// Validate the initial draft and place the caret at its end.
    pub fn new(text: &str) -> Result<Self, EditError> {
        if text.len() > MAX_BYTES {
            return Err(EditError::TooLong);
        }
        Ok(Self {
            current: Snapshot {
                text: text.to_owned(),
                anchor: text.len(),
                head: text.len(),
            },
            ..Self::default()
        })
    }

    /// Replace all state atomically, even when the new text is identical.
    pub fn load(&mut self, text: &str, selection: Selection) -> Result<(), EditError> {
        let mut next = Self::new(text)?;
        next.select(selection);
        *self = next;
        Ok(())
    }

    /// Current UTF-8 text, including marked text.
    pub fn text(&self) -> &str {
        &self.current.text
    }

    /// Current selected substring in logical order.
    pub fn selected_text(&self) -> &str {
        &self.current.text[self.byte_range()]
    }

    /// Capture the exact editing context for a later conditional insertion.
    pub fn edit_token(&self) -> EditToken {
        self.token.clone()
    }

    /// Current directional UTF-16 selection.
    pub fn selection(&self) -> Selection {
        Selection {
            anchor: self.utf16_offset(self.anchor()),
            head: self.utf16_offset(self.head()),
        }
    }

    /// Clamp endpoints to the draft and preserve selection direction.
    ///
    /// An endpoint inside a surrogate pair expands a nonempty range outward.
    /// A collapsed caret inside a pair moves to the end of that scalar.
    pub fn select(&mut self, selection: Selection) {
        let range = self.bytes_for_range(selection.range());
        if selection.head < selection.anchor {
            self.select_bytes(range.end, range.start);
        } else {
            self.select_bytes(range.start, range.end);
        }
    }

    /// The marked range in UTF-16 code units.
    pub fn marked_range(&self) -> Option<Range<usize>> {
        self.marked.clone().map(|r| self.utf16_range(r))
    }

    /// Whether a native composition transaction is active.
    pub fn is_composing(&self) -> bool {
        self.marked.is_some()
    }

    /// Replace an explicit UTF-16 range, the mark, or the current selection,
    /// in that order. A successful replacement commits any active composition.
    pub fn replace(&mut self, range: Option<Range<usize>>, text: &str) -> Result<(), EditError> {
        let bytes = self.replacement_range(range);
        self.write(bytes, text, false, None)
    }

    /// Update native marked text. The optional UTF-16 selection is relative
    /// to the newly inserted text. Empty marked text ends the transaction.
    pub fn mark(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        relative_selection: Option<Range<usize>>,
    ) -> Result<(), EditError> {
        let bytes = self.replacement_range(range);
        self.write(bytes, text, true, relative_selection)
    }

    /// Commit any provisional text in place and invalidate outstanding tokens.
    pub fn unmark(&mut self) {
        self.touch();
        self.marked = None;
        if let Some(before) = self.before_mark.take() {
            self.record(before);
        }
    }

    /// Replace the current selection with a nonempty final transcript.
    /// The token is consumed by a successful edit, including identical text.
    pub fn insert_dictation(&mut self, token: &EditToken, text: &str) -> Result<(), EditError> {
        if token != &self.token {
            return Err(EditError::StaleToken);
        }
        if self.is_composing() {
            return Err(EditError::Composing);
        }
        if text.trim().is_empty() {
            return Err(EditError::EmptyDictation);
        }
        self.replace(None, text)
    }

    /// Delete the selection or one logical unit. Returns false at a boundary
    /// or while the native IME owns the marked text.
    pub fn delete(&mut self, direction: Direction, unit: Unit) -> bool {
        if self.is_composing() {
            return false;
        }
        let mut range = self.byte_range();
        if range.is_empty() {
            let at = self.head();
            let to = self.boundary(direction, unit);
            range = at.min(to)..at.max(to);
            if !range.is_empty() {
                // A native caret can sit between a base and a combining mark.
                // Avoid leaving a fragment when deleting at such a caret.
                range.start = self.floor_grapheme(range.start);
                range.end = self.ceil_grapheme(range.end);
            }
        }
        self.erase(range)
    }

    /// Move the active endpoint by one unit, optionally keeping the anchor.
    pub fn move_by(&mut self, direction: Direction, unit: Unit, extend: bool) {
        if self.is_composing() {
            return;
        }
        let selection = self.byte_range();
        let next = if !extend && !selection.is_empty() && unit == Unit::Grapheme {
            match direction {
                Direction::Backward => selection.start,
                Direction::Forward => selection.end,
            }
        } else {
            self.boundary(direction, unit)
        };
        let anchor = if extend { self.anchor() } else { next };
        self.select_bytes(anchor, next);
    }

    /// Restore the preceding completed edit and its directional selection.
    pub fn undo(&mut self) -> bool {
        if self.is_composing() {
            return false;
        }
        let Some(previous) = self.undo.pop_back() else {
            return false;
        };
        self.redo
            .push_back(std::mem::replace(&mut self.current, previous));
        self.touch();
        true
    }

    /// Reapply an undone edit. A new committed edit clears this history.
    pub fn redo(&mut self) -> bool {
        if self.is_composing() {
            return false;
        }
        let Some(next) = self.redo.pop_back() else {
            return false;
        };
        self.undo
            .push_back(std::mem::replace(&mut self.current, next));
        self.touch();
        true
    }

    pub(super) fn touch(&mut self) {
        self.token = EditToken::fresh();
    }

    pub(super) fn anchor(&self) -> usize {
        self.current.anchor
    }

    pub(super) fn head(&self) -> usize {
        self.current.head
    }

    pub(super) fn byte_range(&self) -> Range<usize> {
        self.current.range()
    }

    pub(super) fn marked_bytes(&self) -> Option<Range<usize>> {
        self.marked.clone()
    }

    pub(super) fn select_bytes(&mut self, anchor: usize, head: usize) -> bool {
        let anchor = self.text().floor_char_boundary(anchor);
        let head = self.text().floor_char_boundary(head);
        if (anchor, head) == (self.anchor(), self.head()) {
            return false;
        }
        self.current.anchor = anchor;
        self.current.head = head;
        self.touch();
        true
    }

    pub(super) fn utf16_offset(&self, byte: usize) -> usize {
        let end = self.text().floor_char_boundary(byte);
        self.text()[..end].encode_utf16().count()
    }

    pub(super) fn utf16_range(&self, bytes: Range<usize>) -> Range<usize> {
        self.utf16_offset(bytes.start)..self.utf16_offset(bytes.end)
    }

    pub(super) fn bytes_for_range(&self, range: Range<usize>) -> Range<usize> {
        byte_range(self.text(), range)
    }

    pub(super) fn boundary(&self, direction: Direction, unit: Unit) -> usize {
        let at = self.head();
        let text = self.text();
        match (direction, unit) {
            (Direction::Backward, Unit::Grapheme) => text
                .grapheme_indices(true)
                .rev()
                .find_map(|(i, _)| (i < at).then_some(i))
                .unwrap_or(0),
            (Direction::Forward, Unit::Grapheme) => text
                .grapheme_indices(true)
                .find_map(|(i, _)| (i > at).then_some(i))
                .unwrap_or(text.len()),
            (Direction::Backward, Unit::Word) => text
                .split_word_bound_indices()
                .rev()
                .find_map(|(i, s)| (i < at && !s.trim().is_empty()).then_some(i))
                .map_or(0, |i| self.floor_grapheme(i)),
            (Direction::Forward, Unit::Word) => text
                .split_word_bound_indices()
                .find_map(|(i, s)| {
                    let end = i + s.len();
                    (end > at && !s.trim().is_empty()).then_some(end)
                })
                .map_or(text.len(), |i| self.ceil_grapheme(i)),
        }
    }

    pub(super) fn delete_to(&mut self, target: usize) -> bool {
        if self.is_composing() {
            return false;
        }
        let mut range = self.byte_range();
        if range.is_empty() {
            let target = self.text().floor_char_boundary(target);
            let head = self.head();
            range = head.min(target)..head.max(target);
        }
        self.erase(range)
    }

    fn floor_grapheme(&self, at: usize) -> usize {
        if at >= self.text().len() {
            return self.text().len();
        }
        self.text()
            .grapheme_indices(true)
            .rev()
            .find_map(|(i, _)| (i <= at).then_some(i))
            .unwrap_or(0)
    }

    fn ceil_grapheme(&self, at: usize) -> usize {
        self.text()
            .grapheme_indices(true)
            .find_map(|(i, _)| (i >= at).then_some(i))
            .unwrap_or(self.text().len())
    }

    fn erase(&mut self, bytes: Range<usize>) -> bool {
        !bytes.is_empty() && self.write(bytes, "", false, None).is_ok()
    }

    fn replacement_range(&self, range: Option<Range<usize>>) -> Range<usize> {
        range
            .map(|r| self.bytes_for_range(r))
            .or_else(|| self.marked.clone())
            .unwrap_or_else(|| self.byte_range())
    }

    fn write(
        &mut self,
        bytes: Range<usize>,
        text: &str,
        marking: bool,
        relative: Option<Range<usize>>,
    ) -> Result<(), EditError> {
        let retained = self.text().len() - bytes.len();
        if text.len() > MAX_BYTES - retained {
            if marking || self.is_composing() {
                self.touch();
            }
            return Err(EditError::TooLong);
        }

        let before = self
            .before_mark
            .take()
            .unwrap_or_else(|| self.current.clone());
        let start = bytes.start;
        let end = start + text.len();
        self.current.text.replace_range(bytes, text);
        self.current.anchor = end;
        self.current.head = end;
        self.marked = None;

        if marking && !text.is_empty() {
            self.marked = Some(start..end);
            self.before_mark = Some(before);
            if let Some(selection) = relative {
                let reversed = selection.start > selection.end;
                let local = byte_range(text, selection);
                let left = start + local.start;
                let right = start + local.end;
                self.current.anchor = if reversed { right } else { left };
                self.current.head = if reversed { left } else { right };
            }
        } else {
            self.record(before);
        }
        self.touch();
        Ok(())
    }

    fn record(&mut self, before: Snapshot) {
        if before.text == self.current.text {
            return;
        }
        self.redo.clear();
        if self.undo.len() == HISTORY_LIMIT {
            self.undo.pop_front();
        }
        self.undo.push_back(before);
    }
}

fn byte_range(text: &str, range: Range<usize>) -> Range<usize> {
    let start = range.start.min(range.end);
    let end = range.start.max(range.end);
    let left = byte_offset(text, start, start == end);
    let right = if start == end {
        left
    } else {
        byte_offset(text, end, true)
    };
    left..right
}

fn byte_offset(text: &str, offset: usize, round_up: bool) -> usize {
    let mut units = 0;
    for (byte, ch) in text.char_indices() {
        if units == offset {
            return byte;
        }
        units += ch.len_utf16();
        if units > offset {
            return if round_up { byte + ch.len_utf8() } else { byte };
        }
    }
    text.len()
}
