//! The lines of text in a `scroll`. A view may hold thousands of them and a window shows a few, so
//! a block of lines lays out as one element and builds only the lines in sight.
//!
//! The block is exactly as high as all of its lines would be. It measures each line once with the
//! text system and keeps the result until the words, the look, the font or the width change, so
//! the scroll bar, the end of the `scroll` and everything below the block stay where they belong,
//! also in the first frame after a change. A frame that changes no line measures and adds up
//! nothing.
//!
//! A screen reader reads the lines out of sight too. The block gives it one label for each line,
//! in their order and each in its own place, whether the line is built or not. A line that is
//! built only draws, so nothing is read twice.

use std::cell::{Cell, RefCell};
#[cfg(all(test, debug_assertions))]
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;

use gpui::accesskit::{Node, Rect, Role};
use gpui::{
    AnyElement, App, AvailableSpace, Bounds, Div, Element, ElementId, Font, FontWeight,
    GlobalElementId, InspectorElementId, LayoutId, Pixels, SharedString, Size, Stateful, Style,
    TextRun, Window, div, point, prelude::*, px, rgb, size,
};

use super::ir::{TextSize, Tone};
use super::render::{id_of, tone_color};
use crate::controls::{INK, words};

/// The space between two children of a `scroll`.
pub(super) const GAP: f32 = 8.;

/// Lines this near to the visible part are built too, so a letter that reaches out of its line is
/// never missing at the edge.
const MARGIN: f32 = 32.;

/// How many widths a block remembers its lines in. One layout may ask about two, besides the one
/// that wraps nothing.
const WIDTHS: usize = 3;

const MONO: &str = "Geist Mono";

/// How a text element looks. [`line`] draws it and [`extent`] measures it, both from here.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Look {
    pub(super) tone: Tone,
    pub(super) size: TextSize,
    pub(super) mono: bool,
}

impl Look {
    /// The size of the letters and the height of one row of them.
    fn metrics(self) -> (Pixels, Pixels) {
        let (letters, row) = match self.size {
            TextSize::Small => (12., 17.),
            TextSize::Body => (14., 20.),
            TextSize::Title => (17., 24.),
            TextSize::Heading => (22., 30.),
        };
        (px(letters), px(row))
    }

    fn strong(self) -> bool {
        self.tone == Tone::Strong || matches!(self.size, TextSize::Title | TextSize::Heading)
    }

    /// The font of this text inside text of the font `around`.
    fn font(self, around: &Font) -> Font {
        let mut font = around.clone();
        if self.strong() {
            font.weight = FontWeight::SEMIBOLD;
        }
        if self.mono {
            font.family = MONO.into();
        }
        font
    }
}

/// A text element without its words. It is the same inside a block of lines and anywhere else in
/// a view.
fn dressed(id: String, look: Look) -> Stateful<Div> {
    let (letters, row) = look.metrics();
    div()
        .debug_selector(|| id.clone())
        .id(id)
        .min_w_0()
        .text_size(letters)
        .line_height(row)
        .text_color(rgb(tone_color(look.tone)))
        .when(look.strong(), |s| s.font_weight(FontWeight::SEMIBOLD))
        .when(look.mono, |s| s.font_family(MONO))
}

/// A text element that stands on its own. A screen reader reads its words.
pub(super) fn line(id: String, text: impl Into<String>, look: Look) -> Stateful<Div> {
    dressed(id, look).child(words(text))
}

/// Text elements that follow each other in a `scroll`. One buffer holds the keys and the words of
/// all of them, so a frame allocates nothing for a single line.
#[derive(Default, PartialEq)]
pub(super) struct Block {
    buffer: String,
    lines: Vec<Line>,
}

/// One text element of a block. Its ranges are places in the buffer.
#[derive(PartialEq)]
struct Line {
    key: Range<usize>,
    /// `None` while its condition hides it. Its place keeps the space around it, like every
    /// hidden element.
    text: Option<Range<usize>>,
    look: Look,
}

impl Block {
    /// Adds the element `key`. It has no `text` while it is hidden.
    pub(super) fn push(&mut self, key: &str, text: Option<&str>, look: Look) {
        let key = self.keep(key);
        let text = text.map(|text| self.keep(text));
        self.lines.push(Line { key, text, look });
    }

    pub(super) fn is_empty(&self) -> bool {
        self.lines.is_empty()
    }

    fn keep(&mut self, part: &str) -> Range<usize> {
        let start = self.buffer.len();
        self.buffer.push_str(part);
        start..self.buffer.len()
    }

