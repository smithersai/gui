//! The working page's side of Surfaces: which Surface is active, the fields and timers of its
//! mounted views, and the route from every trigger through the engine to the port or to one of
//! Studio's own typed methods. A Surface gains no authority here that the person does not have.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::time::Duration;

use gpui::{
    Entity, FocusHandle, Focusable, KeyDownEvent, ScrollHandle, Subscription,
    UniformListScrollHandle, Window, prelude::*,
};
use serde_json::{Map, Value, json};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode, Selection};

use super::expr::{self, Fuel, Scope};
use super::ir::{Bundle, Grant, Kind, Studio};
use super::layout::{self, Class, Node, Part, Tree};
use super::reduce::{self, Mismatch};
use super::runtime::{Destination, Effect, Engine};
use super::slots::{self, Content, SlotName};
use super::{
    Answer, CODING, Catalog, DraftCard, Handler, Listing, Origin, Place, Problem, Reason, Reply,
    Request, Scope as Choice, Snapshot, Source, Trigger, instance_of, resolve,
};
use crate::workspace::View;
use crate::{Cx, Model, Port, Sheet, Task, WorkingPage};

/// What quitting would lose, and the question before it. It reads the private fields here.
#[path = "leave.rs"]
mod leave;

/// The Surface in use and why.
#[derive(Clone, Debug)]
pub(crate) struct Active {
    pub(crate) listing: Listing,
    pub(crate) reason: Reason,
    pub(crate) instance: String,
    pub(crate) skipped: Vec<String>,
}

/// A flow's request to run a command, as the decision sheet shows it. Everything but the step's
/// title and command comes from the call that started the flow, never from the place that is open
/// when the question arrives, so the command runs where the flow was started or not at all.
#[derive(Clone, Debug)]
pub(crate) struct Ask {
    pub(crate) execution: String,
    pub(crate) step: String,
    pub(crate) title: String,
    pub(crate) command: Vec<String>,
    pub(crate) instance: String,
    pub(crate) surface: String,
    pub(crate) version: String,
    pub(crate) hash: String,
    pub(crate) base: u64,
    pub(crate) repo: Option<String>,
}

/// The install sheet. It shows exactly the bundle with this hash.
pub(crate) struct Install {
    pub(crate) source: Source,
    pub(crate) bundle: Rc<Bundle>,
    pub(crate) develop: bool,
    pub(crate) previous: Option<Rc<Bundle>>,
}

struct Field {
    entity: Entity<Composer>,
    /// The text that the state gave this field or took from it. Other text in it is not sent yet.
    loaded: String,
    _events: Subscription,
}

#[derive(Default)]
pub(crate) struct Form {
    pub(crate) value: Map<String, Value>,
    pub(crate) errors: Vec<Mismatch>,
    /// The values that the form started with or was last sent with. What differs is not sent yet.
    sent: Map<String, Value>,
}

/// Text on its way from a field to its binding. It names the instance, version and context of the
/// moment it was typed, so wherever the person goes before the debounce ends, the edit lands in
/// the state it was typed for.
struct Typed {
    key: String,
    view: String,
    el: String,
    hash: String,
    instance: String,
    context: Value,
    text: String,
    /// The debounce ended while a flow ran. The text goes out when the flow ends.
    due: bool,
    _timer: gpui::Task<()>,
}

/// What a person typed and did not send yet in one instance, kept while another one is open.
#[derive(Default)]
struct Drafts {
    forms: HashMap<String, Form>,
    /// Text of inputs that wait for Return, by field key.
    unsent: HashMap<String, String>,
}

/// Instances whose unsent drafts this window keeps. The oldest leave first.
const MAX_PARKED: usize = 32;

/// Waiting bindings at which a timer skips its turn, so ticks never take the whole queue from the
/// person.
const TIMER_ROOM: usize = 32;

static NOTHING: Value = Value::Null;

/// Where the text of a mounted field comes from.
enum Origins {
    State(String),
    Form { form: String, name: String },
}

struct Wanted {
    key: String,
    label: String,
    placeholder: String,
    from: Origins,
}

struct Ticker {
    /// The version and the field key, as `Surfaces::timers` names a running timer.
    key: String,
    view: String,
    el: String,
    every: u32,
    running: Value,
}

/// What a frame needs from the mounted views, found in one walk for each version and set of
/// views. A view can have 4,000 elements, and every frame asks.
#[derive(Default)]
struct Index {
    hash: String,
    mounted: BTreeSet<String>,
    scrolls: HashSet<String>,
    lists: HashSet<String>,
    grids: HashSet<String>,
    fields: Vec<Wanted>,
    /// The keys of `fields`.
    keys: HashSet<String>,
    /// Each form with the values it starts with.
    forms: Vec<(String, Map<String, Value>)>,
    timers: Vec<Ticker>,
}

impl Index {
    fn of(bundle: &Bundle, mounted: &BTreeSet<String>) -> Self {
        let mut out = Self {
            hash: bundle.hash.clone(),
            mounted: mounted.clone(),
            scrolls: HashSet::from(["part:changes".to_owned(), "part:my-view".to_owned()]),
            ..Self::default()
        };
        for id in mounted {
            let Some(Ok(view)) = bundle.views.get(id) else {
                continue;
            };
            view.root.walk(&mut |el| {
                let key = || field_key(id, &el.key, None);
                match &el.kind {
                    Kind::Scroll { .. } => {
                        out.scrolls.insert(key());
                    }
                    // A table that runs steps is also one keyboard stop for its rows.
                    Kind::Table { on, .. } => {
                        if !on.is_empty() {
                            out.grids.insert(key());
                        }
                        out.lists.insert(key());
                    }
                    Kind::Cellgrid { .. } => {
                        out.grids.insert(key());
                    }
                    // So is a list that runs steps.
                    Kind::List { on, .. } if !on.is_empty() => {
                        out.grids.insert(key());
                    }
                    Kind::Input {
                        bind,
                        label,
                        placeholder,
                        ..
                    } => out.fields.push(Wanted {
                        key: key(),
                        label: label.clone(),
                        placeholder: placeholder.clone(),
                        from: Origins::State(bind.clone()),
                    }),
                    Kind::Form { fields, .. } => {
                        let start = fields
                            .iter()
                            .map(|f| (f.name.clone(), reduce::default_of(&f.schema)))
                            .collect();
                        out.forms.push((key(), start));
                        for f in fields {
                            if f.schema.get("type").and_then(Value::as_str) == Some("string")
                                && f.schema.get("enum").is_none()
                            {
                                let title = f.schema.get("title").and_then(Value::as_str);
                                out.fields.push(Wanted {
                                    key: field_key(id, &el.key, Some(&f.name)),
                                    label: title.unwrap_or(f.name.as_str()).to_owned(),
                                    placeholder: String::new(),
                                    from: Origins::Form {
                                        form: key(),
                                        name: f.name.clone(),
                                    },
                                });
                            }
                        }
                    }
                    Kind::Timer { every, running, .. } => out.timers.push(Ticker {
                        key: format!("{}{SEP}{}", bundle.hash, key()),
                        view: id.clone(),
                        el: el.key.clone(),
                        every: *every,
                        running: running.clone(),
                    }),
                    _ => {}
                }
            });
        }
        out.keys = out.fields.iter().map(|f| f.key.clone()).collect();
        out
    }
}

/// What the Layouts sheet has open. It starts closed each time the sheet opens.
#[derive(Default)]
pub(crate) struct Chooser {
    /// Examples and authoring are shown.
    pub(crate) more: bool,
    /// The layout whose further choices are shown.
    pub(crate) options: Option<String>,
}

pub(crate) struct Surfaces {
    coding: Listing,
    pub(crate) catalog: Catalog,
    pub(crate) engine: Engine,
    pub(crate) preview: Option<Listing>,
    /// Where the preview came from, so its banner can offer to install exactly that.
    pub(crate) previewed: Option<Source>,
    /// Studio's own layout until the person leaves safe mode.
    pub(crate) safe: bool,
    /// Bundles whose state could not open in this window, by hash.
    broken: HashMap<String, String>,
    pub(crate) active: Active,
    /// A new version waits for running flows of the one on screen to finish. Until then the old
    /// version stays in use for this place, and the engine decides which actions wait.
    pub(crate) staged: bool,
    pub(crate) mounted: BTreeSet<String>,
    pub(crate) tabs: HashMap<String, usize>,
    fields: HashMap<String, Field>,
    pub(crate) forms: HashMap<String, Form>,
    timers: HashMap<String, (u32, gpui::Task<()>)>,
    /// In the order of the last key press in each field.
    typed: Vec<Typed>,
    unsent: HashMap<String, String>,
    parked: VecDeque<(String, Drafts)>,
    /// Instances whose last save the port refused or could not write.
    failed: BTreeSet<String>,
    index: Rc<Index>,
    /// Another instance opened in this frame, so every field shows its text anew.
    moved: bool,
    pub(crate) chooser: Chooser,
    pub(crate) cursors: HashMap<String, usize>,
    pub(crate) focus: HashMap<String, FocusHandle>,
    /// The key of the handle in `focus` that has the keyboard at the start of this frame.
    pub(crate) focused: Option<String>,
    pub(crate) lists: HashMap<String, UniformListScrollHandle>,
    pub(crate) scrolls: HashMap<String, ScrollHandle>,
    pub(crate) asks: VecDeque<Ask>,
    pub(crate) notice: Option<String>,
    pub(crate) drafts: BTreeMap<String, Vec<DraftCard>>,
    pub(crate) runner_lost: bool,
    pub(crate) problems: Option<(String, Vec<Problem>)>,
    deferred: Vec<(Studio, Value, Destination)>,
    seen: Option<(String, u64, String)>,
    /// Parts drawn in this frame. A native part appears once.
    pub(crate) drawn: RefCell<BTreeSet<Part>>,
    pub(crate) viewport: (f32, f32),
    /// More in the title line is open and shows the header entries that have no room there.
    pub(crate) header_more: bool,
}

