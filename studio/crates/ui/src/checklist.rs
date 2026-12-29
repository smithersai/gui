//! A checklist belongs to the open source. Closing that source drops the choices.
//! Only the shared plain-text formatter can supply an addition to the draft.

use super::*;
use studio_model::checklist::{Checklist, draft, parse};

pub(super) struct Choices {
    list: Rc<Checklist>,
    selected: Vec<bool>,
    pub(super) open: bool,
    cursor: usize,
    steps: ScrollHandle,
    preview: ScrollHandle,
}

impl Choices {
    pub(super) fn parse(path: &str, text: &str) -> Option<Self> {
        let list = parse(path, text)?;
        Some(Self {
            selected: vec![false; list.steps.len()],
            list: Rc::new(list),
            open: false,
            cursor: 0,
            steps: ScrollHandle::new(),
            preview: ScrollHandle::new(),
        })
    }

    fn toggle(&mut self, index: usize) {
        self.selected[index] = !self.selected[index];
        self.cursor = index;
        self.steps.scroll_to_item(index);
    }

    fn addition(&self, before: &str) -> Option<String> {
        let mut body = draft(&self.list, &self.selected)?;
        if !before.is_empty() && !before.ends_with('\n') {
            body.insert(0, '\n');
        }
        Some(body)
    }
}

impl<T> Browser<T> {
    pub(super) fn checklist_key(&mut self, e: &KeyDownEvent, w: &Window) -> bool {
        if e.keystroke.modifiers.modified() {
            return false;
        }
        let Some(c) = self.source.as_mut().and_then(|s| s.checklist.as_mut()) else {
            return false;
        };
        let key = e.keystroke.key.as_str();
        if self.source_focus.is_focused(w) {
            if let Some(next) = move_cursor(key, c.cursor, c.selected.len()) {
                c.cursor = next;
                c.steps.scroll_to_item(next);
                return true;
            }
            if matches!(key, "space" | "enter") && !e.is_held {
                c.toggle(c.cursor);
                return true;
            }
        } else if self.results_focus.is_focused(w) {
            let mut offset = c.preview.offset();
            let height = c.preview.bounds().size.height;
            let bottom = -c.preview.max_offset().y;
            offset.y = match key {
                "up" => offset.y + px(20.),
                "down" => offset.y - px(20.),
                "pageup" => offset.y + height,
                "pagedown" => offset.y - height,
                "home" => px(0.),
                "end" => bottom,
                _ => return false,
            }
            .clamp(bottom, px(0.));
            c.preview.set_offset(offset);
            return true;
        }
        false
    }
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn open_checklist(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.sheet.is_some()
            || self.editor.marked(cx)
            || self.files_marked(cx)
            || self.recording.is_some()
        {
            return;
        }
        let Some(b) = &mut self.files else { return };
        let Some(src) = &mut b.source else { return };
        let Some(c) = &mut src.checklist else { return };
        if src.jumping
            || Pin::current(&self.key, &self.here.draft, self.port.borrow().model()).as_ref()
                != Some(&b.pin)
        {
            return;
        }
        b.error = None;
        c.open = true;
        w.focus(&b.source_focus, cx);
        self.interrupt();
        cx.notify();
    }

    fn add_steps(
        &mut self,
        list: &Rc<Checklist>,
        expected: &str,
        token: &editor::Token,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let Some(b) = &self.files else { return };
        let Some(c) = b.source.as_ref().and_then(|s| s.checklist.as_ref()) else {
            return;
        };
        // Match this exact opened file, selection, live base and editor revision.
        if !c.open
            || !Rc::ptr_eq(&c.list, list)
            || self.sheet.is_some()
            || self.recording.is_some()
            || self.busy()
            || self.files_marked(cx)
            || self.editor.marked(cx)
            || self.here.draft.oversized()
            || self.editor.text(cx) != self.here.draft.text
            || Pin::current(&self.key, &self.here.draft, self.port.borrow().model()).as_ref()
                != Some(&b.pin)
            || c.addition(self.editor.text(cx)).as_deref() != Some(expected)
        {
            return;
        }
        if self.editor.append(token, expected, w, cx) {
            self.interrupt();
            self.files = None;
            self.editor.focus(w, cx);
            self.changed(cx);
            self.here.checklist_added = Some(self.editor.token(cx));
        } else if let Some(b) = &mut self.files {
            b.error = Some("The draft changed. Review it and try again.".into());
            cx.notify();
        }
    }

