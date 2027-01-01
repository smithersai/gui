//! Native drawing of Surfaces: the layout tree, the parts and views in it, slot entries, the
//! title-row switcher and the sheets that install a Surface, ask before a command or explain a
//! problem. Every element is drawn by Studio with Studio's own styles.

use std::borrow::Cow;
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ops::{Deref, Range};
use std::rc::Rc;

use gpui::{
    AnyElement, ClickEvent, Div, FontWeight, KeyDownEvent, Pixels, Role as Aria, ScrollHandle,
    ScrollStrategy, Stateful, div, prelude::*, px, relative, rgb, uniform_list,
};
use serde_json::{Map, Value, json};
use studio_model::Model;

use super::expr::{self, Fuel, Scope};
use super::ir::{Align, Bundle, El, Field, Kind, Tone};
use super::layout::{self, Anchor, Axis, Class, Env, Node, Part, Rect, Size, Tree};
use super::lines::{self, Block, Lines, Look};
use super::page::{Ask, Chooser, Install, form_key, input_key};
use super::slots::{self, Content, Entry, Item, SlotName};
use super::{Handler, Origin, Reason, Request, Scope as Choice, Shelf, Source, Trigger};
use crate::controls::*;
use crate::{Cx, Port, Sheet, WorkingPage, code};

#[cfg(all(test, debug_assertions))]
pub(crate) use super::lines::Whole;

/// What the solver decided for this frame.
pub(crate) struct Frame {
    pub(crate) bundle: Rc<Bundle>,
    pub(crate) class: Class,
    pub(crate) sidebar: bool,
    pub(crate) header: bool,
    pub(crate) rail: bool,
    pub(crate) body: Rect,
    /// A task is open. The solver, the drawing and the mounted views all read this one answer,
    /// so a `task` condition never shows a leaf that the solver left out.
    pub(crate) task: bool,
    rects: HashMap<String, Rect>,
}

impl Frame {
    fn layout(&self) -> &layout::Layout {
        self.bundle
            .manifest
            .layouts
            .pick(self.class)
            .map(|(l, _)| l)
            .expect("a parsed Surface has a layout")
    }

    fn width_of(&self, id: &str) -> f32 {
        self.rects.get(id).map_or(self.body.w, |r| r.w)
    }

    /// Every drawn leaf with its rectangle, in id order, for labels.
    pub(crate) fn leaf_rects(&self) -> impl Iterator<Item = (&String, &Rect)> {
        let mut leaves: Vec<(&String, &Rect)> = self.rects.iter().collect();
        leaves.sort_by(|a, b| a.0.cmp(b.0));
        leaves.into_iter()
    }

    pub(crate) fn leaf_rect(&self, id: &str) -> Option<Rect> {
        self.rects.get(id).copied()
    }
}

/// Element drawing spends this budget, so data cannot make a view unbounded.
const DRAW_BUDGET: usize = 4_000;

/// How a keyboard reaches the rows of a list or table that runs steps.
const ROW_KEYS: &str = "Up and Down move. Return or Space opens the row.";

/// Why a drawing stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Spent {
    Elements,
    Fuel,
}

impl Spent {
    fn message(self) -> &'static str {
        match self {
            Self::Elements => {
                "This view draws more than 4,000 elements. Studio stopped drawing it."
            }
            Self::Fuel => {
                "This view needs more work to draw than Studio allows. Studio stopped drawing it."
            }
        }
    }

    /// The line that stands in a table for the rows that no longer fit its view's budget.
    fn rows_message(self) -> &'static str {
        match self {
            Self::Elements => {
                "This view draws more than 4,000 elements. Studio stopped drawing these rows."
            }
            Self::Fuel => {
                "This view needs more work to draw than Studio allows. Studio stopped drawing these rows."
            }
        }
    }
}

/// What a drawing has left when it ends. The rows of its tables draw later, as they scroll into
/// view, and spend from this, so every table of a drawing shares what the drawing left and no
/// table starts a budget of its own.
#[derive(Default)]
struct Left {
    elements: usize,
    /// `None` until the drawing ends.
    fuel: Option<Fuel>,
}

/// The items of a list, table or board as its drawing found them. Handlers keep them, so a click
/// names what the person saw. Items that stand in the state as they are stay there: a commit
/// replaces the shared state and never changes it, so keeping it costs no copy.
#[derive(Clone)]
enum Items {
    State(Rc<Value>, Rc<str>),
    Own(Rc<[Value]>),
}

impl Deref for Items {
    type Target = [Value];

    fn deref(&self) -> &[Value] {
        match self {
            Self::State(state, at) => state
                .pointer(at)
                .and_then(Value::as_array)
                .map_or(&[], Vec::as_slice),
            Self::Own(items) => items,
        }
    }
}

/// What the rows of one drawn table need when its list lays them out: the rows and columns as its
/// drawing found them, and what that drawing left.
struct Rows {
    hash: String,
    view: String,
    key: String,
    data: Items,
    columns: Vec<super::ir::Column>,
    clickable: bool,
    claimed: bool,
    left: Rc<Cell<Left>>,
    /// The elements that this table's rows paid for when they last drew.
    shown: Cell<usize>,
    /// The rows this table shows now, shared with its keyboard.
    drew: Rc<Cell<Drew>>,
}

/// The rows of a table that its list drew when it last laid them out, from `start` to `end`.
/// `stopped` says the view's budget left the rows from `end` on undrawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Drew {
    start: usize,
    end: usize,
    stopped: bool,
}

impl Drew {
    /// Before its list first lays out, a table shows no row.
    const NOTHING: Self = Self {
        start: 0,
        end: 0,
        stopped: true,
    };

    /// Whether the keyboard may open row `i`. While every row in view drew, a row out of view
    /// only waits to scroll in. Once the budget stopped rows, only the rows drawn open, so a row
    /// that the person never saw never runs its steps.
    fn opens(self, i: usize) -> bool {
        !self.stopped || (self.start..self.end).contains(&i)
    }
}

/// What a notice says when the keyboard asks a table for a row that its view's budget stopped.
const ROW_UNDRAWN: &str = "Studio stopped drawing that row, so it did not open.";

/// What one drawing of a view may still spend. Every element, and every control that an element
/// builds from data, pays before it is built. Every expression of the drawing spends the same
/// fuel. A part stays built in while the view that replaces it draws, so a replacement that
/// embeds its own part, directly or through another replacement, shows the built-in part there.
struct Draw {
    left: usize,
    spent: Option<Spent>,
    fuel: Fuel,
    replacing: Vec<Part>,
    /// The element that finished last drew a fault tile in its own place.
    faulted: bool,
    /// Focus handles tracked in this drawing. A handle tracks one element.
    claimed: HashSet<String>,
    /// The solved layout for embeds, solved once a drawing.
    frame: Option<Frame>,
    /// Where this drawing leaves what it did not spend, for the rows of its tables.
    rows: Rc<Cell<Left>>,
}

/// A drawing that ends hands what it has left to the rows of its tables.
impl Drop for Draw {
    fn drop(&mut self) {
        let fuel = std::mem::take(&mut self.fuel);
        self.rows.set(Left {
            elements: self.left,
            fuel: Some(fuel),
        });
    }
}

impl Draw {
    fn new() -> Self {
        Self {
            left: DRAW_BUDGET,
            spent: None,
            fuel: Fuel::default(),
            replacing: Vec::new(),
            faulted: false,
            claimed: HashSet::new(),
            frame: None,
            rows: Rc::default(),
        }
    }

    /// Draws a table's rows with what the drawing that built the table left in `rows`. The rows
    /// that the table showed before held `shown` elements. The rows drawn now take their place,
    /// so those elements come back first. `None` while that drawing has not ended.
    fn rows(rows: &Rc<Cell<Left>>, shown: usize) -> Option<Self> {
        let left = rows.take();
        let fuel = left.fuel?;
        Some(Self {
            left: left.elements + shown,
            spent: None,
            fuel,
            replacing: Vec::new(),
            faulted: false,
            claimed: HashSet::new(),
            frame: None,
            rows: rows.clone(),
        })
    }

    /// Charges `count` elements before they are built. False once the drawing is spent.
    fn take(&mut self, count: usize) -> bool {
        if self.spent.is_some() {
            return false;
        }
        if count > self.left {
            self.left = 0;
            self.spent = Some(Spent::Elements);
            return false;
        }
        // Elements spend fuel too, so a drawing whose expressions used it all stops here.
        if self.fuel.spend(count).is_err() {
            self.spent = Some(Spent::Fuel);
            return false;
        }
        self.left -= count;
        true
    }

    /// Why the drawing stopped, if it did. The last expression may have spent the last fuel
    /// after the last element paid, so this looks once more.
    fn finish(&mut self) -> Option<Spent> {
        if self.spent.is_none() && self.fuel.spend(1).is_err() {
            self.spent = Some(Spent::Fuel);
        }
        self.spent
    }

    /// The first element of this drawing that asks for the handle of `key` tracks it.
    fn claim(&mut self, key: &str) -> bool {
        self.claimed.insert(key.to_owned())
    }
}

/// The icon of the layout switcher. Models keeps [`MODELS_GLYPH`] right beside it, so the two
/// must never look alike.
pub(crate) const LAYOUT_GLYPH: Glyph = Glyph::Layout;

/// The widest a header entry draws in the title line. Studio clips its content inside that.
pub(crate) const HEADER_ENTRY: f32 = 180.;
/// Each item of the title line is followed by this gap.
const HEADER_GAP: f32 = 2.;
/// The More button of the title line and its gap.
const HEADER_MORE: f32 = 32.;

/// How many header entries, in their order, stay in the title line when `room` points of it are
/// free after Studio's own controls. The rest move to More, which then needs room of its own.
pub(crate) fn header_fit(room: f32, count: usize) -> usize {
    if count == 0 || !room.is_finite() || room <= 0. {
        return 0;
    }
    let each = HEADER_ENTRY + HEADER_GAP;
    if count as f32 * each <= room {
        return count;
    }
    (((room - HEADER_MORE) / each).floor().max(0.) as usize).min(count)
}

/// A generous guess of the width of one line of text, so an estimate never crowds a control.
pub(crate) fn text_room(text: &str, size: f32) -> f32 {
    text.chars().count() as f32 * size * 0.62
}

/// A lane of a board is at least this wide when its board has room for it. Narrower boards
/// wrap their lanes onto new rows, down to one lane a row with cards as wide as the board.
pub(crate) const LANE: f32 = 220.;

pub(super) fn tone_color(tone: Tone) -> u32 {
    match tone {
        Tone::Plain | Tone::Strong => INK,
        Tone::Dim => DIM,
        Tone::Danger => RED,
        Tone::Success => GREEN,
        Tone::Gold => GOLD,
    }
}

/// Named fills a cellgrid may use. Anything else draws as paper.
fn fill(name: &str) -> (u32, u32) {
    match name {
        "wash" => (WASH, INK),
        "gold" => (0xffe7a3, INK),
        "green" => (0xd6ecd9, GREEN),
        "red" => (0xf6d4cf, RED),
        "blue" => (0xdbe6f5, INK),
        "dim" => (RULE, DIM),
        "ink" => (INK, PAPER),
        _ => (PAPER, INK),
    }
}

fn glyph_of(name: &str) -> Glyph {
    match name {
        "search" => Glyph::Search,
        "new" => Glyph::New,
        "sidebar" => Glyph::Sidebar,
        #[cfg(unix)]
        "terminal" => Glyph::Terminal,
        "inbox" => Glyph::Inbox,
        "chevron-left" => Glyph::ChevronLeft,
        "chevron-right" => Glyph::ChevronRight,
        "chevron-down" => Glyph::ChevronDown,
        "stop" => Glyph::Stop,
        "branch" => Glyph::Branch,
        "file" => Glyph::File,
        "folder" => Glyph::Folder,
        "device" => Glyph::Device,
        "arrow-up" => Glyph::ArrowUp,
        "check" => Glyph::Check,
        "alert" => Glyph::Alert,
        "clock" => Glyph::Clock,
        "review" => Glyph::Review,
        _ => Glyph::Layers,
    }
}

pub(super) fn id_of(parts: &[&str]) -> String {
    let mut out = String::from("surface");
    for part in parts {
        out.push('-');
        out.push_str(part);
    }
    out
}

/// An error in place of an element. Its id scopes the text inside, so two tiles with the same
/// words never share an id.
fn fault_tile(id: String, title: &str, message: &str) -> Stateful<Div> {
    column()
        .id(id)
        .debug_selector(|| "surface-error".into())
        .p(px(12.))
        .rounded(px(6.))
        .border_1()
        .border_color(rgb(RED))
        .bg(rgb(0xfff4f1))
        .child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(RED))
                .child(words(title)),
        )
        .child(note(message))
}

fn meter(fraction: f32, width: Option<f32>) -> Div {
    let fraction = if fraction.is_finite() {
        fraction.clamp(0., 1.)
    } else {
        0.
    };
    div()
        .flex_none()
        .h(px(8.))
        .rounded(px(4.))
        .bg(rgb(WASH))
        .border_1()
        .border_color(rgb(RULE))
        .map(|s| match width {
            Some(w) => s.w(px(w)),
            None => s.w_full(),
        })
        .child(
            div()
                .h_full()
                .rounded(px(4.))
                .bg(rgb(GREEN))
                .w(relative(fraction)),
        )
}

impl<P: Port> WorkingPage<P> {
    /// Solves the active layout for this window.
    pub(crate) fn surface_frame(
        &self,
        model: &Model,
        width: Pixels,
        height: Pixels,
        header: f32,
    ) -> Frame {
        let mut bundle = self.surfaces.bundle().clone();
        let (width, height) = (f32::from(width), f32::from(height));
        if bundle.manifest.layouts.pick(Class::of(width)).is_none() {
            bundle = super::coding();
        }
        let (layout, class) = bundle
            .manifest
            .layouts
            .pick(Class::of(width))
            .expect("coding has every layout");
        let active = slots::active(&bundle, &self.surfaces.mounted);
        let rail_entries = !active.slot(SlotName::Rail).is_empty();
        #[cfg(unix)]
        let terminal_open = self.terminal.visible && self.terminal.available();
        #[cfg(not(unix))]
        let terminal_open = false;
        let natural = |node: &Node, axis: Axis| -> f32 {
            match &node.tree {
                Tree::Part {
                    part: Part::Terminal,
                    props,
                } if axis == Axis::Column && terminal_open => {
                    height * props.get("height").and_then(Value::as_f64).unwrap_or(38.) as f32
                        / 100.
                }
                _ => 0.,
            }
        };
        let task = self.surface_task(model);
        let env = Env {
            width,
            height,
            sidebar_hidden: self.rail_hidden,
            rail_entries,
            header,
            banner: 0.,
            task,
            route: self.surface_route(),
            tabs: &self.surfaces.tabs,
            natural: &natural,
        };
        let mut solved = layout::solve(layout, class, &env);
        // The person's swaps apply after the solve. An empty overlay and Safe layout change nothing.
        if !self.surfaces.safe {
            self.working.desk.overlay.apply(bundle.id(), &mut solved);
        }
        let rects = solved
            .leaves
            .iter()
            .map(|p| (p.node.id.clone(), p.rect))
            .collect();
        Frame {
            class,
            sidebar: solved.sidebar.is_some(),
            header: layout.chrome.header,
            rail: solved.rail.is_some(),
            body: solved.body,
            task,
            rects,
            bundle: bundle.clone(),
        }
    }

    /// A task is open here: a key names a task that the model still lists. Layout conditions,
    /// drawing and the mounted views all ask this one question.
    pub(crate) fn surface_task(&self, model: &Model) -> bool {
        self.key.is_some() && self.current(model).is_some()
    }

    /// The body of the page: the layout tree, with the rail strip when it has entries.
    pub(crate) fn surface_body(
        &self,
        frame: &Frame,
        model: &Model,
        viewport: gpui::Size<Pixels>,
        cx: &Cx<P>,
    ) -> Div {
        let root = &frame.layout().root;
        let body = self
            .surface_node(root, frame, model, viewport, true, cx)
            .unwrap_or_else(|| {
                column()
                    .child(note("This layout shows nothing at this size."))
                    .p(px(14.))
            });
        let body = body.flex_1().min_h_0().min_w_0().w_full();
        if frame.rail {
            row()
                .flex_1()
                .min_h_0()
                .w_full()
                .items_start()
                .gap_0()
                .child(self.surface_rail(cx))
                .child(body.h_full())
        } else {
            body
        }
    }

