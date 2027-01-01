//! One measured layout drives rendering, hit testing, movement and native
//! geometry. Logical cells retain their visual row and both advance edges.
//! This also represents the two possible caret positions at a soft wrap.

use std::ops::Range;

use gpui::{
    Bounds, Context, Pixels, Point, ScrollEvent, SharedString, TextAlign, TextRun, Window,
    WrappedLine, fill, font, point, px, rgb, rgba, size,
};
use unicode_segmentation::UnicodeSegmentation;

use super::{Composer, Mode};

const MAX_ROWS: usize = 6;

#[derive(Clone, Copy)]
pub(super) struct Target {
    pub byte: usize,
    pub upstream: bool,
}

impl Target {
    pub fn at(byte: usize) -> Self {
        Self {
            byte,
            upstream: false,
        }
    }
}

#[derive(Default)]
pub(super) struct Surface {
    pub bounds: Option<Bounds<Pixels>>,
    layout: Option<Layout>,
    preview: Option<Layout>,
    scroll: Pixels,
    pub reveal: bool,
    pub upstream: bool,
    pub goal_x: Option<Pixels>,
}

struct Paragraph {
    first_row: usize,
    line: WrappedLine,
}

/// A logical grapheme, a hard separator or the end-of-document sentinel.
struct Cell {
    byte: usize,
    row: usize,
    from: Pixels,
    to: Pixels,
    separator: bool,
}

struct Layout {
    width: Pixels,
    height: Pixels,
    paragraphs: Vec<Paragraph>,
    cells: Vec<Cell>,
    rows: Vec<Vec<usize>>,
}

struct Cluster {
    grapheme: usize,
    row: usize,
    left: Pixels,
    right: Pixels,
    rtl: bool,
}

impl Layout {
    fn measure(text: &str, width: Pixels, mode: Mode, window: &Window) -> Option<Self> {
        let mut layout = Self {
            width,
            height: mode.line_height(),
            paragraphs: Vec::new(),
            cells: Vec::new(),
            rows: Vec::new(),
        };

        // Keep the original byte positions of CRLF and other hard separators.
        // The text system only sees the contents of each paragraph.
        let mut start = 0;
        let breaks = text
            .match_indices(['\r', '\n', '\u{2028}', '\u{2029}'])
            .chain(std::iter::once((text.len(), "")));
        for (end, separator) in breaks {
            if end < start {
                continue;
            }
            let first_row = layout.rows.len();
            let part = &text[start..end];
            let mut final_row = first_row;
            let mut final_x = px(0.);

            if part.is_empty() {
                layout.rows.push(Vec::new());
            } else {
                let run = TextRun {
                    len: part.len(),
                    font: font("Geist"),
                    color: rgb(0x20211e).into(),
                    ..Default::default()
                };
                let mut shaped = window
                    .text_system()
                    .shape_text(
                        SharedString::new(part),
                        mode.font_size(),
                        &[run],
                        Some(width),
                        None,
                    )
                    .ok()?;
                let line = shaped.pop()?;
                let count = line.wrap_boundaries().len() + 1;
                layout.rows.resize_with(first_row + count, Vec::new);
                layout.add_cells(part, start, first_row, &line);
                if let Some(last) = layout.cells.last()
                    && last.byte >= start
                {
                    final_row = last.row;
                    final_x = last.to;
                }
                layout.paragraphs.push(Paragraph { first_row, line });
            }

            layout.push(Cell {
                byte: end,
                row: final_row,
                from: final_x,
                to: final_x,
                separator: true,
            });

            start = end + separator.len();
            if separator == "\r" && text.as_bytes().get(start) == Some(&b'\n') {
                start += 1;
            }
        }

        let cells = &layout.cells;
        for row in &mut layout.rows {
            row.sort_by(|a, b| {
                let a = &cells[*a];
                let b = &cells[*b];
                f32::from(a.from.min(a.to)).total_cmp(&f32::from(b.from.min(b.to)))
            });
        }
        Some(layout)
    }

