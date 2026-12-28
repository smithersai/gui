use std::hash::{DefaultHasher, Hash, Hasher};
use std::panic::Location;

use super::*;
use gpui::{
    ClickEvent, ClipboardItem, Div, ElementId, FontWeight, KeyDownEvent, KeyUpEvent, Role as Aria,
    ScrollStrategy, Stateful, Text, div, img, px, rgb, svg, uniform_list,
};
use studio_model::{Problem, Repo, Status};

pub(super) const PAPER: u32 = 0xfaf9f6;
pub(super) const INK: u32 = 0x20211e;
pub(super) const DIM: u32 = 0x60625b;
pub(super) const RULE: u32 = 0xdadbd3;
pub(super) const EDGE: u32 = 0x85877e;
pub(super) const RED: u32 = 0x9d302a;
pub(super) const GREEN: u32 = 0x246441;
pub(super) const WASH: u32 = 0xefefe9;
const YELLOW: u32 = 0xffda45;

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
        .text_size(px(32.))
        .line_height(px(39.))
        .font_weight(FontWeight::MEDIUM)
        .child(text.to_owned())
}

/// The shape and behavior of every button. GPUI allows one hover style for each element, so
/// [`button`] and [`primary`] each add their own.
pub(super) fn control(
    id: impl Into<ElementId>,
    label: impl Into<String>,
    enabled: bool,
    action: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let label = label.into();
    let base = row()
        .id(id)
        .role(Aria::Button)
        .aria_label(label.clone())
        .px(px(10.))
        .h(px(44.))
        .min_w(px(44.))
        .justify_center()
        .rounded(px(7.))
        .border_1()
        .border_color(gpui::transparent_black())
        .font_weight(FontWeight::MEDIUM)
        .text_size(px(14.))
        .line_height(px(20.))
        .child(div().min_w_0().truncate().child(label));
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
    let base = control.px(px(20.)).flex_none().min_w(px(92.));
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

/// The next step is a person's.
fn waits(task: &Task) -> bool {
    use Phase::{Deciding, Failed, Review, Unknown};
    matches!(task.phase, Deciding | Failed | Unknown | Review)
}

pub(super) fn phase(task: &Task) -> &'static str {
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

fn role(role: Role) -> &'static str {
    match role {
        Role::Build => "Implementation",
        Role::Ui => "Interface",
        Role::Lead => "Lead",
        Role::Review => "Review",
    }
}

fn terms(route: &Route) -> String {
    format!(
        "{} · {} · {} · {} pays · {}",
        route.model, route.effort, route.account, route.payer, route.destination
    )
}

