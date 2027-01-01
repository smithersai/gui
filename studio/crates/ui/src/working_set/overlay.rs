//! Personal overlays: slot customization, leaf swaps and float geometry. This is the layout half
//! of the Working Set.
//!
//! An overlay never edits a bundle. The page applies it after layout resolution, and an empty
//! overlay is the identity, so `studio.coding` keeps its golden rects. Safe Mode skips it. The
//! title row and the palette are never customizable. [`Overlay`] is durable and lives in
//! `working-set.json`. Resetting one slot or one class has its own method, and `Overlay::default()`
//! resets everything. [`Floating`] is ephemeral.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::surface::layout::{Class, Rect, Solved, Tree};
use crate::surface::slots::SlotName;

/// Room kept between a float and the edges of the body.
pub const FLOAT_MARGIN: f32 = 12.;
/// Floats open at once. Summoning one more hides the lowest.
pub const OPEN_FLOATS: usize = 6;

const ID_BYTES: usize = 128;
const SURFACES: usize = 64;
/// Ids in one slot's order, hidden set or pinned set.
const ENTRIES: usize = 64;
/// Swaps per Surface and class.
const SWAPS: usize = 16;
const FLOATS: usize = 32;
/// The smallest usable float, unless the body itself is smaller.
const FLOAT_MIN: (f32, f32) = (240., 160.);
const CLASSES: [Class; 3] = [Class::Compact, Class::Regular, Class::Wide];

/// Everything a person changed on top of Surface defaults. Durable.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Overlay {
    /// By Surface id.
    pub surfaces: BTreeMap<String, SurfaceOverlay>,
    /// By summonable id, such as `tray`, `list:notes` or a leaf's node id. Floats are the same
    /// entity on every Surface, so their geometry is not per Surface.
    pub floats: BTreeMap<String, PerClass<Option<Geometry>>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SurfaceOverlay {
    /// By slot name, such as `composer`.
    pub slots: BTreeMap<String, SlotChoices>,
    /// Pairs of leaf node ids, applied in order.
    pub swaps: PerClass<Vec<(String, String)>>,
}

impl SurfaceOverlay {
    pub fn is_empty(&self) -> bool {
        self.slots.values().all(SlotChoices::is_empty)
            && CLASSES.iter().all(|c| self.swaps.get(*c).is_empty())
    }
}

/// One value for each width class.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PerClass<T> {
    pub compact: T,
    pub regular: T,
    pub wide: T,
}

impl<T> PerClass<T> {
    pub fn get(&self, class: Class) -> &T {
        match class {
            Class::Compact => &self.compact,
            Class::Regular => &self.regular,
            Class::Wide => &self.wide,
        }
    }

    pub fn get_mut(&mut self, class: Class) -> &mut T {
        match class {
            Class::Compact => &mut self.compact,
            Class::Regular => &mut self.regular,
            Class::Wide => &mut self.wide,
        }
    }
}

/// Where a float sits, relative to the top left of the page body.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Geometry {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Geometry {
    fn usable(self) -> bool {
        [self.x, self.y, self.w, self.h]
            .iter()
            .all(|v| v.is_finite())
            && self.w > 0.
            && self.h > 0.
    }
}

/// One slot's personal choices. Ids are built-in names and entry ids, as `slots::merge` yields
/// them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SlotChoices {
    /// The arranged order. Empty keeps the Surface order.
    pub order: Vec<String>,
    /// Entries moved to the overflow menu.
    pub hidden: BTreeSet<String>,
    /// Entries that never overflow at narrow widths.
    pub pinned: BTreeSet<String>,
}

/// A slot as drawn. Every current id is in exactly one of `shown` and `overflow`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Arranged {
    pub shown: Vec<String>,
    /// Hidden entries and trailing ones that did not fit, reachable from the overflow menu.
    pub overflow: Vec<String>,
    /// Ids the person arranged that the Surface no longer offers. Draw them disabled with
    /// Remove, which is [`SlotChoices::forget`].
    pub orphans: Vec<String>,
}

impl SlotChoices {
    pub fn is_empty(&self) -> bool {
        self.order.is_empty() && self.hidden.is_empty() && self.pinned.is_empty()
    }

    /// Arranges the slot's current ids, given in Surface order. An entry the person never placed
    /// keeps its Surface neighbour. Hidden entries overflow. With `room`, trailing entries that
    /// are not pinned overflow too, and pinned entries always stay. Empty choices with no `room`
    /// are the identity.
    pub fn arrange(&self, ids: &[&str], room: Option<usize>) -> Arranged {
        let ordered = self.ordered(ids);
        let inline = |id: &str| !self.hidden.contains(id);
        let pins = ordered
            .iter()
            .filter(|&&i| inline(ids[i]) && self.pinned.contains(ids[i]))
            .count();
        let mut left = room.map_or(usize::MAX, |r| r.saturating_sub(pins));
        let mut out = Arranged::default();
        for i in ordered {
            let id = ids[i];
            let shown = match (inline(id), self.pinned.contains(id)) {
                (false, _) => false,
                (true, true) => true,
                (true, false) if left > 0 => {
                    left -= 1;
                    true
                }
                (true, false) => false,
            };
            if shown {
                out.shown.push(id.to_owned())
            } else {
                out.overflow.push(id.to_owned())
            }
        }
        out.orphans = self.orphans(ids);
        out
    }