const SEP: char = '\u{1f}';

fn field_key(view: &str, el: &str, name: Option<&str>) -> String {
    match name {
        Some(name) => format!("{view}{SEP}{el}{SEP}{name}"),
        None => format!("{view}{SEP}{el}"),
    }
}

/// Shows `text` in a field with the caret at its end.
fn load<P: Port>(field: &Entity<Composer>, text: &str, w: &mut Window, cx: &mut Cx<P>) {
    let caret = Selection::caret(text.encode_utf16().count());
    field.update(cx, |input, cx| {
        let _ = input.load_draft(text, caret, w, cx);
    });
}

/// The view, element key and form field of a field key.
fn split_key(key: &str) -> (String, String, Option<String>) {
    let mut parts = key.split(SEP);
    let view = parts.next().unwrap_or_default().to_owned();
    let el = parts.next().unwrap_or_default().to_owned();
    (view, el, parts.next().map(str::to_owned))
}

impl Surfaces {
    pub(crate) fn new(catalog: Catalog, safe: bool) -> Self {
        let coding = Listing {
            bundle: super::coding(),
            origin: Origin::BuiltIn,
        };
        let active = Active {
            listing: coding.clone(),
            reason: if safe { Reason::Safe } else { Reason::BuiltIn },
            instance: format!("{CODING}@global"),
            skipped: Vec::new(),
        };
        let mut engine = Engine::default();
        let _ = engine.open(&active.instance, coding.bundle.clone(), None);
        Self {
            coding,
            catalog,
            engine,
            preview: None,
            previewed: None,
            safe,
            broken: HashMap::new(),
            active,
            staged: false,
            mounted: BTreeSet::new(),
            tabs: HashMap::new(),
            fields: HashMap::new(),
            forms: HashMap::new(),
            timers: HashMap::new(),
            typed: Vec::new(),
            unsent: HashMap::new(),
            parked: VecDeque::new(),
            failed: BTreeSet::new(),
            index: Rc::default(),
            moved: false,
            chooser: Chooser::default(),
            cursors: HashMap::new(),
            focus: HashMap::new(),
            focused: None,
            lists: HashMap::new(),
            scrolls: HashMap::new(),
            asks: VecDeque::new(),
            notice: None,
            drafts: BTreeMap::new(),
            runner_lost: false,
            problems: None,
            deferred: Vec::new(),
            seen: None,
            drawn: RefCell::new(BTreeSet::new()),
            viewport: (1280., 810.),
            header_more: false,
        }
    }

    pub(crate) fn bundle(&self) -> &Rc<Bundle> {
        &self.active.listing.bundle
    }

    pub(crate) fn previewing(&self) -> bool {
        self.active.listing.origin == Origin::Preview
    }

    /// The state that the views draw. It is shared with the engine, so a frame never copies it.
    pub(crate) fn state(&self) -> Rc<Value> {
        self.engine
            .shared(&self.active.instance)
            .unwrap_or_default()
    }

    /// The text on its way from this field of the active instance.
    fn typing(&self, key: &str) -> Option<&Typed> {
        self.typed
            .iter()
            .find(|t| t.key == key && t.instance == self.active.instance)
    }

    /// The text of this field went out, so the field holds nothing newer than the state.
    fn sent(&mut self, instance: &str, key: &str, text: &str) {
        if self.active.instance == instance
            && let Some(field) = self.fields.get_mut(key)
        {
            field.loaded = text.to_owned();
        }
    }

    /// Whether the engine took a binding: it ran, or it waits for a flow. A refused one has only a
    /// notice, and then the words stay with the person. `waited` counts what waited before it.
    fn taken(&self, instance: &str, waited: usize, effects: &[Effect]) -> bool {
        self.engine.waiting(instance) > waited
            || effects.is_empty()
            || effects.iter().any(|e| !matches!(e, Effect::Notice(_)))
    }

    /// Keeps the drafts of the instance that leaves and brings back those of the next one. What a
    /// person typed for one repository or task never shows, or goes out, in another.
    fn park(&mut self, next: &str, unsent: HashMap<String, String>) {
        let old = self.active.instance.clone();
        let drafts = Drafts {
            forms: std::mem::take(&mut self.forms),
            unsent,
        };
        // A layout that was tried in Preview keeps its draft when the person installs it, unless
        // the installed one already has a draft of its own.
        let (name, keeps) = match old.strip_prefix("preview:") {
            Some(name) => (name, !self.parked.iter().any(|(id, _)| id == name)),
            None => (old.as_str(), self.engine.is_open(&old)),
        };
        if keeps && !(drafts.forms.is_empty() && drafts.unsent.is_empty()) {
            self.parked.retain(|(id, _)| id != name);
            self.parked.push_back((name.to_owned(), drafts));
            if self.parked.len() > MAX_PARKED {
                self.parked.pop_front();
            }
        }
        let back = self.parked.iter().position(|(id, _)| id == next);
        let back = back.and_then(|at| self.parked.remove(at));
        let (_, back) = back.unwrap_or_default();
        self.forms = back.forms;
        self.unsent = back.unsent;
        self.moved = true;
    }

    /// The Surface that the person can switch to, in a stable order.
    pub(crate) fn choices(&self) -> Vec<Listing> {
        let mut out = vec![self.coding.clone()];
        out.extend(self.catalog.listings.iter().cloned());
        out
    }

    pub(crate) fn field(&self, key: &str) -> Option<&Entity<Composer>> {
        self.fields.get(key).map(|f| &f.entity)
    }
}

impl<P: Port> WorkingPage<P> {
    fn surface_place(&self) -> (Option<String>, Option<String>, Option<String>) {
        let live = self.port.borrow();
        let task = self.current(live.model());
        let repo = task
            .map(|t| t.plan.repo.clone())
            .or_else(|| self.here.draft.target.as_ref().map(|(id, _)| id.clone()));
        (
            self.key.clone(),
            repo,
            self.source_path().map(str::to_owned),
        )
    }

    /// Chooses the Surface for this place, opens its state and keeps the fields and timers of its
    /// mounted views. Call at the start of each frame.
    pub(crate) fn surface_prepare(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let size = w.viewport_size();
        self.surfaces.viewport = (f32::from(size.width), f32::from(size.height));
        self.surfaces.drawn.borrow_mut().clear();
        self.surface_resolve(cx);
        self.surfaces.mounted = self.surface_mounted();
        self.surface_index(cx);
        // The request takes the keyboard when the page opens. A layout with no place for it would
        // leave the keyboard with an editor nobody sees, where Tab cannot start and every single
        // key counts as typing. The keyboard continues from the page instead, as it does when a
        // focused control disappears.
        if self.sheet.is_none()
            && self.recording.is_none()
            && !self.editing_phrase(cx)
            && self.editor.focused(w, cx)
            && !self.surface_has_request()
        {
            w.focus(&self.root, cx);
        }
        self.surfaces.focused = self
            .surfaces
            .focus
            .iter()
            .find(|(_, h)| h.is_focused(w))
            .map(|(k, _)| k.clone());
        self.surface_fields(w, cx);
        self.surface_timers(cx);
        self.surface_task_events(cx);
        // Words whose delay ended while Studio asked before quitting go out once the person stays.
        let s = &self.surfaces;
        if !matches!(self.sheet, Some(Sheet::Leave(_)))
            && s.typed
                .iter()
                .any(|t| t.due && s.engine.running(&t.instance) == 0)
        {
            self.surface_send_typed(|t| t.due, false, cx);
        }
        for (action, argument, to) in std::mem::take(&mut self.surfaces.deferred) {
            self.surface_studio_at(action, argument, &to, w, cx);
        }
        // A request to run a command stays in front of the person until answered.
        self.surface_next_ask(w, cx);
    }

