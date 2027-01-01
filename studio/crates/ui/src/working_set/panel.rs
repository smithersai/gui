//! Drawing the Working Set: one floating panel with its tabs, the Tray and Rules chips inside
//! the composer, the label overlay, the sequence hint and the personal arrangement of composer
//! controls. Nothing here changes state while drawing. An empty Working Set draws nothing, so
//! Studio's layout keeps its exact rectangles.

use gpui::{
    AnyElement, Div, ElementId, FontWeight, Role as Aria, SharedString, Stateful, div, prelude::*,
    px, rgb,
};
use studio_model::Model;

use super::compare::{Presence, Side};
use super::items::{self, Dismiss, Scope, Severity, Stop};
use super::overlay::{self, Overlay};
use super::recipes::{Kind as ParamKind, Node as PlanNode, Op, ParamValue};
use super::tray::{self, BlockKind, FileState, Role};
use super::view::{Editing, Input, PANEL, Placement, TRAY_NEEDS_FOLLOW_UP, Tab, leaf_key};
use super::{Verb, desk::ListSettings};
use crate::controls::*;
use crate::surface::layout::{Node, Rect};
use crate::surface::render::{Frame, SlotItem};
use crate::surface::slots::{self, Content, Entry, SlotName};
use crate::{Cx, Port, WorkingPage};

/// How far each float that opens without a place of its own sits from the one below it.
const CASCADE: f32 = 28.;

/// Picker rows drawn at once, in a window that follows the cursor.
pub(crate) const PICKER_ROWS: usize = 40;

/// The slots a person can arrange, with the name Layout shows. The title row and the palette
/// belong to Studio.
const ARRANGEABLE: [(SlotName, &str); 5] = [
    (SlotName::Composer, "Request"),
    (SlotName::Rail, "Rail"),
    (SlotName::Run, "Run"),
    (SlotName::Beside, "Beside"),
    (SlotName::Settings, "Settings"),
];

const SHEET: u32 = 0xfffefa;
const SELECTED: u32 = 0xe3e2d9;

fn name(parts: &[&str]) -> ElementId {
    ElementId::Name(SharedString::from(format!("ws-{}", parts.join("-"))))
}

fn chip(label: String) -> Div {
    div()
        .flex_none()
        .rounded(px(4.))
        .px(px(5.))
        .text_size(px(11.))
        .line_height(px(16.))
        .border_1()
        .border_color(rgb(RULE))
        .child(label)
}

/// A heading inside the panel that a screen reader reads. Each call site names its own text.
#[track_caller]
fn section(title: &str) -> Div {
    small()
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgb(INK))
        .child(words(title.to_owned()))
}

fn severity_color(severity: Severity) -> u32 {
    match severity {
        Severity::Decision => GOLD,
        Severity::Failure | Severity::Error => RED,
        Severity::Completion => GREEN,
        _ => DIM,
    }
}

