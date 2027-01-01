//! The working page's side of Surfaces: which Surface is active, the fields and timers of its
//! mounted views, and the route from every trigger through the engine to the port or to one of
//! Studio's own typed methods. A Surface gains no authority here that the person does not have.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::rc::Rc;
use std::time::Duration;

use gpui::{
    Entity, FocusHandle, Focusable, KeyDownEvent, ScrollHandle, Subscription,
    UniformListScrollHandle, Window, prelude::*,
};
use serde_json::{Map, Value, json};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode, Selection};

use super::expr::{self, Fuel, Scope};
use super::ir::{Bundle, El, Grant, Kind, Studio};
use super::layout::{self, Class, Node, Part, Tree};
use super::reduce::{self, Mismatch};
use super::runtime::{Destination, Effect, Engine};
use super::slots::{self, Content, SlotName};
use super::{
    Answer, CODING, Catalog, DraftCard, Handler, Listing, Origin, Place, Problem, Reason, Reply,
    Request, Scope as Choice, Snapshot, Source, Trigger, instance_of, resolve,
};
use crate::workspace::View;
use crate::{Cx, Port, Sheet, WorkingPage};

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
    loaded: String,
    _events: Subscription,
}

#[derive(Default)]
pub(crate) struct Form {
    pub(crate) value: Map<String, Value>,
    pub(crate) errors: Vec<Mismatch>,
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
    debounce: HashMap<String, gpui::Task<()>>,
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
            debounce: HashMap::new(),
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

