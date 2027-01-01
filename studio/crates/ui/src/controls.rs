use std::cell::Cell;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::panic::Location;

use super::*;
use gpui::{
    ClickEvent, ClipboardItem, Div, ElementId, FontWeight, KeyDownEvent, KeyUpEvent, Role as Aria,
    ScrollStrategy, Stateful, Text, div, img, px, rgb, uniform_list,
};
use studio_model::{Problem, Repo, Status};

#[path = "glyphs.rs"]
mod glyphs;
pub(super) use glyphs::{Glyph, icon};
#[path = "queue.rs"]
pub(super) mod queue;

const RAIL: u32 = 0xf1f0eb;
const HOVER: u32 = 0xe8e7e0;
const SELECTED: u32 = 0xe3e2d9;
const SELECTED_HOVER: u32 = 0xdad9cf;
const SHEET: u32 = 0xfffefa;
pub(super) const GOLD: u32 = 0x8b5604;
const RAIL_WIDTH: f32 = 236.;
pub(super) const RAIL_MIN: f32 = 940.;
const TITLE_HEIGHT: f32 = 44.;
const LIGHTS: f32 = if cfg!(target_os = "macos") { 82. } else { 14. };

pub(super) const PAPER: u32 = 0xfaf9f6;
pub(super) const INK: u32 = 0x20211e;
pub(super) const DIM: u32 = 0x60625b;
pub(super) const RULE: u32 = 0xdadbd3;
pub(super) const EDGE: u32 = 0x85877e;
pub(super) const RED: u32 = 0x9d302a;
pub(super) const GREEN: u32 = 0x246441;
pub(super) const WASH: u32 = 0xefefe9;
const YELLOW: u32 = 0xffda45;
const DRAFT_EXAMPLE: &str = "Try “Make project slugs unique and show how the schema changes.”";

pub(super) fn row() -> Div {
    div().flex().flex_row().items_center().min_w_0().gap(px(8.))
}

pub(super) fn column() -> Div {
    div().flex().flex_col().min_w_0().gap(px(8.))
}

/// Text that a screen reader can read. A plain string is only drawn. The place in the source and the
/// text name it, so each row of a loop needs an id of its own.
#[track_caller]
pub(super) fn words(text: impl Into<String>) -> Text {
    let text = text.into();
    let mut name = DefaultHasher::new();
    (Location::caller(), &text).hash(&mut name);
    Text::new(ElementId::Integer(name.finish()), text.into())
}

/// The look of a note, for a part whose parent already says the same.
pub(super) fn small() -> Div {
    div()
        .text_size(px(13.))
        .line_height(px(19.))
        .text_color(rgb(DIM))
}

#[track_caller]
pub(super) fn note(text: impl Into<String>) -> Div {
    small().child(words(text))
}

pub(super) fn heading(text: &str) -> Stateful<Div> {
    div()
        .id("heading")
        .role(Aria::Heading)
        .aria_label(text.to_owned())
        .aria_level(1)
        .text_size(px(22.))
        .line_height(px(30.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(text.to_owned())
}

// Tab moves focus even to clipped GPUI elements. Ask only the new focus
// target for its rendered bounds and let its nearest panel reveal it. Doing
// this on navigation, not on every frame, leaves wheel scrolling alone.
#[derive(Clone, Default, PartialEq, gpui::Action)]
#[action(namespace = studio, no_json, no_register)]
struct RevealFocus(Cell<Option<(gpui::Pixels, gpui::Pixels)>>);

fn reveal_focus(w: &mut Window, cx: &mut App) {
    if let Some(focus) = w.focused(cx) {
        focus.dispatch_action(&RevealFocus::default(), w, cx);
    }
}

pub(super) fn focus_target(base: Div) -> Div {
    let extent = Rc::new(Cell::new(None));
    let measured = extent.clone();
    base.on_children_prepainted(move |children, _, _| {
        let top = children.iter().map(|b| b.top()).min();
        let bottom = children.iter().map(|b| b.bottom()).max();
        measured.set(top.zip(bottom));
    })
    .on_action(move |request: &RevealFocus, _, cx| {
        // The inline reader also contains buttons. Prefer the innermost one.
        if request.0.get().is_none() {
            request.0.set(extent.get());
        }
        cx.propagate();
    })
}

pub(super) fn scrolling(panel: Stateful<Div>, scroll: &ScrollHandle) -> Stateful<Div> {
    let handle = scroll.clone();
    panel
        .track_scroll(scroll)
        .overflow_y_scroll()
        .on_action(move |request: &RevealFocus, w, _| {
            let Some((top, bottom)) = request.0.get() else {
                return;
            };
            let viewport = handle.bounds();
            // The measured text and icons sit inside the focus ring.
            let above = viewport.top() + px(13.) - top;
            let below = viewport.bottom() - px(13.) - bottom;
            let delta = if above > px(0.) || above > below {
                above
            } else {
                below.min(px(0.))
            };
            if delta != px(0.) {
                let mut offset = handle.offset();
                offset.y += delta;
                handle.set_offset(offset);
                w.refresh();
            }
        })
}

/// The shape and behavior of every button. GPUI allows one hover style for each element, so
/// [`button`] and [`primary`] each add their own.
fn hit(
    id: impl Into<ElementId>,
    label: impl Into<String>,
    enabled: bool,
    action: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let label = label.into();
    let base = row()
        .when(enabled, focus_target)
        .id(id)
        .role(Aria::Button)
        .aria_label(label)
        .gap(px(6.))
        .px(px(9.))
        .h(px(32.))
        .min_w(px(32.))
        .justify_center()
        .rounded(px(5.))
        .border_1()
        .border_color(gpui::transparent_black())
        .font_weight(FontWeight::MEDIUM)
        .text_size(px(13.))
        .line_height(px(18.));
    if enabled {
        base.focusable()
            .tab_stop(true)
            .cursor_pointer()
            .on_click(action)
            .focus_visible(|s| s.border_2().border_color(rgb(INK)))
    } else {
        base.aria_description("Unavailable").text_color(rgb(DIM))
    }
}

pub(super) fn control(
    id: impl Into<ElementId>,
    label: impl Into<String>,
    enabled: bool,
    action: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let label = label.into();
    hit(id, label.clone(), enabled, action).child(div().min_w_0().truncate().child(label))
}

pub(super) fn button(
    id: impl Into<ElementId>,
    label: impl Into<String>,
    enabled: bool,
    action: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    control(id, label, enabled, action).when(enabled, |button| {
        button
            .hover(|s| s.bg(rgb(WASH)))
            .active(|s| s.bg(rgb(RULE)))
    })
}

/// Turns a [`control`] into the one action that the page recommends.
pub(super) fn primary(control: Stateful<Div>, enabled: bool) -> Stateful<Div> {
    let base = control.px(px(14.)).flex_none().min_w(px(80.));
    if enabled {
        base.border_color(rgb(INK))
            .bg(rgb(YELLOW))
            .text_color(rgb(INK))
            .hover(|s| s.bg(rgb(0xffe46e)))
            .active(|s| s.bg(rgb(0xf4c827)))
    } else {
        base.border_color(rgb(EDGE))
            .text_color(rgb(DIM))
            .bg(rgb(WASH))
    }
}

pub(super) const VIEW_SUGGESTION: &str = "View suggestion";

/// Check the live person capability once per pass, including when the host
/// retains layout rows across a disconnect.
pub(super) struct Attention<'a> {
    layouts: Option<&'a Model>,
}

impl<'a> Attention<'a> {
    pub(super) fn new(model: &'a Model) -> Self {
        Self {
            layouts: model.supports_layout().then_some(model),
        }
    }

    pub(super) fn suggested(&self, task: &Task) -> bool {
        self.layouts
            .and_then(|model| model.layout(&task.id))
            .is_some_and(|layout| layout.suggestion.is_some())
    }

    pub(super) fn needs_you(&self, task: &Task) -> bool {
        waits(task) || self.suggested(task)
    }
}

/// Work that needs a person takes precedence over an optional view.
pub(super) fn waits(task: &Task) -> bool {
    use Phase::{Deciding, Failed, Review, Unknown};
    matches!(task.phase, Deciding | Failed | Unknown | Review)
        || task.queued.as_ref().is_some_and(|q| q.held)
}

pub(super) fn queue_suffix(task: &Task) -> &'static str {
    match &task.queued {
        Some(q) if q.held => " · Held",
        Some(_) => " · Queued",
        None => "",
    }
}

pub(super) fn phase(task: &Task) -> &'static str {
    if let Some(issue) = review::CheckIssue::of(task) {
        return issue.title();
    }
    match task.phase {
        Phase::Starting => "Starting",
        Phase::Working => "Working",
        Phase::Checking => "Checking",
        Phase::Review => "Ready for review",
        Phase::Deciding => "Decision needed",
        Phase::Applying => "Creating branch",
        Phase::Applied => "Branch created",
        Phase::Stopping => "Stopping",
        Phase::Stopped => "Stopped",
        Phase::Failed => "Work failed",
        Phase::Unknown => "Outcome unknown",
    }
}

/// The person's own edits, which the worker does not see.
fn left_out(repo: &Repo) -> String {
    let items = if repo.excluded == 1 { "item" } else { "items" };
    format!("{} local {items} excluded", repo.excluded)
}

fn repo_label(repo: &Repo) -> String {
    // Zeros until the host has read the repository, and in one without a commit.
    let read = repo.base.bytes().any(|digit| digit != b'0');
    let branch = repo.branch.as_deref().unwrap_or("Detached");
    if read {
        format!("{} / {branch} · {}", repo.name, repo.location)
    } else {
        format!("{} · {}", repo.name, repo.location)
    }
}

pub(super) fn role(role: Role) -> &'static str {
    match role {
        Role::Build => "Implementation",
        Role::Ui => "Interface",
        Role::Lead => "Lead",
        Role::Review => "Review",
    }
}

pub(super) fn terms(route: &Route) -> String {
    format!(
        "{} · {} · {} · {} pays · {}",
        route.model, route.effort, route.account, route.payer, route.destination
    )
}

// GPUI keeps a pending mouse or keyboard press under the row's identity.
// A catalog refresh can reuse both the position and route id for new terms.
fn model_row_id(index: usize, route: &Route) -> ElementId {
    let mut id = DefaultHasher::new();
    (
        index,
        &route.id,
        &route.name,
        &route.provider,
        &route.model,
        &route.effort,
        &route.account,
        &route.payer,
        &route.destination,
        route.role,
        route.ready,
        &route.reason,
    )
        .hash(&mut id);
    ("route", id.finish()).into()
}

pub(super) fn browser(cx: &App) -> bool {
    cx.platform_info().target == gpui::PlatformTarget::Web
}

// Studio's native navigation bindings overlap the browser's own commands.
fn navigation_tip(cx: &App, title: &str, shortcut: &str) -> String {
    if browser(cx) {
        title.to_owned()
    } else {
        format!("{title}   {shortcut}")
    }
}

/// Visible label and corresponding ARIA shortcut for the focused composer.
fn send_key(cx: &App, queue: bool) -> (&'static str, &'static str) {
    if studio_composer::control_shortcuts(cx.platform_info()) {
        if queue {
            ("Ctrl+Shift+Enter", "Control+Shift+Enter")
        } else {
            ("Ctrl+Enter", "Control+Enter")
        }
    } else if queue {
        (
            if browser(cx) {
                "Cmd+Shift+Enter"
            } else {
                "⌘⇧↵"
            },
            "Meta+Shift+Enter",
        )
    } else {
        (if browser(cx) { "Cmd+Enter" } else { "⌘↵" }, "Meta+Enter")
    }
}

