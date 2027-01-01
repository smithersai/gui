//! Layout trees and the solver that places them.
//!
//! A layout is a tree of `split`, `stack`, `tabs` and `overlay` whose leaves are native parts,
//! custom views and slots. The solver picks the layout for the width class, decides which chrome
//! is shown and gives every visible leaf a rectangle. The renderer draws the same tree with flex
//! boxes and uses these rectangles to tell each part how much room it has.

use std::collections::HashMap;

use serde_json::{Map, Value};

use super::slots::SlotName;

pub const MIN_WIDTH: f32 = 390.;
pub const MIN_HEIGHT: f32 = 544.;
/// The sidebar keeps its legacy width and appears only from this window width.
pub const SIDEBAR: f32 = 236.;
pub const SIDEBAR_MIN: f32 = 940.;
/// The native title row, which also reserves the traffic lights.
pub const TITLE: f32 = 44.;
pub const RAIL: f32 = 48.;
pub const TAB_BAR: f32 = 36.;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Class {
    Compact,
    Regular,
    Wide,
}

impl Class {
    pub fn of(width: f32) -> Self {
        if width >= 1280. {
            Self::Wide
        } else if width >= 720. {
            Self::Regular
        } else {
            Self::Compact
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Compact => "compact",
            Self::Regular => "regular",
            Self::Wide => "wide",
        }
    }

    /// The narrowest window of the class at the minimum height.
    pub fn smallest(self) -> (f32, f32) {
        match self {
            Self::Compact => (MIN_WIDTH, MIN_HEIGHT),
            Self::Regular => (720., MIN_HEIGHT),
            Self::Wide => (1280., MIN_HEIGHT),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Part {
    Conversation,
    Composer,
    Editor,
    Terminal,
    ChangesReview,
    Sidebar,
    MyView,
}

impl Part {
    pub const ALL: [Part; 7] = [
        Part::Conversation,
        Part::Composer,
        Part::Editor,
        Part::Terminal,
        Part::ChangesReview,
        Part::Sidebar,
        Part::MyView,
    ];

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.name() == name)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Conversation => "conversation",
            Self::Composer => "composer",
            Self::Editor => "editor",
            Self::Terminal => "terminal",
            Self::ChangesReview => "changesReview",
            Self::Sidebar => "sidebar",
            Self::MyView => "myView",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Conversation => "Conversation",
            Self::Composer => "Request",
            Self::Editor => "Files",
            Self::Terminal => "Terminal",
            Self::ChangesReview => "Changes",
            Self::Sidebar => "Work",
            Self::MyView => "My view",
        }
    }