    fn key(&self, line: &Line) -> &str {
        &self.buffer[line.key.clone()]
    }

    fn text(&self, line: &Line) -> Option<&str> {
        line.text.clone().map(|text| &self.buffer[text])
    }
}

/// The element that draws a [`Block`].
pub(super) struct Lines {
    id: ElementId,
    view: String,
    block: Rc<Block>,
}

impl Lines {
    pub(super) fn new(view: &str, block: Block) -> Self {
        // The first key names the block, so it finds its measures again in the next frame.
        let first = block.lines.first().map_or("", |line| block.key(line));
        Self {
            id: id_of(&[view, first, "lines"]).into(),
            view: view.to_owned(),
            block: Rc::new(block),
        }
    }
}

/// What a block found out while the frame was laid out. The lines in sight are built once it knows
/// where it stands.
pub(super) struct Placed {
    extents: Rc<RefCell<Extents>>,
    /// The width that the layout last asked about.
    width: Rc<Cell<Option<Pixels>>>,
}

/// What a block shows in this frame.
pub(super) struct Shown {
    /// The lines in sight.
    drawn: Vec<AnyElement>,
    /// Where every line stands, for a screen reader.
    stack: Rc<Stack>,
    bounds: Bounds<Pixels>,
    scale: f32,
}

/// The measured lines of a block. They stay with the block from frame to frame.
#[derive(Default)]
pub(super) struct Extents {
    font: Option<Font>,
    /// The block as it was measured.
    block: Rc<Block>,
    lines: Vec<Option<Measured>>,
    /// The width of the widest line that shows, when nothing wraps it.
    widest: Pixels,
    /// The lines on top of each other, in the last widths that were asked about.
    stacks: Vec<Rc<Stack>>,
}

/// A line as it was measured. A hidden line keeps its measures for when it shows again.
struct Measured {
    text: SharedString,
    look: Look,
    /// Its extent when nothing wraps it.
    whole: Size<Pixels>,
    /// Its extent in the last two widths that wrapped it. One layout may ask about two widths.
    wrapped: [Option<(Pixels, Size<Pixels>)>; 2],
}

impl Measured {
    /// The extent of this line, wrapped to `width` if there is one.
    fn extent(&mut self, width: Option<Pixels>, font: &Font, window: &Window) -> Size<Pixels> {
        let Some(width) = width.filter(|width| self.whole.width > *width) else {
            return self.whole;
        };
        if let Some((_, found)) = self.wrapped.iter().flatten().find(|(at, _)| *at == width) {
            return *found;
        }
        let found = extent(&self.text, self.look, font, Some(width), window);
        self.wrapped = [Some((width, found)), self.wrapped[0]];
        found
    }
}

/// The lines of a block on top of each other.
struct Stack {
    /// The width that wraps them. `None` when it wraps none of them.
    width: Option<Pixels>,
    /// The extent of the whole block.
    size: Size<Pixels>,
    /// The top and the bottom of each line, from the top of the block. A hidden line has no height.
    places: Vec<Range<Pixels>>,
}

impl Stack {
    /// The lines that reach into `sight`, which counts from the top of the block.
    fn in_sight(&self, sight: &Range<Pixels>) -> Range<usize> {
        let first = self.places.partition_point(|one| one.end < sight.start);
        let end = self.places.partition_point(|one| one.start <= sight.end);
        first..end
    }
}

impl Extents {
    /// Measures the lines that are new or changed since the last frame.
    fn renew(&mut self, block: &Rc<Block>, font: &Font, window: &Window) {
        let same_font = self.font.as_ref() == Some(font);
        if same_font && self.block == *block {
            return;
        }
        if !same_font {
            self.font = Some(font.clone());
            self.lines.clear();
        }
        self.stacks.clear();
        self.widest = px(0.);
        self.lines.resize_with(block.lines.len(), || None);
        for (line, known) in block.lines.iter().zip(&mut self.lines) {
            let Some(text) = block.text(line) else {
                continue;
            };
            let kept = known.as_ref().and_then(|known| {
                let before: &str = &known.text;
                (known.look == line.look && before == text).then_some(known.whole)
            });
            let whole = kept.unwrap_or_else(|| {
                let text = SharedString::new(text);
                let whole = extent(&text, line.look, font, None, window);
                *known = Some(Measured {
                    text,
                    look: line.look,
                    whole,
                    wrapped: [None; 2],
                });
                whole
            });
            self.widest = self.widest.max(whole.width);
        }
        self.block = block.clone();
    }