    fn surface_resolve(&mut self, cx: &mut Cx<P>) {
        let (task, repo, path) = self.surface_place();
        let s = &self.surfaces;
        let (mut listing, mut reason, mut skipped) = if s.safe {
            (s.coding.clone(), Reason::Safe, Vec::new())
        } else if let Some(preview) = &s.preview {
            (preview.clone(), Reason::Preview, Vec::new())
        } else {
            let place = Place {
                task: task.as_deref(),
                repo: repo.as_deref(),
                path: path.as_deref(),
            };
            let (found, reason, skipped) = resolve(&s.catalog, place);
            (
                found.cloned().unwrap_or_else(|| s.coding.clone()),
                reason,
                skipped,
            )
        };
        if let Some(why) = s.broken.get(&listing.bundle.hash) {
            skipped.push(format!("{}: {why}", listing.bundle.manifest.title));
            // A new version that cannot open its state leaves the last good version in use.
            let previous = &s.active.listing;
            let keep = previous.bundle.id() == listing.bundle.id()
                && previous.bundle.id() != CODING
                && !s.broken.contains_key(&previous.bundle.hash);
            if keep {
                listing = previous.clone();
            } else {
                listing = s.coding.clone();
                reason = Reason::BuiltIn;
            }
        }
        let base = instance_of(&listing.bundle, repo.as_deref(), task.as_deref());
        let instance = if listing.origin == Origin::Preview {
            format!("preview:{base}")
        } else {
            base
        };
        // Text typed for the place or the version that leaves goes out first, into the state it was
        // typed for. It can start a flow, so this comes before the version is chosen.
        let moved = instance != s.active.instance;
        let replaced = s.engine.running(&instance) == 0
            && s.engine
                .bundle(&instance)
                .is_some_and(|open| open.hash != listing.bundle.hash);
        if moved || replaced {
            self.surface_flush(cx);
        }
        let s = &self.surfaces;
        // In-flight executions finish on the version that started them, wherever the person went in
        // the meantime. This place keeps that version until they end, then opens the new one.
        let staged = match s.engine.bundle(&instance) {
            Some(open) if open.hash != listing.bundle.hash && s.engine.running(&instance) > 0 => {
                listing = Listing {
                    bundle: open.clone(),
                    origin: listing.origin,
                };
                true
            }
            _ => false,
        };
        // A preview ends when another one starts or the person leaves it. Its state goes with it.
        let preview = (listing.origin == Origin::Preview).then(|| instance.clone());
        let left = self
            .surfaces
            .engine
            .forget_where(|id, _| id.starts_with("preview:") && Some(id) != preview.as_deref());
        self.surface_decline_gone(&left, "The preview ended, so the command did not run.");
        let s = &self.surfaces;
        let open_hash = s.engine.bundle(&instance).map(|b| b.hash.clone());
        if open_hash.as_deref() != Some(listing.bundle.hash.as_str()) {
            let saved = if listing.origin == Origin::Preview {
                None
            } else {
                self.port.borrow().surface_state(&instance)
            };
            match self
                .surfaces
                .engine
                .open(&instance, listing.bundle.clone(), saved)
            {
                Ok(effects) => self.surface_apply(effects, None, cx),
                Err(why) => {
                    let title = listing.bundle.manifest.title.clone();
                    self.surfaces.notice = Some(format!(
                        "{title} {} could not open its saved state. {why} The last good layout stays in use.",
                        listing.bundle.manifest.version
                    ));
                    self.surfaces
                        .broken
                        .insert(listing.bundle.hash.clone(), why);
                    return self.surface_resolve(cx);
                }
            }
        }
        self.surfaces.staged = staged;
        if self.surfaces.active.listing.bundle.hash != listing.bundle.hash {
            // More belongs to the header of one Surface. Another one starts with it closed.
            self.surfaces.header_more = false;
        }
        if moved {
            let mut unsent = std::mem::take(&mut self.surfaces.unsent);
            unsent.extend(self.surface_unsent(cx));
            self.surfaces.park(&instance, unsent);
        }
        self.surfaces.active = Active {
            listing,
            reason,
            instance,
            skipped,
        };
    }

    /// Declines every question of flows whose instance closed, shown, waiting or not yet asked.
    /// A question that arrives for them later finds no running flow and is declined too.
    fn surface_decline_gone(&mut self, gone: &[super::runtime::Pending], why: &str) {
        if gone.is_empty() {
            return;
        }
        let ended = |execution: &str| gone.iter().any(|p| p.execution == execution);
        let mut declined: Vec<Ask> = Vec::new();
        self.surfaces.asks.retain(|a| {
            let keep = !ended(&a.execution);
            if !keep {
                declined.push(a.clone());
            }
            keep
        });
        if let Some(Sheet::SurfaceAsk(ask)) = self
            .sheet
            .take_if(|s| matches!(s, Sheet::SurfaceAsk(a) if ended(&a.execution)))
        {
            declined.push(*ask);
        }
        for ask in declined {
            let answer = Answer::Denied(why.to_owned());
            let _ = self.port.borrow_mut().surface(Request::Answer {
                execution: ask.execution,
                step: ask.step,
                answer,
            });
        }
    }

    fn surface_visible(
        &self,
        node: &Node,
        parts: &mut BTreeSet<Part>,
        views: &mut BTreeSet<String>,
        beside: &mut bool,
    ) {
        let (width, height) = self.surfaces.viewport;
        let route = self.surface_route();
        // The same answer as the solver's, so a view that the layout leaves out is not mounted.
        let task = self.surface_task(self.port.borrow().model());
        let shows = |n: &Node| layout::visible(&n.when, width, height, task, route);
        if !shows(node) {
            return;
        }
        match &node.tree {
            Tree::Split { children, .. } | Tree::Stack { children, .. } => {
                for child in children {
                    self.surface_visible(child, parts, views, beside);
                }
            }
            Tree::Tabs { children } => {
                let visible: Vec<&Node> = children.iter().filter(|c| shows(c)).collect();
                let index = self.surfaces.tabs.get(&node.id).copied().unwrap_or(0);
                if let Some(child) = visible.get(index.min(visible.len().saturating_sub(1))) {
                    self.surface_visible(child, parts, views, beside);
                }
            }
            Tree::Overlay { base, layer, .. } => {
                self.surface_visible(base, parts, views, beside);
                self.surface_visible(layer, parts, views, beside);
            }
            Tree::Part { part, .. } => {
                parts.insert(*part);
            }
            Tree::View { view } => {
                views.insert(view.clone());
            }
            Tree::Slot { slot } => *beside |= *slot == SlotName::Beside,
        }
    }

    /// Whether the active layout at this width has a place for the request: a conversation with
    /// its composer, the composer itself, or a view this layout draws that embeds one of them.
    /// Tabs and conditions may hide that place for a while, and the request keeps the keyboard
    /// then. A view that only the layout of another width draws is no place for it.
    fn surface_has_request(&self) -> bool {
        fn request(part: Part, props: &Map<String, Value>) -> bool {
            match part {
                Part::Composer => true,
                Part::Conversation => props.get("composer").and_then(Value::as_str) != Some("none"),
                _ => false,
            }
        }
        let bundle = self.surfaces.bundle();
        let Some((layout, _)) = bundle
            .manifest
            .layouts
            .pick(Class::of(self.surfaces.viewport.0))
        else {
            return true;
        };
        // Every leaf behind every tab and condition, not only the ones shown now.
        let (mut parts, mut views, mut beside, mut found) =
            (BTreeSet::new(), BTreeSet::new(), false, false);
        layout.root.walk(&mut |node| match &node.tree {
            Tree::Part { part, props } => {
                found |= request(*part, props);
                parts.insert(*part);
            }
            Tree::View { view } => {
                views.insert(view.clone());
            }
            Tree::Slot { slot } => beside |= *slot == SlotName::Beside,
            _ => {}
        });
        if found {
            return true;
        }
        // Slot entries and replacements of this layout count. It reaches every view drawn now.
        self.surface_contributed(bundle, layout, &parts, views, beside)
            .iter()
            .filter_map(|id| bundle.views.get(id)?.as_ref().ok())
            .any(|view| {
                let mut embeds = false;
                view.root.walk(&mut |el| {
                    embeds |=
                        matches!(&el.kind, Kind::Embed { part, props } if request(*part, props))
                });
                embeds
            })
    }