    /// Below this width the part stops being usable.
    pub fn min_width(self) -> f32 {
        match self {
            Self::Terminal => 240.,
            Self::Sidebar => 200.,
            Self::MyView => 260.,
            _ => 300.,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Size {
    Auto,
    Px(f32),
    Fr(f32),
    /// Percent of the window height.
    Vh(f32),
    /// Percent of the window width.
    Vw(f32),
}

/// Conditions that hide a node. Every present condition must hold.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct When {
    pub min_width: Option<f32>,
    pub max_width: Option<f32>,
    pub min_height: Option<f32>,
    pub task: Option<bool>,
    pub route: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Axis {
    Row,
    Column,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Anchor {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
    Center,
}

impl Anchor {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "top-left" => Self::TopLeft,
            "top-right" => Self::TopRight,
            "bottom-left" => Self::BottomLeft,
            "bottom-right" => Self::BottomRight,
            "center" => Self::Center,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Tree {
    /// Children share the axis. Unsized children take equal shares.
    Split {
        axis: Axis,
        children: Vec<Node>,
    },
    /// Children keep their natural size unless they say otherwise.
    Stack {
        axis: Axis,
        children: Vec<Node>,
    },
    /// One child at a time, under a bar of titles.
    Tabs {
        children: Vec<Node>,
    },
    /// A floating layer above a base, anchored to one corner.
    Overlay {
        base: Box<Node>,
        layer: Box<Node>,
        anchor: Anchor,
        width: f32,
        height: f32,
    },
    Part {
        part: Part,
        props: Map<String, Value>,
    },
    View {
        view: String,
    },
    Slot {
        slot: SlotName,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    /// A pointer-like path in the layout. Tabs and split state use it as their key.
    pub id: String,
    pub title: Option<String>,
    pub size: Option<Size>,
    pub min: Option<f32>,
    pub max: Option<f32>,
    pub when: When,
    pub tree: Tree,
}

impl Node {
    pub fn leaf(&self) -> bool {
        matches!(
            self.tree,
            Tree::Part { .. } | Tree::View { .. } | Tree::Slot { .. }
        )
    }

    pub fn label(&self) -> String {
        if let Some(title) = &self.title {
            return title.clone();
        }
        match &self.tree {
            Tree::Part { part, .. } => part.title().into(),
            Tree::View { view } => view.clone(),
            Tree::Slot { slot } => slot.name().into(),
            _ => "Panel".into(),
        }
    }

    /// Visits every node, parents first.
    pub fn walk<'a>(&'a self, visit: &mut dyn FnMut(&'a Node)) {
        visit(self);
        match &self.tree {
            Tree::Split { children, .. }
            | Tree::Stack { children, .. }
            | Tree::Tabs { children } => {
                for child in children {
                    child.walk(visit);
                }
            }
            Tree::Overlay { base, layer, .. } => {
                base.walk(visit);
                layer.walk(visit);
            }
            _ => {}
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Chrome {
    pub sidebar: bool,
    pub header: bool,
    pub rail: bool,
}

impl Default for Chrome {
    fn default() -> Self {
        Self {
            sidebar: true,
            header: true,
            rail: true,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Layout {
    pub chrome: Chrome,
    pub root: Node,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Layouts {
    pub compact: Option<Layout>,
    pub regular: Option<Layout>,
    pub wide: Option<Layout>,
}

impl Layouts {
    pub fn get(&self, class: Class) -> Option<&Layout> {
        match class {
            Class::Compact => self.compact.as_ref(),
            Class::Regular => self.regular.as_ref(),
            Class::Wide => self.wide.as_ref(),
        }
    }

    /// The layout of the class, else the nearest smaller one, else the nearest larger one.
    pub fn pick(&self, class: Class) -> Option<(&Layout, Class)> {
        let order: &[Class] = match class {
            Class::Wide => &[Class::Wide, Class::Regular, Class::Compact],
            Class::Regular => &[Class::Regular, Class::Compact, Class::Wide],
            Class::Compact => &[Class::Compact, Class::Regular, Class::Wide],
        };
        order
            .iter()
            .find_map(|c| self.get(*c).map(|layout| (layout, *c)))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    pub fn right(self) -> f32 {
        self.x + self.w
    }
    pub fn bottom(self) -> f32 {
        self.y + self.h
    }
}

/// What the solver knows about the window and the page.
pub struct Env<'a> {
    pub width: f32,
    pub height: f32,
    /// The person hid the sidebar with ⌘B.
    pub sidebar_hidden: bool,
    /// The rail slot has entries, so the rail strip is drawn.
    pub rail_entries: bool,
    /// The drawn header height, or [`TITLE`] plus its rule before the first frame.
    pub header: f32,
    /// Banners between the header and the body.
    pub banner: f32,
    pub task: bool,
    pub route: &'a str,
    pub tabs: &'a HashMap<String, usize>,
    /// The natural main-axis size of an `auto` leaf. Hidden parts answer zero.
    pub natural: &'a dyn Fn(&Node, Axis) -> f32,
}

impl Env<'_> {
    pub fn shows(&self, when: &When) -> bool {
        visible(when, self.width, self.height, self.task, self.route)
    }
}

pub fn visible(when: &When, width: f32, height: f32, task: bool, route: &str) -> bool {
    when.min_width.is_none_or(|w| width >= w)
        && when.max_width.is_none_or(|w| width <= w)
        && when.min_height.is_none_or(|h| height >= h)
        && when.task.is_none_or(|t| t == task)
        && when.route.as_deref().is_none_or(|r| r == route)
}

#[derive(Clone, Debug)]
pub struct Placed<'a> {
    pub node: &'a Node,
    pub rect: Rect,
}

#[derive(Clone, Debug)]
pub struct Solved<'a> {
    pub class: Class,
    pub chrome: Chrome,
    pub rail: Option<Rect>,
    pub sidebar: Option<Rect>,
    pub header: Rect,
    pub body: Rect,
    pub leaves: Vec<Placed<'a>>,
    /// Ids of leaves narrower or lower than their minimum, left with no height, or running past
    /// the room that their containers clip them to. Each id appears once.
    pub overflow: Vec<String>,
}

impl Solved<'_> {
    pub fn rect_of(&self, id: &str) -> Option<Rect> {
        self.leaves.iter().find(|p| p.node.id == id).map(|p| p.rect)
    }

    pub fn part(&self, part: Part) -> Option<Rect> {
        self.leaves.iter().find_map(|p| match &p.node.tree {
            Tree::Part { part: found, .. } if *found == part => Some(p.rect),
            _ => None,
        })
    }
}

/// True when the person can show or hide the sidebar with ⌘B: the chrome has a sidebar and the
/// window is wide enough for it. Without that, the toggle is not offered and changes nothing.
pub fn sidebar_toggles(chrome: Chrome, width: f32) -> bool {
    chrome.sidebar && width >= SIDEBAR_MIN
}

/// True when the chrome shows the sidebar at this width.
pub fn shows_sidebar(chrome: Chrome, width: f32, hidden: bool) -> bool {
    sidebar_toggles(chrome, width) && !hidden
}

/// The sidebar takes the full height at the left. The title row always spans the rest, so the
/// traffic lights keep their place. The rail strip sits below it, at the left of the body.
pub fn solve<'a>(layout: &'a Layout, class: Class, env: &Env<'_>) -> Solved<'a> {
    solve_beside(layout, class, env, 0.)
}

/// [`solve`] with `dock` points kept at the right of the window for a panel beside the page. The
/// title row and the body end where the panel begins. The class, the sidebar and every `when`
/// still follow the window, as they do when the layout is drawn, so a panel that opens changes
/// how much room each leaf has and never which leaves there are.
pub fn solve_beside<'a>(layout: &'a Layout, class: Class, env: &Env<'_>, dock: f32) -> Solved<'a> {
    let chrome = layout.chrome;
    let sidebar = shows_sidebar(chrome, env.width, env.sidebar_hidden).then_some(Rect {
        x: 0.,
        y: 0.,
        w: SIDEBAR,
        h: env.height,
    });
    let x = sidebar.map_or(0., |s| s.w);
    let pane = (env.width - x - dock).max(0.);
    let header = Rect {
        x,
        y: 0.,
        w: pane,
        h: env.header,
    };
    let top = header.h + env.banner;
    let height = (env.height - top).max(0.);
    let rail = (chrome.rail && env.rail_entries).then_some(Rect {
        x,
        y: top,
        w: RAIL,
        h: height,
    });
    let inset = rail.map_or(0., |r| r.w);
    let body = Rect {
        x: x + inset,
        y: top,
        w: (pane - inset).max(0.),
        h: height,
    };
    let mut solved = Solved {
        class,
        chrome,
        rail,
        sidebar,
        header,
        body,
        leaves: Vec::new(),
        overflow: Vec::new(),
    };
    // The renderer draws nothing when the root's own condition fails, so nothing is placed.
    if env.shows(&layout.root.when) {
        place(&layout.root, body, env, &mut solved, None, false, body);
    }
    solved
}

/// The room that both `a` and `b` show. Without any, the result has a negative size and
/// contains nothing, so whatever is clipped to it counts as cut off.
fn meet(a: Rect, b: Rect) -> Rect {
    let (x, y) = (a.x.max(b.x), a.y.max(b.y));
    Rect {
        x,
        y,
        w: a.right().min(b.right()) - x,
        h: a.bottom().min(b.bottom()) - y,
    }
}

/// True when all of `rect` shows inside `clip`, within half a point.
fn within(rect: Rect, clip: Rect) -> bool {
    rect.x + 0.5 >= clip.x
        && rect.y + 0.5 >= clip.y
        && rect.right() <= clip.right() + 0.5
        && rect.bottom() <= clip.bottom() + 0.5
}

fn main_size(size: Option<Size>, in_split: bool) -> Size {
    size.unwrap_or(if in_split { Size::Fr(1.) } else { Size::Auto })
}

/// Views and slots are unusable below this width, unless their `min` or `max` width says
/// otherwise.
const VIEW_MIN: f32 = 160.;

/// A main-axis size within a node's `min` and `max`. As in flex layout, `min` wins when the two
/// disagree, and no size is negative.
fn bound(node: &Node, size: f32) -> f32 {
    let size = node.max.map_or(size, |m| size.min(m));
    node.min.map_or(size, |m| size.max(m)).max(0.)
}

/// The main-axis sizes of the visible children of a split or stack, resolved the way the
/// renderer's flex layout resolves them. Fixed and `auto` children keep their bounded size.
/// `fr` children share the free room by weight. A share that breaks its `min` or `max` is frozen
/// at that bound and the rest is shared again, so the room a clamp takes or gives up comes from
/// or goes to the other shares. Weights that sum below one take only that part of the room. When
/// the fixed children and the minimums fill the axis, each `fr` child keeps only its minimum.
fn main_sizes(children: &[&Node], split: bool, axis: Axis, length: f32, env: &Env<'_>) -> Vec<f32> {
    let mut sizes = vec![0f32; children.len()];
    let mut open: Vec<(usize, f32)> = Vec::new();
    let mut fixed = 0.;
    for (i, child) in children.iter().enumerate() {
        let size = match main_size(child.size, split) {
            Size::Px(px) => px,
            Size::Vh(p) => env.height * p / 100.,
            Size::Vw(p) => env.width * p / 100.,
            Size::Auto => (env.natural)(child, axis),
            Size::Fr(weight) => {
                sizes[i] = bound(child, 0.);
                open.push((i, weight.max(0.)));
                continue;
            }
        };
        sizes[i] = bound(child, size);
        fixed += sizes[i];
    }
    let least: f32 = open.iter().map(|&(i, _)| sizes[i]).sum();
    if fixed + least >= length {
        return sizes;
    }
    let initial = length - fixed;
    let mut frozen = 0.;
    // Every pass freezes at least one share, so this ends by itself. The bound is a guard.
    for _ in 0..=children.len() {
        if open.is_empty() {
            break;
        }
        let weights: f32 = open.iter().map(|&(_, w)| w).sum();
        let mut room = length - fixed - frozen;
        if weights < 1. {
            room = room.min(initial * weights);
        }
        let mut violation = 0.;
        let mut shares = Vec::with_capacity(open.len());
        for &(i, weight) in &open {
            let target = if weights > 0. {
                room * weight / weights
            } else {
                0.
            };
            let clamped = bound(children[i], target);
            violation += clamped - target;
            shares.push((i, weight, target, clamped));
        }
        open.clear();
        for (i, weight, target, clamped) in shares {
            sizes[i] = clamped;
            let freeze = if violation > 0. {
                clamped > target
            } else if violation < 0. {
                clamped < target
            } else {
                true
            };
            if freeze {
                frozen += clamped;
            } else {
                open.push((i, weight));
            }
        }
    }
    sizes
}

/// Records a leaf as overflowing once.
fn flag(out: &mut Solved<'_>, id: &str) {
    if !out.overflow.iter().any(|o| o == id) {
        out.overflow.push(id.to_owned());
    }
}

/// True when a leaf has less room than it needs. A native part needs its own width and a view
/// or slot [`VIEW_MIN`], never more than the window. A node's `min` and `max` bound the main axis
/// of the split or stack that sized it: a width in a row and a height in a column. With no such
/// parent, as at the root, in tabs or in an overlay, they are widths. A view or slot is the
/// author's own content, so its width bounds replace [`VIEW_MIN`]: a `min` width is what it
/// needs, and a `max` width below [`VIEW_MIN`] says it is built for that narrow a strip. A
/// native part keeps its own width whatever the bounds say. A leaf left with no height is short
/// too.
fn short(node: &Node, rect: Rect, env: &Env<'_>, along: Option<Axis>) -> bool {
    let under = |have: f32, need: f32, most: f32| have + 0.5 < need.min(most);
    let part = match &node.tree {
        Tree::Part { part, .. } => Some(part.min_width()),
        _ => None,
    };
    let narrow = match along {
        Some(Axis::Column) => {
            under(rect.w, part.unwrap_or(VIEW_MIN), env.width)
                || node.min.is_some_and(|m| under(rect.h, m, env.height))
        }
        _ => {
            let need = match (part, node.min) {
                (Some(floor), Some(m)) => floor.max(m),
                (Some(floor), None) => floor,
                (None, Some(m)) => m,
                (None, None) => node.max.map_or(VIEW_MIN, |m| VIEW_MIN.min(m)),
            };
            under(rect.w, need, env.width)
        }
    };
    narrow || rect.h <= 0.
}

/// Places `node` in `rect`. `along` is the main axis of the split or stack that sized it.
/// `collapsed` is true inside an `auto` node that wants no room, such as a closed terminal,
/// which is hidden on purpose and never counts as overflow. `clip` is the room that every
/// container above `node` shows. The renderer clips each container to its own rect, so a leaf
/// is cut off exactly when its own rect runs past `clip`, however deep it sits.
fn place<'a>(
    node: &'a Node,
    rect: Rect,
    env: &Env<'_>,
    out: &mut Solved<'a>,
    along: Option<Axis>,
    collapsed: bool,
    clip: Rect,
) {
    let inside = meet(clip, rect);
    match &node.tree {
        Tree::Split { axis, children } | Tree::Stack { axis, children } => {
            let split = matches!(node.tree, Tree::Split { .. });
            let visible: Vec<&Node> = children.iter().filter(|c| env.shows(&c.when)).collect();
            let length = if *axis == Axis::Row { rect.w } else { rect.h };
            let sizes = main_sizes(&visible, split, *axis, length, env);
            let mut offset = 0.;
            for (child, size) in visible.iter().zip(sizes) {
                let inner = if *axis == Axis::Row {
                    Rect {
                        x: rect.x + offset,
                        y: rect.y,
                        w: size,
                        h: rect.h,
                    }
                } else {
                    Rect {
                        x: rect.x,
                        y: rect.y + offset,
                        w: rect.w,
                        h: size,
                    }
                };
                offset += size;
                let hidden =
                    collapsed || (main_size(child.size, split) == Size::Auto && size <= 0.);
                place(child, inner, env, out, Some(*axis), hidden, inside);
            }
        }
        Tree::Tabs { children } => {
            let visible: Vec<&Node> = children.iter().filter(|c| env.shows(&c.when)).collect();
            if visible.is_empty() {
                return;
            }
            let active = env
                .tabs
                .get(&node.id)
                .copied()
                .unwrap_or(0)
                .min(visible.len() - 1);
            let inner = Rect {
                x: rect.x,
                y: rect.y + TAB_BAR,
                w: rect.w,
                h: (rect.h - TAB_BAR).max(0.),
            };
            place(visible[active], inner, env, out, None, collapsed, inside);
        }
        Tree::Overlay {
            base,
            layer,
            anchor,
            width,
            height,
        } => {
            // Like the renderer, a base whose condition fails is not drawn under the layer.
            if env.shows(&base.when) {
                place(base, rect, env, out, None, collapsed, inside);
            }
            if !env.shows(&layer.when) {
                return;
            }
            let w = width.min((rect.w - 24.).max(0.));
            let h = height.min((rect.h - 24.).max(0.));
            let (x, y) = match anchor {
                Anchor::TopLeft => (rect.x + 12., rect.y + 12.),
                Anchor::TopRight => (rect.right() - w - 12., rect.y + 12.),
                Anchor::BottomLeft => (rect.x + 12., rect.bottom() - h - 12.),
                Anchor::BottomRight => (rect.right() - w - 12., rect.bottom() - h - 12.),
                Anchor::Center => (rect.x + (rect.w - w) / 2., rect.y + (rect.h - h) / 2.),
            };
            place(
                layer,
                Rect { x, y, w, h },
                env,
                out,
                None,
                collapsed,
                inside,
            );
        }
        Tree::Part { .. } | Tree::View { .. } | Tree::Slot { .. } => {
            // A leaf that runs past what its containers show is cut off, and a leaf beside it
            // that still shows in full is not.
            if !collapsed && (short(node, rect, env, along) || !within(rect, clip)) {
                flag(out, &node.id);
            }
            out.leaves.push(Placed { node, rect });
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use serde_json::Map;

    use super::*;

    const BARE: Chrome = Chrome {
        sidebar: false,
        header: true,
        rail: false,
    };

    fn node(id: &str, size: Option<Size>, tree: Tree) -> Node {
        Node {
            id: id.into(),
            title: None,
            size,
            min: None,
            max: None,
            when: When::default(),
            tree,
        }
    }

    fn view(id: &str, size: Option<Size>) -> Node {
        node(id, size, Tree::View { view: "v".into() })
    }

    fn part(id: &str, size: Option<Size>, part: Part) -> Node {
        node(
            id,
            size,
            Tree::Part {
                part,
                props: Map::new(),
            },
        )
    }

    fn split(id: &str, axis: Axis, size: Option<Size>, children: Vec<Node>) -> Node {
        node(id, size, Tree::Split { axis, children })
    }

    fn bounded(mut n: Node, min: Option<f32>, max: Option<f32>) -> Node {
        n.min = min;
        n.max = max;
        n
    }

    fn plan(chrome: Chrome, root: Node) -> Layout {
        Layout { chrome, root }
    }

    /// Solves with every `auto` leaf wanting no room, like a closed terminal, and no tab chosen.
    fn solve_at(layout: &Layout, width: f32, height: f32, sidebar_hidden: bool) -> Solved<'_> {
        solve_docked(layout, width, height, sidebar_hidden, 0.)
    }

    /// [`solve_at`] with `dock` points kept for a panel beside the page.
    fn solve_docked(
        layout: &Layout,
        width: f32,
        height: f32,
        sidebar_hidden: bool,
        dock: f32,
    ) -> Solved<'_> {
        let tabs = HashMap::new();
        let natural = |_: &Node, _: Axis| 0f32;
        let env = Env {
            width,
            height,
            sidebar_hidden,
            rail_entries: false,
            header: TITLE + 1.,
            banner: 0.,
            task: true,
            route: "thread",
            tabs: &tabs,
            natural: &natural,
        };
        solve_beside(layout, Class::of(width), &env, dock)
    }

    fn rect(solved: &Solved<'_>, id: &str) -> Rect {
        solved
            .rect_of(id)
            .unwrap_or_else(|| panic!("{id} is placed"))
    }

    #[test]
    fn the_sidebar_toggle_exists_only_where_the_chrome_has_a_sidebar() {
        assert!(
            !sidebar_toggles(BARE, 1280.),
            "no sidebar chrome means no toggle, however wide"
        );
        let bare = plan(BARE, part("/c", None, Part::Conversation));
        for hidden in [false, true] {
            let solved = solve_at(&bare, 1280., 900., hidden);
            assert_eq!(solved.sidebar, None);
            assert_eq!(
                (solved.header.x, solved.body.x, solved.body.w),
                (0., 0., 1280.)
            );
        }
        let chrome = Chrome::default();
        assert!(sidebar_toggles(chrome, SIDEBAR_MIN));
        assert!(
            !sidebar_toggles(chrome, SIDEBAR_MIN - 1.),
            "too narrow for a sidebar"
        );
        let coding = plan(chrome, part("/c", None, Part::Conversation));
        let shown = solve_at(&coding, 1280., 900., false);
        assert_eq!(
            shown.sidebar,
            Some(Rect {
                x: 0.,
                y: 0.,
                w: SIDEBAR,
                h: 900.
            })
        );
        assert_eq!(solve_at(&coding, 1280., 900., true).sidebar, None);
        assert!(
            sidebar_toggles(chrome, 1280.) && !shows_sidebar(chrome, 1280., true),
            "Show sidebar brings it back"
        );
    }

    #[test]
    fn a_docked_panel_narrows_the_page_and_changes_nothing_else_about_the_layout() {
        // The view shows only from a 1200-wide window. The window is 1280 wide, whatever the
        // panel takes, so the view and the sidebar stay.
        let mut notes = view("/v", Some(Size::Px(360.)));
        notes.when.min_width = Some(1200.);
        let layout = plan(
            Chrome::default(),
            split(
                "/",
                Axis::Row,
                None,
                vec![part("/c", None, Part::Conversation), notes],
            ),
        );
        let alone = solve_at(&layout, 1280., 900., false);
        assert_eq!((alone.header.w, alone.body.w), (1044., 1044.));
        let beside = solve_docked(&layout, 1280., 900., false, 355.);
        assert_eq!((beside.class, beside.sidebar), (alone.class, alone.sidebar));
        assert_eq!((beside.header.w, beside.body.w), (689., 689.));
        assert_eq!(beside.body.right() + 355., 1280.);
        assert_eq!((rect(&beside, "/c").w, rect(&beside, "/v").w), (329., 360.));
        assert!(beside.overflow.is_empty(), "{:?}", beside.overflow);
        // 100 points more leave the conversation less than it needs, and the solver says so.
        let tight = solve_docked(&layout, 1280., 900., false, 455.);
        assert_eq!(tight.overflow, ["/c"]);
    }

    #[test]
    fn fr_shares_redistribute_what_min_and_max_clamp_like_flex_layout() {
        // A max gives its surplus to the other share, so 300 and 744 fill the 1044 body.
        let layout = plan(
            Chrome::default(),
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    bounded(view("/a", None), None, Some(300.)),
                    part("/c", None, Part::Conversation),
                ],
            ),
        );
        let solved = solve_at(&layout, 1280., 900., false);
        assert_eq!(solved.body.w, 1044.);
        assert_eq!((rect(&solved, "/a").w, rect(&solved, "/c").w), (300., 744.));
        assert_eq!(rect(&solved, "/c").x, SIDEBAR + 300.);
        assert!(solved.overflow.is_empty(), "{:?}", solved.overflow);
        // A min takes its deficit from the other share, which is then too narrow for its part.
        let layout = plan(
            Chrome::default(),
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    bounded(view("/a", None), Some(460.), None),
                    part("/c", None, Part::Conversation),
                ],
            ),
        );
        let solved = solve_at(&layout, 720., 900., false);
        assert_eq!((rect(&solved, "/a").w, rect(&solved, "/c").w), (460., 260.));
        assert_eq!(
            rect(&solved, "/c").right(),
            720.,
            "the shares fill the row and no more"
        );
        assert_eq!(solved.overflow, ["/c"]);
        // A max and a min in one row freeze in turn.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    bounded(view("/a", None), None, Some(100.)),
                    bounded(view("/b", None), Some(500.), None),
                    view("/c", None),
                ],
            ),
        );
        let solved = solve_at(&layout, 1000., 700., false);
        let widths: Vec<f32> = ["/a", "/b", "/c"]
            .iter()
            .map(|id| rect(&solved, id).w)
            .collect();
        assert_eq!(widths, [100f32, 500., 400.]);
        assert!(solved.overflow.is_empty(), "{:?}", solved.overflow);
        // Weights that sum below one take only that part of the room.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![view("/half", Some(Size::Fr(0.5)))],
            ),
        );
        assert_eq!(
            rect(&solve_at(&layout, 1000., 700., false), "/half").w,
            500.
        );
        // When fixed children fill the row, a share keeps only its min and runs past the end.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    view("/fixed", Some(Size::Px(900.))),
                    bounded(view("/least", None), Some(200.), None),
                ],
            ),
        );
        let solved = solve_at(&layout, 1000., 700., false);
        assert_eq!(rect(&solved, "/least").w, 200.);
        assert_eq!(solved.overflow, ["/least"]);
        // As in flex layout, a min wins over a smaller max.
        assert_eq!(
            bound(&bounded(view("/x", None), Some(400.), Some(300.)), 500.),
            400.
        );
    }

    #[test]
    fn a_view_max_width_lowers_the_view_floor_but_never_a_parts() {
        // A max width does not excuse a native part, which keeps its own width.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    bounded(part("/c", None, Part::Conversation), None, Some(100.)),
                    view("/fill", None),
                ],
            ),
        );
        let solved = solve_at(&layout, 1000., 700., false);
        assert_eq!(
            (rect(&solved, "/c").w, rect(&solved, "/fill").w),
            (100., 900.)
        );
        assert_eq!(solved.overflow, ["/c"]);
        // A strip built for 100 still overflows when squeezed below that.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    view("/wide", Some(Size::Px(940.))),
                    bounded(view("/strip", None), None, Some(100.)),
                ],
            ),
        );
        let solved = solve_at(&layout, 1000., 700., false);
        assert_eq!(rect(&solved, "/strip").w, 60.);
        assert_eq!(solved.overflow, ["/strip"]);
        // In a column a max is a height, so it leaves the view's width floor alone.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    view("/wide", Some(Size::Px(920.))),
                    split(
                        "/side",
                        Axis::Column,
                        None,
                        vec![bounded(view("/low", None), None, Some(100.))],
                    ),
                ],
            ),
        );
        let solved = solve_at(&layout, 1000., 700., false);
        let low = rect(&solved, "/low");
        assert_eq!((low.w, low.h), (80., 100.));
        assert_eq!(solved.overflow, ["/low"]);
    }

    #[test]
    fn a_min_bounds_the_axis_of_the_split_that_sized_it() {
        // In a column a min is a height, so a 390-wide window is no overflow for a 400 min.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Column,
                None,
                vec![
                    bounded(view("/tall", None), Some(400.), None),
                    part("/c", None, Part::Conversation),
                ],
            ),
        );
        let solved = solve_at(&layout, 390., 544., false);
        let tall = rect(&solved, "/tall");
        assert_eq!((tall.w, tall.h), (390., 400.));
        assert_eq!(rect(&solved, "/c").h, 544. - TITLE - 1. - 400.);
        assert!(solved.overflow.is_empty(), "{:?}", solved.overflow);
        // A column 80 wide is too narrow for a view, whatever height its min asks for. In a
        // row the same min is a width, so 80 is enough there.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    view("/wide", Some(Size::Px(840.))),
                    split(
                        "/side",
                        Axis::Column,
                        None,
                        vec![bounded(view("/thin", None), Some(40.), None)],
                    ),
                    bounded(view("/row", None), Some(40.), None),
                ],
            ),
        );
        let solved = solve_at(&layout, 1000., 700., false);
        assert_eq!(
            (rect(&solved, "/thin").w, rect(&solved, "/row").w),
            (80., 80.)
        );
        assert_eq!(solved.overflow, ["/thin"]);
    }

    #[test]
    fn a_leaf_squeezed_to_nothing_or_cut_off_overflows() {
        // Two fixed views take more than the row, so the share gets nothing and the second
        // fixed view runs past the end. Both a part and a view report it.
        for last in [part("/c", None, Part::Conversation), view("/c", None)] {
            let layout = plan(
                BARE,
                split(
                    "/",
                    Axis::Row,
                    None,
                    vec![
                        view("/a", Some(Size::Px(400.))),
                        view("/b", Some(Size::Px(360.))),
                        last,
                    ],
                ),
            );
            let solved = solve_at(&layout, 720., 900., false);
            assert_eq!(rect(&solved, "/c").w, 0.);
            assert_eq!(solved.overflow, ["/b", "/c"]);
        }
        // A column share left with no height overflows, and so does the view past the end.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Column,
                None,
                vec![view("/tall", Some(Size::Px(600.))), view("/rest", None)],
            ),
        );
        let solved = solve_at(&layout, 390., 544., false);
        assert_eq!(rect(&solved, "/rest").h, 0.);
        assert_eq!(solved.overflow, ["/tall", "/rest"]);
    }

    #[test]
    fn only_the_leaves_that_run_past_the_clip_are_cut_off() {
        // A 400 row after a 400 view in a 720 window runs past the end. Its first view sits at
        // 400–600 and shows in full. Only the second, at 600–800, is cut off.
        let nested = |axis: Axis, first: f32| {
            plan(
                BARE,
                split(
                    "/",
                    axis,
                    None,
                    vec![
                        view("/a", Some(Size::Px(first))),
                        split(
                            "/r",
                            axis,
                            Some(Size::Px(400.)),
                            vec![
                                view("/x", Some(Size::Px(200.))),
                                view("/y", Some(Size::Px(200.))),
                            ],
                        ),
                    ],
                ),
            )
        };
        let layout = nested(Axis::Row, 400.);
        let solved = solve_at(&layout, 720., 900., false);
        assert_eq!(
            (rect(&solved, "/x").x, rect(&solved, "/x").right()),
            (400., 600.)
        );
        assert_eq!(
            (rect(&solved, "/y").x, rect(&solved, "/y").right()),
            (600., 800.)
        );
        assert_eq!(solved.overflow, ["/y"]);
        // The same holds down a column. The body is 499 high at 390×544, so a 200 view and a
        // 400 column run past it. The column's first view ends 445 down and shows in full.
        let layout = nested(Axis::Column, 200.);
        let solved = solve_at(&layout, 390., 544., false);
        assert_eq!((solved.body.y, solved.body.h), (45., 499.));
        assert_eq!(
            (rect(&solved, "/x").bottom(), rect(&solved, "/y").bottom()),
            (445., 645.)
        );
        assert_eq!(solved.overflow, ["/y"]);
        let solved = solve_at(&layout, 390., 900., false);
        assert!(
            solved.overflow.is_empty(),
            "900 high shows all of it: {:?}",
            solved.overflow
        );
        // Views stacked in a column share its left and right edges, so when the column runs
        // past the end of its row every one of them is cut off.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    view("/a", Some(Size::Px(600.))),
                    split(
                        "/side",
                        Axis::Column,
                        Some(Size::Px(300.)),
                        vec![view("/top", None), view("/bottom", None)],
                    ),
                ],
            ),
        );
        let solved = solve_at(&layout, 1000., 700., false);
        assert!(
            solved.overflow.is_empty(),
            "600 + 300 fits 1000: {:?}",
            solved.overflow
        );
        let solved = solve_at(&layout, 720., 700., false);
        assert_eq!(
            solved.overflow,
            ["/top", "/bottom"],
            "both run from 600 to 900 past 720"
        );
        // A closed terminal inside a container that runs past the end is hidden on purpose, so
        // only the view beside it is reported.
        let layout = plan(
            BARE,
            split(
                "/",
                Axis::Row,
                None,
                vec![
                    view("/a", Some(Size::Px(400.))),
                    split(
                        "/r",
                        Axis::Column,
                        Some(Size::Px(400.)),
                        vec![
                            view("/top", None),
                            part("/t", Some(Size::Auto), Part::Terminal),
                        ],
                    ),
                ],
            ),
        );
        let solved = solve_at(&layout, 720., 900., false);
        assert_eq!(rect(&solved, "/t").h, 0.);
        assert_eq!(solved.overflow, ["/top"]);
    }

    #[test]
    fn an_empty_clip_contains_nothing() {
        let clip = meet(
            Rect {
                x: 0.,
                y: 0.,
                w: 720.,
                h: 500.,
            },
            Rect {
                x: 800.,
                y: 0.,
                w: 200.,
                h: 500.,
            },
        );
        assert!(clip.w < 0., "{clip:?}");
        assert!(
            !within(
                Rect {
                    x: 800.,
                    y: 10.,
                    w: 0.,
                    h: 10.
                },
                clip
            ),
            "a point past the end is cut off"
        );
        let clip = meet(
            Rect {
                x: 0.,
                y: 0.,
                w: 720.,
                h: 500.,
            },
            Rect {
                x: 100.,
                y: 50.,
                w: 200.,
                h: 100.,
            },
        );
        assert_eq!(
            clip,
            Rect {
                x: 100.,
                y: 50.,
                w: 200.,
                h: 100.
            }
        );
        assert!(within(
            Rect {
                x: 100.,
                y: 50.,
                w: 200.,
                h: 100.
            },
            clip
        ));
        assert!(!within(
            Rect {
                x: 100.,
                y: 50.,
                w: 201.,
                h: 100.
            },
            clip
        ));
    }

    #[test]
    fn only_an_auto_node_that_wants_no_room_is_exempt_from_overflow() {
        // A closed terminal sized by its content, and everything inside an empty auto split,
        // have no room on purpose, in a row or a column.
        for axis in [Axis::Row, Axis::Column] {
            let layout = plan(
                BARE,
                split(
                    "/",
                    axis,
                    None,
                    vec![
                        part("/c", None, Part::Conversation),
                        part("/t", Some(Size::Auto), Part::Terminal),
                        split("/s", axis, Some(Size::Auto), vec![view("/inside", None)]),
                    ],
                ),
            );
            let solved = solve_at(&layout, 1000., 700., false);
            let terminal = rect(&solved, "/t");
            assert_eq!(
                if axis == Axis::Row {
                    terminal.w
                } else {
                    terminal.h
                },
                0.
            );
            assert!(
                solved.overflow.is_empty(),
                "{axis:?}: {:?}",
                solved.overflow
            );
        }
    }

    #[test]
    fn a_root_or_overlay_base_whose_condition_fails_is_not_placed() {
        let mut root = part("/c", None, Part::Conversation);
        root.when = When {
            min_width: Some(2000.),
            ..When::default()
        };
        assert!(
            solve_at(&plan(BARE, root), 1000., 700., false)
                .leaves
                .is_empty()
        );
        let mut base = part("/base", None, Part::Conversation);
        base.when = When {
            max_width: Some(500.),
            ..When::default()
        };
        let overlay = Tree::Overlay {
            base: Box::new(base),
            layer: Box::new(view("/layer", None)),
            anchor: Anchor::TopRight,
            width: 300.,
            height: 360.,
        };
        let layout = plan(BARE, node("/o", None, overlay));
        let solved = solve_at(&layout, 1000., 700., false);
        assert_eq!(solved.rect_of("/base"), None);
        assert!(solved.rect_of("/layer").is_some());
    }
}
