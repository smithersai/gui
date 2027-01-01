//! The native page's side of the Working Set: the state that lives with one window, the reads
//! through the approved reader, the keys, the verbs and what a real send settles. The panel and
//! the composer chips are drawn in [`super::panel`].
//!
//! Every read goes through [`crate::Port::lookup`] or [`crate::Port::read_text`] for the task's
//! own pin, and every answer is checked against what was asked. Keys never reach a text field:
//! single keys work only while the panel list or the review has focus, and Esc cancels a
//! sequence without running anything.
//!
//! The panel never covers part of the work. See [`place`] for where it goes.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use gpui::{
    App, Entity, FocusHandle, Focusable, KeyDownEvent, Keystroke, ScrollHandle, Window, prelude::*,
};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode, Selection};
use studio_model::{Found, Lookup, MAX_TEXT_BYTES, TrayContents};
use web_time::Instant;

use super::Verb;
use super::capture::{self, Capture, Scan};
use super::compare::{self, ChangeSet, Comparison};
use super::desk::{self, Carried, Desk, Key};
use super::items::{self, Citation, Location, NewNote, Observation, Stop};
use super::overlay::{self, Floating, Summoned};
use super::picker::{self, Picker};
use super::port::{self, Loaded, Request, Target};
use super::reach::{self, Chords, Fetch, Follow, Labels, Press, Reach};
use super::recipes::{self, Catalog, Form};
use super::rules::{Resolution, RuleSet};
use super::tray::{self, Fit, FitPlan, Role};
use crate::surface::layout::{self, Axis, Class, Env, Node, Part, Rect, Solved, Tree};
use crate::surface::render::Frame;
use crate::surface::slots::{Chord, SlotName};
use crate::{Cx, Port, WorkingPage, controls};

pub(crate) mod place;

use place::Home;

/// Why Send waits while the Tray holds something and the draft edits a task's full request. The
/// submit path refuses with these same words.
pub(crate) const TRAY_NEEDS_FOLLOW_UP: &str =
    "The Tray goes with new work and follow-ups. Clear it to edit the full request.";

/// The float id of a layout leaf: `part:terminal`, `view:notes` or `slot:beside`. A part is one
/// entity in every Surface and at every width, so its float is too.
pub(crate) fn leaf_key(node: &Node) -> Option<String> {
    match &node.tree {
        Tree::Part { part, .. } => Some(format!("part:{}", part.name())),
        Tree::View { view } => Some(format!("view:{view}")),
        Tree::Slot { slot } => Some(format!("slot:{}", slot.name())),
        _ => None,
    }
}

/// The Working Set verb and recipe name that are all a Surface binding runs. The palette lists
/// such a binding once, under its own title and key, in place of Studio's entry for the verb.
pub(crate) fn sole_verb(steps: &[crate::surface::ir::Step]) -> Option<(Verb, Option<&str>)> {
    use crate::surface::ir::{Step, Studio};
    match steps {
        [Step::Studio(Studio::Working { verb, name })] => Some((*verb, name.as_deref())),
        _ => None,
    }
}

/// Why a verb that cannot act here did nothing.
fn refusal(verb: Verb) -> &'static str {
    if verb == Verb::Capture {
        "Local terminals are unavailable here, so there is nothing to capture."
    } else {
        "Open a task first."
    }
}

/// How the person changes where a float sits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Placement {
    /// Out of the page's side and over the page, at its usual size. Only the Working Set docks
    /// beside the page, so only it needs this.
    Float,
    /// To the next corner, clockwise from the bottom right.
    Corner,
    /// Between its usual size and as large as the body allows.
    Size,
    /// Back to where it opens by default.
    Reset,
}

/// The next corner of a float that keeps its size, and the size it toggles to.
fn placed(rect: Rect, body: Rect, change: Placement, usual: Rect) -> Rect {
    let m = overlay::FLOAT_MARGIN;
    let left = rect.x + rect.w / 2. < body.x + body.w / 2.;
    let top = rect.y + rect.h / 2. < body.y + body.h / 2.;
    let (left, top, w, h) = match change {
        // Bottom right, bottom left, top left, top right.
        Placement::Corner => match (left, top) {
            (false, false) => (true, false, rect.w, rect.h),
            (true, false) => (true, true, rect.w, rect.h),
            (true, true) => (false, true, rect.w, rect.h),
            (false, true) => (false, false, rect.w, rect.h),
        },
        Placement::Size => {
            let (room_w, room_h) = ((body.w - 2. * m).max(0.), (body.h - 2. * m).max(0.));
            let large = rect.w + 1. >= room_w && rect.h + 1. >= room_h;
            if large {
                (left, top, usual.w, usual.h)
            } else {
                (left, top, room_w, room_h)
            }
        }
        Placement::Float | Placement::Reset => return usual,
    };
    let x = if left {
        body.x + m
    } else {
        body.right() - w - m
    };
    let y = if top {
        body.y + m
    } else {
        body.bottom() - h - m
    };
    overlay::clamp(Rect { x, y, w, h }, body)
}

/// Moves a picker's cursor to `index` with plain moves, which end any ⇧ range only when the
/// cursor really moves.
pub(crate) fn align(picker: &mut Picker, index: usize) {
    while picker.cursor() < index && picker.apply(picker::Command::Down) == picker::Outcome::Moved {
    }
    while picker.cursor() > index && picker.apply(picker::Command::Up) == picker::Outcome::Moved {}
}

/// The picker rows drawn at once: `shown` of `rows` around the cursor, so the cursor row and
/// the selection near it always stay in view.
pub(crate) fn picker_window(cursor: usize, rows: usize, shown: usize) -> Range<usize> {
    let start = cursor
        .saturating_sub(shown / 2)
        .min(rows.saturating_sub(shown));
    start..(start + shown).min(rows)
}

/// The float that holds the Working Set panel.
pub(crate) const PANEL: &str = "working-set";
/// Lines that a capture reads from the terminal when nothing is selected.
const CAPTURE_LINES: usize = capture::MAX_LINES;
/// Lines of a Follow preview around the item's line.
pub(crate) const PREVIEW_LINES: usize = 14;
/// A Follow preview reads at most this much, as the design bounds it.
const PREVIEW_BYTES: usize = 256 * 1024;
/// How long Snooze hides an item.
const SNOOZE_MS: u64 = 60 * 60 * 1000;

/// A tab of the panel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tab {
    Lists,
    Tray,
    Recipes,
    Capture,
    Compare,
    Aside,
    Layout,
}

impl Tab {
    pub(crate) const ALL: [Tab; 7] = [
        Tab::Lists,
        Tab::Tray,
        Tab::Recipes,
        Tab::Capture,
        Tab::Compare,
        Tab::Aside,
        Tab::Layout,
    ];

    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Lists => "Lists",
            Self::Tray => "Tray",
            Self::Recipes => "Recipes",
            Self::Capture => "Capture",
            Self::Compare => "Compare",
            Self::Aside => "Aside",
            Self::Layout => "Layout",
        }
    }

    /// The stored name of a secondary view, one of [`desk::VIEWS`]. Lists and Tray are always in
    /// reach, so they have none.
    pub(crate) fn stored(self) -> Option<&'static str> {
        match self {
            Self::Lists | Self::Tray => None,
            Self::Recipes => Some("recipes"),
            Self::Capture => Some("capture"),
            Self::Compare => Some("compare"),
            Self::Aside => Some("aside"),
            Self::Layout => Some("layout"),
        }
    }

    /// What a view is for, beside its name under More.
    pub(crate) fn purpose(self) -> &'static str {
        match self {
            Self::Lists => "What needs you",
            Self::Tray => "What the next send adds",
            Self::Recipes => "Fill the draft from a template",
            Self::Capture => "Turn terminal lines into a list",
            Self::Compare => "Find overlaps with another task",
            Self::Aside => "Draft a side question as new work",
            Self::Layout => "Arrange controls and floating parts",
        }
    }
}

/// The panel's text fields. Each is made once with the window and keeps one subscription, so
/// hiding and summoning the panel keeps what the person typed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Input {
    /// Files to add, or an `@folder/` mention.
    Find,
    /// The token budget.
    Budget,
    /// A preset name, a rule id or a capture id.
    Name,
    /// A capture template.
    Template,
    /// An aside question, a note body, a rule's text or a recipe value.
    Text,
}

impl Input {
    pub(crate) const ALL: [Input; 5] = [
        Input::Find,
        Input::Budget,
        Input::Name,
        Input::Template,
        Input::Text,
    ];

    fn mode(self) -> Mode {
        match self {
            Self::Find => Mode::FileSearch,
            Self::Text => Mode::Correction,
            Self::Budget | Self::Name | Self::Template => Mode::Field,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Find => "Files to add",
            Self::Budget => "Token budget",
            Self::Name => "Name",
            Self::Template => "Capture template",
            Self::Text => "Text",
        }
    }

    fn placeholder(self) -> &'static str {
        match self {
            Self::Find => "File name, or @folder/",
            Self::Budget => "Budget in tokens, such as 4000",
            Self::Name => "Name",
            Self::Template => "{path}:{line:int}:{col:int}: {message}",
            Self::Text => "Write here. ⌘↩ saves.",
        }
    }
}

/// What the Text field edits right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Editing {
    Aside,
    Note(String),
    Rule,
    Param(String),
}

/// A place the jumplist can return to: the task, the open file and line, and the draft caret.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Spot {
    task: Key,
    path: Option<String>,
    line: Option<u32>,
    caret: Range<usize>,
    /// The draft text when the spot was taken. The caret returns only to the same words.
    text: u64,
}

/// A read in flight and why it was asked.
enum Want {
    Tray {
        key: Key,
        path: String,
        pin: (String, String),
    },
    Listing {
        filter: String,
        pin: (String, String),
    },
    Anchor {
        stop: Stop,
        pin: (String, String),
    },
    Follow {
        fetch: Fetch<Stop>,
        path: String,
    },
    PickerPreview {
        path: String,
        pin: (String, String),
    },
    /// One task's verified patch for the comparison that task `a` opened, read for the
    /// candidate whose diff blob is `digest`.
    Compare {
        a: String,
        task: String,
        digest: String,
    },
    /// A read that newer navigation or a newer candidate superseded. Its ticket stays known, so
    /// the late answer is dropped here and never reaches another reader.
    Dropped,
}

/// At most this many superseded reads are remembered while their answers are awaited.
const DROPPED: usize = 64;
/// At most this many owners keep the words they left in the shared Text field.
const TEXTS: usize = 8;

/// Whether the owner of the shared Text field belongs to a tab, so only that tab shows it and
/// ⌘↩ there saves to it.
fn owned_by(editing: &Editing, tab: Tab) -> bool {
    matches!(
        (editing, tab),
        (Editing::Aside, Tab::Aside)
            | (Editing::Note(_), Tab::Lists)
            | (Editing::Rule, Tab::Tray)
            | (Editing::Param(_), Tab::Recipes)
    )
}

/// Whether a layout rectangle has room on screen. A hidden terminal is sized by its content
/// and gets none.
fn shown(rect: &Rect) -> bool {
    rect.w > 0. && rect.h > 0.
}

/// The file text around a followed item.
pub(crate) struct Preview {
    pub(crate) stop: Stop,
    pub(crate) path: String,
    /// One-based number of the first line shown.
    pub(crate) first: usize,
    pub(crate) lines: Vec<String>,
    pub(crate) at: Option<usize>,
}

/// The Capture tab.
#[derive(Default)]
pub(crate) struct CaptureView {
    /// `surface:<id>`, `personal:<id>` or a draft made from the Template field.
    pub(crate) chosen: Option<String>,
    pub(crate) draft: Option<Capture>,
    pub(crate) selection: bool,
    pub(crate) scan: Option<Scan>,
    pub(crate) problem: Option<String>,
}

/// The Compare tab.
pub(crate) struct CompareView {
    pub(crate) a: String,
    pub(crate) b: Option<String>,
    /// Each task's change set with the diff blob it was read from. A new candidate reads again.
    sets: BTreeMap<String, (String, ChangeSet)>,
    /// The last comparison made. Show it or act on it only through [`CompareView::current`].
    pub(crate) comparison: Option<Comparison>,
    /// The diff blobs of task `a` and task `b` that `comparison` was made from.
    compared: Option<(String, String)>,
    pub(crate) view: compare::View,
    pub(crate) problem: Option<String>,
    /// The diff blobs of task `a` and task `b`, or their absence, that `problem` was said for.
    /// Once either differs, the problem is obsolete and the comparison is made again.
    problem_for: Option<Inputs>,
}

/// The diff blob of task `a` and of task `b`, each `None` while that task has no candidate.
type Inputs = (Option<String>, Option<String>);

impl CompareView {
    /// What a comparison or its problem is made from right now. See [`Inputs`].
    fn inputs(&self, model: &studio_model::Model) -> Inputs {
        let diff = |id: &str| {
            model
                .task(id)
                .and_then(|t| t.candidate.as_ref())
                .map(|c| c.diff.clone())
        };
        (diff(&self.a), self.b.as_deref().and_then(diff))
    }

    /// Says `why` for the candidates both tasks have now, so it holds only until either changes.
    fn fail(&mut self, why: String, model: &studio_model::Model) {
        self.problem_for = Some(self.inputs(model));
        self.problem = Some(why);
    }

    /// Whether the comparison was made from both tasks' current candidates. Once either task
    /// has another candidate, or none, the comparison is of changes that are gone.
    pub(crate) fn is_current(&self, model: &studio_model::Model) -> bool {
        let (Some(comparison), Some((a, b)), Some(other)) =
            (&self.comparison, &self.compared, self.b.as_deref())
        else {
            return false;
        };
        let diff = |id: &str| {
            model
                .task(id)
                .and_then(|t| t.candidate.as_ref())
                .map(|c| c.diff.as_str())
        };
        comparison.b == other
            && diff(&self.a) == Some(a.as_str())
            && diff(other) == Some(b.as_str())
    }

    /// The comparison, only while it is current. The tab shows nothing older, and neither a
    /// key nor Prefer acts on it.
    pub(crate) fn current(&self, model: &studio_model::Model) -> Option<&Comparison> {
        self.comparison.as_ref().filter(|_| self.is_current(model))
    }
}

/// The Recipes tab.
#[derive(Default)]
pub(crate) struct RecipeView {
    pub(crate) form: Option<Form>,
    /// The line the form opened from, such as `/review a b`.
    pub(crate) line: String,
    pub(crate) problem: Option<String>,
    pub(crate) diff: bool,
}

/// The Working Set state of one window.
pub(crate) struct Working<T> {
    pub(crate) desk: Desk,
    /// Whether the desk's changes reached the disk. A failed save keeps them unsaved.
    pub(crate) saving: desk::Saving,
    /// The next try of a failed save, with the round it was begun in. Dropping it cancels the
    /// try. A wait from an earlier round never stands in the way of a newer one. See
    /// [`desk::Saving::round`].
    _save_timer: Option<(u64, gpui::Task<()>)>,
    restored: bool,
    /// When this window opened, on the executor's clock. Tests can drive that clock.
    base: Instant,
    pub(crate) panel: Option<Tab>,
    /// The tab that was shown when the panel was last put away, for opening it again.
    last: Option<Tab>,
    /// More is open: the secondary views, which of them to keep, and where the panel goes.
    pub(crate) views: bool,
    /// The Lists tab shows its less common moves and the list's own settings.
    pub(crate) options: bool,
    /// The Tray tab shows the exact text that the next send adds.
    pub(crate) sending: bool,
    /// Scrolls the open tab. Another tab starts at its top.
    pub(crate) scroll: ScrollHandle,
    /// The sidebar stepped aside so the panel fits beside the page, and it returns with the
    /// panel. It is asked once each time the panel opens, so ⌘B still has the last word.
    lent: bool,
    asked_sidebar: bool,
    /// The hash of the Surface that the open panel was last given a place in.
    seated_in: Option<String>,
    pub(crate) floating: Floating,
    pub(crate) focus: FocusHandle,
    /// The changes or the file reader that had focus when the panel opened, with the task it was
    /// for. Esc gives it back, so its arrow keys work again at once.
    reader_focus: Option<(Key, FocusHandle)>,
    /// The list of matching files in Add files. Space selects only there, never in the field.
    pub(crate) picker_focus: FocusHandle,
    pub(crate) inputs: Vec<(Input, Entity<Composer>)>,
    pub(crate) editing: Option<Editing>,
    pub(crate) list: Option<String>,
    pub(crate) cursor: Option<Stop>,
    /// The traversal counter, such as `2/7 · Approval · Deploy`.
    pub(crate) step: Option<String>,
    reach: Reach<Spot>,
    pub(crate) labels: Option<Labels>,
    pub(crate) chords: Chords,
    chords_for: Option<String>,
    pub(crate) conflicts: Vec<String>,
    /// Held only to keep the hint timer alive. Dropping it cancels the timer.
    _hint: Option<gpui::Task<()>>,
    pub(crate) hinting: bool,
    pub(crate) follow: Follow<Stop>,
    _follow_timer: Option<gpui::Task<()>>,
    pub(crate) preview: Option<Preview>,
    pending: Vec<(T, Want)>,
    pub(crate) picker: Option<Picker>,
    /// The picker's cursor file and its lines, for the preview that ⌥↑ and ⌥↓ scroll.
    pub(crate) picker_preview: Option<(String, Vec<String>)>,
    /// The repository and base that `picker_preview` was read at. Another pin never shows it.
    picker_preview_pin: Option<(String, String)>,
    pub(crate) listing: Option<(String, Vec<String>, bool)>,
    /// The repository and base that `listing` and the picker's rows were read at. Another pin
    /// never reuses them.
    listing_pin: Option<(String, String)>,
    /// Tray files that the approved reader refused, with its reason, per Tray. They are not
    /// asked again until the pin changes or the person removes, excludes or adds them again.
    pub(crate) failed: BTreeMap<(Key, String), String>,
    /// The summonable leaf that ⌥⌘F floated last from the panel, so pressing it again moves on.
    summoned: Option<usize>,
    pub(crate) fit: Option<FitPlan>,
    discovered: Option<u64>,
    pub(crate) rules: RuleSet,
    pub(crate) resolution: Resolution,
    pub(crate) catalog: Catalog,
    pub(crate) recipe: RecipeView,
    pub(crate) capture: CaptureView,
    pub(crate) compare: Option<CompareView>,
    /// Citations for an Aside, and which of them the person keeps.
    pub(crate) aside: Option<Vec<(Citation, bool)>>,
    /// What the shared Text field held for each owner the person left, such as an aside
    /// question while they edit a note. Returning to that owner's tab shows those words again.
    texts: Vec<(Editing, String)>,
    harvested: HashMap<String, u64>,
    watching: Option<Option<Target>>,
    pins: BTreeMap<Key, (String, String)>,
    pub(crate) message: Option<String>,
    /// The request's More row is open.
    pub(crate) overflow: bool,
    /// Other slots whose More row is open.
    pub(crate) more: BTreeSet<SlotName>,
    /// The slot that Layout arranges.
    pub(crate) slot: SlotName,
    /// One focus handle for the frame of each leaf that has floated, made once, so Tab and Esc
    /// reach the frame and a summon never makes another.
    pub(crate) leaf_focus: BTreeMap<String, FocusHandle>,
    /// The selection of the file list that ⌘P and `@` open. It survives a new filter and clears
    /// when the list closes or hands its files to the Tray.
    pub(crate) browse: Picker,
    /// The `@query` that opened the file list, so gathering from the Tray picker replaces it.
    pub(crate) mention: Option<crate::prompts::Completion>,
}