    /// Moves an entry to the overflow menu or back. Hiding unpins it.
    pub fn set_hidden(&mut self, id: &str, hidden: bool) {
        if !hidden {
            self.hidden.remove(id);
        } else if valid(id) && (self.hidden.contains(id) || self.hidden.len() < ENTRIES) {
            self.pinned.remove(id);
            self.hidden.insert(id.to_owned());
        }
    }

    /// Keeps an entry inline at every width. Pinning unhides it.
    pub fn set_pinned(&mut self, id: &str, pinned: bool) {
        if !pinned {
            self.pinned.remove(id);
        } else if valid(id) && (self.pinned.contains(id) || self.pinned.len() < ENTRIES) {
            self.hidden.remove(id);
            self.pinned.insert(id.to_owned());
        }
    }

    /// Moves `id` to `index` in the current arrangement of `ids`, hidden entries included, and
    /// keeps that whole order. Orphans stay until removed. An order that matches the Surface
    /// again is forgotten.
    pub fn reorder(&mut self, ids: &[&str], id: &str, index: usize) {
        let mut order: Vec<&str> = self.ordered(ids).into_iter().map(|i| ids[i]).collect();
        let Some(from) = order.iter().position(|o| *o == id) else {
            return;
        };
        let moved = order.remove(from);
        order.insert(index.min(order.len()), moved);
        let orphans: Vec<String> = self
            .order
            .iter()
            .filter(|o| !ids.contains(&o.as_str()))
            .cloned()
            .collect();
        self.order = if order.iter().eq(ids.iter()) {
            Vec::new()
        } else {
            order.into_iter().map(str::to_owned).collect()
        };
        self.order.extend(orphans);
        self.sanitize();
    }

    /// Remove. It forgets every choice about `id`, which is how an orphan goes away.
    pub fn forget(&mut self, id: &str) {
        self.order.retain(|o| o != id);
        self.hidden.remove(id);
        self.pinned.remove(id);
    }

    /// Indices into `ids`: the person's order first, then each new id after its Surface
    /// neighbour. Repeated ids are all kept.
    fn ordered(&self, ids: &[&str]) -> Vec<usize> {
        let mut used = vec![false; ids.len()];
        let mut out = Vec::with_capacity(ids.len());
        for wanted in &self.order {
            for (i, id) in ids.iter().enumerate() {
                if !used[i] && *id == wanted.as_str() {
                    used[i] = true;
                    out.push(i);
                }
            }
        }
        for (i, done) in used.iter().enumerate() {
            if !done {
                let at = i
                    .checked_sub(1)
                    .and_then(|p| out.iter().position(|&o| o == p))
                    .map_or(0, |p| p + 1);
                out.insert(at, i);
            }
        }
        out
    }

    fn orphans(&self, ids: &[&str]) -> Vec<String> {
        let mut seen = BTreeSet::new();
        self.order
            .iter()
            .chain(&self.hidden)
            .chain(&self.pinned)
            .filter(|id| !ids.contains(&id.as_str()) && seen.insert(id.as_str()))
            .cloned()
            .collect()
    }

    fn sanitize(&mut self) {
        let mut seen = BTreeSet::new();
        self.order.retain(|id| valid(id) && seen.insert(id.clone()));
        self.order.truncate(ENTRIES);
        self.hidden.retain(|id| valid(id));
        while self.hidden.len() > ENTRIES {
            self.hidden.pop_last();
        }
        let hidden = &self.hidden;
        self.pinned.retain(|id| valid(id) && !hidden.contains(id));
        while self.pinned.len() > ENTRIES {
            self.pinned.pop_last();
        }
    }
}

/// The title row and the palette belong to Studio, so only the other slots take personal
/// choices.
pub fn customizable(slot: SlotName) -> bool {
    !matches!(slot, SlotName::Header | SlotName::Palette)
}