    fn push(&mut self, cell: Cell) {
        self.rows[cell.row].push(self.cells.len());
        self.cells.push(cell);
    }

    fn add_cells(&mut self, text: &str, base: usize, first_row: usize, line: &WrappedLine) {
        let starts: Vec<_> = text.grapheme_indices(true).map(|(i, _)| i).collect();
        let mut clusters: Vec<Cluster> = Vec::with_capacity(starts.len());
        let mut boundaries = line.wrap_boundaries().iter().peekable();
        let mut row = first_row;
        let mut origin = px(0.);
        let mut glyphs = line
            .runs()
            .iter()
            .enumerate()
            .flat_map(|(run_ix, run)| {
                let rtl = match (run.glyphs.first(), run.glyphs.last()) {
                    (Some(first), Some(last)) => first.index > last.index,
                    _ => false,
                };
                run.glyphs
                    .iter()
                    .enumerate()
                    .map(move |(glyph_ix, glyph)| (run_ix, glyph_ix, glyph, rtl))
            })
            .peekable();

        while let Some((run_ix, glyph_ix, glyph, rtl)) = glyphs.next() {
            if boundaries
                .peek()
                .is_some_and(|b| b.run_ix == run_ix && b.glyph_ix == glyph_ix)
            {
                boundaries.next();
                row += 1;
                origin = glyph.position.x;
            }
            let index = starts
                .partition_point(|i| *i <= glyph.index)
                .saturating_sub(1);
            let left = glyph.position.x - origin;
            let right = glyphs
                .peek()
                .map_or(line.unwrapped_layout.width, |(_, _, next, _)| {
                    next.position.x
                })
                - origin;

            if let Some(previous) = clusters.last_mut()
                && previous.grapheme == index
                && previous.row == row
            {
                previous.left = previous.left.min(left);
                previous.right = previous.right.max(right);
            } else {
                clusters.push(Cluster {
                    grapheme: index,
                    row,
                    left,
                    right: right.max(left),
                    rtl,
                });
            }
        }

        // The shaper emits visual order. Retain logical order for byte lookup.
        // A ligature can supply a single advance for several caret positions.
        clusters.sort_by_key(|c| c.grapheme);
        clusters.dedup_by_key(|c| c.grapheme);
        let mut group = 0;
        for (i, byte) in starts.iter().copied().enumerate() {
            while group + 1 < clusters.len() && clusters[group + 1].grapheme <= i {
                group += 1;
            }
            let (row, from, to) = if let Some(cluster) = clusters.get(group) {
                let next = clusters.get(group + 1).map_or(starts.len(), |c| c.grapheme);
                let count = next.saturating_sub(cluster.grapheme).max(1);
                let offset = i.saturating_sub(cluster.grapheme);
                let step = (cluster.right - cluster.left) / count as f32;
                if cluster.rtl {
                    let x = cluster.right - step * offset as f32;
                    (cluster.row, x, x - step)
                } else {
                    let x = cluster.left + step * offset as f32;
                    (cluster.row, x, x + step)
                }
            } else {
                (first_row, px(0.), px(0.))
            };
            self.push(Cell {
                byte: base + byte,
                row,
                from,
                to,
                separator: false,
            });
        }
    }

    fn caret(&self, byte: usize, upstream: bool) -> (usize, Pixels) {
        let i = self.cells.partition_point(|cell| cell.byte < byte);
        if i > 0 {
            let previous = &self.cells[i - 1];
            if !previous.separator
                && (upstream || self.cells.get(i).is_none_or(|cell| cell.byte != byte))
            {
                return (previous.row, previous.to);
            }
        }
        let cell = &self.cells[i.min(self.cells.len() - 1)];
        (cell.row, cell.from)
    }

