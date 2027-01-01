//! Committed sources share the conversation's working surface. Search requests are coalesced
//! while a lookup is in flight. Only explicit reference and checklist actions can edit a
//! draft here. Neither can submit it.

#[path = "checklist.rs"]
mod checklist;

use super::*;
use crate::controls::*;
use crate::workspace::{
    move_cursor,
    reader::{tokens, visible},
};
use gpui::{
    Div, Entity, FontWeight, KeyDownEvent, ListHorizontalSizingBehavior, Role as Aria,
    ScrollStrategy, StyledText, div, px, rgb, uniform_list,
};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode, Selection};
use studio_model::{Found, Lookup, MAX_FILTER_BYTES, MAX_FOUND_PATHS, MAX_SOURCE_BYTES, is_path};
use studio_wire::CapabilityState;

const INVALID: &str = "The host returned an invalid file result.";
const SELECTED: u32 = 0xffefb6;

#[derive(Clone, PartialEq, Eq)]
struct Pin {
    task: Key,
    revision: Option<u64>,
    repo: String,
    base: String,
    epoch: String,
}

impl Pin {
    fn current(key: &Key, draft: &Draft, model: &Model) -> Option<Self> {
        if !model.is_live()
            || model.door() != Some(Door::Person)
            || model.capability("repo.read") != CapabilityState::Proven
        {
            return None;
        }
        let (repo, base) = draft.target.as_ref()?;
        let row = model.repo(repo)?;
        if !row.ready || &row.base != base {
            return None;
        }
        if let Some(id) = key
            && !draft.bound_to(model.task(id)?)
        {
            return None;
        }
        Some(Self {
            task: key.clone(),
            revision: draft.revision,
            repo: repo.clone(),
            base: base.clone(),
            epoch: model.resume()?.epoch.clone(),
        })
    }

    fn list(&self, filter: &str) -> Lookup {
        Lookup::Files {
            repo: self.repo.clone(),
            base: self.base.clone(),
            filter: filter.into(),
        }
    }

    fn read(&self, path: &str) -> Lookup {
        Lookup::Text {
            repo: self.repo.clone(),
            base: self.base.clone(),
            path: path.into(),
        }
    }
}

fn safe_path(path: &str) -> bool {
    is_path(path)
        && !path
            .split('/')
            .any(|part| part.starts_with('.') || part.trim() != part)
}

pub(super) fn incomplete_scope(task: &Task) -> bool {
    task.phase == Phase::Failed && task.problem.as_deref() == Some("reference_incomplete")
}

pub(super) const EDIT_SCOPE: &str =
    "Reference every file changed earlier, or remove all references to use all approved files.";

/// The host knows which files changed. A subset of the failed paths cannot
/// cover them, even with new wording, line numbers or a different model.
pub(super) fn needs_scope_edit(task: &Task, draft: &Draft) -> bool {
    if !incomplete_scope(task) {
        return false;
    }
    if draft.follow_up || draft.text == task.text {
        return true;
    }
    if !draft.text.contains("[Source ") {
        return source_marker(&draft.text);
    }
    let mut added = false;
    let complete = preview_references(&draft.text, |path| {
        added |= !task.text.contains(&format!("[Source {path}:"));
    });
    complete.is_none() || !added
}