fn hash_of(value: &impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

/// `shift-up`, `cmd-enter` or `tab`, in the form of Surface keys.
pub(crate) fn chord_name(k: &Keystroke, mac: bool) -> String {
    let m = k.modifiers;
    let mut out = String::new();
    if (mac && m.platform) || (!mac && m.control) {
        out.push_str("cmd-");
    }
    if mac && m.control {
        out.push_str("ctrl-");
    }
    if m.alt {
        out.push_str("alt-");
    }
    if m.shift {
        out.push_str("shift-");
    }
    out.push_str(&k.key);
    out
}

/// The slice of `text` between two UTF-16 offsets.
fn utf16_slice<'a>(text: &'a str, range: &Range<usize>) -> Option<&'a str> {
    let mut units = 0;
    let (mut start, mut end) = (None, None);
    for (at, c) in text.char_indices().chain([(text.len(), '\0')]) {
        if units == range.start && start.is_none() {
            start = Some(at);
        }
        if units == range.end {
            end = Some(at);
            break;
        }
        units += c.len_utf16();
    }
    text.get(start?..end?)
}

impl<T: Copy + Eq> Working<T> {
    pub(crate) fn owns(&self, ticket: T) -> bool {
        self.pending.iter().any(|(t, _)| *t == ticket)
    }

    pub(crate) fn input(&self, which: Input) -> Option<&Entity<Composer>> {
        self.inputs
            .iter()
            .find(|(i, _)| *i == which)
            .map(|(_, e)| e)
    }

    /// The list shown in the Lists tab for a task: the chosen one, else the newest in its
    /// history, else attention, else notes.
    pub(crate) fn shown_list(&self, task: &str) -> Option<String> {
        let board = &self.desk.board;
        self.list
            .clone()
            .filter(|l| board.list(task, l).is_some())
            .or_else(|| board.current(task).map(|l| l.spec.id.clone()))
            .or_else(|| {
                board
                    .list(task, items::ATTENTION)
                    .map(|l| l.spec.id.clone())
            })
            .or_else(|| board.tasks.get(task)?.lists.keys().next().cloned())
    }
}

impl<P: Port> WorkingPage<P> {
    /// Makes the window's Working Set, restoring the person's stored state.
    pub(crate) fn working_new(port: &P, w: &mut Window, cx: &mut Cx<P>) -> Working<P::Ticket> {
        let snapshot = port.working_set();
        let restored = matches!(snapshot.storage.loaded, Loaded::Restored);
        let desk = if restored {
            Desk::restore(&snapshot.storage.state)
        } else {
            Desk::default()
        };
        let mut inputs = Vec::new();
        for which in Input::ALL {
            let field = cx.new(|cx| {
                Composer::new(Buffer::default(), which.mode(), which.placeholder(), cx)
                    .with_label(which.label())
            });
            cx.subscribe_in(&field, w, move |p, field, event: &ComposerEvent, w, cx| {
                p.working_input(which, field, event, w, cx)
            })
            .detach();
            inputs.push((which, field));
        }
        // The page says when anything about it changed, and the panel then checks that it still
        // has its place. A new window size changes that too.
        let page = cx.entity();
        cx.observe_in(&page, w, |p, _, w, cx| p.working_seat(w, cx))
            .detach();
        cx.observe_window_bounds(w, |p, w, cx| p.working_seat(w, cx))
            .detach();
        Working {
            desk,
            saving: desk::Saving::default(),
            _save_timer: None,
            restored,
            base: cx.background_executor().now(),
            panel: None,
            last: None,
            views: false,
            options: false,
            sending: false,
            scroll: ScrollHandle::new(),
            lent: false,
            asked_sidebar: false,
            seated_in: None,
            floating: Floating::default(),
            focus: cx.focus_handle().tab_stop(true),
            reader_focus: None,
            picker_focus: cx.focus_handle().tab_stop(true),
            inputs,
            editing: None,
            list: None,
            cursor: None,
            step: None,
            reach: Reach::default(),
            labels: None,
            chords: Chords::default(),
            chords_for: None,
            conflicts: Vec::new(),
            _hint: None,
            hinting: false,
            follow: Follow::default(),
            _follow_timer: None,
            preview: None,
            pending: Vec::new(),
            picker: None,
            picker_preview: None,
            picker_preview_pin: None,
            listing: None,
            listing_pin: None,
            failed: BTreeMap::new(),
            summoned: None,
            fit: None,
            discovered: None,
            rules: RuleSet::default(),
            resolution: Resolution::default(),
            catalog: desk::catalog(&port::Discovery::default()),
            recipe: RecipeView::default(),
            capture: CaptureView::default(),
            compare: None,
            aside: None,
            texts: Vec::new(),
            harvested: HashMap::new(),
            watching: None,
            pins: BTreeMap::new(),
            message: None,
            overflow: false,
            more: BTreeSet::new(),
            slot: SlotName::Composer,
            leaf_focus: BTreeMap::new(),
            browse: Picker::new(),
            mention: None,
        }
    }

    /// Milliseconds on the host clock, for snoozes that outlive a restart. The browser keeps the
    /// Working Set only in memory, so its monotonic clock serves.
    pub(crate) fn working_now(&self, cx: &App) -> u64 {
        if controls::browser(cx) {
            return self.working_mono(cx);
        }
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }

    pub(crate) fn working_mono(&self, cx: &App) -> u64 {
        let elapsed = cx
            .background_executor()
            .now()
            .saturating_duration_since(self.working.base);
        u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
    }

    /// Whether a text field, the composer or a terminal holds focus. Single keys and sequences
    /// then belong to it.
    pub(crate) fn working_typing(&self, w: &Window, cx: &App) -> bool {
        let Some(focused) = w.focused(cx) else {
            return false;
        };
        ![
            &self.root,
            &self.heading,
            &self.rail_focus,
            &self.diff_focus,
            &self.speaker_focus,
            &self.working.focus,
            &self.working.picker_focus,
        ]
        .iter()
        .any(|handle| **handle == focused)
    }

    /// Whether the active Surface binds this keystroke to one of its commands.
    #[cfg(unix)]
    fn surface_binds(&self, e: &KeyDownEvent, cx: &App) -> bool {
        let k = &e.keystroke;
        let m = k.modifiers;
        let mac = cx.platform_info().is_mac();
        let bundle = self.surfaces.bundle().clone();
        let active = crate::surface::slots::active(&bundle, &self.surfaces.mounted);
        active
            .keys
            .iter()
            .any(|(chord, _)| chord.matches(&k.key, mac, m.platform, m.control, m.alt, m.shift))
    }

    fn working_text_of(&self, which: Input, cx: &App) -> String {
        self.working
            .input(which)
            .map(|f| f.read(cx).text().to_owned())
            .unwrap_or_default()
    }

    pub(crate) fn working_load(&self, which: Input, text: &str, w: &mut Window, cx: &mut Cx<P>) {
        if let Some(field) = self.working.input(which).cloned() {
            field.update(cx, |f, cx| {
                let _ = f.load_draft(text, Selection::caret(text.encode_utf16().count()), w, cx);
            });
        }
    }

    pub(crate) fn working_focus_input(&self, which: Input, w: &mut Window, cx: &mut Cx<P>) {
        if let Some(field) = self.working.input(which) {
            w.focus(&field.focus_handle(cx), cx);
        }
    }

    fn working_repo(&self) -> Option<String> {
        let live = self.port.borrow();
        self.current(live.model())
            .map(|t| t.plan.repo.clone())
            .or_else(|| self.here.draft.target.as_ref().map(|(id, _)| id.clone()))
    }

    // Lifecycle.

    /// Brings the Working Set up to date with the projection, the port and the Surface. Call
    /// after every port event. It reads and saves, and never sends.
    pub(crate) fn working_refresh(&mut self, cx: &mut Cx<P>) {
        let snapshot = self.port.borrow().working_set();
        if !self.working.restored && matches!(snapshot.storage.loaded, Loaded::Restored) {
            let mut fresh = Desk::restore(&snapshot.storage.state);
            fresh.board.clock = fresh.board.clock.max(self.working.desk.board.clock);
            self.working.desk = fresh;
            self.working.restored = true;
        }
        match &snapshot.storage.loaded {
            Loaded::Damaged(why) if self.working.message.is_none() => {
                self.working.message = Some(why.clone())
            }
            Loaded::Newer(_) if self.working.message.is_none() => {
                self.working.message = Some(
                    "A newer Studio saved your Working Set. Changes here stay in this window."
                        .into(),
                );
            }
            _ => {}
        }
        let discovery = snapshot.discovery.clone();
        if self.working.discovered != Some(discovery.revision) {
            self.working.discovered = Some(discovery.revision);
            self.working.rules = desk::rule_set(&discovery);
            self.working.catalog = desk::catalog(&discovery);
        }
        let spec = self.surfaces.bundle().manifest.working.clone();
        {
            let live = self.port.borrow();
            let model = live.model();
            if model.is_live() {
                for task in model.tasks() {
                    self.working.desk.sync_attention(task, &spec);
                }
                let ids: HashSet<&str> = model.tasks().iter().map(|t| t.id.as_str()).collect();
                self.working.desk.retain_tasks(|id| ids.contains(id));
            }
        }
        if let Some(task) = self.key.clone() {
            self.working.desk.ensure_lists(&task, &spec);
            let state = self.surfaces.state();
            for (list, bind) in &spec.lists {
                let Some(pointer) = bind else { continue };
                let seen =
                    hash_of(&serde_json::to_string(&state.pointer(pointer)).unwrap_or_default());
                let slot = format!("{task}\u{1f}{}", list.id);
                if self.working.harvested.get(&slot) != Some(&seen) {
                    self.working.harvested.insert(slot, seen);
                    self.working.desk.harvest(&task, &list.id, &state, pointer);
                }
            }
        }
        self.working_chords(cx);
        self.working_watch();
        self.working_reads();
        self.working_rules();
        // A shown comparison follows a task's new candidate. A hidden one waits for its tab.
        if self.working.panel == Some(Tab::Compare) {
            self.working_compare_follow(cx);
        }
        self.working_save();
        self.working_save_check(cx);
        cx.notify();
    }

    /// Builds the sequence keys of the active Surface once per bundle.
    fn working_chords(&mut self, cx: &App) {
        let bundle = self.surfaces.bundle().clone();
        if self.working.chords_for.as_deref() == Some(bundle.hash.as_str()) {
            return;
        }
        let mac = cx.platform_info().is_mac();
        let sequences = &bundle.manifest.working.sequences;
        let (chords, conflicts) =
            Chords::new(mac, sequences.iter().map(|(k, c)| (k.as_str(), c.as_str())));
        self.working.chords = chords;
        self.working.conflicts = conflicts;
        self.working.chords_for = Some(bundle.hash.clone());
    }

    /// Finds the rules and recipes of this repository near the open file.
    fn working_watch(&mut self) {
        let near = self
            .source_path()
            .and_then(|path| path.rsplit_once('/').map(|(folder, _)| folder.to_owned()))
            .unwrap_or_default();
        let target = self
            .working_repo()
            .and_then(|repo| Target::new(&repo, &near));
        if self.working.watching.as_ref() == Some(&target) {
            return;
        }
        self.working.watching = Some(target.clone());
        let _ = self
            .port
            .borrow_mut()
            .working_set_request(Request::Watch(target));
    }

    /// Reads the text of the current Tray's files for the current pin. A new pin drops text read
    /// for another revision. A file that the reader refused is not asked again until the pin
    /// changes or the person takes it out of the send and puts it back.
    fn working_reads(&mut self) {
        let key = self.key.clone();
        let Some(pin) = self.reading_pin() else {
            return;
        };
        if self.working.pins.get(&key) != Some(&pin) {
            self.working.pins.insert(key.clone(), pin.clone());
            if let Some(tray) = self.working.desk.tray(&key)
                && !tray.files().is_empty()
            {
                self.working.desk.tray_mut(&key).forget_contents();
            }
            self.working
                .pending
                .retain(|(_, want)| !matches!(want, Want::Tray { key: k, .. } if *k == key));
            self.working.failed.retain(|(k, _), _| *k != key);
        }
        let Some(tray) = self.working.desk.tray(&key) else {
            self.working.failed.retain(|(k, _), _| *k != key);
            return;
        };
        let sent: BTreeSet<&str> = tray.wanted().collect();
        self.working
            .failed
            .retain(|(k, path), _| *k != key || sent.contains(path.as_str()));
        let wanted: Vec<String> = tray
            .wanted()
            .filter(|path| {
                !self.working.failed.contains_key(&(key.clone(), (*path).to_owned()))
                    && !self
                        .working
                        .pending
                        .iter()
                        .any(|(_, want)| matches!(want, Want::Tray { key: k, path: p, .. } if *k == key && p.as_str() == *path))
            })
            .map(str::to_owned)
            .collect();
        for path in wanted {
            let query = Lookup::Text {
                repo: pin.0.clone(),
                base: pin.1.clone(),
                path: path.clone(),
            };
            match self.port.borrow_mut().lookup(query) {
                Ok(ticket) => self.working.pending.push((
                    ticket,
                    Want::Tray {
                        key: key.clone(),
                        path,
                        pin: pin.clone(),
                    },
                )),
                Err(why) => {
                    self.working.message = Some(why);
                    break;
                }
            }
        }
    }

    /// Puts the rules that apply in the current Tray, each once.
    fn working_rules(&mut self) {
        let key = self.key.clone();
        if self.working.desk.tray(&key).is_none() {
            self.working.resolution = Resolution::default();
            return;
        }
        let repo = self.working_repo();
        let rules = self.working.rules.clone();
        self.working.resolution = self.working.desk.apply_rules(&key, repo.as_deref(), &rules);
    }

    /// Saves durable changes through the port's atomic writer. A change stays unsaved until the
    /// port accepts a save, so storage that is off or a refused save loses nothing, and the
    /// panel and the composer say so until a save works.
    pub(crate) fn working_save(&mut self) {
        let changed = self.working.desk.take_dirty();
        let storage = self.port.borrow().working_set().storage;
        if !self.working.saving.due(changed, &storage) {
            return;
        }
        let state = self.working.desk.to_value();
        let result = self
            .port
            .borrow_mut()
            .working_set_request(Request::Save { state });
        let sequence = self.port.borrow().working_set().storage.sequence;
        self.working.saving.answered(&result, sequence);
    }

    /// After news from the port: a save that the disk refused is tried again a few times, each
    /// after twice the wait, and then waits for Retry. Nothing is tried while storage must stay
    /// as it is, and one try at most is waiting at any time. A save that reached the disk or the
    /// person's Retry starts the tries over, so a long wait from before never delays a new one.
    pub(crate) fn working_save_check(&mut self, cx: &mut Cx<P>) {
        let storage = self.port.borrow().working_set().storage;
        let wait = self.working.saving.check(&storage);
        let round = self.working.saving.round();
        let Some(wait) = wait else {
            // Nothing is lost or no try is left, so a wait still running is for nothing.
            self.working._save_timer = None;
            return;
        };
        if self
            .working
            ._save_timer
            .as_ref()
            .is_some_and(|(begun, _)| *begun == round)
        {
            return;
        }
        let timer = cx.spawn(async move |page, cx| {
            cx.background_executor().timer(wait).await;
            let _ = page.update(cx, |p, cx| {
                p.working._save_timer = None;
                let storage = p.port.borrow().working_set().storage;
                if p.working.saving.lost(&storage) {
                    p.working.saving.retried();
                    p.working_save();
                }
                p.working_save_check(cx);
                cx.notify();
            });
        });
        self.working._save_timer = Some((round, timer));
    }

    /// The person's Retry: hands the whole state to the port again now, and the tries of its
    /// own start over. It never writes storage that must stay as it is.
    pub(crate) fn working_retry_save(&mut self, cx: &mut Cx<P>) {
        self.working.saving.retry();
        self.working_save();
        self.working_save_check(cx);
        cx.notify();
    }

    /// What the person is told while a change is not on the disk.
    pub(crate) fn working_save_status(&self) -> Option<desk::SaveStatus> {
        self.working
            .saving
            .status(&self.port.borrow().working_set().storage)
    }

    // Answers.