impl Overlay {
    /// Reads the overlay from `working-set.json`. Anything malformed loads as no overlay, and
    /// everything is bounded, so a damaged file can only cost the person's own choices.
    pub fn from_value(value: Value) -> Self {
        serde_json::from_value::<Self>(value)
            .map(Self::sanitized)
            .unwrap_or_default()
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    /// True when the person has no personal choices at all.
    pub fn is_empty(&self) -> bool {
        self.surfaces.values().all(SurfaceOverlay::is_empty)
            && self
                .floats
                .values()
                .all(|f| CLASSES.iter().all(|c| f.get(*c).is_none()))
    }

    /// See [`SlotChoices::arrange`]. A Surface or slot with no choices is the identity.
    pub fn arrange(
        &self,
        surface: &str,
        slot: SlotName,
        ids: &[&str],
        room: Option<usize>,
    ) -> Arranged {
        self.surfaces
            .get(surface)
            .and_then(|s| s.slots.get(slot.name()))
            .filter(|_| customizable(slot))
            .map_or_else(
                || SlotChoices::default().arrange(ids, room),
                |c| c.arrange(ids, room),
            )
    }

    /// Changes one slot of one Surface, for example with [`SlotChoices::set_hidden`]. The title
    /// row and the palette ignore this. The result is bounded whatever `change` does.
    pub fn customize(
        &mut self,
        surface: &str,
        slot: SlotName,
        change: impl FnOnce(&mut SlotChoices),
    ) {
        if !customizable(slot) {
            return;
        }
        let Some(entry) = self.surface_mut(surface) else {
            return;
        };
        let choices = entry.slots.entry(slot.name().to_owned()).or_default();
        change(choices);
        choices.sanitize();
        self.tidy();
    }

    pub fn reset_slot(&mut self, surface: &str, slot: SlotName) {
        if let Some(entry) = self.surfaces.get_mut(surface) {
            entry.slots.remove(slot.name());
        }
        self.tidy();
    }

    /// `s` and a label swap two leaves, by node id, for one Surface at one width class. Use the
    /// class the layout was solved for, which is `Solved::class`. Swapping the same pair again
    /// undoes it. Answers whether anything changed.
    pub fn swap(&mut self, surface: &str, class: Class, a: &str, b: &str) -> bool {
        if a == b || !valid(a) || !valid(b) {
            return false;
        }
        let Some(entry) = self.surface_mut(surface) else {
            return false;
        };
        let swaps = entry.swaps.get_mut(class);
        let undo = swaps
            .last()
            .is_some_and(|(x, y)| (x == a && y == b) || (x == b && y == a));
        let changed = if undo {
            swaps.pop();
            true
        } else if swaps.len() < SWAPS {
            swaps.push((a.to_owned(), b.to_owned()));
            true
        } else {
            false
        };
        self.tidy();
        changed
    }

    pub fn reset_swaps(&mut self, surface: &str, class: Class) {
        if let Some(entry) = self.surfaces.get_mut(surface) {
            entry.swaps.get_mut(class).clear();
        }
        self.tidy();
    }

    /// Applies the swaps of `solved.class` after the layout was solved. Each swap exchanges the
    /// rectangles of two drawn leaves and waits while either is not drawn or has no area, such
    /// as a hidden terminal sized by its content. So a swap never gives a visible part an empty
    /// rectangle, and the leaves always cover exactly the rectangles the Surface gave them.
    /// Moved leaves have their overflow checked again. Safe Mode does not call this.
    pub fn apply(&self, surface: &str, solved: &mut Solved<'_>) {
        let Some(swaps) = self
            .surfaces
            .get(surface)
            .map(|s| s.swaps.get(solved.class))
        else {
            return;
        };
        let width = solved.header.right();
        let mut moved = BTreeSet::new();
        for (a, b) in swaps {
            let (i, j) = (drawn(solved, a), drawn(solved, b));
            if let (Some(i), Some(j)) = (i, j)
                && i != j
            {
                let rect = solved.leaves[i].rect;
                solved.leaves[i].rect = solved.leaves[j].rect;
                solved.leaves[j].rect = rect;
                moved.insert(i);
                moved.insert(j);
            }
        }
        for i in moved {
            let Some(placed) = solved.leaves.get(i) else {
                continue;
            };
            let min = match &placed.node.tree {
                Tree::Part { part, .. } => part.min_width().min(width),
                _ => placed.node.min.unwrap_or(160.),
            };
            let id = &placed.node.id;
            solved.overflow.retain(|o| o != id);
            if placed.rect.w > 0. && placed.rect.w + 0.5 < min {
                solved.overflow.push(id.clone());
            }
        }
    }

    /// Where the float `id` draws at this class inside `body`. It is always on screen.
    pub fn float_rect(&self, id: &str, class: Class, body: Rect) -> Rect {
        let placed = self
            .floats
            .get(id)
            .and_then(|f| *f.get(class))
            .filter(|g| g.usable());
        let rect = match placed {
            Some(g) => Rect {
                x: body.x + g.x,
                y: body.y + g.y,
                w: g.w,
                h: g.h,
            },
            None => default_float(class, body),
        };
        clamp(rect, body)
    }

    /// Keeps where the person moved or resized a float at this class, clamped to `body`.
    pub fn place_float(&mut self, id: &str, class: Class, rect: Rect, body: Rect) {
        if !valid(id) || (!self.floats.contains_key(id) && self.floats.len() >= FLOATS) {
            return;
        }
        let body = sane(body);
        let r = clamp(rect, body);
        let geometry = Geometry {
            x: r.x - body.x,
            y: r.y - body.y,
            w: r.w,
            h: r.h,
        };
        *self.floats.entry(id.to_owned()).or_default().get_mut(class) =
            geometry.usable().then_some(geometry);
        self.tidy();
    }

    fn surface_mut(&mut self, surface: &str) -> Option<&mut SurfaceOverlay> {
        if !valid(surface)
            || (!self.surfaces.contains_key(surface) && self.surfaces.len() >= SURFACES)
        {
            return None;
        }
        Some(self.surfaces.entry(surface.to_owned()).or_default())
    }

    fn sanitized(mut self) -> Self {
        let mut surfaces = BTreeMap::new();
        for (id, mut surface) in std::mem::take(&mut self.surfaces) {
            if !valid(&id) || surfaces.len() >= SURFACES {
                continue;
            }
            surface
                .slots
                .retain(|name, _| SlotName::parse(name).is_some_and(customizable));
            for choices in surface.slots.values_mut() {
                choices.sanitize();
            }
            surface.slots.retain(|_, choices| !choices.is_empty());
            for class in CLASSES {
                let swaps = surface.swaps.get_mut(class);
                swaps.retain(|(a, b)| a != b && valid(a) && valid(b));
                swaps.truncate(SWAPS);
            }
            // A Surface left with no choices takes no room, so damaged entries cannot crowd out
            // real ones before the cap.
            if !surface.is_empty() {
                surfaces.insert(id, surface);
            }
        }
        self.surfaces = surfaces;
        self.floats.retain(|id, _| valid(id));
        while self.floats.len() > FLOATS {
            self.floats.pop_last();
        }
        for float in self.floats.values_mut() {
            for class in CLASSES {
                let geometry = float.get_mut(class);
                if geometry.is_some_and(|g| !g.usable()) {
                    *geometry = None;
                }
            }
        }
        self.tidy();
        self
    }

    /// Drops empty entries, so an overlay with no choices left is empty again.
    fn tidy(&mut self) {
        for surface in self.surfaces.values_mut() {
            surface.slots.retain(|_, c| !c.is_empty());
        }
        self.surfaces.retain(|_, s| !s.is_empty());
        self.floats
            .retain(|_, f| CLASSES.iter().any(|c| f.get(*c).is_some()));
    }
}

/// The index of a leaf that is drawn with some area. A leaf the layout keeps at zero width or
/// height, or at a size that is not a number, does not count.
fn drawn(solved: &Solved<'_>, id: &str) -> Option<usize> {
    solved
        .leaves
        .iter()
        .position(|p| p.node.id == id && p.rect.w > 0. && p.rect.h > 0.)
}

/// Where a float opens before the person places it. It takes most of a compact body, and
/// otherwise it is a panel at the bottom right like the layout's own overlay layer.
fn default_float(class: Class, body: Rect) -> Rect {
    let (w, h) = match class {
        Class::Compact => (body.w, body.h * 0.6),
        Class::Regular => (420., 480.),
        Class::Wide => (480., 560.),
    };
    Rect {
        x: body.right() - w - FLOAT_MARGIN,
        y: body.bottom() - h - FLOAT_MARGIN,
        w,
        h,
    }
}

/// Keeps a float inside `body` with [`FLOAT_MARGIN`] around it. It is never larger than the
/// body, and never smaller than a usable panel where the body allows. A value that is not finite
/// takes the smallest size or the top left.
pub fn clamp(rect: Rect, body: Rect) -> Rect {
    let body = sane(body);
    let room_w = (body.w - 2. * FLOAT_MARGIN).max(0.);
    let room_h = (body.h - 2. * FLOAT_MARGIN).max(0.);
    let w = bound(rect.w, FLOAT_MIN.0.min(room_w), room_w);
    let h = bound(rect.h, FLOAT_MIN.1.min(room_h), room_h);
    let (left, top) = (body.x + FLOAT_MARGIN, body.y + FLOAT_MARGIN);
    Rect {
        x: bound(rect.x, left, left + room_w - w),
        y: bound(rect.y, top, top + room_h - h),
        w,
        h,
    }
}

fn sane(r: Rect) -> Rect {
    let finite = |v: f32| if v.is_finite() { v } else { 0. };
    Rect {
        x: finite(r.x),
        y: finite(r.y),
        w: finite(r.w).max(0.),
        h: finite(r.h).max(0.),
    }
}

/// `v` within `lo..=hi` without the panics of `f32::clamp`.
fn bound(v: f32, lo: f32, hi: f32) -> f32 {
    if v.is_finite() { v.max(lo).min(hi) } else { lo }
}

fn valid(id: &str) -> bool {
    !id.is_empty() && id.len() <= ID_BYTES && !id.chars().any(char::is_control)
}

/// How a summon went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Summoned {
    Opened,
    /// It was already open, so it came to the top and took focus instead of opening twice.
    Raised,
}