fn reference_repo(repo: &str) -> bool {
    repo.starts_with(|c: char| c.is_ascii_alphanumeric())
        && repo
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

fn reference_hex(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Match REMNANT in host/src/context.ts only in prose outside complete tokens.
fn source_marker(text: &str) -> bool {
    // JavaScript \s includes the BOM and excludes NEXT LINE.
    let space = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    text.split("[Source").skip(1).any(|s| s.starts_with(space))
        || text.split('·').skip(1).any(|s| {
            s.trim_start_matches(space)
                .split_once('@')
                .is_some_and(|(repo, base)| {
                    reference_repo(repo) && base.get(..40).is_some_and(reference_hex)
                })
        })
}

/// Only abbreviate complete source tokens. An incomplete edit leaves the entire
/// request literal. The host still owns validation and permissions.
pub(super) fn compact_references(text: &str) -> Option<String> {
    preview_references(text, |_| {})
}

fn preview_references(text: &str, mut visit: impl FnMut(&str)) -> Option<String> {
    const OPEN: &str = "[Source ";
    let mut rest = text;
    let mut out = String::new();
    while let Some((before, token)) = rest.split_once(OPEN) {
        // The host replaces each complete reference with a line break.
        if before.ends_with("[Source") || source_marker(before) {
            return None;
        }
        let (path, tail) = token.split_once(':')?;
        let (line, tail) = tail.split_once(" · ")?;
        let (repo, tail) = tail.split_once('@')?;
        let (base, after) = tail.split_once(']')?;
        if path.contains(OPEN)
            || !safe_path(path)
            || line.starts_with('0')
            || !line.bytes().all(|b| b.is_ascii_digit())
            || line.parse::<u64>().ok()? > 9_007_199_254_740_991
            || !reference_repo(repo)
            || !matches!(base.len(), 40 | 64)
            || !reference_hex(base)
        {
            return None;
        }
        visit(path);
        out.push_str(before);
        out.push_str(&format!("[{path}:{line} · {repo}@{}…]", &base[..8]));
        rest = after;
    }
    if out.is_empty() || source_marker(rest) {
        return None;
    }
    out.push_str(rest);
    Some(out)
}

/// Keep location parsing on the client. The host still resolves an actual listed path.
fn location(text: &str) -> (&str, Option<&str>) {
    match text.rsplit_once(':') {
        Some((path, line))
            if !path.is_empty() && !line.is_empty() && line.bytes().all(|c| c.is_ascii_digit()) =>
        {
            (path, Some(line))
        }
        _ => (text, None),
    }
}

fn valid_filter(text: &str) -> bool {
    text.len() <= MAX_FILTER_BYTES && !text.chars().any(char::is_control)
}

struct Listing {
    filter: String,
    paths: Vec<String>,
    folded_paths: Vec<String>,
    more: bool,
}

impl Listing {
    fn checked(filter: String, paths: Vec<String>, more: bool) -> Option<Self> {
        if !valid_filter(&filter) || paths.len() > MAX_FOUND_PATHS || (more && paths.is_empty()) {
            return None;
        }
        let mut unique = std::collections::HashSet::new();
        let folded = filter.to_lowercase();
        let mut folded_paths = Vec::with_capacity(paths.len());
        for path in &paths {
            if !safe_path(path) || !unique.insert(path) {
                return None;
            }
            let name = path.to_lowercase();
            // The host uses NFC. A decomposed query can legitimately return a composed path.
            if filter.is_ascii() && !name.contains(&folded) {
                return None;
            }
            folded_paths.push(name);
        }
        Some(Self {
            filter: folded,
            paths,
            folded_paths,
            more,
        })
    }

    // Narrow a complete result locally. A truncated result is valid only for its exact filter.
    fn matching(&self, filter: &str) -> Option<Vec<usize>> {
        let folded = filter.to_lowercase();
        let exact = folded == self.filter;
        if !exact && (self.more || !filter.is_ascii() || !folded.contains(&self.filter)) {
            return None;
        }
        let mut rows: Vec<_> = (0..self.paths.len())
            .filter(|&i| exact || self.folded_paths[i].contains(&folded))
            .collect();
        if !folded.is_empty() {
            rows.sort_by_key(|&i| {
                let path = self.folded_paths[i].as_str();
                let name = path.rsplit('/').next().unwrap_or_default();
                (path != folded, name != folded, !name.starts_with(&folded))
            });
        }
        Some(rows)
    }
}

struct Source {
    path: String,
    doc: Diff,
    empty: bool,
    cursor: usize,
    scroll: UniformListScrollHandle,
    jumping: bool,
    finding: bool,
    hits: Vec<usize>,
    checklist: Option<checklist::Choices>,
}

impl Source {
    fn new(path: String, text: String) -> Option<Self> {
        if !safe_path(&path) || text.len() > MAX_SOURCE_BYTES || text.contains('\0') {
            return None;
        }
        Some(Self {
            checklist: checklist::Choices::parse(&path, &text),
            path,
            empty: text.is_empty(),
            doc: Diff::source(text),
            cursor: 0,
            scroll: UniformListScrollHandle::new(),
            jumping: false,
            finding: false,
            hits: Vec::new(),
        })
    }

    fn in_checklist(&self) -> bool {
        self.checklist.as_ref().is_some_and(|c| c.open)
    }

    fn line(&self) -> Option<usize> {
        (self.cursor < self.doc.len()).then(|| self.doc.logical(self.cursor).0 + 1)
    }

    fn find(&mut self, backwards: bool, include_current: bool) {
        if self.hits.is_empty() {
            return;
        }
        let count = self.hits.len();
        let index = if backwards {
            (self.hits.partition_point(|row| *row < self.cursor) + count - 1) % count
        } else {
            self.hits.partition_point(|row| {
                *row < self.cursor || (!include_current && *row == self.cursor)
            }) % count
        };
        self.cursor = self.hits[index];
        self.scroll
            .scroll_to_item_strict(self.cursor, ScrollStrategy::Center);
    }

    fn go_to(&mut self, input: &str) -> bool {
        let row = input
            .trim()
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .and_then(|line| self.doc.row_of(line));
        let Some(row) = row else { return false };
        self.cursor = row;
        self.scroll
            .scroll_to_item_strict(row, ScrollStrategy::Center);
        self.jumping = false;
        true
    }

    fn reference(&self, pin: &Pin) -> Option<String> {
        Some(format!(
            " [Source {}:{} · {}@{}] ",
            self.path,
            self.line()?,
            pin.repo,
            pin.base
        ))
    }
}

pub(super) struct Browser<T> {
    pin: Pin,
    input: Entity<Composer>,
    jump: Entity<Composer>,
    find: Entity<Composer>,
    results_focus: FocusHandle,
    source_focus: FocusHandle,
    scroll: UniformListScrollHandle,
    listing: Option<Listing>,
    rows: Vec<usize>,
    cursor: usize,
    pending: Option<(T, Lookup)>,
    open_when_ready: Option<editor::Token>,
    source: Option<Source>,
    mention: Option<prompts::Completion>,
    error: Option<String>,
}

impl<T> Browser<T> {
    fn path(&self, index: usize) -> Option<&str> {
        self.listing
            .as_ref()?
            .paths
            .get(*self.rows.get(index)?)
            .map(String::as_str)
    }

    fn owns_focus(&self, w: &Window, cx: &App) -> bool {
        self.input.focus_handle(cx).is_focused(w)
            || self.jump.focus_handle(cx).is_focused(w)
            || self.find.focus_handle(cx).is_focused(w)
            || self.source_focus.is_focused(w)
            || self.results_focus.is_focused(w)
    }
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn can_show_files(&self, model: &Model) -> bool {
        self.recording.is_none()
            && !self.here.draft.oversized()
            && Pin::current(&self.key, &self.here.draft, model).is_some()
    }

    pub(super) fn files_marked(&self, cx: &App) -> bool {
        self.files.as_ref().is_some_and(|b| {
            b.input.read(cx).is_composing()
                || b.jump.read(cx).is_composing()
                || b.find.read(cx).is_composing()
        })
    }

    fn file_field(
        mode: Mode,
        placeholder: &'static str,
        window: &mut Window,
        cx: &mut Cx<P>,
    ) -> Entity<Composer> {
        let field = cx.new(|cx| Composer::new(Buffer::default(), mode, placeholder, cx));
        cx.subscribe_in(
            &field,
            window,
            move |p, field, event: &ComposerEvent, w, cx| {
                let Some(b) = &p.files else { return };
                if field != &b.input && field != &b.jump && field != &b.find {
                    return;
                }
                let text = field.read(cx);
                if text.is_composing() {
                    return;
                }
                match event {
                    ComposerEvent::Changed(token)
                        if field == &b.find && *token == text.edit_token() =>
                    {
                        let query = text.text();
                        if let Some(src) = p
                            .files
                            .as_mut()
                            .and_then(|b| b.source.as_mut())
                            .filter(|s| s.finding)
                        {
                            src.hits = src.doc.matching_rows(query);
                            src.find(false, true);
                            cx.notify();
                        }
                    }
                    ComposerEvent::Changed(token)
                        if *token == text.edit_token() && field == &b.input =>
                    {
                        if let Some(b) = &mut p.files {
                            b.open_when_ready = None;
                            // A late text result cannot take over a newly filtered list.
                            b.pending.take_if(|(_, q)| matches!(q, Lookup::Text { .. }));
                        }
                        p.query_files(cx);
                    }
                    ComposerEvent::SubmitRequested(token)
                        if *token == text.edit_token() && field.focus_handle(cx).is_focused(w) =>
                    {
                        if field == &b.find {
                            p.next_result(false, cx);
                        } else if field == &b.jump {
                            p.go_to_line(w, cx);
                        } else if let Some(path) = b.path(b.cursor).map(str::to_owned) {
                            p.read_file(path, w, cx);
                        } else if let Some(b) = &mut p.files
                            && matches!(b.pending.as_ref(), Some((_, Lookup::Files { .. })))
                        {
                            b.open_when_ready = Some(token.clone());
                        }
                    }
                    ComposerEvent::Rejected(error) => {
                        if let Some(b) = &mut p.files {
                            b.error = Some(error.to_string());
                        }
                        cx.notify();
                    }
                    _ => {}
                }
            },
        )
        .detach();
        field
    }

    pub(super) fn mention_file(
        &mut self,
        query: &str,
        completion: prompts::Completion,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        self.show_files(w, cx);
        if let Some(b) = &mut self.files {
            b.mention = Some(completion);
            if !query.is_empty() {
                b.input.update(cx, |input, cx| {
                    let _ = input.load_draft(
                        query,
                        Selection::caret(query.encode_utf16().count()),
                        w,
                        cx,
                    );
                });
            }
        }
    }

    pub(super) fn show_files(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.sheet.is_some()
            || self.editor.marked(cx)
            || self.files_marked(cx)
            || self.recording.is_some()
            || self.here.draft.oversized()
        {
            return;
        }
        let Some(pin) = Pin::current(&self.key, &self.here.draft, self.port.borrow().model())
        else {
            return;
        };
        self.workspace.clear_request();
        self.workspace.cancel_loading_apps();
        if let Some(b) = &mut self.files
            && b.pin == pin
        {
            b.source = None;
            b.mention = None;
            b.error = None;
            b.open_when_ready = None;
            b.pending.take_if(|(_, q)| matches!(q, Lookup::Text { .. }));
            w.focus(&b.input.focus_handle(cx), cx);
            self.query_files(cx);
            return;
        }
        let input = Self::file_field(Mode::FileSearch, "File name, folder or path:line", w, cx);
        let jump = Self::file_field(Mode::LineNumber, "Line number", w, cx);
        w.focus(&input.focus_handle(cx), cx);
        self.files = Some(Browser {
            pin,
            input,
            jump,
            find: Self::file_field(Mode::FindFile, "Find in file", w, cx),
            results_focus: cx.focus_handle().tab_stop(true),
            source_focus: cx.focus_handle().tab_stop(true),
            scroll: UniformListScrollHandle::new(),
            listing: None,
            rows: Vec::new(),
            cursor: 0,
            pending: None,
            open_when_ready: None,
            source: None,
            mention: None,
            error: None,
        });
        self.query_files(cx);
    }

    /// The caller holds a model borrow. Invalidate the capture now, then stop
    /// the helper after that borrow ends (check_context or found).
    pub(super) fn check_files(&mut self, model: &Model, w: &mut Window, cx: &mut Cx<P>) -> bool {
        if let Some(b) = &self.files
            && Pin::current(&self.key, &self.here.draft, model).as_ref() != Some(&b.pin)
        {
            if b.owns_focus(w, cx) && self.sheet.is_none() {
                self.editor.focus(w, cx);
            }
            self.files = None;
            self.working.browse.clear();
            if let Some(recording) = &mut self.recording {
                recording.moved = true;
            }
            self.here.message =
                Some("File view closed because the connection or revision changed.".into());
            cx.notify();
            return true;
        }
        false
    }

    pub(super) fn leave_files(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        if self.files.is_none() {
            return false;
        }
        if self.files_marked(cx) || self.editor.marked(cx) {
            return true;
        }
        self.interrupt();
        if let Some(b) = &mut self.files
            && let Some(c) = b.source.as_mut().and_then(|src| src.checklist.as_mut())
            && c.open
        {
            c.open = false;
            b.error = None;
            w.focus(&b.source_focus, cx);
            cx.notify();
            return true;
        }
        self.files = None;
        self.working.browse.clear();
        self.editor.focus(w, cx);
        cx.notify();
        true
    }

    /// Whether the file list or an open file holds focus.
    pub(super) fn files_focused(&self, w: &Window, cx: &App) -> bool {
        self.files.as_ref().is_some_and(|b| b.owns_focus(w, cx))
    }

    /// The filter of the file list, the paths it shows, its cursor and whether the listing was
    /// cut short. `None` while a file is open.
    fn listed(&self, cx: &App) -> Option<(String, Vec<String>, usize, bool)> {
        let b = self.files.as_ref()?;
        if b.source.is_some() {
            return None;
        }
        let (filter, _) = location(b.input.read(cx).text());
        let paths = (0..b.rows.len())
            .filter_map(|i| b.path(i).map(str::to_owned))
            .collect();
        let more = b.listing.as_ref().is_some_and(|l| l.more);
        Some((filter.to_owned(), paths, b.cursor, more))
    }

    /// Multi-select in the file list that ⌘P and `@` open. Space on the list toggles the cursor
    /// row and moves down. ⇧↑ and ⇧↓ select a range from the list or its search field, ⌘I
    /// inverts the visible rows and ⌘↩ adds the selection to the Tray in order, or the folder
    /// that the filter names. The selection survives a new filter. Return still opens one file,
    /// and a reference is still inserted from the open file. Keys count only while the list or
    /// its search field has focus. Tab and ⇧Tab are never taken here. They always move focus,
    /// so a keyboard or screen reader user reaches the list, the Tray buttons and every other
    /// control in order, and moving focus never changes the selection.
    pub(super) fn files_multi_key(
        &mut self,
        e: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) -> bool {
        use working_set::picker::Command as Pick;
        let Some(b) = &self.files else { return false };
        let list = b.results_focus.is_focused(w);
        if b.source.is_some()
            || b.pending.is_some()
            || !(list || b.input.focus_handle(cx).is_focused(w))
            || self.editor.marked(cx)
            || self.files_marked(cx)
        {
            return false;
        }
        let name = working_set::view::chord_name(&e.keystroke, cx.platform_info().is_mac());
        // Space types in the search field, so it toggles only on the list.
        let command = match name.as_str() {
            "space" if list => Pick::Toggle,
            "shift-up" => Pick::ExtendUp,
            "shift-down" => Pick::ExtendDown,
            "cmd-i" => Pick::InvertVisible,
            "cmd-enter" => Pick::Gather,
            _ => return false,
        };
        let Some((_, paths, _, _)) = self.listed(cx) else {
            return false;
        };
        // A filter that lists nothing still hides a selection, and ⌘↩ adds it.
        let hidden = command == Pick::Gather && !self.working.browse.selection().is_empty();
        if paths.is_empty() && !hidden {
            return false;
        }
        if e.is_held && !matches!(command, Pick::ExtendUp | Pick::ExtendDown) {
            return true;
        }
        self.files_pick(command, w, cx);
        true
    }

    /// Applies one selection gesture to the file list and keeps its cursor where the picker's is.
    fn files_pick(
        &mut self,
        command: working_set::picker::Command,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        use working_set::picker::{Command as Pick, Outcome};
        let Some((filter, paths, cursor, more)) = self.listed(cx) else {
            return;
        };
        let folder = command == Pick::Gather
            && self.working.browse.selection().is_empty()
            && filter.ends_with('/')
            && filter.len() > 1;
        let picker = &mut self.working.browse;
        picker.show(&filter, &paths);
        working_set::view::align(picker, cursor);
        let outcome = picker.apply(command);
        let at = picker.cursor();
        if let Some(b) = &mut self.files
            && at < b.rows.len()
        {
            b.cursor = at;
            b.scroll.scroll_to_item(at, ScrollStrategy::Nearest);
        }
        match outcome {
            Outcome::Gather(_) if folder => {
                self.files_gather(&[], Some((filter.as_str(), paths.as_slice(), more)), w, cx);
            }
            Outcome::Gather(chosen) => self.files_gather(&chosen, None, w, cx),
            Outcome::Full => {
                if let Some(b) = &mut self.files {
                    b.error =
                        Some("The Tray holds 256 files, so the selection stops there.".into());
                }
            }
            _ => {}
        }
        cx.notify();
    }

    /// Adds the chosen files, or the listed folder, to the Tray as references. An `@query` that
    /// opened the list leaves the draft, because the Tray now carries those files. Nothing is
    /// sent, and the draft keeps every other word.
    fn files_gather(
        &mut self,
        paths: &[String],
        folder: Option<(&str, &[String], bool)>,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let (added, message) = self.working_add_paths(paths, folder);
        if added == 0 {
            if let Some(b) = &mut self.files {
                b.error = Some(message);
            }
            cx.notify();
            return;
        }
        let mention = self.files.as_mut().and_then(|b| b.mention.take());
        self.leave_files(w, cx);
        if let Some(mention) = mention
            && mention.replace(&self.editor, "", w, cx)
        {
            self.changed(cx);
        }
        self.here.message = Some(message);
        cx.notify();
    }

    /// Opens the Tray's picker with this list's filter and selection, for longer picking beside
    /// a preview. The list closes and its `@query` moves with it.
    pub(super) fn files_to_tray(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let Some((filter, paths, cursor, _)) = self.listed(cx) else {
            return;
        };
        let mention = self.files.as_mut().and_then(|b| b.mention.take());
        let mut picker = std::mem::take(&mut self.working.browse);
        picker.show(&filter, &paths);
        working_set::view::align(&mut picker, cursor);
        self.leave_files(w, cx);
        self.working_from_browser(&filter, picker, mention, w, cx);
    }

    fn query_files(&mut self, cx: &mut Cx<P>) {
        let Some(b) = &mut self.files else { return };
        if Pin::current(&self.key, &self.here.draft, self.port.borrow().model()).as_ref()
            != Some(&b.pin)
        {
            return;
        }
        if b.source.is_some() {
            return;
        }
        let input = b.input.read(cx).text();
        let (filter, _) = location(input);
        b.error = None;
        b.cursor = 0;
        b.rows.clear();
        b.scroll.scroll_to_item(0, ScrollStrategy::Top);
        if !valid_filter(input) {
            b.error = Some("Use a single line up to 160 bytes.".into());
        } else if let Some(rows) = b.listing.as_ref().and_then(|list| list.matching(filter)) {
            b.pending = None;
            b.rows = rows;
        } else if b.pending.is_none() {
            let query = b.pin.list(filter);
            match self.port.borrow_mut().lookup(query.clone()) {
                Ok(ticket) => b.pending = Some((ticket, query)),
                Err(message) => b.error = Some(message),
            }
        }
        // What the filter hides is counted for the new rows at once, not at the next key.
        if !self.working.browse.selection().is_empty()
            && let Some((filter, paths, cursor, _)) = self.listed(cx)
        {
            self.working.browse.show(&filter, &paths);
            working_set::view::align(&mut self.working.browse, cursor);
        }
        cx.notify();
    }

    /// Opens the file browser filtered to one committed path, and the file itself once it is
    /// listed. A Surface uses this through `studio.openFile`, with the same checks as a person.
    pub(super) fn open_path(&mut self, path: &str, w: &mut Window, cx: &mut Cx<P>) {
        self.open_path_at(path, None, w, cx);
    }

    /// The repository and base that the person's file reads use now. The Working Set reads
    /// Tray files and previews only through these, so a read never crosses to another revision.
    pub(super) fn reading_pin(&self) -> Option<(String, String)> {
        let pin = Pin::current(&self.key, &self.here.draft, self.port.borrow().model())?;
        Some((pin.repo, pin.base))
    }

    /// The open file and the one-based line of its cursor, for the jumplist.
    pub(super) fn source_place(&self) -> Option<(String, Option<usize>)> {
        let src = self
            .files
            .as_ref()?
            .source
            .as_ref()
            .filter(|s| !s.in_checklist())?;
        Some((src.path.clone(), src.line()))
    }

    /// Opens a committed path at a one-based line, the way Go and the jumplist return to a place.
    pub(super) fn open_path_at(
        &mut self,
        path: &str,
        line: Option<u32>,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        self.show_files(w, cx);
        let Some(b) = &self.files else { return };
        let input = b.input.clone();
        let wanted = match line {
            Some(line) if line > 0 => format!("{path}:{line}"),
            _ => path.to_owned(),
        };
        input.update(cx, |input, cx| {
            let _ = input.load_draft(
                &wanted,
                Selection::caret(wanted.encode_utf16().count()),
                w,
                cx,
            );
        });
        self.query_files(cx);
        let listed = self.files.as_ref().is_some_and(|b| {
            b.pending.is_none() && (0..b.rows.len()).any(|i| b.path(i) == Some(path))
        });
        if listed {
            self.read_file(path.to_owned(), w, cx);
        }
    }

    fn read_file(&mut self, path: String, w: &mut Window, cx: &mut Cx<P>) {
        if self.editor.marked(cx) || self.files_marked(cx) || self.sheet.is_some() {
            return;
        }
        let Some(b) = &mut self.files else { return };
        if b.pending.is_some()
            || b.source.is_some()
            || !b
                .rows
                .iter()
                .enumerate()
                .any(|(i, _)| b.path(i) == Some(path.as_str()))
        {
            return;
        }
        if Pin::current(&self.key, &self.here.draft, self.port.borrow().model()).as_ref()
            != Some(&b.pin)
        {
            return;
        }
        let query = b.pin.read(&path);
        b.error = None;
        match self.port.borrow_mut().lookup(query.clone()) {
            Ok(ticket) => {
                b.pending = Some((ticket, query));
                w.focus(&b.results_focus, cx);
            }
            Err(message) => b.error = Some(message),
        }
        if b.pending.is_some() {
            self.interrupt();
        }
        cx.notify();
    }

    pub(super) fn found(
        &mut self,
        ticket: P::Ticket,
        result: Result<Found, String>,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let port = self.port.clone();
        let closed = self.check_files(port.borrow().model(), w, cx);
        if closed {
            self.stop_recording();
            return;
        }
        let Some(b) = &mut self.files else { return };
        let Some((_, query)) = b.pending.take_if(|(t, _)| *t == ticket) else {
            return;
        };
        if let Lookup::Files { filter, .. } = &query
            && filter != location(b.input.read(cx).text()).0
        {
            self.query_files(cx);
            return;
        }
        match (query, result) {
            (Lookup::Files { filter, .. }, Ok(Found::Files { paths, more })) => {
                if let Some(list) = Listing::checked(filter, paths, more) {
                    let open = b.open_when_ready.take();
                    b.listing = Some(list);
                    self.query_files(cx);
                    // Quick-open also works if Enter beats the first rows. A keystroke, focus
                    // change or navigation while waiting cancels the deferred selection.
                    if let Some(open) = open
                        && let Some(b) = &self.files
                        && b.input.focus_handle(cx).is_focused(w)
                        && b.input.read(cx).edit_token() == open
                        && let Some(path) = b.path(b.cursor).map(str::to_owned)
                    {
                        self.read_file(path, w, cx);
                    }
                } else {
                    b.error = Some(INVALID.into());
                }
            }
            (
                Lookup::Text { path, .. },
                Ok(Found::Text {
                    path: returned,
                    text,
                }),
            ) if path == returned => {
                if let Some(mut source) = Source::new(path, text) {
                    if let (_, Some(line)) = location(b.input.read(cx).text())
                        && !source.go_to(line)
                    {
                        b.error =
                            Some("That line is outside this file. Showing the first line.".into());
                    }
                    if b.owns_focus(w, cx) && self.sheet.is_none() {
                        w.focus(&b.source_focus, cx);
                    }
                    b.source = Some(source);
                    self.interrupt();
                } else {
                    b.error = Some(INVALID.into());
                }
            }
            (_, Err(message)) => b.error = Some(message),
            _ => b.error = Some(INVALID.into()),
        }
        cx.notify();
    }

    pub(super) fn source_path(&self) -> Option<&str> {
        self.files
            .as_ref()?
            .source
            .as_ref()
            .filter(|s| !s.in_checklist())
            .map(|s| s.path.as_str())
    }

    pub(super) fn copy_path(&self, line: bool, cx: &mut App) {
        let Some(src) = self.files.as_ref().and_then(|b| b.source.as_ref()) else {
            return;
        };
        let mut text = src.path.clone();
        if line && let Some(n) = src.line() {
            text.push_str(&format!(":{n}"));
        }
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
    }

    fn next_result(&mut self, backwards: bool, cx: &mut Cx<P>) {
        if let Some(src) = self
            .files
            .as_mut()
            .and_then(|b| b.source.as_mut())
            .filter(|s| s.finding)
        {
            src.find(backwards, false);
            cx.notify();
        }
    }

    pub(super) fn find_file(&mut self, show: bool, w: &mut Window, cx: &mut Cx<P>) {
        if self.files_marked(cx) || self.editor.marked(cx) {
            return;
        }
        let Some(b) = &mut self.files else { return };
        let Some(src) = &mut b.source else { return };
        src.finding = show;
        src.jumping = false;
        b.error = None;
        if show {
            src.hits = src.doc.matching_rows(b.find.read(cx).text());
            src.find(false, true);
            w.focus(&b.find.focus_handle(cx), cx);
        } else {
            w.focus(&b.source_focus, cx);
        }
        cx.notify();
    }

    pub(super) fn jump_box(&mut self, show: bool, w: &mut Window, cx: &mut Cx<P>) {
        if self.files_marked(cx) || self.editor.marked(cx) {
            return;
        }
        let Some(b) = &mut self.files else { return };
        let Some(source) = &mut b.source else { return };
        b.error = None;
        source.finding = false;
        source.jumping = show;
        if show {
            b.jump.update(cx, |field, cx| {
                let _ = field.load_draft("", Selection::default(), w, cx);
            });
            w.focus(&b.jump.focus_handle(cx), cx);
        } else {
            w.focus(&b.source_focus, cx);
        }
        self.interrupt();
        cx.notify();
    }

    fn go_to_line(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let Some(b) = &mut self.files else { return };
        let Some(source) = &mut b.source else { return };
        if !source.jumping || b.jump.read(cx).is_composing() {
            return;
        }
        if source.go_to(b.jump.read(cx).text()) {
            b.error = None;
            w.focus(&b.source_focus, cx);
        } else {
            b.error = Some("Enter a line number in this file.".into());
        }
        cx.notify();
    }

    fn insert_source(
        &mut self,
        pin: &Pin,
        expected: &str,
        token: editor::Token,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        if self.editor.marked(cx)
            || self.files_marked(cx)
            || self.sheet.is_some()
            || self.recording.is_some()
            || self.here.draft.oversized()
            || self.here.draft.follow_up
            || !self.here.draft.selection.is_empty()
            || self.editor.text(cx).len().saturating_add(expected.len()) > MAX_TEXT_BYTES
            || Pin::current(&self.key, &self.here.draft, self.port.borrow().model()).as_ref()
                != Some(pin)
        {
            return;
        }
        let Some(b) = &self.files else { return };
        if &b.pin != pin
            || b.source.as_ref().and_then(|s| s.reference(pin)).as_deref() != Some(expected)
        {
            return;
        }
        let inserted = if let Some(mention) = &b.mention {
            mention.replace(&self.editor, expected.trim_start(), w, cx)
        } else {
            self.editor.insert(token, expected, w, cx)
        };
        if inserted {
            self.leave_files(w, cx);
            self.changed(cx);
        } else if let Some(b) = &mut self.files {
            b.error = Some("The draft changed. Check its insertion point and try again.".into());
            cx.notify();
        }
    }

    pub(super) fn files_key(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) -> bool {
        let Some(b) = &mut self.files else {
            return false;
        };
        let key = e.keystroke.key.as_str();
        let m = e.keystroke.modifiers;
        if !e.is_held && ((key == "escape" && !m.modified()) || (key == "[" && m.secondary(cx))) {
            if b.source.as_ref().is_some_and(|s| s.finding) {
                self.find_file(false, w, cx);
            } else if b.source.as_ref().is_some_and(|s| s.jumping) {
                self.jump_box(false, w, cx);
            } else {
                self.leave_files(w, cx);
            }
            return true;
        }
        if b.source.as_ref().is_some_and(Source::in_checklist) {
            return b.checklist_key(e, w);
        }
        if let Some(src) = &b.source
            && m.secondary(cx)
            && !e.is_held
        {
            match (key, m.shift, m.alt) {
                ("f", false, false) => self.find_file(true, w, cx),
                ("g", backwards, false) if src.finding => self.next_result(backwards, cx),
                ("g", false, false) => self.jump_box(true, w, cx),
                ("c", true, false) => self.copy_path(false, cx),
                ("c", false, true) => self.copy_path(true, cx),
                _ => return false,
            }
            return true;
        }
        if m.modified() {
            return false;
        }
        if let Some(s) = &mut b.source {
            if !b.source_focus.is_focused(w) {
                return false;
            }
            if let Some(row) = move_cursor(key, s.cursor, s.doc.len()) {
                s.cursor = row;
                s.scroll.scroll_to_item(row, ScrollStrategy::Nearest);
                return true;
            }
        } else if b.results_focus.is_focused(w) || b.input.focus_handle(cx).is_focused(w) {
            if key == "enter" && !e.is_held && b.results_focus.is_focused(w) {
                if let Some(path) = b.path(b.cursor).map(str::to_owned) {
                    self.read_file(path, w, cx);
                }
                return true;
            }
            if let Some(row) = move_cursor(key, b.cursor, b.rows.len()) {
                b.cursor = row;
                b.scroll.scroll_to_item(row, ScrollStrategy::Nearest);
                return true;
            }
        }
        false
    }

    pub(super) fn files_surface(&self, model: &Model, wide: bool, cx: &Cx<P>) -> Option<Div> {
        let b = self.files.as_ref()?;
        if Pin::current(&self.key, &self.here.draft, model).as_ref() != Some(&b.pin) {
            return None;
        }
        let inset = px(if wide { 24. } else { 14. });
        let repo = model.repo(&b.pin.repo)?;
        let title = b.source.as_ref().map_or("Open file", |s| s.path.as_str());
        let in_checklist = b.source.as_ref().is_some_and(Source::in_checklist);
        let bar = row()
            .px(inset)
            .py(px(5.))
            .border_b_1()
            .border_color(rgb(RULE))
            .flex_none()
            .child(
                button(
                    "close-files",
                    "‹  Back",
                    true,
                    cx.listener(|p, _, w, cx| {
                        p.leave_files(w, cx);
                    }),
                )
                .aria_label(if in_checklist {
                    "Back to source"
                } else {
                    "Back to request"
                })
                .aria_keyshortcuts("Escape"),
            )
            .child(
                div()
                    .id("source-title")
                    .role(Aria::Heading)
                    .aria_level(1)
                    .aria_label(title.to_owned())
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title.to_owned()),
            )
            .when(wide, |s| {
                s.child(note(&repo.name).max_w(px(220.)).truncate())
            })
            .child(
                code()
                    .text_size(px(12.))
                    .text_color(rgb(DIM))
                    .child(words(&b.pin.base[..8])),
            );
        let mut panel = column().flex_1().min_h_0().gap_0().child(bar);
        if let Some(source) = &b.source {
            if let Some(choices) = source.checklist.as_ref().filter(|choices| choices.open) {
                return Some(panel.child(self.checklist_view(b, choices, wide, cx)));
            }
            return Some(panel.child(self.source_view(b, source, wide, cx)));
        }
        let count = b.rows.len();
        let pending = b.pending.is_some();
        let body = column()
            .min_h_0()
            .flex_1()
            .gap(px(10.))
            .items_center()
            .px(inset)
            .py(px(if wide { 24. } else { 10. }));
        let mut picker = column().max_w(px(720.)).w_full().min_h_0().flex_1().child(
            row()
                .flex_none()
                .child(icon(Glyph::Search))
                .child(div().flex_1().min_w_0().child(b.input.clone())),
        );
        if let Some(message) = &b.error {
            picker = picker.child(
                row()
                    .flex_none()
                    .flex_wrap()
                    .child(note(message).text_color(rgb(RED)))
                    .when(!pending && valid_filter(b.input.read(cx).text()), |s| {
                        s.child(button(
                            "refresh-files",
                            "Reload files",
                            true,
                            cx.listener(|p, _, _, cx| {
                                if let Some(b) = &mut p.files {
                                    b.listing = None;
                                }
                                p.query_files(cx);
                            }),
                        ))
                    }),
            );
        }
        let summary = match b.pending.as_ref().map(|(_, query)| query) {
            Some(Lookup::Text { .. }) => "Opening file…".to_owned(),
            Some(_) => "Looking up files…".to_owned(),
            _ if b.error.is_some() => String::new(),
            _ if count == 0 => "No matching files in the allowed paths.".to_owned(),
            _ if b.listing.as_ref().is_some_and(|l| l.more) => {
                format!("First {count} matches · Refine the search to see more.")
            }
            _ if count == 1 => "1 file".to_owned(),
            _ => format!("{count} files"),
        };
        picker = picker.child(
            row()
                .flex_none()
                .flex_wrap()
                .justify_between()
                .child(note(summary))
                .when(wide && count > 0, |s| {
                    s.child(note(if browser(cx) {
                        "Up / Down  Select     Enter  Open"
                    } else {
                        "↑ ↓  Select     ↵  Open"
                    }))
                }),
        );
        // Several files at once go to the Tray. One file still opens with Return, and a line
        // reference is still inserted from the open file.
        if count > 0 || !self.working.browse.selection().is_empty() {
            let picked = self.working.browse.selection().len();
            let folder = {
                let (filter, _) = location(b.input.read(cx).text());
                (picked == 0 && filter.len() > 1 && filter.ends_with('/'))
                    .then(|| filter.to_owned())
            };
            let hint = self.working.browse.summary().unwrap_or_else(|| {
                if browser(cx) {
                    "Space on the list selects several · Shift+Up or Down a range · Ctrl+I inverts · Ctrl+Enter adds to the Tray".into()
                } else {
                    "Space on the list selects several · ⇧↑ ⇧↓ a range · ⌘I inverts · ⌘↩ adds to the Tray".into()
                }
            });
            let add = match (&folder, picked) {
                (Some(folder), _) => format!("Add @{folder} to Tray"),
                (None, 0) => "Add to Tray".to_owned(),
                (None, 1) => "Add 1 file to Tray".to_owned(),
                (None, n) => format!("Add {n} files to Tray"),
            };
            picker = picker.child(
                row()
                    .id("files-selection")
                    .flex_none()
                    .flex_wrap()
                    .gap(px(6.))
                    .role(Aria::Status)
                    .aria_label(hint.clone())
                    .child(note(hint).min_w_0().flex_1())
                    .child(
                        button(
                            "files-add-tray",
                            add,
                            !pending && (count > 0 || picked > 0),
                            cx.listener(|p, _, w, cx| {
                                p.files_pick(working_set::picker::Command::Gather, w, cx);
                            }),
                        )
                        .tooltip(tip(
                            "Add the selection, or this file, to the Tray. Nothing is sent.",
                        )),
                    )
                    .child(
                        button(
                            "files-select-tray",
                            "Select in Tray…",
                            !pending,
                            cx.listener(|p, _, w, cx| p.files_to_tray(w, cx)),
                        )
                        .tooltip(tip(
                            "Keep picking in the Tray with a preview and this filter",
                        )),
                    ),
            );
        }
        let active_pin = Rc::new(b.pin.clone());
        let list = div()
            .id("source-results")
            .track_focus(&b.results_focus)
            .role(Aria::List)
            .aria_label("Matching files")
            .when(count > 0, |s| {
                s.aria_description("Space selects or clears a file. Return opens it.")
            })
            .flex_1()
            .min_h_0()
            .overflow_hidden();
        let rows = uniform_list(
            "source-paths",
            count,
            cx.processor(move |p, rows: Range<usize>, w, cx| {
                let Some(b) = &p.files else { return Vec::new() };
                rows.filter_map(|i| {
                    let path = b.path(i)?.to_owned();
                    let pin = active_pin.clone();
                    let active = i == b.cursor;
                    let focused = active
                        && (b.results_focus.is_focused(w)
                            || b.input.focus_handle(cx).is_focused(w));
                    let (folder, file) = path.rsplit_once('/').unwrap_or(("", &path));
                    let chosen = p.working.browse.is_selected(&path);
                    let line = row()
                        .id(("source-path", i))
                        .role(Aria::ListItem)
                        .aria_label(if chosen {
                            format!("{path} · selected")
                        } else {
                            path.clone()
                        })
                        .aria_selected(active)
                        .aria_position_in_set(i + 1)
                        .aria_size_of_set(count)
                        .h(px(39.))
                        .px(px(10.))
                        .gap(px(9.))
                        .rounded(px(5.))
                        .when(active, |s| s.bg(rgb(WASH)))
                        .when(focused, |s| s.bg(rgb(SELECTED)).aria_active_descendant())
                        .child(icon(if chosen { Glyph::Check } else { Glyph::File }))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .font_weight(FontWeight::MEDIUM)
                                .child(file.to_owned()),
                        )
                        .child(
                            small()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .child(folder.to_owned()),
                        )
                        .child(icon(Glyph::ChevronRight).size(px(13.)));
                    Some(line.when(!pending, |s| {
                        s.cursor_pointer()
                            .hover(|s| s.bg(rgb(WASH)))
                            .on_click(cx.listener(move |p, _, w, cx| {
                                if p.files.as_ref().is_some_and(|b| {
                                    b.pin == *pin && b.path(i) == Some(path.as_str())
                                }) {
                                    p.read_file(path.clone(), w, cx);
                                }
                            }))
                    }))
                })
                .collect::<Vec<_>>()
            }),
        )
        .track_scroll(&b.scroll)
        .size_full();
        panel = panel.child(body.child(picker.child(list.when(count > 0, |s| s.child(rows)))));
        Some(panel)
    }

    fn source_view(&self, b: &Browser<P::Ticket>, src: &Source, wide: bool, cx: &Cx<P>) -> Div {
        let count = src.doc.len();
        let line = src.line();
        let mut tools = row()
            .px(px(10.))
            .py(px(4.))
            .flex_none()
            .gap(px(5.))
            .flex_wrap()
            .border_b_1()
            .border_color(rgb(RULE))
            .bg(rgb(WASH))
            .child(
                button(
                    "another-file",
                    if wide { "Open another file" } else { "Files" },
                    self.recording.is_none(),
                    cx.listener(|p, _, w, cx| p.show_files(w, cx)),
                )
                .when(!browser(cx), |s| s.aria_keyshortcuts("Meta+P")),
            )
            .child(
                button(
                    "jump-line",
                    "Go to line",
                    line.is_some(),
                    cx.listener(|p, _, w, cx| {
                        p.jump_box(true, w, cx);
                    }),
                )
                .when(!browser(cx), |s| s.aria_keyshortcuts("Meta+G")),
            )
            .child(
                button(
                    "source-find",
                    "Find",
                    true,
                    cx.listener(|p, _, w, cx| p.find_file(true, w, cx)),
                )
                .when(!browser(cx), |s| s.aria_keyshortcuts("Meta+F")),
            )
            .when(wide, |bar| {
                bar.child(
                    button(
                        "source-copy-path",
                        "Copy path",
                        true,
                        cx.listener(|p, _, _, cx| p.copy_path(false, cx)),
                    )
                    .tooltip(tip("Copy relative path  ⇧⌘C")),
                )
            })
            .when(src.checklist.is_some(), |bar| {
                bar.child(
                    button(
                        "open-checklist",
                        "Open checklist",
                        !src.jumping && self.recording.is_none(),
                        cx.listener(|p, _, w, cx| p.open_checklist(w, cx)),
                    )
                    .bg(rgb(SELECTED))
                    .px(px(7.)),
                )
            })
            .child(div().flex_1());
        if let Some(reference) = src.reference(&b.pin) {
            let pin = b.pin.clone();
            let token = self.editor.token(cx);
            let enabled = self.recording.is_none()
                && !self.here.draft.follow_up
                && !self.editor.marked(cx)
                && !src.jumping
                && self.here.draft.selection.is_empty()
                && !self.here.draft.oversized()
                && self.here.draft.text.len().saturating_add(reference.len()) <= MAX_TEXT_BYTES;
            if wide {
                tools = tools.child(note(format!("Line {}", line.unwrap_or_default())));
            }
            tools = tools.child(
                button(
                    "insert-source",
                    "Insert reference",
                    enabled,
                    cx.listener(move |p, _, w, cx| {
                        p.insert_source(&pin, &reference, token.clone(), w, cx)
                    }),
                )
                .border_color(rgb(EDGE))
                .aria_label(format!(
                    "Insert reference to line {}",
                    line.unwrap_or_default()
                )),
            );
        }
        let mut panel = column().flex_1().min_h_0().gap_0().child(tools);
        if src.finding {
            let total = src.hits.len();
            let status = if b.find.read(cx).text().is_empty() {
                String::new()
            } else if total == 0 {
                "No match".to_owned()
            } else if let Ok(i) = src.hits.binary_search(&src.cursor) {
                format!("{} of {total}", i + 1)
            } else {
                format!("{total} rows")
            };
            panel = panel.child(
                row()
                    .px(px(10.))
                    .py(px(4.))
                    .gap(px(4.))
                    .flex_none()
                    .child(div().min_w_0().flex_1().child(b.find.clone()))
                    .child(note(status))
                    .child(
                        button(
                            "source-prev",
                            "↑",
                            total > 0,
                            cx.listener(|p, _, _, cx| p.next_result(true, cx)),
                        )
                        .aria_label("Previous matching row"),
                    )
                    .child(
                        button(
                            "source-next",
                            "↓",
                            total > 0,
                            cx.listener(|p, _, _, cx| p.next_result(false, cx)),
                        )
                        .aria_label("Next matching row"),
                    )
                    .child(button(
                        "source-done",
                        "Done",
                        true,
                        cx.listener(|p, _, w, cx| p.find_file(false, w, cx)),
                    )),
            );
        }
        if src.jumping {
            panel = panel.child(
                row()
                    .px(px(12.))
                    .py(px(4.))
                    .flex_none()
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .max_w(px(185.))
                            .child(b.jump.clone()),
                    )
                    .child(button(
                        "jump",
                        "Go",
                        true,
                        cx.listener(|p, _, w, cx| p.go_to_line(w, cx)),
                    ))
                    .child(button(
                        "cancel-jump",
                        "Cancel",
                        true,
                        cx.listener(|p, _, w, cx| p.jump_box(false, w, cx)),
                    )),
            );
        }
        if let Some(message) = &b.error {
            panel = panel.child(note(message).px(px(14.)).text_color(rgb(RED)).flex_none());
        } else if self.here.draft.follow_up {
            panel = panel.child(
                note("Edit the full request to change source references.")
                    .px(px(14.))
                    .flex_none(),
            );
        } else if !self.here.draft.selection.is_empty() {
            panel = panel.child(
                note("Place the cursor in the request to insert a reference.")
                    .px(px(14.))
                    .flex_none(),
            );
        } else if src
            .reference(&b.pin)
            .is_some_and(|r| self.here.draft.text.len().saturating_add(r.len()) > MAX_TEXT_BYTES)
        {
            panel = panel.child(
                note("Shorten the request to fit the entire reference.")
                    .px(px(14.))
                    .flex_none(),
            );
        }
        if src.empty {
            panel = panel.child(note("Empty file").px(px(14.)).py(px(4.)).flex_none());
        }
        if !src.jumping && !self.here.draft.follow_up && self.here.draft.selection.is_empty() {
            panel = panel.child(
                note("A reference limits edits to the files you cite.")
                    .px(px(14.))
                    .py(px(4.))
                    .flex_none(),
            );
        }
        let active_file = Rc::new((b.pin.clone(), src.path.clone()));
        panel.child(
            div()
                .id("source-code")
                .track_focus(&b.source_focus)
                .role(Aria::List)
                .aria_label("Committed source lines")
                .flex_1()
                .min_h_0()
                .overflow_hidden()
                .bg(rgb(0xfffefa))
                .child(
                    uniform_list(
                        "source-lines",
                        count,
                        cx.processor(move |p, rows: Range<usize>, w, cx| {
                            let Some(b) = &p.files else { return Vec::new() };
                            let Some(src) = &b.source else {
                                return Vec::new();
                            };
                            rows.filter_map(|i| {
                                let (logical, continued) = src.doc.logical(i);
                                let selected = src.line() == Some(logical + 1);
                                let focused = b.source_focus.is_focused(w) && src.cursor == i;
                                let gutter = if continued {
                                    "↳".to_owned()
                                } else {
                                    (logical + 1).to_string()
                                };
                                let text = visible(src.doc.piece(i)?);
                                let hints = tokens(&text);
                                let file = active_file.clone();
                                Some(
                                    row()
                                        .min_w(gpui::relative(1.))
                                        .id(("source-line", i))
                                        .role(Aria::ListItem)
                                        .aria_label(format!("Line {}. {text}", logical + 1))
                                        .aria_position_in_set(i + 1)
                                        .aria_size_of_set(count)
                                        .aria_selected(selected)
                                        .h(px(23.))
                                        .gap(px(14.))
                                        .pr(px(20.))
                                        .whitespace_nowrap()
                                        .cursor_pointer()
                                        .when(selected, |s| s.bg(rgb(SELECTED)))
                                        .when(focused, |s| s.aria_active_descendant())
                                        .hover(|s| s.bg(rgb(WASH)))
                                        .child(
                                            code()
                                                .text_size(px(12.))
                                                .w(px(55.))
                                                .text_right()
                                                .flex_none()
                                                .text_color(rgb(DIM))
                                                .child(gutter),
                                        )
                                        .child(
                                            code().text_size(px(13.)).flex_none().child(
                                                StyledText::new(text).with_highlights(hints),
                                            ),
                                        )
                                        .on_click(cx.listener(move |p, _, w, cx| {
                                            if p.editor.marked(cx) || p.files_marked(cx) {
                                                return;
                                            }
                                            if let Some(b) = &mut p.files
                                                && b.pin == file.0
                                                && let Some(src) = &mut b.source
                                                && src.path == file.1
                                                && i < src.doc.len()
                                            {
                                                src.cursor = i;
                                                src.jumping = false;
                                                b.error = None;
                                                w.focus(&b.source_focus, cx);
                                                cx.notify();
                                            }
                                        })),
                                )
                            })
                            .collect::<Vec<_>>()
                        }),
                    )
                    .with_width_from_item(Some(src.doc.widest))
                    .track_scroll(&src.scroll)
                    .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
                    .size_full(),
                ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_numeric_line_suffix_never_becomes_a_host_path() {
        assert_eq!(location("src/slug.ts:42"), ("src/slug.ts", Some("42")));
        assert_eq!(location("name:other"), ("name:other", None));
        assert_eq!(location("src/one:two:3"), ("src/one:two", Some("3")));
        assert_eq!(location(":8"), (":8", None));
    }

    #[test]
    fn find_crosses_wrapped_rows_and_wraps_around_in_both_directions() {
        let text = format!("{}abc abc\nabc\nnone", "x".repeat(767));
        let mut src = Source::new("src/file.rs".into(), text).unwrap();
        assert!(src.doc.matching_rows("").is_empty());
        src.hits = src.doc.matching_rows("abc");
        assert_eq!(src.hits, [0, 1, 2]);
        src.find(true, false);
        assert_eq!(src.line(), Some(2));
        src.find(false, false);
        assert_eq!(src.cursor, 0);
        src.find(false, false);
        assert_eq!(src.cursor, 1);
        assert_eq!(src.line(), Some(1));
    }

    #[test]
    fn reference_preview_keeps_prose_scope_and_unicode_paths() {
        for length in [40, 64] {
            let base = format!("abcd1234{}", "f".repeat(length - 8));
            let token = format!("[Source src/[id]/你好 world.ts:12 · orch:ard-1@{base}]");
            let request = format!("🌳 {token} and {token}\nKeep @{base}.");
            let short = "[src/[id]/你好 world.ts:12 · orch:ard-1@abcd1234…]";
            assert_eq!(
                compact_references(&request),
                Some(format!("🌳 {short} and {short}\nKeep @{base}."))
            );
        }
    }

    #[test]
    fn incomplete_or_ambiguous_references_stay_literal() {
        let base = "f".repeat(40);
        let good = format!("[Source src/slug.ts:1 · orchard@{base}]");
        assert!(compact_references(&format!("Discuss orchard@{base}")).is_none());
        for broken in [
            good.replace("src/", "../"),
            good.replace("src/", "src/\u{202e}"),
            good.replace("src/", "[Source src/"),
            good.replace(":1", ":0"),
            good.replace(":1", ":01"),
            good.replace(":1", ":9007199254740992"),
            good.replace("orchard", "orch ard"),
            good.replace(&base, &base.to_uppercase()),
            good.replace(&base, &base[..39]),
            good.replace(&base, &format!("{base}f")),
            good.replace(']', ""),
        ] {
            assert!(compact_references(&format!("{good} {broken}")).is_none());
        }
    }

    #[test]
    fn only_complete_results_can_answer_a_narrower_query_locally() {
        let paths = vec![
            "cli/slug.ts".into(),
            "docs/slug.test.ts".into(),
            "src/lib.rs".into(),
        ];
        let all = Listing::checked(String::new(), paths.clone(), false).unwrap();
        assert_eq!(all.matching("SLuG"), Some(vec![0, 1]));
        assert_eq!(all.matching(".rs"), Some(vec![2]));
        let page = Listing::checked(String::new(), paths, true).unwrap();
        assert_eq!(page.matching("slug"), None);
        let exact = Listing::checked("slug".into(), vec!["cli/slug.ts".into()], false).unwrap();
        assert_eq!(exact.matching("cli"), None);
        let decomposed = "cafe\u{301}";
        assert_eq!(all.matching(decomposed), None);
        let unicode =
            Listing::checked(decomposed.into(), vec!["src/café.ts".into()], false).unwrap();
        assert_eq!(unicode.matching(decomposed), Some(vec![0]));
    }

    #[test]
    fn invalid_paths_results_and_oversize_filters_are_rejected() {
        for path in [
            "",
            "../out",
            "/absolute",
            "dir/./bad",
            "a\\b",
            ".git/config",
            "src/\u{202e}rs",
        ] {
            assert!(!safe_path(path));
            assert!(Listing::checked(String::new(), vec![path.into()], false).is_none());
        }
        assert!(valid_filter(&"🦀".repeat(40)));
        assert!(!valid_filter(&"🦀".repeat(41)));
        assert!(!valid_filter("one\ntwo"));
        assert!(Listing::checked("lib".into(), vec!["src/other.rs".into()], false).is_none());
        assert!(Listing::checked("".into(), vec!["dup".into(), "dup".into()], false).is_none());
        assert!(
            Listing::checked("".into(), (0..=100).map(|i| i.to_string()).collect(), false)
                .is_none()
        );
    }

    #[test]
    fn references_are_pinned_physical_lines_and_never_quote_the_contents() {
        let pin = Pin {
            task: None,
            revision: None,
            base: "abc".into(),
            repo: "orchard".into(),
            epoch: "e1".into(),
        };
        let long = "🦀".repeat(1_000);
        let mut source = Source::new("src/lib.rs".into(), format!("{long}\nprivate\n")).unwrap();
        source.cursor = 2;
        assert_eq!(source.line(), Some(1));
        assert!(source.go_to("2"));
        assert!(source.cursor > 2);
        assert_eq!(
            source.reference(&pin).as_deref(),
            Some(" [Source src/lib.rs:2 · orchard@abc] ")
        );
        for invalid in ["0", "3", "abc", "-1", "99999999999999999999999"] {
            assert!(!source.go_to(invalid));
            assert_eq!(source.line(), Some(2));
        }
    }

    #[test]
    fn reject_binary_and_large_text_and_allow_line_one_in_an_empty_file() {
        assert!(Source::new("src/x".into(), "a\0b".into()).is_none());
        assert!(Source::new("src/x".into(), "x".repeat(MAX_SOURCE_BYTES + 1)).is_none());
        let mut empty = Source::new("src/x".into(), String::new()).unwrap();
        assert_eq!(empty.line(), Some(1));
        assert_eq!(empty.doc.piece(0), Some(""));
        assert!(empty.go_to("1"));
        assert!(!empty.go_to("2"));
        let single = Source::new("src/x".into(), "one\n".into()).unwrap();
        assert_eq!(single.doc.len(), 1);
        let mut tall = Source::new("src/x".into(), "x\n".repeat(MAX_SOURCE_BYTES / 2)).unwrap();
        assert!(tall.go_to("65536"));
        assert_eq!(tall.line(), Some(65536));
    }
}