    /// Where the lines stand when they wrap to `width`, if there is one.
    fn stack(&mut self, width: Option<Pixels>, window: &Window) -> Rc<Stack> {
        // Every width that wraps no line gives the same places.
        let width = width.filter(|width| *width < self.widest);
        if let Some(found) = self.stacks.iter().find(|stack| stack.width == width) {
            return found.clone();
        }
        let (mut wide, mut top) = (px(0.), px(0.));
        let mut places = Vec::with_capacity(self.block.lines.len());
        for (line, known) in self.block.lines.iter().zip(&mut self.lines) {
            let one = match (&line.text, known, &self.font) {
                (Some(_), Some(known), Some(font)) => known.extent(width, font, window),
                _ => Size::default(),
            };
            wide = wide.max(one.width);
            places.push(top..top + one.height);
            top += one.height + px(GAP);
        }
        let bottom = places.last().map_or(px(0.), |one| one.end);
        let stack = Rc::new(Stack {
            width,
            size: size(wide, bottom),
            places,
        });
        self.stacks.insert(0, stack.clone());
        self.stacks.truncate(WIDTHS);
        stack
    }
}

/// Measures a text as GPUI lays it out: without wrapping, or wrapped to `width`.
fn extent(
    text: &SharedString,
    look: Look,
    around: &Font,
    width: Option<Pixels>,
    window: &Window,
) -> Size<Pixels> {
    let (letters, row) = look.metrics();
    let run = TextRun {
        len: text.len(),
        font: look.font(around),
        color: rgb(INK).into(),
        ..Default::default()
    };
    let mut total: Size<Pixels> = Size::default();
    // Text that cannot be shaped takes no room, as in every other element.
    let shaped = window
        .text_system()
        .shape_text(text.clone(), letters, &[run], width, None);
    if let Ok(rows) = shaped {
        for one in rows.iter().map(|line| line.size(row)) {
            total.width = one.width.max(total.width);
            total.height += one.height;
        }
    }
    total
}

impl Element for Lines {
    type RequestLayoutState = Placed;
    type PrepaintState = Shown;