impl<P: Port> WorkingPage<P> {
    /// Layers above the page: the floating panel, the labels and the sequence hint.
    pub(crate) fn working_layers(
        &self,
        frame: &Frame,
        model: &Model,
        cx: &Cx<P>,
    ) -> Vec<AnyElement> {
        let mut out = Vec::new();
        // Floats draw lowest first. Each is one entity that only moves here, and a native part
        // is drawn here before the layout, so the layout shows where it went instead of a copy.
        let default = Overlay::default();
        let geometry = if self.surfaces.safe {
            &default
        } else {
            &self.working.desk.overlay
        };
        let mut open: Vec<String> = self.working.floating.open().map(str::to_owned).collect();
        if self.working.panel.is_some() && !open.iter().any(|id| id == PANEL) {
            open.insert(0, PANEL.to_owned());
        }
        let mut stacked = 0.;
        for id in &open {
            let placed = geometry
                .floats
                .get(id)
                .and_then(|f| *f.get(frame.class))
                .is_some();
            let mut rect = geometry.float_rect(id, frame.class, frame.body);
            if !placed {
                // Floats without a place of their own cascade, so none hides another entirely.
                rect.x -= stacked;
                rect.y -= stacked;
                rect = overlay::clamp(rect, frame.body);
            }
            let layer = if id == PANEL {
                self.working.panel.is_some().then(|| {
                    self.working_panel(rect, frame, model, cx)
                        .into_any_element()
                })
            } else if self.surfaces.safe {
                None
            } else {
                self.working_leaf_float(id, rect, frame, model, cx)
            };
            // Only a float that is drawn moves the next one along, so a float waiting for a
            // layout with a place for it leaves no gap.
            if let Some(layer) = layer {
                out.push(layer);
                if !placed {
                    stacked += CASCADE;
                }
            }
        }
        if let Some(labels) = &self.working.labels {
            let mut hud = column()
                .id("ws-labels")
                .role(Aria::Status)
                .aria_label("Labels. Type two letters. m marks a part, s swaps, Return gathers rows, Esc cancels.")
                .absolute()
                .left(px(frame.body.x + 12.))
                .top(px(frame.body.y + 12.))
                // It stays inside the body at every width, 390 points included.
                .max_w(px(360_f32.min((frame.body.w - 24.).max(0.))))
                .p(px(10.))
                .gap(px(4.))
                .rounded(px(8.))
                .bg(rgb(INK))
                .text_color(rgb(PAPER))
                .text_size(px(12.))
                .child(div().font_weight(FontWeight::SEMIBOLD).child("Labels · Esc cancels"));
            let typed = labels.typed();
            for (label, target) in labels.entries() {
                let dim = typed.is_some_and(|c| !label.starts_with(c));
                let text = match target {
                    super::reach::Target::Part(id) => {
                        // A part with no room on screen now, such as a terminal hidden after
                        // the labels opened, is not offered.
                        let Some(rect) = frame.leaf_rect(id).filter(|r| r.w > 0. && r.h > 0.)
                        else {
                            continue;
                        };
                        let title = frame.leaf_title(id).unwrap_or_else(|| id.clone());
                        let badge = labels.badge(id, rect).unwrap_or_else(|| label.clone());
                        let marked = if labels.marked() == Some(id.as_str()) {
                            " · marked"
                        } else {
                            ""
                        };
                        format!("{badge} · {title}{marked}")
                    }
                    super::reach::Target::Row(key) => {
                        let on = if labels.selected().contains(key) {
                            "✓ "
                        } else {
                            ""
                        };
                        format!("{label} · {on}row")
                    }
                };
                hud = hud.child(div().when(dim, |s| s.opacity(0.4)).child(text));
            }
            if !labels.selected().is_empty() {
                hud = hud.child(div().child(format!(
                    "{} selected · Return gathers",
                    labels.selected().len()
                )));
            }
            out.push(hud.into_any_element());
        }
        if self.working.hinting && !self.working.chords.pending().is_empty() {
            let mac = cx.platform_info().is_mac();
            let now = self.working_mono(cx);
            let lines: Vec<String> = self
                .working
                .chords
                .hint(now)
                .unwrap_or_default()
                .into_iter()
                .map(|(chord, command)| format!("{}  {}", chord.label(mac), command.unwrap_or("…")))
                .collect();
            let started: Vec<String> = self
                .working
                .chords
                .pending()
                .iter()
                .map(|c| c.label(mac))
                .collect();
            out.push(
                column()
                    .id("ws-sequence")
                    .role(Aria::Status)
                    .aria_label(format!("{} then", started.join(" ")))
                    .absolute()
                    .right(px(16.))
                    .bottom(px(16.))
                    .p(px(10.))
                    .gap(px(3.))
                    .rounded(px(8.))
                    .bg(rgb(INK))
                    .text_color(rgb(PAPER))
                    .text_size(px(12.))
                    .font_family("Geist Mono")
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("{} …  Esc cancels", started.join(" "))),
                    )
                    .children(lines.into_iter().map(|line| div().child(line)))
                    .into_any_element(),
            );
        }
        out
    }

    /// Move and Size for a float. Both are kept per width class and stay inside the body.
    fn working_float_tools(
        &self,
        id: &str,
        title: &str,
        frame: &Frame,
        cx: &Cx<P>,
    ) -> Vec<Stateful<Div>> {
        let (class, body) = (frame.class, frame.body);
        let placed = !self.surfaces.safe
            && self
                .working
                .desk
                .overlay
                .floats
                .get(id)
                .is_some_and(|f| f.get(class).is_some());
        let mut tools = vec![
            (Placement::Corner, "Move", "to the next corner"),
            (Placement::Size, "Size", "larger or back"),
        ];
        if placed {
            tools.push((Placement::Reset, "Reset", "to where it opens"));
        }
        tools
            .into_iter()
            .map(|(change, label, what)| {
                let key = id.to_owned();
                button(
                    name(&[label, id]),
                    label,
                    !self.surfaces.safe,
                    cx.listener(move |p, _, _, cx| {
                        p.working_place(&key, class, body, change);
                        cx.notify();
                    }),
                )
                .h(px(28.))
                .aria_label(format!("{label} {title} {what}"))
                .tooltip(tip(format!(
                    "{label} {title} {what}. Kept for {} windows.",
                    class.name()
                )))
            })
            .collect()
    }

    fn working_panel(&self, rect: Rect, frame: &Frame, model: &Model, cx: &Cx<P>) -> Stateful<Div> {
        let tab = self.working.panel.unwrap_or(Tab::Lists);
        let tabs = row()
            .flex_none()
            .flex_wrap()
            .gap(px(2.))
            .children(Tab::ALL.iter().enumerate().map(|(i, t)| {
                let t = *t;
                button(
                    ("ws-tab", i),
                    t.title(),
                    true,
                    cx.listener(move |p, _, w, cx| p.working_open(t, w, cx)),
                )
                .h(px(28.))
                .aria_selected(t == tab)
                .when(t == tab, |s| s.bg(rgb(SELECTED)))
            }))
            .child(div().flex_1())
            .children(self.working_float_tools(PANEL, "Working Set", frame, cx))
            .child(
                button(
                    "ws-close",
                    "Close",
                    true,
                    cx.listener(|p, _, w, cx| p.working_hide(w, cx)),
                )
                .h(px(28.))
                .tooltip(tip("Hide the Working Set  Esc. What you typed stays.")),
            );
        let mut status = row().flex_none().flex_wrap().gap(px(6.));
        if let Some(step) = &self.working.step {
            status = status.child(chip(step.clone()).text_color(rgb(GOLD)));
        }
        if let Some(message) = &self.working.message {
            status = status.child(note(message.clone()).min_w_0().flex_1());
        }
        if let Some(save) = self.working_save_status() {
            status = status.child(self.working_unsaved(&save, cx));
        }
        let body = match tab {
            Tab::Lists => self.working_lists_tab(model, cx),
            Tab::Tray => self.working_tray_tab(cx),
            Tab::Recipes => self.working_recipes_tab(cx),
            Tab::Capture => self.working_capture_tab(cx),
            Tab::Compare => self.working_compare_tab(model, cx),
            Tab::Aside => self.working_aside_tab(cx),
            Tab::Layout => self.working_layout_tab(cx),
        };
        column()
            .id(PANEL)
            .debug_selector(|| "working-set".into())
            .role(Aria::Group)
            .aria_label(format!("Working Set · {}", tab.title()))
            .track_focus(&self.working.focus)
            .absolute()
            .left(px(rect.x))
            .top(px(rect.y))
            .w(px(rect.w))
            .h(px(rect.h))
            .p(px(10.))
            .gap(px(8.))
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(EDGE))
            .bg(rgb(SHEET))
            .shadow_lg()
            .overflow_hidden()
            // A press anywhere on the panel brings it above the parts floating over it, as a
            // press on a floated part does for that part.
            .on_mouse_down(
                gpui::MouseButton::Left,
                cx.listener(|p, _, _, cx| {
                    if p.working.panel.is_some() && p.working.floating.open().last() != Some(PANEL)
                    {
                        p.working.floating.summon(PANEL, None);
                        cx.notify();
                    }
                }),
            )
            .child(tabs)
            .child(status)
            .child(
                div()
                    .id("ws-body")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(body),
            )
    }

    /// Why the Working Set's changes are not on the disk, with Retry when asking again can help.
    /// It stays until a save works.
    fn working_unsaved(&self, save: &super::desk::SaveStatus, cx: &Cx<P>) -> Stateful<Div> {
        let sentence = save.sentence();
        let mut out = row()
            .id("ws-unsaved")
            .role(Aria::Status)
            .aria_label(format!("Not saved. {sentence}"))
            .gap(px(6.))
            .min_w_0()
            .flex_1()
            .child(
                chip("Not saved".into())
                    .text_color(rgb(RED))
                    .border_color(rgb(RED)),
            )
            .child(note(sentence).min_w_0().flex_1());
        if save.retryable() {
            out = out.child(
                button(
                    "ws-save-retry",
                    "Retry",
                    true,
                    cx.listener(|p, _, _, cx| p.working_retry_save(cx)),
                )
                .h(px(24.))
                .tooltip(tip("Save the Working Set again now")),
            );
        }
        out
    }

    /// A summonable leaf floating above the page: a frame with its title, Move, Size and Dock,
    /// around the very part the layout would draw. `None` while this layout has no such leaf.
    fn working_leaf_float(
        &self,
        id: &str,
        rect: Rect,
        frame: &Frame,
        model: &Model,
        cx: &Cx<P>,
    ) -> Option<AnyElement> {
        let (title, content) = self.surface_floated(id, frame, model, rect.w, cx)?;
        let key = id.to_owned();
        let raise = key.clone();
        let dock = key.clone();
        let selector = format!("float-{id}");
        let mut layer = column()
            .id(name(&["float", id]))
            .debug_selector(move || selector)
            .role(Aria::Group)
            .aria_label(format!("{title} · floating"))
            .aria_description("Move, Size and Dock are in its title. Esc on the title docks it.")
            .absolute()
            .left(px(rect.x))
            .top(px(rect.y))
            .w(px(rect.w))
            .h(px(rect.h))
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(EDGE))
            .bg(rgb(SHEET))
            .shadow_lg()
            .overflow_hidden()
            .on_mouse_down(
                gpui::MouseButton::Left,
                cx.listener(move |p, _, _, cx| {
                    if p.working.floating.is_open(&raise) {
                        p.working.floating.summon(&raise, None);
                        cx.notify();
                    }
                }),
            );
        if let Some(handle) = self.working.leaf_focus.get(&key) {
            layer = layer.track_focus(handle);
        }
        let head = row()
            .flex_none()
            .flex_wrap()
            .gap(px(2.))
            .px(px(8.))
            .py(px(4.))
            .border_b_1()
            .border_color(rgb(RULE))
            .child(
                small()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(INK))
                    .child(title.clone()),
            )
            .children(self.working_float_tools(id, &title, frame, cx))
            .child(
                button(
                    name(&["dock", id]),
                    "Dock",
                    true,
                    cx.listener(move |p, _, w, cx| p.working_dock_leaf(&dock, w, cx)),
                )
                .h(px(28.))
                .aria_label(format!("Dock {title}"))
                .tooltip(tip(format!("Put {title} back in its place  ⌥⌘F"))),
            );
        Some(
            layer
                .child(head)
                .child(content.flex_1().min_h_0())
                .into_any_element(),
        )
    }

    /// What a floated leaf's place in the layout shows: where it went and how to bring it back.
    pub(crate) fn working_placeholder(&self, node: &Node, cx: &Cx<P>) -> Div {
        let dock = leaf_key(node).unwrap_or_default();
        let title = node.label();
        let selector = format!("floated-{dock}");
        div()
            .flex()
            .flex_col()
            .min_w_0()
            .min_h_0()
            .overflow_hidden()
            .debug_selector(move || selector)
            .child(
                row()
                    .id(name(&["floated", &node.id]))
                    .role(Aria::Status)
                    .aria_label(format!("{title} floats above the page"))
                    .flex_wrap()
                    .gap(px(6.))
                    .px(px(14.))
                    .py(px(6.))
                    .child(
                        note(format!("{title} floats above the page."))
                            .min_w_0()
                            .flex_1(),
                    )
                    .child(
                        button(
                            name(&["dock-here", &node.id]),
                            "Dock",
                            true,
                            cx.listener(move |p, _, w, cx| p.working_dock_leaf(&dock, w, cx)),
                        )
                        .h(px(26.))
                        .aria_label(format!("Dock {title} here")),
                    ),
            )
    }

    /// More for a slot's entries that the person hid, or that have no room. It opens them in
    /// place, and the palette lists the buttons among them too.
    pub(crate) fn working_more_button(
        &self,
        slot: SlotName,
        count: usize,
        compact: bool,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let open = self.working.more.contains(&slot);
        let label = format!(
            "{} · {}",
            if open { "Less" } else { "More" },
            if count == 1 {
                "1 item".to_owned()
            } else {
                format!("{count} items")
            }
        );
        let toggle = cx.listener(move |p, _, _, cx| p.working_toggle_more(slot, cx));
        let id = name(&["more", slot.name()]);
        let control = if compact {
            tool(id, label.clone(), Glyph::More, true, toggle)
        } else {
            button(id, label.clone(), true, toggle).h(px(26.))
        };
        control.aria_expanded(open).tooltip(tip(format!(
            "{label}. Arrange them in Working Set › Layout."
        )))
    }

    // Lists.

    fn working_lists_tab(&self, model: &Model, cx: &Cx<P>) -> Div {
        let mut out = column().gap(px(8.));
        let spec = &self.surfaces.bundle().manifest.working;
        for (i, problem) in spec.problems.iter().enumerate() {
            out = out.child(
                column()
                    .id(("ws-problem", i))
                    .debug_selector(|| "surface-error".into())
                    .p(px(8.))
                    .rounded(px(6.))
                    .border_1()
                    .border_color(rgb(RED))
                    .bg(rgb(0xfff4f1))
                    .child(note(problem.clone()).text_color(rgb(RED))),
            );
        }
        let now = self.working_now(cx);
        let scope = &self.working.desk.scope;
        let scope_label = match scope {
            Scope::All => "Scope · All work",
            Scope::Highest => "Scope · Most urgent",
            Scope::Task(_) => "Scope · This task",
        };
        let next_scope = match (scope, &self.key) {
            (Scope::All, _) => Scope::Highest,
            (Scope::Highest, Some(task)) => Scope::Task(task.clone()),
            _ => Scope::All,
        };
        out = out.child(
            row()
                .flex_wrap()
                .gap(px(4.))
                .child(
                    button(
                        "ws-next",
                        "Next",
                        true,
                        cx.listener(|p, _, w, cx| p.working_verb(Verb::Next, None, w, cx)),
                    )
                    .tooltip(tip("Next item that needs you  F2")),
                )
                .child(
                    button(
                        "ws-prev",
                        "Previous",
                        true,
                        cx.listener(|p, _, w, cx| p.working_verb(Verb::Previous, None, w, cx)),
                    )
                    .tooltip(tip("Previous item  ⇧F2")),
                )
                .child(
                    button(
                        "ws-unread",
                        "Unread",
                        true,
                        cx.listener(|p, _, w, cx| p.working_verb(Verb::Unread, None, w, cx)),
                    )
                    .tooltip(tip("Most urgent unread item  ⇧⌘U")),
                )
                .child(
                    button(
                        "ws-back",
                        "Back",
                        true,
                        cx.listener(|p, _, w, cx| p.working_verb(Verb::Back, None, w, cx)),
                    )
                    .tooltip(tip("Jump back  ⌃−")),
                )
                .child(
                    button(
                        "ws-forward",
                        "Forward",
                        true,
                        cx.listener(|p, _, w, cx| p.working_verb(Verb::Forward, None, w, cx)),
                    )
                    .tooltip(tip("Jump forward  ⌃⇧−")),
                )
                .child(button(
                    "ws-scope",
                    scope_label,
                    true,
                    cx.listener(move |p, _, _, cx| {
                        p.working.desk.scope = next_scope.clone();
                        p.working.desk.touch();
                        p.working_save();
                        cx.notify();
                    }),
                )),
        );
        // Every task's badge, most urgent first, for the cross-task jump.
        let mut badges: Vec<(String, items::Badge)> = model
            .tasks()
            .iter()
            .map(|t| (t.id.clone(), self.working.desk.board.badge(&t.id, now)))
            .filter(|(_, b)| b.unread > 0)
            .collect();
        badges.sort_by_key(|(_, b)| std::cmp::Reverse(b.unread));
        if !badges.is_empty() {
            let mut needs = column().gap(px(2.)).child(section("Needs you"));
            for (i, (task, badge)) in badges.iter().take(6).enumerate() {
                let title = model
                    .task(task)
                    .map(|t| self.workspace.task_title(t, model).to_owned())
                    .unwrap_or_default();
                let top = badge.top.clone();
                needs = needs.child(
                    hit(
                        ("ws-badge", i),
                        format!("{title} · {} unread · {}", badge.unread, badge.reason),
                        top.is_some(),
                        cx.listener(move |p, _, w, cx| {
                            if let Some(stop) = top.clone() {
                                p.working_go(stop, false, w, cx);
                            }
                        }),
                    )
                    .justify_start()
                    .hover(|s| s.bg(rgb(WASH)))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .child(format!("{} · {}", badge.unread, badge.reason)),
                    )
                    .child(div().flex_1())
                    .child(small().truncate().child(title)),
                );
            }
            out = out.child(needs);
        }
        let Some(task) = self.key.clone() else {
            return out.child(note(
                "Open a task to see its lists. Notes, captures and overlaps collect here.",
            ));
        };
        let Some(desk) = self.working.desk.board.tasks.get(&task) else {
            return out.child(note(
                "Nothing needs attention in this task. Press c on a changed line to add a note.",
            ));
        };
        let shown = self.working.shown_list(&task);
        let mut lists = row().flex_wrap().gap(px(3.));
        for (i, (id, list)) in desk.lists.iter().enumerate() {
            let unread = list.unread(now);
            let label = if unread > 0 {
                format!("{} · {unread}", list.spec.title)
            } else {
                list.spec.title.clone()
            };
            let id = id.clone();
            let selected = shown.as_deref() == Some(id.as_str());
            lists = lists.child(
                // The list comes with its own cursor, so its keys never act on another list's row.
                button(
                    ("ws-list", i),
                    label,
                    true,
                    cx.listener(move |p, _, _, cx| p.working_show_list(&id, cx)),
                )
                .h(px(26.))
                .aria_selected(selected)
                .when(selected, |s| s.bg(rgb(SELECTED))),
            );
        }
        out = out.child(lists).child(note(
            "⌥⌘[ and ⌥⌘] walk this task's recent lists. j and k move, Return goes, g gathers.",
        ));
        let Some(list_id) = shown else { return out };
        let Some(list) = desk.lists.get(&list_id) else {
            return out;
        };
        out = out.child(self.working_list_settings(&list_id, cx));
        let rows = list.rows();
        if rows.is_empty() {
            out = out.child(note("This list is clear."));
        }
        let labels = self.working.labels.as_ref();
        for (i, item) in rows.iter().enumerate() {
            let stop = Stop::new(&task, &list_id, &item.key);
            let selected = self.working.cursor.as_ref() == Some(&stop);
            let label = labels.and_then(|l| {
                l.label(&super::reach::Target::Row(item.key.clone()))
                    .map(str::to_owned)
            });
            let picked = labels.is_some_and(|l| l.selected().contains(&item.key));
            let mut line = format!(
                "{}{}",
                item.severity.label(),
                if item.count > 1 {
                    format!(" ×{}", item.count)
                } else {
                    String::new()
                }
            );
            if item.changed {
                line.push_str(" · changed");
            }
            if item.stale {
                line.push_str(" · stale");
            }
            if item.state == items::State::Acked {
                line.push_str(" · acknowledged");
            }
            if item.is_snoozed(now) {
                line.push_str(" · snoozed");
            }
            let place = item.location.label();
            let select = stop.clone();
            let go = stop.clone();
            let gather = stop.clone();
            let ack = stop.clone();
            let dismiss = stop.clone();
            let snooze = stop.clone();
            let mut entry = column()
                .id(("ws-row", i))
                .role(Aria::Group)
                .aria_label(format!(
                    "{} · {}{}",
                    item.reason(),
                    place,
                    if selected { " · selected" } else { "" }
                ))
                .aria_selected(selected)
                .gap(px(2.))
                .p(px(6.))
                .rounded(px(5.))
                .when(selected, |s| s.bg(rgb(SELECTED)))
                .when(picked, |s| s.border_1().border_color(rgb(INK)))
                .cursor_pointer()
                .on_click(cx.listener(move |p, _, w, cx| {
                    w.focus(&p.working.focus, cx);
                    p.working_select(Some(select.clone()), cx);
                }))
                .child(
                    row()
                        .gap(px(6.))
                        .children(label.map(|l| chip(l).bg(rgb(0xffda45))))
                        .child(div().flex_none().size(px(7.)).rounded(px(4.)).bg(rgb(
                            if item.is_unread(now) {
                                severity_color(item.severity)
                            } else {
                                RULE
                            },
                        )))
                        .child(
                            small()
                                .flex_none()
                                .text_color(rgb(severity_color(item.severity)))
                                .child(line),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .child(item.title.clone()),
                        ),
                );
            if !place.is_empty() {
                entry = entry.child(small().truncate().font_family("Geist Mono").child(place));
            }
            if list_id == items::NOTES
                && let Some(note_text) = self
                    .working
                    .desk
                    .board
                    .notes(&task)
                    .iter()
                    .find(|n| n.key == item.key)
                    .map(|n| n.body.clone())
            {
                let key = item.key.clone();
                entry = entry.child(
                    row()
                        .gap(px(4.))
                        .child(
                            note(if note_text.is_empty() {
                                "No words yet.".to_owned()
                            } else {
                                note_text.clone()
                            })
                            .min_w_0()
                            .flex_1(),
                        )
                        .child(button(
                            ("ws-edit-note", i),
                            "Edit",
                            true,
                            cx.listener(move |p, _, w, cx| {
                                // An aside being written keeps its question for the Aside tab.
                                p.working_edit(
                                    Some(Editing::Note(key.clone())),
                                    Some(note_text.as_str()),
                                    w,
                                    cx,
                                );
                                p.working_focus_input(Input::Text, w, cx);
                                cx.notify();
                            }),
                        )),
                );
            }
            if selected {
                entry = entry.child(
                    row()
                        .flex_wrap()
                        .gap(px(3.))
                        .child(
                            button(
                                ("ws-go", i),
                                "Go",
                                true,
                                cx.listener(move |p, _, w, cx| {
                                    p.working_go(go.clone(), false, w, cx)
                                }),
                            )
                            .tooltip(tip("Reveal it and remember where you were  Return")),
                        )
                        .child(
                            button(
                                ("ws-gather", i),
                                "Gather",
                                true,
                                cx.listener(move |p, _, _, cx| {
                                    p.working_gather(std::slice::from_ref(&gather), cx)
                                }),
                            )
                            .tooltip(tip("Add it to the Tray  g")),
                        )
                        .child(
                            button(
                                ("ws-ack", i),
                                "Acknowledge",
                                true,
                                cx.listener(move |p, _, _, cx| p.working_mark(&ack, "ack", cx)),
                            )
                            .tooltip(tip("Keep it listed and read until it changes  a")),
                        )
                        .child(
                            button(
                                ("ws-dismiss", i),
                                "Dismiss",
                                true,
                                cx.listener(move |p, _, _, cx| {
                                    p.working_mark(&dismiss, "dismiss", cx)
                                }),
                            )
                            .tooltip(tip("Hide it until it changes  d")),
                        )
                        .child(
                            button(
                                ("ws-snooze", i),
                                "Snooze 1 h",
                                true,
                                cx.listener(move |p, _, _, cx| {
                                    p.working_mark(&snooze, "snooze", cx)
                                }),
                            )
                            .tooltip(tip("Leave it out of badges for an hour  z")),
                        ),
                );
            }
            out = out.child(entry);
        }
        if let Some(Editing::Note(_)) = &self.working.editing
            && let Some(field) = self.working.input(Input::Text)
        {
            out = out.child(
                column()
                    .gap(px(4.))
                    .child(section("Note"))
                    .child(div().border_1().border_color(rgb(EDGE)).rounded(px(5.)).child(field.clone()))
                    .child(note("⌘↩ saves the note. Gather notes with ⌥⌘↩. A note counts as sent only after a real send.")),
            );
        }
        out.child(self.working_follow_pane(cx))
    }

    fn working_list_settings(&self, list: &str, cx: &Cx<P>) -> Div {
        let settings = self.working.desk.settings(list);
        let current = self
            .key
            .as_ref()
            .and_then(|t| self.working.desk.board.list(t, list))
            .map(|l| {
                (
                    l.spec.dismiss,
                    l.spec.silent.contains(&Severity::Completion),
                )
            })
            .unwrap_or((Dismiss::Click, false));
        let mut out = row()
            .flex_wrap()
            .gap(px(3.))
            .child(small().child("Read on"));
        for (i, (dismiss, label)) in [
            (Dismiss::View, "view"),
            (Dismiss::Click, "click"),
            (Dismiss::Type, "type"),
            (Dismiss::Manual, "manual"),
        ]
        .into_iter()
        .enumerate()
        {
            let id = list.to_owned();
            let base = settings.clone();
            out = out.child(
                button(
                    ("ws-dismiss-mode", i),
                    label,
                    true,
                    cx.listener(move |p, _, _, cx| {
                        p.working.desk.set_settings(
                            &id,
                            ListSettings {
                                dismiss: Some(dismiss),
                                ..base.clone()
                            },
                        );
                        p.working_save();
                        cx.notify();
                    }),
                )
                .h(px(24.))
                .aria_selected(current.0 == dismiss)
                .when(current.0 == dismiss, |s| s.bg(rgb(SELECTED))),
            );
        }
        let id = list.to_owned();
        let silent = current.1;
        out.child(
            button(
                "ws-silent",
                if silent {
                    "Completions silent"
                } else {
                    "Completions badge"
                },
                true,
                cx.listener(move |p, _, _, cx| {
                    let mut settings = p.working.desk.settings(&id);
                    settings.silent = if silent {
                        Some(Vec::new())
                    } else {
                        Some(vec![Severity::Completion])
                    };
                    p.working.desk.set_settings(&id, settings);
                    p.working_save();
                    cx.notify();
                }),
            )
            .h(px(24.))
            .aria_selected(silent),
        )
    }

    fn working_follow_pane(&self, cx: &Cx<P>) -> Div {
        let frozen = self.working.follow.frozen();
        let mut pane = column()
            .gap(px(2.))
            .p(px(6.))
            .rounded(px(5.))
            .border_1()
            .border_color(rgb(RULE))
            .child(
                row()
                    .child(section(if frozen { "Follow · frozen" } else { "Follow" }))
                    .child(div().flex_1())
                    .child(
                        button(
                            "ws-freeze",
                            if frozen { "Release" } else { "Freeze" },
                            true,
                            cx.listener(|p, _, _, cx| p.working_freeze(cx)),
                        )
                        .h(px(24.))
                        .tooltip(tip("Hold this preview  Space")),
                    ),
            );
        match &self.working.preview {
            Some(preview) if self.working.cursor.as_ref() == Some(&preview.stop) || frozen => {
                pane = pane.child(
                    small()
                        .font_family("Geist Mono")
                        .truncate()
                        .child(preview.path.clone()),
                );
                for (i, text) in preview.lines.iter().enumerate() {
                    let number = preview.first + i;
                    let here = preview.at == Some(number);
                    pane = pane.child(
                        div()
                            .font_family("Geist Mono")
                            .text_size(px(12.))
                            .line_height(px(17.))
                            .truncate()
                            .when(here, |s| s.bg(rgb(0xfff1cb)))
                            .child(format!("{number:>5}  {text}")),
                    );
                }
            }
            _ => {
                pane = pane.child(note(
                    "Select an item in a file to preview it here. Focus stays in the list.",
                ))
            }
        }
        pane
    }

    // Tray.

    fn working_tray_tab(&self, cx: &Cx<P>) -> Div {
        let key = self.key.clone();
        let tray = self.working.desk.tray(&key);
        let mut out = column().gap(px(10.));
        // Add files: the picker over the approved listing. Rows listed at another repository or
        // revision are never drawn, even while the Tray stays open across a task switch.
        let mut add = column().gap(px(4.)).child(section("Add files"));
        if let Some(field) = self.working.input(Input::Find) {
            add = add.child(
                div()
                    .border_1()
                    .border_color(rgb(EDGE))
                    .rounded(px(5.))
                    .child(field.clone()),
            );
        }
        if let Some(picker) = self.working_shown_picker() {
            let rows = picker.rows();
            let window = super::view::picker_window(picker.cursor(), rows.len(), PICKER_ROWS);
            for (i, path) in rows
                .iter()
                .enumerate()
                .skip(window.start)
                .take(window.len())
            {
                let at = i == picker.cursor();
                let on = picker.is_selected(path);
                let toggled = path.clone();
                add = add.child(
                    hit(
                        ("ws-pick", i),
                        path.clone(),
                        true,
                        cx.listener(move |p, _, _, cx| {
                            if let Some(picker) = &mut p.working.picker {
                                picker.toggle_path(&toggled);
                            }
                            cx.notify();
                        }),
                    )
                    .justify_start()
                    .h(px(26.))
                    .aria_selected(on)
                    .when(at, |s| s.bg(rgb(SELECTED)))
                    .child(small().flex_none().child(if on { "✓" } else { " " }))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .font_family("Geist Mono")
                            .text_size(px(12.))
                            .child(path.clone()),
                    ),
                );
            }
            if rows.len() > window.len() {
                add = add.child(note(format!(
                    "Rows {}–{} of {} · ↑↓ moves",
                    window.start + 1,
                    window.end,
                    rows.len()
                )));
            }
            const CUE: &str = "Tab selects · ⇧↑↓ ranges · ⌘I inverts visible · ⌘↩ adds";
            add = add.child(note(
                picker
                    .summary()
                    .map_or_else(|| CUE.to_owned(), |s| format!("{s} · {CUE}")),
            ));
            let count = picker.selection().len();
            if count > 0 {
                let label = if count == 1 {
                    "Add 1 file to Tray".to_owned()
                } else {
                    format!("Add {count} files to Tray")
                };
                add = add.child(
                    primary(
                        control(
                            "ws-pick-add",
                            label,
                            true,
                            cx.listener(|p, _, w, cx| p.working_picker_add(w, cx)),
                        ),
                        true,
                    )
                    .tooltip(tip("Add the selection as references. Nothing is sent.  ⌘↩")),
                );
            }
            if let Some((path, lines)) = self.working_shown_preview()
                && picker.current() == Some(path.as_str())
            {
                let mut pane = column()
                    .p(px(6.))
                    .rounded(px(5.))
                    .bg(rgb(WASH))
                    .child(small().truncate().child(format!("{path} · ⌥↑ ⌥↓ scroll")));
                for (i, line) in lines
                    .iter()
                    .enumerate()
                    .skip(picker.preview_offset())
                    .take(8)
                {
                    pane = pane.child(
                        div()
                            .font_family("Geist Mono")
                            .text_size(px(12.))
                            .line_height(px(17.))
                            .truncate()
                            .child(format!("{:>5}  {line}", i + 1)),
                    );
                }
                add = add.child(pane);
            }
        }
        add = add.child(note(
            "Type @folder/ and press Return to add a folder as references.",
        ));
        out = out.child(add);
        // An untouched Tray still reaches its rules and the presets that fill it.
        let Some(tray) = tray else {
            return out
                .child(note(
                    "The Tray is empty. What you gather here is exactly what the next send adds.",
                ))
                .child(self.working_rules_section(cx))
                .child(self.working_presets(false, cx));
        };
        // Budget and Fit.
        let estimate = tray.estimate();
        let mut budget = column().gap(px(4.)).child(section("Budget"));
        if let Some(field) = self.working.input(Input::Budget) {
            budget = budget.child(
                div()
                    .border_1()
                    .border_color(rgb(EDGE))
                    .rounded(px(5.))
                    .child(field.clone()),
            );
        }
        let over = estimate.over_by();
        budget =
            budget.child(note(estimate.label()).when(over.is_some(), |s| s.text_color(rgb(RED))));
        if let Err(blocked) = tray.check() {
            budget = budget.child(note(blocked.to_string()).text_color(rgb(RED)));
        }
        budget = budget.child(
            row()
                .gap(px(4.))
                .child(
                    button(
                        "ws-fit",
                        "Fit",
                        over.is_some(),
                        cx.listener(|p, _, _, cx| {
                            p.working_fit();
                            cx.notify();
                        }),
                    )
                    .tooltip(tip("Propose sending the largest references as signatures")),
                )
                .when(self.working.fit.is_some(), |s| {
                    s.child(primary(
                        control(
                            "ws-fit-apply",
                            "Apply Fit",
                            true,
                            cx.listener(|p, _, _, cx| p.working_apply_fit(cx)),
                        ),
                        true,
                    ))
                    .child(button(
                        "ws-fit-cancel",
                        "Keep as is",
                        true,
                        cx.listener(|p, _, _, cx| {
                            p.working.fit = None;
                            cx.notify();
                        }),
                    ))
                }),
        );
        if let Some(plan) = &self.working.fit {
            for (i, d) in plan.demote.iter().enumerate() {
                budget = budget.child(small().id(("ws-demote", i)).child(format!(
                    "{} · ≈{} → ≈{}",
                    d.path,
                    tray::thousands(d.before),
                    tray::thousands(d.after)
                )));
            }
        }
        out = out.child(budget);
        // Files with roles.
        let labels = tray.labels();
        let mut files = column().gap(px(2.)).child(section("Files"));
        for (i, (file, label)) in tray.files().iter().zip(&labels).enumerate() {
            let refused = self
                .working
                .failed
                .get(&(key.clone(), file.path.clone()))
                .filter(|_| file.state() == FileState::Waiting);
            let tokens = match (file.state(), refused) {
                (FileState::Excluded, _) => "excluded".to_owned(),
                (FileState::Waiting, Some(_)) => "not read".to_owned(),
                (FileState::Waiting, None) => "loading…".to_owned(),
                (FileState::Ready { tokens }, _) => format!("≈{}", tray::thousands(tokens)),
            };
            let mut line = row()
                .id(("ws-file", i))
                .gap(px(3.))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .font_family("Geist Mono")
                        .text_size(px(12.))
                        .child(label.clone()),
                )
                .child(small().flex_none().child(tokens));
            for (j, role) in [
                Role::Editable,
                Role::Reference,
                Role::Signatures,
                Role::Excluded,
            ]
            .into_iter()
            .enumerate()
            {
                if role == Role::Signatures && !file.can_sign() {
                    continue;
                }
                let path = file.path.clone();
                let letter = &role.title()[..1];
                line = line.child(
                    button(
                        ("ws-role", i * 4 + j),
                        letter,
                        true,
                        cx.listener(move |p, _, _, cx| p.working_set_role(&path, role, cx)),
                    )
                    .aria_label(format!("{} as {}", file.path, role.title()))
                    .aria_selected(file.role == role)
                    .h(px(24.))
                    .min_w(px(24.))
                    .px(px(4.))
                    .when(file.role == role, |s| s.bg(rgb(SELECTED))),
                );
            }
            let path = file.path.clone();
            line = line.child(
                button(
                    ("ws-remove", i),
                    "×",
                    true,
                    cx.listener(move |p, _, _, cx| p.working_remove_file(&path, cx)),
                )
                .aria_label(format!("Remove {}", file.path))
                .h(px(24.))
                .min_w(px(24.))
                .px(px(4.)),
            );
            files = files.child(line);
            if let Some(why) = refused {
                files = files.child(
                    note(format!(
                        "{}: {why} Remove it or exclude it to send.",
                        file.path
                    ))
                    .text_color(rgb(RED)),
                );
            }
        }
        for folder in tray.folders() {
            if let Some(more) = folder.overflow() {
                files = files.child(note(format!("@{}/ {more}", folder.path)));
            }
        }
        if let Some(sent) = tray.last_sent().filter(|s| s.declared()) {
            files = files.child(note(format!(
                "The last send declared {} as editable. Review marks changes outside them.",
                sent.editable.len()
            )));
        }
        out = out.child(
            files
                .child(note("E editable · R reference · S signatures · X excluded"))
                .child(button(
                    "ws-clear",
                    "Clear Tray",
                    true,
                    cx.listener(|p, _, _, cx| p.working_clear_tray(cx)),
                )),
        );
        // Rules.
        out = out.child(self.working_rules_section(cx));
        // Text blocks.
        let blocks: Vec<_> = tray
            .blocks()
            .iter()
            .filter(|b| b.kind != BlockKind::Rule)
            .collect();
        if !blocks.is_empty() {
            let mut section_blocks = column().gap(px(2.)).child(section("Gathered"));
            for (i, block) in blocks.iter().enumerate() {
                let (kind, id) = (block.kind, block.id.clone());
                section_blocks = section_blocks.child(
                    row()
                        .gap(px(4.))
                        .child(small().flex_none().child(block.kind.title()))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .child(block.label.clone()),
                        )
                        .child(
                            small()
                                .flex_none()
                                .child(format!("≈{}", tray::thousands(block.tokens()))),
                        )
                        .child(
                            button(
                                ("ws-block", i),
                                "×",
                                true,
                                cx.listener(move |p, _, _, cx| {
                                    p.working_remove_block(kind, &id, cx)
                                }),
                            )
                            .aria_label(format!("Remove {}", block.label))
                            .h(px(24.))
                            .min_w(px(24.))
                            .px(px(4.)),
                        ),
                );
            }
            out = out.child(section_blocks);
        }
        out.child(self.working_presets(!tray.files().is_empty(), cx))
    }

    fn working_rules_section(&self, cx: &Cx<P>) -> Div {
        let resolution = &self.working.resolution;
        let mut out = column().gap(px(3.)).child(section(
            &resolution
                .chip()
                .map_or_else(|| "Rules".to_owned(), |c| format!("Rules · {c}")),
        ));
        for rule in &resolution.applied {
            out = out.child(small().child(format!("{} · {}", rule.origin.label(), rule.id)));
        }
        for (i, rule) in resolution.offered.iter().enumerate() {
            let key = rule.key.clone();
            out = out.child(
                button(
                    ("ws-optional", i),
                    format!("Add optional rule {}", rule.id),
                    true,
                    cx.listener(move |p, _, _, cx| p.working_toggle_rule(&key, cx)),
                )
                .h(px(24.)),
            );
        }
        for (i, rule) in resolution.applied.iter().filter(|r| r.optional).enumerate() {
            let key = rule.key.clone();
            out = out.child(
                button(
                    ("ws-optional-off", i),
                    format!("Leave out {}", rule.id),
                    true,
                    cx.listener(move |p, _, _, cx| p.working_toggle_rule(&key, cx)),
                )
                .h(px(24.)),
            );
        }
        if let Some(notice) = &resolution.review.notice {
            let hash = self.working.rules.hash.clone();
            let reviewable = hash.is_some();
            out = out.child(
                note(format!(
                    "{} · {} repository rule(s) wait for you",
                    notice, resolution.withheld
                ))
                .text_color(rgb(GOLD)),
            );
            for loaded in self
                .working
                .rules
                .rules
                .iter()
                .filter(|r| r.origin == super::rules::Origin::Repo)
            {
                out = out.child(
                    column()
                        .p(px(6.))
                        .rounded(px(5.))
                        .bg(rgb(WASH))
                        .child(small().font_weight(FontWeight::MEDIUM).child(format!(
                            "{} · {}",
                            loaded.path,
                            loaded.rule.globs.join(", ")
                        )))
                        .child(words(loaded.rule.text.clone())),
                );
            }
            out = out.child(
                primary(
                    control(
                        "ws-trust",
                        "Trust these rules",
                        reviewable,
                        cx.listener(move |p, _, _, cx| {
                            let (Some(hash), Some(repo)) = (hash.clone(), p.working_repo_id())
                            else {
                                return;
                            };
                            let rules = p.working.rules.clone();
                            if !p.working.desk.acknowledge(&repo, &rules, &hash) {
                                p.working.message = Some(
                                    "The rules changed while you reviewed them. Review them again."
                                        .into(),
                                );
                            }
                            p.working_refresh(cx);
                        }),
                    ),
                    reviewable,
                )
                .tooltip(tip(
                    "Repository rules apply only after you read them. Any edit asks again.",
                )),
            );
        }
        for problem in &self.working.rules.problems {
            out = out
                .child(note(format!("{} {}", problem.path, problem.message)).text_color(rgb(RED)));
        }
        // Save as rule.
        let editing = self.working.editing == Some(Editing::Rule);
        out = out.child(button(
            "ws-save-rule",
            if editing {
                "Close rule"
            } else {
                "Save as rule…"
            },
            true,
            cx.listener(move |p, _, w, cx| {
                if editing {
                    p.working.editing = None;
                } else {
                    p.working.editing = Some(Editing::Rule);
                    let selected = p.here.draft.text.clone();
                    p.working_load(Input::Text, selected.trim(), w, cx);
                    p.working_focus_input(Input::Name, w, cx);
                }
                cx.notify();
            }),
        ));
        if editing {
            if let Some(field) = self.working.input(Input::Name) {
                out = out.child(small().child("Rule id")).child(
                    div()
                        .border_1()
                        .border_color(rgb(EDGE))
                        .rounded(px(5.))
                        .child(field.clone()),
                );
            }
            if let Some(field) = self.working.input(Input::Text) {
                out = out.child(small().child("Rule text")).child(
                    div()
                        .border_1()
                        .border_color(rgb(EDGE))
                        .rounded(px(5.))
                        .child(field.clone()),
                );
            }
            out = out.child(
                row()
                    .gap(px(4.))
                    .child(button(
                        "ws-rule-personal",
                        "Save personal rule",
                        true,
                        cx.listener(|p, _, _, cx| {
                            let id = p.working_name_text(cx);
                            p.working_save_rule(&id, true, cx);
                            cx.notify();
                        }),
                    ))
                    .child(button(
                        "ws-rule-project",
                        "Copy project rule",
                        true,
                        cx.listener(|p, _, _, cx| {
                            let id = p.working_name_text(cx);
                            p.working_save_rule(&id, false, cx);
                            cx.notify();
                        }),
                    )),
            );
            out = out.child(note(
                "A rule matches the Tray's editable files. Studio never writes repository files.",
            ));
        }
        out
    }

    pub(crate) fn working_name_text(&self, cx: &Cx<P>) -> String {
        self.working
            .input(Input::Name)
            .map(|f| f.read(cx).text().trim().to_owned())
            .unwrap_or_default()
    }

    pub(crate) fn working_repo_id(&self) -> Option<String> {
        let live = self.port.borrow();
        self.current(live.model())
            .map(|t| t.plan.repo.clone())
            .or_else(|| self.here.draft.target.as_ref().map(|(id, _)| id.clone()))
    }

    /// Saved presets, which can fill any Tray, and the name field that saves the current files
    /// when there are any.
    fn working_presets(&self, savable: bool, cx: &Cx<P>) -> Div {
        let mut out = column().gap(px(3.)).child(section("Presets"));
        if let Some(repo) = self.working_repo_id() {
            for (i, preset) in self.working.desk.presets.list(&repo).iter().enumerate() {
                let apply = preset.clone();
                let remove = (repo.clone(), preset.name.clone());
                out = out.child(
                    row()
                        .gap(px(4.))
                        .child(div().min_w_0().flex_1().truncate().child(format!(
                            "{} · {}",
                            preset.name,
                            preset.files.len()
                        )))
                        .child(button(
                            ("ws-preset", i),
                            "Use",
                            true,
                            cx.listener(move |p, _, _, cx| p.working_use_preset(&apply, cx)),
                        ))
                        .child(button(
                            ("ws-preset-remove", i),
                            "Remove",
                            true,
                            cx.listener(move |p, _, _, cx| {
                                if p.working.desk.presets.remove(&remove.0, &remove.1) {
                                    p.working.desk.touch();
                                    p.working_save();
                                }
                                cx.notify();
                            }),
                        )),
                );
            }
        }
        if !savable {
            out = out.child(note("Add files to save them as a preset."));
        } else if self.working.editing != Some(Editing::Rule)
            && let Some(field) = self.working.input(Input::Name)
        {
            out = out.child(
                div()
                    .border_1()
                    .border_color(rgb(EDGE))
                    .rounded(px(5.))
                    .child(field.clone()),
            );
            out = out.child(note("Type a name and press Return to save paths, roles and budget. File text is never kept."));
        }
        out
    }

    /// Not saved, while the Working Set's changes are not on the disk. It opens the panel, whose
    /// status says why and offers Retry.
    fn working_unsaved_chip(&self, save: &super::desk::SaveStatus, cx: &Cx<P>) -> Stateful<Div> {
        let sentence = save.sentence();
        button(
            "ws-unsaved-chip",
            "Not saved",
            true,
            cx.listener(|p, _, w, cx| {
                let tab = p.working.panel.unwrap_or(Tab::Lists);
                p.working_open(tab, w, cx);
            }),
        )
        .h(px(24.))
        .text_color(rgb(RED))
        .border_color(rgb(RED))
        .aria_label(format!("Working Set not saved. {sentence}"))
        .tooltip(tip(sentence))
    }

    /// The Tray and Rules chips inside the composer, and Not saved while the Working Set's
    /// changes are not on the disk. Nothing is drawn for an empty Tray whose changes are saved,
    /// so the request keeps its exact size.
    pub(crate) fn working_chips(&self, cx: &Cx<P>) -> Option<Div> {
        let save = self.working_save_status();
        let chips = || {
            row()
                .debug_selector(|| "working-chips".into())
                .mx(px(10.))
                .gap(px(4.))
                .flex_wrap()
        };
        let Some(tray) = self.working.desk.tray(&self.key).filter(|t| !t.is_empty()) else {
            return save.map(|save| chips().child(self.working_unsaved_chip(&save, cx)));
        };
        let estimate = tray.estimate();
        let mut parts = Vec::new();
        if estimate.files > 0 || estimate.excluded > 0 {
            parts.push(if estimate.files == 1 {
                "1 file".to_owned()
            } else {
                format!("{} files", estimate.files)
            });
        }
        if estimate.blocks > 0 {
            parts.push(format!("{} gathered", estimate.blocks));
        }
        parts.push(estimate.label());
        let over = estimate.over_by().is_some() || tray.check().is_err();
        let tray_label = format!("Tray · {}", parts.join(" · "));
        let mut out = chips().child(
            button(
                "tray-chip",
                tray_label,
                true,
                cx.listener(|p, _, w, cx| p.working_open(Tab::Tray, w, cx)),
            )
            .h(px(24.))
            .border_color(rgb(if over { RED } else { RULE }))
            .tooltip(tip("Exactly what the next send adds  ⌥⌘T")),
        );
        if let Some(chip_label) = self.working.resolution.chip() {
            out = out.child(
                button(
                    "rules-chip",
                    chip_label,
                    true,
                    cx.listener(|p, _, w, cx| p.working_open(Tab::Tray, w, cx)),
                )
                .h(px(24.))
                .tooltip(tip("Rules that match the Tray's files")),
            );
        }
        if let Some(notice) = &self.working.resolution.review.notice
            && self.working.resolution.withheld > 0
        {
            out = out.child(
                button(
                    "rules-review",
                    notice.clone(),
                    true,
                    cx.listener(|p, _, w, cx| p.working_open(Tab::Tray, w, cx)),
                )
                .h(px(24.))
                .text_color(rgb(GOLD)),
            );
        }
        if let Some(save) = save {
            out = out.child(self.working_unsaved_chip(&save, cx));
        }
        Some(out)
    }

    // Recipes.

    fn working_recipes_tab(&self, cx: &Cx<P>) -> Div {
        let mut out = column().gap(px(8.));
        let location = self.source_path();
        if let Some(problem) = &self.working.recipe.problem {
            out = out.child(note(problem.clone()).text_color(rgb(RED)));
        }
        if let Some(form) = &self.working.recipe.form {
            out = out.child(self.working_form(form, cx));
        }
        let mut list = column().gap(px(2.)).child(section("Recipes"));
        for (i, entry) in self.working.catalog.list(location).iter().enumerate() {
            let line = format!("/{}", entry.name);
            let title = if entry.title.is_empty() {
                entry.name.clone()
            } else {
                format!("{} · {}", entry.name, entry.title)
            };
            let shadowed = if entry.shadowed.is_empty() {
                String::new()
            } else {
                format!(
                    " · hides {}",
                    entry
                        .shadowed
                        .iter()
                        .map(|s| s.badge)
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            };
            list = list.child(
                hit(
                    ("ws-recipe", i),
                    title.clone(),
                    true,
                    cx.listener(move |p, _, _, cx| p.working_recipe(&line, cx)),
                )
                .justify_start()
                .hover(|s| s.bg(rgb(WASH)))
                .child(chip(entry.badge.to_owned()))
                .child(div().min_w_0().flex_1().truncate().child(title))
                .child(small().flex_none().child(shadowed)),
            );
        }
        for problem in &self.working.catalog.problems {
            list = list
                .child(note(format!("{} {}", problem.path, problem.message)).text_color(rgb(RED)));
        }
        out.child(list).child(note("Type /name and arguments in the request, then press Tab. A recipe only fills the draft."))
    }

    fn working_form(&self, form: &super::recipes::Form, cx: &Cx<P>) -> Div {
        let mut out = column()
            .gap(px(4.))
            .p(px(8.))
            .rounded(px(6.))
            .border_1()
            .border_color(rgb(RULE));
        out = out.child(section(&format!("/{}", form.plan.name)));
        out = out.child(self.working_plan_node(&form.plan.root, 0));
        for (i, param) in form.plan.params.iter().enumerate() {
            let label = if param.label.is_empty() {
                param.name.clone()
            } else {
                param.label.clone()
            };
            let value = form.values.get(&param.name);
            let shown = match value {
                Some(ParamValue::Text(t)) => t.clone(),
                Some(ParamValue::Bool(b)) => {
                    if *b {
                        "yes".into()
                    } else {
                        "no".into()
                    }
                }
                None => String::new(),
            };
            let mut line = row().id(("ws-param", i)).gap(px(4.)).flex_wrap().child(
                small()
                    .flex_none()
                    .child(format!("{label}{}", if param.required { " *" } else { "" })),
            );
            match &param.kind {
                ParamKind::Enum { options, .. } => {
                    for (j, option) in options.iter().enumerate() {
                        let (name_, option_) = (param.name.clone(), option.clone());
                        let on = shown == *option;
                        line = line.child(
                            button(
                                ("ws-option", i * 64 + j),
                                option.clone(),
                                true,
                                cx.listener(move |p, _, _, cx| {
                                    if let Some(form) = &mut p.working.recipe.form {
                                        p.working.recipe.problem = form
                                            .set(&name_, ParamValue::Text(option_.clone()))
                                            .err();
                                    }
                                    cx.notify();
                                }),
                            )
                            .h(px(24.))
                            .aria_selected(on)
                            .when(on, |s| s.bg(rgb(SELECTED))),
                        );
                    }
                }
                ParamKind::Bool { .. } => {
                    let name_ = param.name.clone();
                    let on = matches!(value, Some(ParamValue::Bool(true)));
                    line = line.child(
                        button(
                            ("ws-bool", i),
                            if on { "Yes" } else { "No" },
                            true,
                            cx.listener(move |p, _, _, cx| {
                                if let Some(form) = &mut p.working.recipe.form {
                                    p.working.recipe.problem =
                                        form.set(&name_, ParamValue::Bool(!on)).err();
                                }
                                cx.notify();
                            }),
                        )
                        .h(px(24.))
                        .aria_selected(on),
                    );
                }
                ParamKind::Binding { .. } => {
                    line = line.child(div().min_w_0().flex_1().truncate().child(
                        if shown.is_empty() {
                            "Nothing here now".to_owned()
                        } else {
                            shown
                        },
                    ));
                }
                ParamKind::Text { .. } | ParamKind::File { .. } => {
                    let name_ = param.name.clone();
                    let current = shown.clone();
                    line =
                        line.child(div().min_w_0().flex_1().truncate().child(
                            if shown.is_empty() {
                                "Empty".to_owned()
                            } else {
                                shown
                            },
                        ))
                        .child(
                            button(
                                ("ws-param-edit", i),
                                "Edit",
                                true,
                                cx.listener(move |p, _, w, cx| {
                                    p.working.editing = Some(Editing::Param(name_.clone()));
                                    p.working_load(Input::Text, &current, w, cx);
                                    p.working_focus_input(Input::Text, w, cx);
                                    cx.notify();
                                }),
                            )
                            .h(px(24.)),
                        );
                }
            }
            out = out.child(line);
        }
        if matches!(self.working.editing, Some(Editing::Param(_)))
            && let Some(field) = self.working.input(Input::Text)
        {
            out = out
                .child(
                    div()
                        .border_1()
                        .border_color(rgb(EDGE))
                        .rounded(px(5.))
                        .child(field.clone()),
                )
                .child(note("⌘↩ sets the value."));
        }
        for blocker in &form.plan.blockers {
            out = out.child(note(blocker.clone()).text_color(rgb(RED)));
        }
        let location = self.source_path();
        if let Some(diff) = self
            .working
            .catalog
            .override_diff(&form.plan.name, location)
        {
            let open = self.working.recipe.diff;
            out = out.child(
                button(
                    "ws-diff",
                    if open {
                        "Hide override diff"
                    } else {
                        "Show override diff"
                    },
                    true,
                    cx.listener(move |p, _, _, cx| {
                        p.working.recipe.diff = !open;
                        cx.notify();
                    }),
                )
                .h(px(24.)),
            );
            if open {
                for (i, line) in diff.lines.iter().take(200).enumerate() {
                    let (mark, color) = match line.op {
                        Op::Same => ("  ", DIM),
                        Op::Add => ("+ ", GREEN),
                        Op::Remove => ("- ", RED),
                    };
                    out = out.child(
                        div()
                            .id(("ws-diff-line", i))
                            .font_family("Geist Mono")
                            .text_size(px(12.))
                            .text_color(rgb(color))
                            .child(format!("{mark}{}", line.text)),
                    );
                }
            }
        }
        let blocked = form.blocked.clone();
        out.child(
            row()
                .gap(px(4.))
                .child(
                    primary(
                        control(
                            "ws-insert",
                            "Insert",
                            blocked.is_none(),
                            cx.listener(|p, _, w, cx| p.working_insert_recipe(w, cx)),
                        ),
                        blocked.is_none(),
                    )
                    .tooltip(tip(blocked
                        .clone()
                        .unwrap_or_else(|| "Fill the draft. Nothing is sent.".into()))),
                )
                .child(button(
                    "ws-form-close",
                    "Cancel",
                    true,
                    cx.listener(|p, _, _, cx| {
                        p.working.recipe = super::view::RecipeView::default();
                        p.working.editing = None;
                        cx.notify();
                    }),
                ))
                .children(blocked.map(|b| note(b).text_color(rgb(RED)))),
        )
    }

    fn working_plan_node(&self, node: &PlanNode, depth: usize) -> Div {
        let mut out = column()
            .pl(px(depth as f32 * 12.))
            .child(small().child(format!(
                "{} · {}{}",
                node.name,
                node.badge,
                if node.repeated {
                    " · already included"
                } else {
                    ""
                }
            )));
        for child in node.children.iter().take(32) {
            out = out.child(self.working_plan_node(child, depth + 1));
        }
        out
    }

    // Capture.

    fn working_capture_tab(&self, cx: &Cx<P>) -> Div {
        let mut out = column().gap(px(8.));
        let chosen = self.working.capture.chosen.clone();
        let mut choices = row().flex_wrap().gap(px(3.)).child(section("Capture"));
        for (i, (id, capture)) in self.working_captures().into_iter().enumerate() {
            let on = chosen.as_deref() == Some(id.as_str());
            choices = choices.child(
                button(
                    ("ws-capture", i),
                    capture.title.clone(),
                    true,
                    cx.listener(move |p, _, _, cx| {
                        p.working.capture.chosen = Some(id.clone());
                        p.working.capture.scan = None;
                        cx.notify();
                    }),
                )
                .h(px(26.))
                .aria_selected(on)
                .when(on, |s| s.bg(rgb(SELECTED))),
            );
        }
        out = out.child(choices);
        if let Some(field) = self.working.input(Input::Template) {
            out = out
                .child(small().child("Or a template, then Return"))
                .child(
                    div()
                        .border_1()
                        .border_color(rgb(EDGE))
                        .rounded(px(5.))
                        .child(field.clone()),
                );
        }
        let selection = self.working.capture.selection;
        out = out.child(
            row()
                .gap(px(4.))
                .flex_wrap()
                .child(
                    button(
                        "ws-capture-source",
                        if selection {
                            "Selection"
                        } else {
                            "Last 20,000 lines"
                        },
                        true,
                        cx.listener(move |p, _, _, cx| {
                            p.working.capture.selection = !selection;
                            cx.notify();
                        }),
                    )
                    .tooltip(tip("Read the terminal selection or its last lines")),
                )
                .child(
                    button(
                        "ws-capture-preview",
                        "Preview",
                        true,
                        cx.listener(|p, _, _, cx| p.working_scan(cx)),
                    )
                    .tooltip(tip(
                        "Read once and show the rows. Refresh is this same button.",
                    )),
                )
                .child(primary(
                    control(
                        "ws-capture-save",
                        "Save to list",
                        self.working.capture.scan.is_some() && self.key.is_some(),
                        cx.listener(|p, _, _, cx| p.working_publish(cx)),
                    ),
                    self.working.capture.scan.is_some(),
                )),
        );
        if let Some(problem) = &self.working.capture.problem {
            out = out.child(note(problem.clone()).text_color(rgb(RED)));
        }
        if let Some(scan) = &self.working.capture.scan {
            let mut summary = format!("{} rows from {} lines", scan.rows.len(), scan.lines);
            if scan.truncated() {
                summary.push_str(" · earlier lines not read");
            }
            if scan.skipped > 0 {
                summary.push_str(&format!(" · {} long lines skipped", scan.skipped));
            }
            if scan.capped {
                summary.push_str(" · stopped at 1,000 rows");
            }
            out = out.child(note(summary));
            for (i, captured) in scan.rows.iter().take(100).enumerate() {
                out = out.child(
                    row()
                        .id(("ws-scan", i))
                        .gap(px(4.))
                        .child(small().flex_none().child(format!(
                            "{}{}",
                            captured.severity.name(),
                            if captured.count > 1 {
                                format!(" ×{}", captured.count)
                            } else {
                                String::new()
                            }
                        )))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .truncate()
                                .child(captured.display.clone()),
                        )
                        .child(
                            button(
                                ("ws-rerun", i),
                                "Insert rerun",
                                true,
                                cx.listener(move |p, _, w, cx| p.working_rerun(i, w, cx)),
                            )
                            .h(px(24.))
                            .tooltip(tip(
                                "Paste the quoted command into the terminal. You press Return.",
                            )),
                        ),
                );
            }
        }
        if self.working.capture.draft.is_some()
            && let Some(field) = self.working.input(Input::Name)
        {
            out = out.child(small().child("Keep this capture as")).child(
                div()
                    .border_1()
                    .border_color(rgb(EDGE))
                    .rounded(px(5.))
                    .child(field.clone()),
            );
        }
        out.child(note("Captured text is untrusted. Insert pastes one quoted line with no newline, and nothing runs."))
    }

    // Compare.

    fn working_compare_tab(&self, model: &Model, cx: &Cx<P>) -> Div {
        let mut out = column().gap(px(8.));
        let Some(a) = self.key.as_deref() else {
            return out.child(note(
                "Open a task to compare its changes with another task.",
            ));
        };
        // A comparison begun in another task is not this one's, so this task starts with none.
        let view = self.working.compare.as_ref().filter(|c| c.a == a);
        let chosen = view.and_then(|v| v.b.as_deref());
        let mut others = row().flex_wrap().gap(px(3.)).child(section("Compare with"));
        for (i, task) in model
            .tasks()
            .iter()
            .filter(|t| t.id != a && t.candidate.is_some())
            .take(12)
            .enumerate()
        {
            let id = task.id.clone();
            let on = chosen == Some(task.id.as_str());
            others = others.child(
                button(
                    ("ws-other", i),
                    self.workspace.task_title(task, model).to_owned(),
                    true,
                    cx.listener(move |p, _, _, cx| p.working_compare_with(&id, cx)),
                )
                .h(px(26.))
                .aria_selected(on)
                .when(on, |s| s.bg(rgb(SELECTED))),
            );
        }
        out = out.child(others);
        if let Some(problem) = view.and_then(|v| v.problem.as_ref()) {
            out = out.child(note(problem.clone()).text_color(rgb(RED)));
        }
        // A comparison of changes that either task replaced is never shown. The tab reads the
        // new changes, and shows rows again once both are read.
        let Some((view, comparison)) = view.and_then(|v| Some((v, v.current(model)?))) else {
            return out.child(note(
                "Choose a task. Both change sets stay exactly as they are, and nothing merges.",
            ));
        };
        if let Some(banner) = comparison.banner() {
            out = out.child(note(banner).text_color(rgb(GOLD)));
        }
        let counts = comparison.counts();
        out = out.child(note(format!(
            "Only A {} · Only B {} · Both {} · {} overlap",
            counts.only_a, counts.only_b, counts.both, counts.flagged
        )));
        for (title, presence) in [
            ("Only A", Presence::OnlyA),
            ("Only B", Presence::OnlyB),
            ("Both", Presence::Both),
        ] {
            let mut part = column().gap(px(1.)).child(section(title));
            for (i, r) in comparison.section(presence).enumerate().take(200) {
                let path = r.path.clone();
                let on = view.view.path.as_deref() == Some(r.path.as_str());
                let preferred = self.working.desk.prefer.preferred(comparison, &r.path);
                let mark = match preferred {
                    Some(Side::A) => " · prefer A",
                    Some(Side::B) => " · prefer B",
                    None => "",
                };
                part = part.child(
                    hit(
                        name(&["cmp", title, &i.to_string()]),
                        r.path.clone(),
                        true,
                        cx.listener(move |p, _, w, cx| {
                            if let Some(view) = &mut p.working.compare
                                && let Some(comparison) = &view.comparison
                            {
                                view.view.select(comparison, &path);
                            }
                            w.focus(&p.working.focus, cx);
                            cx.notify();
                        }),
                    )
                    .justify_start()
                    .h(px(26.))
                    .aria_selected(on)
                    .when(on, |s| s.bg(rgb(SELECTED)))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .font_family("Geist Mono")
                            .text_size(px(12.))
                            .child(r.path.clone()),
                    )
                    .when(r.flagged(), |s| {
                        s.child(small().text_color(rgb(RED)).child("overlap"))
                    })
                    .child(small().child(mark)),
                );
            }
            out = out.child(part);
        }
        if let Some(row_) = view.view.path.as_deref().and_then(|p| comparison.row(p)) {
            let side = view.view.side;
            let mut detail = column()
                .gap(px(2.))
                .p(px(6.))
                .rounded(px(5.))
                .border_1()
                .border_color(rgb(RULE))
                .child(section(&format!(
                    "{} · side {}",
                    row_.path,
                    if side == Side::A { "A" } else { "B" }
                )));
            for hunk in row_.hunks(side).iter().take(50) {
                detail = detail.child(div().font_family("Geist Mono").text_size(px(12.)).child(
                    format!(
                        "@@ -{},{} +{},{} @@",
                        hunk.old_start, hunk.old_len, hunk.new_start, hunk.new_len
                    ),
                ));
            }
            detail = detail.child(
                row()
                    .gap(px(4.))
                    .child(
                        button(
                            "ws-side-a",
                            "A",
                            true,
                            cx.listener(|p, _, _, cx| {
                                if let Some(view) = &mut p.working.compare {
                                    view.view.switch(Side::A);
                                }
                                cx.notify();
                            }),
                        )
                        .aria_selected(side == Side::A)
                        .tooltip(tip("Side A  1")),
                    )
                    .child(
                        button(
                            "ws-side-b",
                            "B",
                            true,
                            cx.listener(|p, _, _, cx| {
                                if let Some(view) = &mut p.working.compare {
                                    view.view.switch(Side::B);
                                }
                                cx.notify();
                            }),
                        )
                        .aria_selected(side == Side::B)
                        .tooltip(tip("Side B  2")),
                    )
                    .child(
                        button(
                            "ws-prefer",
                            "Prefer this side",
                            true,
                            cx.listener(|p, _, _, cx| p.working_prefer(cx)),
                        )
                        .tooltip(tip("Mark a preference. Nothing merges.  p")),
                    ),
            );
            out = out.child(detail);
        }
        out
    }

    // Aside.

    fn working_aside_tab(&self, cx: &Cx<P>) -> Div {
        let mut out = column().gap(px(8.));
        let Some(citations) = &self.working.aside else {
            return out.child(note("Ask an aside from a task with ⌥⌘/. It becomes a draft in New work, and this task stays as it is."));
        };
        out = out.child(section("Quote"));
        for (i, (citation, keep)) in citations.iter().enumerate() {
            let keep = *keep;
            out = out.child(
                button(
                    ("ws-cite", i),
                    format!("{} {}", if keep { "✓" } else { "○" }, citation.label),
                    true,
                    cx.listener(move |p, _, _, cx| {
                        if let Some(list) = &mut p.working.aside
                            && let Some(entry) = list.get_mut(i)
                        {
                            entry.1 = !keep;
                        }
                        cx.notify();
                    }),
                )
                .aria_selected(keep)
                .justify_start(),
            );
        }
        if let Some(field) = self.working.input(Input::Text) {
            out = out.child(section("Question")).child(
                div()
                    .border_1()
                    .border_color(rgb(EDGE))
                    .rounded(px(5.))
                    .child(field.clone()),
            );
        }
        out.child(
            row()
                .gap(px(4.))
                .child(
                    primary(
                        control(
                            "ws-aside-save",
                            "Save as new draft",
                            true,
                            cx.listener(|p, _, w, cx| {
                                let question = p
                                    .working
                                    .input(Input::Text)
                                    .map(|f| f.read(cx).text().to_owned())
                                    .unwrap_or_default();
                                p.working_aside_save(&question, w, cx);
                            }),
                        ),
                        true,
                    )
                    .tooltip(tip("Keep it in New work. Nothing is sent.  ⌘↩")),
                )
                .child(
                    button(
                        "ws-aside-cancel",
                        "Discard",
                        true,
                        cx.listener(|p, _, w, cx| p.working_hide(w, cx)),
                    )
                    .tooltip(tip("Esc creates nothing")),
                ),
        )
    }

    // Layout.

    fn working_layout_tab(&self, cx: &Cx<P>) -> Div {
        let mut out = column().gap(px(8.));
        if self.surfaces.safe {
            out = out.child(note("Safe layout ignores your personal arrangement. Leave it to see your choices again.").text_color(rgb(GOLD)));
        }
        let surface = self.surfaces.bundle().id().to_owned();
        // Which slot to arrange. The request is always here, and other slots once this Surface
        // places entries in them.
        let chosen = self.working.slot;
        let mut picker = row().flex_wrap().gap(px(3.)).child(section("Arrange"));
        for (i, (slot, title)) in self.working_arrangeable().into_iter().enumerate() {
            picker = picker.child(
                button(
                    ("ws-slot-pick", i),
                    title,
                    true,
                    cx.listener(move |p, _, _, cx| {
                        p.working.slot = slot;
                        cx.notify();
                    }),
                )
                .h(px(26.))
                .aria_selected(slot == chosen)
                .when(slot == chosen, |s| s.bg(rgb(SELECTED))),
            );
        }
        out = out.child(picker);
        let title = ARRANGEABLE
            .iter()
            .find(|(s, _)| *s == chosen)
            .map_or("Request", |(_, t)| *t);
        let ids = self.working_slot_ids(chosen);
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let arranged = self
            .working
            .desk
            .overlay
            .arrange(&surface, chosen, &refs, None);
        let mut slot = column()
            .gap(px(2.))
            .child(section(&format!("{title} · hide, pin and reorder")));
        if ids.is_empty() && arranged.orphans.is_empty() {
            slot = slot.child(note("This layout places nothing here."));
        }
        let all: Vec<String> = arranged
            .shown
            .iter()
            .chain(&arranged.overflow)
            .cloned()
            .collect();
        for (i, id) in all.iter().enumerate() {
            let hidden = arranged.overflow.contains(id);
            let pinned = self
                .working
                .desk
                .overlay
                .surfaces
                .get(&surface)
                .and_then(|s| s.slots.get(chosen.name()))
                .is_some_and(|c| c.pinned.contains(id));
            let label = self.working_entry_title(chosen, id);
            let (hide, pin, up, down) = (id.clone(), id.clone(), id.clone(), id.clone());
            let (ids_up, ids_down) = (ids.clone(), ids.clone());
            slot = slot.child(
                row()
                    .id(("ws-slot", i))
                    .gap(px(3.))
                    .child(div().min_w_0().flex_1().truncate().child(format!(
                        "{label}{}",
                        if hidden {
                            " · in More"
                        } else if pinned {
                            " · pinned"
                        } else {
                            ""
                        }
                    )))
                    .child(
                        button(
                            ("ws-hide", i),
                            if hidden { "Show" } else { "Hide" },
                            true,
                            cx.listener(move |p, _, _, cx| {
                                p.working_customize(chosen, |c| c.set_hidden(&hide, !hidden));
                                cx.notify();
                            }),
                        )
                        .aria_label(format!("{} {label}", if hidden { "Show" } else { "Hide" }))
                        .h(px(24.)),
                    )
                    .child(
                        button(
                            ("ws-pin", i),
                            if pinned { "Unpin" } else { "Pin" },
                            true,
                            cx.listener(move |p, _, _, cx| {
                                p.working_customize(chosen, |c| c.set_pinned(&pin, !pinned));
                                cx.notify();
                            }),
                        )
                        .aria_label(format!("{} {label}", if pinned { "Unpin" } else { "Pin" }))
                        .h(px(24.)),
                    )
                    .child(
                        button(
                            ("ws-up", i),
                            "↑",
                            i > 0,
                            cx.listener(move |p, _, _, cx| {
                                let refs: Vec<&str> = ids_up.iter().map(String::as_str).collect();
                                p.working_customize(chosen, |c| {
                                    c.reorder(&refs, &up, i.saturating_sub(1))
                                });
                                cx.notify();
                            }),
                        )
                        .aria_label(format!("Move {label} earlier"))
                        .h(px(24.)),
                    )
                    .child(
                        button(
                            ("ws-down", i),
                            "↓",
                            i + 1 < all.len(),
                            cx.listener(move |p, _, _, cx| {
                                let refs: Vec<&str> = ids_down.iter().map(String::as_str).collect();
                                p.working_customize(chosen, |c| c.reorder(&refs, &down, i + 1));
                                cx.notify();
                            }),
                        )
                        .aria_label(format!("Move {label} later"))
                        .h(px(24.)),
                    ),
            );
        }
        for (i, orphan) in arranged.orphans.iter().enumerate() {
            let forget = orphan.clone();
            slot = slot.child(
                row()
                    .gap(px(3.))
                    .child(
                        note(format!("{orphan} · no longer offered"))
                            .min_w_0()
                            .flex_1(),
                    )
                    .child(
                        button(
                            ("ws-orphan", i),
                            "Remove",
                            true,
                            cx.listener(move |p, _, _, cx| {
                                p.working_customize(chosen, |c| c.forget(&forget));
                                cx.notify();
                            }),
                        )
                        .h(px(24.)),
                    ),
            );
        }
        slot = slot
            .child(note("Hidden entries stay under More, and the palette lists their buttons. Pinned ones stay in line at every width."))
            .child(button("ws-reset-slot", if chosen == SlotName::Composer { "Reset request controls".to_owned() } else { format!("Reset the {} slot", title.to_lowercase()) }, true, cx.listener(move |p, _, _, cx| {
                let surface = p.surfaces.bundle().id().to_owned();
                p.working.desk.overlay.reset_slot(&surface, chosen);
                p.working.desk.touch();
                p.working_save();
                cx.notify();
            })));
        out = out.child(slot);
        out = out.child(self.working_floats_section(cx));
        let viewport = self.surfaces.viewport;
        let class = crate::surface::layout::Class::of(viewport.0);
        let swaps = self
            .working
            .desk
            .overlay
            .surfaces
            .get(&surface)
            .map(|s| s.swaps.get(class).clone())
            .unwrap_or_default();
        let mut swapped = column().gap(px(2.)).child(section(&format!(
            "Swapped parts · {} windows",
            class.name()
        )));
        if swaps.is_empty() {
            swapped = swapped.child(note("Press ⌘; then m and a label to mark a part, then s and another label to swap them."));
        }
        for (a, b) in &swaps {
            swapped = swapped.child(
                small()
                    .font_family("Geist Mono")
                    .child(format!("{a} ⇄ {b}")),
            );
        }
        swapped = swapped.child(button(
            "ws-reset-swaps",
            "Reset swaps",
            !swaps.is_empty(),
            cx.listener(move |p, _, _, cx| {
                let surface = p.surfaces.bundle().id().to_owned();
                p.working.desk.overlay.reset_swaps(&surface, class);
                p.working.desk.touch();
                p.working_save();
                cx.notify();
            }),
        ));
        out = out.child(swapped);
        let mut keys = column().gap(px(2.)).child(section("Key sequences"));
        let mac = cx.platform_info().is_mac();
        for sequence in self.working.chords.sequences() {
            let keys_label: Vec<String> = sequence.keys.iter().map(|k| k.label(mac)).collect();
            keys = keys.child(small().child(format!(
                "{} · {}",
                keys_label.join(" "),
                sequence.command
            )));
        }
        for conflict in &self.working.conflicts {
            keys = keys.child(note(conflict.clone()).text_color(rgb(RED)));
        }
        out = out.child(keys);
        out.child(button(
            "ws-reset-all",
            "Reset all personal layout",
            !self.working.desk.overlay.is_empty(),
            cx.listener(|p, _, _, cx| {
                p.working.desk.overlay = Overlay::default();
                p.working.desk.touch();
                p.working_save();
                cx.notify();
            }),
        ))
    }

    /// Floats: each summonable part of this layout with Float or Dock, and floats that wait
    /// for a layout with a place for them.
    fn working_floats_section(&self, cx: &Cx<P>) -> Div {
        let viewport = gpui::size(px(self.surfaces.viewport.0), px(self.surfaces.viewport.1));
        let frame = {
            let live = self.port.borrow();
            self.surface_frame(
                live.model(),
                viewport.width,
                viewport.height,
                crate::surface::layout::TITLE + 1.,
            )
        };
        let floatable = self.working_floatable(&frame);
        let mut out = column().gap(px(2.)).child(section("Floating parts"));
        if self.surfaces.safe {
            return out.child(note("Safe layout keeps every part in its place."));
        }
        if floatable.is_empty() {
            out = out.child(note("This layout marks no part as summonable. A Surface can add \"summonable\": true to a part, view or slot."));
        }
        for (i, (key, title)) in floatable.iter().enumerate() {
            let open = self.working.floating.is_open(key);
            let id = key.clone();
            out = out.child(
                row()
                    .id(("ws-floatable", i))
                    .gap(px(3.))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .child(format!("{title}{}", if open { " · floating" } else { "" })),
                    )
                    .child(
                        button(
                            ("ws-float-leaf", i),
                            if open { "Dock" } else { "Float" },
                            true,
                            cx.listener(move |p, _, w, cx| {
                                if p.working.floating.is_open(&id) {
                                    p.working_dock_leaf(&id, w, cx);
                                } else {
                                    p.working_float_leaf(&id, w, cx);
                                }
                            }),
                        )
                        .aria_label(format!("{} {title}", if open { "Dock" } else { "Float" }))
                        .h(px(24.)),
                    ),
            );
        }
        let waiting: Vec<String> = self
            .working
            .floating
            .open()
            .filter(|id| *id != PANEL && floatable.iter().all(|(k, _)| k != id))
            .map(str::to_owned)
            .collect();
        for (i, key) in waiting.into_iter().enumerate() {
            let name_ = key
                .split_once(':')
                .map_or(key.as_str(), |(_, n)| n)
                .to_owned();
            out = out.child(
                row()
                    .id(("ws-float-waiting", i))
                    .gap(px(3.))
                    .child(
                        note(format!(
                            "{name_} floats, and this layout has no place for it now."
                        ))
                        .min_w_0()
                        .flex_1(),
                    )
                    .child(
                        button(
                            ("ws-float-forget", i),
                            "Dock",
                            true,
                            cx.listener(move |p, _, w, cx| p.working_dock_leaf(&key, w, cx)),
                        )
                        .h(px(24.)),
                    ),
            );
        }
        out.child(note("⌥⌘F inside a summonable part floats it, and again docks it. Move and Size are kept per width class."))
    }

    fn working_customize(
        &mut self,
        slot: SlotName,
        change: impl FnOnce(&mut super::overlay::SlotChoices),
    ) {
        let surface = self.surfaces.bundle().id().to_owned();
        self.working.desk.overlay.customize(&surface, slot, change);
        self.working.desk.touch();
        self.working_save();
    }

    /// Slots that Layout offers here: the request, and every other one this Surface fills.
    fn working_arrangeable(&self) -> Vec<(SlotName, &'static str)> {
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        ARRANGEABLE
            .into_iter()
            .filter(|(slot, _)| {
                *slot == SlotName::Composer
                    || *slot == self.working.slot
                    || !active.slot(*slot).is_empty()
            })
            .collect()
    }

    /// The ids a person can arrange in a slot, in Surface order. Send stays outside the request's.
    fn working_slot_ids(&self, slot: SlotName) -> Vec<String> {
        if slot == SlotName::Composer {
            let builtins = [
                ("mic", 100),
                ("speaker", 200),
                ("chatgpt", 300),
                ("submit", 900),
            ];
            return self
                .surface_slot_items(SlotName::Composer, &builtins)
                .into_iter()
                .filter_map(|item| match item {
                    SlotItem::Builtin("submit") => None,
                    SlotItem::Builtin(name) => Some(name.to_owned()),
                    SlotItem::Entry(entry) => Some(entry.id),
                })
                .collect();
        }
        self.surface_slot_items(slot, &[])
            .into_iter()
            .filter_map(|item| match item {
                SlotItem::Entry(entry) => Some(entry.id),
                SlotItem::Builtin(_) => None,
            })
            .collect()
    }

    /// A slot entry's name as the person sees it: its label, its view's title or its id.
    fn working_entry_title(&self, slot: SlotName, id: &str) -> String {
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        match active
            .slot(slot)
            .iter()
            .find(|e| e.id == id)
            .map(|e| &e.content)
        {
            Some(Content::Button { label, .. }) => label.clone(),
            Some(Content::View(view)) => bundle
                .views
                .get(view)
                .and_then(|v| v.as_ref().ok())
                .map_or_else(|| view.clone(), |v| v.title.clone()),
            None => control_title(id),
        }
    }

    /// Buttons that the person moved to More in any slot, so the palette still reaches them.
    pub(crate) fn working_hidden_entries(&self) -> Vec<Entry> {
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        let mut out: Vec<Entry> = Vec::new();
        for (slot, _) in ARRANGEABLE {
            let entries: Vec<Entry> = active.slot(slot).iter().map(|e| (*e).clone()).collect();
            let (_, more) = self.working_slot_arranged(slot, entries, None);
            for entry in more {
                // An entry is named by its slot and id, and its palette item runs exactly it.
                if matches!(entry.content, Content::Button { .. })
                    && out
                        .iter()
                        .all(|e| (e.slot, &e.id) != (entry.slot, &entry.id))
                {
                    out.push(entry);
                }
            }
        }
        out
    }

    /// The person's arrangement of composer controls: the shown ones in order and those in More.
    /// With no choices this is exactly the Surface's order, and Safe layout ignores choices.
    pub(crate) fn working_arrange(
        &self,
        items: Vec<SlotItem>,
        narrow: bool,
    ) -> (Vec<SlotItem>, Vec<SlotItem>) {
        let surface = self.surfaces.bundle().id().to_owned();
        let choices = self
            .working
            .desk
            .overlay
            .surfaces
            .get(&surface)
            .and_then(|s| s.slots.get(SlotName::Composer.name()))
            .filter(|c| !c.is_empty());
        if self.surfaces.safe || choices.is_none() {
            return (items, Vec::new());
        }
        let id_of = |item: &SlotItem| match item {
            SlotItem::Builtin(name) => (*name).to_owned(),
            SlotItem::Entry(entry) => entry.id.clone(),
        };
        let (fixed, movable): (Vec<SlotItem>, Vec<SlotItem>) = items
            .into_iter()
            .partition(|item| matches!(item, SlotItem::Builtin("submit")));
        let ids: Vec<String> = movable.iter().map(id_of).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let arranged = self.working.desk.overlay.arrange(
            &surface,
            SlotName::Composer,
            &refs,
            narrow.then_some(2),
        );
        let mut pool: Vec<Option<SlotItem>> = movable.into_iter().map(Some).collect();
        let mut take = |id: &String| -> Option<SlotItem> {
            let at = ids
                .iter()
                .enumerate()
                .position(|(i, x)| x == id && pool[i].is_some())?;
            pool[at].take()
        };
        let mut shown: Vec<SlotItem> = arranged.shown.iter().filter_map(&mut take).collect();
        let overflow: Vec<SlotItem> = arranged.overflow.iter().filter_map(&mut take).collect();
        shown.extend(fixed);
        (shown, overflow)
    }

    /// Why the Tray holds Send and Send later, such as `≈5,000 of 4,000 tokens, over by 1,000`.
    /// A Tray rides only with new work and follow-ups, so it also holds an edit of a task's full
    /// request. Cheap enough for every frame, since it sums estimates and reads no text.
    /// A Tray whose files are all excluded adds nothing, so it holds nothing.
    pub(crate) fn working_held(&self) -> Option<String> {
        if !self.working.desk.carries(&self.key) {
            return None;
        }
        let tray = self.working.desk.tray(&self.key)?;
        if let Err(blocked) = tray.check() {
            // A file that the reader refused never loads, so Send names it with the reason.
            let refused = self.working.failed.iter().find(|((key, path), _)| {
                *key == self.key
                    && tray
                        .file(path)
                        .is_some_and(|f| f.state() == FileState::Waiting)
            });
            if let Some(((_, path), why)) = refused {
                return Some(format!("{path}: {why} Remove it or exclude it to send."));
            }
            return Some(blocked.to_string());
        }
        (self.key.is_some() && !self.here.draft.follow_up).then(|| TRAY_NEEDS_FOLLOW_UP.to_owned())
    }

    /// A task's unread count and most urgent reason for the sidebar.
    pub(crate) fn working_badge(&self, task: &str, cx: &Cx<P>) -> Option<(usize, String)> {
        let badge = self.working.desk.board.badge(task, self.working_now(cx));
        (badge.unread > 0).then_some((badge.unread, badge.reason))
    }

    /// Whether review should mark this changed path as outside the edit set of the last send.
    pub(crate) fn working_outside(&self, path: &str) -> bool {
        self.key
            .as_deref()
            .is_some_and(|task| self.working.desk.outside(task, path))
    }
}

fn control_title(id: &str) -> String {
    match id {
        "mic" => "Dictation".into(),
        "speaker" => "Read aloud".into(),
        "chatgpt" => "ChatGPT Voice".into(),
        other => other.to_owned(),
    }
}