    pub(crate) fn working_found(
        &mut self,
        ticket: P::Ticket,
        result: Result<Found, String>,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let Some(at) = self.working.pending.iter().position(|(t, _)| *t == ticket) else {
            return;
        };
        let (_, want) = self.working.pending.remove(at);
        let pin = self.reading_pin();
        match (want, result) {
            (
                Want::Tray {
                    key,
                    path,
                    pin: asked,
                },
                result,
            ) => {
                // Text from another revision or another task's view never enters a Tray. It is
                // asked again when the person returns.
                if pin.as_ref() != Some(&asked) || self.key != key {
                    return;
                }
                let refused = match result {
                    Ok(Found::Text { path: got, text }) if got == path => self
                        .working
                        .desk
                        .tray_mut(&key)
                        .feed(&path, text)
                        .err()
                        .filter(|why| *why != tray::TrayError::NotInTray)
                        .map(|why| why.to_string()),
                    Ok(_) => Some("The answer did not match what was asked.".to_owned()),
                    Err(why) => Some(why),
                };
                // A refusal is kept with the file, so it is shown there and not asked again
                // on every update.
                if let Some(why) = refused {
                    self.working.message = Some(format!("{path}: {why}"));
                    self.working.failed.insert((key, path), why);
                }
                self.working_rules();
            }
            (Want::Listing { filter, pin: asked }, Ok(Found::Files { paths, more })) => {
                // A listing of another repository or revision never fills this picker.
                if pin.as_ref() != Some(&asked) {
                    return;
                }
                let typed = self.working_text_of(Input::Find, cx);
                if mention(&typed).0 != filter {
                    return;
                }
                if let Some(picker) = &mut self.working.picker {
                    picker.show(&filter, &paths);
                }
                self.working.listing = Some((filter, paths, more));
                self.working.listing_pin = Some(asked);
            }
            // Newer navigation or Esc superseded this read, so its answer moves nobody.
            (Want::Dropped, _) => return,
            (Want::Anchor { stop, pin: asked }, Ok(Found::Text { path, text })) => {
                // An answer for another revision, or after the person left the item's task,
                // never moves them.
                if pin.as_ref() != Some(&asked) || self.key.as_deref() != Some(stop.task.as_str()) {
                    return;
                }
                let lines: Vec<&str> = text.lines().collect();
                let anchor = self
                    .working
                    .desk
                    .board
                    .item(&stop)
                    .map(|item| items::reanchor(item, &lines));
                match anchor {
                    Some(items::Anchor::Stale) => {
                        self.working
                            .desk
                            .board
                            .relocate(&stop, items::Anchor::Stale);
                        self.working.message = Some(format!(
                            "{path} changed and this line is gone. Nothing moved."
                        ));
                    }
                    Some(anchor) => {
                        self.working.desk.board.relocate(&stop, anchor);
                        let line = match self
                            .working
                            .desk
                            .board
                            .item(&stop)
                            .map(|i| i.location.clone())
                        {
                            Some(Location::Path { start, .. }) if start > 0 => Some(start),
                            _ => None,
                        };
                        self.open_path_at(&path, line, w, cx);
                    }
                    None => {}
                }
                self.working.desk.touch();
            }
            (Want::PickerPreview { path, pin: asked }, Ok(Found::Text { path: got, text }))
                if got == path =>
            {
                // A preview read at another repository or revision is never shown.
                if pin.as_ref() != Some(&asked) {
                    return;
                }
                let lines: Vec<String> = text
                    .lines()
                    .take(2_000)
                    .map(|l| items::plain(l, 240))
                    .collect();
                if let Some(picker) = &mut self.working.picker
                    && picker.current() == Some(path.as_str())
                {
                    picker.set_preview_lines(lines.len());
                    self.working.picker_preview = Some((path, lines));
                    self.working.picker_preview_pin = Some(asked);
                }
            }
            (Want::Follow { fetch, path }, Ok(Found::Text { path: got, text })) if got == path => {
                if text.len() > PREVIEW_BYTES || !self.working.follow.accept(&fetch) {
                    return;
                }
                let line = match self
                    .working
                    .desk
                    .board
                    .item(&fetch.key)
                    .map(|i| i.location.clone())
                {
                    Some(Location::Path { start, .. }) if start > 0 => Some(start as usize),
                    _ => None,
                };
                let all: Vec<&str> = text.lines().collect();
                let center = line.unwrap_or(1).saturating_sub(1);
                let first = center.saturating_sub(PREVIEW_LINES / 2);
                let lines = all
                    .iter()
                    .skip(first)
                    .take(PREVIEW_LINES)
                    .map(|l| items::plain(l, 400))
                    .collect();
                self.working.preview = Some(Preview {
                    stop: fetch.key,
                    path,
                    first: first + 1,
                    lines,
                    at: line,
                });
            }
            (_, Err(why)) => self.working.message = Some(why),
            _ => self.working.message = Some("The answer did not match what was asked.".into()),
        }
        self.working_save();
        cx.notify();
    }

    pub(crate) fn working_read_text(
        &mut self,
        ticket: P::Ticket,
        result: Result<String, String>,
        cx: &mut Cx<P>,
    ) {
        let Some(at) = self.working.pending.iter().position(|(t, _)| *t == ticket) else {
            return;
        };
        let (_, want) = self.working.pending.remove(at);
        let Want::Compare { a, task, digest } = want else {
            return;
        };
        // Only the comparison that asked, for the candidate it asked about, takes the answer.
        let Some(view) = self.working.compare.as_mut().filter(|v| v.a == a) else {
            return;
        };
        let live = self.port.borrow();
        let current = live
            .model()
            .task(&task)
            .filter(|t| t.candidate.as_ref().is_some_and(|c| c.diff == digest));
        match (current, result) {
            (None, _) => return,
            (Some(t), Ok(text)) => {
                view.sets.insert(task, (digest, ChangeSet::of(t, &text)));
            }
            // A failed read of a task no longer chosen says nothing about this comparison.
            (Some(_), Err(why)) if task == view.a || view.b.as_deref() == Some(task.as_str()) => {
                view.fail(why, live.model())
            }
            (Some(_), Err(_)) => {}
        }
        drop(live);
        self.working_compare_ready();
        cx.notify();
    }

    /// Supersedes the reads in flight that `stale` names. Their tickets stay known, so a late
    /// answer is dropped instead of reaching another reader, and only the newest few are kept.
    fn working_supersede(&mut self, stale: impl Fn(&Want) -> bool) {
        for (_, want) in &mut self.working.pending {
            if stale(want) {
                *want = Want::Dropped;
            }
        }
        let dropped = self
            .working
            .pending
            .iter()
            .filter(|(_, want)| matches!(want, Want::Dropped))
            .count();
        let mut excess = dropped.saturating_sub(DROPPED);
        self.working.pending.retain(|(_, want)| {
            let forget = excess > 0 && matches!(want, Want::Dropped);
            excess -= usize::from(forget);
            !forget
        });
    }

    // Verbs.

    /// Whether a verb can act here. Capture reads a local terminal, and the verbs about the open
    /// task need one. The palette, Surface keys, sequences and steps all ask this, so a verb that
    /// cannot act is neither offered nor run.
    pub(crate) fn working_verb_available(&self, verb: Verb) -> bool {
        let needs_task = matches!(
            verb,
            Verb::Defer | Verb::Older | Verb::Newer | Verb::Notes | Verb::Compare | Verb::Aside
        );
        if needs_task && self.key.is_none() {
            return false;
        }
        #[cfg(unix)]
        let terminal = self.terminal.available();
        #[cfg(not(unix))]
        let terminal = false;
        verb != Verb::Capture || terminal
    }

    /// The verb that keeps a command of the active Surface from running here, if any. A command
    /// that only runs a Working Set verb is blocked while that verb cannot act. Any other command
    /// runs, and each verb in it checks again.
    pub(crate) fn surface_command_blocked(&self, id: &str) -> Option<Verb> {
        let active = crate::surface::slots::active(self.surfaces.bundle(), &self.surfaces.mounted);
        let (verb, _) = active
            .commands
            .iter()
            .find(|c| c.id == id)
            .and_then(|c| sole_verb(&c.on))?;
        (!self.working_verb_available(verb)).then_some(verb)
    }

    /// Runs one Working Set verb from a Surface step, a key or the palette.
    pub(crate) fn working_verb(
        &mut self,
        verb: Verb,
        name: Option<&str>,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        if self.editing_phrase(cx) || self.recording.is_some() {
            return;
        }
        if !self.working_verb_available(verb) {
            self.surfaces.notice = Some(refusal(verb).into());
            cx.notify();
            return;
        }
        let now = self.working_now(cx);
        match verb {
            Verb::Next | Verb::Previous => self.working_traverse(verb == Verb::Next, w, cx),
            Verb::Unread => {
                let after = self.working.cursor.clone();
                match self.working.desk.board.next_unread(after.as_ref(), now) {
                    Some(stop) => self.working_go(stop, false, w, cx),
                    None => self.working.message = Some("Nothing unread needs you.".into()),
                }
            }
            Verb::Defer => {
                let stop = self.working.cursor.clone().or_else(|| {
                    let task = self.key.clone()?;
                    self.working.desk.board.badge(&task, now).top
                });
                if let Some(stop) = stop
                    && self.working.desk.board.defer(&stop)
                {
                    self.working.desk.touch();
                    self.working.message =
                        Some("Deferred. It waits behind everything else.".into());
                }
            }
            Verb::Older | Verb::Newer => {
                let Some(task) = self.key.clone() else { return };
                let board = &mut self.working.desk.board;
                let list = if verb == Verb::Older {
                    board.older(&task)
                } else {
                    board.newer(&task)
                };
                match list.map(|l| (l.spec.id.clone(), l.cursor.clone())) {
                    Some((id, cursor)) => {
                        self.working.cursor = cursor.map(|key| Stop::new(&task, &id, &key));
                        self.working.list = Some(id);
                        self.working_open(Tab::Lists, w, cx);
                    }
                    None => self.working.message = Some("No more lists in this direction.".into()),
                }
                self.working.desk.touch();
            }
            Verb::Back => self.working_back(w, cx),
            Verb::Forward => self.working_forward(w, cx),
            Verb::Labels => self.working_labels(w, cx),
            Verb::Float => self.working_float_verb(w, cx),
            Verb::Tray => self.working_open(Tab::Tray, w, cx),
            Verb::Fit => {
                self.working_fit();
                self.working_open(Tab::Tray, w, cx);
            }
            Verb::Notes => self.working_gather_notes(w, cx),
            Verb::Recipe => {
                self.working_open(Tab::Recipes, w, cx);
                if let Some(name) = name {
                    self.working_recipe(&format!("/{name}"), cx);
                }
            }
            Verb::Capture => self.working_open(Tab::Capture, w, cx),
            Verb::Compare => self.working_compare_open(w, cx),
            Verb::Aside => self.working_aside_open(w, cx),
            Verb::Customize => self.working_open(Tab::Layout, w, cx),
        }
        self.working_save();
        cx.notify();
    }

    /// Opens the panel on one tab, summoning it when it is hidden.
    pub(crate) fn working_open(&mut self, tab: Tab, w: &mut Window, cx: &mut Cx<P>) {
        self.working_summon(Some(tab), w, cx);
    }

    /// ⌥⌘F. The panel is one entity that only moves, so whatever it holds survives hiding,
    /// Surface switches and updates. An open panel comes to the front, and one that was put away
    /// opens on the tab it had.
    pub(crate) fn working_summon(&mut self, tab: Option<Tab>, w: &mut Window, cx: &mut Cx<P>) {
        let from = self.working_focus_origin(w, cx);
        let reads = self.diff_focus.is_focused(w) || self.files_focused(w, cx);
        let reader = if reads { w.focused(cx) } else { None };
        if self.working.floating.summon(PANEL, Some(from)) == Summoned::Opened {
            self.working.reader_focus = reader.map(|focus| (self.key.clone(), focus));
        }
        let tab = tab
            .or(self.working.panel)
            .or(self.working.last)
            .unwrap_or(Tab::Lists);
        if self.working.panel != Some(tab) {
            self.working_retarget(tab, w, cx);
            self.working.scroll = ScrollHandle::new();
        }
        self.working.views = false;
        self.working.panel = Some(tab);
        // Compare opened from its tab, a key or the palette is the open task's comparison, made
        // from the tasks' current changes.
        if tab == Tab::Compare {
            self.working_compare_view();
            self.working_compare_follow(cx);
        }
        if tab == Tab::Tray {
            // Rows listed at another repository or revision never come back into view.
            let listed = self.working.listing.is_some();
            self.working_repin();
            if self.working.picker.is_none() {
                self.working.picker = Some(Picker::new());
            }
            let typed = self.working_text_of(Input::Find, cx);
            if listed && self.working.listing.is_none() && !typed.trim().is_empty() {
                self.working_find(&typed, cx);
            }
        }
        if tab == Tab::Lists
            && let Some(task) = self.key.clone()
            && let Some(list) = self.working.shown_list(&task)
        {
            let now = self.working_now(cx);
            self.working
                .desk
                .board
                .observe(&task, Observation::Viewed(&list), now);
        }
        w.focus(&self.working.focus, cx);
        cx.notify();
    }

    /// Esc in the panel hides it and returns focus where it came from. A Go from the panel that
    /// is still checking its line is cancelled with it, so its late answer never moves the person
    /// after they dismissed the panel. An aside ends here, because Esc creates nothing. A note, a
    /// rule or a recipe value being written waits for its tab.
    pub(crate) fn working_hide(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        self.working_supersede(|want| matches!(want, Want::Anchor { .. }));
        let reader = self.working.reader_focus.take();
        let back = self.working_put_away();
        self.working.last = self.working.last.filter(|tab| *tab != Tab::Aside);
        self.working.aside = None;
        if self.working.editing == Some(Editing::Aside) {
            self.working.editing = None;
        }
        self.working
            .texts
            .retain(|(owner, _)| *owner != Editing::Aside);
        self.working.mention = None;
        self.working_refocus(back, w, cx);
        if let Some((task, focus)) = reader
            && task == self.key
        {
            w.focus(&focus, cx);
            // A reader that closed in the meantime has no keys to give back.
            let open = if self.files.is_some() {
                self.files_focused(w, cx)
            } else {
                self.diff.is_some() && self.diff_focus.is_focused(w)
            };
            if !open {
                w.focus(&self.root, cx);
            }
        }
        cx.notify();
    }

    /// Takes the panel off the screen and keeps everything in it. Answers where focus came from.
    fn working_put_away(&mut self) -> Option<String> {
        self.working.reader_focus = None;
        self.working.views = false;
        if let Some(tab) = self.working.panel.take() {
            self.working.last = Some(tab);
        }
        self.working.floating.hide(PANEL)
    }

    // Where the panel goes.

    /// Where the person floated the panel in this width class. Safe layout ignores it.
    fn working_placed(&self, frame: &Frame) -> Option<Rect> {
        let mine = &self.working.desk.overlay;
        let placed = !self.surfaces.safe
            && mine
                .floats
                .get(PANEL)
                .is_some_and(|f| f.get(frame.class).is_some());
        placed.then(|| mine.float_rect(PANEL, frame.class, frame.body))
    }

    /// Where the panel goes in this frame, open or not.
    pub(crate) fn working_home(&self, frame: &Frame) -> Home {
        self.working_home_at(frame, frame.sidebar)
    }

    /// Where the panel goes with the sidebar shown or not. It docks only while the layout keeps
    /// its leaves usable beside it.
    fn working_home_at(&self, frame: &Frame, sidebar: bool) -> Home {
        let body = if sidebar == frame.sidebar {
            frame.body
        } else {
            self.working_solve(frame, sidebar, 0.).body
        };
        let home = place::home(self.working_placed(frame), body);
        // A zoomed terminal is drawn without the layout, so no leaf can run out of room.
        #[cfg(unix)]
        if self.terminal.expanded() {
            return home;
        }
        match home {
            Home::Docked(width) if !self.working_fits(frame, sidebar, width) => Home::Whole,
            _ => home,
        }
    }