    pub(crate) fn state(&self) -> Value {
        self.engine
            .view(&self.active.instance)
            .cloned()
            .unwrap_or(Value::Null)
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
        self.surface_handles(cx);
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

    /// Scroll, list and focus handles of mounted elements. They outlive frames, so positions,
    /// cursors and keyboard focus stay put while the state changes.
    fn surface_handles(&mut self, cx: &mut Cx<P>) {
        let bundle = self.surfaces.bundle().clone();
        let mut scrolls = vec!["part:changes".to_owned(), "part:my-view".to_owned()];
        let mut lists = Vec::new();
        let mut grids = Vec::new();
        for id in &self.surfaces.mounted {
            if let Some(Ok(view)) = bundle.views.get(id) {
                view.root.walk(&mut |el| {
                    let key = field_key(id, &el.key, None);
                    match el.kind {
                        Kind::Scroll { .. } => scrolls.push(key),
                        // A table that runs steps is also one keyboard stop for its rows.
                        Kind::Table { ref on, .. } => {
                            if !on.is_empty() {
                                grids.push(key.clone());
                            }
                            lists.push(key);
                        }
                        Kind::Cellgrid { .. } => grids.push(key),
                        // So is a list that runs steps.
                        Kind::List { ref on, .. } if !on.is_empty() => grids.push(key),
                        _ => {}
                    }
                });
            }
        }
        let s = &mut self.surfaces;
        s.scrolls.retain(|k, _| scrolls.contains(k));
        for key in scrolls {
            s.scrolls.entry(key).or_default();
        }
        s.lists.retain(|k, _| lists.contains(k));
        for key in lists {
            s.lists.entry(key).or_default();
        }
        s.focus.retain(|k, _| grids.contains(k));
        for key in grids {
            s.focus
                .entry(key)
                .or_insert_with(|| cx.focus_handle().tab_stop(true));
        }
    }

    fn surface_elements(&self) -> Vec<(String, El)> {
        let bundle = self.surfaces.bundle();
        let mut out = Vec::new();
        for id in &self.surfaces.mounted {
            if let Some(Ok(view)) = bundle.views.get(id) {
                view.root.walk(&mut |el| {
                    if matches!(
                        el.kind,
                        Kind::Input { .. } | Kind::Form { .. } | Kind::Timer { .. }
                    ) {
                        out.push((id.clone(), el.clone()));
                    }
                });
            }
        }
        out
    }

    fn surface_fields(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let state = self.surfaces.state();
        let mut wanted: Vec<(String, String, String, String)> = Vec::new();
        for (view, el) in self.surface_elements() {
            match &el.kind {
                Kind::Input {
                    bind,
                    label,
                    placeholder,
                    ..
                } => {
                    let text = expr::text(state.pointer(bind).unwrap_or(&Value::Null));
                    wanted.push((
                        field_key(&view, &el.key, None),
                        label.clone(),
                        placeholder.clone(),
                        text,
                    ));
                }
                Kind::Form { fields, .. } => {
                    let form_key = field_key(&view, &el.key, None);
                    let form = self.surfaces.forms.entry(form_key).or_insert_with(|| Form {
                        value: fields
                            .iter()
                            .map(|f| (f.name.clone(), reduce::default_of(&f.schema)))
                            .collect(),
                        errors: Vec::new(),
                    });
                    for f in fields {
                        if f.schema.get("type").and_then(Value::as_str) == Some("string")
                            && f.schema.get("enum").is_none()
                        {
                            let title = f
                                .schema
                                .get("title")
                                .and_then(Value::as_str)
                                .unwrap_or(f.name.as_str())
                                .to_owned();
                            let text = expr::text(form.value.get(&f.name).unwrap_or(&Value::Null));
                            wanted.push((
                                field_key(&view, &el.key, Some(&f.name)),
                                title,
                                String::new(),
                                text,
                            ));
                        }
                    }
                }
                _ => {}
            }
        }
        self.surfaces
            .fields
            .retain(|key, _| wanted.iter().any(|(k, ..)| k == key));
        for (key, label, placeholder, text) in wanted {
            if let Some(field) = self.surfaces.fields.get_mut(&key) {
                let focused = field.entity.focus_handle(cx).is_focused(w);
                if field.loaded != text && !focused && field.entity.read(cx).text() != text {
                    field.loaded = text.clone();
                    field.entity.update(cx, |input, cx| {
                        let _ = input.load_draft(
                            &text,
                            Selection::caret(text.encode_utf16().count()),
                            w,
                            cx,
                        );
                    });
                }
                continue;
            }
            let entity = cx.new(|cx| {
                Composer::new(Buffer::default(), Mode::Field, placeholder, cx).with_label(label)
            });
            entity.update(cx, |input, cx| {
                let _ =
                    input.load_draft(&text, Selection::caret(text.encode_utf16().count()), w, cx);
            });
            let owner = key.clone();
            let events = cx.subscribe_in(
                &entity,
                w,
                move |page, field, event: &ComposerEvent, w, cx| {
                    page.surface_field_event(&owner, field, event, w, cx);
                },
            );
            self.surfaces.fields.insert(
                key,
                Field {
                    entity,
                    loaded: text,
                    _events: events,
                },
            );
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
                } else if let Some(ms) = self.surface_debounce(&view, &el) {
                    let owner = key.to_owned();
                    let task = cx.spawn(async move |page, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(u64::from(ms)))
                            .await;
                        let _ = page.update(cx, |page, cx| {
                            let Some(entity) = page.surfaces.field(&owner).cloned() else {
                                return;
                            };
                            let value = entity.read(cx).text().to_owned();
                            if let Some(field) = page.surfaces.fields.get_mut(&owner) {
                                field.loaded = value.clone();
                            }
                            let trigger = Trigger::Element {
                                view: view.clone(),
                                key: el.clone(),
                                handler: Handler::Submit,
                            };
                            page.surface_fire(
                                Some(&hash),
                                trigger,
                                json!({ "value": value }),
                                None,
                                cx,
                            );
                        });
                    });
                    self.surfaces.debounce.insert(key.to_owned(), task);
                }
            }
            ComposerEvent::SubmitRequested(asked)
                if *asked == token && field.focus_handle(cx).is_focused(w) =>
            {
                if name.is_some() {
                    self.surface_submit_form(&view, &el, w, cx);
                } else {
                    self.surfaces.debounce.remove(key);
                    if let Some(f) = self.surfaces.fields.get_mut(key) {
                        f.loaded = text.clone();
                    }
                    let trigger = Trigger::Element {
                        view,
                        key: el,
                        handler: Handler::Submit,
                    };
                    self.surface_fire(Some(&hash), trigger, json!({ "value": text }), Some(w), cx);
                }
            }
            _ => {}
        }
    }

    fn surface_debounce(&self, view: &str, key: &str) -> Option<u32> {
        let Some(Ok(found)) = self.surfaces.bundle().views.get(view) else {
            return None;
        };
        let mut out = None;
        found.root.walk(&mut |el| {
            if el.key == key
                && let Kind::Input { debounce, .. } = &el.kind
            {
                out = *debounce;
            }
        });
        out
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
        if *reset {
            form.value = fields
                .iter()
                .map(|f| (f.name.clone(), reduce::default_of(&f.schema)))
                .collect();
        }
        let trigger = Trigger::Element {
            view: view.to_owned(),
            key: key.to_owned(),
            handler: Handler::Submit,
        };
        let hash = bundle.hash.clone();
        self.surface_fire(Some(&hash), trigger, json!({ "value": value }), Some(w), cx);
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
        let state = self.surfaces.state();
        let context = self.surface_context();
        let hash = self.surfaces.bundle().hash.clone();
        let none = Value::Null;
        let mut wanted = Vec::new();
        for (view, el) in self.surface_elements() {
            if let Kind::Timer { every, running, .. } = &el.kind {
                let scope = Scope::new(&state, &none, &context);
                if expr::eval(running, scope, &mut Fuel::default()).is_ok_and(|v| expr::truthy(&v))
                {
                    wanted.push((field_key(&view, &el.key, None), *every));
                }
            }
        }
        let prefix = format!("{hash}{SEP}");
        self.surfaces.timers.retain(|key, (every, _)| {
            key.starts_with(&prefix)
                && wanted
                    .iter()
                    .any(|(k, e)| key[prefix.len()..] == *k.as_str() && *e == *every)
        });
        for (key, every) in wanted {
            let full = format!("{prefix}{key}");
            if self.surfaces.timers.contains_key(&full) {
                continue;
            }
            let (view, el, _) = split_key(&key);
            let hash = hash.clone();
            let task = cx.spawn(async move |page, cx| {
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(u64::from(every)))
                        .await;
                    let alive = page.update(cx, |page, cx| {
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
            self.surfaces.timers.insert(full, (every, task));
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
        let summary = task.filter(|_| granted).map(|t| {
            json!({
                "id": t.id,
                "title": self.workspace.task_title(t, model),
                "phase": crate::controls::phase(t),
                "revision": t.revision,
                "branch": t.branch,
                "repo": t.plan.repo,
            })
        });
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
        // While a new version waits, the one on screen keeps running: the engine lets actions that
        // name no position wait for its flow and refuses the rest, on the version the person saw.
        if hash.is_some_and(|h| h != self.surfaces.bundle().hash) {
            return;
        }
        let bundle = self.surfaces.bundle().clone();
        let Some(steps) = super::steps_for(&bundle, &trigger, &self.surfaces.mounted) else {
            return;
        };
        if steps.is_empty() {
            return;
        }
        let context = self.surface_context();
        let preview = self.surfaces.previewing();
        let instance = self.surfaces.active.instance.clone();
        let effects = self
            .surfaces
            .engine
            .dispatch(&instance, &steps, &event, &context, preview);
        self.surface_apply(effects, w, cx);
    }

    fn surface_apply(&mut self, effects: Vec<Effect>, mut w: Option<&mut Window>, cx: &mut Cx<P>) {
        for effect in effects {
            match effect {
                Effect::Save { instance, stored } => {
                    if instance.starts_with("preview:") {
                        continue;
                    }
                    let saved = self
                        .port
                        .borrow_mut()
                        .surface(Request::Save { instance, stored });
                    if let Err(error) = saved {
                        self.surfaces.notice = Some(error);
                    }
                }
                Effect::Call(call) => {
                    let execution = call.execution.clone();
                    let sent = self.port.borrow_mut().surface(Request::Call(call));
                    if let Err(reason) = sent {
                        let more =
                            self.surfaces
                                .engine
                                .settle(&execution, false, &[], Some(&reason));
                        self.surface_apply(more, w.as_deref_mut(), cx);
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
                let effects =
                    self.surfaces
                        .engine
                        .settle(&execution, ok, &patch, reason.as_deref());
                self.surface_apply(effects, Some(w), cx);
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
            Reply::Saved { result, .. } => {
                if let Err(error) = result {
                    self.surfaces.notice = Some(format!("Surface state not saved · {error}"));
                }
            }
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
        let stored = s.engine.stored(&s.active.instance);
        Snapshot {
            id: bundle.id().to_owned(),
            version: bundle.manifest.version.clone(),
            hash: bundle.hash.clone(),
            origin: s.active.listing.origin,
            reason: s.active.reason.clone(),
            instance: s.active.instance.clone(),
            class: Class::of(s.viewport.0),
            context: self.surface_context(),
            state: s.state(),
            rev: stored.map_or(0, |st| st.rev),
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