    pub(crate) fn surface_route(&self) -> &'static str {
        if self.files.is_some() {
            "files"
        } else if self.key.is_none() {
            "new"
        } else {
            self.workspace.route()
        }
    }

    /// Views drawn now: layout leaves, slot entries of visible slots and replacements.
    fn surface_mounted(&self) -> BTreeSet<String> {
        let bundle = self.surfaces.bundle().clone();
        let (width, _) = self.surfaces.viewport;
        let Some((layout, _)) = bundle.manifest.layouts.pick(Class::of(width)) else {
            return BTreeSet::new();
        };
        let (mut parts, mut views, mut beside) = (BTreeSet::new(), BTreeSet::new(), false);
        self.surface_visible(&layout.root, &mut parts, &mut views, &mut beside);
        self.surface_contributed(&bundle, layout, &parts, views, beside)
    }

    /// The views of a layout's leaves with the views it adds to them: entries of the slots it
    /// shows and views that replace parts it has.
    fn surface_contributed(
        &self,
        bundle: &Bundle,
        layout: &layout::Layout,
        parts: &BTreeSet<Part>,
        views: BTreeSet<String>,
        beside: bool,
    ) -> BTreeSet<String> {
        let active = slots::active(bundle, &views);
        let mut out = views;
        for (slot, entries) in &active.entries {
            let shown = match slot {
                SlotName::Header => layout.chrome.header,
                SlotName::Run => self.key.is_some() && parts.contains(&Part::Conversation),
                SlotName::Beside => beside,
                SlotName::Settings => matches!(self.sheet, Some(Sheet::Layouts)),
                _ => false,
            };
            if shown {
                for entry in entries {
                    if let Content::View(view) = &entry.content {
                        out.insert(view.clone());
                    }
                }
            }
        }
        for replacement in &active.replacements {
            if parts.contains(&replacement.part) {
                out.insert(replacement.view.clone());
            }
        }
        out
    }

    /// Walks the mounted views when the version or the set of views changed, and keeps the scroll,
    /// list and focus handles of their elements. Handles outlive frames, so positions, cursors and
    /// keyboard focus stay put while the state changes.
    fn surface_index(&mut self, cx: &mut Cx<P>) {
        let s = &self.surfaces;
        if s.index.hash == s.bundle().hash && s.index.mounted == s.mounted {
            return;
        }
        let index = Index::of(s.bundle(), &s.mounted);
        // Text on its way in a field that leaves the screen goes out now. The field that comes
        // back later then starts from it.
        let leaving: Vec<(String, String)> = s
            .typed
            .iter()
            .filter(|t| t.instance == s.active.instance && !index.keys.contains(&t.key))
            .map(|t| (t.instance.clone(), t.key.clone()))
            .collect();
        for (instance, key) in leaving {
            self.surface_typed(&instance, &key, true, cx);
        }
        // Text that waits for Return stays with this window until its field comes back. When
        // another instance opened, `park` already kept it there.
        if !self.surfaces.moved {
            let mut unsent = self.surface_unsent(cx);
            unsent.retain(|key, _| !index.keys.contains(key));
            self.surfaces.unsent.extend(unsent);
        }
        let s = &mut self.surfaces;
        s.fields.retain(|k, _| index.keys.contains(k));
        s.scrolls.retain(|k, _| index.scrolls.contains(k));
        for key in &index.scrolls {
            s.scrolls.entry(key.clone()).or_default();
        }
        s.lists.retain(|k, _| index.lists.contains(k));
        for key in &index.lists {
            s.lists.entry(key.clone()).or_default();
        }
        s.focus.retain(|k, _| index.grids.contains(k));
        for key in &index.grids {
            s.focus
                .entry(key.clone())
                .or_insert_with(|| cx.focus_handle().tab_stop(true));
        }
        s.index = Rc::new(index);
    }

    /// Text of the fields on screen that differs from the state and waits for Return, by field key.
    fn surface_unsent(&self, cx: &Cx<P>) -> HashMap<String, String> {
        let s = &self.surfaces;
        let mut unsent = HashMap::new();
        for wanted in &s.index.fields {
            if matches!(wanted.from, Origins::State(_))
                && let Some(field) = s.fields.get(&wanted.key)
                && s.typing(&wanted.key).is_none()
            {
                let text = field.entity.read(cx).text();
                if text != field.loaded {
                    unsent.insert(wanted.key.clone(), text.to_owned());
                }
            }
        }
        unsent
    }

    /// Keeps one native field for each mounted input and text field of a form, and shows the
    /// state in every field that the person is not typing in.
    fn surface_fields(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let index = self.surfaces.index.clone();
        let state = self.surfaces.state();
        let s = &mut self.surfaces;
        let moved = std::mem::take(&mut s.moved);
        // A sent edit that waits for a flow is newer than the state. Nothing else can change the
        // state until the flow ends, so the field keeps what the person typed.
        let waiting = s.engine.waiting(&s.active.instance) > 0;
        for (key, start) in &index.forms {
            if !s.forms.contains_key(key) {
                let form = Form {
                    value: start.clone(),
                    errors: Vec::new(),
                    sent: start.clone(),
                };
                s.forms.insert(key.clone(), form);
            }
        }
        for wanted in &index.fields {
            let s = &mut self.surfaces;
            let (source, unsent) = match &wanted.from {
                Origins::State(bind) => (state.pointer(bind), s.unsent.remove(&wanted.key)),
                Origins::Form { form, name } => {
                    (s.forms.get(form).and_then(|f| f.value.get(name)), None)
                }
            };
            let text = expr::shown(source.unwrap_or(&NOTHING));
            // Words on their way are in the field already. They are not the state's until they are
            // taken, so `loaded` never claims them. Refused ones then still count as not sent.
            let typed = s
                .typed
                .iter()
                .find(|t| t.key == wanted.key && t.instance == s.active.instance)
                .map(|t| t.text.as_str());
            if let Some(field) = s.fields.get_mut(&wanted.key) {
                let held = waiting && matches!(wanted.from, Origins::State(_));
                if moved
                    || (typed.is_none()
                        && field.loaded != *text
                        && !held
                        && !field.entity.focus_handle(cx).is_focused(w))
                {
                    let shows = unsent.as_deref().or(typed).unwrap_or(&text);
                    if field.entity.read(cx).text() != shows {
                        load(&field.entity, shows, w, cx);
                    }
                    field.loaded = text.into_owned();
                }
                continue;
            }
            let (label, placeholder) = (wanted.label.clone(), wanted.placeholder.clone());
            let entity = cx.new(|cx| {
                Composer::new(Buffer::default(), Mode::Field, placeholder, cx).with_label(label)
            });
            let shows = unsent.as_deref().or(typed).unwrap_or(&text);
            load(&entity, shows, w, cx);
            let owner = wanted.key.clone();
            let events = cx.subscribe_in(
                &entity,
                w,
                move |page, field, event: &ComposerEvent, w, cx| {
                    page.surface_field_event(&owner, field, event, w, cx);
                },
            );
            let field = Field {
                entity,
                loaded: text.into_owned(),
                _events: events,
            };
            s.fields.insert(wanted.key.clone(), field);
        }
    }

    fn surface_field_event(
        &mut self,
        key: &str,
        field: &Entity<Composer>,
        event: &ComposerEvent,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let input = field.read(cx);
        if input.is_composing() {
            return;
        }
        let text = input.text().to_owned();
        let token = input.edit_token();
        let (view, el, name) = split_key(key);
        let hash = self.surfaces.bundle().hash.clone();
        match event {
            ComposerEvent::Changed(changed) if *changed == token => {
                if let Some(name) = name {
                    let form = self
                        .surfaces
                        .forms
                        .entry(field_key(&view, &el, None))
                        .or_default();
                    form.value.insert(name, Value::String(text));
                    form.errors.clear();
                    cx.notify();
                } else if let Some((bind, ms)) = self.surface_debounce(&view, &el) {
                    let s = &mut self.surfaces;
                    let instance = s.active.instance.clone();
                    s.typed.retain(|t| t.key != key || t.instance != instance);
                    // Showing the state in a field also reports a change. What the state already
                    // holds needs no edit, and sending it later could undo a newer one.
                    let holds = s.engine.view(&instance).and_then(|v| v.pointer(&bind));
                    if s.engine.waiting(&instance) == 0
                        && expr::shown(holds.unwrap_or(&NOTHING)) == text
                    {
                        return;
                    }
                    let owner = (instance.clone(), key.to_owned());
                    let timer = cx.spawn(async move |page, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(u64::from(ms)))
                            .await;
                        let _ = page.update(cx, |page, cx| {
                            page.surface_typed(&owner.0, &owner.1, false, cx);
                        });
                    });
                    let context = self.surface_context();
                    self.surfaces.typed.push(Typed {
                        key: key.to_owned(),
                        view,
                        el,
                        hash,
                        instance,
                        context,
                        text,
                        due: false,
                        _timer: timer,
                    });
                }
            }
            ComposerEvent::SubmitRequested(asked)
                if *asked == token && field.focus_handle(cx).is_focused(w) =>
            {
                if name.is_some() {
                    self.surface_submit_form(&view, &el, w, cx);
                } else {
                    let s = &mut self.surfaces;
                    s.typed
                        .retain(|t| t.key != key || t.instance != s.active.instance);
                    let instance = s.active.instance.clone();
                    let trigger = Trigger::Element {
                        view,
                        key: el,
                        handler: Handler::Submit,
                    };
                    let event = json!({ "value": text });
                    // Words that were refused stay in the field as words that are not sent.
                    if self.surface_deliver(Some(&hash), trigger, event, Some(w), cx) {
                        self.surfaces.sent(&instance, key, &text);
                    }
                }
            }
            _ => {}
        }
    }

    /// The state pointer and the debounce of an input that sends what is typed without Return.
    fn surface_debounce(&self, view: &str, key: &str) -> Option<(String, u32)> {
        let Some(Ok(found)) = self.surfaces.bundle().views.get(view) else {
            return None;
        };
        let mut out = None;
        found.root.walk(&mut |el| {
            if el.key == key
                && let Kind::Input { bind, debounce, .. } = &el.kind
            {
                out = debounce.map(|ms| (bind.clone(), ms));
            }
        });
        out
    }

    /// Runs the binding of text that was typed into a field, in the instance and on the version
    /// it was typed for. While a flow runs only the newest text of a field waits, so typing never
    /// fills the queue that holds the person's other actions. `now` queues it at once, because
    /// the field leaves or another action of the person must come after it. While Studio asks
    /// before it quits, the end of a delay starts nothing. `surface_prepare` sends it afterwards.
    fn surface_typed(&mut self, instance: &str, key: &str, now: bool, cx: &mut Cx<P>) {
        let asking = matches!(self.sheet, Some(Sheet::Leave(_)));
        let s = &mut self.surfaces;
        let Some(at) = s
            .typed
            .iter()
            .position(|t| t.key == key && t.instance == instance)
        else {
            return;
        };
        if s.engine.full(instance)
            || (!now && (s.engine.running(instance) > 0 || (asking && !s.only_saves(&s.typed[at]))))
        {
            s.typed[at].due = true;
            return;
        }
        let typed = s.typed.remove(at);
        // A layout that was removed or replaced meanwhile takes its edit with it.
        let Some(steps) = s.steps_of(&typed) else {
            s.sent(instance, key, &typed.text);
            return;
        };
        let waited = s.engine.waiting(instance);
        let context = self.surface_context_at(instance, &typed.context);
        let event = json!({ "value": typed.text });
        let preview = instance.starts_with("preview:");
        let effects = self
            .surfaces
            .engine
            .dispatch(instance, &steps, &event, &context, preview);
        // Words that were refused stay in the field as words that are not sent.
        if self.surfaces.taken(instance, waited, &effects) {
            self.surfaces.sent(instance, key, &typed.text);
        }
        self.surface_apply(effects, None, cx);
    }

    /// Sends every text that still waits for its debounce, in the order it was typed.
    fn surface_flush(&mut self, cx: &mut Cx<P>) {
        self.surface_send_typed(|_| true, true, cx);
    }

    fn surface_send_typed(&mut self, which: fn(&Typed) -> bool, now: bool, cx: &mut Cx<P>) {
        let waiting: Vec<(String, String)> = self
            .surfaces
            .typed
            .iter()
            .filter(|t| which(t))
            .map(|t| (t.instance.clone(), t.key.clone()))
            .collect();
        for (instance, key) in waiting {
            self.surface_typed(&instance, &key, now, cx);
        }
    }

    /// Validates a form against its schema and runs its steps with the value.
    pub(crate) fn surface_submit_form(
        &mut self,
        view: &str,
        key: &str,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let bundle = self.surfaces.bundle().clone();
        let Some(Ok(found)) = bundle.views.get(view) else {
            return;
        };
        let mut form_el = None;
        found.root.walk(&mut |el| {
            if el.key == key {
                form_el = Some(el);
            }
        });
        let Some(Kind::Form {
            fields,
            required,
            reset,
            ..
        }) = form_el.map(|el| &el.kind)
        else {
            return;
        };
        let form_key = field_key(view, key, None);
        let form = self.surfaces.forms.entry(form_key.clone()).or_default();
        let mut properties = Map::new();
        let mut value = Map::new();
        for f in fields {
            properties.insert(f.name.clone(), f.schema.clone());
            let v = form.value.get(&f.name).cloned().unwrap_or(Value::Null);
            let empty_optional =
                !required.contains(&f.name) && (v.is_null() || v == Value::String(String::new()));
            if !empty_optional {
                value.insert(f.name.clone(), v);
            }
        }
        let schema = json!({ "type": "object", "properties": properties, "required": required });
        let value = Value::Object(value);
        let errors = reduce::check(&schema, &value);
        if !errors.is_empty() {
            form.errors = errors;
            cx.notify();
            return;
        }
        form.errors.clear();
        let sent: Map<String, Value> = if *reset {
            fields
                .iter()
                .map(|f| (f.name.clone(), reduce::default_of(&f.schema)))
                .collect()
        } else {
            form.value.clone()
        };
        let trigger = Trigger::Element {
            view: view.to_owned(),
            key: key.to_owned(),
            handler: Handler::Submit,
        };
        let hash = bundle.hash.clone();
        let event = json!({ "value": value });
        // A form that was refused keeps what the person filled in.
        if !self.surface_deliver(Some(&hash), trigger, event, Some(&mut *w), cx) {
            return;
        }
        // A field that still has the keyboard shows the reset as well. Otherwise it would hold words
        // that the form no longer has.
        for f in fields {
            let field = self
                .surfaces
                .fields
                .get_mut(&field_key(view, key, Some(&f.name)));
            if let Some(field) = field {
                let text = expr::shown(sent.get(&f.name).unwrap_or(&NOTHING));
                if field.entity.read(cx).text() != &*text {
                    load(&field.entity, &text, w, cx);
                }
                field.loaded = text.into_owned();
            }
        }
        if let Some(form) = self.surfaces.forms.get_mut(&form_key) {
            form.value.clone_from(&sent);
            form.sent = sent;
        }
    }

    /// Changes one typed form field that is not text.
    pub(crate) fn surface_form_set(
        &mut self,
        view: &str,
        key: &str,
        name: &str,
        value: Value,
        cx: &mut Cx<P>,
    ) {
        let form = self
            .surfaces
            .forms
            .entry(field_key(view, key, None))
            .or_default();
        form.value.insert(name.to_owned(), value);
        form.errors.clear();
        cx.notify();
    }

    fn surface_timers(&mut self, cx: &mut Cx<P>) {
        let index = self.surfaces.index.clone();
        if index.timers.is_empty() {
            self.surfaces.timers.clear();
            return;
        }
        let state = self.surfaces.state();
        let context = self.surface_context();
        let mut wanted: HashMap<&str, &Ticker> = HashMap::new();
        for ticker in &index.timers {
            let scope = Scope::new(&state, &NOTHING, &context);
            if expr::see(&ticker.running, scope, &mut Fuel::default())
                .is_ok_and(|v| expr::truthy(&v))
            {
                wanted.insert(&ticker.key, ticker);
            }
        }
        self.surfaces.timers.retain(|key, (every, _)| {
            wanted
                .get(key.as_str())
                .is_some_and(|ticker| ticker.every == *every)
        });
        for ticker in &index.timers {
            let key = &ticker.key;
            if !wanted.contains_key(key.as_str()) || self.surfaces.timers.contains_key(key) {
                continue;
            }
            let (view, el) = (ticker.view.clone(), ticker.el.clone());
            let (hash, every) = (index.hash.clone(), ticker.every);
            let task = cx.spawn(async move |page, cx| {
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(u64::from(every)))
                        .await;
                    let alive = page.update(cx, |page, cx| {
                        let s = &page.surfaces;
                        if s.engine.waiting(&s.active.instance) >= TIMER_ROOM {
                            return;
                        }
                        let trigger = Trigger::Element {
                            view: view.clone(),
                            key: el.clone(),
                            handler: Handler::On,
                        };
                        page.surface_fire(
                            Some(&hash),
                            trigger,
                            json!({ "every": every }),
                            None,
                            cx,
                        );
                    });
                    if alive.is_err() {
                        break;
                    }
                }
            });
            self.surfaces.timers.insert(key.clone(), (every, task));
        }
    }

    fn surface_task_events(&mut self, cx: &mut Cx<P>) {
        let bundle = self.surfaces.bundle().clone();
        if bundle.manifest.on_task.is_empty()
            || !bundle.manifest.grants.contains(&Grant::TaskRead)
            || self.surfaces.previewing()
        {
            return;
        }
        let now = {
            let live = self.port.borrow();
            self.current(live.model()).map(|t| {
                (
                    t.id.clone(),
                    t.revision,
                    crate::controls::phase(t).to_owned(),
                )
            })
        };
        if now == self.surfaces.seen {
            return;
        }
        self.surfaces.seen = now.clone();
        if now.is_some() {
            let task = self
                .surface_context()
                .get("task")
                .cloned()
                .unwrap_or(Value::Null);
            self.surface_fire(None, Trigger::Task, json!({ "task": task }), None, cx);
        }
    }

    /// What `$context` holds. The task summary needs the task.read grant, which Preview never has.
    pub(crate) fn surface_context(&self) -> Value {
        let live = self.port.borrow();
        let model = live.model();
        let task = self.current(model);
        let listing = &self.surfaces.active.listing;
        let bundle = &listing.bundle;
        let granted =
            bundle.manifest.grants.contains(&Grant::TaskRead) && listing.origin != Origin::Preview;
        let root = task
            .map(|t| t.plan.repo.clone())
            .or_else(|| self.here.draft.target.as_ref().map(|(id, _)| id.clone()));
        let (width, height) = self.surfaces.viewport;
        let origin = match listing.origin {
            Origin::BuiltIn => "builtin",
            Origin::Installed => "installed",
            Origin::Develop => "develop",
            Origin::Preview => "preview",
        };
        let summary = task
            .filter(|_| granted)
            .map(|t| self.surface_summary(t, model));
        json!({
            "surface": { "id": bundle.id(), "version": bundle.manifest.version, "hash": bundle.hash, "origin": origin },
            "root": root,
            "path": self.source_path(),
            "focusedItem": self.key,
            "route": self.surface_route(),
            "viewport": { "class": Class::of(width).name(), "width": width, "height": height },
            "task": summary,
            "running": self.surfaces.engine.running(&self.surfaces.active.instance),
        })
    }

    /// What a Surface with the task.read grant sees of a task.
    fn surface_summary(&self, task: &Task, model: &Model) -> Value {
        json!({
            "id": task.id,
            "title": self.workspace.task_title(task, model),
            "phase": crate::controls::phase(task),
            "revision": task.revision,
            "branch": task.branch,
            "repo": task.plan.repo,
        })
    }

    /// A context from when a binding was typed or queued, as it reads when the binding runs. In
    /// the same place it is today's context. When the person is somewhere else, it keeps its own
    /// repository, path and route, and its task is read again, or is nothing once it is gone.
    fn surface_context_at(&self, instance: &str, captured: &Value) -> Value {
        let (task, repo, _) = self.surface_place();
        let named = |key: &str| captured.get(key).and_then(Value::as_str);
        if instance == self.surfaces.active.instance
            && named("focusedItem") == task.as_deref()
            && named("root") == repo.as_deref()
        {
            return self.surface_context();
        }
        let mut now = captured.clone();
        if let Some(id) = captured.pointer("/task/id").and_then(Value::as_str) {
            let live = self.port.borrow();
            let model = live.model();
            now["task"] = model
                .task(id)
                .map_or(Value::Null, |task| self.surface_summary(task, model));
        }
        now["running"] = json!(self.surfaces.engine.running(instance));
        now
    }

    /// Ends a flow in the engine. Bindings that waited for it read the context of this moment,
    /// so a flow that one of them starts is never called with the task as it was before.
    fn surface_settle(
        &mut self,
        execution: &str,
        ok: bool,
        patch: &[Value],
        reason: Option<&str>,
    ) -> Vec<Effect> {
        let engine = &self.surfaces.engine;
        let instance = engine
            .pending()
            .find(|p| p.execution == execution)
            .map(|p| p.instance.clone());
        if let Some(instance) = instance {
            let mut fresh: Vec<Value> = engine
                .waited(execution)
                .into_iter()
                .map(|captured| self.surface_context_at(&instance, captured))
                .collect();
            // The flow has ended by the time they run.
            for context in &mut fresh {
                context["running"] = json!(0);
            }
            self.surfaces.engine.refresh(execution, fresh);
        }
        self.surfaces.engine.settle(execution, ok, patch, reason)
    }

    /// Runs a trigger of the active Surface. Public so hosts and tests can drive a Surface.
    pub fn surface_dispatch(
        &mut self,
        trigger: Trigger,
        event: Value,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        self.surface_fire(None, trigger, event, Some(w), cx);
    }

    /// `hash` names the bundle that drew the control. A click on a replaced version does nothing.
    pub(crate) fn surface_fire(
        &mut self,
        hash: Option<&str>,
        trigger: Trigger,
        event: Value,
        w: Option<&mut Window>,
        cx: &mut Cx<P>,
    ) {
        self.surface_deliver(hash, trigger, event, w, cx);
    }

    /// The same, and says whether the binding ran or waits for a flow. A caller that holds words
    /// of the person keeps them when it did not.
    fn surface_deliver(
        &mut self,
        hash: Option<&str>,
        trigger: Trigger,
        event: Value,
        w: Option<&mut Window>,
        cx: &mut Cx<P>,
    ) -> bool {
        // While a new version waits, the one on screen keeps running: the engine lets actions that
        // name no position wait for its flow and refuses the rest, on the version the person saw.
        if hash.is_some_and(|h| h != self.surfaces.bundle().hash) {
            return false;
        }
        let bundle = self.surfaces.bundle().clone();
        let Some(steps) = super::steps_for(&bundle, &trigger, &self.surfaces.mounted) else {
            return false;
        };
        if steps.is_empty() {
            return true;
        }
        // What the person typed just before comes first, so a button never reads the state from
        // before the last words.
        if w.is_some() {
            self.surface_flush(cx);
        }
        let context = self.surface_context();
        let preview = self.surfaces.previewing();
        let instance = self.surfaces.active.instance.clone();
        let waited = self.surfaces.engine.waiting(&instance);
        let effects = self
            .surfaces
            .engine
            .dispatch(&instance, &steps, &event, &context, preview);
        let taken = self.surfaces.taken(&instance, waited, &effects);
        self.surface_apply(effects, w, cx);
        taken
    }

    fn surface_apply(&mut self, effects: Vec<Effect>, mut w: Option<&mut Window>, cx: &mut Cx<P>) {
        for effect in effects {
            match effect {
                Effect::Save { instance, stored } => {
                    if instance.starts_with("preview:") {
                        continue;
                    }
                    let request = Request::Save {
                        instance: instance.clone(),
                        stored,
                    };
                    let saved = self.port.borrow_mut().surface(request);
                    // Each save holds the whole state, so the newest one decides.
                    match saved {
                        Ok(()) => {
                            self.surfaces.failed.remove(&instance);
                        }
                        Err(error) => {
                            self.surfaces.failed.insert(instance);
                            self.surfaces.notice = Some(error);
                        }
                    }
                }
                Effect::Call(call) => {
                    let execution = call.execution.clone();
                    let sent = self.port.borrow_mut().surface(Request::Call(call));
                    if let Err(reason) = sent {
                        let more = self.surface_settle(&execution, false, &[], Some(&reason));
                        self.surface_apply(more, w.as_deref_mut(), cx);
                        self.surface_send_typed(|t| t.due, false, cx);
                    }
                }
                Effect::Studio(action, argument, to) => match w.as_deref_mut() {
                    Some(w) => self.surface_studio_at(action, argument, &to, w, cx),
                    None => self.surfaces.deferred.push((action, argument, to)),
                },
                Effect::Notice(text) => self.surfaces.notice = Some(text),
            }
        }
        cx.notify();
    }

    /// One answer from the port.
    pub(crate) fn surface_event(&mut self, reply: Reply, w: &mut Window, cx: &mut Cx<P>) {
        match reply {
            Reply::Catalog => {
                self.surfaces.catalog = self.port.borrow().surfaces();
                // A removed layout's state and running flows leave this window with it. Reinstalling
                // it opens what the port saved, never what was left here.
                let catalog = &self.surfaces.catalog;
                let removed = self.surfaces.engine.forget_where(|id, bundle| {
                    !id.starts_with("preview:")
                        && bundle.id() != CODING
                        && catalog.get(bundle.id()).is_none()
                });
                self.surface_decline_gone(
                    &removed,
                    "This layout was removed, so the command did not run.",
                );
                // So do the words that were typed into it and not sent.
                let s = &mut self.surfaces;
                s.typed.retain(|t| s.engine.is_open(&t.instance));
                s.failed.retain(|instance| s.engine.is_open(instance));
                s.parked.retain(|(instance, _)| {
                    let id = instance.split('@').next().unwrap_or_default();
                    id == CODING || s.catalog.get(id).is_some()
                });
            }
            Reply::Drafts { repo, drafts } => {
                self.surfaces.drafts.insert(repo, drafts);
            }
            Reply::Preview { source, result } => match result {
                Ok(bundle) => {
                    self.surfaces.preview = Some(Listing {
                        bundle,
                        origin: Origin::Preview,
                    });
                    self.surfaces.previewed = Some(source);
                    self.surfaces.notice = None;
                    if matches!(self.sheet, Some(Sheet::Layouts)) {
                        self.show(None, w, cx);
                    }
                }
                Err(problems) => {
                    self.surfaces.problems = Some((source.label(), problems));
                    self.show(Some(Sheet::SurfaceProblems), w, cx);
                }
            },
            Reply::Ask {
                execution,
                step,
                title,
                command,
            } => {
                // A runner that restarted asks again for a question that is already in front of the
                // person, waiting, or running in a tab. The first one answers it, once.
                if self.surface_asked(&execution, &step) {
                    cx.notify();
                    return;
                }
                let pending = self
                    .surfaces
                    .engine
                    .pending()
                    .find(|p| p.execution == execution)
                    .cloned();
                let denied = match &pending {
                    None => Some("This request is no longer current."),
                    Some(p) if p.repo.is_none() => Some(
                        "This flow started without a repository, so its command has nowhere to run.",
                    ),
                    Some(_) => None,
                };
                match (pending, denied) {
                    (Some(p), None) => {
                        self.surfaces.asks.push_back(Ask {
                            execution,
                            step,
                            title,
                            command,
                            instance: p.instance,
                            surface: p.surface,
                            version: p.version,
                            hash: p.hash,
                            base: p.base,
                            repo: p.repo,
                        });
                        self.surface_next_ask(w, cx);
                    }
                    (_, why) => {
                        let answer = Answer::Denied(
                            why.unwrap_or("This request is no longer current.").into(),
                        );
                        let _ = self.port.borrow_mut().surface(Request::Answer {
                            execution,
                            step,
                            answer,
                        });
                    }
                }
            }
            Reply::Settled {
                execution,
                ok,
                patch,
                reason,
            } => {
                self.surfaces.asks.retain(|a| a.execution != execution);
                // A question of a flow that ended can no longer be answered, so its sheet closes.
                if matches!(&self.sheet, Some(Sheet::SurfaceAsk(a)) if a.execution == execution) {
                    self.sheet = None;
                    self.show(None, w, cx);
                }
                let effects = self.surface_settle(&execution, ok, &patch, reason.as_deref());
                self.surface_apply(effects, Some(w), cx);
                // Text typed while the flow ran comes after everything that waited before it.
                self.surface_send_typed(|t| t.due, false, cx);
                self.surface_next_ask(w, cx);
            }
            Reply::Lost => {
                self.surfaces.engine.lost();
                self.surfaces.runner_lost = true;
            }
            Reply::Resent => {
                self.surfaces.engine.resent();
                self.surfaces.runner_lost = false;
            }
            Reply::Saved {
                instance,
                rev,
                result,
            } => match result {
                Ok(()) => {
                    // An older save that reached the disk says nothing about a newer one that did not.
                    let newest = self.surfaces.engine.committed(&instance);
                    if newest.is_none_or(|(now, _)| rev >= now) {
                        self.surfaces.failed.remove(&instance);
                    }
                }
                Err(error) => {
                    self.surfaces.notice = Some(format!("Surface state not saved · {error}"));
                    self.surfaces.failed.insert(instance);
                }
            },
            Reply::Reprompt { source, bundle } => {
                let previous = self
                    .surfaces
                    .catalog
                    .get(bundle.id())
                    .map(|l| l.bundle.clone());
                self.surfaces.notice = Some(format!(
                    "{} asks for different grants. Review it to keep developing.",
                    bundle.manifest.title
                ));
                let install = Install {
                    source,
                    bundle,
                    develop: true,
                    previous,
                };
                if self.sheet.is_none() {
                    self.show(Some(Sheet::SurfaceInstall(Box::new(install))), w, cx);
                }
            }
            Reply::Notice(text) => self.surfaces.notice = Some(text),
        }
        cx.notify();
    }

    /// Whether this step of this execution is already with the person: on the sheet, waiting for
    /// it, or approved and running in a terminal tab that has not reported yet.
    fn surface_asked(&self, execution: &str, step: &str) -> bool {
        let same = |a: &Ask| a.execution == execution && a.step == step;
        #[cfg(unix)]
        let running = self.terminal.runs(execution, step);
        #[cfg(not(unix))]
        let running = false;
        running
            || self.surfaces.asks.iter().any(same)
            || matches!(&self.sheet, Some(Sheet::SurfaceAsk(a)) if same(a))
    }

    fn surface_next_ask(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.sheet.is_none()
            && self.recording.is_none()
            && self.setup_view().is_none()
            && !self.editing_phrase(cx)
            && let Some(ask) = self.surfaces.asks.pop_front()
        {
            self.show(Some(Sheet::SurfaceAsk(Box::new(ask))), w, cx);
        }
    }

    /// The person's answer to a request to run a command. Only a click on Run starts it.
    pub(crate) fn surface_answer(&mut self, approve: bool, w: &mut Window, cx: &mut Cx<P>) {
        let Some(Sheet::SurfaceAsk(ask)) =
            self.sheet.take_if(|s| matches!(s, Sheet::SurfaceAsk(_)))
        else {
            return;
        };
        let ask = *ask;
        self.show(None, w, cx);
        // The flow must still run on the version, instance and repository that the sheet named.
        let current = self.surfaces.engine.pending().any(|p| {
            p.execution == ask.execution
                && p.hash == ask.hash
                && p.instance == ask.instance
                && p.repo == ask.repo
        });
        #[cfg(unix)]
        let can_run = self.terminal.available();
        #[cfg(not(unix))]
        let can_run = false;
        if approve && current && can_run && ask.repo.is_some() {
            #[cfg(unix)]
            self.surface_run(&ask, w, cx);
        } else {
            let why = if !current {
                "This request is no longer current."
            } else if !approve {
                "You declined the command."
            } else if ask.repo.is_none() {
                "This flow started without a repository, so its command has nowhere to run."
            } else {
                "Local terminals are unavailable here."
            };
            let answer = Answer::Denied(why.into());
            let sent = self.port.borrow_mut().surface(Request::Answer {
                execution: ask.execution,
                step: ask.step,
                answer,
            });
            if let Err(error) = sent {
                self.surfaces.notice = Some(error);
            }
        }
        self.surface_next_ask(w, cx);
        cx.notify();
    }

    /// Reports the end of an approved command to the flow that asked for it: its exit, or why it
    /// never ran to an end, which fails the step even when the flow allows a failing exit.
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(crate) fn surface_ran(
        &mut self,
        execution: String,
        step: String,
        answer: Answer,
        cx: &mut Cx<P>,
    ) {
        let sent = self.port.borrow_mut().surface(Request::Answer {
            execution,
            step,
            answer,
        });
        if let Err(error) = sent {
            self.surfaces.notice = Some(error);
        }
        cx.notify();
    }

    /// Runs a Studio action only where its binding started. An action that waited for a flow, or
    /// for the next frame, while the person moved to another task, repository or layout does not
    /// run: it would write into, open for or choose for a place that never asked for it.
    fn surface_studio_at(
        &mut self,
        action: Studio,
        argument: Value,
        to: &Destination,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let (task, repo, _) = self.surface_place();
        let here =
            to.instance == self.surfaces.active.instance && to.task == task && to.root == repo;
        if !here {
            self.surfaces.notice = Some(
                "An action of this layout waited while another task or place opened, so it did not run here. Go back and try again."
                    .into(),
            );
            cx.notify();
            return;
        }
        self.surface_studio(action, argument, w, cx);
    }

    fn surface_studio(&mut self, action: Studio, argument: Value, w: &mut Window, cx: &mut Cx<P>) {
        let busy = self.sheet.is_some() || self.editing_phrase(cx) || self.recording.is_some();
        match action {
            Studio::OpenFile { .. } | Studio::MentionFile { .. } => {
                let path = expr::text(&argument);
                if !super::ir::safe_path(&path) {
                    self.surfaces.notice =
                        Some("A surface asked to open a path outside the repository.".into());
                } else if !self.can_show_files(self.port.borrow().model()) || busy {
                    self.surfaces.notice = Some(
                        "Files can open once a repository is chosen and no edit is in progress."
                            .into(),
                    );
                } else {
                    self.open_path(&path, w, cx);
                    // A mention is Studio's own: the person picks the line and inserts its pinned
                    // reference. The layout never writes a reference into the request itself.
                    if matches!(action, Studio::MentionFile { .. }) && self.files.is_some() {
                        self.here.message = Some(format!(
                            "Choose a line in {path}, then Insert reference to mention it. Nothing is sent."
                        ));
                    }
                }
            }
            Studio::StashPrompt => self.stash_prompt(w, cx),
            Studio::ReviewChanges => {
                if self.diff.is_some() && self.key.is_some() {
                    self.inspect(View::Change, w, cx);
                } else {
                    self.surfaces.notice = Some("There is no change to review yet.".into());
                }
            }
            Studio::OpenTerminal => {
                #[cfg(unix)]
                if self.terminal.available() {
                    if !self.terminal.visible {
                        self.toggle_terminal(w, cx);
                    }
                    return;
                }
                self.surfaces.notice = Some("Local terminals are unavailable here.".into());
            }
            Studio::FocusPart { target } => self.surface_focus(&target, w, cx),
            Studio::SwitchSurface { id } => {
                let scope = match &self.key {
                    Some(task) => Choice::Task(task.clone()),
                    None => Choice::Home,
                };
                self.surface_choose(scope, Some(id), cx);
            }
            Studio::SendToComposer { .. } => self.surface_compose(&expr::text(&argument), w, cx),
            Studio::Working { verb, name } => self.working_verb(verb, name.as_deref(), w, cx),
        }
    }

    /// Adds words to the person's draft. It never sends, and the person can undo it.
    fn surface_compose(&mut self, text: &str, w: &mut Window, cx: &mut Cx<P>) {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        if self.sheet.is_some()
            || self.editing_phrase(cx)
            || self.recording.is_some()
            || self.busy()
            || self.here.queue_edit.is_some()
            || self.here.draft.oversized()
        {
            self.surfaces.notice = Some("Finish the current edit, then try again.".into());
            return;
        }
        let separator = if self.editor.text(cx).is_empty() {
            ""
        } else {
            "\n\n"
        };
        if self
            .editor
            .append_paragraph(&format!("{separator}{text}"), w, cx)
        {
            self.changed(cx);
            self.editor.focus(w, cx);
            self.here.message = Some("Added to your request. Nothing was sent.".into());
        } else {
            self.surfaces.notice = Some("The request has no room for this text.".into());
        }
    }

    /// Brings a part or view forward: selects its tab and moves focus where that makes sense.
    pub(crate) fn surface_focus(&mut self, target: &str, w: &mut Window, cx: &mut Cx<P>) {
        let bundle = self.surfaces.bundle().clone();
        let (width, height) = self.surfaces.viewport;
        if let Some((layout, _)) = bundle.manifest.layouts.pick(Class::of(width)) {
            let route = self.surface_route();
            let task = self.key.is_some();
            let mut found = None;
            layout.root.walk(&mut |node| {
                if let Tree::Tabs { children } = &node.tree {
                    let visible: Vec<&Node> = children
                        .iter()
                        .filter(|c| layout::visible(&c.when, width, height, task, route))
                        .collect();
                    if let Some(i) = visible
                        .iter()
                        .position(|c| leaf_name(c).as_deref() == Some(target))
                    {
                        found = Some((node.id.clone(), i));
                    }
                }
            });
            if let Some((id, index)) = found {
                self.surfaces.tabs.insert(id, index);
            }
        }
        match target {
            "part:composer" | "part:conversation" => self.editor.focus(w, cx),
            "part:editor" => self.show_files(w, cx),
            #[cfg(unix)]
            "part:terminal" if self.terminal.available() && !self.terminal.visible => {
                self.toggle_terminal(w, cx)
            }
            _ => {}
        }
        cx.notify();
    }

    /// Records the person's choice. The port keeps it private and local.
    pub(crate) fn surface_choose(
        &mut self,
        scope: Choice,
        surface: Option<String>,
        cx: &mut Cx<P>,
    ) {
        self.surfaces.preview = None;
        let surface = surface.filter(|id| id != CODING).or_else(|| {
            // Choosing Studio's layout for a task or place overrides a wider default.
            matches!(scope, Choice::Task(_) | Choice::Path(_)).then(|| CODING.to_owned())
        });
        self.surfaces
            .catalog
            .defaults
            .set(scope.clone(), surface.clone());
        if let Err(error) = self
            .port
            .borrow_mut()
            .surface(Request::Default { scope, surface })
        {
            self.surfaces.notice = Some(error);
        }
        cx.notify();
    }

    pub(crate) fn surface_request(&mut self, request: Request, cx: &mut Cx<P>) {
        if let Err(error) = self.port.borrow_mut().surface(request) {
            self.surfaces.notice = Some(error);
        }
        cx.notify();
    }

    /// Preview an embedded example without any port. Flows stay refused.
    pub(crate) fn surface_preview_example(&mut self, id: &str, w: &mut Window, cx: &mut Cx<P>) {
        let Some(example) = super::example(id) else {
            return;
        };
        match example.bundle() {
            Ok(bundle) => {
                self.surfaces.preview = Some(Listing {
                    bundle: Rc::new(bundle),
                    origin: Origin::Preview,
                });
                self.surfaces.previewed = Some(Source::Example(id.to_owned()));
                self.show(None, w, cx);
            }
            Err(problems) => {
                self.surfaces.problems = Some((id.to_owned(), problems));
                self.show(Some(Sheet::SurfaceProblems), w, cx);
            }
        }
    }

    /// Safe layout. Reserved: it is always in the palette and no Surface can hide it.
    pub(crate) fn surface_reset(&mut self, cx: &mut Cx<P>) {
        self.surfaces.safe = true;
        self.surfaces.preview = None;
        self.surfaces.notice = None;
        cx.notify();
    }

    pub(crate) fn surface_leave_safe(&mut self, cx: &mut Cx<P>) {
        self.surfaces.safe = false;
        self.surfaces.broken.clear();
        cx.notify();
    }

    /// Runs a command of the active Surface for a matching chord. Studio's own chords are refused
    /// when the Surface loads, so this never shadows one.
    pub(crate) fn surface_keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        if self.sheet.is_some() || e.is_held || self.editing_phrase(cx) {
            return;
        }
        let k = &e.keystroke;
        let m = k.modifiers;
        if !(m.platform || m.control || m.alt || k.key.starts_with('f')) {
            return;
        }
        let mac = cx.platform_info().is_mac();
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        let found = active
            .keys
            .iter()
            .find(|(chord, _)| chord.matches(&k.key, mac, m.platform, m.control, m.alt, m.shift))
            .map(|(_, command)| command.id.clone());
        // A chord whose only step is a verb that cannot act here, such as Capture without a
        // local terminal, is not bound for now. The palette leaves it out for the same reason.
        if let Some(id) = found
            && self.surface_command_blocked(&id).is_none()
        {
            w.prevent_default();
            cx.stop_propagation();
            self.surface_fire(
                Some(&bundle.hash),
                Trigger::Command { id },
                json!({}),
                Some(w),
                cx,
            );
        }
    }

    pub(crate) fn surface_cursor(&mut self, key: &str, index: usize, cx: &mut Cx<P>) {
        self.surfaces.cursors.insert(key.to_owned(), index);
        cx.notify();
    }

    /// A read-only picture of the active Surface, its context and what it contributes.
    pub fn surface_snapshot(&self) -> Snapshot {
        let s = &self.surfaces;
        let bundle = s.bundle();
        let active = slots::active(bundle, &s.mounted);
        let committed = s.engine.committed(&s.active.instance);
        Snapshot {
            id: bundle.id().to_owned(),
            version: bundle.manifest.version.clone(),
            hash: bundle.hash.clone(),
            origin: s.active.listing.origin,
            reason: s.active.reason.clone(),
            instance: s.active.instance.clone(),
            class: Class::of(s.viewport.0),
            context: self.surface_context(),
            state: Rc::unwrap_or_clone(s.state()),
            rev: committed.map_or(0, |(rev, _)| rev),
            mounted: s.mounted.iter().cloned().collect(),
            commands: active.commands.iter().map(|c| c.title.clone()).collect(),
            keys: active
                .keys
                .iter()
                .map(|(chord, c)| format!("{} {}", chord.label(true), c.id))
                .collect(),
            slots: active
                .entries
                .iter()
                .flat_map(|(slot, entries)| {
                    entries
                        .iter()
                        .map(move |e| format!("{}:{}", slot.name(), e.id))
                })
                .collect(),
            conflicts: active.conflicts.clone(),
            running: s.engine.running(&s.active.instance),
            waiting_decisions: s.asks.len()
                + usize::from(matches!(self.sheet, Some(Sheet::SurfaceAsk(_)))),
            notice: s.notice.clone(),
            skipped: s.active.skipped.clone(),
        }
    }
}

fn leaf_name(node: &Node) -> Option<String> {
    match &node.tree {
        Tree::Part { part, .. } => Some(format!("part:{}", part.name())),
        Tree::View { view } => Some(format!("view:{view}")),
        Tree::Slot { slot } => Some(format!("slot:{}", slot.name())),
        _ => None,
    }
}

/// Keys of views, used by drawing code to find a form draft or a field.
pub(crate) fn form_key(view: &str, key: &str) -> String {
    field_key(view, key, None)
}

pub(crate) fn input_key(view: &str, key: &str, name: Option<&str>) -> String {
    field_key(view, key, name)
}