    pub(super) fn checklist_view(
        &self,
        b: &Browser<P::Ticket>,
        c: &Choices,
        wide: bool,
        cx: &Cx<P>,
    ) -> Div {
        let mut steps = column()
            .id("checklist-steps")
            .debug_selector(|| "checklist-steps".into())
            .track_focus(&b.source_focus)
            .role(Aria::List)
            .aria_label("Checklist steps")
            .aria_description("Arrow keys move. Space or Return selects a step.")
            .track_scroll(&c.steps)
            .overflow_y_scroll()
            .min_h_0()
            .flex_1()
            .gap(px(3.))
            .rounded(px(6.))
            .border_1()
            .border_color(rgb(RULE))
            .focus_visible(|s| s.border_color(rgb(INK)))
            .bg(rgb(0xfffefa))
            .p(px(4.));
        for (i, title) in c.list.steps.iter().enumerate() {
            let selected = c.selected[i];
            let list = c.list.clone();
            steps = steps.child(
                row()
                    .id(("checklist-step", i))
                    .role(Aria::ListItem)
                    .aria_label(title.clone())
                    .aria_position_in_set(i + 1)
                    .aria_size_of_set(c.selected.len())
                    .aria_selected(selected)
                    .flex_none()
                    .items_start()
                    .py(px(8.))
                    .px(px(9.))
                    .rounded(px(4.))
                    .border_1()
                    .border_color(gpui::transparent_black())
                    .cursor_pointer()
                    .when(selected, |s| s.bg(rgb(SELECTED)))
                    .when(i == c.cursor, |s| {
                        s.border_color(rgb(EDGE)).aria_active_descendant()
                    })
                    .hover(|s| s.border_color(rgb(INK)))
                    .child(
                        row()
                            .flex_none()
                            .mt(px(2.))
                            .size(px(16.))
                            .rounded(px(4.))
                            .border_1()
                            .border_color(rgb(EDGE))
                            .justify_center()
                            .when(selected, |s| {
                                s.bg(rgb(INK))
                                    .border_color(rgb(INK))
                                    .child(icon(Glyph::Check).size(px(13.)).text_color(rgb(PAPER)))
                            }),
                    )
                    .child(div().flex_1().min_w_0().child(title.clone()))
                    .on_click(cx.listener(move |p, _, w, cx| {
                        if p.editor.marked(cx) || p.files_marked(cx) {
                            return;
                        }
                        if let Some(b) = &mut p.files
                            && let Some(c) = b.source.as_mut().and_then(|s| s.checklist.as_mut())
                            && c.open
                            && Rc::ptr_eq(&c.list, &list)
                        {
                            c.toggle(i);
                            b.error = None;
                            w.focus(&b.source_focus, cx);
                            cx.notify();
                        }
                    })),
            );
        }

        let before = self.editor.text(cx);
        let addition = c.addition(before);
        let too_long = addition
            .as_ref()
            .is_some_and(|text| before.len() + text.len() > MAX_TEXT_BYTES);
        let enabled = addition.is_some()
            && !too_long
            && !self.busy()
            && !self.editor.marked(cx)
            && self.recording.is_none()
            && !self.here.draft.oversized();
        let preview = column()
            .id("checklist-preview")
            .debug_selector(|| "checklist-preview".into())
            .role(Aria::Group)
            .aria_label("Request preview")
            .track_focus(&b.results_focus)
            .track_scroll(&c.preview)
            .overflow_y_scroll()
            .min_h_0()
            .flex_1()
            .when(!wide, |s| s.max_h(px(114.)))
            .rounded(px(6.))
            .border_1()
            .border_color(rgb(RULE))
            .focus_visible(|s| s.border_color(rgb(INK)))
            .bg(rgb(WASH))
            .p(px(12.))
            .gap(px(4.))
            .child(
                note("What will be added")
                    .flex_none()
                    .font_weight(FontWeight::MEDIUM),
            )
            .child(
                div().flex_none().child(words(
                    addition
                        .as_deref()
                        .map_or("Choose steps to preview the text.", |text| {
                            text.trim_start_matches('\n')
                        }),
                )),
            );
        let count = c.selected.iter().filter(|&&v| v).count();
        let token = self.editor.token(cx);
        let list = c.list.clone();
        let add = primary(
            control(
                "add-checklist",
                "Add to request",
                enabled,
                cx.listener(move |p, _, w, cx| {
                    if let Some(text) = &addition {
                        p.add_steps(&list, text, &token, w, cx);
                    }
                }),
            ),
            enabled,
        )
        .debug_selector(|| "add-checklist".into());
        let issue = if too_long {
            Some("Shorten the draft or choose fewer steps to fit 16 KiB.")
        } else {
            b.error.as_deref()
        };
        let content = column()
            .flex_1()
            .min_h_0()
            .max_w(px(1000.))
            .w_full()
            .child(
                div()
                    .id("checklist-title")
                    .role(Aria::Heading)
                    .aria_level(2)
                    .aria_label(c.list.title.clone())
                    .flex_none()
                    .text_size(px(19.))
                    .line_height(px(25.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(c.list.title.clone()),
            )
            .child(
                note("Choose steps for your draft. Use ↑ ↓ to move and Space to select.")
                    .flex_none(),
            )
            .child(
                column()
                    .flex_1()
                    .min_h_0()
                    .when(wide, |s| s.flex_row())
                    .child(steps)
                    .child(preview),
            )
            .children(issue.map(|text| note(text).text_color(rgb(RED)).flex_none()))
            .child(
                row()
                    .flex_none()
                    .child(note(format!("{count} of {} selected", c.selected.len())).flex_1())
                    .child(add),
            );
        column()
            .flex_1()
            .min_h_0()
            .items_center()
            .px(px(if wide { 24. } else { 14. }))
            .py(px(if wide { 18. } else { 10. }))
            .child(content)
    }
}
