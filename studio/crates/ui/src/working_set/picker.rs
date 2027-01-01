//! Multi-select for the file-mention picker.
//!
//! The picker shows the rows of one filter at a time. The selection is a separate ordered list
//! of paths, so it survives every filter change. Space toggles the cursor row, ⇧↑ and ⇧↓ extend a
//! range from an anchor, ⌘I inverts only the visible rows and ⌥↑ and ⌥↓ scroll the preview while
//! the cursor stays put. ⌘↩ hands the selection to the Tray in the order it was made.
//!
//! This is pure state with no I/O, and nothing here sends. Rows come from the approved file
//! listing. The page routes keys here only while the picker list or its search field has focus,
//! so the composer, other inputs and terminals keep their own keys. Space types in the search
//! field, so it toggles only on the list. Tab is no gesture at all. It always moves focus.

use std::collections::BTreeSet;

use super::tray::{MAX_FILES, clean_path};

/// Rows shown for one filter. The approved listing returns far fewer.
pub const MAX_ROWS: usize = 1_000;
/// Paths selected at once, which is also what one Tray can hold.
pub const MAX_SELECTED: usize = MAX_FILES;
/// Preview lines per ⌥↑ or ⌥↓.
pub const PREVIEW_STEP: usize = 3;
const MAX_FILTER_BYTES: usize = 160;

/// One picker gesture. The page maps keys to these, so a Surface can rebind them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Command {
    Up,
    Down,
    First,
    Last,
    /// Toggles the cursor row, then moves down.
    Toggle,
    ExtendUp,
    ExtendDown,
    InvertVisible,
    PreviewUp,
    PreviewDown,
    Clear,
    Gather,
}

/// Default chords, in the same form as Surface keys. They apply only inside the picker.
pub const DEFAULT_KEYS: &[(&str, Command)] = &[
    ("up", Command::Up),
    ("down", Command::Down),
    ("cmd-up", Command::First),
    ("cmd-down", Command::Last),
    ("space", Command::Toggle),
    ("shift-up", Command::ExtendUp),
    ("shift-down", Command::ExtendDown),
    ("cmd-i", Command::InvertVisible),
    ("alt-up", Command::PreviewUp),
    ("alt-down", Command::PreviewDown),
    ("cmd-enter", Command::Gather),
];

/// The default command for a chord such as `shift-down`.
pub fn command_for(chord: &str) -> Option<Command> {
    DEFAULT_KEYS
        .iter()
        .find(|(key, _)| *key == chord)
        .map(|(_, command)| *command)
}

/// What a command did, so the page knows what to redraw or load.
///
/// `Toggle`, `ExtendUp` and `ExtendDown` can also move the cursor and reset the preview while
/// they answer [`Outcome::Selection`] or [`Outcome::Full`]. Load a new preview whenever
/// [`Picker::current`] changes, whatever the outcome.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Nothing,
    /// Only the cursor moved. Load the preview for the new row.
    Moved,
    Selection,
    /// The preview scrolled and the cursor stayed.
    Preview,
    /// The selection is at [`MAX_SELECTED`]. Rows past it stayed unselected.
    Full,
    /// Add these paths to the Tray in this order. The selection stays until the page closes
    /// the picker or calls [`Picker::clear`].
    Gather(Vec<String>),
}

/// Picker state for one open file-mention sheet. Ephemeral.
#[derive(Clone, Debug, Default)]
pub struct Picker {
    filter: String,
    rows: Vec<String>,
    cursor: usize,
    /// Where the current ⇧ range started.
    anchor: Option<String>,
    /// Rows that the current ⇧ range selected, so shrinking it can deselect them.
    ranged: Vec<String>,
    order: Vec<String>,
    chosen: BTreeSet<String>,
    preview: usize,
    preview_lines: usize,
}