    fn hit_row(&self, row: usize, x: Pixels) -> Target {
        let row = row.min(self.rows.len() - 1);
        let mut best = Target::at(0);
        let mut distance = px(f32::INFINITY);
        for &index in &self.rows[row] {
            let cell = &self.cells[index];
            let left_distance = (cell.from - x).abs();
            if left_distance < distance {
                best = Target::at(cell.byte);
                distance = left_distance;
            }
            if cell.separator {
                continue;
            }
            if let Some(next) = self.cells.get(index + 1) {
                let right_distance = (cell.to - x).abs();
                if right_distance < distance {
                    best = Target {
                        byte: next.byte,
                        upstream: next.row != cell.row || next.from != cell.to,
                    };
                    distance = right_distance;
                }
            }
        }
        best
    }

    fn pixel_height(&self) -> Pixels {
        self.height * self.rows.len()
    }
}

impl Surface {
    pub fn invalidate(&mut self) {
        self.layout = None;
        self.preview = None;
        self.reveal = true;
        self.goal_x = None;
        self.upstream = false;
    }

    pub fn visible_rows(&self, mode: Mode) -> usize {
        self.layout
            .as_ref()
            .map_or(mode.minimum_rows(), |l| l.rows.len())
            .clamp(
                mode.minimum_rows(),
                match mode {
                    // Keep the correction and its actions together on small windows.
                    Mode::Correction | Mode::FollowUp | Mode::Field => 3,
                    Mode::Request | Mode::Search | Mode::FileSearch => MAX_ROWS,
                    Mode::Email
                    | Mode::Commands
                    | Mode::FindFile
                    | Mode::FindChanges
                    | Mode::FindTerminal
                    | Mode::LineNumber => 2,
                },
            )
    }

    fn max_scroll(&self) -> Pixels {
        match (&self.layout, self.bounds) {
            (Some(layout), Some(bounds)) => {
                (layout.pixel_height() - bounds.size.height).max(px(0.))
            }
            _ => px(0.),
        }
    }

    fn scroll_by(&mut self, delta: Pixels) -> bool {
        let next = (self.scroll + delta).max(px(0.)).min(self.max_scroll());
        if next == self.scroll {
            return false;
        }
        self.scroll = next;
        self.reveal = false;
        true
    }

    fn geometry(&self) -> Option<(&Layout, Bounds<Pixels>)> {
        Some((self.layout.as_ref()?, self.bounds?))
    }

    pub fn hit(&self, position: Point<Pixels>) -> Option<Target> {
        let (layout, bounds) = self.geometry()?;
        let y = (position.y - bounds.top() + self.scroll).max(px(0.));
        let row = (y / layout.height) as usize;
        Some(layout.hit_row(row, position.x - bounds.left()))
    }

    pub fn drag_target(&mut self, position: Point<Pixels>) -> Option<Target> {
        let (layout, bounds) = self.geometry()?;
        let height = layout.height;
        if position.y < bounds.top() {
            self.scroll_by(-height);
        } else if position.y >= bounds.bottom() {
            self.scroll_by(height);
        }
        let y = position.y.max(bounds.top()).min(bounds.bottom() - px(0.5));
        self.hit(point(position.x, y))
    }

    pub fn vertical(&mut self, byte: usize, delta: isize) -> Option<Target> {
        let layout = self.layout.as_ref()?;
        let (row, x) = layout.caret(byte, self.upstream);
        let goal = *self.goal_x.get_or_insert(x);
        if delta < 0 && row == 0 {
            return Some(Target::at(0));
        }
        if delta > 0 && row + 1 == layout.rows.len() {
            return layout.cells.last().map(|cell| Target::at(cell.byte));
        }
        let destination = row.saturating_add_signed(delta).min(layout.rows.len() - 1);
        Some(layout.hit_row(destination, goal))
    }

    pub fn edge(&self, byte: usize, end: bool) -> Option<Target> {
        let layout = self.layout.as_ref()?;
        let (row, _) = layout.caret(byte, self.upstream);
        let x = if end {
            layout.width + px(100.)
        } else {
            -px(100.)
        };
        Some(layout.hit_row(row, x))
    }