fn dictation_toggle(cx: &App) -> &'static str {
    if cx.platform_info().is_mac() {
        "⌘⇧M"
    } else {
        "Ctrl+Shift+M"
    }
}

fn brand() -> Div {
    row()
        .flex_none()
        .gap(px(6.))
        .text_size(px(15.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(img("mark.svg").size(px(23.)))
        .child("Smithers")
}

/// Only the empty stretch and the wordmark initiate a drag. Keep the native
/// traffic lights, and avoid AppKit delaying clicks on header controls.
fn drag_area() -> Div {
    row()
        .h_full()
        .on_mouse_down(gpui::MouseButton::Left, |event, window, _| {
            if event.click_count == 2 {
                window.titlebar_double_click();
            } else {
                window.start_window_move();
            }
        })
}

struct Help(String);
impl Render for Help {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .rounded(px(5.))
            .bg(rgb(INK))
            .text_color(rgb(PAPER))
            .font_family("Geist")
            .text_size(px(12.))
            .line_height(px(17.))
            .px(px(9.))
            .py(px(5.))
            .max_w(px(300.))
            .child(self.0.clone())
    }
}

pub(super) fn tip(text: impl Into<String>) -> impl Fn(&mut Window, &mut App) -> gpui::AnyView {
    let text = text.into();
    move |_, cx| cx.new(|_| Help(text.clone())).into()
}

fn tool(
    id: &'static str,
    label: &'static str,
    symbol: Glyph,
    enabled: bool,
    action: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    hit(id, label, enabled, action)
        .size(px(30.))
        .min_w(px(30.))
        .p_0()
        .flex_none()
        .child(icon(symbol).text_color(rgb(if enabled { INK } else { 0xb3b4ac })))
        .when(enabled, |s| {
            s.hover(|s| s.bg(rgb(HOVER))).active(|s| s.bg(rgb(RULE)))
        })
}

fn keycap(shortcut: &'static str) -> Div {
    div()
        .flex_none()
        .rounded(px(4.))
        .text_size(px(11.))
        .line_height(px(16.))
        .font_weight(FontWeight::MEDIUM)
        .border_1()
        .border_color(gpui::rgba(0x20211e30))
        .px(px(4.))
        .child(shortcut)
}

// Terms can match different fields, while quoted phrases stay together.
fn search_terms(query: &str) -> Vec<&str> {
    let mut terms = Vec::new();
    for (i, part) in query.split('"').enumerate() {
        if i % 2 == 0 {
            terms.extend(part.split_whitespace());
        } else if !part.trim().is_empty() {
            terms.push(part.trim());
        }
    }
    terms
}

fn phase_icon(task: &Task) -> gpui::Svg {
    let (glyph, color) = match task.phase {
        Phase::Review | Phase::Deciding => (Glyph::Review, GOLD),
        Phase::Failed | Phase::Unknown => (Glyph::Alert, RED),
        Phase::Applied => (Glyph::Check, GREEN),
        Phase::Stopped => (Glyph::Stop, DIM),
        _ => (Glyph::Clock, DIM),
    };
    icon(glyph).size(px(15.)).text_color(rgb(color))
}

fn work_title(title: &str, suggested: bool) -> Div {
    let title = div()
        .truncate()
        .text_size(px(13.))
        .line_height(px(18.))
        .font_weight(FontWeight::MEDIUM)
        .child(crate::files::compact_references(title).unwrap_or_else(|| title.to_owned()));
    if !suggested {
        return title.w_full();
    }
    // Reserve space for the cue without crowding the status and queue line.
    row()
        .w_full()
        .gap(px(5.))
        .child(title.flex_1().min_w_0())
        .child(
            small()
                .debug_selector(|| "view-suggestion".into())
                .flex_none()
                .text_size(px(11.))
                .line_height(px(16.))
                .text_color(rgb(GOLD))
                .child(VIEW_SUGGESTION),
        )
}

impl<P: Port> Render for WorkingPage<P> {
    fn render(&mut self, window: &mut Window, cx: &mut Cx<P>) -> impl IntoElement {
        if let Some(setup) = self.setup_view() {
            // No hidden editor shortcuts, focus targets or accessibility nodes.
            return div().id("draft-setup").size_full().child(setup.clone());
        }
        let live = self.port.borrow();
        let model = live.model();
        let viewport = window.viewport_size();
        let rail = viewport.width >= px(RAIL_MIN) && !self.rail_hidden;
        let available = viewport.width - px(if rail { RAIL_WIDTH } else { 0. });
        let narrow = available < px(646.);
        let margin = available > px(800.);
        let mut page = row()
            .id("studio")
            .role(Aria::Application)
            .aria_label("Smithers")
            .size_full()
            .items_start()
            .gap_0()
            .overflow_hidden()
            .track_focus(&self.root)
            .font_family("Geist")
            .text_size(px(14.))
            .line_height(px(20.))
            .bg(rgb(PAPER))
            .text_color(rgb(INK))
            .when(live.can_speak() || self.reading.is_some(), |s| {
                s.capture_key_down(cx.listener(Self::status_keys))
            })
            .on_action(cx.listener(|page, _: &OpenCommands, w, cx| page.open_commands(w, cx)))
            .capture_key_down(cx.listener(Self::prompt_keys))
            .on_key_down(cx.listener(Self::keys))
            .on_key_up(cx.listener(|page, ev: &KeyUpEvent, _, cx| {
                if ev.keystroke.key == "f8" && page.recording.as_ref().is_some_and(|r| r.held) {
                    page.stop_recording();
                    cx.notify();
                }
            }));
        #[cfg(unix)]
        if self.terminal.available() && self.sheet.is_none() {
            page = page.capture_key_down(cx.listener(Self::terminal_shortcuts));
        }
        if let Some(sheet) = &self.sheet {
            return page.child(self.sheet_view(sheet, model, cx));
        }
        if rail {
            page = page.child(self.rail_view(model, false, cx));
        }
        let mut pane = column()
            .flex_1()
            .min_h_0()
            .h_full()
            .gap_0()
            .child(self.header(model, available, rail, cx));
        #[cfg(unix)]
        if self.terminal.expanded() {
            return page.child(pane.child(self.terminal_panel(viewport.height, available, cx)));
        }
        if self.local_draft.is_none() && !model.is_live() {
            let status = match model.status() {
                Status::Syncing => "Syncing · Read only",
                Status::Stale(_) => "Out of date · Read only",
                _ => "Offline · Drafts editable",
            };
            pane = pane.child(
                row()
                    .px(px(14.))
                    .bg(rgb(0xfff1cb))
                    .flex_none()
                    .child(note(status).min_w_0().flex_1().text_color(rgb(INK)))
                    .child(
                        button(
                            "connect",
                            "Reconnect",
                            true,
                            cx.listener(|page, _, _, cx| {
                                page.notice = page.port.borrow_mut().reconnect().err();
                                cx.notify();
                            }),
                        )
                        .flex_none(),
                    ),
            );
        }
        if let Some(message) = &self.notice {
            pane = pane.child(
                column()
                    .id("host-notice")
                    .max_h(viewport.height * 0.23)
                    .overflow_y_scroll()
                    .px(px(14.))
                    .py(px(5.))
                    .bg(rgb(0xffede7))
                    .child(
                        row()
                            .flex_none()
                            .when(narrow, |s| s.flex_col().items_start().gap(px(2.)))
                            .child(
                                note(message)
                                    .min_w_0()
                                    .when(!narrow, |s| s.flex_1())
                                    .text_color(rgb(RED)),
                            )
                            .child(
                                row()
                                    .flex_none()
                                    .children(message.split_once("Run: ").map(|(_, command)| {
                                        let command = command.to_owned();
                                        button("copy", "Copy command", true, move |_, _, cx| {
                                            cx.write_to_clipboard(ClipboardItem::new_string(
                                                command.clone(),
                                            ));
                                        })
                                        .border_color(rgb(EDGE))
                                    }))
                                    .child(button(
                                        "dismiss",
                                        "Dismiss",
                                        true,
                                        cx.listener(|page, _, _, cx| {
                                            page.notice = None;
                                            cx.notify();
                                        }),
                                    )),
                            ),
                    ),
            );
        }
        let mic = if browser(cx) {
            Microphone::Unavailable(String::new())
        } else {
            live.microphone()
        };
        let invitation = match (&mic, &self.recording) {
            (_, Some(r)) if r.stopping => "Finishing dictation",
            (_, Some(r)) if r.listening => "Listening",
            (_, Some(_)) => "Starting microphone",
            (Microphone::Ready, _) if self.here.transcript.is_none() => "Hold F8 to speak",
            (Microphone::NeedsPermission, _) => "Speak or type a request",
            _ if self.local_draft.is_some() => "Type a request",
            _ => "New work",
        };
        let show_voice = matches!(mic, Microphone::Ready | Microphone::NeedsPermission);
        let dock = self.composer(model, mic, narrow, cx);
        let inset = px(if margin { 24. } else { 14. });
        let active = self.files_surface(model, margin, cx).or_else(|| {
            self.current(model)
                .map(|t| self.review(t, model, margin, cx))
        });
        if let Some(work) = active {
            pane = pane.child(work).child(
                scrolling(column().id("dock"), &self.here.dock)
                    .flex_none()
                    .max_h(viewport.height * 0.46)
                    .border_t_1()
                    .border_color(rgb(RULE))
                    .items_center()
                    .px(inset)
                    .py(px(9.))
                    .child(column().flex_none().w_full().max_w(px(1200.)).child(dock)),
            );
        } else {
            // Anchor to the viewport rather than the editor's current height.
            // Typing or receiving a transcript never shifts the insertion point.
            let short = viewport.height < px(565.);
            let top = if short || self.notice.is_some() {
                12.
            } else {
                (f32::from(viewport.height) * 0.39 - 124.).max(18.)
            };
            pane = pane.child(
                scrolling(column().id("opening"), &self.here.dock)
                    .min_h_0()
                    .flex_1()
                    .items_center()
                    .px(inset)
                    .pt(px(top))
                    .pb(px(24.))
                    .child(
                        column()
                            .flex_none()
                            .w_full()
                            .max_w(px(720.))
                            .gap(px(if short { 10. } else { 22. }))
                            .when(self.key.is_some(), |s| s.child(heading("Unlisted work")))
                            .when(
                                self.key.is_none() && (!short || self.local_draft.is_some()),
                                |s| {
                                    s.child(
                                        row()
                                            .justify_center()
                                            .gap(px(10.))
                                            .when(show_voice, |s| {
                                                s.child(row().gap(px(3.)).children(
                                                    [8., 17., 25., 13., 20., 8.].into_iter().map(
                                                        |h| {
                                                            div()
                                                                .w(px(3.))
                                                                .h(px(h))
                                                                .rounded(px(2.))
                                                                .bg(rgb(if h > 18. {
                                                                    0xe2ad0b
                                                                } else {
                                                                    INK
                                                                }))
                                                        },
                                                    ),
                                                ))
                                            })
                                            .child(
                                                heading(invitation).font_weight(FontWeight::MEDIUM),
                                            ),
                                    )
                                },
                            )
                            .child(dock),
                    ),
            );
        }
        #[cfg(unix)]
        if self.terminal.visible {
            pane = pane.child(self.terminal_panel(viewport.height, available, cx));
        }
        page.child(pane)
    }
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn toggle_rail(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.rail_focus.is_focused(w) {
            self.editor.focus(w, cx);
        }
        self.rail_hidden = !self.rail_hidden;
        cx.notify();
    }

    fn header(&self, model: &Model, width: gpui::Pixels, rail: bool, cx: &Cx<P>) -> Div {
        let narrow = width < px(646.);
        let task = self.current(model);
        let native = !browser(cx);
        let mut line = row()
            .gap(px(2.))
            .pl(px(if rail { 10. } else { LIGHTS }))
            .pr(px(10.))
            .h(px(TITLE_HEIGHT))
            .flex_none();
        if rail || width >= px(RAIL_MIN) {
            let title = if rail { "Hide sidebar" } else { "Show sidebar" };
            line = line.child(
                tool(
                    "sidebar",
                    title,
                    Glyph::Sidebar,
                    true,
                    cx.listener(|p, _, w, cx| p.toggle_rail(w, cx)),
                )
                .when(native, |s| s.aria_keyshortcuts("Meta+B"))
                .tooltip(tip(navigation_tip(cx, title, "⌘B"))),
            );
        }
        if !rail {
            line = line.child(
                tool(
                    "work",
                    "Work",
                    Glyph::Search,
                    true,
                    cx.listener(|p, _, w, cx| p.show(Some(Sheet::Work), w, cx)),
                )
                .when(native, |s| s.aria_keyshortcuts("Meta+K"))
                .aria_description(format!("Needs you · {}", self.waiting))
                .tooltip(tip(format!(
                    "{} · Needs you · {}",
                    navigation_tip(cx, "Search work", "⌘K"),
                    self.waiting
                )))
                .when(self.waiting > 0, |s| {
                    s.relative().child(
                        div()
                            .absolute()
                            .right(px(1.))
                            .top(px(2.))
                            .size(px(8.))
                            .rounded(px(4.))
                            .bg(rgb(YELLOW))
                            .border_1()
                            .border_color(rgb(INK)),
                    )
                }),
            );
            if self.can_show_files(model) {
                line = line.child(
                    tool(
                        "files",
                        "Open files",
                        Glyph::File,
                        true,
                        cx.listener(|p, _, w, cx| p.show_files(w, cx)),
                    )
                    .when(native, |s| s.aria_keyshortcuts("Meta+P"))
                    .when(self.files.is_some(), |s| s.bg(rgb(SELECTED)))
                    .tooltip(tip(navigation_tip(cx, "Open files", "⌘P"))),
                );
            }
            if width >= px(390.) {
                line = line.child(
                    tool(
                        "new",
                        "+   New work",
                        Glyph::New,
                        true,
                        cx.listener(|p, _, w, cx| p.go(None, w, cx)),
                    )
                    .when(native, |s| s.aria_keyshortcuts("Meta+N"))
                    .tooltip(tip(navigation_tip(cx, "New work", "⌘N"))),
                );
            }
        }
        if !self.back.is_empty() || !self.forward.is_empty() {
            line = line
                .child(
                    tool(
                        "back",
                        "Back",
                        Glyph::ChevronLeft,
                        !self.back.is_empty(),
                        cx.listener(|p, _, w, cx| p.travel(true, w, cx)),
                    )
                    .tooltip(tip(navigation_tip(cx, "Back", "⌘["))),
                )
                .child(
                    tool(
                        "forward",
                        "Forward",
                        Glyph::ChevronRight,
                        !self.forward.is_empty(),
                        cx.listener(|p, _, w, cx| p.travel(false, w, cx)),
                    )
                    .tooltip(tip(navigation_tip(cx, "Forward", "⌘]"))),
                );
        }
        let mut context = row()
            .gap(px(5.))
            .max_w(if narrow { px(480.) } else { width * 0.55 });
        if let Some(task) = task {
            let name = model
                .repo(&task.plan.repo)
                .map_or(&task.plan.repo, |r| &r.name);
            context = context
                .child(icon(Glyph::Folder).text_color(rgb(DIM)))
                .child(
                    div()
                        .flex_none()
                        .max_w(px(if narrow { 85. } else { 170. }))
                        .truncate()
                        .text_size(px(13.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(words(name)),
                )
                .child(icon(Glyph::Branch).size(px(14.)).text_color(rgb(DIM)))
                .child(
                    small()
                        .min_w_0()
                        .truncate()
                        .font_family("Geist Mono")
                        .text_size(px(12.))
                        .child(words(&task.branch)),
                );
        } else if self.key.is_none() {
            let target = self.here.draft.target.as_ref();
            let repo = target.and_then(|(id, _)| model.repo(id));
            let label = repo.map_or_else(|| "Choose repository".into(), repo_label);
            let mut select = hit(
                "repo",
                label.clone(),
                true,
                cx.listener(|p, _, w, cx| p.show(Some(Sheet::Repos), w, cx)),
            )
            .when(native && self.local_draft.is_some(), |s| {
                s.aria_keyshortcuts(if cx.platform_info().is_mac() {
                    "Meta+O"
                } else {
                    "Control+O"
                })
            })
            .tooltip(tip(label))
            .hover(|s| s.bg(rgb(WASH)))
            .child(icon(Glyph::Folder).text_color(rgb(DIM)))
            .child(
                div()
                    .flex_none()
                    .max_w(px(if narrow { 148. } else { 180. }))
                    .truncate()
                    .child(
                        repo.map_or("Choose repository", |r| r.name.as_str())
                            .to_owned(),
                    ),
            );
            if let Some(repo) = repo
                && repo.base.bytes().any(|digit| digit != b'0')
            {
                select = select
                    .child(icon(Glyph::Branch).size(px(14.)).text_color(rgb(DIM)))
                    .child(
                        small()
                            .min_w_0()
                            .truncate()
                            .font_family("Geist Mono")
                            .text_size(px(12.))
                            .child(repo.branch.as_deref().unwrap_or("Detached").to_owned()),
                    );
            }
            context = context
                .child(select.child(icon(Glyph::ChevronDown).size(px(12.)).text_color(rgb(DIM))));
        }
        let mut second = row().pl(px(11.)).pr(px(10.)).pb(px(5.)).gap(px(4.));
        if narrow {
            second = second.child(context);
        } else {
            line = line.child(context.ml(px(4.)));
        }
        #[cfg(unix)]
        if self.terminal.available() {
            let toggle = tool(
                "terminal-toggle",
                "Toggle terminal",
                Glyph::Terminal,
                true,
                cx.listener(|p, _, w, cx| p.toggle_terminal(w, cx)),
            )
            .aria_keyshortcuts("Control+`")
            .when(self.terminal.visible, |s| s.bg(rgb(SELECTED)))
            .tooltip(tip("Toggle local terminal  ⌃`"));
            if narrow {
                second = second.child(toggle);
            } else {
                line = line.child(toggle);
            }
        }
        let route = self.here.draft.chosen(model);
        let name = route.map_or_else(
            || {
                if model.routes().is_empty() {
                    "Set up models"
                } else {
                    "Choose model"
                }
            },
            |r| r.name.as_str(),
        );
        let model_label = if self.local_draft.is_some() {
            "Set up models".to_owned()
        } else {
            format!("Models · {name}")
        };
        let models = hit(
            "models",
            model_label.clone(),
            true,
            cx.listener(|p, _, w, cx| p.show(Some(Sheet::Models), w, cx)),
        )
        .when(self.local_draft.is_some(), |s| {
            s.aria_description("Choose a repository first, then connect your models.")
        })
        .tooltip(tip(model_label))
        .max_w(px(if narrow { 185. } else { 250. }))
        .hover(|s| s.bg(rgb(WASH)))
        .child(icon(Glyph::Layers).text_color(rgb(DIM)))
        .child(div().min_w_0().truncate().child(name.to_owned()))
        .child(icon(Glyph::ChevronDown).size(px(12.)).text_color(rgb(DIM)));
        line = line
            .child(drag_area().min_w(px(16.)).flex_1())
            .child(models);
        if let Some(task) = task {
            let subject = task.binding();
            let stop = task.runs.iter().any(|r| !r.withdrawn)
                && !task.stop_requested
                && task.phase != Phase::Applying;
            let mut state = row().gap(px(4.)).flex_none();
            if !narrow || !stop {
                state = state
                    .child(phase_icon(task))
                    .child(note(phase(task)).text_size(px(12.)).text_color(rgb(INK)));
            }
            if stop {
                let available = model.is_live()
                    && !self
                        .requests
                        .iter()
                        .any(|p| p.key == self.key && matches!(p.intent, Intent::Stop));
                state = state.child(
                    button(
                        "stop",
                        "Stop work",
                        available,
                        cx.listener(move |p, _, _, cx| {
                            p.enqueue(
                                Command::Stop {
                                    expect: subject.clone(),
                                },
                                Intent::Stop,
                                cx,
                            )
                        }),
                    )
                    .flex_row_reverse()
                    .gap(px(5.))
                    .child(icon(Glyph::Stop).size(px(13.)).text_color(rgb(RED)))
                    .flex_none()
                    .text_color(rgb(RED)),
                );
            }
            if narrow {
                second = second.child(div().flex_1()).child(state);
            } else {
                line = line.child(state.ml(px(10.)));
            }
        }
        column()
            .gap_0()
            .flex_none()
            .border_b_1()
            .border_color(rgb(RULE))
            .child(line)
            .when(narrow, |s| s.child(second))
    }

    fn keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        let k = &e.keystroke;
        let key = k.key.as_str();
        let m = k.modifiers;
        // The focused composer handles submit and editing first. Leave
        // browser shortcuts to the browser, including in file and diff views.
        // Shift+F8 for local playback runs during capture above.
        if self.editing_phrase(cx)
            || (browser(cx) && (m.platform || m.control || m.alt || key == "f8"))
        {
            return;
        }
        // Both shortcuts are local to the foreground Studio window. A media-key
        // release may finish a hold, never a toggle or a button-initiated capture.
        let hold = key == "f8" && !m.alt && !m.platform && !m.control && !m.shift;
        let toggle = key == "m" && m.shift && m.secondary(cx) && m.number_of_modifiers() == 2;
        if self.sheet.is_none() && m.secondary(cx) && m.shift && !m.alt && key == "p" && !e.is_held
        {
            self.open_commands(w, cx);
        } else if matches!(self.sheet, Some(Sheet::Commands(_))) && self.command_key(e, w, cx) {
            // The search field leaves arrow navigation to the palette.
        } else if key == "tab" && !m.alt && !m.platform && !m.control {
            if m.shift {
                w.focus_prev(cx);
            } else {
                w.focus_next(cx);
            }
            reveal_focus(w, cx);
        } else if key == "escape" && self.recording.is_some() {
            self.stop_recording();
        } else if key == "escape" && self.sheet.is_some() {
            if !e.is_held {
                self.back_from_sheet(w, cx);
            }
        } else if matches!(self.sheet, Some(Sheet::VoiceModels | Sheet::Confirm(_)))
            && !m.modified()
        {
            // Read-only rows and long requests need keyboard scrolling between tab stops.
            let mut offset = self.dialog.offset();
            let bottom = -self.dialog.max_offset().y.max(px(0.));
            let page = (self.dialog.bounds().size.height - px(24.)).max(px(24.));
            offset.y = match key {
                "up" => offset.y + px(24.),
                "down" => offset.y - px(24.),
                "pageup" => offset.y + page,
                "pagedown" => offset.y - page,
                "home" => px(0.),
                "end" => bottom,
                _ => return,
            }
            .clamp(bottom, px(0.));
            self.dialog.set_offset(offset);
        } else if self.sheet.is_none() && (hold || toggle) && w.is_window_active() {
            if !e.is_held && toggle && self.recording.is_some() {
                self.stop_recording();
            } else if !e.is_held && self.recording.is_none() && self.here.queue_edit.is_none() {
                let mic = self.port.borrow().microphone();
                match mic {
                    Microphone::NeedsPermission => self.show(Some(Sheet::Permission), w, cx),
                    Microphone::Ready => self.start_recording(hold, w, cx),
                    Microphone::Unavailable(reason) | Microphone::Denied(reason) => {
                        self.here.details_open = true;
                        self.here.dock.scroll_to_bottom();
                        if reason.trim().is_empty() {
                            self.here.message = Some("Dictation is unavailable.".into());
                        }
                    }
                    Microphone::Requesting => {}
                }
            }
        } else if self.sheet.is_none()
            && m.secondary(cx)
            && !m.alt
            && !m.shift
            && !e.is_held
            && matches!(key, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
        {
            let index = usize::from(key.as_bytes()[0] - b'1');
            let id = self
                .rail_task(self.port.borrow().model(), index)
                .map(|t| t.id.clone());
            if let Some(id) = id {
                self.rail_cursor = index;
                self.rail.scroll_to_item(index, ScrollStrategy::Nearest);
                self.go(Some(id), w, cx);
            } else {
                return;
            }
        } else if self.sheet.is_none() && self.workspace_key(e, w, cx) {
            // Consumed by the focused surface. Suppress the platform default below.
        } else if self.sheet.is_none()
            && (m.secondary(cx) || m.platform)
            && m.number_of_modifiers() == 1
            && !e.is_held
        {
            // Accept the displayed Command bindings and the host's native
            // shortcut modifier. Browser combinations already returned above.
            match key {
                "o" if self.local_draft.is_some() => self.open_setup(w, cx),
                "k" => self.show(Some(Sheet::Work), w, cx),
                "p" => {
                    let supported = self.can_show_files(self.port.borrow().model());
                    if supported {
                        self.show_files(w, cx);
                    }
                }
                "l" if !self.here.draft.oversized() => {
                    self.editor.focus(w, cx);
                    reveal_focus(w, cx);
                }
                "n" => self.go(None, w, cx),
                "b" if w.viewport_size().width >= px(RAIL_MIN) => self.toggle_rail(w, cx),
                "[" | "]" => self.travel(key == "[", w, cx),
                _ => return,
            }
        } else if !m.modified()
            && (self.rail_focus.is_focused(w)
                || matches!(self.sheet, Some(Sheet::Work)) && self.search.focused(w, cx))
        {
            let count = self.rail_count(self.port.borrow().model());
            if count == 0 {
                return;
            }
            match key {
                "enter" if !e.is_held && self.rail_focus.is_focused(w) => self.open_result(w, cx),
                _ if self.rail_focus.is_focused(w) || matches!(key, "up" | "down") => {
                    let Some(next) = workspace::move_cursor(key, self.rail_cursor, count) else {
                        return;
                    };
                    self.rail_cursor = next;
                }
                _ => return,
            }
            self.rail
                .scroll_to_item(self.rail_cursor, ScrollStrategy::Nearest);
        } else if self.diff_focus.is_focused(w) && !m.modified() {
            if !self.diff_key(e, w, cx) {
                return;
            }
        } else {
            return;
        }
        w.prevent_default();
        cx.stop_propagation();
        cx.notify();
    }

    pub(super) fn filter(&mut self, cx: &mut Cx<P>) {
        let live = self.port.borrow();
        let model = live.model();
        // Host updates and navigation refresh this count. Rendering a draft
        // should only touch the visible rows, even at the 16k task limit.
        let attention = Attention::new(model);
        let query = if matches!(self.sheet, Some(Sheet::Work)) {
            self.search.text(cx).trim().to_lowercase()
        } else {
            String::new()
        };
        self.waiting = 0;
        let terms = search_terms(&query);
        self.filtered =
            (self.needs_you || !terms.is_empty() || !self.pinned.is_empty()).then(Vec::new);
        for (index, task) in model.tasks().iter().enumerate() {
            let needed = attention.needs_you(task);
            self.waiting += usize::from(needed);
            if let Some(rows) = &mut self.filtered
                && (!self.needs_you || needed)
                && (terms.is_empty() || {
                    let repo = model.repo(&task.plan.repo).map_or("", |r| r.name.as_str());
                    let fields = [
                        &task.id[..],
                        &task.plan.repo,
                        repo,
                        &task.branch,
                        &task.text,
                    ]
                    .map(str::to_lowercase);
                    terms
                        .iter()
                        .all(|term| fields.iter().any(|s| s.contains(term)))
                })
            {
                rows.push(index);
            }
        }
        if !self.pinned.is_empty()
            && let Some(rows) = &mut self.filtered
        {
            rows.sort_by_key(|&ix| !self.pinned.contains(&model.tasks()[ix].id));
        }
        self.rail_cursor = self
            .rail_cursor
            .min(self.rail_count(model).saturating_sub(1));
        cx.notify();
    }

    pub(super) fn toggle_pin(&mut self, cx: &mut Cx<P>) {
        let Some(id) = self.key.clone() else {
            return;
        };
        if !self.pinned.remove(&id) {
            self.pinned.insert(id.clone());
        }
        self.filter(cx);
        let live = self.port.borrow();
        if let Some(index) = (0..self.rail_count(live.model()))
            .find(|i| self.rail_task(live.model(), *i).is_some_and(|t| t.id == id))
        {
            self.rail_cursor = index;
            self.rail.scroll_to_item(index, ScrollStrategy::Nearest);
        }
    }

    pub(super) fn next_waiting(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let live = self.port.borrow();
        let model = live.model();
        let attention = Attention::new(model);
        let count = self.rail_count(model);
        let start = (0..count)
            .find(|&i| {
                self.rail_task(model, i)
                    .is_some_and(|t| Some(&t.id) == self.key.as_ref())
            })
            .map_or(0, |i| i + 1);
        let next = (start..count).chain(0..start).find_map(|i| {
            let task = self.rail_task(model, i)?;
            attention.needs_you(task).then(|| (i, task.id.clone()))
        });
        drop(live);
        if let Some((i, id)) = next {
            self.rail_cursor = i;
            self.rail.scroll_to_item(i, ScrollStrategy::Nearest);
            self.go(Some(id), w, cx);
        }
    }

    pub(super) fn open_result(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let id = self
            .rail_task(self.port.borrow().model(), self.rail_cursor)
            .map(|task| task.id.clone());
        if id.is_some() {
            self.go(id, w, cx);
        }
    }

    fn rail_count(&self, model: &Model) -> usize {
        self.filtered.as_ref().map_or(model.tasks().len(), Vec::len)
    }

    fn rail_task<'a>(&self, model: &'a Model, index: usize) -> Option<&'a Task> {
        let ix = match &self.filtered {
            Some(rows) => *rows.get(index)?,
            None => index,
        };
        model.tasks().get(ix)
    }

    fn rail_view(&self, model: &Model, sheet: bool, cx: &Cx<P>) -> Div {
        let count = self.rail_count(model);
        let mut rail = column()
            .min_h_0()
            .h_full()
            .gap_0()
            .when(!sheet, |s| {
                s.w(px(RAIL_WIDTH))
                    .flex_none()
                    .bg(rgb(RAIL))
                    .border_r_1()
                    .border_color(rgb(RULE))
                    .child(
                        drag_area()
                            .h(px(TITLE_HEIGHT))
                            .flex_none()
                            .pl(px(LIGHTS))
                            .child(brand()),
                    )
            })
            .when(sheet, |s| s.child(self.search.element()));
        let native = !browser(cx);
        let active_new = !sheet && self.key.is_none() && self.files.is_none();
        let active_files = self.files.is_some();
        let mut nav = column().gap(px(2.)).p(px(8.)).flex_none().child(
            hit(
                "new",
                "+   New work",
                true,
                cx.listener(|p, _, w, cx| p.go(None, w, cx)),
            )
            .when(native, |s| s.aria_keyshortcuts("Meta+N"))
            .justify_start()
            .h(px(34.))
            .gap(px(10.))
            .when(active_new, |s| s.bg(rgb(SELECTED)))
            .hover(move |s| s.bg(rgb(if active_new { SELECTED_HOVER } else { HOVER })))
            .child(icon(Glyph::New))
            .child("New work")
            .child(div().flex_1())
            .when(native, |s| s.child(small().text_size(px(12.)).child("⌘N"))),
        );
        if !sheet {
            nav = nav.child(
                hit(
                    "search",
                    "Search work",
                    true,
                    cx.listener(|p, _, w, cx| p.show(Some(Sheet::Work), w, cx)),
                )
                .when(native, |s| s.aria_keyshortcuts("Meta+K"))
                .justify_start()
                .h(px(34.))
                .gap(px(10.))
                .hover(|s| s.bg(rgb(HOVER)))
                .child(icon(Glyph::Search))
                .child("Search")
                .child(div().flex_1())
                .when(native, |s| s.child(small().text_size(px(12.)).child("⌘K"))),
            );
        }
        if !sheet && self.can_show_files(model) {
            nav = nav.child(
                hit(
                    "files",
                    "Open files",
                    true,
                    cx.listener(|p, _, w, cx| p.show_files(w, cx)),
                )
                .when(native, |s| s.aria_keyshortcuts("Meta+P"))
                .justify_start()
                .h(px(34.))
                .gap(px(10.))
                .when(active_files, |s| s.bg(rgb(SELECTED)))
                .hover(move |s| s.bg(rgb(if active_files { SELECTED_HOVER } else { HOVER })))
                .child(icon(Glyph::File))
                .child("Open files")
                .child(div().flex_1())
                .when(native, |s| s.child(small().text_size(px(12.)).child("⌘P"))),
            );
        }
        let filtering = self.needs_you;
        let prompt = if filtering {
            "Show all work"
        } else {
            "Needs you"
        };
        nav = nav.child(
            hit(
                "needs",
                format!("{prompt} · {}", self.waiting),
                true,
                cx.listener(|p, _, _, cx| {
                    p.needs_you = !p.needs_you;
                    p.rail_cursor = 0;
                    p.rail.scroll_to_item(0, ScrollStrategy::Top);
                    p.filter(cx);
                }),
            )
            .debug_selector(|| "needs".into())
            .justify_start()
            .h(px(34.))
            .gap(px(10.))
            .when(filtering, |s| s.bg(rgb(SELECTED)))
            .hover(move |s| s.bg(rgb(if filtering { SELECTED_HOVER } else { HOVER })))
            .child(icon(Glyph::Inbox))
            .child(prompt)
            .child(div().flex_1())
            .child(
                small()
                    .rounded(px(4.))
                    .px(px(6.))
                    .text_size(px(12.))
                    .when(self.waiting > 0, |s| s.bg(rgb(YELLOW)).text_color(rgb(INK)))
                    .child(self.waiting.to_string()),
            ),
        );
        rail = rail.child(nav);
        let list_title = if sheet {
            "Results"
        } else if filtering {
            "Needs you"
        } else {
            "Work"
        };
        rail = rail.child(
            row()
                .mx(px(16.))
                .pt(px(13.))
                .pb(px(8.))
                .border_t_1()
                .border_color(rgb(RULE))
                .justify_between()
                .child(
                    small()
                        .text_size(px(12.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(list_title),
                )
                .child(small().text_size(px(12.)).child(count.to_string())),
        );
        if count == 0 {
            let message = if sheet {
                "No matching work"
            } else if filtering {
                "Nothing needs your attention"
            } else if self.local_draft.is_some() || model.is_live() {
                "No work yet"
            } else {
                "No work loaded"
            };
            rail = rail
                .child(note(message).mx(px(16.)).mt(px(6.)))
                .child(div().flex_1());
        } else {
            rail = rail.child(
                div()
                    .id("rail")
                    .role(Aria::List)
                    .aria_label("Work")
                    .track_focus(&self.rail_focus)
                    .mx(px(8.))
                    .min_h_0()
                    .flex_1()
                    .overflow_hidden()
                    .child(
                        uniform_list(
                            "tasks",
                            count,
                            cx.processor(move |page, range: Range<usize>, w, cx| {
                                let live = page.port.borrow();
                                let model = live.model();
                                let attention = Attention::new(model);
                                let searching = sheet && page.search.focused(w, cx);
                                let choosing = page.rail_focus.is_focused(w) || searching;
                                // Uniform list rows lay out as independent roots. Give the
                                // row its actual viewport width before the text is measured.
                                let width =
                                    page.rail.0.borrow().last_item_size.map(|s| s.item.width);
                                range
                                    .filter_map(|ix| {
                                        let task = page.rail_task(model, ix)?;
                                        let id = task.id.clone();
                                        let active = page.key.as_ref() == Some(&id);
                                        let focused = choosing && page.rail_cursor == ix;
                                        let title = page.workspace.task_title(task, model);
                                        let repo = model
                                            .repo(&task.plan.repo)
                                            .map_or(&task.plan.repo, |r| &r.name);
                                        let status = match task.problem.as_deref() {
                                            Some(code)
                                                if review::CheckIssue::of(task).is_none() =>
                                            {
                                                Problem::of(code).what
                                            }
                                            _ => phase(task).into(),
                                        };
                                        let pinned = if page.pinned.contains(&id) {
                                            "Pinned · "
                                        } else {
                                            ""
                                        };
                                        let detail = format!(
                                            "{pinned}{repo} · {status}{}",
                                            queue_suffix(task)
                                        );
                                        let suggested = attention.suggested(task);
                                        let mut label = format!("{title}, {detail}");
                                        if suggested {
                                            label.push_str(" · ");
                                            label.push_str(VIEW_SUGGESTION);
                                        }
                                        Some(
                                            row()
                                                .id(format!("task-{id}"))
                                                .debug_selector(|| format!("task-{id}"))
                                                .when_some(width, |s, width| s.w(width))
                                                .h(px(54.))
                                                .gap(px(8.))
                                                .role(Aria::ListItem)
                                                .aria_label(label)
                                                .aria_selected(if searching {
                                                    focused
                                                } else {
                                                    active
                                                })
                                                .aria_position_in_set(ix + 1)
                                                .aria_size_of_set(count)
                                                .px(px(8.))
                                                .rounded(px(5.))
                                                .border_1()
                                                .border_color(gpui::transparent_black())
                                                .when(active, |s| s.bg(rgb(SELECTED)))
                                                .when(focused, |s| {
                                                    s.border_color(rgb(INK))
                                                        .aria_active_descendant()
                                                })
                                                .cursor_pointer()
                                                .when(!active, |s| s.tooltip(tip(title.to_owned())))
                                                .hover(move |s| {
                                                    s.bg(rgb(if active {
                                                        SELECTED_HOVER
                                                    } else {
                                                        HOVER
                                                    }))
                                                })
                                                .child(phase_icon(task))
                                                .child(
                                                    column()
                                                        .flex_1()
                                                        .gap(px(1.))
                                                        .child(work_title(title, suggested))
                                                        .child(
                                                            small()
                                                                .w_full()
                                                                .truncate()
                                                                .text_ellipsis_middle()
                                                                .text_size(px(12.))
                                                                .line_height(px(17.))
                                                                .child(detail),
                                                        ),
                                                )
                                                .on_click(cx.listener(move |page, _, w, cx| {
                                                    page.rail_cursor = ix;
                                                    page.go(Some(id.clone()), w, cx);
                                                })),
                                        )
                                    })
                                    .collect::<Vec<_>>()
                            }),
                        )
                        .size_full()
                        .track_scroll(&self.rail),
                    ),
            );
        }
        if !sheet && self.local_draft.is_some() {
            rail = rail.child(
                row()
                    .h(px(36.))
                    .flex_none()
                    .px(px(16.))
                    .border_t_1()
                    .border_color(rgb(RULE))
                    .child(icon(Glyph::Device).text_color(rgb(DIM)))
                    .child(note("Local draft").text_size(px(12.))),
            );
        } else if !sheet {
            let host = match model.status() {
                Status::Syncing => "Connecting",
                Status::Stale(_) => "Out of date",
                Status::Live => "Connected",
                _ => "Offline",
            };
            let target = self
                .here
                .draft
                .target
                .as_ref()
                .and_then(|(id, _)| model.repo(id));
            rail = rail.child(
                row()
                    .h(px(36.))
                    .flex_none()
                    .px(px(16.))
                    .border_t_1()
                    .border_color(rgb(RULE))
                    .child(icon(Glyph::Device).text_color(rgb(DIM)))
                    .child(
                        note(target.map_or("Host", |repo| repo.location.as_str()))
                            .text_size(px(12.))
                            .truncate(),
                    )
                    .child(div().flex_1())
                    .child(
                        div()
                            .flex_none()
                            .size(px(6.))
                            .rounded(px(3.))
                            .bg(rgb(if model.is_live() { GREEN } else { DIM })),
                    )
                    .child(note(host).text_size(px(12.)).flex_none()),
            );
        }
        rail
    }

    fn back_from_sheet(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if matches!(self.sheet, Some(Sheet::VoiceModels)) {
            // Check access again without replacing the reviewed task or terms.
            self.show(Some(Sheet::ChatGpt), w, cx);
            self.inspect_chatgpt_on_entry(w, cx);
        } else {
            self.show(None, w, cx);
        }
    }

    fn selectable_model<'a>(&self, model: &'a Model, index: usize) -> Option<&'a Route> {
        if !matches!(self.sheet, Some(Sheet::Models)) || !model.is_live() {
            return None;
        }
        let route = model.routes().get(index)?;
        if self.here.draft.follow_up {
            let pinned = &self.current(model)?.plan.route;
            if pinned.id != route.id || pinned.provider != route.provider {
                return None;
            }
        }
        runnable(route).then_some(route)
    }

    fn sheet_view(&self, sheet: &Sheet, model: &Model, cx: &Cx<P>) -> Div {
        let title = match sheet {
            Sheet::Models | Sheet::VoiceModels => "Models",
            Sheet::Repos => "Choose repository",
            Sheet::Commands(_) => "Command palette",
            Sheet::Work => "Work",
            Sheet::Permission => "Dictation on this device",
            Sheet::ChatGpt => "ChatGPT Voice",
            Sheet::Confirm(open) => open.title(),
        };
        let frame = column().size_full().gap_0().items_center().child(
            drag_area()
                .h(px(TITLE_HEIGHT))
                .w_full()
                .flex_none()
                .pl(px(LIGHTS))
                .border_b_1()
                .border_color(rgb(RULE))
                .child(brand()),
        );
        let mut body = column().gap(px(16.)).w_full().max_w(px(710.)).child(
            row()
                .justify_between()
                .flex_wrap()
                .child(heading(title).track_focus(&self.heading))
                .when(matches!(sheet, Sheet::Work), |s| {
                    s.child(div().flex_1()).children(self.speaker(cx, true))
                })
                .child(
                    button(
                        "close",
                        if matches!(sheet, Sheet::VoiceModels) {
                            "Back to Voice"
                        } else {
                            "Back"
                        },
                        true,
                        cx.listener(|page, _, w, cx| page.back_from_sheet(w, cx)),
                    )
                    .aria_keyshortcuts("Escape")
                    .child(keycap("Esc")),
                ),
        );
        if matches!(sheet, Sheet::Work) {
            return frame.child(
                body.flex_1()
                    .min_h_0()
                    .p(px(18.))
                    .child(self.rail_view(model, true, cx).flex_1()),
            );
        }
        match sheet {
            Sheet::Commands(palette) => {
                return frame.child(
                    body.flex_1()
                        .min_h_0()
                        .p(px(18.))
                        .child(self.command_view(palette, model, cx)),
                );
            }
            Sheet::Models | Sheet::VoiceModels => {
                let viewing = matches!(sheet, Sheet::VoiceModels);
                let pinned = self.current(model).filter(|_| self.here.draft.follow_up);
                body = body.child(note(if model.routes().is_empty() {
                    "No models listed. Configure a model on the host to start work."
                } else if viewing && self.key.is_some() {
                    "Voice uses this task’s original model. Check its availability on the host."
                } else if viewing {
                    "Check model availability on the host, then return to Voice."
                } else if pinned.is_some() {
                    "Follow-ups use the same model. Edit the full request to switch models."
                } else {
                    "Choose an implementation or interface model. The host reports available routes here."
                }));
                for (index, route) in model.routes().iter().enumerate() {
                    let detail = route.reason.as_deref().unwrap_or(if route.ready {
                        "Ready"
                    } else {
                        "Unavailable"
                    });
                    let mut item = column()
                        .id(model_row_id(index, route))
                        .pt(px(16.))
                        .border_t_1()
                        .border_color(rgb(RULE))
                        .child(note(format!(
                            "{} · {} · {}",
                            role(route.role),
                            route.provider,
                            detail
                        )))
                        .child(
                            div()
                                .font_weight(FontWeight::MEDIUM)
                                .text_size(px(17.))
                                .child(words(&route.name)),
                        )
                        .child(note(terms(route)));
                    if let Some(choice) = self.selectable_model(model, index) {
                        let chosen = self.here.draft.route.as_ref();
                        let selected = chosen.is_some_and(|chosen| chosen.is_choice(choice));
                        let choice = choice.clone();
                        item = item.child(
                            row().child(
                                button(
                                    format!("choose-{}", route.id),
                                    if selected {
                                        "Selected"
                                    } else {
                                        "Use this model"
                                    },
                                    true,
                                    cx.listener(move |p, _, w, cx| {
                                        // The catalog may also change before the next redraw.
                                        if p.selectable_model(p.port.borrow().model(), index)
                                            != Some(&choice)
                                        {
                                            cx.notify();
                                            return;
                                        }
                                        p.here.draft.route = Some(choice.clone());
                                        p.save(&p.key.clone());
                                        p.show(None, w, cx);
                                    }),
                                )
                                .debug_selector(|| format!("choose-{}", route.id))
                                .border_color(rgb(EDGE)),
                            ),
                        );
                    }
                    body = body.child(item);
                }
            }
            Sheet::Repos => {
                if model.repos().is_empty() {
                    body = body.child(note(
                        "No repositories listed. Add a repository on the host.",
                    ));
                }
                for (index, repo) in model.repos().iter().enumerate() {
                    let target = (repo.id.clone(), repo.base.clone());
                    let enabled = model.is_live() && repo.ready;
                    let mut item = column()
                        .id(("repository", index))
                        .pt(px(16.))
                        .border_t_1()
                        .border_color(rgb(RULE))
                        .child(
                            div()
                                .text_size(px(17.))
                                .font_weight(FontWeight::MEDIUM)
                                .child(words(repo_label(repo))),
                        )
                        .child(note(format!("Base {} · {}", repo.base, left_out(repo))));
                    if enabled {
                        item = item.child(
                            row().child(
                                button(
                                    format!("repo-{}", repo.id),
                                    "Use repository",
                                    true,
                                    cx.listener(move |p, _, w, cx| {
                                        p.here.draft.target = Some(target.clone());
                                        p.save(&p.key.clone());
                                        p.show(None, w, cx);
                                    }),
                                )
                                .border_color(rgb(EDGE)),
                            ),
                        );
                    } else {
                        item = item.child(note(
                            repo.reason.as_deref().unwrap_or("Repository unavailable"),
                        ));
                    }
                    body = body.child(item);
                }
            }
            Sheet::ChatGpt => body = body.child(self.chatgpt_sheet(model, cx)),
            Sheet::Permission => {
                let mic = self.port.borrow().microphone();
                let ready = mic == Microphone::NeedsPermission;
                body = body
                    .child(div().text_size(px(16.)).line_height(px(25.)).child(words(
                        "Audio stays on this device. Dictation edits your draft. Voice shortcuts only show information.",
                    )))
                    .child(note(if self.local_draft.is_some() { DRAFT_EXAMPLE } else { voice::HELP }))
                    .child(note(format!(
                        "After allowing access, hold F8 to speak or press {} to start and stop dictation.",
                        dictation_toggle(cx)
                    )))
                    .child(row().child(primary(
                        control(
                            "allow",
                            "Allow microphone",
                            ready,
                            cx.listener(|page, _, w, cx| {
                                page.here.message =
                                    page.port.borrow_mut().request_permission().err();
                                page.show(None, w, cx);
                            }),
                        ),
                        ready,
                    )));
            }
            Sheet::Confirm(open) => body = body.child(self.confirmation(open, model, cx)),
            Sheet::Work => {}
        }
        frame.child(
            scrolling(column().id("sheet"), &self.dialog)
                .role(Aria::Dialog)
                .aria_label(title)
                .w_full()
                .flex_1()
                .min_h_0()
                .items_center()
                .px(px(18.))
                .py(px(24.))
                .child(body.flex_none()),
        )
    }

    /// One adjacent action for playback. Its accessible name, identity and
    /// pointer action all switch together so a delayed stop cannot start audio.
    fn speaker(&self, cx: &Cx<P>, compact: bool) -> Option<Stateful<Div>> {
        let speaking = self.reading.is_some();
        if !speaking && !self.port.borrow().can_speak() {
            return None;
        }
        let enabled = self.recording.is_none();
        let (id, label, glyph, hint) = if speaking {
            (
                "stop-speaking",
                "Stop speaking",
                Glyph::Stop,
                "Stop speaking   Esc or Shift+F8",
            )
        } else {
            let hint = if !enabled {
                "Finish dictation to hear status."
            } else if self.local_draft.is_some() {
                "Read the local draft status on this device.   Shift+F8"
            } else if self.key.is_none() || matches!(self.sheet, Some(Sheet::Work)) {
                "Read status on this device. Hear how many tasks need you.   Shift+F8"
            } else {
                "Read status on this device. Hear the current task phase and checks.   Shift+F8"
            };
            ("read-status", "Read status", Glyph::Speaker, hint)
        };
        Some(
            tool(
                id,
                label,
                glyph,
                enabled,
                cx.listener(move |page, _, w, cx| {
                    if page.reading.is_some() == speaking {
                        page.toggle_status(w, cx);
                    }
                }),
            )
            .aria_description(hint)
            .tooltip(tip(hint))
            .when(browser(cx) && !compact, |s| {
                s.w(gpui::auto()).px(px(7.)).child(label)
            })
            .when(enabled, |s| {
                s.track_focus(&self.speaker_focus)
                    .aria_keyshortcuts(if speaking {
                        "Escape Shift+F8"
                    } else {
                        "Shift+F8"
                    })
            })
            .when(speaking, |s| {
                s.bg(rgb(0xffefae))
                    .border_color(rgb(0xead17c))
                    .on_mouse_down_out(cx.listener(|page, _, _, cx| {
                        page.silence();
                        cx.notify();
                    }))
            }),
        )
    }

    /// The host is the source of truth for microphone permission and capture.
    /// A key release stops only a capture begun by holding that key.
    fn microphone_button(
        &self,
        model: &Model,
        mic: &Microphone,
        narrow: bool,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let marked = self.editor.marked(cx) || self.files_marked(cx);
        let draft = &self.here.draft;
        let task = self.current(model);
        let listening = self.recording.is_some();
        let permission = *mic == Microphone::NeedsPermission;
        let off = self.here.queue_edit.is_some()
            || matches!(mic, Microphone::Unavailable(_) | Microphone::Denied(_));
        let (title, enabled, hint) = if let Some(r) = &self.recording {
            if r.stopping {
                ("Ending…", false, "Waiting for the microphone to stop.")
            } else {
                (
                    "Stop listening",
                    true,
                    if r.held {
                        "Release F8 or activate to finish dictation."
                    } else {
                        "Finish dictation and review the draft."
                    },
                )
            }
        } else {
            match mic {
                Microphone::Ready | Microphone::NeedsPermission
                    if self.here.queue_edit.is_some() =>
                {
                    (
                        "Mic off",
                        false,
                        "Finish editing the queued follow-up before dictating.",
                    )
                }
                Microphone::NeedsPermission => (
                    "Turn on microphone",
                    !marked,
                    if marked {
                        "Finish editing this phrase before requesting access."
                    } else {
                        "Review on-device dictation before granting microphone access."
                    },
                ),
                Microphone::Ready if self.here.transcript.is_some() => (
                    "Dictate",
                    false,
                    "Insert or discard the previous transcript first.",
                ),
                Microphone::Ready if self.busy() => (
                    "Dictate",
                    false,
                    "Waiting for the host to confirm your request.",
                ),
                Microphone::Ready if marked => (
                    "Dictate",
                    false,
                    "Finish editing this phrase before dictating.",
                ),
                Microphone::Ready
                    if self.key.is_some() && task.is_none_or(|t| !draft.bound_to(t)) =>
                {
                    (
                        "Dictate",
                        false,
                        "Review the current revision before dictating.",
                    )
                }
                Microphone::Ready if self.local_draft.is_some() => (
                    "Dictate",
                    true,
                    "Click to dictate or hold F8. Your words stay in the draft until you start work.",
                ),
                Microphone::Ready if draft.follow_up => (
                    "Dictate",
                    true,
                    "Click or hold F8 to dictate a follow-up. Review it before sending.",
                ),
                Microphone::Ready => (
                    "Dictate",
                    true,
                    "Click to dictate or hold F8. Try “Smithers, what needs me?”",
                ),
                Microphone::Requesting => {
                    ("Requesting…", false, "Waiting for microphone permission.")
                }
                Microphone::Unavailable(reason) | Microphone::Denied(reason) => {
                    let reason = if !reason.trim().is_empty() {
                        reason.as_str()
                    } else if matches!(mic, Microphone::Denied(_)) {
                        "Microphone access was denied."
                    } else {
                        "Dictation is unavailable."
                    };
                    ("Mic off", false, reason)
                }
            }
        };
        let toggle = dictation_toggle(cx);
        let hint = if enabled && listening {
            format!("{hint} Press {toggle} or Escape to finish.")
        } else if enabled && !permission {
            format!("{hint} Press {toggle} to start and stop without holding a key.")
        } else {
            hint.to_owned()
        };
        let shortcuts = match (cx.platform_info().is_mac(), listening) {
            (true, false) => "F8 Meta+Shift+M",
            (true, true) => "Escape Meta+Shift+M",
            (false, false) => "F8 Control+Shift+M",
            (false, true) => "Escape Control+Shift+M",
        };
        let glyph = if listening {
            Glyph::Stop
        } else if off {
            Glyph::MicOff
        } else {
            Glyph::Mic
        };
        let color = if listening {
            RED
        } else if enabled {
            INK
        } else {
            DIM
        };
        let text = match (title, narrow) {
            ("Turn on microphone", true) => "Enable mic",
            ("Stop listening", true) => "Stop mic",
            _ => title,
        };
        let mic = hit(
            "dictate",
            title,
            enabled,
            cx.listener(move |p, _, w, cx| {
                if listening {
                    p.stop_recording();
                    cx.notify();
                } else if permission && p.here.queue_edit.is_none() {
                    p.show(Some(Sheet::Permission), w, cx);
                } else {
                    p.start_recording(false, w, cx);
                }
            }),
        )
        .flex_none()
        .px(px(if narrow { 7. } else { 10. }))
        .aria_description(hint.clone())
        .tooltip(tip(hint))
        .child(icon(glyph).size(px(18.)).text_color(rgb(color)))
        .child(text)
        .when(enabled, |s| s.aria_keyshortcuts(shortcuts))
        .when(!listening && enabled && !permission, |s| {
            s.child(keycap(if narrow { "F8" } else { "Hold F8" }))
        });
        if listening {
            mic.text_color(rgb(RED))
                .bg(rgb(0xffe6df))
                .border_color(rgb(RED))
                .hover(|s| s.bg(rgb(0xffd6cb)))
        } else if enabled && task.is_none() && draft.text.trim().is_empty() {
            primary(mic, true).px(px(11.)).h(px(35.))
        } else if enabled {
            mic.bg(rgb(0xffefae))
                .border_color(rgb(0xead17c))
                .hover(|s| s.bg(rgb(YELLOW)))
        } else {
            mic.text_color(rgb(DIM)).bg(rgb(WASH))
        }
    }

    fn request_details(
        &self,
        model: &Model,
        mic: &Microphone,
        narrow: bool,
        edit_in_bar: bool,
        cx: &Cx<P>,
    ) -> Div {
        let draft = &self.here.draft;
        let task = self.current(model);
        let mut summary = String::from("Details");
        let mut details = Vec::new();
        if let Some((id, base)) = &draft.target {
            if let Some(repo) = model.repo(id) {
                if task.is_none() && repo.base == *base {
                    summary = if repo.excluded == 0 {
                        "Isolated copy".to_owned()
                    } else if narrow {
                        format!("{} excluded", repo.excluded)
                    } else {
                        format!("Isolated copy · {}", left_out(repo))
                    };
                }
                details.push(format!("{} · {} · Base {base}", repo.name, repo.location));
                if task.is_none() && repo.base == *base && repo.excluded != 0 {
                    details.push(left_out(repo));
                }
            } else {
                details.push(format!("{id} · Base {base}"));
            }
        }
        if let Some(t) = task {
            details.push(format!("Branch · {}", t.branch));
        }
        if let Some(route) = draft.chosen(model) {
            details.push(terms(route));
        }
        if browser(cx) && model.door() == Some(Door::Person) {
            details.push(
                if task.is_some() {
                    "Open this task in Studio on Mac and choose ChatGPT Voice."
                } else {
                    "Open Studio on Mac and choose ChatGPT Voice."
                }
                .into(),
            );
        }
        if let Microphone::Denied(reason) | Microphone::Unavailable(reason) = mic
            && !reason.trim().is_empty()
        {
            details.push(reason.clone());
        }
        if matches!(mic, Microphone::Ready | Microphone::NeedsPermission) {
            details.push(format!(
                "Dictate on this device · Hold F8 or toggle with {} · Esc finishes",
                dictation_toggle(cx)
            ));
            details.push(
                if self.local_draft.is_some() {
                    DRAFT_EXAMPLE
                } else {
                    voice::HELP
                }
                .into(),
            );
        }
        let open = self.here.details_open;
        let mut line = row().gap(px(4.)).justify_between();
        if !details.is_empty() {
            let label = if open { "Hide details" } else { "Show details" };
            let full = details.join("\n");
            let detail = hit(
                "details",
                label,
                true,
                cx.listener(|p, _, _, cx| {
                    p.here.details_open = !p.here.details_open;
                    if p.here.details_open {
                        p.here.dock.scroll_to_bottom();
                    } else {
                        p.here.dock.set_offset(Default::default());
                    }
                    cx.notify();
                }),
            )
            .debug_selector(|| "request-details".into())
            .aria_expanded(open)
            .aria_description(full.clone())
            .tooltip(tip(full))
            .px(px(4.))
            .h(px(25.))
            .gap(px(4.))
            .text_color(rgb(DIM))
            .text_size(px(12.))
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
            .child(div().truncate().min_w_0().child(summary));
            line = line.child(detail);
        }
        if let Some(task) = task {
            let changed = draft.has_edits(task);
            if draft.bound_to(task) && (changed || !edit_in_bar) {
                let revision = task.revision;
                let expected = task.binding();
                if changed {
                    line = line
                        .child(
                            note(format!("Unsent · r{revision}"))
                                .text_size(px(12.))
                                .text_color(rgb(GOLD))
                                .flex_none(),
                        )
                        .child(
                            button(
                                "restore",
                                "Discard edits",
                                self.recording.is_none() && !self.busy(),
                                cx.listener(move |p, _, w, cx| p.resolve(&expected, false, w, cx)),
                            )
                            .debug_selector(|| "restore".into())
                            .h(px(25.))
                            .px(px(4.))
                            .text_size(px(12.))
                            .flex_none(),
                        );
                } else if draft.follow_up || model.can_draft_follow_up(task) {
                    let (action, hint) = if draft.follow_up {
                        ("Edit request", "Edit the complete instruction instead")
                    } else {
                        ("Follow up", "Add a message to the current request")
                    };
                    let to_follow_up = !draft.follow_up;
                    line = line.child(
                        button(
                            "switch-composer",
                            action,
                            self.can_switch_composer(cx),
                            cx.listener(move |p, _, w, cx| {
                                p.switch_composer(&expected, to_follow_up, w, cx);
                            }),
                        )
                        .h(px(25.))
                        .px(px(5.))
                        .text_size(px(12.))
                        .tooltip(tip(hint))
                        .aria_description(hint),
                    );
                } else {
                    line = line.child(
                        button(
                            "edit-request",
                            format!("r{revision} · Full instruction"),
                            true,
                            cx.listener(|p, _, w, cx| {
                                p.editor.focus(w, cx);
                                reveal_focus(w, cx);
                            }),
                        )
                        .h(px(25.))
                        .px(px(4.))
                        .text_size(px(12.))
                        .text_color(rgb(DIM))
                        .tooltip(tip(navigation_tip(
                            cx,
                            "Edit the complete instruction",
                            "⌘L",
                        )))
                        .when(!browser(cx), |s| {
                            s.aria_keyshortcuts("Meta+L").child(keycap("⌘L"))
                        }),
                    );
                }
            }
        } else if matches!(self.here.storage, Some((_, Storage::Saved))) && !draft.text.is_empty() {
            line = line.child(
                row()
                    .gap(px(3.))
                    .flex_none()
                    .child(icon(Glyph::Check).size(px(14.)).text_color(rgb(GREEN)))
                    .child(
                        note(if browser(cx) {
                            "Saved in this tab"
                        } else if narrow {
                            "Saved"
                        } else {
                            "Saved on this device"
                        })
                        .text_size(px(12.)),
                    ),
            );
        } else if self.local_draft.is_some() {
            let hint = if narrow {
                "Set up a repository and model to start."
            } else {
                "Draft here first. Set up a repository and model when you’re ready to start."
            };
            line = line.child(note(hint).min_w_0().text_size(px(12.)));
        } else if !narrow && matches!(mic, Microphone::Ready | Microphone::NeedsPermission) {
            line = line.child(note("On-device dictation").text_size(px(12.)));
        }
        let mut panel = column().gap(px(3.)).child(line);
        if open && !details.is_empty() {
            panel = panel.child(
                column()
                    .debug_selector(|| "request-hints".into())
                    .flex_none()
                    .gap(px(3.))
                    .px(px(10.))
                    .py(px(7.))
                    .rounded(px(4.))
                    .bg(rgb(WASH))
                    .children(
                        details
                            .into_iter()
                            .map(|detail| note(detail).text_size(px(12.))),
                    ),
            );
        }
        panel
    }

    fn composer(&self, model: &Model, mic: Microphone, narrow: bool, cx: &Cx<P>) -> Div {
        let task = self.current(model);
        let draft = &self.here.draft;
        let blocked = self.blocked(model, Delivery::Now, cx);
        let limit = self.follow_up_limit(model);
        let edit = task.filter(|t| {
            draft.bound_to(t)
                && (limit.is_some() || files::needs_scope_edit(t, draft) || draft.stopped_turn(t))
        });
        let after = task.filter(|t| {
            edit.is_none()
                && self.here.queue_edit.is_none()
                && draft.follow_up
                && model.allows_queue(t)
        });
        let mut body = column().gap(px(5.)).w_full().flex_none();
        if let Some(task) = task
            && let Some(queued) = &task.queued
        {
            body = body.child(self.queued_message(model, task, queued, cx));
        }
        if let Some(edit) = &self.here.queue_edit {
            body = body.child(self.queue_editor(edit, model, cx));
        }
        if draft.oversized() {
            return body
                .child(
                    row()
                        .flex_wrap()
                        .child(note("Saved draft exceeds 64 KiB · Read only").text_color(rgb(RED)))
                        .children(self.speaker(cx, true))
                        .children(self.chatgpt_button(model, narrow, cx)),
                )
                .child(words(&draft.text));
        }
        if let Some(task) = task {
            let revision = draft.revision.unwrap_or(0);
            if !draft.bound_to(task) {
                let expected = task.binding();
                let keep = expected.clone();
                let same_target = draft
                    .target
                    .as_ref()
                    .is_some_and(|(id, base)| *id == task.plan.repo && *base == task.plan.base);
                body = body.child(
                    row()
                        .flex_wrap()
                        .child(
                            note(format!("Draft for r{revision} · Now r{}", task.revision))
                                .text_color(rgb(RED)),
                        )
                        .child(button(
                            "reset",
                            "Load current scope",
                            true,
                            cx.listener(move |p, _, w, cx| p.resolve(&expected, false, w, cx)),
                        ))
                        .when(same_target, |s| {
                            s.child(button(
                                "keep",
                                format!("Keep my edits for r{}", task.revision),
                                model.is_live(),
                                cx.listener(move |p, _, w, cx| p.resolve(&keep, true, w, cx)),
                            ))
                        }),
                );
            }
            if let Some(reference) = &draft.line {
                body = body.child(self.reference(reference, task, cx));
            }
        }
        if let Some(receipt) = self.voice_receipt(model, narrow, cx) {
            body = body.child(receipt);
        }
        if let Some(transcript) = &self.here.transcript {
            body = body.child(
                column()
                    .border_l_2()
                    .border_color(rgb(INK))
                    .pl(px(12.))
                    .child(note("Transcript · Review before inserting"))
                    .child(
                        div()
                            .id("transcript")
                            .max_h(px(100.))
                            .overflow_y_scroll()
                            .child(words(transcript)),
                    )
                    .child(
                        row()
                            .flex_wrap()
                            .child(button(
                                "insert",
                                "Insert transcript",
                                true,
                                cx.listener(|p, _, w, cx| {
                                    if let Some(text) = &p.here.transcript
                                        && p.editor.insert(p.editor.token(cx), text, w, cx)
                                    {
                                        p.here.transcript = None;
                                        p.editor.focus(w, cx);
                                        p.changed(cx);
                                    }
                                }),
                            ))
                            .child(button(
                                "discard",
                                "Discard",
                                true,
                                cx.listener(|p, _, _, cx| {
                                    p.here.transcript = None;
                                    cx.notify();
                                }),
                            )),
                    ),
            );
        }
        let mut notices = Vec::new();
        let submit = if self.local_draft.is_some() {
            let mac = cx.platform_info().is_mac();
            let setup = control(
                "setup",
                "Set up",
                true,
                cx.listener(|p, _, w, cx| p.open_setup(w, cx)),
            )
            .when(!browser(cx), |s| {
                s.aria_keyshortcuts(if mac { "Meta+O" } else { "Control+O" })
            })
            .aria_description("Choose a repository and model. Your draft stays here.")
            .tooltip(tip("Set up a repository and model"))
            .when(!browser(cx) && !narrow, |s| {
                s.child(keycap(if mac { "⌘O" } else { "Ctrl+O" }))
            });
            if draft.text.is_empty()
                && matches!(mic, Microphone::Ready | Microphone::NeedsPermission)
            {
                setup
                    .border_color(rgb(EDGE))
                    .hover(|s| s.bg(rgb(WASH)))
                    .flex_none()
            } else {
                primary(setup, true)
            }
        } else if let Some(task) = edit {
            let expected = task.binding();
            let references = files::incomplete_scope(task);
            let (id, action) = if references {
                ("edit-references", "Edit references")
            } else {
                ("edit-request", "Edit request")
            };
            let fits = !draft.follow_up
                || draft.text.len() <= follow_up_room(task, studio_composer::MAX_BYTES);
            let enabled = self.can_switch_composer(cx) && fits;
            let hint = if !fits {
                if limit != Some(EDITOR_LIMIT) {
                    notices.push(note(EDITOR_LIMIT));
                }
                EDITOR_LIMIT
            } else if enabled && draft.stopped_turn(task) {
                let hint =
                    "Edit request adds your unsent message to the full draft. Nothing is sent.";
                notices.push(note(hint));
                hint
            } else if enabled && !references {
                if draft.text.is_empty() {
                    "Open the full request without sending."
                } else {
                    "Open both together without sending. Discarding edits removes this follow-up too."
                }
            } else if enabled && draft.follow_up && !draft.text.is_empty() {
                let warning = "Editing references adds this follow-up to the full draft. Discarding edits removes it too.";
                notices.push(note(warning));
                warning
            } else if enabled {
                files::EDIT_SCOPE
            } else if self.sheet.is_some() {
                "Close the open panel first."
            } else if self.files_marked(cx) {
                "Finish editing this phrase."
            } else {
                blocked.unwrap_or("Finish the current edit first.")
            };
            let edit = control(
                id,
                action,
                enabled,
                cx.listener(move |p, _, w, cx| {
                    if p.here.draft.follow_up {
                        p.switch_composer(&expected, false, w, cx);
                    } else {
                        p.editor.focus(w, cx);
                        reveal_focus(w, cx);
                    }
                }),
            )
            .debug_selector(move || id.into())
            .when(enabled, |s| s.aria_description(hint.to_owned()))
            .when(!enabled, |s| {
                // Don't let the page take focus while the follow-up needs shortening.
                s.on_mouse_down(gpui::MouseButton::Left, |_, w, _| w.prevent_default())
            })
            .tooltip(tip(hint.to_owned()));
            primary(edit, enabled)
        } else {
            let label = match task {
                Some(_) if after.is_some() => "Send now",
                Some(_) if draft.follow_up => "Send follow-up",
                Some(t)
                    if t.text == draft.text
                        && !files::incomplete_scope(t)
                        && matches!(t.phase, Phase::Stopped | Phase::Failed) =>
                {
                    "Retry work"
                }
                Some(_) => "Review correction",
                None => "Start",
            };
            let enabled = blocked.is_none();
            let (key, aria) = send_key(cx, false);
            let expected = task.map(Task::binding);
            let token = self.editor.token(cx);
            let submit = control(
                "submit",
                label,
                enabled,
                cx.listener(move |p, _, w, cx| {
                    if p.current(p.port.borrow().model()).map(Task::binding) == expected
                        && p.editor.token(cx) == token
                    {
                        p.submit(Delivery::Now, w, cx);
                    }
                }),
            )
            .aria_keyshortcuts(aria)
            .when(!narrow, |s| s.child(keycap(key)))
            .when(narrow && task.is_none(), |s| {
                s.child(icon(Glyph::ArrowUp).text_color(rgb(if enabled { INK } else { DIM })))
            });
            let submit = if let Some(reason) = blocked {
                submit
                    .aria_description(reason.to_owned())
                    .tooltip(tip(reason.to_owned()))
            } else {
                submit.tooltip(tip(format!("{label}   {key}")))
            };
            if enabled {
                primary(submit, true)
            } else {
                submit.text_color(rgb(DIM)).bg(rgb(WASH)).flex_none()
            }
        };
        let mut bar = row()
            .w_full()
            .flex_wrap()
            .gap(px(4.))
            .px(px(if narrow { 6. } else { 9. }))
            .when(!browser(cx), |s| {
                s.child(self.microphone_button(model, &mic, narrow, cx))
            })
            .children(self.speaker(cx, narrow && task.is_some()))
            .children(self.chatgpt_button(model, narrow, cx));
        if !browser(cx)
            && !narrow
            && task.is_none()
            && let Microphone::Denied(reason) | Microphone::Unavailable(reason) = &mic
        {
            bar = bar.child(
                note(reason)
                    .text_size(px(12.))
                    .min_w_0()
                    .truncate()
                    .flex_1(),
            );
        } else {
            bar = bar.child(div().flex_1());
        }
        let submit = submit
            .when(narrow, |s| s.px(px(8.)))
            .when(task.is_none(), |s| s.h(px(35.)));
        // Keep the two choices together if the voice controls need their own line.
        if let Some(active) = after {
            let choices = row()
                .gap(px(5.))
                .flex_none()
                .child(self.after_button(model, active, narrow, cx))
                .when(model.supports_follow_up(), |s| s.child(submit));
            bar = bar.child(choices);
        } else {
            bar = bar.child(submit);
        }
        let mut frame = column()
            .w_full()
            .flex_none()
            .gap(px(if task.is_some() { 6. } else { 10. }))
            .pt(px(if task.is_some() { 8. } else { 12. }))
            .pb(px(if task.is_some() { 7. } else { 9. }))
            .rounded(px(if task.is_some() { 7. } else { 10. }))
            .bg(rgb(SHEET))
            .border_1()
            .border_color(rgb(if self.recording.is_some() { RED } else { EDGE }))
            .child(focus_target(div()).child(self.editor.element()));
        if !browser(cx)
            && !self.editor.marked(cx)
            && let Some(trigger) = self.trigger(model)
        {
            frame = frame.child(
                small()
                    .id("completion-hint")
                    .role(Aria::Status)
                    .aria_label(trigger.hint())
                    .px(px(12.))
                    .text_color(rgb(GOLD))
                    .child(trigger.hint()),
            );
        }
        if !self.here.stash.is_empty() {
            let count = self.here.stash.len();
            let action = self.stash_action().unwrap_or("Stash prompt");
            frame = frame.child(
                row()
                    .mx(px(10.))
                    .gap(px(6.))
                    .flex_wrap()
                    .child(note(format!("{count} stashed")))
                    .child(
                        button(
                            "stash-prompt",
                            action,
                            !self.busy() && self.recording.is_none(),
                            cx.listener(|p, _, w, cx| p.stash_prompt(w, cx)),
                        )
                        .tooltip(tip(format!("{action}  ⌘S"))),
                    ),
            );
        }
        if self
            .here
            .checklist_added
            .as_ref()
            .is_some_and(|token| *token == self.editor.token(cx))
        {
            let done = "Checklist added to draft";
            frame = frame.child(
                small()
                    .id("checklist-added")
                    .role(Aria::Status)
                    .aria_label(done)
                    .px(px(12.))
                    .text_color(rgb(GREEN))
                    .child(done),
            );
        }
        if let Some(r) = &self.recording {
            let state = if r.stopping {
                "Ending dictation"
            } else if r.listening && r.held {
                "Listening · Release F8 to finish"
            } else if r.listening {
                "Listening · Esc to finish"
            } else {
                "Starting microphone"
            };
            let mut status = column().gap(px(3.)).px(px(12.)).child(
                // Expose the stable capture state separately from speculative words.
                row()
                    .id("dictation-status")
                    .role(Aria::Status)
                    .aria_label(state)
                    .gap(px(6.))
                    .child(div().flex_none().size(px(7.)).rounded(px(4.)).bg(rgb(RED)))
                    .child(
                        small()
                            .child(state)
                            .text_color(rgb(RED))
                            .font_weight(FontWeight::MEDIUM),
                    ),
            );
            if !r.partial.is_empty() && !r.moved {
                // Preserve the full transcript in the speech state. Keep the
                // most recent words beside Stop during long utterances.
                let limit = if narrow { 68 } else { 150 };
                let latest = match r.partial.char_indices().rev().nth(limit) {
                    Some((i, _)) => format!("…{}", &r.partial[i..]),
                    None => r.partial.clone(),
                };
                status = status.child(div().line_clamp(2).child(words(latest)));
            }
            frame = frame.child(status);
        }
        body = body.child(frame.child(bar)).child(self.request_details(
            model,
            &mic,
            narrow,
            edit.is_some(),
            cx,
        ));
        if !draft.follow_up && draft.text.contains("[Source ") && blocked != Some(files::EDIT_SCOPE)
        {
            notices.push(note(
                "Source references limit edits to the named files. Keep each reference complete.",
            ));
        }
        if let Some((_, Storage::Failed(message))) = &self.here.storage {
            notices.push(note(format!("Draft not saved · {message}")).text_color(rgb(RED)));
        }
        if let Some(message) = &self.here.message {
            notices.push(
                row()
                    .child(note(message).flex_1().min_w_0().text_color(rgb(RED)))
                    .child(
                        button(
                            "clear",
                            "Dismiss",
                            true,
                            cx.listener(|p, _, _, cx| {
                                p.here.message = None;
                                cx.notify();
                            }),
                        )
                        .flex_none(),
                    ),
            );
        }
        let queue_only = after.is_some() && !model.supports_follow_up();
        let detail = if queue_only {
            self.blocked(model, Delivery::After, cx)
        } else {
            blocked
        };
        if let Some(reason) = detail {
            // The placeholder and connection banner already explain the empty
            // and offline states. Keep every blocker on the action itself.
            let needs_detail = self.busy()
                || limit.is_some()
                || self.editor.marked(cx)
                || draft.line.is_some()
                || draft.text.len() > MAX_TEXT_BYTES
                || (model.is_live()
                    && !draft.text.trim().is_empty()
                    && task.is_none_or(|t| {
                        draft.has_edits(t) || matches!(t.phase, Phase::Failed | Phase::Stopped)
                    }));
            if needs_detail
                && self.here.queue_edit.is_none()
                && self.recording.is_none()
                && self.here.transcript.is_none()
                && self.here.message.as_deref() != Some(reason)
            {
                notices.push(note(reason));
            }
        } else if draft.follow_up {
            let active = task.is_some_and(|t| t.runs.iter().any(|r| !r.withdrawn));
            notices.push(note(if queue_only {
                "After this waits for a clean result."
            } else if after.is_some() {
                "Send now may lose unfinished work. After this waits for a clean result."
            } else if active {
                "Restarts active work. Unfinished changes may be lost."
            } else {
                "Adds to this request using the same model and file scope."
            }));
        } else if task.is_some_and(files::incomplete_scope) && !draft.text.contains("[Source ") {
            notices.push(note("The full request will use all approved files."));
        } else if task.is_some() {
            notices.push(note(
                "Replaces the full instruction and stops earlier runs.",
            ));
        }
        if !notices.is_empty() {
            body = body.child(column().gap(px(4.)).children(notices));
        }
        body
    }

    fn can_switch_composer(&self, cx: &App) -> bool {
        self.sheet.is_none()
            && self.here.queue_edit.is_none()
            && !self.busy()
            && self.recording.is_none()
            && self.here.transcript.is_none()
            && self.here.draft.line.is_none()
            && !self.editor.marked(cx)
            && !self.files_marked(cx)
    }

    fn switch_composer(
        &mut self,
        expected: &Subject,
        follow_up: bool,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        if !self.can_switch_composer(cx) {
            return;
        }
        self.changed(cx);
        let next = {
            let live = self.port.borrow();
            let model = live.model();
            let Some(task) = self.current(model) else {
                return;
            };
            let draft = &self.here.draft;
            let keep_turn = draft.follow_up
                && (files::incomplete_scope(task)
                    || self.follow_up_limit(model).is_some()
                    || draft.stopped_turn(task));
            if task.binding() != *expected
                || !draft.bound_to(task)
                || (draft.has_edits(task) && !keep_turn)
                || draft.follow_up == follow_up
                || (follow_up
                    && (files::incomplete_scope(task) || !model.can_draft_follow_up(task)))
            {
                return;
            }
            if keep_turn && draft.text.len() > follow_up_room(task, studio_composer::MAX_BYTES) {
                return;
            }
            Draft::for_mode(task, model, follow_up)
        };
        self.interrupt();
        let previous = std::mem::take(&mut self.here.draft);
        self.here.fill(next);
        if !follow_up && !previous.text.is_empty() {
            // Keep the terms reviewed with these words, even if the catalog
            // reused the route ID. Leave the original instruction in given.
            let draft = &mut self.here.draft;
            draft.route = previous.route;
            draft.text.push_str(FOLLOW_UP_SEPARATOR);
            draft.text.push_str(&previous.text);
            let end = draft.text.encode_utf16().count();
            draft.selection = end..end;
        }
        self.here.message = None;
        self.load_editor(w, cx);
        self.editor.focus(w, cx);
        reveal_focus(w, cx);
        self.save(&self.key.clone());
        cx.notify();
    }

    fn resolve(&mut self, expected: &Subject, keep: bool, w: &mut Window, cx: &mut Cx<P>) {
        if self.editor.marked(cx) || self.recording.is_some() || self.busy() {
            return;
        }
        let given = {
            let live = self.port.borrow();
            let model = live.model();
            let Some(t) = self.current(model) else { return };
            if t.binding() != *expected {
                return;
            }
            if keep {
                Draft::for_mode(t, model, self.here.draft.follow_up)
            } else {
                Draft::for_task(t, model)
            }
        };
        self.interrupt();
        if keep {
            self.changed(cx);
            if self.here.draft.target != given.target {
                return;
            }
            self.here.draft.revision = given.revision;
            self.here.draft.line = None;
            self.here.given = given;
        } else {
            self.here.fill(given);
        }
        self.here.message = None;
        self.load_editor(w, cx);
        self.editor.focus(w, cx);
        reveal_focus(w, cx);
        self.save(&self.key.clone());
        cx.notify();
    }
}