fn brand() -> Div {
    row()
        .flex_none()
        .gap(px(9.))
        .text_size(px(18.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(img("mark.svg").size(px(27.)))
        .child("Smithers")
}

impl<P: Port> Render for WorkingPage<P> {
    fn render(&mut self, window: &mut Window, cx: &mut Cx<P>) -> impl IntoElement {
        let live = self.port.borrow();
        let model = live.model();
        let width = window.viewport_size().width;
        let narrow = width < px(600.);
        let compact = narrow && window.viewport_size().height < px(560.);
        let rail = width >= px(1024.) && !model.tasks().is_empty();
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
            .on_key_down(cx.listener(Self::keys))
            .on_key_up(cx.listener(|page, ev: &KeyUpEvent, _, cx| {
                if ev.keystroke.key == "f8" && page.recording.as_ref().is_some_and(|r| r.held) {
                    page.stop_recording();
                    cx.notify();
                }
            }));
        if let Some(sheet) = &self.sheet {
            return page.child(self.sheet_view(sheet, model, cx));
        }
        if rail {
            page = page.child(self.rail_view(model, false, cx));
        }
        let mut pane = column()
            .flex_1()
            .h_full()
            .gap_0()
            .child(self.header(model, narrow, rail, cx));
        if !model.is_live() {
            let status = match model.status() {
                Status::Syncing => "Syncing · Read only",
                Status::Stale(_) if narrow => "Out of date · Read only",
                Status::Stale(_) => "Snapshot out of date · Read only",
                _ if narrow => "Offline · Drafts editable",
                _ => "Offline · Drafts remain editable",
            };
            pane = pane.child(
                row()
                    .px(px(20.))
                    .bg(rgb(WASH))
                    .flex_none()
                    .child(note(status).min_w_0().flex_1())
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
                row()
                    .px(px(20.))
                    .child(note(message).min_w_0().flex_1().text_color(rgb(RED)))
                    .children(message.split_once("Run: ").map(|(_, command)| {
                        let command = command.to_owned();
                        button("copy", "Copy command", true, move |_, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(command.clone()));
                        })
                        .flex_none()
                    }))
                    .child(
                        button(
                            "dismiss",
                            "Dismiss",
                            true,
                            cx.listener(|page, _, _, cx| {
                                page.notice = None;
                                cx.notify();
                            }),
                        )
                        .flex_none(),
                    ),
            );
        }
        let inset = if narrow { 20. } else { 40. };
        let dock = self.composer(model, live.microphone(), narrow, cx);
        if let Some(task) = self.current(model) {
            let margin = width >= px(1200.);
            pane = pane.child(self.review(task, model, margin, cx)).child(
                column()
                    .id("dock")
                    .overflow_y_scroll()
                    .flex_none()
                    .max_h(window.viewport_size().height * 0.49)
                    .border_t_1()
                    .border_color(rgb(RULE))
                    .items_center()
                    .px(px(inset))
                    .py(px(12.))
                    .child(
                        column()
                            .w_full()
                            .max_w(px(1024.))
                            .when(margin, |s| s.pl(px(112.)))
                            .child(dock),
                    ),
            );
        } else {
            let top = if compact {
                12.
            } else {
                (f32::from(window.viewport_size().height) * 0.28 - 72.).max(24.)
            };
            pane = pane.child(
                column()
                    .id("opening")
                    .overflow_y_scroll()
                    .flex_1()
                    .items_center()
                    .px(px(inset))
                    .pt(px(top))
                    .pb(px(if compact { 12. } else { 40. }))
                    .child(
                        column()
                            .flex_none()
                            .w_full()
                            .max_w(px(912.))
                            .gap(px(if compact { 12. } else { 24. }))
                            .child(heading(if self.key.is_some() {
                                "Unlisted work"
                            } else {
                                "New work"
                            }))
                            .child(dock),
                    ),
            );
        }
        page.child(pane)
    }
}