impl Picker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Shows the rows for a filter, which are already narrowed by the approved listing. Unsafe
    /// and repeated paths are dropped. The cursor stays on its path when that path is still
    /// listed, and the selection never changes. A new filter or new rows end a ⇧ range, so the
    /// next ⇧↑ or ⇧↓ starts from the cursor. The same filter and rows keep it. Returns how many
    /// rows were dropped.
    pub fn show<S: AsRef<str>>(&mut self, filter: &str, rows: &[S]) -> usize {
        let current = self.current().map(str::to_owned);
        let mut seen = BTreeSet::new();
        let mut kept = Vec::new();
        for raw in rows {
            if kept.len() >= MAX_ROWS {
                break;
            }
            if let Some(path) = clean_path(raw.as_ref())
                && seen.insert(path.clone())
            {
                kept.push(path);
            }
        }
        let dropped = rows.len().saturating_sub(kept.len());
        let end = (0..=MAX_FILTER_BYTES.min(filter.len()))
            .rev()
            .find(|&i| filter.is_char_boundary(i))
            .unwrap_or(0);
        let next = filter.get(..end).unwrap_or_default();
        if self.filter != next || self.rows != kept {
            // An anchor from other rows would span files the person never saw together.
            self.end_range();
        }
        self.filter = next.to_owned();
        self.rows = kept;
        self.cursor = current
            .as_deref()
            .and_then(|c| self.rows.iter().position(|r| r == c))
            .unwrap_or(0);
        if self.current() != current.as_deref() {
            self.reset_preview();
        }
        dropped
    }

    pub fn filter(&self) -> &str {
        &self.filter
    }

    pub fn rows(&self) -> &[String] {
        &self.rows
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    pub fn current(&self) -> Option<&str> {
        self.rows.get(self.cursor).map(String::as_str)
    }

    /// Selected paths in the order they were selected, including hidden ones.
    pub fn selection(&self) -> &[String] {
        &self.order
    }

    pub fn is_selected(&self, path: &str) -> bool {
        self.chosen.contains(path)
    }

    /// Selected paths that the current filter hides.
    pub fn hidden(&self) -> usize {
        let visible: BTreeSet<&str> = self.rows.iter().map(String::as_str).collect();
        self.order
            .iter()
            .filter(|p| !visible.contains(p.as_str()))
            .count()
    }

    /// `5 selected, 2 hidden by the filter`, or `None` with nothing selected.
    pub fn summary(&self) -> Option<String> {
        let count = self.order.len();
        if count == 0 {
            return None;
        }
        Some(match self.hidden() {
            0 => format!("{count} selected"),
            hidden => format!("{count} selected, {hidden} hidden by the filter"),
        })
    }

    /// The first preview line to show.
    pub fn preview_offset(&self) -> usize {
        self.preview
    }

    /// Call this once the preview of the current row has loaded, so scrolling stays inside it.
    pub fn set_preview_lines(&mut self, lines: usize) {
        self.preview_lines = lines;
        self.preview = self.preview.min(lines.saturating_sub(1));
    }

    /// The selection in order, or the cursor row when nothing is selected.
    pub fn gather(&self) -> Vec<String> {
        if !self.order.is_empty() {
            return self.order.clone();
        }
        self.current().map(str::to_owned).into_iter().collect()
    }

    /// Toggles one path, for a click on a row or on a selected chip. Only a listed row can be
    /// selected, and any selected path can be deselected.
    pub fn toggle_path(&mut self, path: &str) -> Outcome {
        self.end_range();
        if self.chosen.contains(path) {
            self.remove(path);
            return Outcome::Selection;
        }
        let Some(row) = self.rows.iter().find(|r| *r == path).cloned() else {
            return Outcome::Nothing;
        };
        if self.order.len() >= MAX_SELECTED {
            return Outcome::Full;
        }
        self.insert(row);
        Outcome::Selection
    }

    /// Deselects one path, for a selected chip. Like a click, it ends any ⇧ range.
    pub fn deselect(&mut self, path: &str) -> bool {
        let selected = self.chosen.contains(path);
        if selected {
            self.end_range();
            self.remove(path);
        }
        selected
    }

    pub fn clear(&mut self) {
        self.order.clear();
        self.chosen.clear();
        self.end_range();
    }

    pub fn apply(&mut self, command: Command) -> Outcome {
        match command {
            Command::Up => self.move_to(self.cursor.saturating_sub(1)),
            Command::Down => self.move_to(self.cursor.saturating_add(1)),
            Command::First => self.move_to(0),
            Command::Last => self.move_to(usize::MAX),
            Command::Toggle => self.toggle(),
            Command::ExtendUp => self.extend(false),
            Command::ExtendDown => self.extend(true),
            Command::InvertVisible => self.invert(),
            Command::PreviewUp => self.scroll(false),
            Command::PreviewDown => self.scroll(true),
            Command::Clear if self.order.is_empty() => Outcome::Nothing,
            Command::Clear => {
                self.clear();
                Outcome::Selection
            }
            Command::Gather => match self.gather() {
                paths if paths.is_empty() => Outcome::Nothing,
                paths => Outcome::Gather(paths),
            },
        }
    }

    fn move_to(&mut self, target: usize) -> Outcome {
        let Some(last) = self.rows.len().checked_sub(1) else {
            return Outcome::Nothing;
        };
        let target = target.min(last);
        self.end_range();
        if target == self.cursor {
            return Outcome::Nothing;
        }
        self.cursor = target;
        self.reset_preview();
        Outcome::Moved
    }

    fn toggle(&mut self) -> Outcome {
        let Some(path) = self.current().map(str::to_owned) else {
            return Outcome::Nothing;
        };
        self.end_range();
        if self.chosen.contains(&path) {
            self.remove(&path);
        } else if self.order.len() >= MAX_SELECTED {
            return Outcome::Full;
        } else {
            self.insert(path);
        }
        if self.cursor + 1 < self.rows.len() {
            self.cursor += 1;
            self.reset_preview();
        }
        Outcome::Selection
    }

    /// Selects every row between the anchor and the cursor. Rows selected before the gesture
    /// stay selected when the range shrinks past them.
    fn extend(&mut self, down: bool) -> Outcome {
        let Some(current) = self.current().map(str::to_owned) else {
            return Outcome::Nothing;
        };
        let anchor = self
            .anchor
            .take()
            .filter(|a| self.rows.contains(a))
            .unwrap_or(current);
        let Some(start) = self.rows.iter().position(|r| *r == anchor) else {
            return Outcome::Nothing;
        };
        for path in std::mem::take(&mut self.ranged) {
            self.remove(&path);
        }
        let last = self.rows.len().saturating_sub(1);
        let end = if down {
            (self.cursor + 1).min(last)
        } else {
            self.cursor.saturating_sub(1)
        };
        if end != self.cursor {
            self.cursor = end;
            self.reset_preview();
        }
        let span: Vec<usize> = if end >= start {
            (start..=end).collect()
        } else {
            (end..=start).rev().collect()
        };
        let mut outcome = Outcome::Selection;
        for index in span {
            let Some(path) = self.rows.get(index).cloned() else {
                continue;
            };
            if self.chosen.contains(&path) {
                continue;
            }
            if self.order.len() >= MAX_SELECTED {
                outcome = Outcome::Full;
                break;
            }
            self.insert(path.clone());
            self.ranged.push(path);
        }
        self.anchor = Some(anchor);
        outcome
    }

    /// Flips every visible row. Hidden selections never change.
    fn invert(&mut self) -> Outcome {
        if self.rows.is_empty() {
            return Outcome::Nothing;
        }
        self.end_range();
        let (on, off): (Vec<String>, Vec<String>) = self
            .rows
            .iter()
            .cloned()
            .partition(|r| self.chosen.contains(r));
        for path in &on {
            self.remove(path);
        }
        let mut outcome = Outcome::Selection;
        for path in off {
            if self.order.len() >= MAX_SELECTED {
                outcome = Outcome::Full;
                break;
            }
            self.insert(path);
        }
        outcome
    }

    fn scroll(&mut self, down: bool) -> Outcome {
        let last = self.preview_lines.saturating_sub(1);
        let next = if down {
            self.preview.saturating_add(PREVIEW_STEP).min(last)
        } else {
            self.preview.saturating_sub(PREVIEW_STEP)
        };
        if next == self.preview {
            return Outcome::Nothing;
        }
        self.preview = next;
        Outcome::Preview
    }

    fn insert(&mut self, path: String) {
        if self.chosen.insert(path.clone()) {
            self.order.push(path);
        }
    }

    fn remove(&mut self, path: &str) {
        if self.chosen.remove(path) {
            self.order.retain(|p| p != path);
        }
    }

    fn end_range(&mut self) {
        self.anchor = None;
        self.ranged.clear();
    }

    fn reset_preview(&mut self) {
        self.preview = 0;
        self.preview_lines = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::super::tray::{Role, Tray};
    use super::*;

    const RS: [&str; 3] = [
        "crates/ui/src/lib.rs",
        "crates/app/src/lib.rs",
        "crates/ui/src/tray.rs",
    ];
    const MD: [&str; 3] = ["README.md", "docs/a.md", "docs/b.md"];

    #[test]
    fn selection_survives_filters_and_invert_touches_only_visible_rows() {
        let mut picker = Picker::new();
        picker.show(".rs", &RS);
        assert_eq!(picker.apply(Command::Toggle), Outcome::Selection);
        assert_eq!(picker.apply(Command::Toggle), Outcome::Selection);
        assert_eq!(picker.current(), Some(RS[2]));

        picker.show(".md", &MD);
        assert_eq!(
            (picker.filter(), picker.cursor(), picker.hidden()),
            (".md", 0, 2)
        );
        for _ in 0..3 {
            assert_eq!(picker.apply(Command::Toggle), Outcome::Selection);
        }
        assert_eq!(
            picker.summary().as_deref(),
            Some("5 selected, 2 hidden by the filter")
        );
        assert_eq!(picker.apply(Command::InvertVisible), Outcome::Selection);
        assert_eq!(picker.selection(), &RS[..2]);
        assert!(MD.iter().all(|p| !picker.is_selected(p)));

        let Outcome::Gather(paths) = picker.apply(Command::Gather) else {
            panic!("⌘↩ should gather the selection");
        };
        assert_eq!(paths, &RS[..2]);
        let mut tray = Tray::new();
        assert_eq!(tray.add_files(&paths, Role::Reference).added, 2);
        assert_eq!(tray.add_files(&paths, Role::Reference).present, 2);
        let added: Vec<_> = tray.files().iter().map(|f| f.path.as_str()).collect();
        assert_eq!(added, &RS[..2]);
    }

    #[test]
    fn shift_ranges_grow_and_shrink_around_the_anchor_and_keep_earlier_picks() {
        let mut picker = Picker::new();
        picker.show("", &["a", "b", "c", "d", "e", "f"]);
        let picked = |p: &Picker| p.selection().join(" ");
        for _ in 0..4 {
            picker.apply(Command::Down);
        }
        picker.apply(Command::Toggle);
        assert_eq!(picker.current(), Some("f"));
        picker.apply(Command::First);
        picker.apply(Command::Down);

        assert_eq!(picker.apply(Command::ExtendDown), Outcome::Selection);
        assert_eq!(picked(&picker), "e b c");
        picker.apply(Command::ExtendDown);
        picker.apply(Command::ExtendDown);
        assert_eq!(picker.cursor(), 4);
        assert_eq!(picked(&picker), "e b c d");

        picker.apply(Command::ExtendUp);
        picker.apply(Command::ExtendUp);
        assert_eq!(picked(&picker), "e b c");
        picker.apply(Command::ExtendUp);
        picker.apply(Command::ExtendUp);
        assert_eq!(picker.cursor(), 0);
        assert_eq!(picked(&picker), "e b a");

        // A plain move ends the gesture, so the next range starts at the new cursor.
        assert_eq!(picker.apply(Command::Last), Outcome::Moved);
        picker.apply(Command::ExtendUp);
        assert_eq!(picked(&picker), "e b a f");
    }

    #[test]
    fn a_new_filter_starts_a_fresh_range_from_the_cursor() {
        let tray = "crates/ui/src/tray.rs";
        let tests = "crates/ui/src/tray_tests.rs";
        let mut picker = Picker::new();
        picker.show("tray", &[tray, tests]);
        assert_eq!(picker.apply(Command::ExtendDown), Outcome::Selection);
        assert_eq!(picker.selection(), [tray, tests]);

        // The old anchor is still listed, but the range ends with the filter.
        picker.show("", &["a.rs", tray, "b.rs", "c.rs", tests, "d.rs"]);
        assert_eq!(picker.current(), Some(tests));
        assert_eq!(picker.apply(Command::ExtendDown), Outcome::Selection);
        assert_eq!(picker.selection(), [tray, tests, "d.rs"]);
        assert!(!picker.is_selected("b.rs") && !picker.is_selected("c.rs"));

        // When the cursor's row leaves, the next range starts at the new cursor, not the old anchor.
        let mut picker = Picker::new();
        picker.show("", &["a.rs", "b.rs", "c.rs", "d.rs"]);
        picker.apply(Command::Down);
        picker.apply(Command::ExtendDown);
        assert_eq!(picker.selection(), ["b.rs", "c.rs"]);
        picker.show("", &["a.rs", "b.rs", "d.rs"]);
        assert_eq!(picker.cursor(), 0);
        picker.apply(Command::ExtendDown);
        assert_eq!(picker.selection(), ["b.rs", "c.rs", "a.rs"]);
        assert!(!picker.is_selected("d.rs"));
    }

    #[test]
    fn the_same_rows_again_keep_the_range_so_it_can_shrink() {
        let mut picker = Picker::new();
        let rows = ["a.rs", "b.rs", "c.rs"];
        picker.show("", &rows);
        picker.apply(Command::ExtendDown);
        picker.apply(Command::ExtendDown);
        assert_eq!(picker.selection(), rows);
        picker.show("", &rows);
        assert_eq!(picker.apply(Command::ExtendUp), Outcome::Selection);
        assert_eq!(picker.selection(), ["a.rs", "b.rs"]);

        // Deselecting a chip ends the range, so the next ⇧ gesture starts at the cursor.
        assert!(picker.deselect("a.rs"));
        picker.apply(Command::ExtendDown);
        assert_eq!(picker.selection(), ["b.rs", "c.rs"]);
    }

    #[test]
    fn refreshes_keep_the_cursor_on_its_path_and_drop_unsafe_rows() {
        let mut picker = Picker::new();
        assert_eq!(picker.show("lib", &["a.rs", "b.rs", "c.rs"]), 0);
        picker.apply(Command::Down);
        let reordered = [
            "c.rs",
            "b.rs",
            "a.rs",
            "../x.rs",
            "b.rs",
            ".git/config",
            "/abs",
        ];
        assert_eq!(picker.show("lib", &reordered), 4);
        assert_eq!(picker.current(), Some("b.rs"));
        assert_eq!(picker.rows(), ["c.rs", "b.rs", "a.rs"]);
        assert_eq!(
            picker.apply(Command::Gather),
            Outcome::Gather(vec!["b.rs".into()])
        );
        assert_eq!(picker.toggle_path("../x.rs"), Outcome::Nothing);
        assert_eq!(picker.toggle_path("a.rs"), Outcome::Selection);

        picker.show("none", &[] as &[&str]);
        assert_eq!(picker.current(), None);
        assert_eq!(picker.apply(Command::Toggle), Outcome::Nothing);
        assert_eq!(picker.apply(Command::InvertVisible), Outcome::Nothing);
        assert_eq!(picker.toggle_path("a.rs"), Outcome::Selection);
        assert_eq!(picker.apply(Command::Gather), Outcome::Nothing);

        let many: Vec<String> = (0..MAX_ROWS + 5).map(|i| format!("src/{i}.rs")).collect();
        assert_eq!(picker.show(&"f".repeat(400), &many), 5);
        assert_eq!(picker.rows().len(), MAX_ROWS);
        assert_eq!(picker.filter().len(), MAX_FILTER_BYTES);
    }

    #[test]
    fn preview_scrolls_without_moving_the_cursor_and_resets_on_a_new_row() {
        let mut picker = Picker::new();
        picker.show("", &["a.rs", "b.rs"]);
        assert_eq!(picker.apply(Command::PreviewDown), Outcome::Nothing);
        picker.set_preview_lines(10);
        assert_eq!(picker.apply(Command::PreviewDown), Outcome::Preview);
        assert_eq!((picker.cursor(), picker.preview_offset()), (0, 3));
        for _ in 0..5 {
            picker.apply(Command::PreviewDown);
        }
        assert_eq!(picker.preview_offset(), 9);
        assert_eq!(picker.apply(Command::PreviewUp), Outcome::Preview);
        assert_eq!(picker.preview_offset(), 6);
        picker.set_preview_lines(4);
        assert_eq!(picker.preview_offset(), 3);
        assert_eq!(picker.apply(Command::Down), Outcome::Moved);
        assert_eq!(picker.preview_offset(), 0);
        assert_eq!(picker.apply(Command::PreviewDown), Outcome::Nothing);
    }

    #[test]
    fn the_selection_stops_at_the_tray_limit() {
        let rows: Vec<String> = (0..MAX_SELECTED + 10)
            .map(|i| format!("src/{i:04}.rs"))
            .collect();
        let mut picker = Picker::new();
        picker.show("", &rows);
        assert_eq!(picker.apply(Command::InvertVisible), Outcome::Full);
        assert_eq!(picker.selection().len(), MAX_SELECTED);
        picker.apply(Command::Last);
        assert_eq!(picker.apply(Command::Toggle), Outcome::Full);
        assert!(picker.deselect("src/0000.rs"));
        assert!(!picker.deselect("src/0000.rs"));
        assert_eq!(picker.apply(Command::Toggle), Outcome::Selection);
        assert_eq!(picker.selection().last(), rows.last());
        assert_eq!(picker.apply(Command::Clear), Outcome::Selection);
        assert!(picker.selection().is_empty() && picker.summary().is_none());
        assert_eq!(picker.apply(Command::Clear), Outcome::Nothing);
    }

    #[test]
    fn default_keys_are_unique_and_cover_every_gesture() {
        let mut seen = BTreeSet::new();
        assert!(DEFAULT_KEYS.iter().all(|(key, _)| seen.insert(*key)));
        assert_eq!(command_for("cmd-enter"), Some(Command::Gather));
        assert_eq!(command_for("space"), Some(Command::Toggle));
        for focus in ["tab", "shift-tab"] {
            assert_eq!(command_for(focus), None, "{focus} only moves focus");
        }
        assert_eq!(command_for("shift-down"), Some(Command::ExtendDown));
        assert_eq!(command_for("cmd-i"), Some(Command::InvertVisible));
        assert_eq!(command_for("alt-up"), Some(Command::PreviewUp));
        assert_eq!(command_for("x"), None);
    }
}
