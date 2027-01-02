//! Native, bounded readers for one file, the exact patch, and a check or review log.

use super::*;
use crate::patch::{File, Kind};
use gpui::{HighlightStyle, ListHorizontalSizingBehavior, StyledText, uniform_list};

const ROW: f32 = 23.;
const CANVAS: u32 = 0xfffefa;
const PLUS: u32 = 0xe6f4e9;
const MINUS: u32 = 0xfbe9e5;
const FOCUS: u32 = 0xffefb6;

fn counts(file: &File) -> Div {
    row()
        .gap(px(6.))
        .flex_none()
        .text_size(px(12.))
        .font_family("Geist Mono")
        .child(
            div()
                .text_color(rgb(GREEN))
                .child(words(format!("+{}", file.added))),
        )
        .child(
            div()
                .text_color(rgb(RED))
                .child(words(format!("−{}", file.removed))),
        )
}

fn file_parts(path: &str) -> (&str, &str) {
    path.rsplit_once('/')
        .filter(|(_, name)| !name.is_empty())
        .unwrap_or(("", path))
}

fn file_row(
    file: &File,
    i: usize,
    outside: bool,
    scroll: &UniformListScrollHandle,
) -> Stateful<Div> {
    // A uniform list measures each row as a separate root. Constrain it to the list
    // viewport so a long filename yields space to the counts even on the first row.
    let width = scroll.0.borrow().last_item_size.map(|s| s.item.width);
    let path = visible(&file.path);
    let (folder, name) = file_parts(&path);
    let label = format!(
        "{path}, {} added, {} removed{}",
        file.added,
        file.removed,
        if outside {
            ", outside declared edit set"
        } else {
            ""
        }
    );
    let detail = match (outside, folder) {
        (true, "") => "outside edit set".to_owned(),
        (true, _) => format!("outside edit set · {folder}"),
        (false, _) => folder.to_owned(),
    };
    row()
        .id(("file", i))
        .role(Aria::ListItem)
        .aria_label(label.clone())
        .tooltip(tip(label))
        .when_some(width, |s, width| s.w(width))
        .px(px(9.))
        .h(px(32.))
        .text_size(px(13.))
        .gap(px(6.))
        .child(
            column()
                .flex_1()
                .gap_0()
                .child(
                    div()
                        .debug_selector(|| format!("file-name-{i}"))
                        .w_full()
                        .line_height(px(16.))
                        .truncate()
                        .text_ellipsis_middle()
                        .child(name.to_owned()),
                )
                .when(!detail.is_empty(), |s| {
                    s.child(
                        div()
                            .w_full()
                            .text_size(px(11.))
                            .line_height(px(14.))
                            .text_color(rgb(if outside { GOLD } else { DIM }))
                            .truncate()
                            .when(!outside, |s| s.text_ellipsis_middle())
                            .child(detail),
                    )
                }),
        )
        .child(
            counts(file)
                .debug_selector(|| format!("file-counts-{i}"))
                .line_height(px(15.))
                .whitespace_nowrap()
                // Keep exact totals, including their signs, even for generated files.
                .when(file.added >= 10_000 || file.removed >= 10_000, |s| {
                    s.flex_col().items_end().gap_0()
                }),
        )
}

fn number(n: u32) -> String {
    if n == 0 {
        "    ".into()
    } else {
        format!("{n:>4}")
    }
}

// Text is never passed to a terminal interpreter. Make carriage returns, escape and direction
// controls visible instead of allowing them to reorder a line or conceal part of a file name.
pub(crate) fn visible(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\t' => out.push_str("    "),
            '\r' => out.push('␍'),
            '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => out.extend(c.escape_unicode()),
            _ if c.is_control() => out.extend(c.escape_unicode()),
            _ => out.push(c),
        }
    }
    out
}