    /// The layout of this frame with the sidebar shown or not, and with `dock` points at the
    /// right kept for the panel. The frame itself is always solved without the panel, so its
    /// body is the room that the page and a docked panel share.
    pub(crate) fn working_solve<'a>(
        &self,
        frame: &'a Frame,
        sidebar: bool,
        dock: f32,
    ) -> Solved<'a> {
        let (layout, class) = frame
            .bundle
            .manifest
            .layouts
            .pick(frame.class)
            .expect("a parsed Surface has a layout");
        let height = frame.body.bottom();
        #[cfg(unix)]
        let terminal = self.terminal.visible && self.terminal.available();
        #[cfg(not(unix))]
        let terminal = false;
        // An open terminal is the one `auto` leaf with a height of its own, as when it is drawn.
        let natural = |node: &Node, axis: Axis| -> f32 {
            match &node.tree {
                Tree::Part {
                    part: Part::Terminal,
                    props,
                } if axis == Axis::Column && terminal => {
                    let share = props.get("height").and_then(serde_json::Value::as_f64);
                    height * share.unwrap_or(38.) as f32 / 100.
                }
                _ => 0.,
            }
        };
        let env = Env {
            width: frame.body.right(),
            height,
            sidebar_hidden: !sidebar,
            rail_entries: frame.rail,
            header: frame.body.y,
            banner: 0.,
            task: frame.task,
            route: self.surface_route(),
            tabs: &self.surfaces.tabs,
            natural: &natural,
        };
        let mut solved = layout::solve_beside(layout, class, &env, dock);
        if !self.surfaces.safe {
            self.working
                .desk
                .overlay
                .apply(frame.bundle.id(), &mut solved);
        }
        solved
    }

    /// Whether the layout stays usable beside a panel `width` wide. A leaf that is short of room
    /// without the panel too is the layout's own doing and never keeps the panel from docking.
    fn working_fits(&self, frame: &Frame, sidebar: bool, width: f32) -> bool {
        let beside = self.working_solve(frame, sidebar, width);
        // Files and changes placed as leaves of their own choose their form by the room they have
        // without the panel. The wide form needs as much room beside it as the page does.
        let tight: Vec<&str> = beside
            .leaves
            .iter()
            .filter(|leaf| {
                matches!(
                    leaf.node.tree,
                    Tree::Part {
                        part: Part::Editor | Part::ChangesReview,
                        ..
                    }
                ) && leaf.rect.w < place::PAGE_MIN
            })
            .map(|leaf| leaf.node.id.as_str())
            .collect();
        if beside.overflow.is_empty() && tight.is_empty() {
            return true;
        }
        let alone = self.working_solve(frame, sidebar, 0.);
        beside.overflow.iter().all(|id| alone.overflow.contains(id))
            && tight
                .iter()
                .all(|id| alone.rect_of(id).is_some_and(|rect| rect.w <= place::WIDE))
    }

    /// The room that the open panel takes from the page beside it, or none. The frame's body
    /// still counts it, so whoever draws the page takes it off exactly once.
    pub(crate) fn working_dock(&self, frame: &Frame) -> f32 {
        if self.working.panel.is_none() {
            return 0.;
        }
        match self.working_home(frame) {
            Home::Docked(width) => width,
            Home::Floating(_) | Home::Whole => 0.,
        }
    }

    /// Whether the open panel stands in for what is below the title row, because both do not fit.
    /// That is the page body, or the terminal that fills the window.
    pub(crate) fn working_stands(&self, frame: &Frame) -> bool {
        self.working.panel.is_some() && self.working_home(frame) == Home::Whole
    }

    /// Whether the open panel stands in for the page body. A zoomed terminal already took the
    /// body's place, and the page draws the panel in the terminal's place then.
    pub(crate) fn working_whole(&self, frame: &Frame) -> bool {
        #[cfg(unix)]
        if self.terminal.expanded() {
            return false;
        }
        self.working_stands(frame)
    }

    /// Whether the panel docks only once the sidebar steps aside, in this window and layout.
    fn working_needs_sidebar_room(&self, frame: &Frame) -> bool {
        place::needs_sidebar_room(
            self.working_home_at(frame, true),
            self.working_home_at(frame, false),
        )
    }

    /// Gives the open panel its place again once another Surface is in use. A frame chooses the
    /// Surface as it starts, after the page said that something changed, so Reset, a preview or
    /// another default changes the room beside the panel only then. Call after that choice. The
    /// panel moves once the frame is drawn, because drawing changes nothing.
    pub(crate) fn working_follow_surface(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let hash = &self.surfaces.bundle().hash;
        if self.working.panel.is_some() && self.working.seated_in.as_ref() != Some(hash) {
            self.working.seated_in = Some(hash.clone());
            cx.defer_in(w, |p, w, cx| p.working_seat(w, cx));
        }
    }

    /// Keeps the panel in its place after anything about the page or the window changed.
    ///
    /// The sidebar steps aside once while only that lets the panel and the page sit side by side,
    /// and returns when the panel leaves or both fit. ⌘B brings it back at once, and then it
    /// stays. A panel that stands in for the page leaves as soon as focus goes to something in
    /// the page, such as the request, a file or another task, so nothing ever works out of sight.
    /// The same holds for the zoomed terminal it stands in for.
    fn working_seat(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.working.panel.is_none() {
            self.working.asked_sidebar = false;
            if std::mem::take(&mut self.working.lent) && self.rail_hidden {
                self.rail_hidden = false;
                cx.notify();
            }
            return;
        }
        if self.sheet.is_some() {
            return;
        }
        let frame = self.working_frame(w);
        if self.working.lent && !self.rail_hidden {
            self.working.lent = false;
        } else if self.working.lent {
            if !self.working_needs_sidebar_room(&frame) {
                self.working.lent = false;
                self.working.asked_sidebar = false;
                self.rail_hidden = false;
                cx.notify();
                return;
            }
        } else if frame.sidebar
            && !self.working.asked_sidebar
            && self.working_needs_sidebar_room(&frame)
        {
            self.working.asked_sidebar = true;
            self.working.lent = true;
            self.rail_hidden = true;
            cx.notify();
            return;
        }
        let page = self.editor.focused(w, cx)
            || self.files_focused(w, cx)
            || self.diff_focus.is_focused(w)
            || self.heading.is_focused(w);
        #[cfg(unix)]
        let zoomed = self.terminal.expanded() && self.terminal_focused(w, cx);
        #[cfg(not(unix))]
        let zoomed = false;
        if (page && self.working_whole(&frame)) || (zoomed && self.working_stands(&frame)) {
            self.working_put_away();
            cx.notify();
        }
    }

    /// Gives the shared Text field to another owner. The words it held for the last owner are
    /// kept, so returning to that owner shows them again. `text` replaces what `next` had, and a
    /// new owner with nothing kept starts empty. No owner leaves the words where they are.
    pub(crate) fn working_edit(
        &mut self,
        next: Option<Editing>,
        text: Option<&str>,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        if self.working.editing == next {
            if let Some(text) = text {
                self.working_load(Input::Text, text, w, cx);
            }
            return;
        }
        if let Some(previous) = self.working.editing.take() {
            let kept = self.working_text_of(Input::Text, cx);
            self.working.texts.retain(|(owner, _)| *owner != previous);
            self.working.texts.push((previous, kept));
            if self.working.texts.len() > TEXTS {
                self.working.texts.remove(0);
            }
        }
        let restored = next.as_ref().and_then(|owner| {
            let at = self.working.texts.iter().position(|(o, _)| o == owner)?;
            Some(self.working.texts.remove(at).1)
        });
        let load = match (text, &restored, &next) {
            (Some(text), _, _) => Some(text),
            (None, Some(kept), _) => Some(kept.as_str()),
            (None, None, Some(_)) => Some(""),
            (None, None, None) => None,
        };
        if let Some(load) = load.map(str::to_owned) {
            self.working_load(Input::Text, &load, w, cx);
        }
        self.working.editing = next;
    }

    /// Keeps the shared Text field with the tab that shows it. An aside, a note, a rule or a
    /// recipe value each keep their own words when the person moves to another tab, so ⌘↩ on
    /// one tab never saves over another's.
    fn working_retarget(&mut self, tab: Tab, w: &mut Window, cx: &mut Cx<P>) {
        if self
            .working
            .editing
            .as_ref()
            .is_some_and(|owner| owned_by(owner, tab))
        {
            return;
        }
        let next = match tab {
            Tab::Aside if self.working.aside.is_some() => Some(Editing::Aside),
            _ => self
                .working
                .texts
                .iter()
                .rev()
                .map(|(owner, _)| owner)
                .find(|owner| owned_by(owner, tab))
                .cloned(),
        };
        self.working_edit(next, None, w, cx);
    }

    /// Where focus is now, in the words a float keeps to return there.
    fn working_focus_origin(&self, w: &Window, cx: &App) -> String {
        #[cfg(unix)]
        if self.terminal_focused(w, cx) {
            return "terminal".into();
        }
        if self.editor.focused(w, cx) {
            "composer".into()
        } else {
            "page".into()
        }
    }

    fn working_refocus(&mut self, back: Option<String>, w: &mut Window, cx: &mut Cx<P>) {
        match back.as_deref() {
            Some("composer") | None => self.editor.focus(w, cx),
            #[cfg(unix)]
            Some("terminal") if self.terminal.visible => self.terminal_focus(w, cx),
            Some(_) => w.focus(&self.root, cx),
        }
    }

    // Floating leaves.

    /// The layout as this window draws it now.
    pub(crate) fn working_frame(&self, w: &Window) -> Frame {
        let viewport = w.viewport_size();
        let live = self.port.borrow();
        self.surface_frame(
            live.model(),
            viewport.width,
            viewport.height,
            crate::surface::layout::TITLE + 1.,
        )
    }

    /// Whether this part can float here. A terminal floats only where Studio has one.
    fn working_can_float(&self, key: &str) -> bool {
        match key {
            #[cfg(unix)]
            "part:terminal" => self.terminal.available(),
            #[cfg(not(unix))]
            "part:terminal" => false,
            _ => true,
        }
    }

    /// The summonable leaves this layout draws now, each once, with its float id and title.
    pub(crate) fn working_floatable(&self, frame: &Frame) -> Vec<(String, String)> {
        let summonable = &frame.bundle.manifest.working.summonable;
        let mut out: Vec<(String, String)> = Vec::new();
        for node in self.surface_drawn_leaves(frame) {
            if !summonable.contains(&node.id) {
                continue;
            }
            if let Some(key) = leaf_key(node)
                && self.working_can_float(&key)
                && out.iter().all(|(k, _)| *k != key)
            {
                out.push((key, node.label()));
            }
        }
        out
    }

    /// Whether a layout leaf is not drawn in its place now: it floats, and its place shows where
    /// it went instead of drawing it twice, or the panel stands in for the whole page. Safe
    /// layout floats no part.
    pub(crate) fn working_lifted(&self, frame: &Frame, node: &Node) -> bool {
        if self.working_whole(frame) {
            return true;
        }
        !self.surfaces.safe
            && frame.bundle.manifest.working.summonable.contains(&node.id)
            && leaf_key(node).is_some_and(|key| {
                self.working.floating.is_open(&key) && self.working_can_float(&key)
            })
    }

    /// The summonable leaf that holds focus: an open float whose frame contains it, or a part of
    /// the layout that has it.
    fn working_focused_leaf(&self, frame: &Frame, w: &Window, cx: &App) -> Option<String> {
        for (key, handle) in &self.working.leaf_focus {
            if self.working.floating.is_open(key) && handle.contains_focused(w, cx) {
                return Some(key.clone());
            }
        }
        let holds = |key: &str| match key {
            "part:composer" | "part:conversation" => self.editor.focused(w, cx),
            #[cfg(unix)]
            "part:terminal" => self.terminal_focused(w, cx),
            "part:editor" => self.files_focused(w, cx),
            _ => false,
        };
        self.working_floatable(frame)
            .into_iter()
            .map(|(key, _)| key)
            .find(|key| holds(key))
    }

    /// ⌥⌘F. Inside a summonable part it floats that part, or docks it when it already floats.
    /// Pressed again while the Working Set has focus it floats the next summonable part.
    /// Anywhere else it shows the Working Set.
    fn working_float_verb(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if !self.surfaces.safe {
            let frame = self.working_frame(w);
            if let Some(key) = self.working_focused_leaf(&frame, w, cx) {
                if self.working.floating.is_open(&key) {
                    self.working_dock_leaf(&key, w, cx);
                } else {
                    self.working_float_leaf(&key, w, cx);
                }
                return;
            }
            let floatable = self.working_floatable(&frame);
            if self.working.panel.is_some()
                && self.working.focus.is_focused(w)
                && !floatable.is_empty()
            {
                let next = self
                    .working
                    .summoned
                    .map_or(0, |i| (i + 1) % floatable.len());
                self.working.summoned = Some(next);
                let key = floatable[next].0.clone();
                self.working_float_leaf(&key, w, cx);
                return;
            }
        }
        self.working_summon(None, w, cx);
    }

    fn working_leaf_title(&self, key: &str, w: &Window) -> String {
        let frame = self.working_frame(w);
        self.working_floatable(&frame)
            .into_iter()
            .find(|(k, _)| k == key)
            .map_or_else(
                || key.split_once(':').map_or(key, |(_, name)| name).to_owned(),
                |(_, title)| title,
            )
    }

    /// Floats a summonable leaf above the page, or raises it when it already floats. The part is
    /// the same entity as in its place, so its text, scroll, focus and subscriptions stay.
    pub(crate) fn working_float_leaf(&mut self, key: &str, w: &mut Window, cx: &mut Cx<P>) {
        if self.surfaces.safe {
            self.working.message = Some("Safe layout keeps every part in its place.".into());
            cx.notify();
            return;
        }
        if !self.working_can_float(key) {
            return;
        }
        let from = self.working_focus_origin(w, cx);
        let summoned = self.working.floating.summon(key, Some(from));
        let handle = self
            .working
            .leaf_focus
            .entry(key.to_owned())
            .or_insert_with(|| cx.focus_handle().tab_stop(true))
            .clone();
        // Focus goes into the part when it takes focus, and to the float's frame otherwise.
        let inside = match key {
            "part:composer" | "part:conversation" => {
                self.editor.focus(w, cx);
                true
            }
            #[cfg(unix)]
            "part:terminal" => self.terminal_show(w, cx),
            "part:editor" => self.files_focused(w, cx),
            _ => false,
        };
        if !inside {
            w.focus(&handle, cx);
        }
        let title = self.working_leaf_title(key, w);
        self.working.message = Some(match summoned {
            Summoned::Opened => format!("{title} floats. ⌥⌘F inside it, or Dock, puts it back."),
            Summoned::Raised => format!("{title} already floats, so it came to the front."),
        });
        cx.notify();
    }

    /// Puts a floated leaf back in its place and returns focus to where it was floated from.
    pub(crate) fn working_dock_leaf(&mut self, key: &str, w: &mut Window, cx: &mut Cx<P>) {
        let title = self.working_leaf_title(key, w);
        let back = self.working.floating.hide(key);
        self.working_refocus(back, w, cx);
        self.working.message = Some(format!("{title} is back in its place."));
        cx.notify();
    }

    /// Moves or resizes a float for this width class and keeps that in your Working Set. Every
    /// placement is clamped inside the body.
    pub(crate) fn working_place(&mut self, key: &str, class: Class, body: Rect, change: Placement) {
        let mine = &mut self.working.desk.overlay;
        let now = mine.float_rect(key, class, body);
        let usual = overlay::Overlay::default().float_rect(key, class, body);
        if change == Placement::Reset {
            if let Some(stored) = mine.floats.get_mut(key) {
                *stored.get_mut(class) = None;
            }
            let empty = mine.floats.get(key).is_some_and(|f| {
                [Class::Compact, Class::Regular, Class::Wide]
                    .iter()
                    .all(|c| f.get(*c).is_none())
            });
            if empty {
                mine.floats.remove(key);
            }
        } else {
            mine.place_float(key, class, placed(now, body, change, usual), body);
        }
        self.working.desk.touch();
        self.working_save();
    }

    /// The entries of one slot as the person arranged them: shown, then those in More. Without
    /// choices, and in Safe layout, this is exactly the Surface's order with nothing in More.
    /// With `room`, trailing entries that are not pinned move to More too.
    pub(crate) fn working_slot_arranged(
        &self,
        slot: SlotName,
        entries: Vec<crate::surface::slots::Entry>,
        room: Option<usize>,
    ) -> (
        Vec<crate::surface::slots::Entry>,
        Vec<crate::surface::slots::Entry>,
    ) {
        let surface = self.surfaces.bundle().id().to_owned();
        let chosen = self
            .working
            .desk
            .overlay
            .surfaces
            .get(&surface)
            .and_then(|s| s.slots.get(slot.name()))
            .is_some_and(|c| !c.is_empty());
        if self.surfaces.safe || !chosen || !overlay::customizable(slot) {
            return (entries, Vec::new());
        }
        let ids: Vec<String> = entries.iter().map(|e| e.id.clone()).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let arranged = self
            .working
            .desk
            .overlay
            .arrange(&surface, slot, &refs, room);
        let mut pool: Vec<Option<crate::surface::slots::Entry>> =
            entries.into_iter().map(Some).collect();
        let mut take = |id: &String| -> Option<crate::surface::slots::Entry> {
            let at = ids
                .iter()
                .enumerate()
                .position(|(i, x)| x == id && pool[i].is_some())?;
            pool[at].take()
        };
        let shown = arranged.shown.iter().filter_map(&mut take).collect();
        let more = arranged.overflow.iter().filter_map(&mut take).collect();
        (shown, more)
    }

    /// Opens or closes the More row of a slot.
    pub(crate) fn working_toggle_more(&mut self, slot: SlotName, cx: &mut Cx<P>) {
        if slot == SlotName::Composer {
            self.working.overflow = !self.working.overflow;
        } else if !self.working.more.remove(&slot) {
            self.working.more.insert(slot);
        }
        cx.notify();
    }

    /// Opens the Tray's picker from the file list with the same filter and selection. Gathering
    /// there replaces the `@query` that opened the list. The list's filter is a path, so Find
    /// gets it through `marked` and a folder such as `@scope/` keeps its own `@`.
    pub(crate) fn working_from_browser(
        &mut self,
        filter: &str,
        picker: Picker,
        mention: Option<crate::prompts::Completion>,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        // The file list read this picker at the current pin, so only older reads are dropped.
        self.working.listing_pin = self.working_repin();
        self.working.picker = Some(picker);
        self.working.picker_preview = None;
        self.working.picker_preview_pin = None;
        self.working_open(Tab::Tray, w, cx);
        self.working.mention = mention;
        let find = marked(filter);
        self.working_load(Input::Find, &find, w, cx);
        self.working_find(&find, cx);
        self.working_focus_input(Input::Find, w, cx);
    }

    /// Adds paths to the Tray as references, or a listed folder as one group, and says what
    /// happened. Nothing is sent.
    pub(crate) fn working_add_paths(
        &mut self,
        paths: &[String],
        folder: Option<(&str, &[String], bool)>,
    ) -> (usize, String) {
        let key = self.key.clone();
        let (added, message) = match folder {
            Some((folder, listed, more)) => {
                match tray::expand_path(folder.trim_end_matches('/'), listed, more) {
                    Ok(expansion) => {
                        let name = expansion.folder.clone();
                        let added = self.working.desk.tray_mut(&key).add_folder(expansion);
                        let overflow = self.working.desk.tray(&key).and_then(|t| {
                            t.folders()
                                .iter()
                                .find(|f| f.path == name)
                                .and_then(tray::Folder::overflow)
                        });
                        let message = format!(
                            "@{name}/ added {} to the Tray as references{}. Nothing was sent.",
                            plural(added.added, "file"),
                            overflow.map(|o| format!(" · {o}")).unwrap_or_default()
                        );
                        (added.added, message)
                    }
                    Err(why) => (0, why.to_string()),
                }
            }
            None => {
                let added = self
                    .working
                    .desk
                    .tray_mut(&key)
                    .add_files(paths, Role::Reference);
                let already = if added.present > 0 {
                    format!(", {} already there", added.present)
                } else {
                    String::new()
                };
                (
                    added.added,
                    format!(
                        "Added {} to the Tray{already}. Nothing was sent.",
                        plural(added.added, "file")
                    ),
                )
            }
        };
        self.working_reads();
        self.working_rules();
        self.working.message = Some(message.clone());
        (added, message)
    }

    /// Removes the `@query` that opened the file list, once its files are in the Tray.
    fn working_settle_mention(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if let Some(mention) = self.working.mention.take()
            && mention.replace(&self.editor, "", w, cx)
        {
            self.changed(cx);
        }
    }

    // Lists: Go, Follow, traverse and return.

    fn working_spot(&self, cx: &App) -> Spot {
        let place = self.source_place();
        Spot {
            task: self.key.clone(),
            path: place.as_ref().map(|(p, _)| p.clone()),
            line: place
                .and_then(|(_, l)| l)
                .and_then(|l| u32::try_from(l).ok()),
            caret: self.here.draft.selection.clone(),
            text: hash_of(&self.editor.text(cx)),
        }
    }

    fn working_return(&mut self, spot: Spot, w: &mut Window, cx: &mut Cx<P>) {
        // A Go still checking its line must not move the person after they came back.
        self.working_supersede(|want| matches!(want, Want::Anchor { .. }));
        if spot.task != self.key {
            self.go(spot.task.clone(), w, cx);
        }
        if spot.task != self.key {
            return;
        }
        match &spot.path {
            Some(path) => self.open_path_at(path, spot.line, w, cx),
            None => {
                self.leave_files(w, cx);
                self.changed(cx);
                if hash_of(&self.here.draft.text.as_str()) == spot.text {
                    self.here.draft.selection = spot.caret.clone();
                    self.load_editor(w, cx);
                }
                self.editor.focus(w, cx);
            }
        }
        cx.notify();
    }

    /// Go: reveals an item and records where the person was. An item in a file is checked
    /// against the file first, so a moved line is found and a deleted one is marked stale.
    pub(crate) fn working_go(
        &mut self,
        stop: Stop,
        traverse: bool,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        // Only the newest Go moves the person. An earlier one still checking its line is spent.
        self.working_supersede(|want| matches!(want, Want::Anchor { .. }));
        if self.working_whole(&self.working_frame(w)) {
            // The item is in the page that the panel stands in for, so the page comes back.
            self.working_put_away();
            w.focus(&self.root, cx);
        }
        let here = self.working_spot(cx);
        let task = stop.task.clone();
        if traverse {
            self.working.reach.traverse(&task, here);
        } else {
            self.working.reach.go(&task, here);
        }
        let Some(item) = self.working.desk.board.go(&stop).cloned() else {
            return;
        };
        self.working.desk.touch();
        self.working.cursor = Some(stop.clone());
        self.working.list = Some(stop.list.clone());
        if self.key.as_deref() != Some(task.as_str()) {
            self.go(Some(task.clone()), w, cx);
        }
        match &item.location {
            Location::Path { path, start, .. } if *start > 0 && !item.snippet.is_empty() => {
                match self.reading_pin() {
                    Some(pin) => {
                        let query = Lookup::Text {
                            repo: pin.0.clone(),
                            base: pin.1.clone(),
                            path: path.clone(),
                        };
                        match self.port.borrow_mut().lookup(query) {
                            Ok(ticket) => self.working.pending.push((
                                ticket,
                                Want::Anchor {
                                    stop: stop.clone(),
                                    pin,
                                },
                            )),
                            Err(why) => self.working.message = Some(why),
                        }
                    }
                    None => {
                        self.working.message =
                            Some("Files open once a repository is chosen.".into())
                    }
                }
            }
            Location::Path { path, start, .. } => {
                let line = (*start > 0).then_some(*start);
                self.open_path_at(path, line, w, cx);
            }
            Location::Part { part, .. } => {
                let target = if Part::parse(part).is_some() {
                    format!("part:{part}")
                } else {
                    format!("view:{part}")
                };
                self.surface_focus(&target, w, cx);
            }
            Location::Task => {}
        }
        let now = self.working_mono(cx);
        self.working.follow.select(Some(stop), now);
        self.working_schedule_follow(cx);
        self.working_save();
        cx.notify();
    }

    /// F2 and ⇧F2: visits unresolved items in attention order within the chosen scope. The first
    /// step keeps a bookmark that Esc returns to.
    fn working_traverse(&mut self, forward: bool, w: &mut Window, cx: &mut Cx<P>) {
        let now = self.working_now(cx);
        let from = self.working.cursor.clone();
        let scope = self.working.desk.scope.clone();
        let Some(step) = self
            .working
            .desk
            .board
            .step(&scope, from.as_ref(), forward, now)
        else {
            self.working.step = None;
            self.working.message = Some("Nothing in scope needs you.".into());
            return;
        };
        let counter = step.counter();
        self.working.step = Some(counter.clone());
        self.working_go(step.stop, true, w, cx);
        self.here.message = Some(format!("{counter} · Esc returns"));
    }

    fn working_back(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let task = self.key.clone().unwrap_or_default();
        let here = self.working_spot(cx);
        match self.working.reach.back(&task, here) {
            Some(spot) => self.working_return(spot, w, cx),
            None => self.working.message = Some("No earlier jump in this task.".into()),
        }
    }

    fn working_forward(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let task = self.key.clone().unwrap_or_default();
        match self.working.reach.forward(&task) {
            Some(spot) => self.working_return(spot, w, cx),
            None => self.working.message = Some("No later jump in this task.".into()),
        }
    }

    /// Moves the panel cursor and lets Follow read after the selection rests.
    pub(crate) fn working_select(&mut self, stop: Option<Stop>, cx: &mut Cx<P>) {
        self.working.cursor = stop.clone();
        let now = self.working_mono(cx);
        self.working.follow.select(stop, now);
        self.working_schedule_follow(cx);
        cx.notify();
    }

    /// Shows one of the open task's lists with that list's own cursor, so the list keys never
    /// act on a row of a list that is no longer shown.
    pub(crate) fn working_show_list(&mut self, list: &str, cx: &mut Cx<P>) {
        let Some(task) = self.key.clone() else { return };
        let Some(cursor) = self
            .working
            .desk
            .board
            .list(&task, list)
            .map(|l| l.cursor.clone())
        else {
            return;
        };
        self.working.list = Some(list.to_owned());
        let stop = cursor
            .map(|key| Stop::new(&task, list, &key))
            .filter(|stop| self.working_row(stop));
        self.working_select(stop, cx);
        let now = self.working_now(cx);
        if self
            .working
            .desk
            .board
            .observe(&task, Observation::Viewed(list), now)
            > 0
        {
            self.working.desk.touch();
        }
        self.working_save();
        cx.notify();
    }

    /// Whether a stop is a row the Lists tab shows now: the open task's shown list holds it.
    fn working_row(&self, stop: &Stop) -> bool {
        let Some(task) = self.key.as_deref() else {
            return false;
        };
        stop.task == task
            && self.working.shown_list(task).as_deref() == Some(stop.list.as_str())
            && self
                .working
                .desk
                .board
                .list(task, &stop.list)
                .is_some_and(|l| l.rows().iter().any(|item| item.key == stop.key))
    }

    fn working_schedule_follow(&mut self, cx: &mut Cx<P>) {
        let Some(due) = self.working.follow.due() else {
            return;
        };
        let wait = due.saturating_sub(self.working_mono(cx));
        self.working._follow_timer = Some(cx.spawn(async move |page, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(wait))
                .await;
            let _ = page.update(cx, |page, cx| page.working_poll_follow(cx));
        }));
    }

    fn working_poll_follow(&mut self, cx: &mut Cx<P>) {
        let now = self.working_mono(cx);
        let Some(fetch) = self.working.follow.poll(now) else {
            return;
        };
        let path = match self
            .working
            .desk
            .board
            .item(&fetch.key)
            .map(|i| &i.location)
        {
            Some(Location::Path { path, .. })
                if self.key.as_deref() == Some(fetch.key.task.as_str()) =>
            {
                path.clone()
            }
            _ => {
                self.working.preview = None;
                cx.notify();
                return;
            }
        };
        let Some(pin) = self.reading_pin() else {
            return;
        };
        self.working
            .pending
            .retain(|(_, want)| !matches!(want, Want::Follow { .. }));
        let query = Lookup::Text {
            repo: pin.0,
            base: pin.1,
            path: path.clone(),
        };
        if let Ok(ticket) = self.port.borrow_mut().lookup(query) {
            self.working
                .pending
                .push((ticket, Want::Follow { fetch, path }));
        }
    }

    pub(crate) fn working_freeze(&mut self, cx: &mut Cx<P>) {
        let now = self.working_mono(cx);
        self.working.follow.toggle_freeze(now);
        self.working_schedule_follow(cx);
        cx.notify();
    }

    fn working_move(&mut self, down: bool, cx: &mut Cx<P>) {
        let Some(task) = self.key.clone() else { return };
        let Some(list) = self.working.shown_list(&task) else {
            return;
        };
        let Some(rows) = self.working.desk.board.list(&task, &list).map(|l| {
            l.rows()
                .into_iter()
                .map(|i| i.key.clone())
                .collect::<Vec<_>>()
        }) else {
            return;
        };
        let at = self
            .working
            .cursor
            .as_ref()
            .filter(|s| s.task == task && s.list == list)
            .and_then(|s| rows.iter().position(|k| *k == s.key));
        let next = match (at, down) {
            (None, _) => rows.first(),
            (Some(i), true) => rows.get(i + 1).or(rows.get(i)),
            (Some(i), false) => rows.get(i.saturating_sub(1)),
        };
        if let Some(key) = next.cloned() {
            self.working_select(Some(Stop::new(&task, &list, &key)), cx);
        }
    }

    /// Acts on the cursor item: ack, dismiss, read, reopen, snooze or resolve. None of these
    /// decides anything for a task.
    pub(crate) fn working_mark(&mut self, stop: &Stop, action: &str, cx: &mut Cx<P>) {
        let now = self.working_now(cx);
        let board = &mut self.working.desk.board;
        let done = match action {
            "ack" => board.ack(stop),
            "dismiss" => board.dismiss(stop),
            "read" => board.mark_read(stop),
            "reopen" => board.reopen(stop),
            "snooze" => board.snooze(stop, now.saturating_add(SNOOZE_MS)),
            "wake" => board.wake(stop),
            "resolve" => board.resolve(stop),
            "defer" => board.defer(stop),
            _ => false,
        };
        if done {
            self.working.desk.touch();
            self.working_save();
        }
        cx.notify();
    }

    /// Gather: the chosen items, in order, as quoted blocks in the Tray of the current draft.
    pub(crate) fn working_gather(&mut self, stops: &[Stop], cx: &mut Cx<P>) {
        let key = self.key.clone();
        let count = self.working.desk.gather_items(&key, stops);
        self.working.message = Some(match count {
            0 => "Nothing was gathered.".into(),
            1 => "Gathered 1 item into the Tray. Nothing was sent.".into(),
            n => format!("Gathered {n} items into the Tray. Nothing was sent."),
        });
        self.working_rules();
        cx.notify();
    }

    // Labels and sequences.

    /// The layout leaves that labels reach: those drawn in their place now with room on screen.
    /// A hidden terminal has no height and a floated part shows only where it went, so neither
    /// gets a label. While the terminal fills the window the layout is not drawn at all, whether
    /// the terminal is a part of the layout or docked below it.
    pub(crate) fn working_label_parts(&self, frame: &Frame) -> Vec<String> {
        #[cfg(unix)]
        if self.terminal.expanded() {
            return Vec::new();
        }
        self.surface_drawn_leaves(frame)
            .into_iter()
            .filter(|node| {
                frame.leaf_rect(&node.id).is_some_and(|rect| shown(&rect))
                    && !self.working_lifted(frame, node)
            })
            .map(|node| node.id.clone())
            .collect()
    }

    fn working_labels(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let frame = self.working_frame(w);
        let parts = self.working_label_parts(&frame);
        let rows: Vec<String> = match (self.working.panel, self.key.clone()) {
            (Some(Tab::Lists), Some(task)) => self
                .working
                .shown_list(&task)
                .and_then(|list| {
                    self.working
                        .desk
                        .board
                        .list(&task, &list)
                        .map(|l| l.rows().iter().map(|i| i.key.clone()).collect())
                })
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        let alphabet = if self.working.desk.alphabet.is_empty() {
            reach::ALPHABET.to_owned()
        } else {
            self.working.desk.alphabet.clone()
        };
        self.working.labels = Some(Labels::open(&alphabet, parts, rows));
        w.focus(&self.root, cx);
        cx.notify();
    }

    fn working_label_key(&mut self, key: &str, w: &mut Window, cx: &mut Cx<P>) {
        let Some(labels) = &mut self.working.labels else {
            return;
        };
        let outcome = labels.press(key);
        if outcome.closes() {
            self.working.labels = None;
        }
        match outcome {
            reach::Outcome::Focus(id) => {
                // The layout may have changed since the labels opened, so only a part that is
                // still on screen takes focus. A hidden terminal is never opened this way.
                let frame = self.working_frame(w);
                let target = if self.working_label_parts(&frame).contains(&id) {
                    frame.leaf_target(&id)
                } else {
                    None
                };
                match target {
                    Some(target) => {
                        let here = self.working_spot(cx);
                        self.working
                            .reach
                            .traverse(&self.key.clone().unwrap_or_default(), here);
                        self.surface_focus(&target, w, cx);
                    }
                    None => {
                        self.here.message =
                            Some("That part is not on screen now, so nothing moved.".into())
                    }
                }
            }
            reach::Outcome::Swap { part, marked } => {
                // Both parts must be on screen, so a swap never puts the conversation and its
                // request into the place of a hidden part.
                let frame = self.working_frame(w);
                let parts = self.working_label_parts(&frame);
                let other = marked.or_else(|| frame.focused_leaf());
                let surface = self.surfaces.bundle().id().to_owned();
                let message = match other {
                    Some(other)
                        if other != part && parts.contains(&part) && parts.contains(&other) =>
                    {
                        if self
                            .working
                            .desk
                            .overlay
                            .swap(&surface, frame.class, &part, &other)
                        {
                            self.working.desk.touch();
                            format!(
                                "Swapped for {} windows. Reset it in Working Set › Layout.",
                                frame.class.name()
                            )
                        } else {
                            "Nothing was swapped. Reset swaps in Working Set › Layout first."
                                .to_owned()
                        }
                    }
                    Some(other) if other != part => {
                        "Only parts on screen swap, so nothing moved.".to_owned()
                    }
                    _ => "Mark a part with m, then swap another with s.".to_owned(),
                };
                // The panel is usually closed here, so the request's status line says it too.
                self.here.message = Some(message.clone());
                self.working.message = Some(message);
            }
            reach::Outcome::Gather(keys) => {
                if let Some(task) = self.key.clone()
                    && let Some(list) = self.working.shown_list(&task)
                {
                    let stops: Vec<Stop> =
                        keys.iter().map(|k| Stop::new(&task, &list, k)).collect();
                    self.working_gather(&stops, cx);
                }
            }
            reach::Outcome::Cancel => {
                if let Some(spot) = self.working.reach.escape() {
                    self.working_return(spot, w, cx);
                }
            }
            reach::Outcome::Waiting
            | reach::Outcome::Toggled { .. }
            | reach::Outcome::Marked(_) => {}
        }
        self.working_save();
        cx.notify();
    }

    fn working_sequence(
        &mut self,
        e: &KeyDownEvent,
        typing: bool,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) -> bool {
        if self.working.chords.sequences().is_empty() {
            return false;
        }
        let k = &e.keystroke;
        let m = k.modifiers;
        let pressed = Chord {
            secondary: m.platform || (!cx.platform_info().is_mac() && m.control),
            control: m.control,
            alt: m.alt,
            shift: m.shift,
            key: k.key.clone(),
        };
        let now = self.working_mono(cx);
        match self.working.chords.press(&pressed, now, typing) {
            Press::Pass => false,
            Press::Waiting => {
                self.working.hinting = false;
                if let Some(at) = self.working.chords.hint_at() {
                    let wait = at.saturating_sub(now);
                    self.working._hint = Some(cx.spawn(async move |page, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(wait))
                            .await;
                        let _ = page.update(cx, |page, cx| {
                            page.working.hinting = !page.working.chords.pending().is_empty();
                            cx.notify();
                        });
                    }));
                }
                true
            }
            Press::Run(command) => {
                self.working.hinting = false;
                self.working._hint = None;
                // The sequence is spent either way. A command whose only verb cannot act here,
                // such as Capture without a local terminal, runs nothing and says why.
                if let Some(verb) = self.surface_command_blocked(&command) {
                    self.surfaces.notice = Some(refusal(verb).into());
                    return true;
                }
                let hash = self.surfaces.bundle().hash.clone();
                self.surface_fire(
                    Some(&hash),
                    crate::surface::Trigger::Command { id: command },
                    serde_json::json!({}),
                    Some(w),
                    cx,
                );
                true
            }
            Press::Cancel => {
                self.working.hinting = false;
                self.working._hint = None;
                true
            }
        }
    }

    /// Keys of the Working Set, before the page's own. Labels take every key while shown. A
    /// started sequence, the panel list, the picker and the comparison take theirs only while
    /// they have focus, so typing anywhere else is never intercepted.
    pub(crate) fn working_keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        if self.sheet.is_some() || self.editing_phrase(cx) {
            return;
        }
        let k = &e.keystroke;
        let key = k.key.as_str();
        let m = k.modifiers;
        // A focused terminal keeps every key it sends to its program: Esc, F2, ⌃− and the rest.
        // A Surface chord on such a key goes to the terminal instead of running its command.
        #[cfg(unix)]
        if self.working.labels.is_none() && self.terminal_keeps(e, w, cx) {
            if !m.modified() {
                self.working.reach.settle();
            }
            if self.surface_binds(e, cx) {
                self.terminal_forward(e, w, cx);
                w.prevent_default();
                cx.stop_propagation();
            }
            return;
        }
        let typing = self.working_typing(w, cx);
        let consumed = if self.working.labels.is_some() {
            if !e.is_held {
                self.working_label_key(key, w, cx);
            }
            true
        } else if self.working_sequence(e, typing, w, cx) || self.files_multi_key(e, w, cx) {
            true
        } else if typing && !m.modified() && key != "escape" {
            self.working_watch_typing(w, cx);
            self.working_picker_key(e, w, cx)
        } else if self.working_picker_key(e, w, cx) {
            true
        } else if key == "escape" && !m.modified() && !e.is_held {
            self.working_escape(w, cx)
        } else if self.working.focus.is_focused(w) && !e.is_held {
            self.working_panel_key(key, m.modified(), m.shift, w, cx)
        } else if self.diff_focus.is_focused(w) && key == "c" && !m.modified() && !e.is_held {
            self.working_add_note(w, cx);
            true
        } else {
            false
        };
        if consumed {
            w.prevent_default();
            cx.stop_propagation();
            self.working_save();
            cx.notify();
        }
    }

    /// A key in the request counts as typing only once the draft's words change. Moving the
    /// caret or pressing F2 there neither ends a traversal nor reads a list that is read on
    /// type. Keys in the other text fields end a traversal as before. The key reaches the
    /// request after this handler, so the words are compared once it has been handled.
    fn working_watch_typing(&mut self, w: &Window, cx: &mut Cx<P>) {
        if !self.editor.focused(w, cx) {
            self.working.reach.settle();
            return;
        }
        let task = self.key.clone();
        let before = hash_of(&self.editor.text(cx));
        cx.spawn(async move |page, cx| {
            let _ = page.update(cx, |page, cx| page.working_typed(&task, before, cx));
        })
        .detach();
    }

    fn working_typed(&mut self, task: &Key, before: u64, cx: &mut Cx<P>) {
        if self.key != *task || hash_of(&self.editor.text(cx)) == before {
            return;
        }
        self.working.reach.settle();
        let Some(task) = task.clone() else { return };
        let now = self.working_now(cx);
        if self
            .working
            .desk
            .board
            .observe(&task, Observation::Typed, now)
            > 0
        {
            self.working.desk.touch();
            self.working_save();
            cx.notify();
        }
    }

    fn working_escape(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        // Esc on a float's own frame docks it. Inside the part, Esc stays the part's.
        let framed = self
            .working
            .leaf_focus
            .iter()
            .find(|(key, handle)| self.working.floating.is_open(key) && handle.is_focused(w))
            .map(|(key, _)| key.clone());
        if let Some(key) = framed {
            self.working_dock_leaf(&key, w, cx);
            return true;
        }
        // A control that is gone once used leaves focus on the page itself. While the panel stands
        // in for the page or for a zoomed terminal, Esc still leads back.
        let held = self.working.focus.contains_focused(w, cx)
            || (self.root.is_focused(w) && self.working_stands(&self.working_frame(w)));
        if self.working.views && held {
            self.working.views = false;
            return true;
        }
        if self.working.panel.is_some()
            && (held
                || Input::ALL.iter().any(|i| {
                    self.working
                        .input(*i)
                        .is_some_and(|f| f.focus_handle(cx).is_focused(w))
                }))
        {
            self.working_hide(w, cx);
            return true;
        }
        if let Some(spot) = self.working.reach.escape() {
            self.working_return(spot, w, cx);
            self.working.step = None;
            return true;
        }
        false
    }

    fn working_panel_key(
        &mut self,
        key: &str,
        modified: bool,
        shift: bool,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) -> bool {
        if modified && !shift {
            return false;
        }
        match self.working.panel {
            Some(Tab::Lists) => {
                // Keys act only on a row that is shown, never on one left in another list.
                let cursor = self
                    .working
                    .cursor
                    .clone()
                    .filter(|stop| self.working_row(stop));
                match (key, cursor) {
                    ("down" | "j", _) => self.working_move(true, cx),
                    ("up" | "k", _) => self.working_move(false, cx),
                    ("space", _) => self.working_freeze(cx),
                    ("enter", Some(stop)) => self.working_go(stop, false, w, cx),
                    ("g", Some(stop)) => self.working_gather(&[stop], cx),
                    ("a", Some(stop)) => self.working_mark(&stop, "ack", cx),
                    ("d", Some(stop)) => self.working_mark(&stop, "dismiss", cx),
                    ("r", Some(stop)) => self.working_mark(&stop, "read", cx),
                    ("z", Some(stop)) => self.working_mark(&stop, "snooze", cx),
                    ("[", _) => self.working_verb(Verb::Older, None, w, cx),
                    ("]", _) => self.working_verb(Verb::Newer, None, w, cx),
                    _ => return false,
                }
                true
            }
            Some(Tab::Compare) => {
                let task = self.key.clone();
                let current = self.working_compare_current();
                let Some(view) = self
                    .working
                    .compare
                    .as_mut()
                    .filter(|v| task.as_deref() == Some(v.a.as_str()))
                else {
                    return false;
                };
                if view.view.key(key) {
                    return true;
                }
                // Rows of changes that either task replaced are not shown, so no key moves on them.
                let Some(comparison) = view.comparison.as_ref().filter(|_| current) else {
                    return false;
                };
                let paths: Vec<&str> = comparison.rows.iter().map(|r| r.path.as_str()).collect();
                let at = view
                    .view
                    .path
                    .as_deref()
                    .and_then(|p| paths.iter().position(|q| *q == p));
                let next = match (key, at) {
                    ("down" | "j", None) | ("up" | "k", None) => paths.first(),
                    ("down" | "j", Some(i)) => paths.get(i + 1).or(paths.get(i)),
                    ("up" | "k", Some(i)) => paths.get(i.saturating_sub(1)),
                    ("p", _) => {
                        self.working_prefer(cx);
                        return true;
                    }
                    _ => return false,
                };
                if let Some(path) = next.map(|p| (*p).to_owned()) {
                    view.view.select(comparison, &path);
                }
                true
            }
            Some(Tab::Tray) => {
                // Rows listed at another pin are dropped before a key can move over them.
                self.working_repin();
                let Some(picker) = &mut self.working.picker else {
                    return false;
                };
                let command = match key {
                    "down" | "j" => picker::Command::Down,
                    "up" | "k" => picker::Command::Up,
                    _ => return false,
                };
                if picker.apply(command) == picker::Outcome::Moved {
                    self.working_picker_preview();
                }
                true
            }
            _ => false,
        }
    }

    /// The picker's keys, while its field, its list or the panel has focus on the Tray. They are
    /// the file list's own: Space types in the field and selects on the list, ⇧↑ and ⇧↓ select a
    /// range from either, and Tab is never taken, so it always moves focus and never changes the
    /// selection.
    fn working_picker_key(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) -> bool {
        if self.working.panel != Some(Tab::Tray) || self.working.picker.is_none() {
            return false;
        }
        let find = self
            .working
            .input(Input::Find)
            .is_some_and(|f| f.focus_handle(cx).is_focused(w));
        let list = self.working.picker_focus.is_focused(w);
        if !find && !list && !self.working.focus.is_focused(w) {
            return false;
        }
        let name = chord_name(&e.keystroke, cx.platform_info().is_mac());
        let command = match name.as_str() {
            "home" if list => picker::Command::First,
            "end" if list => picker::Command::Last,
            "j" if list => picker::Command::Down,
            "k" if list => picker::Command::Up,
            "enter" if list => picker::Command::Gather,
            _ => match picker::command_for(&name) {
                Some(picker::Command::Toggle) if find => return false,
                Some(command) => command,
                None => return false,
            },
        };
        self.working_repin();
        let moves = matches!(
            command,
            picker::Command::Up
                | picker::Command::Down
                | picker::Command::ExtendUp
                | picker::Command::ExtendDown
                | picker::Command::PreviewUp
                | picker::Command::PreviewDown
        );
        if e.is_held && !moves {
            return true;
        }
        if command == picker::Command::Gather {
            self.working_picker_add(w, cx);
            return true;
        }
        let Some(picker) = &mut self.working.picker else {
            return false;
        };
        match picker.apply(command) {
            picker::Outcome::Full => {
                self.working.message = Some("The Tray holds 256 files.".into())
            }
            picker::Outcome::Moved | picker::Outcome::Selection => self.working_picker_preview(),
            _ => {}
        }
        cx.notify();
        true
    }

    /// A press on a listed file: it selects or clears the file, and the cursor and the keyboard
    /// follow it there. A row that is no longer listed at that place changes nothing.
    pub(crate) fn working_pick(
        &mut self,
        index: usize,
        path: &str,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        self.working_repin();
        let Some(picker) = &mut self.working.picker else {
            return;
        };
        if picker.rows().get(index).map(String::as_str) != Some(path) {
            return;
        }
        align(picker, index);
        if picker.toggle_path(path) == picker::Outcome::Full {
            self.working.message = Some("The Tray holds 256 files.".into());
        }
        w.focus(&self.working.picker_focus, cx);
        self.working_picker_preview();
        cx.notify();
    }

    /// Shows the next or the previous rows of a long list, for a pointer. The selection stays.
    pub(crate) fn working_picker_page(&mut self, down: bool, rows: usize, cx: &mut Cx<P>) {
        self.working_repin();
        let Some(picker) = &mut self.working.picker else {
            return;
        };
        let last = picker.rows().len().saturating_sub(1);
        let to = if down {
            picker.cursor().saturating_add(rows).min(last)
        } else {
            picker.cursor().saturating_sub(rows)
        };
        align(picker, to);
        self.working_picker_preview();
        cx.notify();
    }

    /// ⌘↩, Return or Add: the picker's selection in order, or its cursor row, joins the Tray as
    /// references. The `@query` that opened the file list leaves the draft once a file joined.
    /// Nothing is sent.
    pub(crate) fn working_picker_add(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        self.working_repin();
        let Some(picker) = &mut self.working.picker else {
            return;
        };
        let picker::Outcome::Gather(paths) = picker.apply(picker::Command::Gather) else {
            return;
        };
        let (added, _) = self.working_add_paths(&paths, None);
        if added > 0 {
            self.working_settle_mention(w, cx);
        }
        if let Some(picker) = &mut self.working.picker {
            picker.clear();
        }
        cx.notify();
    }

    /// Drops the picker's rows and selection, its listing and its preview when they were read at
    /// another repository or revision, so nothing listed at one pin is shown or gathered at
    /// another. Answers the current pin.
    fn working_repin(&mut self) -> Option<(String, String)> {
        let pin = self.reading_pin();
        if self.working.listing_pin.is_some() && self.working.listing_pin != pin {
            self.working.listing = None;
            self.working.listing_pin = None;
            if let Some(picker) = &mut self.working.picker {
                *picker = Picker::new();
            }
        }
        if self.working.picker_preview_pin.is_some() && self.working.picker_preview_pin != pin {
            self.working.picker_preview = None;
            self.working.picker_preview_pin = None;
        }
        pin
    }

    /// The picker, only while what it holds belongs to the current pin. Switching to a task of
    /// another repository or revision with the Tray open hides the rows and the selection listed
    /// at the old pin at once, before any key or Add drops them. A picker that holds nothing
    /// belongs to every pin.
    pub(crate) fn working_shown_picker(&self) -> Option<&Picker> {
        let picker = self.working.picker.as_ref()?;
        let empty = picker.rows().is_empty() && picker.selection().is_empty();
        let pinned =
            self.working.listing_pin.is_some() && self.working.listing_pin == self.reading_pin();
        (empty || pinned).then_some(picker)
    }

    /// The picker's preview, only while it belongs to the current pin.
    pub(crate) fn working_shown_preview(&self) -> Option<&(String, Vec<String>)> {
        let preview = self.working.picker_preview.as_ref()?;
        (self.working.picker_preview_pin.is_some()
            && self.working.picker_preview_pin == self.reading_pin())
        .then_some(preview)
    }

    /// Reads the picker's cursor file for its preview through the approved reader.
    fn working_picker_preview(&mut self) {
        let Some(pin) = self.working_repin() else {
            return;
        };
        let Some(path) = self
            .working
            .picker
            .as_ref()
            .and_then(Picker::current)
            .map(str::to_owned)
        else {
            return;
        };
        if self
            .working
            .picker_preview
            .as_ref()
            .is_some_and(|(p, _)| *p == path)
        {
            return;
        }
        self.working
            .pending
            .retain(|(_, want)| !matches!(want, Want::PickerPreview { .. }));
        let query = Lookup::Text {
            repo: pin.0.clone(),
            base: pin.1.clone(),
            path: path.clone(),
        };
        if let Ok(ticket) = self.port.borrow_mut().lookup(query) {
            self.working
                .pending
                .push((ticket, Want::PickerPreview { path, pin }));
        }
    }

    // Tray.

    fn working_input(
        &mut self,
        which: Input,
        field: &Entity<Composer>,
        event: &ComposerEvent,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let input = field.read(cx);
        if input.is_composing() {
            return;
        }
        let token = input.edit_token();
        let text = input.text().to_owned();
        match event {
            ComposerEvent::Changed(changed) if *changed == token && which == Input::Find => {
                self.working_find(&text, cx)
            }
            ComposerEvent::SubmitRequested(asked)
                if *asked == token && field.focus_handle(cx).is_focused(w) =>
            {
                self.working_submit(which, text, w, cx);
            }
            _ => {}
        }
    }

    /// Lists files through the approved reader as the person types, for the picker. A whole
    /// listing of this pin that covers the new filter narrows here without another read.
    fn working_find(&mut self, typed: &str, cx: &mut Cx<P>) {
        let (filter, _) = mention(typed);
        let Some(pin) = self.working_repin() else {
            self.working.message = Some("Choose a repository to add files.".into());
            return;
        };
        if let Some(rows) = self.working_listed(&pin, &filter) {
            if let Some(picker) = &mut self.working.picker {
                picker.show(&filter, &rows);
            }
            cx.notify();
            return;
        }
        self.working_list(pin, filter);
        cx.notify();
    }

    /// The cached listing's paths that `filter` lists, when the listing was read at `pin` and
    /// holds every one of them.
    fn working_listed(&self, pin: &(String, String), filter: &str) -> Option<Vec<String>> {
        let (listed, paths, more) = self.working.listing.as_ref()?;
        if self.working.listing_pin.as_ref() != Some(pin) || !covers(listed, *more, filter) {
            return None;
        }
        if listed == filter {
            return Some(paths.clone());
        }
        let folded = filter.to_ascii_lowercase();
        Some(
            paths
                .iter()
                .filter(|p| p.to_ascii_lowercase().contains(&folded))
                .cloned()
                .collect(),
        )
    }

    /// Asks the approved reader to list `filter` at `pin`, in place of any listing in flight.
    fn working_list(&mut self, pin: (String, String), filter: String) {
        self.working
            .pending
            .retain(|(_, want)| !matches!(want, Want::Listing { .. }));
        let query = Lookup::Files {
            repo: pin.0.clone(),
            base: pin.1.clone(),
            filter: filter.clone(),
        };
        match self.port.borrow_mut().lookup(query) {
            Ok(ticket) => self
                .working
                .pending
                .push((ticket, Want::Listing { filter, pin })),
            Err(why) => self.working.message = Some(why),
        }
    }

    /// Return in a panel field. In Find it adds the `@folder/` that the text names, or the
    /// picker's selection. Nothing is sent.
    pub(crate) fn working_submit(
        &mut self,
        which: Input,
        text: String,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let key = self.key.clone();
        match which {
            Input::Find => {
                let (filter, folder) = mention(&text);
                if folder {
                    if self.working_add_folder(&filter, cx) {
                        self.working_settle_mention(w, cx);
                    }
                } else {
                    self.working_picker_add(w, cx);
                }
            }
            Input::Budget => {
                let digits: String = text.chars().filter(char::is_ascii_digit).collect();
                let budget = digits.parse::<usize>().ok().filter(|b| *b > 0);
                match self.working.desk.tray_mut(&key).set_budget(budget) {
                    Ok(()) => {
                        self.working.desk.budget = budget;
                        self.working.desk.touch();
                        self.working.fit = None;
                    }
                    Err(why) => self.working.message = Some(why.to_string()),
                }
            }
            Input::Name => self.working_name(text.trim(), cx),
            Input::Template => self.working_template(&text, cx),
            Input::Text => self.working_text_saved(text, w, cx),
        }
        self.working_reads();
        self.working_rules();
        self.working_save();
        cx.notify();
    }

    /// Adds a listed folder to the Tray. Answers whether any file joined it. A listing of this
    /// pin that holds every path under the folder serves at once, such as the whole listing of
    /// a shorter filter. Otherwise the folder itself is listed, and Return adds it once the
    /// listing arrives.
    fn working_add_folder(&mut self, folder: &str, cx: &mut Cx<P>) -> bool {
        let Some(pin) = self.working_repin() else {
            self.working.message = Some("Choose a repository to add files.".into());
            return false;
        };
        let covering = self
            .working
            .listing
            .as_ref()
            .filter(|(listed, _, more)| {
                self.working.listing_pin.as_ref() == Some(&pin) && covers(listed, *more, folder)
            })
            .map(|(_, paths, more)| (paths.clone(), *more));
        let Some((paths, more)) = covering else {
            self.working_list(pin, folder.to_owned());
            self.working.message = Some("Listing the folder. Press Return again.".into());
            cx.notify();
            return false;
        };
        let (added, _) = self.working_add_paths(&[], Some((folder, paths.as_slice(), more)));
        added > 0
    }

    fn working_name(&mut self, name: &str, cx: &mut Cx<P>) {
        let key = self.key.clone();
        match self.working.panel {
            Some(Tab::Tray) if self.working.editing == Some(Editing::Rule) => {
                self.working_save_rule(name, true, cx);
            }
            Some(Tab::Tray) => {
                let Some(repo) = self.working_repo() else {
                    self.working.message = Some("Choose a repository to keep presets.".into());
                    return;
                };
                let preset = self.working.desk.tray(&key).map(|t| t.preset(name));
                match preset {
                    Some(Ok(preset)) => match self.working.desk.presets.save(&repo, preset) {
                        Ok(()) => {
                            self.working.desk.touch();
                            self.working.message = Some(format!(
                                "Saved the preset {name}. It keeps paths and roles, never file text."
                            ));
                        }
                        Err(why) => self.working.message = Some(why.to_string()),
                    },
                    Some(Err(why)) => self.working.message = Some(why.to_string()),
                    None => self.working.message = Some("Add files to the Tray first.".into()),
                }
            }
            Some(Tab::Capture) => {
                let Some(mut capture) = self.working.capture.draft.clone() else {
                    self.working.message = Some("Write a template first.".into());
                    return;
                };
                let id: String = name
                    .to_ascii_lowercase()
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                    .collect();
                let value = {
                    let mut json = capture.to_json();
                    json["id"] = serde_json::json!(id);
                    json["title"] = serde_json::json!(name);
                    json
                };
                match Capture::parse(&value) {
                    Ok(saved) => {
                        capture = saved;
                        let chosen = format!("personal:{}", capture.id);
                        match self.working.desk.save_capture(capture) {
                            Ok(()) => {
                                self.working.capture.chosen = Some(chosen);
                                self.working.capture.draft = None;
                                self.working.message = Some(format!("Saved the capture {name}."));
                            }
                            Err(why) => self.working.message = Some(why),
                        }
                    }
                    Err(problems) => {
                        self.working.message = problems.first().map(ToString::to_string)
                    }
                }
            }
            _ => {}
        }
        cx.notify();
    }

    /// Writes a personal rule from the Text field, or shows a project rule to copy into the
    /// repository. Studio never writes repository files.
    pub(crate) fn working_save_rule(&mut self, id: &str, personal: bool, cx: &mut Cx<P>) {
        let text = self.working_text_of(Input::Text, cx);
        let globs: Vec<String> = self
            .working
            .desk
            .tray(&self.key)
            .map(|t| {
                t.files()
                    .iter()
                    .filter(|f| f.role == Role::Editable)
                    .map(|f| f.path.clone())
                    .collect()
            })
            .unwrap_or_default();
        let globs: Vec<&str> = globs.iter().map(String::as_str).collect();
        match super::rules::Rule::new(id, text.trim(), &globs, false) {
            Ok(rule) if personal => {
                let request = Request::SavePersonal {
                    kind: port::Kind::Rule,
                    name: rule.id.clone(),
                    text: rule.to_file(),
                    replace: false,
                };
                match self.port.borrow_mut().working_set_request(request) {
                    Ok(()) => {
                        self.working.message =
                            Some(format!("Saving the personal rule {}.", rule.id))
                    }
                    Err(why) => self.working.message = Some(why),
                }
            }
            Ok(rule) => {
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(rule.to_file()));
                self.working.message = Some(format!(
                    "Copied {}. Add it to the repository yourself, then review it here.",
                    rule.repo_path()
                ));
            }
            Err(why) => self.working.message = Some(format!("This rule {why}.")),
        }
    }

    /// After any change to the current Tray: a Fit plan made before it is dropped, sent files
    /// without text are read and the rules are matched again, so the chips, the estimate and the
    /// next send agree without waiting for an update.
    pub(crate) fn working_tray_changed(&mut self, cx: &mut Cx<P>) {
        self.working.fit = None;
        self.working_reads();
        self.working_rules();
        self.working_save();
        cx.notify();
    }

    /// Turns an optional rule on or off for the next send of the current Tray.
    pub(crate) fn working_toggle_rule(&mut self, rule: &str, cx: &mut Cx<P>) {
        let key = self.key.clone();
        self.working.desk.toggle_rule(&key, rule);
        self.working_tray_changed(cx);
    }

    /// Sets how one file of the current Tray takes part in the next send.
    pub(crate) fn working_set_role(&mut self, path: &str, role: Role, cx: &mut Cx<P>) {
        let key = self.key.clone();
        if let Err(why) = self.working.desk.tray_mut(&key).set_role(path, role) {
            self.working.message = Some(why.to_string());
        }
        self.working_tray_changed(cx);
    }

    pub(crate) fn working_remove_file(&mut self, path: &str, cx: &mut Cx<P>) {
        let key = self.key.clone();
        self.working.desk.tray_mut(&key).remove(path);
        self.working_tray_changed(cx);
    }

    pub(crate) fn working_remove_block(&mut self, kind: tray::BlockKind, id: &str, cx: &mut Cx<P>) {
        let key = self.key.clone();
        self.working.desk.tray_mut(&key).remove_block(kind, id);
        self.working_tray_changed(cx);
    }

    /// Empties the current Tray. Its notes stay open, because nothing was sent.
    pub(crate) fn working_clear_tray(&mut self, cx: &mut Cx<P>) {
        let key = self.key.clone();
        self.working.desk.tray_mut(&key).clear();
        self.working_tray_changed(cx);
    }

    /// Replaces the current Tray's files with a saved preset's. An untouched Tray gets one.
    pub(crate) fn working_use_preset(&mut self, preset: &tray::Preset, cx: &mut Cx<P>) {
        let key = self.key.clone();
        self.working.desk.tray_mut(&key).apply_preset(preset);
        self.working_tray_changed(cx);
    }

    /// Proposes sending the largest references as signatures. Nothing changes until Apply.
    pub(crate) fn working_fit(&mut self) {
        let key = self.key.clone();
        let fit = self.working.desk.tray(&key).map(tray::Tray::propose_fit);
        self.working.fit = None;
        self.working.message = Some(match fit {
            None => "The Tray is empty.".into(),
            Some(Fit::NoBudget) => "Set a budget first.".into(),
            Some(Fit::Fits) => "The Tray fits its budget.".into(),
            Some(Fit::Waiting { files }) => {
                format!("Waiting for {} to load.", plural(files, "file"))
            }
            Some(Fit::Stuck { over_by }) => format!(
                "Over by {}. Editable files are never demoted, so exclude a file.",
                tray::thousands(over_by)
            ),
            Some(Fit::Plan(plan)) => {
                let summary = plan.summary();
                self.working.fit = Some(plan);
                summary
            }
        });
    }

    pub(crate) fn working_apply_fit(&mut self, cx: &mut Cx<P>) {
        let key = self.key.clone();
        let Some(plan) = self.working.fit.take() else {
            return;
        };
        self.working.message = Some(match self.working.desk.tray_mut(&key).apply_fit(&plan) {
            Ok(saved) => format!("Saved ≈{} tokens.", tray::thousands(saved)),
            Err(why) => why.to_string(),
        });
        self.working_rules();
        cx.notify();
    }

    fn working_gather_notes(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let Some(task) = self.key.clone() else {
            self.working.message = Some("Open a task to gather its notes.".into());
            return;
        };
        let key = self.key.clone();
        self.working.message = Some(match self.working.desk.gather_notes(&key, &task) {
            Ok(n) => format!(
                "Gathered {} into one Tray block. They count as sent only after a real send.",
                plural(n, "note")
            ),
            Err(why) => why,
        });
        self.working_rules();
        self.working_open(Tab::Tray, w, cx);
    }

    /// `c` on the review adds a note at the reviewed lines and opens it for writing. Review
    /// state is untouched.
    fn working_add_note(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let (Some(task), Some(span)) = (self.key.clone(), self.review_span()) else {
            return;
        };
        let note = NewNote {
            task: task.clone(),
            path: span.path,
            start: span.start,
            end: span.end,
            patch: span.patch,
            body: String::new(),
            quote: span.quote,
        };
        match self.working.desk.board.add_note(&note) {
            Some(key) => {
                self.working.desk.touch();
                self.working.list = Some(items::NOTES.into());
                self.working.cursor = Some(Stop::new(&task, items::NOTES, &key));
                // An aside or another note being written keeps its own words.
                self.working_edit(Some(Editing::Note(key)), Some(""), w, cx);
                self.working_open(Tab::Lists, w, cx);
                self.working_focus_input(Input::Text, w, cx);
            }
            None => self.working.message = Some("This task holds 200 open notes.".into()),
        }
    }

    fn working_text_saved(&mut self, text: String, w: &mut Window, cx: &mut Cx<P>) {
        let Some(owner) = self.working.editing.clone() else {
            return;
        };
        // The field is shared, so ⌘↩ saves only to the owner of the tab that shows it. An aside
        // question never lands on a note, and a note's words never become an aside.
        if !self.working.panel.is_some_and(|tab| owned_by(&owner, tab)) {
            self.working.message =
                Some("Nothing was saved. These words belong to another tab.".into());
            cx.notify();
            return;
        }
        match owner {
            Editing::Aside => self.working_aside_save(&text, w, cx),
            Editing::Note(key) => {
                if let Some(task) = self.key.clone()
                    && self.working.desk.board.edit_note(&task, &key, &text)
                {
                    self.working.desk.touch();
                    self.working.editing = None;
                    self.working_load(Input::Text, "", w, cx);
                    self.working.message =
                        Some("Note saved. Gather notes to put them in the Tray.".into());
                    w.focus(&self.working.focus, cx);
                } else {
                    self.working.message =
                        Some("This note was sent or removed, so nothing was saved.".into());
                }
            }
            Editing::Param(name) => {
                if let Some(form) = &mut self.working.recipe.form {
                    self.working.recipe.problem =
                        form.set(&name, recipes::ParamValue::Text(text)).err();
                    // A refused value stays in the field to correct.
                    if self.working.recipe.problem.is_none() {
                        self.working_next_param(w, cx);
                    }
                }
            }
            Editing::Rule => {}
        }
    }

    // Recipes.

    /// What a recipe reads from the page now, in the words it would insert.
    ///
    /// The selection is the one in the request, else the lines under the review cursor. The file
    /// is the open one, else the one under review. The item is the row chosen in Lists, else the
    /// first one in this task that still needs the person. So a recipe works from wherever the
    /// person is, and the tab shows these words before anything is inserted.
    pub(crate) fn working_context(&self, cx: &App) -> recipes::Context {
        let open = self.source_path().map(str::to_owned);
        // An open file covers the review, so the lines behind it do not count.
        let span = self
            .files
            .is_none()
            .then(|| self.review_span())
            .flatten()
            .filter(|span| !span.path.is_empty());
        let selection = utf16_slice(&self.here.draft.text, &self.here.draft.selection)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .or_else(|| {
                let span = span.as_ref().filter(|s| !s.quote.trim().is_empty())?;
                let place = Location::lines(&span.path, span.start, span.end)
                    .map_or_else(|| span.path.clone(), |at| at.label());
                Some(format!("{place}\n{}", span.quote))
            });
        let board = &self.working.desk.board;
        let item = self
            .working
            .cursor
            .as_ref()
            .filter(|s| {
                self.key
                    .as_deref()
                    .is_none_or(|task| task == s.task.as_str())
            })
            .and_then(|s| board.item(s))
            .or_else(|| {
                let scope = items::Scope::Task(self.key.clone()?);
                let first = board.step(&scope, None, true, self.working_now(cx))?;
                board.item(&first.stop)
            })
            .map(|i| {
                let place = i.location.label();
                if place.is_empty() {
                    i.reason()
                } else {
                    format!("{} · {place}", i.reason())
                }
            });
        recipes::Context {
            location: open.clone(),
            selection,
            active_file: open.or_else(|| span.map(|span| span.path)),
            active_item: item,
        }
    }

    /// Insert beside a recipe: fills the draft at once when the page already has everything the
    /// recipe needs. Otherwise the form opens on the first value that is missing, ready to type.
    pub(crate) fn working_use_recipe(&mut self, line: &str, w: &mut Window, cx: &mut Cx<P>) {
        self.working.recipe = RecipeView::default();
        self.working_recipe(line, cx);
        match &self.working.recipe.form {
            Some(form) if form.blocked.is_none() => self.working_insert_recipe(w, cx),
            Some(_) => self.working_next_param(w, cx),
            None => {}
        }
    }

    /// Opens the Text field on the first required value that is still empty and takes words.
    /// With none left the field closes and focus goes to the panel.
    fn working_next_param(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let next = self.working.recipe.form.as_ref().and_then(|form| {
            form.missing
                .iter()
                .find(|name| {
                    form.plan.params.iter().any(|p| {
                        p.name == **name
                            && matches!(
                                p.kind,
                                recipes::Kind::Text { .. }
                                    | recipes::Kind::File { .. }
                                    | recipes::Kind::Binding { .. }
                            )
                    })
                })
                .cloned()
        });
        self.working_forget_params();
        match next {
            Some(name) => {
                self.working_edit(Some(Editing::Param(name)), Some(""), w, cx);
                self.working_focus_input(Input::Text, w, cx);
            }
            None => w.focus(&self.working.focus, cx),
        }
        cx.notify();
    }

    /// Ends the writing of recipe values, whose form is gone or has them now. The words of every
    /// other owner stay.
    pub(crate) fn working_forget_params(&mut self) {
        if matches!(self.working.editing, Some(Editing::Param(_))) {
            self.working.editing = None;
        }
        self.working
            .texts
            .retain(|(owner, _)| !matches!(owner, Editing::Param(_)));
    }

    /// Opens a recipe form from `/name args`, with the page's bindings read now.
    pub(crate) fn working_recipe(&mut self, line: &str, cx: &mut Cx<P>) {
        let context = self.working_context(cx);
        self.working_forget_params();
        match self.working.catalog.open(line, &context) {
            Ok(form) => {
                self.working.recipe = RecipeView {
                    form: Some(form),
                    line: line.to_owned(),
                    problem: None,
                    diff: false,
                };
            }
            Err(why) => self.working.recipe.problem = Some(why),
        }
        cx.notify();
    }

    /// Insert: the expansion replaces a typed `/name args` draft, or joins the draft as a new
    /// paragraph. It never sends, and the person can undo it.
    pub(crate) fn working_insert_recipe(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let Some(form) = &self.working.recipe.form else {
            return;
        };
        let location = self.source_path().map(str::to_owned);
        if form.is_stale(&self.working.catalog, location.as_deref()) {
            self.working.recipe.problem = Some("The recipe changed on disk. Open it again.".into());
            cx.notify();
            return;
        }
        let text = match form.insert() {
            Ok(text) => text,
            Err(why) => {
                self.working.recipe.problem = Some(why);
                cx.notify();
                return;
            }
        };
        if self.busy() || self.here.queue_edit.is_some() || self.here.draft.oversized() {
            self.working.recipe.problem = Some("Finish the current edit, then insert.".into());
            return;
        }
        self.changed(cx);
        let typed = self.here.draft.text.trim() == self.working.recipe.line.trim();
        let done = if typed {
            let end = text.encode_utf16().count();
            self.here.draft.text = text;
            self.here.draft.selection = end..end;
            self.load_editor(w, cx);
            self.save(&self.key.clone());
            true
        } else {
            let sep = if self.editor.text(cx).is_empty() {
                ""
            } else {
                "\n\n"
            };
            let added = self.editor.append_paragraph(&format!("{sep}{text}"), w, cx);
            if added {
                self.changed(cx);
            }
            added
        };
        if done {
            self.working.recipe = RecipeView::default();
            self.working_forget_params();
            self.here.message = Some("Recipe inserted into your request. Nothing was sent.".into());
            self.working_hide(w, cx);
            self.editor.focus(w, cx);
        } else {
            self.working.recipe.problem = Some("The request has no room for this recipe.".into());
        }
        cx.notify();
    }

    /// Tab on a draft that is exactly `/name args` for a known recipe opens its form.
    pub(crate) fn working_slash(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        let line = self.here.draft.text.trim().to_owned();
        let Ok(invocation) = recipes::Invocation::parse(&line) else {
            return false;
        };
        let location = self.source_path().map(str::to_owned);
        if self
            .working
            .catalog
            .resolve(&invocation.name, location.as_deref())
            .is_none()
        {
            return false;
        }
        self.working_open(Tab::Recipes, w, cx);
        self.working_recipe(&line, cx);
        true
    }

    // Capture.

    /// Every capture the person can use: the Surface's, then their own.
    pub(crate) fn working_captures(&self) -> Vec<(String, Capture)> {
        let surface = self
            .surfaces
            .bundle()
            .manifest
            .working
            .captures
            .iter()
            .map(|c| (format!("surface:{}", c.id), c.clone()));
        let personal = self
            .working
            .desk
            .captures
            .iter()
            .map(|c| (format!("personal:{}", c.id), c.clone()));
        surface.chain(personal).collect()
    }

    fn working_capture(&self) -> Option<Capture> {
        let chosen = self.working.capture.chosen.as_deref();
        match chosen {
            Some("draft") => self.working.capture.draft.clone(),
            Some(id) => self
                .working_captures()
                .into_iter()
                .find(|(c, _)| c == id)
                .map(|(_, c)| c),
            None => None,
        }
    }

    fn working_template(&mut self, text: &str, cx: &mut Cx<P>) {
        let value =
            serde_json::json!({ "id": "draft", "title": "New capture", "template": text.trim() });
        match Capture::parse(&value) {
            Ok(capture) => {
                self.working.capture.draft = Some(capture);
                self.working.capture.chosen = Some("draft".into());
                self.working.capture.problem = None;
                self.working_scan(cx);
            }
            Err(problems) => {
                self.working.capture.problem = problems.first().map(ToString::to_string)
            }
        }
    }

    /// Reads the terminal once and shows the rows. Nothing reaches a list until the person
    /// saves, and a refresh is always this same manual read.
    pub(crate) fn working_scan(&mut self, cx: &mut Cx<P>) {
        let Some(capture) = self.working_capture() else {
            self.working.capture.problem = Some("Choose a capture or write a template.".into());
            return;
        };
        #[cfg(unix)]
        let text = self.terminal_text(self.working.capture.selection, CAPTURE_LINES, cx);
        #[cfg(not(unix))]
        let text: Result<String, &'static str> = {
            let _ = CAPTURE_LINES;
            Err("Local terminals are unavailable here.")
        };
        match text {
            Ok(text) => {
                self.working.capture.scan = Some(capture.scan(&text));
                self.working.capture.problem = None;
            }
            Err(why) => self.working.capture.problem = Some(why.into()),
        }
        cx.notify();
    }

    /// Publishes the previewed rows into the task's list for this capture.
    pub(crate) fn working_publish(&mut self, cx: &mut Cx<P>) {
        let (Some(task), Some(capture), Some(scan)) = (
            self.key.clone(),
            self.working_capture(),
            self.working.capture.scan.clone(),
        ) else {
            self.working.capture.problem = Some("Open a task and preview rows first.".into());
            return;
        };
        let published = self.working.desk.publish_scan(&task, &capture, &scan, "");
        self.working.list = Some(desk::capture_list(&capture));
        self.working.message = Some(format!(
            "{} new, {} again, {} changed, {} resolved.",
            published.new, published.repeated, published.changed, published.resolved
        ));
        self.working_save();
        cx.notify();
    }

    /// Insert rerun: pastes the row's quoted words into the terminal without a newline.
    pub(crate) fn working_rerun(&mut self, index: usize, w: &mut Window, cx: &mut Cx<P>) {
        let (Some(capture), Some(row)) = (
            self.working_capture(),
            self.working
                .capture
                .scan
                .as_ref()
                .and_then(|s| s.rows.get(index))
                .cloned(),
        ) else {
            return;
        };
        let insert = match capture.insert(&row) {
            Ok(insert) => insert,
            Err(why) => {
                self.working.capture.problem = Some(why.to_string());
                cx.notify();
                return;
            }
        };
        #[cfg(unix)]
        let pasted = self.terminal_paste(&insert.text, w, cx);
        #[cfg(not(unix))]
        let pasted: Result<(), &'static str> = {
            let _ = (&insert, w);
            Err("Local terminals are unavailable here.")
        };
        match pasted {
            Ok(()) => {
                self.working.message =
                    Some("Pasted into the terminal. Press Return there to run it.".into())
            }
            Err(why) => self.working.capture.problem = Some(why.into()),
        }
        cx.notify();
    }

    // Compare.

    fn working_compare_open(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.key.is_none() {
            self.working.message = Some("Open a task to compare it.".into());
            return;
        }
        // Opening the tab makes the open task's comparison, however it is opened.
        self.working_open(Tab::Compare, w, cx);
    }

    /// Makes sure the comparison belongs to the open task. A comparison begun in another task
    /// is replaced, and the reads it still waited for are dropped. Answers whether there is one.
    fn working_compare_view(&mut self) -> bool {
        let Some(task) = self.key.clone() else {
            return false;
        };
        if self.working.compare.as_ref().is_none_or(|c| c.a != task) {
            self.working_supersede(|want| matches!(want, Want::Compare { .. }));
            self.working.compare = Some(CompareView {
                a: task,
                b: None,
                sets: BTreeMap::new(),
                comparison: None,
                compared: None,
                view: compare::View::default(),
                problem: None,
                problem_for: None,
            });
        }
        true
    }

    /// The diff blob of each task's current candidate, for the tasks that have one.
    fn working_candidates(&self, tasks: &[&str]) -> Vec<(String, String)> {
        let live = self.port.borrow();
        tasks
            .iter()
            .filter_map(|id| live.model().task(id))
            .filter_map(|t| Some((t.id.clone(), t.candidate.as_ref()?.diff.clone())))
            .collect()
    }

    /// Reads both tasks' verified changes. Neither patch is written and review is untouched. A
    /// change set is reused only while its task's candidate is the one it was read from, and a
    /// read for an earlier candidate is superseded, so its late answer is dropped.
    pub(crate) fn working_compare_with(&mut self, other: &str, cx: &mut Cx<P>) {
        if !self.working_compare_view() {
            return;
        }
        let a = self
            .working
            .compare
            .as_ref()
            .map(|c| c.a.clone())
            .unwrap_or_default();
        let wanted = self.working_candidates(&[a.as_str(), other]);
        let Some(view) = &mut self.working.compare else {
            return;
        };
        view.b = Some(other.to_owned());
        view.comparison = None;
        view.compared = None;
        view.problem = None;
        view.problem_for = None;
        if wanted.len() < 2 || a == other {
            view.fail(
                "Both tasks need changes to compare.".into(),
                self.port.borrow().model(),
            );
            cx.notify();
            return;
        }
        let mut problem = None;
        for (task, digest) in &wanted {
            if view.sets.get(task).is_some_and(|(read, _)| read == digest) {
                continue;
            }
            view.sets.remove(task);
            let asked = self
                .working
                .pending
                .iter()
                .any(|(_, want)| matches!(want, Want::Compare { a: x, task: t, digest: d } if *x == a && t == task && d == digest));
            if asked {
                continue;
            }
            match self.port.borrow_mut().read_text(digest) {
                Ok(ticket) => self.working.pending.push((
                    ticket,
                    Want::Compare {
                        a: a.clone(),
                        task: task.clone(),
                        digest: digest.clone(),
                    },
                )),
                Err(why) => problem = Some(why),
            }
        }
        if let Some(why) = problem {
            view.fail(why, self.port.borrow().model());
        }
        // A read still waiting for an earlier candidate of either task is spent.
        self.working_supersede(|want| {
            matches!(want, Want::Compare { task, digest, .. } if wanted.iter().any(|(t, d)| t == task && d != digest))
        });
        self.working_compare_ready();
        cx.notify();
    }

    /// Compares once both change sets were read from the tasks' current candidates.
    fn working_compare_ready(&mut self) {
        let Some(view) = &mut self.working.compare else {
            return;
        };
        let Some(b) = view.b.clone() else { return };
        let fresh = {
            let live = self.port.borrow();
            let digest = |id: &str| {
                live.model()
                    .task(id)
                    .and_then(|t| t.candidate.as_ref())
                    .map(|c| c.diff.clone())
            };
            let kept = |id: &str| {
                view.sets
                    .get(id)
                    .is_some_and(|(read, _)| Some(read) == digest(id).as_ref())
            };
            kept(&view.a) && kept(&b)
        };
        if !fresh {
            return;
        }
        let (Some((from_a, a)), Some((from_b, b))) = (view.sets.get(&view.a), view.sets.get(&b))
        else {
            return;
        };
        let comparison = Comparison::new(a, b);
        view.compared = Some((from_a.clone(), from_b.clone()));
        // Only this comparison's rows resolve, so overlaps found against another task stay open.
        self.working.desk.sync_compare(&comparison);
        view.comparison = Some(comparison);
    }

    /// Whether the open task's comparison is current. See [`CompareView::is_current`].
    fn working_compare_current(&self) -> bool {
        let task = self.key.as_deref();
        let live = self.port.borrow();
        self.working
            .compare
            .as_ref()
            .is_some_and(|v| task == Some(v.a.as_str()) && v.is_current(live.model()))
    }

    /// Keeps the open task's comparison on the tasks' current candidates while its tab is shown.
    /// A comparison made from changes that either task replaced is read again for the task
    /// already chosen, so nobody has to choose it twice. A read already asked for a current
    /// candidate is awaited. A problem holds while both tasks keep the candidates, or the lack
    /// of one, that it was said for, so an update never reads in a loop. Once either task gains,
    /// loses or replaces its candidate, the problem is obsolete and the comparison is made again.
    /// Nothing is written and review is untouched.
    fn working_compare_follow(&mut self, cx: &mut Cx<P>) {
        let Some(view) = self.working.compare.as_ref() else {
            return;
        };
        let Some(b) = view.b.clone() else { return };
        if self.key.as_deref() != Some(view.a.as_str()) {
            return;
        }
        let shown_stale = view.comparison.is_some() && !self.working_compare_current();
        let obsolete = view.problem.is_some()
            && view.problem_for != Some(view.inputs(self.port.borrow().model()));
        // An obsolete problem is made again even when both change sets are already read, so a
        // candidate that comes back shows its rows without another read.
        if !shown_stale && !obsolete {
            if view.comparison.is_some() || view.problem.is_some() {
                return;
            }
            let a = view.a.clone();
            let wanted = self.working_candidates(&[a.as_str(), b.as_str()]);
            // A task left without changes is said once, through the problem it sets.
            let waiting = wanted.len() == 2
                && wanted.iter().all(|(task, digest)| {
                    view.sets.get(task).is_some_and(|(read, _)| read == digest)
                        || self
                            .working
                            .pending
                            .iter()
                            .any(|(_, want)| matches!(want, Want::Compare { a: x, task: t, digest: d } if *x == a && t == task && d == digest))
                });
            if waiting {
                return;
            }
        }
        self.working_compare_with(&b, cx);
    }

    pub(crate) fn working_prefer(&mut self, cx: &mut Cx<P>) {
        let task = self.key.clone();
        // Prefer marks only the comparison that is shown, never one of changes that are gone.
        let current = self.working_compare_current();
        let Some(view) = self
            .working
            .compare
            .as_ref()
            .filter(|v| current && task.as_deref() == Some(v.a.as_str()))
        else {
            return;
        };
        let (Some(comparison), Some(path)) = (&view.comparison, view.view.path.clone()) else {
            return;
        };
        let side = view.view.side;
        let now = self.working.desk.prefer.preferred(comparison, &path);
        let next = if now == Some(side) { None } else { Some(side) };
        if self.working.desk.prefer.prefer(comparison, &path, next) {
            self.working.desk.touch();
            self.working_save();
        }
        cx.notify();
    }

    // Aside.

    fn working_aside_open(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let Some(task) = self.key.clone() else {
            self.working.message = Some("Open a task to ask an aside about it.".into());
            return;
        };
        let mut citations: Vec<(Citation, bool)> = Vec::new();
        {
            let live = self.port.borrow();
            if let Some(t) = live.model().task(&task) {
                let label = format!("Request r{}", t.revision);
                citations.push((
                    Citation::new(&task, &format!("request:{}", t.revision), &label, &t.text),
                    true,
                ));
            }
        }
        let board = &self.working.desk.board;
        let chosen: Vec<Stop> = match (&self.working.labels, self.working.shown_list(&task)) {
            (Some(labels), Some(list)) if !labels.selected().is_empty() => labels
                .selected()
                .iter()
                .map(|k| Stop::new(&task, &list, k))
                .collect(),
            _ => self.working.cursor.clone().into_iter().collect(),
        };
        for stop in chosen {
            if let Some(item) = board.item(&stop) {
                citations.push((Citation::of_stop(&stop, item), true));
            }
        }
        self.working.aside = Some(citations);
        // A note or recipe value being written keeps its own words for its own tab.
        self.working_edit(Some(Editing::Aside), Some(""), w, cx);
        self.working_open(Tab::Aside, w, cx);
        self.working_focus_input(Input::Text, w, cx);
    }

    /// Saves the aside as a draft for new work. The running task and its draft stay exactly as
    /// they were, and nothing is created until the person sends it.
    pub(crate) fn working_aside_save(&mut self, question: &str, w: &mut Window, cx: &mut Cx<P>) {
        let Some(citations) = &self.working.aside else {
            return;
        };
        if self.key.is_none() {
            return;
        }
        let chosen: Vec<Citation> = citations
            .iter()
            .filter(|(_, keep)| *keep)
            .map(|(c, _)| c.clone())
            .collect();
        let text = items::aside_draft(&chosen, question);
        if text.len() > MAX_TEXT_BYTES {
            self.working.message = Some("Shorten the aside to 16 KiB.".into());
            return;
        }
        let target = {
            let live = self.port.borrow();
            let model = live.model();
            self.current(model)
                .and_then(|t| model.repo(&t.plan.repo))
                .map(|r| (r.id.clone(), r.base.clone()))
        };
        let port = self.port.clone();
        let place = self
            .history
            .entry(None)
            .or_insert_with(|| crate::Place::open(&*port.borrow(), &None));
        if !place.draft.text.trim().is_empty() {
            place.stash.push(place.draft.clone());
            if !crate::valid_stash(&place.stash) {
                place.stash.pop();
                self.working.message = Some(
                    "New work already holds a draft and a full stash. Send or clear it first."
                        .into(),
                );
                cx.notify();
                return;
            }
        }
        let end = text.encode_utf16().count();
        place.draft.text = text;
        place.draft.selection = end..end;
        place.draft.reversed = false;
        place.draft.follow_up = false;
        place.draft.line = None;
        if target.is_some() {
            place.draft.target = target;
        }
        self.save(&None);
        self.working.aside = None;
        self.working.editing = None;
        self.working_load(Input::Text, "", w, cx);
        self.working.message = Some("Aside saved as a draft in New work. Nothing was sent.".into());
        self.working_hide(w, cx);
    }

    // Layout.

    /// The leaf whose content draws in `node`'s place after the person's swaps for this width
    /// class. Safe layout and an empty overlay draw every leaf in its own place, so the layout's
    /// rectangles stay exactly the Surface's.
    pub(crate) fn working_partner<'a>(
        &self,
        frame: &'a crate::surface::render::Frame,
        node: &'a crate::surface::layout::Node,
    ) -> &'a crate::surface::layout::Node {
        // A panel that stands in for the page takes the place of the whole layout. One leaf
        // answers for all of it, so nothing behind the panel is drawn or takes focus.
        if !node.leaf() && self.working_whole(frame) {
            let mut first = None;
            node.walk(&mut |n| {
                if first.is_none() && n.leaf() {
                    first = Some(n);
                }
            });
            return first.unwrap_or(node);
        }
        if self.surfaces.safe || !node.leaf() {
            return node;
        }
        let Some(swaps) = self
            .working
            .desk
            .overlay
            .surfaces
            .get(frame.bundle.id())
            .map(|s| s.swaps.get(frame.class))
        else {
            return node;
        };
        if swaps.is_empty() {
            return node;
        }
        // Where each drawn leaf's content ends up, following the swaps in order. A swap waits
        // while either leaf has no room on screen, exactly as the overlay swapped the
        // rectangles. So a hidden terminal never trades places with the conversation, even when
        // the person swapped them while it was shown. A swap moves only rectangles with room,
        // so a leaf that has none now never had one to trade.
        let mut place: Vec<(String, String)> = frame
            .leaf_rects()
            .filter(|(_, rect)| shown(rect))
            .map(|(id, _)| (id.clone(), id.clone()))
            .collect();
        for (a, b) in swaps {
            let i = place.iter().position(|(content, _)| content == a);
            let j = place.iter().position(|(content, _)| content == b);
            if let (Some(i), Some(j)) = (i, j) {
                let spot = place[i].1.clone();
                place[i].1 = std::mem::replace(&mut place[j].1, spot);
            }
        }
        let Some(content) = place
            .iter()
            .find(|(_, at)| *at == node.id)
            .map(|(content, _)| content.clone())
        else {
            return node;
        };
        if content == node.id {
            return node;
        }
        let Some((layout, _)) = frame.bundle.manifest.layouts.pick(frame.class) else {
            return node;
        };
        let mut found = None;
        layout.root.walk(&mut |n| {
            if n.id == content {
                found = Some(n);
            }
        });
        found.unwrap_or(node)
    }

    // Sending.

    /// The words that Send carries for the current draft, with the Tray's manifest after them,
    /// and what the send takes from the Tray once the host accepts it. The rules are matched
    /// again first, so a send never carries a rule for a file that left. The error is why Send
    /// is disabled.
    pub(crate) fn working_compose(
        &mut self,
        text: &str,
    ) -> Result<(String, Option<Carried>), String> {
        self.working_rules();
        let (text, manifest) = self.working.desk.compose(&self.key, text)?;
        Ok((
            text,
            manifest.map(|m| self.working.desk.carry(&self.key, m)),
        ))
    }

    /// The Tray for a host that takes it beside the words, and what the send takes from it. The
    /// words keep their own limit and never change. Rules are matched again first here too.
    pub(crate) fn working_attach(&mut self) -> Result<Option<(TrayContents, Carried)>, String> {
        self.working_rules();
        let manifest = self.working.desk.manifest(&self.key)?;
        Ok(manifest.map(|m| {
            let contents = TrayContents::new(m.entries.clone());
            (contents, self.working.desk.carry(&self.key, m))
        }))
    }

    /// After the host accepted a send: notes it carried count as sent, its edit set is kept and
    /// what it took leaves its Tray. What the person gathered while it was in flight stays.
    pub(crate) fn working_sent(&mut self, key: &Key, task: &str, carried: &Carried, text: &str) {
        let notes = self.working.desk.settle(key, task, carried, text);
        if notes > 0 {
            self.working.message = Some(format!("{} marked sent.", plural(notes, "note")));
        }
        if *key == self.key {
            self.working.fit = None;
        }
        self.working_rules();
        self.working_save();
    }
}