/// Which floats are open, the topmost last, and where focus returns from each. Ephemeral. The
/// page keeps one entity per float and only re-parents it, so hiding never loses its state.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Floating {
    open: Vec<(String, Option<String>)>,
}

impl Floating {
    /// ⌥⌘F opens `id` on top, or raises the open one. `from` is where focus returns on Esc. A
    /// raised float keeps the place it first came from.
    pub fn summon(&mut self, id: &str, from: Option<String>) -> Summoned {
        if let Some(i) = self.open.iter().position(|(o, _)| o == id) {
            self.open[i..].rotate_left(1);
            return Summoned::Raised;
        }
        if self.open.len() >= OPEN_FLOATS {
            self.open.remove(0);
        }
        self.open.push((id.to_owned(), from));
        Summoned::Opened
    }

    /// Hides a float and answers where focus returns, if anywhere.
    pub fn hide(&mut self, id: &str) -> Option<String> {
        let i = self.open.iter().position(|(o, _)| o == id)?;
        self.open.remove(i).1
    }

    /// Esc in a float hides the topmost and answers its id and where focus returns.
    pub fn escape(&mut self) -> Option<(String, Option<String>)> {
        self.open.pop()
    }

    /// Open floats, the lowest first.
    pub fn open(&self) -> impl Iterator<Item = &str> {
        self.open.iter().map(|(id, _)| id.as_str())
    }