// A small lexer for single-row source hints. A token can only affect foreground color, never
// spelling, byte offsets or the next line. The retained exact patch is the source of citations.
pub(crate) fn tokens(text: &str) -> Vec<(Range<usize>, HighlightStyle)> {
    let bytes = text.as_bytes();
    let mut highlights = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        let b = bytes[i];
        i += 1;
        let tint = match b {
            b'/' if bytes.get(i) == Some(&b'/') => {
                i = bytes.len();
                DIM
            }
            b'"' | b'\'' | b'`' => {
                while i < bytes.len() {
                    let c = bytes[i];
                    i += 1;
                    if c == b'\\' && i < bytes.len() {
                        i += 1;
                    } else if c == b {
                        break;
                    }
                }
                0x87530a
            }
            b'0'..=b'9' => {
                while i < bytes.len()
                    && (bytes[i].is_ascii_hexdigit() || matches!(bytes[i], b'.' | b'_' | b'x'))
                {
                    i += 1;
                }
                0x8f3b1b
            }
            _ if b.is_ascii_alphabetic() || b == b'_' => {
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                match &text[start..i] {
                    "async" | "await" | "class" | "const" | "def" | "else" | "enum" | "export"
                    | "false" | "fn" | "for" | "from" | "function" | "if" | "impl" | "import"
                    | "in" | "interface" | "let" | "match" | "mod" | "mut" | "new" | "null"
                    | "pub" | "return" | "self" | "static" | "struct" | "true" | "type" | "use"
                    | "var" | "while" | "yield" => 0x6a4488,
                    _ if bytes.get(i) == Some(&b'(') => 0x175990,
                    _ => continue,
                }
            }
            _ => continue,
        };
        highlights.push((
            start..i,
            HighlightStyle {
                color: Some(rgb(tint).into()),
                ..Default::default()
            },
        ));
    }
    highlights
}