    fn surface_node(
        &self,
        node: &Node,
        frame: &Frame,
        model: &Model,
        viewport: gpui::Size<Pixels>,
        fill: bool,
        cx: &Cx<P>,
    ) -> Option<Div> {
        let (width, height) = (f32::from(viewport.width), f32::from(viewport.height));
        let task = frame.task;
        let shows = |n: &Node| layout::visible(&n.when, width, height, task, self.surface_route());
        if !shows(node) {
            return None;
        }
        // A swapped leaf draws its partner's content in its place.
        let node = self.working_partner(frame, node);
        if node.leaf() {
            // A floated leaf draws above the page once, and its place says where it went.
            if self.working_lifted(frame, node) {
                return Some(self.working_placeholder(node, cx));
            }
            return self.surface_leaf(
                node,
                frame,
                model,
                viewport,
                fill,
                frame.width_of(&node.id),
                cx,
            );
        }
        let boxed = || {
            div()
                .flex()
                .flex_col()
                .min_w_0()
                .min_h_0()
                .overflow_hidden()
        };
        Some(match &node.tree {
            Tree::Split { axis, children } | Tree::Stack { axis, children } => {
                let split = matches!(node.tree, Tree::Split { .. });
                let mut container = boxed();
                if *axis == Axis::Row {
                    container = container.flex_row();
                }
                for child in children {
                    let size = child
                        .size
                        .unwrap_or(if split { Size::Fr(1.) } else { Size::Auto });
                    let fills = !matches!(size, Size::Auto);
                    if let Some(inner) = self.surface_node(child, frame, model, viewport, fills, cx)
                    {
                        container = container.child(sized(inner, child, size, *axis, viewport));
                    }
                }
                container
            }
            Tree::Tabs { children } => {
                let visible: Vec<&Node> = children.iter().filter(|c| shows(c)).collect();
                if visible.is_empty() {
                    return None;
                }
                let active = self
                    .surfaces
                    .tabs
                    .get(&node.id)
                    .copied()
                    .unwrap_or(0)
                    .min(visible.len() - 1);
                let bar = row()
                    .id(id_of(&["tabs", &node.id]))
                    .flex_none()
                    .h(px(layout::TAB_BAR))
                    .px(px(8.))
                    .gap(px(2.))
                    .border_b_1()
                    .border_color(rgb(RULE))
                    .role(Aria::Group)
                    .aria_label("Panels")
                    .children(visible.iter().enumerate().map(|(i, child)| {
                        let id = node.id.clone();
                        button(
                            id_of(&["tab", &node.id, &i.to_string()]),
                            child.label(),
                            true,
                            cx.listener(move |page, _, _, cx| {
                                page.surfaces.tabs.insert(id.clone(), i);
                                cx.notify();
                            }),
                        )
                        .aria_selected(i == active)
                        .when(i == active, |s| s.bg(rgb(0xe3e2d9)))
                    }));
                let inner = self
                    .surface_node(visible[active], frame, model, viewport, true, cx)
                    .unwrap_or_else(boxed);
                boxed().child(bar).child(inner.flex_1())
            }
            Tree::Overlay {
                base,
                layer,
                anchor,
                width: w,
                height: h,
            } => {
                let mut stack = boxed().relative();
                if let Some(base) = self.surface_node(base, frame, model, viewport, true, cx) {
                    stack = stack.child(base.flex_1());
                }
                if let Some(content) = self.surface_node(layer, frame, model, viewport, true, cx) {
                    // The solver's rule: the layer keeps 12 points from every edge of its overlay
                    // and shrinks to fit there, then sits at its anchor. A layer larger than the
                    // window stays whole and exactly where the solver placed it.
                    let card = div()
                        .flex_none()
                        .w(px(*w))
                        .h(px(*h))
                        .max_w(relative(1.))
                        .max_h(relative(1.))
                        .flex()
                        .flex_col()
                        .rounded(px(8.))
                        .border_1()
                        .border_color(rgb(EDGE))
                        .bg(rgb(0xfffefa))
                        .overflow_hidden()
                        .child(content.flex_1());
                    let room = div()
                        .absolute()
                        .top(px(12.))
                        .left(px(12.))
                        .right(px(12.))
                        .bottom(px(12.))
                        .flex()
                        .flex_row();
                    let room = match anchor {
                        Anchor::TopLeft => room.justify_start().items_start(),
                        Anchor::TopRight => room.justify_end().items_start(),
                        Anchor::BottomLeft => room.justify_start().items_end(),
                        Anchor::BottomRight => room.justify_end().items_end(),
                        Anchor::Center => room.justify_center().items_center(),
                    };
                    let selector = format!("overlay-{}", layer.id);
                    stack = stack.child(room.child(card.debug_selector(move || selector)));
                }
                stack
            }
            Tree::Part { .. } | Tree::View { .. } | Tree::Slot { .. } => return None,
        })
    }