    pub fn is_open(&self, id: &str) -> bool {
        self.open.iter().any(|(o, _)| o == id)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use serde_json::{Map, json};

    use super::*;
    use crate::surface::layout::{self, Axis, Chrome, Env, Layout, Node, Part, Size, TITLE, When};
    use crate::surface::{Bundle, CODING};

    type Frame = (Vec<(String, Rect)>, Vec<String>);

    fn solve(
        plan: &Layout,
        class: Class,
        width: f32,
        height: f32,
        overlay: Option<&Overlay>,
        surface: &str,
    ) -> Frame {
        solve_with(plan, class, width, height, overlay, surface, 0.38)
    }

    /// `terminal` is the share of the height an auto-sized terminal wants. Zero hides it.
    fn solve_with(
        plan: &Layout,
        class: Class,
        width: f32,
        height: f32,
        overlay: Option<&Overlay>,
        surface: &str,
        terminal: f32,
    ) -> Frame {
        let tabs = HashMap::new();
        let natural = move |node: &Node, axis: Axis| match &node.tree {
            Tree::Part {
                part: Part::Terminal,
                ..
            } if axis == Axis::Column => height * terminal,
            _ => 0.,
        };
        let env = Env {
            width,
            height,
            sidebar_hidden: false,
            rail_entries: false,
            header: TITLE + 1.,
            banner: 0.,
            task: true,
            route: "thread",
            tabs: &tabs,
            natural: &natural,
        };
        let mut solved = layout::solve(plan, class, &env);
        if let Some(overlay) = overlay {
            overlay.apply(surface, &mut solved);
        }
        (
            solved
                .leaves
                .iter()
                .map(|p| (p.node.id.clone(), p.rect))
                .collect(),
            solved.overflow.clone(),
        )
    }

    fn frame(bundle: &Bundle, width: f32, height: f32, overlay: Option<&Overlay>) -> Frame {
        let (plan, class) = bundle.manifest.layouts.pick(Class::of(width)).unwrap();
        solve(plan, class, width, height, overlay, CODING)
    }

    fn leaf_id(bundle: &Bundle, class: Class, part: Part) -> String {
        let (plan, _) = bundle.manifest.layouts.pick(class).unwrap();
        let mut found = String::new();
        plan.root.walk(&mut |n| {
            if matches!(&n.tree, Tree::Part { part: p, .. } if *p == part) {
                found = n.id.clone();
            }
        });
        found
    }

    fn rect(leaves: &[(String, Rect)], id: &str) -> Rect {
        leaves.iter().find(|(i, _)| i == id).unwrap().1
    }

    fn node(id: &str, size: f32, tree: Tree) -> Node {
        Node {
            id: id.into(),
            title: None,
            size: Some(Size::Px(size)),
            min: None,
            max: None,
            when: When::default(),
            tree,
        }
    }

    fn inside(r: Rect, body: Rect) -> bool {
        let e = 0.01;
        r.w > 0.
            && r.h > 0.
            && r.x + e >= body.x + FLOAT_MARGIN
            && r.y + e >= body.y + FLOAT_MARGIN
            && r.right() <= body.right() - FLOAT_MARGIN + e
            && r.bottom() <= body.bottom() - FLOAT_MARGIN + e
    }

    #[test]
    fn an_empty_or_reset_overlay_keeps_studio_coding_rects_exactly() {
        let coding = crate::surface::coding();
        let mut reset = Overlay::default();
        for class in CLASSES {
            let (a, b) = (
                leaf_id(&coding, class, Part::Conversation),
                leaf_id(&coding, class, Part::Terminal),
            );
            assert!(reset.swap(CODING, class, &a, &b));
            reset.customize(CODING, SlotName::Composer, |c| c.set_hidden("mic", true));
            reset.reset_swaps(CODING, class);
        }
        reset.reset_slot(CODING, SlotName::Composer);
        assert!(reset.is_empty());
        assert_eq!(
            Overlay::from_value(Overlay::default().to_value()),
            Overlay::default()
        );
        for width in [390., 720., 1280.] {
            for height in [544., 900.] {
                let golden = frame(&coding, width, height, None);
                assert!(!golden.0.is_empty());
                assert_eq!(
                    frame(&coding, width, height, Some(&Overlay::default())),
                    golden,
                    "empty at {width}×{height}"
                );
                assert_eq!(
                    frame(&coding, width, height, Some(&reset)),
                    golden,
                    "reset at {width}×{height}"
                );
            }
        }
        let ids = ["mic", "speaker", "chatgpt"];
        assert_eq!(
            reset.arrange(CODING, SlotName::Composer, &ids, None).shown,
            ids
        );
    }

    #[test]
    fn a_swap_persists_for_its_width_class_only() {
        let coding = crate::surface::coding();
        let conversation = leaf_id(&coding, Class::Wide, Part::Conversation);
        let terminal = leaf_id(&coding, Class::Wide, Part::Terminal);
        let mut overlay = Overlay::default();
        assert!(overlay.swap(CODING, Class::Wide, &conversation, &terminal));
        let restarted = Overlay::from_value(overlay.to_value());
        assert_eq!(restarted, overlay, "the swap survives a restart");
        let golden = frame(&coding, 1280., 900., None);
        let swapped = frame(&coding, 1280., 900., Some(&restarted));
        assert_eq!(rect(&swapped.0, &conversation), rect(&golden.0, &terminal));
        assert_eq!(rect(&swapped.0, &terminal), rect(&golden.0, &conversation));
        for (width, height) in [(720., 900.), (390., 544.)] {
            assert_eq!(
                frame(&coding, width, height, Some(&restarted)),
                frame(&coding, width, height, None),
                "{width} is another class"
            );
        }
        assert!(
            overlay.swap(CODING, Class::Wide, &terminal, &conversation),
            "the same pair again undoes it"
        );
        assert!(overlay.is_empty());
        let mut reset = restarted;
        reset.reset_swaps(CODING, Class::Wide);
        assert!(reset.is_empty());
        assert_eq!(
            frame(&coding, 1280., 900., Some(&reset)),
            golden,
            "reset restores the golden rects"
        );
    }

    #[test]
    fn swaps_wait_for_leaves_that_are_not_drawn_and_recheck_overflow() {
        let mut gone = node(
            "/gone",
            100.,
            Tree::View {
                view: "gone".into(),
            },
        );
        gone.when = When {
            max_width: Some(500.),
            ..When::default()
        };
        let children = vec![
            node(
                "/editor",
                500.,
                Tree::Part {
                    part: Part::Editor,
                    props: Map::new(),
                },
            ),
            node("/view", 200., Tree::View { view: "v".into() }),
            node(
                "/slot",
                300.,
                Tree::Slot {
                    slot: SlotName::Beside,
                },
            ),
            gone,
        ];
        let plan = Layout {
            chrome: Chrome {
                sidebar: false,
                header: true,
                rail: false,
            },
            root: Node {
                size: None,
                ..node(
                    "/root",
                    0.,
                    Tree::Split {
                        axis: Axis::Row,
                        children,
                    },
                )
            },
        };
        let mut overlay = Overlay::default();
        assert!(overlay.swap("mine", Class::Regular, "/editor", "/view"));
        assert!(overlay.swap("mine", Class::Regular, "/slot", "/gone"));
        assert!(!overlay.swap("mine", Class::Regular, "/slot", "/slot"));
        let golden = solve(&plan, Class::Regular, 1000., 700., None, "mine");
        assert!(golden.1.is_empty());
        let (leaves, overflow) = solve(&plan, Class::Regular, 1000., 700., Some(&overlay), "mine");
        assert_eq!(rect(&leaves, "/editor"), rect(&golden.0, "/view"));
        assert_eq!(rect(&leaves, "/view"), rect(&golden.0, "/editor"));
        assert_eq!(
            rect(&leaves, "/slot"),
            rect(&golden.0, "/slot"),
            "/gone is not drawn, so that swap waits"
        );
        assert_eq!(
            overflow,
            ["/editor"],
            "the editor is narrower than its minimum now"
        );
        assert_eq!(
            solve(&plan, Class::Regular, 1000., 700., Some(&overlay), "other"),
            golden,
            "swaps belong to one Surface"
        );
        for i in 0..SWAPS + 4 {
            overlay.swap("mine", Class::Wide, &format!("/a{i}"), "/b");
        }
        assert_eq!(overlay.surfaces["mine"].swaps.wide.len(), SWAPS);
    }

    #[test]
    fn slot_choices_persist_overflow_when_narrow_and_reset_to_parity() {
        let ids = ["mic", "speaker", "tray", "rules", "chatgpt"];
        let mut overlay = Overlay::default();
        overlay.customize(CODING, SlotName::Composer, |c| {
            c.set_hidden("speaker", true)
        });
        overlay.customize(CODING, SlotName::Composer, |c| {
            c.reorder(&ids, "chatgpt", 0)
        });
        let restarted = Overlay::from_value(overlay.to_value());
        assert_eq!(restarted, overlay, "both choices survive a restart");
        let arranged = restarted.arrange(CODING, SlotName::Composer, &ids, None);
        assert_eq!(arranged.shown, ["chatgpt", "mic", "tray", "rules"]);
        assert_eq!(
            arranged.overflow,
            ["speaker"],
            "a hidden entry stays reachable from the overflow menu"
        );
        let narrow = restarted.arrange(CODING, SlotName::Composer, &ids, Some(2));
        assert_eq!(narrow.shown, ["chatgpt", "mic"]);
        assert_eq!(
            narrow.overflow,
            ["speaker", "tray", "rules"],
            "trailing entries overflow"
        );
        overlay.customize(CODING, SlotName::Composer, |c| c.set_pinned("rules", true));
        let pinned = overlay.arrange(CODING, SlotName::Composer, &ids, Some(2));
        assert_eq!(
            pinned.shown,
            ["chatgpt", "rules"],
            "a pinned entry never overflows"
        );
        assert_eq!(pinned.overflow, ["mic", "speaker", "tray"]);
        assert_eq!(
            overlay
                .arrange("other.surface", SlotName::Composer, &ids, None)
                .shown,
            ids,
            "choices belong to one Surface"
        );
        overlay.reset_slot(CODING, SlotName::Composer);
        assert!(overlay.is_empty());
        assert_eq!(
            overlay
                .arrange(CODING, SlotName::Composer, &ids, None)
                .shown,
            ids
        );
    }

    #[test]
    fn the_title_row_and_palette_cannot_be_customized() {
        let mut overlay = Overlay::default();
        overlay.customize(CODING, SlotName::Header, |c| c.set_hidden("models", true));
        overlay.customize(CODING, SlotName::Palette, |c| c.set_hidden("x", true));
        assert!(overlay.is_empty());
        let smuggled = Overlay::from_value(
            json!({"surfaces": {"studio.coding": {"slots": {"header": {"hidden": ["models"]}}}}}),
        );
        assert!(smuggled.is_empty());
        let ids = ["switcher", "models", "state"];
        assert_eq!(
            smuggled.arrange(CODING, SlotName::Header, &ids, None).shown,
            ids
        );
    }

    #[test]
    fn vanished_entries_stay_as_orphans_and_new_ones_keep_their_neighbour() {
        let mut choices = SlotChoices::default();
        choices.reorder(&["a", "deploy", "b", "c"], "c", 0);
        choices.set_pinned("deploy", true);
        let arranged = choices.arrange(&["zero", "a", "new", "b", "c"], None);
        assert_eq!(arranged.shown, ["zero", "c", "a", "new", "b"]);
        assert_eq!(arranged.orphans, ["deploy"], "drawn disabled with Remove");
        choices.reorder(&["a", "b", "c"], "a", 0);
        assert_eq!(
            choices.order,
            ["a", "c", "b", "deploy"],
            "a reorder keeps the orphan"
        );
        choices.forget("deploy");
        assert!(choices.arrange(&["a", "b", "c"], None).orphans.is_empty());
        choices.reorder(&["a", "b", "c"], "c", 2);
        assert!(choices.is_empty(), "the Surface order again is no choice");
        choices.set_hidden("x\u{1b}", true);
        choices.set_pinned("", true);
        assert!(
            choices.is_empty(),
            "ids with controls or no text are refused"
        );
    }

    #[test]
    fn floats_clamp_on_screen_at_every_class_and_persist_per_class() {
        let compact = Rect {
            x: 0.,
            y: 45.,
            w: 390.,
            h: 499.,
        };
        let regular = Rect {
            x: 0.,
            y: 45.,
            w: 720.,
            h: 499.,
        };
        let wide = Rect {
            x: 236.,
            y: 45.,
            w: 1044.,
            h: 855.,
        };
        let mut overlay = Overlay::default();
        let placed = Rect {
            x: 900.,
            y: 100.,
            w: 360.,
            h: 400.,
        };
        overlay.place_float("tray", Class::Wide, placed, wide);
        let restarted = Overlay::from_value(overlay.to_value());
        assert_eq!(restarted.float_rect("tray", Class::Wide, wide), placed);
        for (class, body) in [
            (Class::Compact, compact),
            (Class::Regular, regular),
            (Class::Wide, wide),
        ] {
            for id in ["tray", "list:notes"] {
                assert!(
                    inside(restarted.float_rect(id, class, body), body),
                    "{id} at {class:?}"
                );
            }
        }
        assert_eq!(
            restarted.float_rect("tray", Class::Compact, compact),
            restarted.float_rect("list:notes", Class::Compact, compact),
            "a wide placement leaves compact alone"
        );
        overlay.place_float(
            "tray",
            Class::Compact,
            Rect {
                x: 5000.,
                y: -300.,
                w: 2000.,
                h: f32::NAN,
            },
            compact,
        );
        let clamped = overlay.float_rect("tray", Class::Compact, compact);
        assert!(inside(clamped, compact));
        assert_eq!(
            (clamped.w, clamped.h),
            (390. - 2. * FLOAT_MARGIN, FLOAT_MIN.1)
        );
        assert!(
            inside(overlay.float_rect("tray", Class::Wide, compact), compact),
            "a wide placement in a small window stays on screen"
        );
        let tiny = Rect {
            x: 0.,
            y: 0.,
            w: 10.,
            h: f32::INFINITY,
        };
        let squeezed = clamp(
            Rect {
                x: 0.,
                y: 0.,
                w: 100.,
                h: 100.,
            },
            tiny,
        );
        assert_eq!(
            (squeezed.w, squeezed.h),
            (0., 0.),
            "no room draws nothing instead of spilling"
        );
    }

    #[test]
    fn summon_raises_the_open_float_and_escape_returns_focus() {
        let mut floating = Floating::default();
        assert_eq!(
            floating.summon("tray", Some("composer".into())),
            Summoned::Opened
        );
        assert_eq!(
            floating.summon("list:notes", Some("editor".into())),
            Summoned::Opened
        );
        assert_eq!(
            floating.summon("tray", Some("list:notes".into())),
            Summoned::Raised,
            "one instance only"
        );
        assert_eq!(floating.open().collect::<Vec<_>>(), ["list:notes", "tray"]);
        assert_eq!(
            floating.escape(),
            Some(("tray".into(), Some("composer".into()))),
            "a raised float keeps its first return"
        );
        assert!(!floating.is_open("tray"));
        assert_eq!(floating.hide("list:notes"), Some("editor".into()));
        assert_eq!(floating.escape(), None);
        for i in 0..OPEN_FLOATS + 3 {
            floating.summon(&format!("f{i}"), None);
        }
        assert_eq!(floating.open().count(), OPEN_FLOATS);
        assert!(!floating.is_open("f0"), "the lowest is hidden first");
    }

    #[test]
    fn malformed_or_oversized_overlays_load_bounded() {
        assert!(Overlay::from_value(json!("nonsense")).is_empty());
        assert!(
            Overlay::from_value(json!({"surfaces": {"x": {"swaps": {"wide": [["a"]]}}}}))
                .is_empty(),
            "a broken pair drops the whole overlay"
        );
        let long = "x".repeat(ID_BYTES + 1);
        let many: Vec<[String; 2]> = (0..40)
            .map(|i| [format!("l{i}"), format!("m{i}")])
            .collect();
        let value = json!({
            "surfaces": {
                "studio.coding": {
                    "slots": {
                        "composer": {"order": ["a", "a", "", long, "b\u{7}"], "hidden": ["a"], "pinned": ["a", "c"]},
                        "header": {"hidden": ["models"]},
                        "nope": {"hidden": ["x"]}
                    },
                    "swaps": {"wide": [["a", "a"], ["a", "b"]], "compact": many}
                },
                "": {"slots": {"rail": {"hidden": ["x"]}}}
            },
            "floats": {"tray": {"wide": {"x": 1.0, "y": 2.0, "w": -5.0, "h": 3.0}}},
            "unknown": true
        });
        let overlay = Overlay::from_value(value);
        assert_eq!(
            overlay.surfaces.keys().collect::<Vec<_>>(),
            ["studio.coding"]
        );
        let surface = &overlay.surfaces["studio.coding"];
        assert_eq!(surface.slots.keys().collect::<Vec<_>>(), ["composer"]);
        let composer = &surface.slots["composer"];
        assert_eq!(composer.order, ["a"]);
        assert_eq!(
            composer.pinned.iter().collect::<Vec<_>>(),
            ["c"],
            "hidden wins over pinned"
        );
        assert_eq!(surface.swaps.wide, [("a".to_owned(), "b".to_owned())]);
        assert_eq!(surface.swaps.compact.len(), SWAPS);
        assert!(
            overlay.floats.is_empty(),
            "a float with no width is dropped"
        );
    }

    #[test]
    fn a_saved_swap_waits_while_a_hidden_terminal_has_no_height() {
        let part = |id: &str, part: Part, size: Option<Size>| Node {
            size,
            ..node(
                id,
                0.,
                Tree::Part {
                    part,
                    props: Map::new(),
                },
            )
        };
        let children = vec![
            part("/editor", Part::Editor, None),
            part("/terminal", Part::Terminal, Some(Size::Auto)),
        ];
        let plan = Layout {
            chrome: Chrome {
                sidebar: false,
                header: true,
                rail: false,
            },
            root: Node {
                size: None,
                ..node(
                    "/root",
                    0.,
                    Tree::Split {
                        axis: Axis::Column,
                        children,
                    },
                )
            },
        };
        let mut saved = Overlay::default();
        assert!(saved.swap("mine", Class::Regular, "/editor", "/terminal"));
        let overlay = Overlay::from_value(saved.to_value());
        let shown = solve(&plan, Class::Regular, 1000., 700., None, "mine");
        let swapped = solve(&plan, Class::Regular, 1000., 700., Some(&overlay), "mine");
        assert_eq!(
            rect(&swapped.0, "/editor"),
            rect(&shown.0, "/terminal"),
            "both drawn, so the swap applies"
        );

        let hidden = solve_with(&plan, Class::Regular, 1000., 700., None, "mine", 0.);
        assert_eq!(
            rect(&hidden.0, "/terminal").h,
            0.,
            "the layout keeps the hidden terminal at no height"
        );
        let kept = solve_with(
            &plan,
            Class::Regular,
            1000.,
            700.,
            Some(&overlay),
            "mine",
            0.,
        );
        assert_eq!(kept, hidden, "the editor keeps its whole rectangle");
        assert!(rect(&kept.0, "/editor").h > 0.);
        assert_eq!(
            solve(&plan, Class::Regular, 1000., 700., Some(&overlay), "mine"),
            swapped,
            "showing the terminal again applies the swap"
        );
    }

    #[test]
    fn surfaces_left_empty_by_damage_do_not_count_toward_the_cap() {
        let mut surfaces = Map::new();
        for i in 0..SURFACES {
            let damaged = json!({"slots": {"nope": {"hidden": ["x"]}, "composer": {"order": [""]}}, "swaps": {"wide": [["p", "p"]]}});
            surfaces.insert(format!("a{i:02}"), damaged);
        }
        surfaces.insert(
            "z.real".into(),
            json!({"slots": {"composer": {"hidden": ["mic"]}}}),
        );
        let overlay = Overlay::from_value(json!({ "surfaces": surfaces }));
        assert_eq!(overlay.surfaces.keys().collect::<Vec<_>>(), ["z.real"]);
        assert_eq!(
            overlay
                .arrange("z.real", SlotName::Composer, &["mic", "tray"], None)
                .overflow,
            ["mic"]
        );
    }
}