    fn caret_bounds(&self, byte: usize) -> Option<Bounds<Pixels>> {
        let (layout, bounds) = self.geometry()?;
        let (row, x) = layout.caret(byte, self.upstream);
        let x = x.min((bounds.size.width - px(2.)).max(px(0.))).max(px(0.));
        let top = bounds.top() + layout.height * row - self.scroll;
        Some(Bounds::new(
            point(bounds.left() + x, top),
            size(px(2.), layout.height),
        ))
    }

    /// Produce one rectangle per contiguous visual fragment. Native queries
    /// retain offscreen coordinates. Paint work only visits visible rows.
    pub fn fragments(&self, range: Range<usize>, visible_only: bool) -> Vec<Bounds<Pixels>> {
        let Some((layout, bounds)) = self.geometry() else {
            return Vec::new();
        };
        if range.is_empty() {
            return self.caret_bounds(range.start).into_iter().collect();
        }

        let rows = if visible_only {
            let first = (self.scroll / layout.height) as usize;
            let last = ((self.scroll + bounds.size.height) / layout.height) as usize + 1;
            first..last.min(layout.rows.len())
        } else {
            0..layout.rows.len()
        };
        let mut result = Vec::new();
        for row in rows {
            let top = bounds.top() + layout.height * row - self.scroll;
            let mut segment: Option<(Pixels, Pixels)> = None;
            let mut append = |left: Pixels, right: Pixels| {
                result.push(Bounds::new(
                    point(bounds.left() + left, top),
                    size((right - left).max(px(1.)), layout.height),
                ));
            };
            for &i in &layout.rows[row] {
                let cell = &layout.cells[i];
                let Some(next) = layout.cells.get(i + 1) else {
                    continue;
                };
                if next.byte <= range.start || cell.byte >= range.end {
                    continue;
                }

                let left = cell.from.min(cell.to);
                let right = if cell.separator {
                    (left + px(5.)).min(bounds.size.width)
                } else {
                    cell.from.max(cell.to)
                };
                match segment {
                    Some((start, end)) if left <= end + px(0.5) => {
                        segment = Some((start, end.max(right)));
                    }
                    Some((start, end)) => {
                        append(start, end);
                        segment = Some((left, right));
                    }
                    None => segment = Some((left, right)),
                }
            }
            if let Some((start, end)) = segment {
                append(start, end);
            }
        }
        result
    }
}

impl Composer {
    pub(super) fn ensure_layout(&mut self, window: &Window) {
        if let Some(bounds) = self.surface.bounds {
            self.prepare(bounds, window);
        }
    }

    pub(super) fn prepare(&mut self, bounds: Bounds<Pixels>, window: &Window) {
        let width = (bounds.size.width - px(2.)).max(px(1.));
        let resized = self
            .surface
            .bounds
            .is_none_or(|old| old.size != bounds.size);
        self.surface.bounds = Some(bounds);
        if self
            .surface
            .layout
            .as_ref()
            .is_none_or(|layout| layout.width != width || layout.height != self.mode.line_height())
        {
            self.surface.preview = None;
            self.surface.layout = Layout::measure(self.text(), width, self.mode, window);
            self.surface.reveal = true;
        }
        let Some(layout) = &self.surface.layout else {
            return;
        };

        let mut scroll = self.surface.scroll;
        if resized || self.surface.reveal {
            let (row, _) = layout.caret(self.buffer.head(), self.surface.upstream);
            let top = layout.height * row;
            let bottom = top + layout.height;
            if top < scroll {
                scroll = top;
            } else if bottom > scroll + bounds.size.height {
                scroll = bottom - bounds.size.height;
            }
            self.surface.reveal = false;
        }
        self.surface.scroll = scroll.max(px(0.)).min(self.surface.max_scroll());
    }

    pub(super) fn scroll(
        &mut self,
        event: &ScrollEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let delta = event.delta.pixel_delta(self.mode.line_height()).y;
        if self.surface.scroll_by(-delta) {
            window.notify_text_selection_changed(&self.focus);
            cx.notify();
            cx.stop_propagation();
        }
    }