    /// One leaf: a native part, a view or a slot placed as a panel. The layout and a float both
    /// draw leaves here, and a native part still appears once a frame.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn surface_leaf(
        &self,
        node: &Node,
        frame: &Frame,
        model: &Model,
        viewport: gpui::Size<Pixels>,
        fill: bool,
        width: f32,
        cx: &Cx<P>,
    ) -> Option<Div> {
        let boxed = || {
            div()
                .flex()
                .flex_col()
                .min_w_0()
                .min_h_0()
                .overflow_hidden()
        };
        Some(match &node.tree {
            Tree::Part { part, props } => {
                let selector = format!("part-{}", part.name());
                boxed()
                    .debug_selector(move || selector)
                    .child(self.surface_part(
                        &node.id, *part, props, width, fill, frame, model, viewport, None, cx,
                    ))
            }
            Tree::View { view } => {
                let selector = format!("view-{view}");
                boxed()
                    .debug_selector(move || selector)
                    .child(self.surface_view_panel(id_of(&["panel", &node.id]), view, cx))
            }
            Tree::Slot { slot } => boxed().child(self.surface_slot_panel(&node.id, *slot, cx)),
            _ => return None,
        })
    }

    /// The leaves that the layout draws now, with each set of tabs as chosen, in layout order.
    pub(crate) fn surface_drawn_leaves<'a>(&self, frame: &'a Frame) -> Vec<&'a Node> {
        fn visit<'a>(
            node: &'a Node,
            shows: &dyn Fn(&Node) -> bool,
            tabs: &HashMap<String, usize>,
            out: &mut Vec<&'a Node>,
        ) {
            if !shows(node) {
                return;
            }
            match &node.tree {
                Tree::Split { children, .. } | Tree::Stack { children, .. } => {
                    for child in children {
                        visit(child, shows, tabs, out);
                    }
                }
                Tree::Tabs { children } => {
                    let visible: Vec<&Node> = children.iter().filter(|c| shows(c)).collect();
                    let index = tabs
                        .get(&node.id)
                        .copied()
                        .unwrap_or(0)
                        .min(visible.len().saturating_sub(1));
                    if let Some(child) = visible.get(index) {
                        visit(child, shows, tabs, out);
                    }
                }
                Tree::Overlay { base, layer, .. } => {
                    visit(base, shows, tabs, out);
                    visit(layer, shows, tabs, out);
                }
                Tree::Part { .. } | Tree::View { .. } | Tree::Slot { .. } => out.push(node),
            }
        }
        let (width, height) = self.surfaces.viewport;
        let task = frame.task;
        let route = self.surface_route();
        let shows = |n: &Node| layout::visible(&n.when, width, height, task, route);
        let mut out = Vec::new();
        visit(&frame.layout().root, &shows, &self.surfaces.tabs, &mut out);
        out
    }

    /// A floated leaf's title and content for the float layer, `width` wide. `None` while this
    /// layout draws no summonable leaf with that float id, so the float waits for one.
    pub(crate) fn surface_floated(
        &self,
        key: &str,
        frame: &Frame,
        model: &Model,
        width: f32,
        cx: &Cx<P>,
    ) -> Option<(String, Div)> {
        let summonable = &frame.bundle.manifest.working.summonable;
        let node = self.surface_drawn_leaves(frame).into_iter().find(|n| {
            summonable.contains(&n.id)
                && crate::working_set::view::leaf_key(n).as_deref() == Some(key)
        })?;
        let viewport = gpui::size(px(self.surfaces.viewport.0), px(self.surfaces.viewport.1));
        let content = self.surface_leaf(node, frame, model, viewport, true, width, cx)?;
        Some((node.label(), content))
    }

    /// A native part, or the view that replaces it. `place` names where it is drawn, a layout node
    /// or an embed, so the ids of two places never meet. `draw` is the drawing of the view that
    /// embeds the part, so a replacement spends from the same budget. A layout leaf has none.
    ///
    /// While its replacement draws, a part is itself: an embed of it inside that view, directly
    /// or through other replacements, draws the built-in part. A replacement that cannot draw
    /// shows the built-in part too, with a line that says why.
    #[allow(clippy::too_many_arguments)]
    fn surface_part(
        &self,
        place: &str,
        part: Part,
        props: &Map<String, Value>,
        width: f32,
        fill: bool,
        frame: &Frame,
        model: &Model,
        viewport: gpui::Size<Pixels>,
        draw: Option<&mut Draw>,
        cx: &Cx<P>,
    ) -> AnyElement {
        let mut failed = None;
        if let Some(replacement) = slots::replacement(&frame.bundle, part) {
            let nested = draw.is_some();
            let mut own = None;
            let draw = match draw {
                Some(draw) => draw,
                None => own.insert(Draw::new()),
            };
            if !draw.replacing.contains(&part) {
                draw.replacing.push(part);
                let drawn = self.surface_view_drawn(&frame.bundle, &replacement.view, draw, cx);
                draw.replacing.pop();
                match drawn {
                    Ok(content) => {
                        return view_frame(
                            &frame.bundle,
                            id_of(&["replace", place]),
                            &replacement.view,
                            content,
                        )
                        .into_any_element();
                    }
                    // The view around this embed ran out as well, and its panel says so.
                    Err(_) if nested && draw.spent.is_some() => return div().into_any_element(),
                    Err(_) => failed = Some(view_title(&frame.bundle, &replacement.view)),
                }
            }
        }
        let native =
            self.surface_native(place, part, props, width, fill, frame, model, viewport, cx);
        match failed {
            None => native,
            Some(title) => column()
                .id(id_of(&["fallback", place]))
                .debug_selector(|| "surface-replacement-fallback".into())
                .flex_1()
                .min_h_0()
                .child(
                    note(format!(
                        "{title} could not be drawn, so Studio shows its own {} here.",
                        part.title()
                    ))
                    .px(px(14.))
                    .pt(px(8.)),
                )
                .child(native)
                .into_any_element(),
        }
    }

    /// Studio's own part. A native part appears once a frame.
    #[allow(clippy::too_many_arguments)]
    fn surface_native(
        &self,
        place: &str,
        part: Part,
        props: &Map<String, Value>,
        width: f32,
        fill: bool,
        frame: &Frame,
        model: &Model,
        viewport: gpui::Size<Pixels>,
        cx: &Cx<P>,
    ) -> AnyElement {
        if !self.surfaces.drawn.borrow_mut().insert(part) {
            return note(format!("{} is shown in another panel.", part.title()))
                .id(id_of(&["again", place]))
                .p(px(14.))
                .into_any_element();
        }
        let wide = width > 800.;
        match part {
            Part::Conversation => {
                let dock = props.get("composer").and_then(Value::as_str) != Some("none")
                    && self.surfaces.drawn.borrow_mut().insert(Part::Composer);
                self.conversation_part(model, px(width), viewport, dock, cx)
                    .into_any_element()
            }
            Part::Composer => self
                .composer_part(model, px(width), viewport, cx)
                .into_any_element(),
            Part::Terminal => {
                #[cfg(unix)]
                {
                    if self.terminal.available() && self.terminal.visible {
                        let height = (!fill).then(|| {
                            viewport.height
                                * (props.get("height").and_then(Value::as_f64).unwrap_or(38.)
                                    as f32
                                    / 100.)
                        });
                        return self
                            .terminal_panel(height, px(width), cx)
                            .into_any_element();
                    }
                    if !fill {
                        return div().into_any_element();
                    }
                    if self.terminal.available() {
                        return column()
                            .flex_1()
                            .p(px(14.))
                            .items_start()
                            .child(note("No terminal is open."))
                            .child(button(
                                "surface-open-terminal",
                                "Open terminal",
                                true,
                                cx.listener(|p, _, w, cx| p.toggle_terminal(w, cx)),
                            ))
                            .into_any_element();
                    }
                }
                if fill {
                    note("Local terminals are unavailable here.")
                        .p(px(14.))
                        .into_any_element()
                } else {
                    div().into_any_element()
                }
            }
            Part::Editor => match self.files_surface(model, wide, cx) {
                Some(files) => files.flex_1().into_any_element(),
                None => {
                    let path = props.get("path").and_then(Value::as_str).map(str::to_owned);
                    let label = path
                        .as_deref()
                        .map_or_else(|| "Open files".to_owned(), |p| format!("Open {p}"));
                    let enabled = self.can_show_files(model);
                    column()
                        .flex_1()
                        .p(px(14.))
                        .items_start()
                        .child(note("Committed files of this repository open here."))
                        .child(button(
                            "surface-open-files",
                            label,
                            enabled,
                            cx.listener(move |p, _, w, cx| match &path {
                                Some(path) => p.open_path(path, w, cx),
                                None => p.show_files(w, cx),
                            }),
                        ))
                        .into_any_element()
                }
            },
            Part::ChangesReview => scrolling(
                div().id("surface-changes"),
                self.surface_scroll("part:changes"),
            )
            .flex_1()
            .min_h_0()
            .p(px(14.))
            .child(self.changes_part(model, wide, cx))
            .into_any_element(),
            Part::MyView => scrolling(
                div().id("surface-my-view"),
                self.surface_scroll("part:my-view"),
            )
            .flex_1()
            .min_h_0()
            .p(px(14.))
            .child(self.my_view_part(model, cx))
            .into_any_element(),
            Part::Sidebar => {
                if frame.sidebar {
                    note("Work is in the sidebar.")
                        .p(px(14.))
                        .into_any_element()
                } else {
                    self.rail_view(model, false, cx).w_full().into_any_element()
                }
            }
        }
    }

    /// Scroll positions live in the page, so they survive every frame. Each frame's preparation
    /// creates the handles of mounted views. Sheets replace the page, so their handle is free here.
    fn surface_scroll(&self, key: &str) -> &ScrollHandle {
        self.surfaces.scrolls.get(key).unwrap_or(&self.dialog)
    }

    /// A view of the active bundle in its own panel, or an error tile. `id` is unique to the place
    /// that draws the panel, so the same view can appear twice without sharing element ids.
    pub(crate) fn surface_view_panel(&self, id: String, view: &str, cx: &Cx<P>) -> Stateful<Div> {
        let bundle = self.surfaces.bundle().clone();
        let mut draw = Draw::new();
        let (Ok(content) | Err(content)) = self.surface_view_drawn(&bundle, view, &mut draw, cx);
        view_frame(&bundle, id, view, content)
    }

    /// Draws a view of `bundle` with `draw`. `Err` holds what shows instead when the view could
    /// not draw: it is missing or invalid, its drawing ran out or its root is a fault. Nothing of
    /// a failed drawing is shown, so the parts that it drew are free for another place again.
    fn surface_view_drawn(
        &self,
        bundle: &Rc<Bundle>,
        view: &str,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> Result<AnyElement, AnyElement> {
        let found = match bundle.views.get(view) {
            Some(Ok(found)) => found,
            Some(Err(message)) => {
                return Err(fault_tile(id_of(&[view, "fault"]), view, message).into_any_element());
            }
            None => {
                return Err(fault_tile(
                    id_of(&[view, "missing"]),
                    view,
                    "This view is missing from the bundle.",
                )
                .into_any_element());
            }
        };
        let parts = self.surfaces.drawn.borrow().clone();
        let state = self.surfaces.state();
        let context = self.surface_context();
        let none = Value::Null;
        let drawn = self.surface_el(
            bundle,
            view,
            &found.root,
            Scope::new(&state, &none, &context),
            draw,
            cx,
        );
        if let Some(spent) = draw.finish() {
            *self.surfaces.drawn.borrow_mut() = parts;
            return Err(
                fault_tile(id_of(&[view, "budget"]), &found.title, spent.message())
                    .into_any_element(),
            );
        }
        if draw.faulted {
            *self.surfaces.drawn.borrow_mut() = parts;
            return Err(drawn);
        }
        Ok(drawn)
    }

    fn eval_text(&self, expr: &Value, scope: Scope<'_>, fuel: &mut Fuel) -> Result<String, String> {
        expr::see(expr, scope, fuel)
            .map(|v| expr::text(&v))
            .map_err(|f| f.0)
    }

    fn eval(&self, expr: &Value, scope: Scope<'_>, fuel: &mut Fuel) -> Result<Value, String> {
        expr::eval(expr, scope, fuel).map_err(|f| f.0)
    }

    /// A list to draw, or `None` when the value is not one.
    fn eval_items(
        &self,
        expr: &Value,
        scope: Scope<'_>,
        fuel: &mut Fuel,
    ) -> Result<Option<Items>, String> {
        let own = match expr::see(expr, scope, fuel).map_err(|f| f.0)? {
            Cow::Owned(Value::Array(items)) => items,
            Cow::Borrowed(Value::Array(items)) => {
                // `{"$state": "/path"}` names a place in the state that this frame shares.
                let state = self.surfaces.state();
                if let Value::Object(read) = expr
                    && read.len() == 1
                    && let Some(at) = read.get("$state").and_then(Value::as_str)
                    && std::ptr::eq(Rc::as_ptr(&state), scope.state)
                {
                    return Ok(Some(Items::State(state, at.into())));
                }
                items.clone()
            }
            _ => return Ok(None),
        };
        Ok(Some(Items::Own(own.into())))
    }

    #[allow(clippy::too_many_lines)]
    fn surface_el(
        &self,
        bundle: &Rc<Bundle>,
        view: &str,
        el: &El,
        scope: Scope<'_>,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> AnyElement {
        draw.faulted = false;
        if !draw.take(1) {
            return div().into_any_element();
        }
        // Keys are unique in a view, and the panel, entry, list item or card around an element
        // has an id of its own, so these ids never repeat under one parent.
        let id = |suffix: &str| id_of(&[view, &el.key, suffix]);
        // A fault draws a tile in the element's place. The drawing learns of it at the end.
        let faulted = Cell::new(false);
        let fault = |title: &str, message: &str| {
            faulted.set(true);
            fault_tile(id("fault"), title, message).into_any_element()
        };
        if let Some(when) = &el.when {
            match expr::see(when, scope, &mut draw.fuel) {
                Ok(v) if !expr::truthy(&v) => return div().into_any_element(),
                Ok(_) => {}
                Err(message) => {
                    draw.faulted = true;
                    return fault("Condition", &message.0);
                }
            }
        }
        let fire = |handler: Handler, event: Value| {
            let hash = bundle.hash.clone();
            let trigger = Trigger::Element {
                view: view.to_owned(),
                key: el.key.clone(),
                handler,
            };
            cx.listener(move |page, _: &ClickEvent, w, cx| {
                page.surface_fire(Some(&hash), trigger.clone(), event.clone(), Some(w), cx);
            })
        };
        let drawn: AnyElement = match &el.kind {
            Kind::Text {
                text,
                tone,
                size,
                mono,
            } => match self.eval_text(text, scope, &mut draw.fuel) {
                Ok(text) => {
                    let look = Look {
                        tone: *tone,
                        size: *size,
                        mono: *mono,
                    };
                    lines::line(id("text"), text, look).into_any_element()
                }
                Err(message) => fault("Text", &message),
            },
            Kind::Markdown { text } => match self.eval_text(text, scope, &mut draw.fuel) {
                Ok(text) => markdown(id("markdown"), &text, draw).into_any_element(),
                Err(message) => fault("Markdown", &message),
            },
            Kind::Icon { name, tone } => icon(glyph_of(name))
                .text_color(rgb(tone_color(*tone)))
                .into_any_element(),
            Kind::Stack {
                children,
                gap,
                align,
            } => {
                let mut out = column().gap(px(*gap));
                out = match align {
                    Align::Center => out.items_center(),
                    Align::End => out.items_end(),
                    _ => out,
                };
                out.children(
                    children
                        .iter()
                        .map(|c| self.grown(bundle, view, c, scope, draw, cx)),
                )
                .into_any_element()
            }
            Kind::Row {
                children,
                gap,
                wrap,
                align,
            } => {
                let mut out = row().gap(px(*gap)).when(*wrap, |s| s.flex_wrap());
                out = match align {
                    Align::Center => out.justify_center(),
                    Align::End => out.justify_end(),
                    Align::Between => out.justify_between(),
                    Align::Start => out,
                };
                out.children(
                    children
                        .iter()
                        .map(|c| self.grown(bundle, view, c, scope, draw, cx)),
                )
                .into_any_element()
            }
            Kind::Grid {
                children,
                columns,
                gap,
            } => {
                let drawn: Vec<AnyElement> = children
                    .iter()
                    .map(|c| self.surface_el(bundle, view, c, scope, draw, cx))
                    .collect();
                let mut grid = column().gap(px(*gap));
                let mut cells = drawn.into_iter().peekable();
                while cells.peek().is_some() {
                    let line: Vec<AnyElement> =
                        cells.by_ref().take(usize::from(*columns)).collect();
                    let missing = usize::from(*columns) - line.len();
                    grid = grid.child(
                        row()
                            .gap(px(*gap))
                            .items_start()
                            .children(line.into_iter().map(|c| div().flex_1().min_w_0().child(c)))
                            .children((0..missing).map(|_| div().flex_1())),
                    );
                }
                grid.into_any_element()
            }
            Kind::Scroll { children, height } => {
                let key = input_key(view, &el.key, None);
                scrolling(div().id(id("scroll")), self.surface_scroll(&key))
                    .min_h_0()
                    .flex_1()
                    .when_some(*height, |s, h| s.flex_none().h(px(h)))
                    .child(
                        column()
                            .flex_none()
                            .gap(px(lines::GAP))
                            .children(self.scrolled(bundle, view, children, scope, draw, cx)),
                    )
                    .into_any_element()
            }
            Kind::List {
                items,
                item,
                empty,
                on,
                label,
            } => match self.eval_items(items, scope, &mut draw.fuel) {
                Ok(Some(rows)) if rows.is_empty() => {
                    note(empty.clone().unwrap_or_else(|| "Nothing here yet.".into()))
                        .id(id("empty"))
                        .into_any_element()
                }
                Ok(Some(rows)) => self.surface_list(
                    bundle,
                    view,
                    el,
                    rows,
                    item,
                    !on.is_empty(),
                    label,
                    scope,
                    draw,
                    cx,
                ),
                Ok(None) => fault("List", "items must be a list."),
                Err(message) => fault("List", &message),
            },
            Kind::Table {
                rows,
                columns,
                height,
                on,
                label,
            } => match self.eval_items(rows, scope, &mut draw.fuel) {
                Ok(Some(data)) => self.surface_table(
                    &bundle.hash,
                    view,
                    el,
                    data,
                    columns,
                    *height,
                    !on.is_empty(),
                    label,
                    draw,
                    cx,
                ),
                Ok(None) => fault("Table", "rows must be a list."),
                Err(message) => fault("Table", &message),
            },
            Kind::Form {
                fields,
                required,
                submit,
                label,
                ..
            } => self
                .surface_form(
                    view,
                    &el.key,
                    fields,
                    required,
                    submit,
                    label,
                    &bundle.hash,
                    draw,
                    cx,
                )
                .into_any_element(),
            Kind::Input { label, bind, .. } => {
                let key = input_key(view, &el.key, None);
                let field = match self.surfaces.field(&key) {
                    Some(field) => div().child(field.clone()),
                    None => note(expr::text(
                        scope.state.pointer(bind).unwrap_or(&Value::Null),
                    )),
                };
                column()
                    .id(id("input"))
                    .gap(px(4.))
                    .child(small().child(label.clone()))
                    .child(field)
                    .into_any_element()
            }
            Kind::Select {
                bind,
                label,
                options,
                ..
            } => match self.eval(options, scope, &mut draw.fuel) {
                // Every choice is a button, so each one pays before any is built.
                Ok(Value::Array(options)) if !draw.take(options.len()) => div().into_any_element(),
                Ok(Value::Array(options)) => {
                    let current = scope.state.pointer(bind).cloned().unwrap_or(Value::Null);
                    let choices = options.iter().enumerate().map(|(i, option)| {
                        let (value, text) = match option {
                            Value::Object(o) => (
                                o.get("value").cloned().unwrap_or(Value::Null),
                                expr::text(o.get("label").unwrap_or(&Value::Null)),
                            ),
                            other => (other.clone(), expr::text(other)),
                        };
                        let chosen = expr::equal(&value, &current);
                        button(
                            id(&format!("option-{i}")),
                            text,
                            true,
                            fire(Handler::On, json!({ "value": value })),
                        )
                        .aria_selected(chosen)
                        .border_color(rgb(if chosen { INK } else { RULE }))
                        .when(chosen, |s| s.bg(rgb(0xffefb6)))
                    });
                    column()
                        .gap(px(4.))
                        .child(small().child(label.clone()))
                        .child(
                            row()
                                .id(id("options"))
                                .flex_wrap()
                                .gap(px(4.))
                                .role(Aria::Group)
                                .aria_label(label.clone())
                                .children(choices),
                        )
                        .into_any_element()
                }
                Ok(_) => fault(label, "options must be a list."),
                Err(message) => fault(label, &message),
            },
            Kind::Toggle { bind, label, .. } => {
                let on = scope.state.pointer(bind).is_some_and(expr::truthy);
                toggle(
                    id("toggle"),
                    label,
                    on,
                    fire(Handler::On, json!({ "value": !on })),
                )
                .into_any_element()
            }
            Kind::Slider {
                bind,
                label,
                min,
                max,
                step,
                ..
            } => {
                let now = scope
                    .state
                    .pointer(bind)
                    .and_then(Value::as_f64)
                    .unwrap_or(*min);
                let next = |delta: f64| {
                    expr::number(within(now + delta, Some(*min), Some(*max))).unwrap_or(Value::Null)
                };
                let control = stepper(
                    (id("less"), id("more")),
                    label,
                    &expr::text(&expr::number(now).unwrap_or(Value::Null)),
                    ((now - min) / (max - min)) as f32,
                    (now > *min, now < *max),
                    (
                        fire(Handler::On, json!({ "value": next(-step) })),
                        fire(Handler::On, json!({ "value": next(*step) })),
                    ),
                );
                column()
                    .gap(px(4.))
                    .child(small().child(label.clone()))
                    .child(control)
                    .into_any_element()
            }
            Kind::Button {
                label,
                icon: glyph,
                primary: main,
                danger,
                value,
                enabled,
                ..
            } => {
                // A button whose label, state or value cannot be worked out is a fault, never a
                // button that runs its steps with an error for a name or a value.
                let text = self.eval_text(label, scope, &mut draw.fuel);
                let enabled = enabled
                    .as_ref()
                    .map(|e| self.eval(e, scope, &mut draw.fuel))
                    .transpose();
                let value = value
                    .as_ref()
                    .map(|v| self.eval(v, scope, &mut draw.fuel))
                    .transpose();
                let (text, enabled, event) = match (text, enabled, value) {
                    (Ok(text), Ok(enabled), Ok(value)) => (
                        text,
                        enabled.as_ref().is_none_or(expr::truthy),
                        value.map_or_else(|| json!({}), |value| json!({ "value": value })),
                    ),
                    (Err(message), _, _) | (_, Err(message), _) | (_, _, Err(message)) => {
                        draw.faulted = true;
                        return fault("Button", &message);
                    }
                };
                // GPUI takes one hover style per element. A primary button starts from the bare
                // control, because [`primary`] adds its own hover and [`button`] already has one.
                let action = fire(Handler::On, event);
                let mut out = if *main {
                    control(id("button"), text, enabled, action)
                } else {
                    button(id("button"), text, enabled, action)
                };
                out = out.flex_none();
                if let Some(glyph) = glyph {
                    out = out.child(icon(glyph_of(glyph)).size(px(14.)));
                }
                if *main {
                    primary(out, enabled).into_any_element()
                } else {
                    out.border_color(rgb(if *danger { RED } else { EDGE }))
                        .when(*danger && enabled, |s| s.text_color(rgb(RED)))
                        .into_any_element()
                }
            }
            Kind::Gauge { value, max, label } => {
                let (value, max) = (
                    self.eval(value, scope, &mut draw.fuel),
                    self.eval(max, scope, &mut draw.fuel),
                );
                let label = self.eval_text(label, scope, &mut draw.fuel);
                match (value, max, label) {
                    (Ok(v), Ok(m), Ok(label)) => {
                        let (v, m) = (
                            expr::as_number(&v).unwrap_or(0.),
                            expr::as_number(&m).unwrap_or(0.),
                        );
                        let fraction = if m > 0. { (v / m) as f32 } else { 0. };
                        row()
                            .id(id("gauge"))
                            .flex_none()
                            .gap(px(6.))
                            .role(Aria::Status)
                            .aria_label(format!(
                                "{label} {}%",
                                (fraction.clamp(0., 1.) * 100.).round()
                            ))
                            .child(meter(fraction, Some(56.)))
                            .child(small().text_size(px(12.)).text_color(rgb(INK)).child(label))
                            .into_any_element()
                    }
                    (Err(message), _, _) | (_, Err(message), _) | (_, _, Err(message)) => {
                        fault("Gauge", &message)
                    }
                }
            }
            Kind::Progress { value, max, label } => {
                let label = self.eval_text(label, scope, &mut draw.fuel);
                match (
                    self.eval(value, scope, &mut draw.fuel),
                    self.eval(max, scope, &mut draw.fuel),
                    label,
                ) {
                    (Ok(v), Ok(m), Ok(label)) => {
                        let (v, m) = (
                            expr::as_number(&v).unwrap_or(0.),
                            expr::as_number(&m).unwrap_or(0.),
                        );
                        let fraction = if m > 0. { (v / m) as f32 } else { 0. };
                        let percent = (fraction.clamp(0., 1.) * 100.).round();
                        column()
                            .id(id("progress"))
                            .gap(px(4.))
                            .role(Aria::Status)
                            .aria_label(format!("{label} {percent}%"))
                            .child(
                                row()
                                    .justify_between()
                                    .child(small().child(label.clone()))
                                    .child(small().child(format!("{percent}%"))),
                            )
                            .child(meter(fraction, None))
                            .into_any_element()
                    }
                    (Err(message), _, _) | (_, Err(message), _) | (_, _, Err(message)) => {
                        fault("Progress", &message)
                    }
                }
            }
            Kind::Sparkline { values, label } => {
                let label = self.eval_text(label, scope, &mut draw.fuel);
                match (self.eval(values, scope, &mut draw.fuel), label) {
                    (_, Err(message)) => fault("Sparkline", &message),
                    // Every bar is an element and pays before any is built.
                    (Ok(Value::Array(points)), _) if !draw.take(points.len().min(64)) => {
                        div().into_any_element()
                    }
                    (Ok(Value::Array(points)), Ok(label)) => {
                        let numbers: Vec<f64> = points
                            .iter()
                            .take(64)
                            .map(|p| expr::as_number(p).unwrap_or(0.))
                            .collect();
                        let top = numbers.iter().copied().fold(0., f64::max);
                        row()
                            .id(id("sparkline"))
                            .flex_none()
                            .gap(px(6.))
                            .role(Aria::Status)
                            .aria_label(format!(
                                "{label}: {}",
                                numbers.last().map_or_else(
                                    || "none".to_owned(),
                                    |n| expr::text(&expr::number(*n).unwrap_or(Value::Null))
                                )
                            ))
                            .child(
                                row()
                                    .flex_none()
                                    .items_end()
                                    .gap(px(1.))
                                    .h(px(18.))
                                    .when(numbers.is_empty(), |s| {
                                        s.child(small().text_size(px(11.)).child("No data"))
                                    })
                                    .children(numbers.iter().map(|n| {
                                        let h = if top > 0. {
                                            (n / top * 16.).max(1.)
                                        } else {
                                            1.
                                        };
                                        div()
                                            .w(px(3.))
                                            .h(px(h as f32))
                                            .rounded(px(1.))
                                            .bg(rgb(GOLD))
                                    })),
                            )
                            .child(small().text_size(px(11.)).child(label))
                            .into_any_element()
                    }
                    (Ok(_), _) => fault("Sparkline", "values must be a list of numbers."),
                    (Err(message), _) => fault("Sparkline", &message),
                }
            }
            Kind::Board {
                lanes,
                cards,
                title,
                detail,
                lane_title,
                actions,
                label,
                ..
            } => match self.eval_items(lanes, scope, &mut draw.fuel) {
                Ok(Some(lanes)) => self.surface_board(
                    bundle,
                    view,
                    el,
                    &lanes,
                    cards,
                    title,
                    detail.as_ref(),
                    lane_title,
                    actions,
                    label,
                    scope,
                    draw,
                    cx,
                ),
                Ok(None) => fault("Board", "lanes must be a list."),
                Err(message) => fault("Board", &message),
            },
            Kind::Cellgrid {
                cells,
                columns,
                size,
                glyph,
                color,
                label,
                ..
            } => match self.eval_items(cells, scope, &mut draw.fuel) {
                Ok(Some(cells)) => self.surface_cellgrid(
                    bundle,
                    view,
                    el,
                    &cells,
                    *columns,
                    *size,
                    glyph,
                    color.as_ref(),
                    label,
                    scope,
                    draw,
                    cx,
                ),
                Ok(None) => fault("Grid", "cells must be a list."),
                Err(message) => fault("Grid", &message),
            },
            Kind::Timer { .. } => div().into_any_element(),
            Kind::Embed { part, props } => {
                let (width, height) = self.surfaces.viewport;
                let live = self.port.borrow();
                let model = live.model();
                // One solve serves every embed of this drawing.
                let frame = match draw.frame.take() {
                    Some(frame) => frame,
                    None => self.surface_frame(model, px(width), px(height), layout::TITLE + 1.),
                };
                let viewport = gpui::size(px(width), px(height));
                let place = id_of(&[view, &el.key]);
                let inner = self.surface_part(
                    &place,
                    *part,
                    props,
                    width.min(720.),
                    true,
                    &frame,
                    model,
                    viewport,
                    Some(&mut *draw),
                    cx,
                );
                draw.frame = Some(frame);
                column()
                    .id(id("embed"))
                    .min_h(px(160.))
                    .rounded(px(6.))
                    .border_1()
                    .border_color(rgb(RULE))
                    .overflow_hidden()
                    .child(inner)
                    .into_any_element()
            }
        };
        draw.faulted = faulted.get();
        drawn
    }

    /// A child that may take the remaining room of its row or column.
    fn grown(
        &self,
        bundle: &Rc<Bundle>,
        view: &str,
        el: &El,
        scope: Scope<'_>,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> AnyElement {
        let drawn = self.surface_el(bundle, view, el, scope, draw, cx);
        if el.grow {
            div().flex_1().min_w_0().child(drawn).into_any_element()
        } else {
            drawn
        }
    }

    /// The children of a `scroll`. Text elements that follow each other become one block, which
    /// builds only the lines in sight. Everything else is built whole, because Tab also reaches a
    /// control out of sight and a field keeps its words there.
    fn scrolled(
        &self,
        bundle: &Rc<Bundle>,
        view: &str,
        children: &[El],
        scope: Scope<'_>,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> Vec<AnyElement> {
        #[cfg(all(test, debug_assertions))]
        if Whole::on() {
            return children
                .iter()
                .map(|c| self.grown(bundle, view, c, scope, draw, cx))
                .collect();
        }
        let mut out = Vec::new();
        let mut block = Block::default();
        for child in children {
            let other = match text_line(view, child, scope, draw, &mut block) {
                Some(Ok(())) => continue,
                Some(Err(tile)) => tile,
                None => self.grown(bundle, view, child, scope, draw, cx),
            };
            if !block.is_empty() {
                out.push(Lines::new(view, std::mem::take(&mut block)).into_any_element());
            }
            out.push(other);
        }
        if !block.is_empty() {
            out.push(Lines::new(view, block).into_any_element());
        }
        out
    }

    /// A list. When it runs steps, it is one keyboard stop: Up and Down move between its items,
    /// Return or Space opens the item, and a click opens it too.
    #[allow(clippy::too_many_arguments)]
    fn surface_list(
        &self,
        bundle: &Rc<Bundle>,
        view: &str,
        el: &El,
        rows: Items,
        item: &El,
        clickable: bool,
        label: &str,
        scope: Scope<'_>,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> AnyElement {
        let key = input_key(view, &el.key, None);
        let count = rows.len();
        let cursor = self
            .surfaces
            .cursors
            .get(&key)
            .copied()
            .unwrap_or(0)
            .min(count.saturating_sub(1));
        let handle = if clickable {
            self.surfaces
                .focus
                .get(&key)
                .filter(|_| draw.claim(&key))
                .cloned()
        } else {
            None
        };
        let claimed = handle.is_some();
        let focused = claimed && self.surfaces.focused.as_deref() == Some(key.as_str());
        let mut list = column()
            .id(id_of(&[view, &el.key, "list"]))
            .gap(px(4.))
            .role(Aria::List)
            .aria_label(label.to_owned());
        for (i, it) in rows.iter().enumerate() {
            if draw.spent.is_some() {
                break;
            }
            let inner = self.surface_el(bundle, view, item, scope.with_item(it, i), draw, cx);
            let entry = div()
                .id(id_of(&[view, &el.key, &format!("item-{i}")]))
                .role(Aria::ListItem)
                .aria_position_in_set(i + 1)
                .aria_size_of_set(count)
                .rounded(px(5.))
                .px(px(6.))
                .py(px(3.))
                .child(inner);
            list = list.child(if clickable {
                let active = i == cursor;
                let (hash, view_id, el_key, rows) = (
                    bundle.hash.clone(),
                    view.to_owned(),
                    el.key.clone(),
                    rows.clone(),
                );
                entry
                    .aria_selected(active)
                    .when(active && focused, |s| {
                        s.aria_active_descendant().bg(rgb(WASH))
                    })
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(WASH)))
                    .on_click(cx.listener(move |page, _: &ClickEvent, w, cx| {
                        page.surface_row_click(&hash, &view_id, &el_key, i, &rows, claimed, w, cx);
                    }))
            } else {
                entry
            });
        }
        if let Some(handle) = handle {
            let (hash, view_id, el_key) = (bundle.hash.clone(), view.to_owned(), el.key.clone());
            list = list
                .track_focus(&handle)
                .aria_description(ROW_KEYS)
                .p(px(2.))
                .rounded(px(6.))
                .border_1()
                .border_color(gpui::transparent_black())
                .focus(|s| s.border_color(rgb(INK)))
                .on_key_down(cx.listener(move |page, e: &KeyDownEvent, w, cx| {
                    page.surface_rows_key(&hash, &view_id, &el_key, &rows, None, e, w, cx);
                }));
        }
        list.into_any_element()
    }

    /// A table. Its rows are drawn as they scroll into view. When it runs steps it is one
    /// keyboard stop like a list, and each row is named by its cells.
    #[allow(clippy::too_many_arguments)]
    fn surface_table(
        &self,
        hash: &str,
        view: &str,
        el: &El,
        data: Items,
        columns: &[super::ir::Column],
        height: f32,
        clickable: bool,
        label: &str,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> AnyElement {
        // The header pays for its titles. The rows pay as they are drawn.
        if !draw.take(columns.len()) {
            return div().into_any_element();
        }
        let id = |suffix: &str| id_of(&[view, &el.key, suffix]);
        let count = data.len();
        let header = row()
            .flex_none()
            .gap(px(8.))
            .px(px(8.))
            .py(px(4.))
            .border_b_1()
            .border_color(rgb(RULE))
            .children(columns.iter().map(|c| {
                small()
                    .font_weight(FontWeight::SEMIBOLD)
                    .map(|s| match c.width {
                        Some(w) => s.flex_none().w(px(w)),
                        None => s.flex_1().min_w_0(),
                    })
                    .child(c.title.clone())
            }));
        let key = input_key(view, &el.key, None);
        let handle = if clickable {
            self.surfaces
                .focus
                .get(&key)
                .filter(|_| draw.claim(&key))
                .cloned()
        } else {
            None
        };
        let claimed = handle.is_some();
        // The rows draw, are clicked and are opened by keyboard as this drawing found them.
        let drew = Rc::new(Cell::new(Drew::NOTHING));
        let body = if count == 0 {
            note("No rows yet.").p(px(8.)).into_any_element()
        } else {
            let rows = Rows {
                hash: hash.to_owned(),
                view: view.to_owned(),
                key: el.key.clone(),
                data: data.clone(),
                columns: columns.to_vec(),
                clickable,
                claimed,
                left: draw.rows.clone(),
                shown: Cell::new(0),
                drew: drew.clone(),
            };
            let mut list = uniform_list(
                id("rows"),
                count,
                cx.processor(move |page, range: Range<usize>, w, cx| {
                    page.surface_table_rows(&rows, range, w, cx)
                }),
            )
            .h(px(height));
            if let Some(scroll) = self.surfaces.lists.get(&key) {
                list = list.track_scroll(scroll);
            }
            list.into_any_element()
        };
        let mut table = column()
            .id(id("table"))
            .role(Aria::List)
            .aria_label(label.to_owned())
            .rounded(px(6.))
            .border_1()
            .border_color(rgb(RULE))
            .child(header)
            .child(body);
        if let Some(handle) = handle {
            let (hash, view_id, el_key, rows) =
                (hash.to_owned(), view.to_owned(), el.key.clone(), data);
            table = table
                .track_focus(&handle)
                .aria_description(ROW_KEYS)
                .focus(|s| s.border_color(rgb(INK)))
                .on_key_down(cx.listener(move |page, e: &KeyDownEvent, w, cx| {
                    page.surface_rows_key(
                        &hash,
                        &view_id,
                        &el_key,
                        &rows,
                        Some(drew.get()),
                        e,
                        w,
                        cx,
                    );
                }));
        }
        table.into_any_element()
    }

    /// The rows of a table in `range`. The list draws them while it lays out, after the view's
    /// drawing ended, so they spend what that drawing left, shared with every other table of it.
    /// Rows that no longer fit give way to one line that says so.
    fn surface_table_rows(
        &self,
        rows: &Rows,
        range: Range<usize>,
        w: &gpui::Window,
        cx: &Cx<P>,
    ) -> Vec<AnyElement> {
        let Some(mut draw) = Draw::rows(&rows.left, rows.shown.replace(0)) else {
            rows.drew.set(Drew::NOTHING);
            return Vec::new();
        };
        let start = range.start;
        let mut end = start;
        let (view, key, data, columns, clickable, claimed) = (
            rows.view.as_str(),
            rows.key.as_str(),
            &*rows.data,
            &rows.columns,
            rows.clickable,
            rows.claimed,
        );
        let state = self.surfaces.state();
        let context = self.surface_context();
        let none = Value::Null;
        let scope = Scope::new(&state, &none, &context);
        let list_key = input_key(view, key, None);
        let cursor = self
            .surfaces
            .cursors
            .get(&list_key)
            .copied()
            .unwrap_or(0)
            .min(data.len().saturating_sub(1));
        let focused = claimed
            && self
                .surfaces
                .focus
                .get(&list_key)
                .is_some_and(|h| h.is_focused(w));
        let mut out = Vec::new();
        let mut shown = 0;
        for i in range {
            let Some(item) = data.get(i) else { break };
            let cost = 1 + columns.len();
            if !draw.take(cost) {
                break;
            }
            // What a row paid comes back when the rows draw again, even if it stops below.
            shown += cost;
            let inner = scope.with_item(item, i);
            let texts: Vec<String> = columns
                .iter()
                .map(|c| {
                    self.eval_text(&c.value, inner, &mut draw.fuel)
                        .unwrap_or_else(|m| m)
                })
                .collect();
            // The cells may have spent the last fuel after the row paid.
            if draw.finish().is_some() {
                break;
            }
            let name = texts
                .iter()
                .filter(|t| !t.is_empty())
                .cloned()
                .collect::<Vec<_>>()
                .join(" · ");
            let cells = columns.iter().zip(texts).map(|(c, text)| {
                div()
                    .truncate()
                    .map(|s| match c.width {
                        Some(w) => s.flex_none().w(px(w)),
                        None => s.flex_1().min_w_0(),
                    })
                    .child(text)
            });
            let active = clickable && i == cursor;
            let line = row()
                .id(id_of(&[view, key, &format!("row-{i}")]))
                .role(Aria::ListItem)
                .aria_label(name)
                .aria_position_in_set(i + 1)
                .aria_size_of_set(data.len())
                .h(px(30.))
                .px(px(8.))
                .gap(px(8.))
                .text_size(px(13.))
                .border_b_1()
                .border_color(rgb(WASH))
                .children(cells);
            out.push(if clickable {
                let (hash, view_id, el_key, seen) = (
                    rows.hash.clone(),
                    view.to_owned(),
                    key.to_owned(),
                    rows.data.clone(),
                );
                line.aria_selected(active)
                    .when(active && focused, |s| {
                        s.aria_active_descendant().bg(rgb(WASH))
                    })
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(WASH)))
                    .on_click(cx.listener(move |page, _: &ClickEvent, w, cx| {
                        page.surface_row_click(&hash, &view_id, &el_key, i, &seen, claimed, w, cx);
                    }))
                    .into_any_element()
            } else {
                line.into_any_element()
            });
            end = i + 1;
        }
        // The keyboard opens only what the person can see once the budget stops rows.
        rows.drew.set(Drew {
            start,
            end,
            stopped: draw.spent.is_some(),
        });
        if let Some(spent) = draw.spent {
            // One row high like the rows, and read out whole where the window cuts it.
            out.push(
                note(spent.rows_message())
                    .id(id_of(&[view, key, "stopped"]))
                    .role(Aria::Status)
                    .aria_label(spent.rows_message())
                    .h(px(30.))
                    .px(px(8.))
                    .truncate()
                    .into_any_element(),
            );
        }
        rows.shown.set(shown);
        out
    }

    /// A click on a row of a list or table: the row becomes the keyboard's row and opens. `rows`
    /// are the rows as the person saw them.
    #[allow(clippy::too_many_arguments)]
    fn surface_row_click(
        &mut self,
        hash: &str,
        view: &str,
        key: &str,
        index: usize,
        rows: &[Value],
        claimed: bool,
        w: &mut gpui::Window,
        cx: &mut Cx<P>,
    ) {
        let event = json!({ "item": rows.get(index), "index": index });
        let cursor_key = input_key(view, key, None);
        if claimed && let Some(focus) = self.surfaces.focus.get(&cursor_key).cloned() {
            w.focus(&focus, cx);
        }
        self.surface_cursor(&cursor_key, index, cx);
        let trigger = Trigger::Element {
            view: view.to_owned(),
            key: key.to_owned(),
            handler: Handler::On,
        };
        self.surface_fire(Some(hash), trigger, event, Some(w), cx);
    }

    /// Keys of a list or table that runs steps. `rows` are the rows as the person saw them. A
    /// table passes which rows its list drew, so Return never opens a row its budget stopped. A
    /// list draws whole or not at all, so it passes none.
    #[allow(clippy::too_many_arguments)]
    fn surface_rows_key(
        &mut self,
        hash: &str,
        view: &str,
        key: &str,
        rows: &[Value],
        drew: Option<Drew>,
        e: &KeyDownEvent,
        w: &mut gpui::Window,
        cx: &mut Cx<P>,
    ) {
        let k = &e.keystroke;
        if k.modifiers.modified() || rows.is_empty() {
            return;
        }
        let cursor_key = input_key(view, key, None);
        let last = rows.len() - 1;
        let cursor = self
            .surfaces
            .cursors
            .get(&cursor_key)
            .copied()
            .unwrap_or(0)
            .min(last);
        let moved = match k.key.as_str() {
            "up" => Some(cursor.saturating_sub(1)),
            "down" => Some((cursor + 1).min(last)),
            "home" => Some(0),
            "end" => Some(last),
            _ => None,
        };
        if let Some(next) = moved {
            if let Some(list) = self.surfaces.lists.get(&cursor_key) {
                list.scroll_to_item(next, ScrollStrategy::Nearest);
            }
            self.surface_cursor(&cursor_key, next, cx);
        } else if matches!(k.key.as_str(), "enter" | "space") && !e.is_held {
            if drew.is_some_and(|d| !d.opens(cursor)) {
                self.surfaces.notice = Some(ROW_UNDRAWN.into());
                cx.notify();
            } else {
                let event = json!({ "item": rows[cursor], "index": cursor });
                let trigger = Trigger::Element {
                    view: view.to_owned(),
                    key: key.to_owned(),
                    handler: Handler::On,
                };
                self.surface_fire(Some(hash), trigger, event, Some(w), cx);
            }
        } else {
            return;
        }
        w.prevent_default();
        cx.stop_propagation();
    }

    #[allow(clippy::too_many_arguments)]
    fn surface_form(
        &self,
        view: &str,
        key: &str,
        fields: &[Field],
        required: &[String],
        submit: &str,
        label: &str,
        hash: &str,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let form = self.surfaces.forms.get(&form_key(view, key));
        let mut body = column()
            .id(id_of(&[view, key, "form"]))
            .gap(px(10.))
            .role(Aria::Group)
            .aria_label(label.to_owned());
        // Every field, every choice of a field and the submit button pay before any is built.
        let choices: usize = fields
            .iter()
            .map(|f| {
                f.schema
                    .get("enum")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len)
            })
            .sum();
        if !draw.take(fields.len() + choices + 1) {
            return body;
        }
        for f in fields {
            let name = f.name.clone();
            let title = f
                .schema
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or(&f.name)
                .to_owned();
            let value = form
                .and_then(|d| d.value.get(&f.name))
                .cloned()
                .unwrap_or(Value::Null);
            let error = form.and_then(|d| {
                d.errors
                    .iter()
                    .find(|m| m.pointer == format!("/{}", super::expr::escape(&f.name)))
            });
            let kind = f
                .schema
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let (view_id, el_key) = (view.to_owned(), key.to_owned());
            let set = move |value: Value| {
                let (view_id, el_key, name) = (view_id.clone(), el_key.clone(), name.clone());
                cx.listener(move |page, _: &ClickEvent, _, cx| {
                    page.surface_form_set(&view_id, &el_key, &name, value.clone(), cx)
                })
            };
            let control: AnyElement = match (kind, f.schema.get("enum").and_then(Value::as_array)) {
                (_, Some(options)) => row()
                    .id(id_of(&[view, key, &f.name, "options"]))
                    .flex_wrap()
                    .gap(px(4.))
                    .role(Aria::Group)
                    .aria_label(title.clone())
                    .children(options.iter().enumerate().map(|(i, option)| {
                        let chosen = expr::equal(option, &value);
                        button(
                            id_of(&[view, key, &f.name, &i.to_string()]),
                            expr::text(option),
                            true,
                            set(option.clone()),
                        )
                        .aria_selected(chosen)
                        .border_color(rgb(if chosen { INK } else { RULE }))
                        .when(chosen, |s| s.bg(rgb(0xffefb6)))
                    }))
                    .into_any_element(),
                ("boolean", None) => {
                    let on = expr::truthy(&value);
                    toggle(
                        id_of(&[view, key, &f.name]),
                        &title,
                        on,
                        set(Value::Bool(!on)),
                    )
                    .into_any_element()
                }
                ("integer" | "number", None) => {
                    // Only the declared bounds limit a step, so a field with only a maximum,
                    // even a negative one, steps freely below it and never above it.
                    let (lo, hi) = bounds(&f.schema, kind == "integer");
                    let now = value.as_f64().unwrap_or_else(|| within(0., lo, hi));
                    let at = |v: f64| expr::number(within(v, lo, hi)).unwrap_or(Value::Null);
                    let (from, to) = meter_range(lo, hi);
                    let fraction = if to > from {
                        (now - from) / (to - from)
                    } else {
                        1.
                    };
                    stepper(
                        (
                            id_of(&[view, key, &f.name, "less"]),
                            id_of(&[view, key, &f.name, "more"]),
                        ),
                        &title,
                        &expr::text(&value),
                        fraction as f32,
                        (lo.is_none_or(|lo| now > lo), hi.is_none_or(|hi| now < hi)),
                        (set(at(now - 1.)), set(at(now + 1.))),
                    )
                    .into_any_element()
                }
                _ => match self.surfaces.field(&input_key(view, key, Some(&f.name))) {
                    Some(field) => div().child(field.clone()).into_any_element(),
                    None => note(expr::text(&value)).into_any_element(),
                },
            };
            let star = if required.contains(&f.name) {
                " · Required"
            } else {
                ""
            };
            let selector = format!("surface-field-{}", f.name);
            // Each field is its own scope, so two fields with the same error or value never
            // share the id of that text. The field shows its title once, above its control.
            body = body.child(
                column()
                    .id(id_of(&[view, key, &f.name, "field"]))
                    .debug_selector(move || selector)
                    .gap(px(4.))
                    .when(kind != "boolean", |s| {
                        s.child(small().child(format!("{title}{star}")))
                    })
                    .child(control)
                    .children(error.map(|m| note(m.message.clone()).text_color(rgb(RED)))),
            );
        }
        let (view_id, el_key, hash) = (view.to_owned(), key.to_owned(), hash.to_owned());
        body.child(row().child(primary(
            control(
                id_of(&[view, key, "submit"]),
                submit.to_owned(),
                true,
                cx.listener(move |page, _: &ClickEvent, w, cx| {
                    if page.surfaces.bundle().hash == hash {
                        page.surface_submit_form(&view_id, &el_key, w, cx);
                    }
                }),
            ),
            true,
        )))
    }

    #[allow(clippy::too_many_arguments)]
    fn surface_board(
        &self,
        bundle: &Rc<Bundle>,
        view: &str,
        el: &El,
        lanes: &[Value],
        cards: &str,
        title: &Value,
        detail: Option<&Value>,
        lane_title: &Value,
        actions: &[super::ir::CardAction],
        label: &str,
        scope: Scope<'_>,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> AnyElement {
        let hash = bundle.hash.clone();
        let count = lanes.len();
        let names: Vec<String> = lanes
            .iter()
            .enumerate()
            .map(|(li, lane)| {
                self.eval_text(lane_title, scope.with_item(lane, li), &mut draw.fuel)
                    .unwrap_or_default()
            })
            .collect();
        // Every handler below names its card as the person saw it. The card is found again in
        // the board as it is when the handler runs, so a click or a drag that started before the
        // board changed runs for that card or for none.
        let card_handler =
            |handler: Handler, lane: usize, index: usize, card: &Rc<Value>, to: Option<usize>| {
                let (hash, view, key, card) =
                    (hash.clone(), view.to_owned(), el.key.clone(), card.clone());
                cx.listener(move |page, _: &ClickEvent, w, cx| {
                    page.surface_card(&hash, &view, &key, handler, lane, index, &card, to, w, cx);
                })
            };
        // Lanes wrap instead of scrolling sideways. A board with room for every lane at
        // [`LANE`] points shows them side by side. A narrower one wraps them onto new rows, down
        // to one lane a row with cards as wide as the board. Every lane and card is then reached
        // by scrolling down or by Tab, and no label is cut at a side.
        let mut board = row()
            .id(id_of(&[view, &el.key, "lanes"]))
            .flex_wrap()
            .items_start()
            .gap(px(10.))
            .role(Aria::Group)
            .aria_label(label.to_owned());
        for (li, lane) in lanes.iter().enumerate() {
            // A lane pays before it is built, like each card below.
            if !draw.take(1) {
                break;
            }
            let name = names[li].clone();
            let list = cards_of(lane, cards);
            let drop = {
                let (hash, view, key) = (hash.clone(), view.to_owned(), el.key.clone());
                cx.listener(move |page, dragged: &Dragged, w, cx| {
                    if dragged.hash != hash || dragged.view != view || dragged.key != key {
                        return;
                    }
                    page.surface_card(
                        &hash,
                        &view,
                        &key,
                        Handler::Move,
                        dragged.lane,
                        dragged.index,
                        &dragged.item,
                        Some(li),
                        w,
                        cx,
                    );
                })
            };
            let selector = format!("board-lane-{li}");
            let mut column_el = column()
                .id(id_of(&[view, &el.key, "lane", &li.to_string()]))
                .debug_selector(move || selector)
                .flex_1()
                .flex_basis(px(LANE))
                .min_w_0()
                .gap(px(6.))
                .p(px(8.))
                .rounded(px(6.))
                .bg(rgb(WASH))
                .role(Aria::List)
                .aria_label(format!("{name} · {}", list.len()))
                .on_drop(drop)
                .child(
                    row()
                        .justify_between()
                        .child(
                            small()
                                .min_w_0()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(INK))
                                .child(name.clone()),
                        )
                        .child(
                            small()
                                .flex_none()
                                .text_size(px(12.))
                                .child(list.len().to_string()),
                        ),
                );
            for (ci, card) in list.iter().enumerate() {
                let card_scope = scope.with_item(card, ci).with_it(lane, li);
                let shown: Vec<usize> = actions
                    .iter()
                    .enumerate()
                    .filter(|(_, action)| {
                        action.when.as_ref().is_none_or(|w| {
                            expr::see(w, card_scope, &mut draw.fuel).is_ok_and(|v| expr::truthy(&v))
                        })
                    })
                    .map(|(ai, _)| ai)
                    .collect();
                let arrows = usize::from(li > 0) + usize::from(li + 1 < count);
                // The card, its shown actions and its arrows pay before any of them is built.
                if !draw.take(1 + shown.len() + arrows) {
                    break;
                }
                let heading = self
                    .eval_text(title, card_scope, &mut draw.fuel)
                    .unwrap_or_else(|m| m);
                let more = detail
                    .map(|d| {
                        self.eval_text(d, card_scope, &mut draw.fuel)
                            .unwrap_or_else(|m| m)
                    })
                    .filter(|d| !d.is_empty());
                // Its buttons, its arrows and its drag all name one copy of the card.
                let card = &Rc::new(card.clone());
                let mut tools = row().flex_wrap().gap(px(4.));
                for ai in shown {
                    tools = tools.child(
                        button(
                            id_of(&[
                                view,
                                &el.key,
                                &li.to_string(),
                                &ci.to_string(),
                                &ai.to_string(),
                            ]),
                            actions[ai].label.clone(),
                            true,
                            card_handler(Handler::Action(ai), li, ci, card, None),
                        )
                        .h(px(26.))
                        .border_color(rgb(EDGE)),
                    );
                }
                // The arrows name the lane they move to, because wrapped lanes are not always
                // to the left or right of each other.
                for (step, glyph) in [(-1i64, Glyph::ChevronLeft), (1, Glyph::ChevronRight)] {
                    let target = li as i64 + step;
                    if target < 0 || target >= count as i64 {
                        continue;
                    }
                    let target = target as usize;
                    let tip_text = format!("Move to {}", names[target]);
                    tools = tools.child(
                        tool(
                            id_of(&[
                                view,
                                &el.key,
                                &li.to_string(),
                                &ci.to_string(),
                                if step < 0 { "left" } else { "right" },
                            ]),
                            tip_text.clone(),
                            glyph,
                            true,
                            card_handler(Handler::Move, li, ci, card, Some(target)),
                        )
                        .size(px(26.))
                        .min_w(px(26.))
                        .tooltip(tip(tip_text)),
                    );
                }
                let dragged = Dragged {
                    hash: hash.clone(),
                    view: view.to_owned(),
                    key: el.key.clone(),
                    lane: li,
                    index: ci,
                    title: heading.clone(),
                    item: card.clone(),
                };
                column_el = column_el.child(
                    column()
                        .id(id_of(&[
                            view,
                            &el.key,
                            "card",
                            &li.to_string(),
                            &ci.to_string(),
                        ]))
                        .debug_selector(move || format!("board-card-{li}-{ci}"))
                        .role(Aria::ListItem)
                        .aria_label(heading.clone())
                        .gap(px(4.))
                        .p(px(10.))
                        .rounded(px(6.))
                        .border_1()
                        .border_color(rgb(RULE))
                        .bg(rgb(0xfffefa))
                        .cursor_pointer()
                        .on_drag(dragged, |dragged: &Dragged, _, _, cx| {
                            cx.new(|_| dragged.clone())
                        })
                        .child(
                            div()
                                .text_size(px(13.))
                                .font_weight(FontWeight::MEDIUM)
                                .child(words(heading)),
                        )
                        .children(more.map(|m| note(m).text_size(px(12.)).line_height(px(17.))))
                        .child(tools),
                );
            }
            board = board.child(column_el);
        }
        board.into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn surface_cellgrid(
        &self,
        bundle: &Rc<Bundle>,
        view: &str,
        el: &El,
        cells: &[Value],
        columns: u16,
        size: f32,
        glyph: &Value,
        color: Option<&Value>,
        label: &str,
        scope: Scope<'_>,
        draw: &mut Draw,
        cx: &Cx<P>,
    ) -> AnyElement {
        let key = input_key(view, &el.key, None);
        let columns = usize::from(columns.max(1));
        let cursor = self
            .surfaces
            .cursors
            .get(&key)
            .copied()
            .unwrap_or(0)
            .min(cells.len().saturating_sub(1));
        let hash = bundle.hash.clone();
        let trigger = Trigger::Element {
            view: view.to_owned(),
            key: el.key.clone(),
            handler: Handler::Click,
        };
        let handle = self
            .surfaces
            .focus
            .get(&key)
            .filter(|_| draw.claim(&key))
            .cloned();
        let claimed = handle.is_some();
        let mut grid = column().gap(px(4.));
        for (r, line) in cells.chunks(columns).enumerate() {
            // A spent drawing builds no more rows, not even empty ones.
            if draw.spent.is_some() {
                break;
            }
            let mut cells_row = row().gap(px(4.));
            for (c, cell) in line.iter().enumerate() {
                if !draw.take(1) {
                    break;
                }
                let index = r * columns + c;
                let inner = scope.with_item(cell, index);
                let mark = self
                    .eval_text(glyph, inner, &mut draw.fuel)
                    .unwrap_or_default();
                let (bg, fg) = fill(
                    &color
                        .and_then(|e| self.eval_text(e, inner, &mut draw.fuel).ok())
                        .unwrap_or_default(),
                );
                let event = json!({ "index": index, "row": r, "column": c, "cell": cell });
                let (hash, trigger) = (hash.clone(), trigger.clone());
                let (focus_key, tapped) = (key.clone(), index);
                let spoken = if mark.is_empty() {
                    "empty".to_owned()
                } else {
                    mark.clone()
                };
                cells_row = cells_row.child(
                    div()
                        .id(id_of(&[view, &el.key, "cell", &index.to_string()]))
                        .debug_selector(move || format!("cell-{index}"))
                        .role(Aria::Button)
                        .aria_label(format!("Row {}, column {}: {spoken}", r + 1, c + 1))
                        .size(px(size))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .border_1()
                        .border_color(rgb(if index == cursor { INK } else { RULE }))
                        .when(index == cursor, |s| s.border_2())
                        .bg(rgb(bg))
                        .text_color(rgb(fg))
                        .text_size(px((size * 0.45).max(11.)))
                        .font_weight(FontWeight::SEMIBOLD)
                        .cursor_pointer()
                        .child(mark)
                        .on_click(cx.listener(move |page, _: &ClickEvent, w, cx| {
                            // A click puts the keyboard on the grid too, so the arrows and the
                            // game's own keys reach the grid and never the field that had focus.
                            if claimed
                                && let Some(focus) = page.surfaces.focus.get(&focus_key).cloned()
                            {
                                w.focus(&focus, cx);
                            }
                            page.surface_cursor(&focus_key, tapped, cx);
                            page.surface_fire(
                                Some(&hash),
                                trigger.clone(),
                                event.clone(),
                                Some(w),
                                cx,
                            );
                        })),
                );
            }
            grid = grid.child(cells_row);
        }
        let (view_id, el_key, len) = (view.to_owned(), el.key.clone(), cells.len());
        let mut out = div()
            .id(id_of(&[view, &el.key, "grid"]))
            .role(Aria::Group)
            .aria_label(label.to_owned())
            .aria_description("Arrow keys move. Return or Space activates a cell.")
            .p(px(4.))
            .rounded(px(8.))
            .border_1()
            .border_color(gpui::transparent_black())
            .on_key_down(cx.listener(move |page, e: &KeyDownEvent, w, cx| {
                page.surface_grid_key(&view_id, &el_key, columns, len, e, w, cx);
            }))
            .child(grid);
        if let Some(handle) = handle {
            out = out.track_focus(&handle).focus(|s| s.border_color(rgb(INK)));
        }
        out.into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn surface_grid_key(
        &mut self,
        view: &str,
        key: &str,
        columns: usize,
        len: usize,
        e: &KeyDownEvent,
        w: &mut gpui::Window,
        cx: &mut Cx<P>,
    ) {
        let k = &e.keystroke;
        if k.modifiers.modified() || len == 0 {
            return;
        }
        let cursor_key = input_key(view, key, None);
        let cursor = self
            .surfaces
            .cursors
            .get(&cursor_key)
            .copied()
            .unwrap_or(0)
            .min(len - 1);
        let moved = match k.key.as_str() {
            "left" => Some(cursor.saturating_sub(1)),
            "right" => Some((cursor + 1).min(len - 1)),
            "up" => Some(cursor.saturating_sub(columns)),
            "down" => Some((cursor + columns).min(len - 1)),
            _ => None,
        };
        let hash = self.surfaces.bundle().hash.clone();
        let cell = self.surface_cell(view, key, cursor);
        if let Some(next) = moved {
            self.surface_cursor(&cursor_key, next, cx);
        } else if matches!(k.key.as_str(), "enter" | "space") {
            let event = json!({ "index": cursor, "row": cursor / columns, "column": cursor % columns, "cell": cell });
            let trigger = Trigger::Element {
                view: view.to_owned(),
                key: key.to_owned(),
                handler: Handler::Click,
            };
            self.surface_fire(Some(&hash), trigger, event, Some(w), cx);
        } else if k.key.chars().count() == 1 {
            let event = json!({ "key": k.key, "index": cursor, "cell": cell });
            let trigger = Trigger::Element {
                view: view.to_owned(),
                key: key.to_owned(),
                handler: Handler::Key,
            };
            self.surface_fire(Some(&hash), trigger, event, Some(w), cx);
        } else {
            return;
        }
        w.prevent_default();
        cx.stop_propagation();
    }

    fn surface_cell(&self, view: &str, key: &str, index: usize) -> Value {
        let bundle = self.surfaces.bundle().clone();
        let Some(Ok(found)) = bundle.views.get(view) else {
            return Value::Null;
        };
        let mut cells = None;
        found.root.walk(&mut |el| {
            if el.key == key
                && let Kind::Cellgrid { cells: expr, .. } = &el.kind
            {
                cells = Some(expr.clone());
            }
        });
        let state = self.surfaces.state();
        let context = self.surface_context();
        let none = Value::Null;
        cells
            .and_then(|e| {
                self.eval(
                    &e,
                    Scope::new(&state, &none, &context),
                    &mut Fuel::default(),
                )
                .ok()
            })
            .and_then(|v| v.get(index).cloned())
            .unwrap_or(Value::Null)
    }

    /// The lanes of a board as the state holds them now, and the member that holds their cards.
    fn surface_lanes(&self, view: &str, key: &str) -> Option<(Vec<Value>, String)> {
        let bundle = self.surfaces.bundle().clone();
        let Some(Ok(found)) = bundle.views.get(view) else {
            return None;
        };
        let mut board = None;
        found.root.walk(&mut |el| {
            if el.key == key
                && let Kind::Board { lanes, cards, .. } = &el.kind
            {
                board = Some((lanes.clone(), cards.clone()));
            }
        });
        let (lanes, cards) = board?;
        let state = self.surfaces.state();
        let context = self.surface_context();
        let none = Value::Null;
        match self.eval(
            &lanes,
            Scope::new(&state, &none, &context),
            &mut Fuel::default(),
        ) {
            Ok(Value::Array(lanes)) => Some((lanes, cards)),
            _ => None,
        }
    }

    /// Runs a card's action or move against the board as it is now. `lane` and `index` say
    /// where the person saw `card`. The card is the same card when its `id` matches, or its whole
    /// value when it has no id. When the board moved it since, it runs where the card is now, so
    /// long as exactly one card matches. Otherwise nothing runs and a notice says why, so a drag
    /// or click that started before a flow settled never moves another card.
    #[allow(clippy::too_many_arguments)]
    fn surface_card(
        &mut self,
        hash: &str,
        view: &str,
        key: &str,
        handler: Handler,
        lane: usize,
        index: usize,
        card: &Value,
        to: Option<usize>,
        w: &mut gpui::Window,
        cx: &mut Cx<P>,
    ) {
        if self.surfaces.bundle().hash != hash {
            return;
        }
        let stayed = "The board changed before this card moved, so it stayed where it is.";
        let Some((lanes, cards)) = self.surface_lanes(view, key) else {
            self.surfaces.notice = Some(stayed.into());
            cx.notify();
            return;
        };
        let same = |other: &Value| match (card.get("id"), other.get("id")) {
            (Some(a), Some(b)) if !a.is_null() => expr::equal(a, b),
            _ => expr::equal(card, other),
        };
        let seen = lanes
            .get(lane)
            .and_then(|l| cards_of(l, &cards).get(index))
            .is_some_and(&same);
        let found = if seen {
            Some((lane, index))
        } else {
            let mut hits = Vec::new();
            for (li, l) in lanes.iter().enumerate() {
                for (ci, c) in cards_of(l, &cards).iter().enumerate() {
                    if same(c) {
                        hits.push((li, ci));
                    }
                }
            }
            match hits.as_slice() {
                [one] => Some(*one),
                _ => None,
            }
        };
        let (Some((lane, index)), true) = (found, to.is_none_or(|target| target < lanes.len()))
        else {
            self.surfaces.notice = Some(stayed.into());
            cx.notify();
            return;
        };
        let item = cards_of(&lanes[lane], &cards)[index].clone();
        let event = match to {
            Some(target) => {
                let Some(into) = lanes.get(target) else {
                    return;
                };
                let end = cards_of(into, &cards).len();
                let at = if target == lane {
                    end.saturating_sub(1)
                } else {
                    end
                };
                json!({ "fromLane": lane, "fromIndex": index, "toLane": target, "toIndex": at, "item": item })
            }
            None => {
                json!({ "item": item, "lane": lane, "index": index, "laneId": lanes[lane].get("id").cloned().unwrap_or(Value::Null) })
            }
        };
        let trigger = Trigger::Element {
            view: view.to_owned(),
            key: key.to_owned(),
            handler,
        };
        self.surface_fire(Some(hash), trigger, event, Some(w), cx);
    }

    /// The rail strip: one icon button per rail entry, under the title row.
    fn surface_rail(&self, cx: &Cx<P>) -> Stateful<Div> {
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        let entries: Vec<Entry> = active
            .slot(SlotName::Rail)
            .iter()
            .map(|e| (*e).clone())
            .collect();
        // The person's arrangement applies on top. Without one this is the Surface's order.
        let (shown, more) = self.working_slot_arranged(SlotName::Rail, entries, None);
        let open = self.working.more.contains(&SlotName::Rail);
        column()
            .id("surface-rail")
            .w(px(layout::RAIL))
            .flex_none()
            .h_full()
            .items_center()
            .py(px(8.))
            .gap(px(4.))
            .bg(rgb(0xf1f0eb))
            .border_r_1()
            .border_color(rgb(RULE))
            .role(Aria::Group)
            .aria_label(format!("{} rail", bundle.manifest.title))
            .children(
                shown
                    .iter()
                    .map(|entry| self.surface_entry(&bundle, entry, true, cx)),
            )
            .children(
                (!more.is_empty())
                    .then(|| self.working_more_button(SlotName::Rail, more.len(), true, cx)),
            )
            .when(open, |s| {
                s.children(
                    more.iter()
                        .map(|entry| self.surface_entry(&bundle, entry, true, cx)),
                )
            })
    }

    /// A slot entry: a view, or a button that runs the entry's steps. Entry ids are unique within
    /// a slot, so the view of an entry is scoped by its id and two entries may show one view.
    fn surface_entry(
        &self,
        bundle: &Rc<Bundle>,
        entry: &Entry,
        compact: bool,
        cx: &Cx<P>,
    ) -> AnyElement {
        let element_id = id_of(&["entry", entry.slot.name(), &entry.id]);
        match &entry.content {
            Content::View(view) => {
                // An entry's view has a budget of its own and says why when it runs out.
                let mut draw = Draw::new();
                let (Ok(drawn) | Err(drawn)) = self.surface_view_drawn(bundle, view, &mut draw, cx);
                div()
                    .id(element_id)
                    .flex()
                    .flex_col()
                    .flex_none()
                    .min_w_0()
                    .child(drawn)
                    .into_any_element()
            }
            Content::Button {
                label, icon: glyph, ..
            } => {
                let (hash, slot, id) = (bundle.hash.clone(), entry.slot, entry.id.clone());
                let action = cx.listener(move |page, _: &ClickEvent, w, cx| {
                    page.surface_fire(
                        Some(&hash),
                        Trigger::Entry {
                            slot,
                            id: id.clone(),
                        },
                        json!({}),
                        Some(w),
                        cx,
                    );
                });
                if compact {
                    tool(
                        element_id,
                        label.clone(),
                        glyph.as_deref().map_or(Glyph::Layers, glyph_of),
                        true,
                        action,
                    )
                    .tooltip(tip(label.clone()))
                    .into_any_element()
                } else {
                    let mut out = button(element_id, label.clone(), true, action)
                        .flex_none()
                        .border_color(rgb(EDGE));
                    if let Some(glyph) = glyph {
                        out = out.child(icon(glyph_of(glyph)).size(px(14.)));
                    }
                    out.into_any_element()
                }
            }
        }
    }

    /// Entries of a slot, merged with the built-in items of that place. Built-ins use multiples of
    /// 100, so a Surface entry with order 250 sits between the second and third built-in.
    pub(crate) fn surface_slot_items(
        &self,
        slot: SlotName,
        builtins: &[(&'static str, i32)],
    ) -> Vec<SlotItem> {
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        slots::merge(builtins, active.slot(slot))
            .into_iter()
            .map(|item| match item {
                Item::Builtin(name) => SlotItem::Builtin(name),
                Item::Entry(entry) => SlotItem::Entry(entry.clone()),
            })
            .collect()
    }

    pub(crate) fn surface_slot_entry(&self, entry: &Entry, cx: &Cx<P>) -> AnyElement {
        let bundle = self.surfaces.bundle().clone();
        self.surface_entry(&bundle, entry, false, cx)
    }

    /// A slot placed in the layout as a panel. `place` is the layout node, so a layout that
    /// places the same slot twice still gives every element its own id.
    fn surface_slot_panel(&self, place: &str, slot: SlotName, cx: &Cx<P>) -> Stateful<Div> {
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        let entries: Vec<Entry> = active.slot(slot).iter().map(|e| (*e).clone()).collect();
        let panel = column().id(id_of(&["slot", place]));
        if entries.is_empty() {
            return panel.p(px(14.)).child(note("Nothing is placed here yet."));
        }
        let (shown, more) = self.working_slot_arranged(slot, entries, None);
        let open = self.working.more.contains(&slot);
        let draw = |entry: &Entry| match &entry.content {
            Content::View(view) => self
                .surface_view_panel(id_of(&["entry", slot.name(), &entry.id]), view, cx)
                .into_any_element(),
            Content::Button { .. } => div()
                .p(px(14.))
                .child(self.surface_entry(&bundle, entry, false, cx))
                .into_any_element(),
        };
        panel
            .flex_1()
            .min_h_0()
            .gap(px(12.))
            .children(shown.iter().map(&draw))
            .children((!more.is_empty()).then(|| {
                div()
                    .px(px(14.))
                    .child(self.working_more_button(slot, more.len(), false, cx))
            }))
            .when(open, |s| s.children(more.iter().map(&draw)))
    }

    /// The run slot inside the conversation.
    pub(crate) fn surface_run_slot(&self, cx: &Cx<P>) -> Option<AnyElement> {
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        let entries: Vec<Entry> = active
            .slot(SlotName::Run)
            .iter()
            .map(|e| (*e).clone())
            .collect();
        if entries.is_empty() {
            return None;
        }
        // A narrow window keeps two entries in line once the person arranged this slot.
        let narrow = Class::of(self.surfaces.viewport.0) == Class::Compact;
        let (shown, more) = self.working_slot_arranged(SlotName::Run, entries, narrow.then_some(2));
        let open = self.working.more.contains(&SlotName::Run);
        Some(
            column()
                .id("surface-run-slot")
                .mt(px(10.))
                .gap(px(6.))
                .p(px(10.))
                .rounded(px(6.))
                .border_1()
                .border_color(rgb(RULE))
                .role(Aria::Group)
                .aria_label(bundle.manifest.title.clone())
                .child(
                    small()
                        .text_size(px(12.))
                        .child(format!("From {}", bundle.manifest.title)),
                )
                .children(
                    shown
                        .iter()
                        .map(|entry| self.surface_entry(&bundle, entry, false, cx)),
                )
                .children(
                    (!more.is_empty())
                        .then(|| self.working_more_button(SlotName::Run, more.len(), false, cx)),
                )
                .when(open, |s| {
                    s.children(
                        more.iter()
                            .map(|entry| self.surface_entry(&bundle, entry, false, cx)),
                    )
                })
                .into_any_element(),
        )
    }

    /// The title-row control that opens Layouts. Reserved: every layout shows it.
    /// `compact` draws only the icon, so a narrow title row keeps its room. The name stays.
    /// Its icon is [`LAYOUT_GLYPH`], never the Models icon that can sit right beside it.
    pub(crate) fn surface_switcher(&self, compact: bool, cx: &Cx<P>) -> Stateful<Div> {
        let bundle = self.surfaces.bundle();
        let title = if self.surfaces.safe {
            "Safe layout".to_owned()
        } else {
            bundle.manifest.title.clone()
        };
        let label = format!("Layout · {title}");
        let open = cx.listener(|p, _, w, cx| p.open_layouts(w, cx));
        let switcher = if compact {
            tool("layouts", label.clone(), LAYOUT_GLYPH, true, open)
                .tooltip(tip(format!("{label} · Choose how this window is arranged")))
        } else {
            hit("layouts", label, true, open)
                .tooltip(tip("Choose how this window is arranged"))
                .max_w(px(210.))
                .hover(|s| s.bg(rgb(WASH)))
                .child(icon(LAYOUT_GLYPH).text_color(rgb(DIM)))
                .child(div().min_w_0().truncate().child(title))
        };
        switcher
            .debug_selector(|| "layouts".into())
            .when(self.surfaces.previewing() || self.surfaces.safe, |s| {
                s.bg(rgb(0xffefb6))
            })
    }

    /// A generous guess of the switcher's width and gap, for the header's room for entries.
    pub(crate) fn surface_switcher_room(&self, compact: bool) -> f32 {
        if compact {
            return 30. + HEADER_GAP;
        }
        let title = if self.surfaces.safe {
            "Safe layout"
        } else {
            self.surfaces.bundle().manifest.title.as_str()
        };
        (18. + 16. + 6. + text_room(title, 13.)).min(210.) + HEADER_GAP
    }

    /// A header entry. In the title line it is at most [`HEADER_ENTRY`] wide and gives up its
    /// room before any of Studio's own controls do. Under More it keeps its natural width.
    pub(crate) fn surface_header_entry(&self, entry: &Entry, more: bool, cx: &Cx<P>) -> AnyElement {
        let bundle = self.surfaces.bundle().clone();
        let selector = format!("header-entry-{}", entry.id);
        let mut chip = div()
            .id(id_of(&[
                "header",
                if more { "more" } else { "line" },
                &entry.id,
            ]))
            .debug_selector(move || selector)
            .flex()
            .flex_row()
            .items_center()
            .min_w_0()
            .overflow_hidden()
            .child(self.surface_entry(&bundle, entry, false, cx));
        if more {
            chip = chip.flex_none().max_w(relative(1.));
        } else {
            chip = chip.h(px(32.)).max_w(px(HEADER_ENTRY));
            // Entries shrink a hundred times faster than Studio's controls. A guess that was too
            // generous clips an entry, never the branch, the model or the switcher.
            chip.style().flex_shrink = Some(100.);
        }
        chip.into_any_element()
    }

    /// More shows the header entries that have no room in the title line in a row under the
    /// header. It sits right before the switcher, or in the second line of a narrow header.
    pub(crate) fn surface_header_more(&self, hidden: &[Entry], cx: &Cx<P>) -> Stateful<Div> {
        let open = self.surfaces.header_more;
        let label = format!("More from {}", self.surfaces.bundle().manifest.title);
        let count = if hidden.len() == 1 {
            "1 item".to_owned()
        } else {
            format!("{} items", hidden.len())
        };
        tool(
            "surface-header-more",
            label.clone(),
            Glyph::More,
            true,
            cx.listener(|p, _, _, cx| {
                p.surfaces.header_more = !p.surfaces.header_more;
                cx.notify();
            }),
        )
        .debug_selector(|| "header-more".into())
        .aria_expanded(open)
        .aria_description(count.clone())
        .when(open, |s| s.bg(rgb(0xe3e2d9)))
        .tooltip(tip(format!("{label} · {count}")))
    }

    /// The row under the header that More opens. Entries wrap onto new lines and never leave it.
    pub(crate) fn surface_header_tray(&self, hidden: &[Entry], cx: &Cx<P>) -> Stateful<Div> {
        let title = self.surfaces.bundle().manifest.title.clone();
        row()
            .id("surface-header-tray")
            .debug_selector(|| "header-tray".into())
            .flex_none()
            .flex_wrap()
            .gap(px(12.))
            .px(px(14.))
            .py(px(6.))
            .border_t_1()
            .border_color(rgb(RULE))
            .role(Aria::Group)
            .aria_label(format!("More from {title}"))
            .children(
                hidden
                    .iter()
                    .map(|entry| self.surface_header_entry(entry, true, cx)),
            )
    }

    pub(crate) fn open_layouts(&mut self, w: &mut gpui::Window, cx: &mut Cx<P>) {
        let repo = {
            let live = self.port.borrow();
            self.current(live.model())
                .map(|t| t.plan.repo.clone())
                .or_else(|| self.here.draft.target.as_ref().map(|(id, _)| id.clone()))
        };
        if let Some(repo) = repo {
            let _ = self.port.borrow_mut().surface(Request::Drafts { repo });
        }
        self.surfaces.chooser = Chooser::default();
        self.show(Some(Sheet::Layouts), w, cx);
    }

    /// Banners for safe mode, a preview, a waiting version, a lost runner or a notice.
    pub(crate) fn surface_banner(&self, cx: &Cx<P>) -> Option<Div> {
        let s = &self.surfaces;
        let bundle = s.bundle();
        let (text, tint, actions): (String, u32, Vec<Stateful<Div>>) = if s.safe {
            (
                "Safe layout · Surfaces are paused in this window.".into(),
                0xeef3e6,
                vec![button(
                    "leave-safe",
                    "Leave safe layout",
                    true,
                    cx.listener(|p, _, _, cx| p.surface_leave_safe(cx)),
                )],
            )
        } else if s.previewing() {
            let source = s.previewed.clone();
            let mut actions = vec![];
            if let Some(source) = source.clone() {
                let (b, s2) = (bundle.clone(), source.clone());
                actions.push(primary(
                    control(
                        "preview-install",
                        "Install…",
                        true,
                        cx.listener(move |p, _, w, cx| {
                            p.surface_install_sheet(s2.clone(), b.clone(), false, w, cx)
                        }),
                    ),
                    true,
                ));
                if matches!(source, Source::Draft { .. }) {
                    let b = bundle.clone();
                    actions.push(button(
                        "preview-develop",
                        "Develop from folder…",
                        true,
                        cx.listener(move |p, _, w, cx| {
                            p.surface_install_sheet(source.clone(), b.clone(), true, w, cx)
                        }),
                    ));
                }
            }
            actions.push(button(
                "preview-exit",
                "Exit preview",
                true,
                cx.listener(|p, _, _, cx| {
                    p.surfaces.preview = None;
                    cx.notify();
                }),
            ));
            (
                format!(
                    "Previewing {} {} · Flows are not granted and nothing is saved.",
                    bundle.manifest.title, bundle.manifest.version
                ),
                0xfff4d6,
                actions,
            )
        } else if s.staged {
            (
                format!(
                    "A new version of {} waits for its running flow to finish.",
                    bundle.manifest.title
                ),
                0xfff4d6,
                vec![],
            )
        } else if s.runner_lost {
            (
                "The Surface runner stopped. Running flows continue when it returns.".into(),
                0xffede7,
                vec![],
            )
        } else if let Some(notice) = &s.notice {
            (
                notice.clone(),
                0xffede7,
                vec![button(
                    "surface-dismiss",
                    "Dismiss",
                    true,
                    cx.listener(|p, _, _, cx| {
                        p.surfaces.notice = None;
                        cx.notify();
                    }),
                )],
            )
        } else {
            return None;
        };
        Some(
            row()
                .id("surface-banner")
                .role(Aria::Status)
                .aria_label(text.clone())
                .flex_none()
                .flex_wrap()
                .px(px(14.))
                .py(px(4.))
                .bg(rgb(tint))
                .child(note(text).min_w_0().flex_1().text_color(rgb(INK)))
                .children(actions.into_iter().map(|a| a.flex_none())),
        )
        .map(|banner| div().flex_none().child(banner))
    }

    pub(crate) fn surface_install_sheet(
        &mut self,
        source: Source,
        bundle: Rc<Bundle>,
        develop: bool,
        w: &mut gpui::Window,
        cx: &mut Cx<P>,
    ) {
        let previous = self
            .surfaces
            .catalog
            .get(bundle.id())
            .map(|l| l.bundle.clone());
        let install = Install {
            source,
            bundle,
            develop,
            previous,
        };
        self.show(Some(Sheet::SurfaceInstall(Box::new(install))), w, cx);
    }

    /// Layouts: what is in use and why, choices, drafts, examples, settings and recovery.
    pub(crate) fn layouts_sheet(&self, model: &Model, cx: &Cx<P>) -> Div {
        let s = &self.surfaces;
        let bundle = s.bundle().clone();
        let repo = self
            .current(model)
            .map(|t| t.plan.repo.clone())
            .or_else(|| self.here.draft.target.as_ref().map(|(id, _)| id.clone()));
        let repo_name = repo
            .as_ref()
            .map(|id| model.repo(id).map_or(id.clone(), |r| r.name.clone()));
        let here = match &self.key {
            Some(task) => Choice::Task(task.clone()),
            None => Choice::Home,
        };
        let here_label = if self.key.is_some() {
            "Use for this task"
        } else {
            "Use for new work"
        };
        let mut body = column().gap(px(14.)).child(note(
            "A layout arranges this window around your work. Switching keeps your tasks, drafts and history. Your choices stay on this Mac.",
        ));
        // In use.
        body = body.child(
            sheet_block("In use")
                .child(
                    div()
                        .text_size(px(17.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(words(bundle.manifest.title.clone())),
                )
                .child(note(format!(
                    "{} · {}",
                    s.active.reason.describe(),
                    origin_name(s.active.listing.origin)
                )))
                .children(
                    (!bundle.manifest.description.is_empty())
                        .then(|| note(bundle.manifest.description.clone())),
                )
                .children(
                    s.active
                        .skipped
                        .iter()
                        .map(|why| note(why.clone()).text_color(rgb(RED))),
                )
                // A folder that Studio watches is never out of sight, and stopping it needs no
                // repository and no open section.
                .children(s.catalog.developing.as_ref().map(|source| {
                    row()
                        .id("developing")
                        .flex_wrap()
                        .gap(px(6.))
                        .child(
                            note(format!(
                                "Studio watches {} and loads each change.",
                                source.label()
                            ))
                            .flex_1()
                            .min_w_0(),
                        )
                        .child(
                            button(
                                "stop-developing",
                                "Stop developing",
                                true,
                                cx.listener(|p, _, _, cx| {
                                    p.surface_request(Request::StopDeveloping, cx);
                                }),
                            )
                            .border_color(rgb(EDGE)),
                        )
                })),
        );
        // Choices. Each layout has one plain action. Wider defaults and Remove are one step away.
        let mut choices = sheet_block("Your layouts");
        for (i, listing) in s.choices().into_iter().enumerate() {
            let b = listing.bundle.clone();
            let id = b.id().to_owned();
            let in_use = id == bundle.id() && !s.previewing() && !s.safe;
            let chosen = in_use
                && match s.active.reason {
                    Reason::Task => true,
                    Reason::Home => self.key.is_none(),
                    Reason::BuiltIn => self.key.is_none() && s.active.skipped.is_empty(),
                    _ => false,
                };
            let open = s.chooser.options.as_deref() == Some(id.as_str());
            let (scope, pick, turned) = (here.clone(), id.clone(), id.clone());
            let actions = row()
                .flex_wrap()
                .gap(px(4.))
                .child(
                    button(
                        ("use-layout", i),
                        here_label,
                        !chosen,
                        cx.listener(move |p, _, w, cx| {
                            p.surface_choose(scope.clone(), Some(pick.clone()), cx);
                            p.show(None, w, cx);
                        }),
                    )
                    .border_color(rgb(EDGE)),
                )
                .child(
                    button(
                        ("layout-options", i),
                        if open {
                            "Fewer choices"
                        } else {
                            "More choices"
                        },
                        true,
                        cx.listener(move |p, _, _, cx| {
                            let options = &mut p.surfaces.chooser.options;
                            *options = match options.take() {
                                Some(shown) if shown == turned => None,
                                _ => Some(turned.clone()),
                            };
                            cx.notify();
                        }),
                    )
                    .aria_expanded(open),
                );
            let developing = listing.origin == Origin::Develop;
            choices = choices.child(
                column()
                    .id(("layout", i))
                    .role(Aria::Group)
                    .aria_label(b.manifest.title.clone())
                    .gap(px(2.))
                    .child(div().font_weight(FontWeight::MEDIUM).child(words(format!(
                        "{}{}{}",
                        b.manifest.title,
                        if in_use { " · In use" } else { "" },
                        if developing {
                            " · Developing from folder"
                        } else {
                            ""
                        }
                    ))))
                    .children(
                        (!in_use && !b.manifest.description.is_empty())
                            .then(|| note(b.manifest.description.clone())),
                    )
                    .child(actions)
                    .children(open.then(|| {
                        self.layout_options(
                            i,
                            &listing,
                            repo.as_deref().zip(repo_name.as_deref()),
                            cx,
                        )
                    })),
            );
        }
        body = body.child(choices);
        // Layouts for daily work that ship with Studio and are not in the list above yet.
        let shipped = super::examples();
        let mut ready = shipped
            .iter()
            .filter(|(_, example, found)| {
                let installed = s.catalog.get(example.id);
                example.shelf == Shelf::Ready
                    && installed.is_none_or(|l| l.bundle.hash != found.hash)
            })
            .peekable();
        if ready.peek().is_some() {
            body = body.child(
                sheet_block("Add a layout")
                    .child(note(
                        "Comes with Studio. Preview before you install. A preview saves nothing and runs no commands.",
                    ))
                    .children(ready.map(|(i, _, found)| self.shipped_layout(*i, found, cx))),
            );
        }
        // Three other things are also called an arrangement or a view. Each is named with what it
        // moves. Apps leave no sign until the person has one, as `protocol/APPS.md` promises.
        let apps = model.capability("studio.apps") == studio_wire::CapabilityState::Proven;
        body = body.child(
            sheet_block("Looking for something else?")
                .child(note(
                    "Working Set › Layout moves controls and floating parts inside the layout in use.",
                ))
                .child(note(
                    "My view, inside an open task, orders the parts of that one task.",
                ))
                .children(apps.then(|| {
                    note("Apps, inside an open task, show the views that you added yourself.")
                })),
        );
        body = body.child(self.layouts_advanced(
            &shipped,
            repo.as_deref().zip(repo_name.as_deref()),
            cx,
        ));
        // Settings of the active Surface.
        let active = slots::active(&bundle, &s.mounted);
        let settings: Vec<Entry> = active
            .slot(SlotName::Settings)
            .iter()
            .map(|e| (*e).clone())
            .collect();
        if !settings.is_empty() || !active.conflicts.is_empty() || !active.keys.is_empty() {
            let mac = cx.platform_info().is_mac();
            let (settings, more) = self.working_slot_arranged(SlotName::Settings, settings, None);
            let open = self.working.more.contains(&SlotName::Settings);
            body = body.child(
                column()
                    .gap(px(6.))
                    .pt(px(12.))
                    .border_t_1()
                    .border_color(rgb(RULE))
                    .child(label_text(format!("Settings of {}", bundle.manifest.title)))
                    .children(
                        settings
                            .iter()
                            .map(|e| self.surface_entry(&bundle, e, false, cx)),
                    )
                    .children((!more.is_empty()).then(|| {
                        self.working_more_button(SlotName::Settings, more.len(), false, cx)
                    }))
                    .when(open, |s| {
                        s.children(
                            more.iter()
                                .map(|e| self.surface_entry(&bundle, e, false, cx)),
                        )
                    })
                    .children(active.keys.iter().map(|(chord, command)| {
                        note(format!("{}   {}", command.title, chord.label(mac)))
                    }))
                    .children(
                        active
                            .conflicts
                            .iter()
                            .map(|c| note(c.clone()).text_color(rgb(RED))),
                    ),
            );
        }
        // Problems of installed bundles.
        if !s.catalog.problems.is_empty() {
            let mut problems = column()
                .gap(px(6.))
                .pt(px(12.))
                .border_t_1()
                .border_color(rgb(RULE))
                .child(label_text("Surface problems"));
            for (i, (id, list)) in s.catalog.problems.iter().enumerate() {
                let (id, list) = (id.clone(), list.clone());
                problems = problems.child(
                    row()
                        .id(("problem", i))
                        .gap(px(6.))
                        .child(note(format!("{id} · {} problems", list.len())).flex_1())
                        .child(button(
                            ("problem-show", i),
                            "Show",
                            true,
                            cx.listener(move |p, _, w, cx| {
                                p.surfaces.problems = Some((id.clone(), list.clone()));
                                p.show(Some(Sheet::SurfaceProblems), w, cx);
                            }),
                        )),
                );
            }
            body = body.child(problems);
        }
        // Recovery. Reserved: it is always here.
        body.child(
            column()
                .gap(px(6.))
                .pt(px(12.))
                .border_t_1()
                .border_color(rgb(RULE))
                .child(label_text("Recovery"))
                .child(note("Reset to Studio layout pauses every Surface in this window. Holding ⌥ while Studio opens does the same."))
                .child(row().child(
                    button("reset-layout", "Reset to Studio layout", !s.safe, cx.listener(|p, _, w, cx| {
                        p.surface_reset(cx);
                        p.show(None, w, cx);
                    }))
                    .border_color(rgb(EDGE)),
                ).children(s.safe.then(|| {
                    button("layouts-leave-safe", "Leave safe layout", true, cx.listener(|p, _, w, cx| {
                        p.surface_leave_safe(cx);
                        p.show(None, w, cx);
                    }))
                    .border_color(rgb(EDGE))
                }))),
        )
    }

    /// The further choices of one layout: wider defaults, its version and Remove.
    fn layout_options(
        &self,
        i: usize,
        listing: &super::Listing,
        repo: Option<(&str, &str)>,
        cx: &Cx<P>,
    ) -> Div {
        let id = listing.bundle.id().to_owned();
        let mut actions = row().flex_wrap().gap(px(4.));
        if let Some((repo, name)) = repo {
            let (glob, pick) = (format!("{repo}/**"), id.clone());
            actions = actions.child(
                button(
                    ("repo-layout", i),
                    format!("Default for {name}"),
                    true,
                    cx.listener(move |p, _, w, cx| {
                        p.surface_choose(Choice::Path(glob.clone()), Some(pick.clone()), cx);
                        p.show(None, w, cx);
                    }),
                )
                .border_color(rgb(EDGE)),
            );
        }
        let pick = id.clone();
        actions = actions.child(
            button(
                ("user-layout", i),
                "Default everywhere",
                true,
                cx.listener(move |p, _, w, cx| {
                    p.surface_choose(Choice::User, Some(pick.clone()), cx);
                    p.show(None, w, cx);
                }),
            )
            .border_color(rgb(EDGE)),
        );
        if listing.origin != Origin::BuiltIn {
            actions = actions.child(button(
                ("remove-layout", i),
                "Remove",
                true,
                cx.listener(move |p, _, _, cx| {
                    p.surface_request(Request::Remove { id: id.clone() }, cx);
                }),
            ));
        }
        column()
            .gap(px(2.))
            .child(note(format!(
                "Version {} · {}",
                listing.bundle.manifest.version,
                origin_name(listing.origin)
            )))
            .child(actions)
    }

    /// A layout that comes with Studio, to preview or install.
    fn shipped_layout(&self, i: usize, found: &Rc<Bundle>, cx: &Cx<P>) -> Stateful<Div> {
        let title = found.manifest.title.clone();
        let (preview, install) = (found.id().to_owned(), found.clone());
        let selector = format!("shipped-{preview}");
        column()
            .id(("example", i))
            .debug_selector(move || selector)
            .role(Aria::Group)
            .aria_label(title.clone())
            .gap(px(2.))
            .child(div().font_weight(FontWeight::MEDIUM).child(words(title)))
            .child(note(found.manifest.description.clone()))
            .child(
                row()
                    .gap(px(4.))
                    .child(
                        button(
                            ("example-preview", i),
                            "Preview",
                            true,
                            cx.listener(move |p, _, w, cx| {
                                p.surface_preview_example(&preview, w, cx);
                            }),
                        )
                        .border_color(rgb(EDGE)),
                    )
                    .child(button(
                        ("example-install", i),
                        "Install…",
                        true,
                        cx.listener(move |p, _, w, cx| {
                            p.surface_install_sheet(
                                Source::Example(install.id().to_owned()),
                                install.clone(),
                                false,
                                w,
                                cx,
                            );
                        }),
                    )),
            )
    }

    /// Examples and authoring: samples, drafts from the repository and the exact version in use.
    /// Nobody needs it to work, so it starts closed and says what it holds.
    fn layouts_advanced(
        &self,
        shipped: &[(usize, &'static super::Embedded, Rc<Bundle>)],
        repo: Option<(&str, &str)>,
        cx: &Cx<P>,
    ) -> Div {
        const TITLE: &str = "Examples and authoring";
        let s = &self.surfaces;
        let open = s.chooser.more;
        let drafts = repo
            .and_then(|(id, _)| s.drafts.get(id))
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut section = column()
            .gap(px(8.))
            .pt(px(12.))
            .border_t_1()
            .border_color(rgb(RULE))
            .child(
                row().child(
                    hit(
                        "layouts-more",
                        TITLE,
                        true,
                        cx.listener(|p, _, _, cx| {
                            p.surfaces.chooser.more = !p.surfaces.chooser.more;
                            cx.notify();
                        }),
                    )
                    .debug_selector(|| "layouts-more".into())
                    .aria_expanded(open)
                    .px(px(4.))
                    .gap(px(4.))
                    .hover(|s| s.bg(rgb(WASH)))
                    .child(
                        icon(if open {
                            Glyph::ChevronDown
                        } else {
                            Glyph::ChevronRight
                        })
                        .size(px(13.))
                        .text_color(rgb(DIM)),
                    )
                    .child(TITLE),
                ),
            );
        if !open {
            let waiting = match (drafts.len(), repo) {
                (0, _) | (_, None) => String::new(),
                (1, Some((_, name))) => format!(" 1 draft in {name} is ready to preview."),
                (n, Some((_, name))) => format!(" {n} drafts in {name} are ready to preview."),
            };
            return section.child(note(format!(
                "Sample layouts and tools for people who write their own.{waiting}"
            )));
        }
        section = section
            .child(label_text("Samples"))
            .child(note(
                "These show what a layout can do. They are not made for daily work.",
            ))
            .children(
                shipped
                    .iter()
                    .filter(|(_, example, _)| example.shelf == Shelf::Example)
                    .map(|(i, _, found)| self.shipped_layout(*i, found, cx)),
            );
        section = match repo {
            Some((_, name)) => section.child(label_text(format!("Drafts in {name}"))).child(note(
                "An agent can write a draft to .smithers/surfaces/<name>/. Studio lists it and reads nothing until you preview it. Only you can install it.",
            )),
            None => section
                .child(label_text("Drafts"))
                .child(note("Choose a repository to see the drafts in it.")),
        };
        if drafts.is_empty() && repo.is_some() {
            section = section.child(note("No drafts yet."));
        }
        for (i, draft) in drafts.iter().enumerate() {
            let source = Source::Draft {
                repo: draft.repo.clone(),
                name: draft.name.clone(),
            };
            let developing = s.catalog.developing.as_ref() == Some(&source);
            section = section.child(
                row()
                    .id(("draft", i))
                    .flex_wrap()
                    .gap(px(6.))
                    .child(
                        div()
                            .font_weight(FontWeight::MEDIUM)
                            .flex_1()
                            .min_w_0()
                            .child(words(format!(
                                ".smithers/surfaces/{}{}",
                                draft.name,
                                if developing { " · Developing" } else { "" }
                            ))),
                    )
                    .child(button(
                        ("draft-preview", i),
                        "Preview",
                        true,
                        cx.listener(move |p, _, _, cx| {
                            p.surface_request(Request::Preview(source.clone()), cx);
                        }),
                    )),
            );
        }
        let bundle = s.bundle();
        section.child(label_text("Version in use")).child(
            note(format!(
                "{} {} · Hash {}",
                bundle.id(),
                bundle.manifest.version,
                bundle.short_hash()
            ))
            .font_family("Geist Mono"),
        )
    }

    /// Install: the exact bundle, what changed, its grants and every request it can make.
    pub(crate) fn install_sheet(&self, install: &Install, cx: &Cx<P>) -> Div {
        let b = &install.bundle;
        let mut body = column()
            .gap(px(12.))
            .child(
                div()
                    .text_size(px(17.))
                    .font_weight(FontWeight::MEDIUM)
                    .child(words(format!(
                        "{} {}",
                        b.manifest.title, b.manifest.version
                    ))),
            )
            .children(
                (!b.manifest.description.is_empty()).then(|| note(b.manifest.description.clone())),
            )
            .child(note(format!(
                "From {} · {} files · {} bytes",
                install.source.label(),
                b.files,
                b.bytes
            )))
            .child(
                column()
                    .gap(px(2.))
                    .child(small().child("Bundle hash (sha256)"))
                    .child(code().child(words(b.hash.clone()))),
            );
        let changes = match &install.previous {
            None => vec!["New layout. Nothing of it is installed yet.".to_owned()],
            Some(old) => manifest_diff(old, b),
        };
        body = body.child(
            column()
                .gap(px(3.))
                .child(label_text("Changes"))
                .children(changes.into_iter().map(note)),
        );
        let grants = &b.manifest.grants;
        body = body.child(
            column()
                .gap(px(3.))
                .child(label_text("Grants"))
                .when(grants.is_empty(), |s| {
                    s.child(note(
                        "None. It only draws and keeps its own state on this Mac.",
                    ))
                })
                .children(
                    grants
                        .iter()
                        .map(|g| note(format!("{} · {}", g.name(), g.describe()))),
                )
                .child(note("No layout can use the network or a model.")),
        );
        let requests = b.disclosures();
        if !requests.is_empty() {
            body = body.child(
                column()
                    .gap(px(3.))
                    .child(label_text("Everything its flows can ask for"))
                    .children(
                        requests
                            .into_iter()
                            .map(|r| note(r).font_family("Geist Mono")),
                    ),
            );
        }
        body = body.child(note(
            "Studio never runs code from a layout. Each command asks you first and runs in a local terminal. Its output stays on this Mac.",
        ));
        let (source, hash, develop) = (install.source.clone(), b.hash.clone(), install.develop);
        let label = if develop {
            "Install and develop from folder"
        } else {
            "Install"
        };
        body.child(
            row()
                .gap(px(6.))
                .child(primary(
                    control(
                        "install-layout",
                        label,
                        true,
                        cx.listener(move |p, _, w, cx| {
                            p.surface_request(
                                Request::Install {
                                    source: source.clone(),
                                    hash: hash.clone(),
                                    develop,
                                },
                                cx,
                            );
                            p.surfaces.preview = None;
                            p.show(None, w, cx);
                        }),
                    ),
                    true,
                ))
                .child(button(
                    "install-cancel",
                    "Cancel",
                    true,
                    cx.listener(|p, _, w, cx| p.show(None, w, cx)),
                )),
        )
    }

    /// The person decides one command. Nothing runs until Run in terminal.
    pub(crate) fn ask_sheet(&self, ask: &Ask, model: &Model, cx: &Cx<P>) -> Div {
        let repo = ask.repo.as_ref().map_or_else(
            || "your home folder".to_owned(),
            |id| model.repo(id).map_or(id.clone(), |r| r.name.clone()),
        );
        column()
            .gap(px(12.))
            .child(note(format!(
                "{} {} asks to run this command.",
                ask.surface, ask.version
            )))
            .child(
                div()
                    .p(px(12.))
                    .rounded(px(6.))
                    .bg(rgb(0x20211e))
                    .text_color(rgb(PAPER))
                    .font_family("Geist Mono")
                    .text_size(px(14.))
                    // The same quoted line as Install, so `a b` and `a`, `b` never look alike.
                    .child(words(super::ir::command_line(&ask.command))),
            )
            .child(note(format!("Step · {}", ask.title)))
            .child(note(format!(
                "Runs in a new terminal tab in {repo}. Only its exit code returns to the layout."
            )))
            .child(
                note(format!(
                    "Bound to state revision r{} · Layout hash {}",
                    ask.base,
                    &ask.hash[..ask.hash.len().min(12)]
                ))
                .font_family("Geist Mono"),
            )
            .child(
                row()
                    .gap(px(6.))
                    .child(primary(
                        control(
                            "ask-run",
                            "Run in terminal",
                            true,
                            cx.listener(|p, _, w, cx| p.surface_answer(true, w, cx)),
                        ),
                        true,
                    ))
                    .child(button(
                        "ask-decline",
                        "Decline",
                        true,
                        cx.listener(|p, _, w, cx| p.surface_answer(false, w, cx)),
                    )),
            )
    }

    pub(crate) fn problems_sheet(&self, cx: &Cx<P>) -> Div {
        let Some((name, problems)) = &self.surfaces.problems else {
            return column().child(note("No problems."));
        };
        column()
            .gap(px(8.))
            .child(note(format!("{name} cannot be used until these are fixed. Studio keeps the last good version in use.")))
            .children(problems.iter().enumerate().map(|(i, p)| {
                column()
                    .id(("problem-line", i))
                    .gap(px(1.))
                    .pt(px(8.))
                    .border_t_1()
                    .border_color(rgb(RULE))
                    .child(code().child(words(if p.pointer.is_empty() { p.file.clone() } else { format!("{} {}", p.file, p.pointer) })))
                    .child(note(p.message.clone()))
            }))
            .child(row().child(button("problems-back", "Back", true, cx.listener(|p, _, w, cx| p.show(None, w, cx)))))
    }
}

/// One item of a merged slot, owned so drawing code can keep it past the bundle borrow.
pub(crate) enum SlotItem {
    Builtin(&'static str),
    Entry(Entry),
}

fn origin_name(origin: Origin) -> &'static str {
    match origin {
        Origin::BuiltIn => "Built in",
        Origin::Installed => "Installed",
        Origin::Develop => "Developing from folder",
        Origin::Preview => "Preview",
    }
}

/// A titled block of the Layouts sheet, under a rule.
fn sheet_block(title: &str) -> Div {
    column()
        .gap(px(8.))
        .pt(px(12.))
        .border_t_1()
        .border_color(rgb(RULE))
        .child(label_text(title))
}

fn label_text(text: impl Into<String>) -> Div {
    div()
        .text_size(px(13.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(words(text))
}

/// What an update changes, in plain words.
fn manifest_diff(old: &Bundle, new: &Bundle) -> Vec<String> {
    let mut out = Vec::new();
    if old.hash == new.hash {
        return vec!["Identical to the installed version.".into()];
    }
    if old.manifest.version != new.manifest.version {
        out.push(format!(
            "Version {} → {}",
            old.manifest.version, new.manifest.version
        ));
    }
    for g in new.manifest.grants.difference(&old.manifest.grants) {
        out.push(format!("Adds the {} grant", g.name()));
    }
    for g in old.manifest.grants.difference(&new.manifest.grants) {
        out.push(format!("Drops the {} grant", g.name()));
    }
    let (before, after) = (old.disclosures(), new.disclosures());
    for r in after.iter().filter(|r| !before.contains(r)) {
        out.push(format!("New request · {r}"));
    }
    for r in before.iter().filter(|r| !after.contains(r)) {
        out.push(format!("No longer requests · {r}"));
    }
    let views = |b: &Bundle| b.views.keys().cloned().collect::<Vec<_>>();
    if views(old) != views(new) {
        out.push(format!("Views · {}", views(new).join(", ")));
    }
    if old.manifest.schema_version != new.manifest.schema_version {
        out.push(format!(
            "State schema {} → {}. Saved state migrates when it first opens.",
            old.manifest.schema_version, new.manifest.schema_version
        ));
    }
    if out.is_empty() {
        out.push("Layout or view content changed.".into());
    }
    out
}

/// Adds a text element of a `scroll` to `block`, or returns its fault tile. `None` when `el` is
/// anything else. It pays and evaluates exactly as it would on its own, also out of sight, so a
/// view stops and reports a fault in the same place wherever it is scrolled to.
fn text_line(
    view: &str,
    el: &El,
    scope: Scope<'_>,
    draw: &mut Draw,
    block: &mut Block,
) -> Option<Result<(), AnyElement>> {
    let Kind::Text {
        text,
        tone,
        size,
        mono,
    } = &el.kind
    else {
        return None;
    };
    if el.grow {
        return None;
    }
    let look = Look {
        tone: *tone,
        size: *size,
        mono: *mono,
    };
    let mut line = |text: Option<&str>| {
        block.push(&el.key, text, look);
        Some(Ok(()))
    };
    let fault = |title: &str, message: &str| {
        let tile = fault_tile(id_of(&[view, &el.key, "fault"]), title, message);
        Some(Err(tile.into_any_element()))
    };
    // Nothing of a spent drawing is shown.
    if !draw.take(1) {
        return line(None);
    }
    if let Some(when) = &el.when {
        match expr::see(when, scope, &mut draw.fuel) {
            Ok(v) if !expr::truthy(&v) => return line(None),
            Ok(_) => {}
            Err(message) => return fault("Condition", &message.0),
        }
    }
    match expr::see(text, scope, &mut draw.fuel) {
        Ok(v) => line(Some(&*expr::shown(&v))),
        Err(message) => fault("Text", &message.0),
    }
}

/// The panel around a view's content, named by the view's title.
fn view_frame(bundle: &Bundle, id: String, view: &str, content: AnyElement) -> Stateful<Div> {
    column()
        .id(id)
        .role(Aria::Group)
        .aria_label(view_title(bundle, view))
        .flex_1()
        .min_h_0()
        .px(px(14.))
        .py(px(12.))
        .child(content)
}

/// A view's title, or its id when it is missing or invalid.
fn view_title(bundle: &Bundle, view: &str) -> String {
    bundle
        .views
        .get(view)
        .and_then(|v| v.as_ref().ok())
        .map_or_else(|| view.to_owned(), |v| v.title.clone())
}

/// The cards of a lane, or none.
fn cards_of<'a>(lane: &'a Value, cards: &str) -> &'a [Value] {
    lane.get(cards)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

/// The declared bounds of a number field, in order. An integer field keeps to whole numbers.
/// Validation refuses a minimum above the maximum, and drawing never relies on that.
fn bounds(schema: &Value, integer: bool) -> (Option<f64>, Option<f64>) {
    let read = |name: &str| {
        schema
            .get(name)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
    };
    let (mut lo, mut hi) = (read("minimum"), read("maximum"));
    if integer {
        lo = lo.map(f64::ceil);
        hi = hi.map(f64::floor);
    }
    match (lo, hi) {
        (Some(a), Some(b)) if a > b => (Some(b), Some(a)),
        _ => (lo, hi),
    }
}

/// `value` kept inside the bounds that exist. Unlike `clamp`, it never panics.
fn within(value: f64, lo: Option<f64>, hi: Option<f64>) -> f64 {
    let value = lo.map_or(value, |lo| value.max(lo));
    hi.map_or(value, |hi| value.min(hi))
}

/// The range that the meter of a number field shows, with room on an open side.
fn meter_range(lo: Option<f64>, hi: Option<f64>) -> (f64, f64) {
    match (lo, hi) {
        (Some(lo), Some(hi)) => (lo, hi),
        (Some(lo), None) => (lo, lo + 100.),
        (None, Some(hi)) if hi >= 0. => (0., hi),
        (None, Some(hi)) => (hi - 100., hi),
        (None, None) => (0., 100.),
    }
}

/// Sizes a child box along its parent's axis.
fn sized(mut b: Div, node: &Node, size: Size, axis: Axis, viewport: gpui::Size<Pixels>) -> Div {
    let fixed = |b: Div, v: f32| {
        if axis == Axis::Row {
            b.flex_none().w(px(v))
        } else {
            b.flex_none().h(px(v))
        }
    };
    b = match size {
        Size::Fr(weight) => {
            // A share of the free room: no basis, the weight as growth and the usual shrink.
            let mut b = b.flex_basis(px(0.));
            b.style().flex_grow = Some(weight);
            b.style().flex_shrink = Some(1.);
            b
        }
        Size::Px(v) => fixed(b, v),
        Size::Vh(p) => fixed(b, f32::from(viewport.height) * p / 100.),
        Size::Vw(p) => fixed(b, f32::from(viewport.width) * p / 100.),
        Size::Auto => b.flex_none(),
    };
    if let Some(min) = node.min {
        b = if axis == Axis::Row {
            b.min_w(px(min))
        } else {
            b.min_h(px(min))
        };
    }
    if let Some(max) = node.max {
        b = if axis == Axis::Row {
            b.max_w(px(max))
        } else {
            b.max_h(px(max))
        };
    }
    b
}

/// Headings, bullets and paragraphs. Inline marks are dropped and links stay literal text.
/// Every block and bullet has an id, so repeated lines never share the id of their text.
/// Each block and each bullet pays from `draw` before it is built, so long text from state
/// cannot build an unbounded number of elements.
fn markdown(id: String, text: &str, draw: &mut Draw) -> Stateful<Div> {
    let mut out = column().id(id).gap(px(6.));
    for (b, block) in text.split("\n\n").enumerate() {
        let lines: Vec<&str> = block.lines().collect();
        let bullets = !lines.is_empty() && lines.iter().all(|l| l.trim_start().starts_with("- "));
        if !draw.take(if bullets { 1 + lines.len() } else { 1 }) {
            break;
        }
        if bullets {
            out = out.child(column().id(("block", b)).gap(px(2.)).children(
                lines.iter().enumerate().map(|(i, l)| {
                    row()
                        .id(("bullet", i))
                        .items_start()
                        .gap(px(6.))
                        .child(div().child("•"))
                        .child(
                            div()
                                .min_w_0()
                                .child(words(plain(l.trim_start().trim_start_matches("- ")))),
                        )
                }),
            ));
        } else if let Some(heading) = block
            .strip_prefix("# ")
            .or_else(|| block.strip_prefix("## "))
        {
            out = out.child(
                div()
                    .id(("block", b))
                    .text_size(px(16.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(words(plain(heading))),
            );
        } else {
            out = out.child(
                div()
                    .id(("block", b))
                    .line_height(px(21.))
                    .child(words(plain(&lines.join(" ")))),
            );
        }
    }
    out
}

fn plain(text: &str) -> String {
    text.replace("**", "").replace('`', "")
}

fn toggle(
    id: String,
    label: &str,
    on: bool,
    action: impl Fn(&ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> Stateful<Div> {
    hit(
        id,
        format!("{label}: {}", if on { "On" } else { "Off" }),
        true,
        action,
    )
    .justify_start()
    .gap(px(8.))
    .hover(|s| s.bg(rgb(WASH)))
    .child(
        div()
            .flex_none()
            .size(px(16.))
            .rounded(px(4.))
            .border_1()
            .border_color(rgb(if on { INK } else { EDGE }))
            .bg(rgb(if on { INK } else { PAPER }))
            .when(on, |s| {
                s.child(icon(Glyph::Check).size(px(14.)).text_color(rgb(PAPER)))
            }),
    )
    .child(div().min_w_0().truncate().child(label.to_owned()))
}

type Press = Box<dyn Fn(&ClickEvent, &mut gpui::Window, &mut gpui::App)>;

/// The − and + buttons of a number, with a meter and the value between them. It draws no visible
/// label, because the field or slider around it already shows one. Its group and buttons still
/// carry the label for a screen reader.
fn stepper(
    ids: (String, String),
    label: &str,
    value: &str,
    fraction: f32,
    (less, more): (bool, bool),
    actions: (
        impl Fn(&ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
        impl Fn(&ClickEvent, &mut gpui::Window, &mut gpui::App) + 'static,
    ),
) -> Stateful<Div> {
    let (down, up): (Press, Press) = (Box::new(actions.0), Box::new(actions.1));
    let group = format!("{}-group", ids.0);
    let (less_selector, more_selector) = (ids.0.clone(), ids.1.clone());
    row()
        .id(group)
        .gap(px(6.))
        .role(Aria::Group)
        .aria_label(format!("{label}: {value}"))
        .child(
            button(ids.0, "−", less, move |e, w, cx| down(e, w, cx))
                .aria_label(format!("Decrease {label}"))
                .debug_selector(move || less_selector),
        )
        .child(div().flex_1().min_w(px(60.)).child(meter(fraction, None)))
        .child(
            div()
                .min_w(px(36.))
                .text_size(px(13.))
                .font_family("Geist Mono")
                .child(value.to_owned()),
        )
        .child(
            button(ids.1, "+", more, move |e, w, cx| up(e, w, cx))
                .aria_label(format!("Increase {label}"))
                .debug_selector(move || more_selector),
        )
}

/// A card while the person drags it to another lane.
#[derive(Clone)]
pub(crate) struct Dragged {
    hash: String,
    view: String,
    key: String,
    lane: usize,
    index: usize,
    title: String,
    item: Rc<Value>,
}

impl gpui::Render for Dragged {
    fn render(
        &mut self,
        _: &mut gpui::Window,
        _: &mut gpui::Context<Self>,
    ) -> impl gpui::IntoElement {
        div()
            .px(px(10.))
            .py(px(6.))
            .rounded(px(6.))
            .bg(rgb(0xfffefa))
            .border_1()
            .border_color(rgb(INK))
            .font_family("Geist")
            .text_size(px(13.))
            .child(self.title.clone())
    }
}