    fn id(&self) -> Option<ElementId> {
        Some(self.id.clone())
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    /// The block only carries its labels. Assistive technology passes over a generic container, so
    /// each line is read beside its neighbors in the view, as if it stood there on its own.
    fn a11y_role(&self) -> Option<Role> {
        Some(Role::GenericContainer)
    }

    /// GPUI asks only while something reads the window. Every line that shows has one label here,
    /// also the lines in sight, because a label of their own would come before all of these.
    fn a11y_synthetic_children(
        &mut self,
        shown: &mut Shown,
        builder: &mut gpui::A11ySubtreeBuilder,
    ) {
        let scaled = |at: Pixels| f64::from(f32::from(at) * shown.scale);
        let (left, right) = (scaled(shown.bounds.left()), scaled(shown.bounds.right()));
        let top = shown.bounds.top();
        for (line, place) in self.block.lines.iter().zip(&shown.stack.places) {
            let Some(text) = self.block.text(line) else {
                continue;
            };
            let mut node = Node::new(Role::Label);
            node.set_value(text);
            node.set_bounds(Rect {
                x0: left,
                y0: scaled(top + place.start),
                x1: right,
                y1: scaled(top + place.end),
            });
            // The key names the line in its view, so a reader stays on it while the `scroll` moves
            // and while words change.
            let id = builder.synthetic_node_id(self.block.key(line));
            #[cfg(all(test, debug_assertions))]
            Labels::keep(id, &node);
            let _ = builder.push_child(id, node);
        }
    }

    fn request_layout(
        &mut self,
        id: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        _: &mut App,
    ) -> (LayoutId, Placed) {
        let extents: Rc<RefCell<Extents>> = match id {
            Some(id) => window.with_element_state(id, |kept: Option<Rc<RefCell<Extents>>>, _| {
                let kept = kept.unwrap_or_default();
                (kept.clone(), kept)
            }),
            None => Rc::default(),
        };
        let font = window.text_style().font();
        extents.borrow_mut().renew(&self.block, &font, window);
        let asked = Rc::new(Cell::new(None));
        let layout = window.request_measured_layout(Style::default(), {
            let (extents, asked) = (extents.clone(), asked.clone());
            move |known, available, window, _| {
                let width = known.width.or(match available.width {
                    AvailableSpace::Definite(width) => Some(width),
                    _ => None,
                });
                if width.is_some() {
                    asked.set(width);
                }
                let total = extents.borrow_mut().stack(width, window).size;
                size(
                    known.width.unwrap_or(total.width.ceil()),
                    known.height.unwrap_or(total.height),
                )
            }
        });
        let placed = Placed {
            extents,
            width: asked,
        };
        (layout, placed)
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        placed: &mut Placed,
        window: &mut Window,
        cx: &mut App,
    ) -> Shown {
        // The layout may round the width it settled on. The lines wrap where it measured them.
        let width = placed
            .width
            .get()
            .filter(|w| (f32::from(*w) - f32::from(bounds.size.width)).abs() < 1.)
            .unwrap_or(bounds.size.width);
        let stack = placed.extents.borrow_mut().stack(Some(width), window);
        // Every panel around the block has already cut this to what it shows.
        let seen = window.content_mask().bounds;
        let top = bounds.top();
        let sight = seen.top() - px(MARGIN) - top..seen.bottom() + px(MARGIN) - top;
        let room = size(AvailableSpace::Definite(width), AvailableSpace::MinContent);
        let drawn = stack
            .in_sight(&sight)
            .filter_map(|at| {
                let line = &self.block.lines[at];
                // The words are only drawn. The block already says them.
                let text = SharedString::new(self.block.text(line)?);
                let id = id_of(&[self.view.as_str(), self.block.key(line), "text"]);
                let mut drawn = dressed(id, line.look)
                    .w(width)
                    .child(text)
                    .into_any_element();
                let place = point(bounds.left(), top + stack.places[at].start);
                drawn.prepaint_as_root(place, room, window, cx);
                Some(drawn)
            })
            .collect();
        Shown {
            drawn,
            stack,
            bounds,
            scale: window.scale_factor(),
        }
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Placed,
        shown: &mut Shown,
        window: &mut Window,
        cx: &mut App,
    ) {
        for line in &mut shown.drawn {
            line.paint(window, cx);
        }
    }
}

/// While this lives, a `scroll` makes no block: GPUI lays out and reads every child as an element
/// of its own. Tests compare the blocks with that.
#[cfg(all(test, debug_assertions))]
pub(crate) struct Whole(());

#[cfg(all(test, debug_assertions))]
thread_local! {
    static WHOLE: Cell<bool> = const { Cell::new(false) };
}

#[cfg(all(test, debug_assertions))]
impl Whole {
    pub(crate) fn start() -> Self {
        WHOLE.set(true);
        Self(())
    }

    pub(super) fn on() -> bool {
        WHOLE.get()
    }

    /// Keeps the places of the labels that blocks make, as long as the result lives.
    pub(crate) fn labels() -> Labels {
        LABELS.set(Some(HashMap::new()));
        Labels(())
    }

    /// The left, top, right and bottom of the label with the accessibility id `id`, in pixels of
    /// the screen, as a block made it last. `None` when no block made it since [`Whole::labels`].
    pub(crate) fn label(id: u64) -> Option<[f64; 4]> {
        LABELS.with_borrow(|kept| *kept.as_ref()?.get(&id)?)
    }
}

#[cfg(all(test, debug_assertions))]
impl Drop for Whole {
    fn drop(&mut self) {
        WHOLE.set(false);
    }
}

/// While this lives, each label of a block leaves its rectangle here on its way to GPUI, because
/// the tree that GPUI prints for tests has no rectangles. Nothing stays when it is dropped.
#[cfg(all(test, debug_assertions))]
pub(crate) struct Labels(());

/// The rectangle of each label by its accessibility id.
#[cfg(all(test, debug_assertions))]
type Places = HashMap<u64, Option<[f64; 4]>>;

#[cfg(all(test, debug_assertions))]
thread_local! {
    static LABELS: RefCell<Option<Places>> = const { RefCell::new(None) };
}

#[cfg(all(test, debug_assertions))]
impl Labels {
    /// Reads the rectangle back from the node itself. A label without one replaces an older one
    /// that had it.
    fn keep(id: gpui::accesskit::NodeId, node: &Node) {
        LABELS.with_borrow_mut(|kept| {
            if let Some(kept) = kept {
                let place = node.bounds().map(|at| [at.x0, at.y0, at.x1, at.y1]);
                kept.insert(id.0, place);
            }
        });
    }
}

#[cfg(all(test, debug_assertions))]
impl Drop for Labels {
    fn drop(&mut self) {
        LABELS.set(None);
    }
}