fn plural(n: usize, noun: &str) -> String {
    if n == 1 {
        format!("1 {noun}")
    } else {
        format!("{n} {noun}s")
    }
}

/// The listing filter of a typed mention, and whether it names a folder: `@crates/ui/` lists
/// `crates/ui`. Only one leading `@` is the marker, as [`tray::strip_mention`] says, so
/// `@@scope/` lists the folder `@scope`. The filter has already lost its marker, so it goes
/// to [`tray::expand_path`] and never back through [`tray::expand_folder`].
fn mention(typed: &str) -> (String, bool) {
    let text = tray::strip_mention(typed);
    match text.strip_suffix('/') {
        Some(folder) if !folder.is_empty() => (folder.to_owned(), true),
        _ => (text.to_owned(), false),
    }
}

/// The Find text for a file list filter. The list's filter is already a path, because the `@`
/// that opened it was removed. A filter that starts with `@` gets one marker back, so
/// [`mention`] lists `@scope/` as `@scope` and not as `scope`. Other filters stay as they are.
fn marked(filter: &str) -> String {
    let start = filter.trim_start();
    if start.starts_with('@') {
        format!("@{start}")
    } else {
        filter.to_owned()
    }
}

/// Whether a listing made for `listed` holds every path that `filter` lists. The approved
/// reader lists the paths that contain the filter, ignoring ASCII case, as the file list checks.
/// So a whole listing of `c` covers `crates/ui`, and a cut listing covers only its own filter.
fn covers(listed: &str, more: bool, filter: &str) -> bool {
    listed == filter
        || (!more
            && !listed.is_empty()
            && listed.is_ascii()
            && filter.is_ascii()
            && filter
                .to_ascii_lowercase()
                .contains(&listed.to_ascii_lowercase()))
}