    pub(super) fn paint(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.previewing = false;
        let focused = self.focus.is_focused(window);
        let selection = self.buffer.byte_range();
        let idle = !focused && selection.is_empty() && !self.dragging && !self.is_composing();
        if idle
            && self.surface.preview.is_none()
            && self.surface.max_scroll() == px(0.)
            && let Some((layout, _)) = self.surface.geometry()
            && let Some(text) = self.preview.and_then(|preview| preview(self.text()))
        {
            self.surface.preview = Layout::measure(&text, layout.width, self.mode, window);
        }
        let Some((layout, bounds)) = self.surface.geometry() else {
            return;
        };
        // Keep one exact layout for editing, hit tests and native UTF-16 geometry.
        // Preview only when both versions fit, without moving the scroll position.
        let layout = match &self.surface.preview {
            Some(short)
                if idle
                    && layout.pixel_height().max(short.pixel_height()) <= bounds.size.height =>
            {
                self.previewing = true;
                short
            }
            _ => layout,
        };

        if !selection.is_empty() {
            let color = if focused {
                rgba(0xe6bc365c)
            } else {
                rgba(0x85877e38)
            };
            for rect in self.surface.fragments(selection.clone(), true) {
                window.paint_quad(fill(rect, color));
            }
        }

        if self.text().is_empty() && !self.placeholder.is_empty() {
            let run = TextRun {
                len: self.placeholder.len(),
                font: font("Geist"),
                color: rgb(0x60625b).into(),
                ..Default::default()
            };
            if let Ok(lines) = window.text_system().shape_text(
                self.placeholder.clone(),
                self.mode.font_size(),
                &[run],
                Some(layout.width),
                Some(MAX_ROWS),
            ) {
                let mut y = bounds.top();
                for line in lines {
                    if y >= bounds.bottom() {
                        break;
                    }
                    let _ = line.paint(
                        point(bounds.left(), y),
                        layout.height,
                        TextAlign::Left,
                        Some(bounds),
                        window,
                        cx,
                    );
                    y += line.size(layout.height).height;
                }
            }
        } else {
            let first = (self.surface.scroll / layout.height) as usize;
            let start = layout.paragraphs.partition_point(|paragraph| {
                paragraph.first_row + paragraph.line.wrap_boundaries().len() < first
            });
            for paragraph in &layout.paragraphs[start..] {
                let y = bounds.top() + layout.height * paragraph.first_row - self.surface.scroll;
                if y >= bounds.bottom() {
                    break;
                }
                let _ = paragraph.line.paint(
                    point(bounds.left(), y),
                    layout.height,
                    TextAlign::Left,
                    Some(bounds),
                    window,
                    cx,
                );
            }
        }

        if let Some(marked) = self.buffer.marked_bytes() {
            for rect in self.surface.fragments(marked, true) {
                let underline = Bounds::new(
                    point(rect.left(), rect.bottom() - px(3.)),
                    size(rect.size.width, px(1.)),
                );
                window.paint_quad(fill(underline, rgb(0x20211e)));
            }
        }

        if focused
            && selection.is_empty()
            && let Some(rect) = self.surface.caret_bounds(self.buffer.head())
            && rect.bottom() > bounds.top()
            && rect.top() < bounds.bottom()
        {
            let caret = Bounds::new(
                point(rect.left(), rect.top() + px(3.)),
                size(px(2.), rect.size.height - px(6.)),
            );
            window.paint_quad(fill(caret, rgb(0x20211e)));
        }

        let total = layout.pixel_height();
        let visible = bounds.size.height;
        if total > visible && visible > px(0.) {
            let thumb = (visible * (visible / total)).max(px(12.)).min(visible);
            let travel = visible - thumb;
            let offset = travel * (self.surface.scroll / (total - visible));
            let indicator = Bounds::new(
                point(bounds.right() - px(2.), bounds.top() + offset),
                size(px(2.), thumb),
            );
            window.paint_quad(fill(indicator, rgba(0x60625b88)));
        }
    }
}