impl<P: Port> WorkingPage<P> {
    fn header(&self, model: &Model, narrow: bool, rail: bool, cx: &Cx<P>) -> Div {
        let task = self.current(model);
        let mut line = row()
            .gap(px(2.))
            .h(px(60.))
            .when(!rail && (!narrow || model.tasks().is_empty()), |s| {
                s.child(brand())
            });
        if !rail && (!model.tasks().is_empty() || self.key.is_some()) {
            line = line.child(button(
                "work",
                "Work",
                true,
                cx.listener(|p, _, w, cx| {
                    p.show(Some(Sheet::Work), w, cx);
                }),
            ));
        }
        if !self.back.is_empty() || !self.forward.is_empty() {
            line = line
                .child(
                    button(
                        "back",
                        "‹",
                        !self.back.is_empty(),
                        cx.listener(|page, _, w, cx| page.travel(true, w, cx)),
                    )
                    .aria_label("Back")
                    .text_size(px(24.)),
                )
                .child(
                    button(
                        "forward",
                        "›",
                        !self.forward.is_empty(),
                        cx.listener(|page, _, w, cx| page.travel(false, w, cx)),
                    )
                    .aria_label("Forward")
                    .text_size(px(24.)),
                );
        }
        if let Some(task) = task
            && !narrow
        {
            let repo = model.repo(&task.plan.repo);
            line = line.child(
                note(format!(
                    "{} / {} · {}",
                    repo.map_or(task.plan.repo.as_str(), |r| r.name.as_str()),
                    &task.plan.base[..8],
                    repo.map_or("Host", |r| r.location.as_str())
                ))
                .truncate(),
            );
        }
        let model_label = match self.here.draft.chosen(model) {
            Some(route) if !narrow => format!("Models · {}", route.name),
            None if !narrow && model.routes().is_empty() => "Models · Set up".into(),
            None if !narrow => "Models · Choose".into(),
            _ => "Models".into(),
        };
        let models = button(
            "models",
            model_label,
            true,
            cx.listener(|p, _, w, cx| p.show(Some(Sheet::Models), w, cx)),
        );
        line = line
            .child(div().flex_1())
            .child(models.max_w(px(if narrow { 96. } else { 260. })));
        let mut top = column()
            .gap_0()
            .px(px(if narrow { 12. } else { 24. }))
            .flex_none()
            .border_b_1()
            .border_color(rgb(RULE));
        if let Some(task) = task {
            let subject = task.binding();
            let stop = task.runs.iter().any(|r| !r.withdrawn)
                && !task.stop_requested
                && task.phase != Phase::Applying;
            let mut state = row().child(note(phase(task)).text_color(rgb(INK)));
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
                    .flex_none()
                    .text_color(rgb(RED)),
                );
            }
            if narrow {
                top = top.child(line);
                line = row()
                    .h(px(44.))
                    .justify_between()
                    .child(note(&task.plan.repo).truncate())
                    .child(state);
            } else {
                line = line.child(state.ml(px(16.)));
            }
        }
        top.child(line)
    }

    fn keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        let k = &e.keystroke;
        let key = k.key.as_str();
        let m = k.modifiers;
        if self.editor.marked(cx) || self.search.marked(cx) {
            return;
        }
        if key == "tab" && !m.alt && !m.platform && !m.control {
            if m.shift {
                w.focus_prev(cx);
            } else {
                w.focus_next(cx);
            }
        } else if key == "escape" && self.recording.is_some() {
            self.stop_recording();
        } else if key == "escape" && self.sheet.is_some() {
            self.show(None, w, cx);
        } else if self.sheet.is_none()
            && key == "f8"
            && !e.is_held
            && !m.alt
            && !m.platform
            && !m.control
            && !m.shift
        {
            self.start_recording(true, w, cx);
        } else if self.sheet.is_none() && m.secondary(cx) && !e.is_held {
            match key {
                "k" => self.show(Some(Sheet::Work), w, cx),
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
                "up" => self.rail_cursor = self.rail_cursor.saturating_sub(1),
                "down" => self.rail_cursor = (self.rail_cursor + 1).min(count - 1),
                "enter" if !e.is_held && self.rail_focus.is_focused(w) => self.open_result(w, cx),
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
        let query = if matches!(self.sheet, Some(Sheet::Work)) {
            self.search.text(cx).trim().to_lowercase()
        } else {
            String::new()
        };
        self.filtered = (self.needs_you || !query.is_empty()).then(|| {
            model
                .tasks()
                .iter()
                .enumerate()
                .filter_map(|(index, task)| {
                    if self.needs_you && !waits(task) {
                        return None;
                    }
                    (query.is_empty()
                        || task.text.to_lowercase().contains(&query)
                        || task.plan.repo.to_lowercase().contains(&query)
                        || model
                            .repo(&task.plan.repo)
                            .is_some_and(|r| r.name.to_lowercase().contains(&query))
                        || task.branch.to_lowercase().contains(&query))
                    .then_some(index)
                })
                .collect()
        });
        self.rail_cursor = self
            .rail_cursor
            .min(self.rail_count(model).saturating_sub(1));
        cx.notify();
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
            .gap(px(4.))
            .when(!sheet, |s| {
                s.w(px(224.))
                    .flex_none()
                    .border_r_1()
                    .border_color(rgb(RULE))
                    .child(row().h(px(60.)).pl(px(22.)).child(brand()))
            })
            .when(sheet, |s| s.child(self.search.element()))
            .child(
                button(
                    "new",
                    "+   New work",
                    true,
                    cx.listener(|p, _, w, cx| p.go(None, w, cx)),
                )
                .justify_start()
                .mx(px(10.)),
            );
        if !sheet {
            rail = rail.child(
                button(
                    "search",
                    "Search       ⌘K",
                    true,
                    cx.listener(|p, _, w, cx| p.show(Some(Sheet::Work), w, cx)),
                )
                .justify_start()
                .mx(px(10.))
                .aria_keyshortcuts("Meta+K"),
            );
        }
        rail = rail.child(
            button(
                "needs",
                if self.needs_you {
                    "Show all work".into()
                } else {
                    let waiting = model.tasks().iter().filter(|task| waits(task));
                    format!("Needs you · {}", waiting.count())
                },
                true,
                cx.listener(|p, _, _, cx| {
                    p.needs_you = !p.needs_you;
                    p.rail_cursor = 0;
                    p.rail.scroll_to_item(0, ScrollStrategy::Top);
                    p.filter(cx);
                }),
            )
            .justify_start()
            .mx(px(10.)),
        );
        if count == 0 {
            return rail.child(note("No matching work").m(px(20.)));
        }
        rail.child(
            div()
                .id("rail")
                .role(Aria::List)
                .aria_label("Work")
                .track_focus(&self.rail_focus)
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
                            range
                                .filter_map(|ix| {
                                    let task = page.rail_task(model, ix)?;
                                    let id = task.id.clone();
                                    let active = page.key.as_ref() == Some(&id);
                                    let searching = sheet && page.search.focused(w, cx);
                                    let focused = (page.rail_focus.is_focused(w) || searching)
                                        && page.rail_cursor == ix;
                                    let title = task
                                        .text
                                        .lines()
                                        .find(|s| !s.trim().is_empty())
                                        .unwrap_or(&task.id);
                                    let repo = model
                                        .repo(&task.plan.repo)
                                        .map_or(&task.plan.repo, |r| &r.name);
                                    let detail = format!(
                                        "{} · {}",
                                        repo,
                                        task.problem
                                            .as_deref()
                                            .map_or(phase(task).into(), |code| {
                                                Problem::of(code).what
                                            })
                                    );
                                    Some(
                                        column()
                                            .id(format!("task-{id}"))
                                            .h(px(64.))
                                            .gap(px(3.))
                                            .role(Aria::ListItem)
                                            .aria_label(format!("{title}, {detail}"))
                                            .aria_selected(if searching { focused } else { active })
                                            .aria_position_in_set(ix + 1)
                                            .aria_size_of_set(count)
                                            .justify_center()
                                            .px(px(18.))
                                            .border_l_2()
                                            .border_color(rgb(PAPER))
                                            .when(active, |s| {
                                                s.border_color(rgb(INK)).bg(rgb(WASH))
                                            })
                                            .when(focused, |s| {
                                                s.border_2()
                                                    .border_color(rgb(INK))
                                                    .aria_active_descendant()
                                            })
                                            .cursor_pointer()
                                            .hover(|s| s.bg(rgb(WASH)))
                                            .child(
                                                div()
                                                    .truncate()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .child(title.to_owned()),
                                            )
                                            .child(small().truncate().child(detail))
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
        )
    }

    fn sheet_view(&self, sheet: &Sheet, model: &Model, cx: &Cx<P>) -> Div {
        let title = match sheet {
            Sheet::Models => "Models",
            Sheet::Repos => "Choose repository",
            Sheet::Work => "Work",
            Sheet::Permission => "Dictation on this device",
            Sheet::Confirm(_) => "Create local branch",
        };
        let mut body = column().gap(px(16.)).w_full().max_w(px(744.)).child(
            row()
                .justify_between()
                .flex_wrap()
                .child(heading(title).track_focus(&self.heading))
                .child(button(
                    "close",
                    "Back",
                    true,
                    cx.listener(|page, _, w, cx| {
                        page.show(None, w, cx);
                    }),
                )),
        );
        if matches!(sheet, Sheet::Work) {
            return column().size_full().p(px(20.)).items_center().child(
                body.h_full()
                    .child(self.rail_view(model, true, cx).flex_1()),
            );
        }
        match sheet {
            Sheet::Models => {
                body = body.child(note(if model.routes().is_empty() {
                    "No models listed. Configure a model on the host to start work."
                } else {
                    "Choose an implementation or interface model. The host reports available routes here."
                }));
                for (index, route) in model.routes().iter().enumerate() {
                    let chosen = self.here.draft.route.as_ref();
                    let selected = chosen.is_some_and(|chosen| chosen.is_choice(route));
                    let available = runnable(route) && model.is_live();
                    let choice = route.clone();
                    let detail = route.reason.as_deref().unwrap_or(if route.ready {
                        "Ready"
                    } else {
                        "Unavailable"
                    });
                    let mut item = column()
                        .id(("route", index))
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
                    if available {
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
                                        p.here.draft.route = Some(choice.clone());
                                        p.save(&p.key.clone());
                                        p.show(None, w, cx);
                                    }),
                                )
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
            Sheet::Permission => {
                let mic = self.port.borrow().microphone();
                let ready = mic == Microphone::NeedsPermission;
                body = body
                    .child(div().text_size(px(16.)).line_height(px(25.)).child(words(
                        "Audio stays on this device. Your words appear in the draft for editing.",
                    )))
                    .child(note(
                        "Allow access, then press Dictate or hold F8 to speak.",
                    ))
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
            Sheet::Confirm(open) => body = body.child(self.confirmation(open, cx)),
            Sheet::Work => {}
        }
        column().size_full().items_center().child(
            column()
                .id("sheet")
                .role(Aria::Dialog)
                .aria_label(title)
                .size_full()
                .items_center()
                .overflow_y_scroll()
                .px(px(20.))
                .py(px(40.))
                .child(body.flex_none()),
        )
    }

    fn composer(&self, model: &Model, mic: Microphone, narrow: bool, cx: &Cx<P>) -> Div {
        let task = self.current(model);
        let draft = &self.here.draft;
        let blocked = self.blocked(model, cx);
        let mut body = column()
            .gap(px(if task.is_some() || narrow { 8. } else { 16. }))
            .w_full()
            .flex_none();
        if draft.oversized() {
            return body
                .child(note("Saved draft exceeds 64 KiB · Read only").text_color(rgb(RED)))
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
            } else {
                let changed = task.text != draft.text;
                let label = if changed {
                    "Correction · Not sent yet"
                } else {
                    "Full instruction"
                };
                let expected = task.binding();
                body = body.child(
                    row()
                        .justify_between()
                        .child(
                            note(format!("r{revision}   /   {label}"))
                                .min_w_0()
                                .flex_1(),
                        )
                        .when(changed, |s| {
                            s.child(
                                button(
                                    "restore",
                                    "Discard edits",
                                    true,
                                    cx.listener(move |p, _, w, cx| {
                                        p.resolve(&expected, false, w, cx)
                                    }),
                                )
                                .flex_none(),
                            )
                        }),
                );
            }
            if let Some(reference) = &draft.line {
                body = body.child(self.reference(reference, task, cx));
            }
        }
        body = body.child(self.editor.element());
        if let Some(transcript) = &self.here.transcript {
            body = body.child(
                column()
                    .border_l_2()
                    .border_color(rgb(INK))
                    .pl(px(12.))
                    .child(note("Transcript · Review before inserting"))
                    .child(words(transcript))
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
        let mut bar = row().flex_wrap().w_full().gap(px(6.));
        if self.key.is_none() {
            let label = draft
                .target
                .as_ref()
                .and_then(|(id, _)| model.repo(id))
                .map_or_else(|| "Choose repository".to_owned(), repo_label);
            let select = button(
                "repo",
                label,
                true,
                cx.listener(|p, _, w, cx| {
                    p.show(Some(Sheet::Repos), w, cx);
                }),
            )
            .border_color(rgb(EDGE))
            .max_w_full();
            if narrow {
                body = body.child(select);
            } else {
                bar = bar.child(select);
            }
        }
        let mut mic_note = None;
        let permission = mic == Microphone::NeedsPermission;
        let (label, enabled, guidance) = if let Some(r) = &self.recording {
            let state = if r.stopping {
                "Ending dictation"
            } else if r.listening {
                "Listening on this device"
            } else {
                "Starting microphone"
            };
            mic_note = Some(if r.partial.is_empty() || r.moved {
                state.into()
            } else {
                format!("{state} · {}", r.partial)
            });
            if r.stopping {
                ("Ending…", false, "Waiting for the microphone to stop.")
            } else {
                let help = if r.held {
                    "Release F8 or activate to finish dictation."
                } else {
                    "Activate to finish dictation and review the draft."
                };
                (
                    if narrow { "Stop mic" } else { "Stop listening" },
                    true,
                    help,
                )
            }
        } else {
            match &mic {
                Microphone::NeedsPermission => (
                    if narrow {
                        "Enable mic"
                    } else {
                        "Turn on microphone"
                    },
                    !self.editor.marked(cx),
                    if self.editor.marked(cx) {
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
                Microphone::Ready if self.editor.marked(cx) => (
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
                Microphone::Ready => (
                    if narrow {
                        "Dictate"
                    } else {
                        "Dictate   ·   Hold F8"
                    },
                    true,
                    "Activate to start dictation or hold F8 to speak.",
                ),
                Microphone::Requesting => (
                    if narrow {
                        "Requesting…"
                    } else {
                        "Waiting for access"
                    },
                    false,
                    "Waiting for microphone permission.",
                ),
                Microphone::Unavailable(reason) | Microphone::Denied(reason) => {
                    let reason = if !reason.trim().is_empty() {
                        reason.as_str()
                    } else if matches!(mic, Microphone::Denied(_)) {
                        "Microphone access was denied."
                    } else {
                        "Dictation is unavailable."
                    };
                    mic_note = Some(reason.to_owned());
                    ("Mic off", false, reason)
                }
            }
        };
        let listening = self.recording.is_some();
        let microphone = button("dictate", label, enabled, cx.listener(move |p, _, w, cx| {
            if listening {
                p.stop_recording();
                cx.notify();
            } else if permission {
                p.show(Some(Sheet::Permission), w, cx);
            } else {
                p.start_recording(false, w, cx);
            }
        })).flex_row_reverse().flex_none().aria_description(guidance.to_owned())
            .when(!listening && enabled && !permission, |s| s.aria_keyshortcuts("F8"))
            .child(svg().size(px(19.)).text_color(rgb(if listening { RED } else if enabled { INK } else { DIM }))
                .data(br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="black" stroke-width="1.85" stroke-linecap="round" fill="none"><rect x="8.5" y="2" width="7" height="12" rx="3.5"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M9 22h6"/></svg>"#))
            .when(listening, |s| s.text_color(rgb(RED)).border_color(rgb(RED)));
        let label = match task {
            Some(t)
                if t.text == draft.text && matches!(t.phase, Phase::Stopped | Phase::Failed) =>
            {
                "Retry work"
            }
            Some(_) => "Update scope",
            None => "Start",
        };
        let enabled = blocked.is_none();
        let submit = control(
            "submit",
            label,
            enabled,
            cx.listener(|page, _, _, cx| page.submit(cx)),
        )
        .aria_keyshortcuts("Meta+Enter");
        let submit = if let Some(reason) = blocked {
            submit.aria_description(reason)
        } else {
            submit
        };
        let submit = if enabled || task.is_none() {
            primary(submit, enabled)
        } else {
            submit.text_color(rgb(DIM))
        };
        body = body.child(
            bar.child(div().flex_1())
                .child(microphone)
                .child(submit.flex_none()),
        );
        let mut notices = Vec::new();
        if let Some((_, status)) = &self.here.storage {
            match status {
                Storage::Failed(message) => {
                    notices.push(note(format!("Draft not saved · {message}")).text_color(rgb(RED)))
                }
                Storage::Saved
                    if !draft.text.is_empty() && task.is_none_or(|t| t.text != draft.text) =>
                {
                    notices.push(note("Saved on this device"))
                }
                _ => {}
            }
        }
        if let Some(status) = mic_note {
            notices.push(note(status).when(listening, |s| s.text_color(rgb(RED))));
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
        if let Some(reason) = blocked {
            // The placeholder and connection banner already explain the empty
            // and offline states. Keep every blocker on the action itself.
            let needs_detail = self.busy()
                || self.editor.marked(cx)
                || draft.line.is_some()
                || draft.text.len() > MAX_TEXT_BYTES
                || (model.is_live()
                    && !draft.text.trim().is_empty()
                    && task.is_none_or(|t| {
                        draft.text != t.text || matches!(t.phase, Phase::Failed | Phase::Stopped)
                    }));
            if needs_detail && self.here.message.as_deref() != Some(reason) {
                notices.push(note(reason));
            }
        } else if task.is_some() {
            notices.push(note(
                "Replaces the full instruction and stops earlier runs.",
            ));
        }
        if let Some((id, base)) = &draft.target
            && task.is_none()
            && let Some(repo) = model.repo(id)
        {
            notices.push(note(format!(
                "Isolated copy · Base {base} · {}",
                left_out(repo)
            )));
        }
        if let Some(route) = draft.chosen(model) {
            notices.push(note(terms(route)));
        }
        if !notices.is_empty() {
            body = body.child(column().gap(px(4.)).children(notices));
        }
        body
    }

    fn resolve(&mut self, expected: &Subject, keep: bool, w: &mut Window, cx: &mut Cx<P>) {
        if self.editor.marked(cx) {
            return;
        }
        let given = {
            let live = self.port.borrow();
            let model = live.model();
            let Some(t) = self.current(model) else { return };
            if t.binding() != *expected {
                return;
            }
            Draft::for_task(t, model)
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
        self.editor.load(&self.here.draft, w, cx);
        self.editor.focus(w, cx);
        self.save(&self.key.clone());
        cx.notify();
    }
}