// The toolbar can check the byte budget without copying an excerpt on every frame.
fn failure_addition<'a>(before: &str, excerpt: &'a str) -> Result<[&'a str; 2], &'static str> {
    if before.contains(excerpt) {
        return Err("Already in request");
    }
    let separator = if before.is_empty() { "" } else { "\n\n" };
    if before.len() + separator.len() + excerpt.len() > MAX_TEXT_BYTES {
        return Err("Shorten the request to fit 16 KiB.");
    }
    Ok([separator, excerpt])
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn change(&self, diff: &Diff, wide: bool, focused: bool, cx: &Cx<P>) -> Div {
        if diff.len() == 0 {
            return note("No diff lines.");
        }
        let reader = &self.here.reader;
        let exact = reader.exact;
        let selected = reader.file.min(diff.files.len().saturating_sub(1));
        let file = diff.files.get(selected);
        let many = diff.files.len() > 1;
        let files = many && reader.show_files.unwrap_or(wide);
        let mut tools = row()
            .gap(px(6.))
            .px(px(8.))
            .py(px(3.))
            .flex_wrap()
            .bg(rgb(WASH))
            .border_b_1()
            .border_color(rgb(RULE))
            .flex_none();
        if many {
            tools = tools.child(
                button(
                    // Focused changes share the root with the shell's Open files action.
                    "changed-files-toggle",
                    format!("Files ({})", diff.files.len()),
                    true,
                    cx.listener(move |p, _, w, cx| {
                        p.here.reader.show_files = Some(!files);
                        w.focus(
                            if files {
                                &p.diff_focus
                            } else {
                                &p.workspace.file_focus
                            },
                            cx,
                        );
                        cx.notify();
                    }),
                )
                .aria_expanded(files)
                .child(
                    icon(if files {
                        Glyph::ChevronDown
                    } else {
                        Glyph::ChevronRight
                    })
                    .size(px(13.)),
                ),
            );
        }
        let path = file.map_or("Exact patch".into(), |f| visible(&f.path));
        tools = tools.child(
            row()
                .gap(px(6.))
                .flex_1()
                .min_w(px(110.))
                .child(icon(Glyph::File).size(px(15.)))
                .child(
                    code()
                        .text_size(px(13.))
                        .min_w_0()
                        .truncate()
                        .child(words(path)),
                )
                .children(file.map(counts)),
        );
        if !focused {
            tools = tools.child(
                self.inspect_button(
                    "focus-change",
                    if wide { "Focus changes" } else { "Focus" },
                    View::Change,
                    cx,
                )
                .aria_label("Focus changes")
                .when(!browser(cx), |s| s.aria_keyshortcuts("Meta+Shift+D")),
            );
        }
        tools = tools.child(button(
            "exact-patch",
            if exact { "Source view" } else { "Exact patch" },
            true,
            cx.listener(move |p, _, w, cx| {
                p.here.reader.exact = !exact;
                p.jump_file(p.here.reader.file, w, cx);
            }),
        ));
        if focused {
            tools = tools.child(
                button(
                    "find-changes",
                    "Find",
                    true,
                    cx.listener(|p, _, w, cx| p.find_changes(w, cx)),
                )
                .tooltip(tip("Find in changes  ⌘F")),
            );
        }
        let range = diff.range(selected, exact);
        let width_from = file.filter(|_| !exact).map_or(diff.widest, |f| f.widest);
        let idx = width_from
            .saturating_sub(range.start)
            .min(range.len().saturating_sub(1));
        let viewport = self.diff_view(range.clone(), idx, cx);
        let mut content = row()
            .items_start()
            .gap_0()
            .min_h_0()
            .when(focused, |s| s.flex_1())
            .when(!focused, |s| {
                s.flex_none().h(px(
                    ROW * range.len().clamp(if many { 6 } else { 1 }, 14) as f32
                ))
            });
        if files && wide {
            content = content.child(self.files_view(diff, true, cx));
        }
        content = content.child(viewport);
        column()
            .gap_0()
            .min_h_0()
            .overflow_hidden()
            .bg(rgb(CANVAS))
            .when(focused, |s| s.flex_1())
            .when(!focused, |s| {
                s.flex_none()
                    .border_1()
                    .border_color(rgb(RULE))
                    .rounded(px(7.))
            })
            .child(tools)
            .when(focused, |s| s.children(self.change_search_bar(cx)))
            .when(files && !wide, |s| {
                s.child(self.files_view(diff, false, cx))
            })
            .child(content)
            .when(focused, |s| {
                s.child(
                    row()
                        .flex_none()
                        .px(px(12.))
                        .py(px(5.))
                        .flex_wrap()
                        .border_t_1()
                        .border_color(rgb(RULE))
                        .children(self.review_note_button(cx))
                        .child(note("Select a line to refer to it"))
                        .when(wide, |s| {
                            s.child(div().flex_1()).child(note(if browser(cx) {
                                "Left / Right  File     P / N  Hunk     Enter  Select"
                            } else {
                                "← →  File     P / N  Hunk     ↵  Select"
                            }))
                        }),
                )
            })
    }

    fn files_view(&self, diff: &Diff, wide: bool, cx: &Cx<P>) -> Div {
        let count = diff.files.len();
        div()
            .min_h_0()
            .flex_none()
            .border_color(rgb(RULE))
            .when(wide, |s| s.w(px(210.)).h_full().border_r_1())
            .when(!wide, |s| s.h(px(count.min(4) as f32 * 32.)).border_b_1())
            .child(
                div()
                    .id("file-picker")
                    .size_full()
                    .overflow_hidden()
                    .track_focus(&self.workspace.file_focus)
                    .role(Aria::List)
                    .aria_label("Changed files")
                    .child(
                        uniform_list(
                            "file-rows",
                            count,
                            cx.processor(move |p, range: Range<usize>, w, cx| {
                                let Some(d) = &p.diff else { return Vec::new() };
                                range
                                    .filter_map(|i| {
                                        let file = d.files.get(i)?;
                                        let active = i == p.here.reader.file;
                                        let focused =
                                            active && p.workspace.file_focus.is_focused(w);
                                        let digest = d.digest.clone();
                                        // Only a badge. Review state never changes here.
                                        let outside = p.working_outside(&file.path);
                                        Some(
                                            file_row(file, i, outside, &p.here.reader.files)
                                                .aria_selected(active)
                                                .aria_position_in_set(i + 1)
                                                .aria_size_of_set(count)
                                                .cursor_pointer()
                                                .when(active, |s| {
                                                    s.bg(rgb(WASH))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                })
                                                .when(focused, |s| {
                                                    s.aria_active_descendant().bg(rgb(FOCUS))
                                                })
                                                .hover(|s| s.bg(rgb(WASH)))
                                                .on_click(cx.listener(move |p, _, w, cx| {
                                                    if p.here.reader.digest.as_ref()
                                                        == Some(&digest)
                                                    {
                                                        if !wide {
                                                            p.here.reader.show_files = Some(false);
                                                        }
                                                        p.jump_file(i, w, cx);
                                                    }
                                                })),
                                        )
                                    })
                                    .collect::<Vec<_>>()
                            }),
                        )
                        .track_scroll(&self.here.reader.files)
                        .size_full(),
                    ),
            )
    }

    fn jump_file(&mut self, index: usize, w: &mut Window, cx: &mut Cx<P>) {
        let Some(d) = &self.diff else { return };
        let Some(file) = d.files.get(index) else {
            return;
        };
        self.here.reader.selection_start = None;
        self.here.reader.file = index;
        self.here.diff = UniformListScrollHandle::new();
        self.here.diff_cursor = if self.here.reader.exact {
            file.first
        } else {
            file.code
        };
        if self.here.reader.exact {
            self.here
                .diff
                .scroll_to_item_strict(file.first, ScrollStrategy::Top);
        }
        self.here
            .reader
            .files
            .scroll_to_item(index, ScrollStrategy::Nearest);
        w.focus(&self.diff_focus, cx);
        cx.notify();
    }

    pub(super) fn file_key(&mut self, key: &str, w: &mut Window, cx: &mut Cx<P>) -> bool {
        let Some(d) = &self.diff else { return false };
        if matches!(key, "enter" | "space" | "right") {
            w.focus(&self.diff_focus, cx);
            return true;
        }
        let Some(i) = move_cursor(key, self.here.reader.file, d.files.len()) else {
            return false;
        };
        self.jump_file(i, w, cx);
        w.focus(&self.workspace.file_focus, cx);
        true
    }

    pub(crate) fn diff_key(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) -> bool {
        let Some(d) = &self.diff else { return false };
        let key = e.keystroke.key.as_str();
        let reader = &self.here.reader;
        let range = d.range(reader.file, reader.exact);
        if range.is_empty() {
            return false;
        }
        let cursor = self.here.diff_cursor.clamp(range.start, range.end - 1);
        let next = match key {
            "left" | "right" if d.files.len() > 1 => {
                let delta = if key == "left" { -1 } else { 1 };
                let index = reader
                    .file
                    .saturating_add_signed(delta)
                    .min(d.files.len() - 1);
                self.jump_file(index, w, cx);
                return true;
            }
            "p" | "n" => {
                let i = d.hunks.partition_point(|&at| {
                    (at as usize) < cursor || (key == "n" && at as usize == cursor)
                });
                let Some(&next) = (if key == "p" {
                    i.checked_sub(1).and_then(|i| d.hunks.get(i))
                } else {
                    d.hunks.get(i)
                })
                .filter(|&&at| range.contains(&(at as usize))) else {
                    return true;
                };
                next as usize
            }
            "enter" | "space" if !e.is_held => {
                self.select_line(&d.digest.clone(), cursor, w, cx);
                return true;
            }
            _ => {
                let Some(n) = move_cursor(key, cursor - range.start, range.len()) else {
                    return false;
                };
                n + range.start
            }
        };
        if !e.keystroke.modifiers.shift {
            self.here.reader.selection_start = None;
        }
        self.here.diff_cursor = next;
        self.here
            .diff
            .scroll_to_item(next - range.start, ScrollStrategy::Nearest);
        true
    }

    fn diff_view(&self, range: Range<usize>, width_from: usize, cx: &Cx<P>) -> Div {
        let count = range.len();
        let exact = self.here.reader.exact;
        let first = range.start;
        let cursor = self.here.diff_cursor.clamp(first, range.end - 1);
        let expected = (self.key.clone(), self.here.reader.revision);
        div().h_full().flex_1().min_w_0().overflow_hidden().child(
            column()
                .id("change")
                .track_focus(&self.diff_focus)
                .size_full()
                .role(Aria::List)
                .aria_label("Exact change. Use arrows to move, Return to refer to a line.")
                .overflow_hidden()
                .child(
                    uniform_list(
                        "diff",
                        count,
                        cx.processor(move |p, rows: Range<usize>, w, cx| {
                            let Some(d) = &p.diff else { return Vec::new() };
                            rows.filter_map(|ix| {
                                let index = first + ix;
                                let source = visible(d.piece(index)?);
                                let kind = *d.kinds.get(index)?;
                                let (logical, continued) = d.logical(index);
                                let selected =
                                    p.here.draft.line.as_ref().is_some_and(|r| {
                                        r.digest == d.digest && r.line == logical + 1
                                    });
                                let in_range =
                                    p.here.reader.selection_start.is_some_and(|anchor| {
                                        (anchor.min(cursor)..=anchor.max(cursor)).contains(&index)
                                    });
                                let focused = (p.diff_focus.is_focused(w)
                                    || p.here.reader.search.is_some())
                                    && cursor == index;
                                let (bg, fg) = match kind {
                                    Kind::Added => (PLUS, GREEN),
                                    Kind::Removed => (MINUS, RED),
                                    Kind::Hunk => (0xeff1f5, 0x425675),
                                    Kind::File => (WASH, INK),
                                    Kind::Heading | Kind::Marker => (CANVAS, DIM),
                                    Kind::Same => (CANVAS, INK),
                                };
                                let digest = d.digest.clone();
                                let expected = expected.clone();
                                let numbers = d.numbers(index);
                                let gutter = if continued {
                                    "   ↳".into()
                                } else if exact {
                                    format!("{:>5}", logical + 1)
                                } else {
                                    format!("{} {}", number(numbers.old), number(numbers.new))
                                };
                                let hints = if !exact
                                    && matches!(kind, Kind::Added | Kind::Removed | Kind::Same)
                                {
                                    tokens(&source)
                                } else {
                                    Vec::new()
                                };
                                Some(
                                    row()
                                        .min_w(gpui::relative(1.))
                                        .id(("diff-line", index))
                                        .role(Aria::ListItem)
                                        .aria_label(format!("Diff line {}. {source}", logical + 1))
                                        .aria_selected(selected)
                                        .aria_position_in_set(ix + 1)
                                        .aria_size_of_set(count)
                                        .h(px(ROW))
                                        .gap(px(9.))
                                        .pr(px(18.))
                                        .whitespace_nowrap()
                                        .cursor_pointer()
                                        .bg(rgb(bg))
                                        .border_l_2()
                                        .border_color(rgb(bg))
                                        .when(focused, |s| {
                                            s.aria_active_descendant()
                                                .border_color(rgb(INK))
                                                .bg(rgb(FOCUS))
                                        })
                                        .when(selected || in_range, |s| {
                                            s.bg(rgb(FOCUS)).border_color(rgb(INK))
                                        })
                                        .hover(|s| s.border_color(rgb(INK)))
                                        .child(
                                            code()
                                                .text_size(px(12.))
                                                .flex_none()
                                                .text_color(rgb(DIM))
                                                .w(px(if exact { 62. } else { 86. }))
                                                .text_right()
                                                .child(gutter),
                                        )
                                        .child(
                                            code()
                                                .text_size(px(13.))
                                                .flex_none()
                                                .text_color(rgb(fg))
                                                .child(
                                                    StyledText::new(source).with_highlights(hints),
                                                ),
                                        )
                                        .on_click(cx.listener(move |p, _, w, cx| {
                                            if p.key == expected.0
                                                && p.here.reader.revision == expected.1
                                            {
                                                p.select_line(&digest, index, w, cx);
                                            }
                                        })),
                                )
                            })
                            .collect::<Vec<_>>()
                        }),
                    )
                    .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
                    .with_width_from_item(Some(width_from))
                    .track_scroll(&self.here.diff)
                    .size_full(),
                ),
        )
    }

    fn loaded_failure(&self, model: &Model) -> Option<&Rc<str>> {
        let out = self.workspace.output.as_ref()?;
        let task = self.current(model)?;
        if self.workspace.view != View::Output
            || !model.is_live()
            || model.door() != Some(Door::Person)
            || self.workspace.epoch.as_ref() != Some(&model.resume()?.epoch)
            || out.data.as_ref()?.digest != out.digest
            || !out.failed_check(task)
            || !self.here.draft.bound_to(task)
            || self.here.draft.oversized()
        {
            return None;
        }
        out.excerpt.as_ref()
    }

    fn can_append_failure(&self, cx: &Cx<P>) -> bool {
        self.sheet.is_none()
            && self.files.is_none()
            && self.recording.is_none()
            && !self.busy()
            && !self.editor.marked(cx)
    }

    fn add_failure(&mut self, expected: &Rc<str>, w: &mut Window, cx: &mut Cx<P>) {
        // Match this load, including when the same log has been reopened. Read the
        // settled editor now so that every intervening edit survives the append.
        if !w.is_visible()
            || !self.can_append_failure(cx)
            || !self
                .loaded_failure(self.port.borrow().model())
                .is_some_and(|e| Rc::ptr_eq(e, expected))
        {
            return;
        }
        let Ok(addition) = failure_addition(self.editor.text(cx), expected) else {
            return;
        };
        if self.editor.append_paragraph(&addition.concat(), w, cx) {
            self.changed(cx);
            self.inspect(View::Thread, w, cx);
        }
    }

    pub(super) fn output_view(&self, model: &Model, cx: &Cx<P>) -> Div {
        let Some(out) = &self.workspace.output else {
            return note("No output selected.");
        };
        let bar = row().flex_none().px(px(14.)).py(px(6.));
        let status = self.current(model).and_then(|task| {
            let (state, color) = review::proof_status(task, out.proof(task)?);
            Some(note(state).flex_none().text_color(rgb(color)))
        });
        let title = row()
            .gap(px(6.))
            .child(label(&out.id).min_w_0().truncate())
            .children(status);
        let kind = if out.is_attached() {
            "Stored text"
        } else {
            "Log"
        };
        let log = note(format!("{kind} {}", out.digest)).min_w_0().truncate();
        let bar = if let Some(excerpt) = self.loaded_failure(model) {
            let issue = failure_addition(self.editor.text(cx), excerpt).err();
            let enabled = issue.is_none() && self.can_append_failure(cx);
            let expected = excerpt.clone();
            let add = button(
                "add-failure",
                issue.unwrap_or("Add failure to request"),
                enabled,
                cx.listener(move |p, _, w, cx| p.add_failure(&expected, w, cx)),
            )
            .debug_selector(|| "add-failure".into())
            .flex_none()
            .when(enabled, |b| {
                b.border_color(rgb(EDGE)).aria_description(
                    "Append a quoted excerpt to the draft for review before sending.",
                )
            });
            bar.child(column().flex_1().gap_0().child(title).child(log))
                .child(add)
        } else {
            bar.child(title).child(log.flex_1())
        };
        let panel = column().flex_1().min_h_0().gap_0().child(bar);
        if let Some(error) = &out.error {
            let (id, digest) = (out.id.clone(), out.digest.clone());
            let attached = out.is_attached();
            return panel.child(
                row()
                    .px(px(14.))
                    .flex_wrap()
                    .child(note(error).text_color(rgb(RED)))
                    .child(button(
                        "retry-log",
                        if attached {
                            "Load again"
                        } else {
                            "Load log again"
                        },
                        model.is_live(),
                        cx.listener(move |p, _, w, cx| {
                            if attached {
                                p.open_attached(digest.clone(), w, cx);
                            } else {
                                p.open_log(id.clone(), digest.clone(), w, cx);
                            }
                        }),
                    )),
            );
        }
        let Some(doc) = out.data.as_ref() else {
            return panel.child(note("Loading verified output…").px(px(14.)));
        };
        if doc.len() == 0 {
            return panel.child(note("The log is empty.").px(px(14.)));
        }
        let count = doc.len();

        panel.child(
            div()
                .bg(rgb(0x20211e))
                .text_color(rgb(0xf5f4ee))
                .id("log-output")
                .track_focus(&self.workspace.output_focus)
                .role(Aria::List)
                .aria_label("Verified output lines")
                .flex_1()
                .min_h_0()
                .overflow_hidden()
                .child(
                    uniform_list(
                        "log-lines",
                        count,
                        cx.processor(move |p, rows: Range<usize>, w, _| {
                            let Some(output) = &p.workspace.output else {
                                return Vec::new();
                            };
                            let Some(doc) = &output.data else {
                                return Vec::new();
                            };
                            rows.filter_map(|ix| {
                                let text = visible(doc.piece(ix)?);
                                let (logical, continued) = doc.logical(ix);
                                let gutter = if continued {
                                    "    ↳".into()
                                } else {
                                    format!("{:>5}", logical + 1)
                                };
                                let focused =
                                    p.workspace.output_focus.is_focused(w) && output.cursor == ix;
                                Some(
                                    row()
                                        .min_w(gpui::relative(1.))
                                        .id(("output-line", ix))
                                        .role(Aria::ListItem)
                                        .aria_label(format!("Output line {}. {text}", logical + 1))
                                        .aria_position_in_set(ix + 1)
                                        .aria_size_of_set(count)
                                        .h(px(ROW))
                                        .whitespace_nowrap()
                                        .px(px(12.))
                                        .gap(px(14.))
                                        .when(focused, |s| {
                                            s.aria_active_descendant().bg(rgb(0x393b35))
                                        })
                                        .child(
                                            code()
                                                .text_size(px(12.))
                                                .flex_none()
                                                .text_color(rgb(0xb6b8ae))
                                                .child(gutter),
                                        )
                                        .child(code().text_size(px(13.)).flex_none().child(text)),
                                )
                            })
                            .collect::<Vec<_>>()
                        }),
                    )
                    .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
                    .with_width_from_item(Some(doc.widest))
                    .track_scroll(&out.scroll)
                    .size_full(),
                ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(unix, debug_assertions))]
    use gpui::TestAppContext;

    #[test]
    fn changed_file_names_keep_the_basename_and_extension() {
        for (path, folder, name) in [
            (
                "scripts/check-bundle.test.mjs",
                "scripts",
                "check-bundle.test.mjs",
            ),
            ("src/深い/🌱.rs", "src/深い", "🌱.rs"),
            (".gitignore", "", ".gitignore"),
            ("unexpected/", "", "unexpected/"),
        ] {
            assert_eq!(file_parts(path), (folder, name));
        }
    }

    #[cfg(all(unix, debug_assertions))]
    #[gpui::test]
    fn changed_file_rows_keep_both_counts_inside_the_list(cx: &mut TestAppContext) {
        struct Files(Diff, UniformListScrollHandle);
        impl Render for Files {
            fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                uniform_list(
                    "file-rows",
                    self.0.files.len(),
                    cx.processor(|list, rows: Range<usize>, _, _| {
                        rows.map(|i| {
                            file_row(&list.0.files[i], i, i == 1, &list.1)
                                .when(i == 0, |s| s.font_weight(FontWeight::SEMIBOLD))
                        })
                        .collect::<Vec<_>>()
                    }),
                )
                .track_scroll(&self.1)
                .size_full()
            }
        }
        let paths = [
            "scripts/check-bundle.test.mjs",
            "deeply/nested/directory/a-very-long-name-with-a-suffix.test.mjs",
        ];
        let mut diff = Diff::new(
            String::new(),
            paths.map(|p| format!("diff --git a/{p} b/{p}\n")).concat(),
        );
        diff.files[0].added = 17;
        diff.files[0].removed = 1;
        diff.files[1].added = u32::MAX;
        diff.files[1].removed = u32::MAX;
        let (_view, cx) = cx.add_window_view(|_, _| Files(diff, UniformListScrollHandle::new()));
        cx.simulate_accessibility_activation();
        // The side list has a 1 px border. The stacked list uses the full panel width.
        for width in [209., 390., 209.] {
            cx.simulate_resize(gpui::size(px(width), px(100.)));
            cx.update(|w, _| w.refresh());
            cx.run_until_parked();
            let tree = cx.update(|w, _| w.debug_a11y_tree_json()).unwrap();
            assert!(tree.contains("scripts/check-bundle.test.mjs, 17 added, 1 removed"));
            assert!(tree.contains(&format!(
                "{}, 4294967295 added, 4294967295 removed, outside declared edit set",
                paths[1]
            )));
            for (name, counts, height) in [
                ("file-name-0", "file-counts-0", 15.),
                ("file-name-1", "file-counts-1", 30.),
            ] {
                let name = cx.debug_bounds(name).unwrap();
                let counts = cx.debug_bounds(counts).unwrap();
                assert!(name.size.width > px(0.) && name.right() + px(6.) <= counts.left());
                assert_eq!(counts.right(), px(width - 9.));
                assert_eq!(counts.size.height, px(height));
            }
        }
    }

    #[test]
    fn failure_paragraph_respects_existing_text_and_exact_utf8_budget() {
        let excerpt = "Fix the failed check\n> 🌱";
        let before = "x".repeat(MAX_TEXT_BYTES - 2 - excerpt.len());
        let addition = failure_addition(&before, excerpt).unwrap().concat();
        assert_eq!(addition, format!("\n\n{excerpt}"));
        assert_eq!(before.len() + addition.len(), MAX_TEXT_BYTES);
        assert!(failure_addition(&(before + "x"), excerpt).is_err());
        assert!(failure_addition(&format!("before{addition}\nafter"), excerpt).is_err());
        assert_eq!(failure_addition("", excerpt).unwrap().concat(), excerpt);
    }

    #[test]
    fn token_ranges_are_ordered_utf8_boundaries() {
        for line in [
            "+export const answer = fn(40) // αβ",
            "-print('你好 \\'🌏')",
            " let 说明 = \"x\\λ🦀\";",
            "+\u{202e}direction \u{1b}[2J",
        ] {
            let line = visible(line);
            let mut at = 0;
            for (token, _) in tokens(&line) {
                assert!(token.start >= at);
                assert!(!line[token.clone()].is_empty());
                at = token.end;
            }
        }
    }

    #[test]
    fn no_terminal_or_direction_control_can_hide_source() {
        let safe = visible("safe\r\u{1b}[2J\u{202e}hidden");
        assert_eq!(safe, "safe␍\\u{1b}[2J\\u{202e}hidden");
        assert!(!safe.chars().any(char::is_control));
    }
}