/// The ids of layout leaves and the leaf that holds the conversation, for labels and swaps.
impl crate::surface::render::Frame {
    pub(crate) fn leaf_target(&self, id: &str) -> Option<String> {
        let layout = self.bundle.manifest.layouts.pick(self.class)?.0;
        let mut found = None;
        layout.root.walk(&mut |node| {
            if node.id == id {
                found = match &node.tree {
                    Tree::Part { part, .. } => Some(format!("part:{}", part.name())),
                    Tree::View { view } => Some(format!("view:{view}")),
                    _ => None,
                };
            }
        });
        found
    }

    pub(crate) fn leaf_title(&self, id: &str) -> Option<String> {
        let layout = self.bundle.manifest.layouts.pick(self.class)?.0;
        let mut found = None;
        layout.root.walk(&mut |node| {
            if node.id == id {
                found = Some(node.label());
            }
        });
        found
    }

    pub(crate) fn focused_leaf(&self) -> Option<String> {
        let layout = self.bundle.manifest.layouts.pick(self.class)?.0;
        let mut found = None;
        layout.root.walk(&mut |node| {
            if found.is_none()
                && matches!(
                    node.tree,
                    Tree::Part {
                        part: Part::Conversation | Part::Composer,
                        ..
                    }
                )
            {
                found = Some(node.id.clone());
            }
        });
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_name_folders_only_with_a_trailing_slash() {
        assert_eq!(mention("@crates/ui/"), ("crates/ui".to_owned(), true));
        assert_eq!(mention("lib.rs"), ("lib.rs".to_owned(), false));
        assert_eq!(mention("@/"), ("/".to_owned(), false));
    }

    #[test]
    fn the_picker_draws_a_window_that_follows_its_cursor() {
        assert_eq!(picker_window(0, 50, 40), 0..40);
        assert_eq!(
            picker_window(45, 50, 40),
            10..50,
            "row 45 is drawn, and the window stays full"
        );
        assert_eq!(
            picker_window(30, 100, 40),
            10..50,
            "the cursor sits in the middle"
        );
        assert_eq!(picker_window(99, 100, 40), 60..100);
        assert_eq!(picker_window(3, 5, 40), 0..5, "a short list is drawn whole");
        assert_eq!(picker_window(0, 0, 40), 0..0);
        for cursor in 0..120 {
            let window = picker_window(cursor, 120, 40);
            assert!(
                window.contains(&cursor) && window.len() == 40,
                "cursor {cursor} in {window:?}"
            );
        }
    }

    #[test]
    fn only_a_whole_listing_of_a_shorter_filter_covers_a_folder() {
        assert!(
            covers("c", false, "crates/ui"),
            "a whole listing of c holds every path under crates/ui"
        );
        assert!(
            covers("C", false, "crates/ui"),
            "the reader ignores ASCII case"
        );
        assert!(
            covers("crates/ui", true, "crates/ui"),
            "a cut listing still serves its own filter"
        );
        assert!(
            !covers("c", true, "crates/ui"),
            "a cut listing may lack some of them"
        );
        assert!(
            !covers("crates/ui", false, "c"),
            "a longer filter lists fewer paths"
        );
        assert!(
            !covers("", false, "crates/ui"),
            "an empty filter is never narrowed"
        );
        assert!(
            !covers("é", false, "café"),
            "non-ASCII text is matched by the reader"
        );
    }

    #[test]
    fn only_one_marker_is_stripped_so_a_scoped_folder_lists_itself() {
        assert_eq!(mention("@scope/"), ("scope".to_owned(), true));
        assert_eq!(mention(" @@scope/ "), ("@scope".to_owned(), true));
        assert_eq!(mention("@@scope"), ("@scope".to_owned(), false));
        assert_eq!(
            mention("@@@x/"),
            ("@@x".to_owned(), true),
            "a folder named @@x keeps both"
        );
        assert_eq!(
            mention("scope/"),
            ("scope".to_owned(), true),
            "no marker, no change"
        );
        assert_eq!(mention("@@/"), ("@".to_owned(), true));
        // Return lists a folder again as `@{folder}/`, which names the same folder.
        for folder in ["scope", "@scope", "@@x", "crates/ui"] {
            assert_eq!(mention(&format!("@{folder}/")), (folder.to_owned(), true));
        }
    }

    #[test]
    fn a_file_list_filter_keeps_its_own_at_when_it_moves_to_the_tray() {
        // The file list's filter already lost the `@` that opened it.
        assert_eq!(marked("@scope/"), "@@scope/");
        assert_eq!(marked("@@x/"), "@@@x/");
        assert_eq!(marked(" @a.ts"), "@@a.ts");
        assert_eq!(
            marked("crates/ui/"),
            "crates/ui/",
            "a plain filter is shown as it is"
        );
        assert_eq!(marked("lib.rs"), "lib.rs");
        assert_eq!(marked(""), "");
        for (filter, listed) in [
            ("@scope/", "@scope"),
            ("scope/", "scope"),
            ("@@x/", "@@x"),
            ("lib.rs", "lib.rs"),
        ] {
            assert_eq!(
                mention(&marked(filter)).0,
                listed,
                "{filter} lists {listed}"
            );
        }
    }

    #[test]
    fn every_way_to_add_a_folder_gathers_only_that_folder() {
        let listed = ["@scope/a.ts", "scope/b.ts", "@@x/c.ts", "crates/ui/lib.rs"];
        // What `working_add_paths` does with the folder it is given.
        let add = |folder: &str| -> Vec<String> {
            tray::expand_path(folder.trim_end_matches('/'), &listed, false)
                .unwrap()
                .members
        };
        // Typed in Add files, then Return.
        let typed = |text: &str| -> Vec<String> {
            let (folder, is_folder) = mention(text);
            assert!(is_folder, "{text} names a folder");
            add(&folder)
        };
        assert_eq!(typed("@@scope/"), ["@scope/a.ts"]);
        assert_eq!(typed("@scope/"), ["scope/b.ts"]);
        assert_eq!(typed("@@@x/"), ["@@x/c.ts"]);
        assert_eq!(typed("@crates/ui/"), ["crates/ui/lib.rs"]);
        // The file list's ⌘↩ passes its filter, which is already a path.
        assert_eq!(add("@scope/"), ["@scope/a.ts"]);
        assert_eq!(add("scope/"), ["scope/b.ts"]);
        assert_eq!(add("@@x/"), ["@@x/c.ts"]);
        // The file list moved to the Tray's picker, then Return.
        for (filter, member) in [
            ("@scope/", "@scope/a.ts"),
            ("scope/", "scope/b.ts"),
            ("@@x/", "@@x/c.ts"),
        ] {
            assert_eq!(
                typed(&marked(filter)),
                [member],
                "{filter} from the file list"
            );
        }
    }

    #[test]
    fn utf16_offsets_select_whole_characters() {
        let text = "a😀bc";
        assert_eq!(utf16_slice(text, &(1..3)), Some("😀"));
        assert_eq!(utf16_slice(text, &(3..5)), Some("bc"));
        assert_eq!(utf16_slice(text, &(0..0)), Some(""));
        assert_eq!(
            utf16_slice(text, &(2..3)),
            None,
            "half a surrogate pair is no text"
        );
    }
}
