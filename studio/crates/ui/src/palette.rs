//! A local command palette. Studio's commands are fixed and filtered to actions available on the
//! current surface. The active layout can add its own commands, which run its declared steps.
//! Neither typing nor opening the palette dispatches work. Reset to Studio layout is always here.
use super::*;
use crate::controls::*;
use crate::surface::slots::{self, Content, SlotName};
use gpui::{Div, Entity, KeyDownEvent, SharedString, div, px, rgb};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode};
use workspace::View;

gpui::actions!(studio, [OpenCommands]);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Work,
    Files,
    Draft,
    Stash,
    Pin,
    TaskId,
    Branch,
    Waiting,
    EditQueue,
    New,
    Models,
    Repos,
    Sidebar,
    Back,
    Forward,
    Activity,
    Evidence,
    Changes,
    FindChanges,
    ReviewNote,
    Find,
    Line,
    Path,
    Location,
    #[cfg(unix)]
    Terminal,
    #[cfg(unix)]
    NewTerminal,
    #[cfg(unix)]
    Split,
    #[cfg(unix)]
    Folder,
    #[cfg(unix)]
    Zoom,
    #[cfg(unix)]
    Quote,
    Layouts,
    /// Reserved. No layout can hide or rebind it.
    ResetLayout,
    LeaveSafe,
    /// A command of the active layout, by its place in the list of active commands.
    SurfaceCommand(u16),
    /// A palette slot entry of the active layout.
    SurfaceEntry(u16),
    /// A Working Set verb. None of them sends.
    Working(crate::working_set::Verb),
    /// A recipe, by its place in the list of recipes here.
    Recipe(u16),
    /// Floats or docks a summonable part, by its place in the list of floatable parts here.
    Float(u16),
    /// A slot button the person moved to More, by its place in the list of those.
    Hidden(u16),
}

#[derive(Clone)]
struct Item(Action, SharedString, SharedString);

fn item(action: Action, label: &'static str, key: &'static str) -> Item {
    Item(action, label.into(), key.into())
}

pub(super) struct Palette {
    /// The active layout offers the sidebar toggle in this window, as ⌘B and the header do.
    sidebar: bool,
    completion: Option<prompts::Completion>,
    pub(super) field: Entity<Composer>,
    cursor: usize,
    scroll: ScrollHandle,
}

fn score(label: &str, query: &str) -> Option<usize> {
    let label = label.to_lowercase();
    if label.starts_with(query) {
        return Some(0);
    }
    if label.contains(query) {
        return Some(1);
    }
    let mut chars = label.chars();
    query
        .chars()
        .filter(|c| !c.is_whitespace())
        .all(|c| chars.any(|l| l == c))
        .then_some(2)
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn slash_command(
        &mut self,
        query: &str,
        completion: prompts::Completion,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        self.open_commands(w, cx);
        if let Some(Sheet::Commands(palette)) = &mut self.sheet {
            palette.completion = Some(completion);
            palette.field.update(cx, |field, cx| {
                let _ = field.load_draft(
                    query,
                    studio_composer::Selection::caret(query.encode_utf16().count()),
                    w,
                    cx,
                );
            });
        }
    }

    pub(super) fn open_commands(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.sheet.is_some() || self.editing_phrase(cx) || controls::browser(cx) {
            return;
        }
        let field =
            cx.new(|cx| Composer::new(Buffer::default(), Mode::Commands, "Type a command", cx));
        cx.subscribe_in(&field, w, |p, field, event: &ComposerEvent, w, cx| {
            let Some(Sheet::Commands(palette)) = &mut p.sheet else {
                return;
            };
            let input = field.read(cx);
            if &palette.field != field || input.is_composing() {
                return;
            }
            match event {
                ComposerEvent::Changed(token) if *token == input.edit_token() => {
                    palette.cursor = 0;
                    palette.scroll.scroll_to_item(0);
                    cx.notify();
                }
                ComposerEvent::SubmitRequested(token)
                    if *token == input.edit_token() && field.focus_handle(cx).is_focused(w) =>
                {
                    let index = palette.cursor;
                    let selected = p.commands(p.port.borrow().model(), cx).get(index).cloned();
                    if let Some(item) = selected {
                        p.choose_command(item.0, w, cx);
                    }
                }
                _ => {}
            }
        })
        .detach();
        self.show(
            Some(Sheet::Commands(Palette {
                completion: None,
                sidebar: self.sidebar_toggles(w.viewport_size().width),
                field,
                cursor: 0,
                scroll: ScrollHandle::new(),
            })),
            w,
            cx,
        );
    }

    fn commands(&self, model: &Model, cx: &App) -> Vec<Item> {
        use Action::*;
        let Some(Sheet::Commands(palette)) = &self.sheet else {
            return Vec::new();
        };
        let query = palette.field.read(cx).text().trim().to_lowercase();
        let mut commands = vec![
            item(Work, "Search work", "⌘K"),
            item(New, "New work", "⌘N"),
            item(Draft, "Focus request", "⌘L"),
            item(Models, "Choose model", ""),
        ];
        if palette.completion.is_none()
            && let Some(label) = self.stash_action()
        {
            commands.push(item(Stash, label, "⌘S"));
        }
        if self.waiting > 0 {
            commands.push(item(Waiting, "Next task that needs you", ""));
        }
        if let Some(task) = self.current(model) {
            commands.push(item(
                Pin,
                if self.pinned.contains(&task.id) {
                    "Unpin task"
                } else {
                    "Pin task"
                },
                "",
            ));
            commands.push(item(TaskId, "Copy task ID", ""));
            if !task.branch.is_empty() {
                commands.push(item(Branch, "Copy branch name", ""));
            }
            if task.queued.as_ref().is_some_and(|q| !q.held)
                && model.allows_replace_queued(task)
                && self.here.queue_edit.is_none()
            {
                commands.push(item(EditQueue, "Edit queued follow-up", "⌥↑"));
            }
        }
        if self.key.is_none() {
            commands.push(item(Repos, "Choose repository", ""));
        }
        if self.can_show_files(model) {
            commands.push(item(Files, "Open files", "⌘P"));
        }
        if !self.back.is_empty() {
            commands.push(item(Back, "Go back", "⌘["));
        }
        if !self.forward.is_empty() {
            commands.push(item(Forward, "Go forward", "⌘]"));
        }
        if palette.sidebar {
            commands.push(item(Sidebar, "Toggle sidebar", "⌘B"));
        }
        if self.current(model).is_some() && self.files.is_none() {
            commands.extend([
                item(Activity, "Show activity", ""),
                item(Evidence, "Show evidence", "⇧⌘E"),
            ]);
            if self.diff.is_some() {
                commands.push(item(Changes, "Show changes", "⇧⌘D"));
                commands.push(item(FindChanges, "Find in changes", "⌘F"));
                if self.review_location().is_some() {
                    commands.push(item(ReviewNote, "Add review note", "⌥⌘M"));
                }
            }
        }
        if self.source_path().is_some() {
            commands.extend([
                item(Find, "Find in file", "⌘F"),
                item(Line, "Go to line", "⌘G"),
                item(Path, "Copy relative path", "⇧⌘C"),
                item(Location, "Copy path and line", "⌥⌘C"),
            ]);
        }
        #[cfg(unix)]
        if self.terminal.available() {
            commands.extend([
                item(Terminal, "Toggle terminal", "⌃`"),
                item(NewTerminal, "New terminal", "⌃~"),
            ]);
            if self.terminal.visible {
                commands.extend([
                    item(Split, "Split terminal", "⌘D"),
                    item(Zoom, "Toggle terminal zoom", "⌘↵"),
                    item(Quote, "Quote terminal selection in draft", "⇧⌘L"),
                ]);
            }
            if self.source_path().is_some() {
                commands.push(item(Folder, "Open terminal in file directory", ""));
            }
        }
        commands.push(item(Layouts, "Change layout…", ""));
        if self.surfaces.safe {
            commands.push(item(LeaveSafe, "Leave safe layout", ""));
        } else {
            commands.push(item(ResetLayout, "Reset to Studio layout", ""));
        }
        use crate::working_set::Verb;
        use crate::working_set::view::sole_verb;
        let bundle = self.surfaces.bundle().clone();
        let active = slots::active(&bundle, &self.surfaces.mounted);
        let mac = cx.platform_info().is_mac();
        // One entry per Working Set verb. A Surface command or palette button that only runs a
        // verb stands in for Studio's own entry, under its title and key, and none of them is
        // offered while the verb cannot act here. Indices stay places in the Surface's lists.
        let mut verbs: std::collections::BTreeMap<(Verb, Option<&str>), usize> = Default::default();
        for (i, command) in active.commands.iter().enumerate() {
            let key: SharedString = active
                .keys
                .iter()
                .find(|(_, c)| c.id == command.id)
                .map(|(chord, _)| chord.label(mac))
                .unwrap_or_default()
                .into();
            if let Some(sole) = sole_verb(&command.on) {
                if !self.working_verb_available(sole.0) {
                    continue;
                }
                if let Some(&at) = verbs.get(&sole) {
                    // Another command for the same verb lends the first one its key.
                    if commands[at].2.is_empty() {
                        commands[at].2 = key;
                    }
                    continue;
                }
                verbs.insert(sole, commands.len());
            }
            commands.push(Item(
                SurfaceCommand(i as u16),
                command.title.clone().into(),
                key,
            ));
        }
        for (i, entry) in active.slot(SlotName::Palette).iter().enumerate() {
            if let Content::Button { label, on, .. } = &entry.content {
                if let Some(sole) = sole_verb(on) {
                    if !self.working_verb_available(sole.0) || verbs.contains_key(&sole) {
                        continue;
                    }
                    verbs.insert(sole, commands.len());
                }
                commands.push(Item(
                    SurfaceEntry(i as u16),
                    label.clone().into(),
                    SharedString::default(),
                ));
            }
        }
        // Studio's entry for a verb the Surface does not bind. No Surface key runs it alone, so
        // it shows none.
        for verb in Verb::ALL {
            if verbs.contains_key(&(verb, None)) || !self.working_verb_available(verb) {
                continue;
            }
            commands.push(Item(
                Working(verb),
                verb.title().into(),
                SharedString::default(),
            ));
        }
        for (i, entry) in self
            .working
            .catalog
            .list(self.source_path())
            .iter()
            .enumerate()
            .take(200)
        {
            let label = if entry.title.is_empty() {
                format!("Recipe /{} · {}", entry.name, entry.badge)
            } else {
                format!("Recipe /{} · {} · {}", entry.name, entry.title, entry.badge)
            };
            commands.push(Item(
                Recipe(i as u16),
                label.into(),
                SharedString::default(),
            ));
        }
        for (i, (key, title)) in self
            .palette_floatable(model)
            .into_iter()
            .enumerate()
            .take(32)
        {
            let verb = if self.working.floating.is_open(&key) {
                "Dock"
            } else {
                "Float"
            };
            commands.push(Item(
                Float(i as u16),
                format!("{verb} {title}").into(),
                SharedString::default(),
            ));
        }
        for (i, entry) in self
            .working_hidden_entries()
            .into_iter()
            .enumerate()
            .take(64)
        {
            if let Content::Button { label, on, .. } = &entry.content {
                if sole_verb(on).is_some_and(|(verb, _)| !self.working_verb_available(verb)) {
                    continue;
                }
                commands.push(Item(
                    Hidden(i as u16),
                    format!("{label} · in More").into(),
                    SharedString::default(),
                ));
            }
        }
        commands.retain(|item| score(&item.1, &query).is_some());
        commands.sort_by_key(|item| score(&item.1, &query));
        commands
    }

    /// The open palette's entries as `(title, key)`, in the order drawn.
    #[cfg(test)]
    pub(crate) fn palette_entries(&self, cx: &App) -> Vec<(String, String)> {
        self.commands(self.port.borrow().model(), cx)
            .into_iter()
            .map(|item| (item.1.to_string(), item.2.to_string()))
            .collect()
    }

    /// The summonable parts of the layout drawn now. Safe layout floats nothing.
    fn palette_floatable(&self, model: &Model) -> Vec<(String, String)> {
        if self.surfaces.safe {
            return Vec::new();
        }
        let (width, height) = self.surfaces.viewport;
        let frame = self.surface_frame(
            model,
            px(width),
            px(height),
            crate::surface::layout::TITLE + 1.,
        );
        self.working_floatable(&frame)
    }

    fn choose_command(&mut self, action: Action, w: &mut Window, cx: &mut Cx<P>) {
        use Action::*;
        let available = self
            .commands(self.port.borrow().model(), cx)
            .iter()
            .any(|i| i.0 == action);
        if !available || self.editing_phrase(cx) {
            return;
        }
        if let Some(Sheet::Commands(palette)) = &self.sheet
            && let Some(completion) = &palette.completion
        {
            if !completion.replace(&self.editor, "", w, cx) {
                self.show(None, w, cx);
                self.here.message = Some("The request changed. Open commands again.".into());
                return;
            }
            self.changed(cx);
        }
        // Resolve a layout command before the palette closes, while the same list is mounted.
        let bundle = self.surfaces.bundle().clone();
        let surface_trigger = {
            let active = slots::active(&bundle, &self.surfaces.mounted);
            match action {
                SurfaceCommand(i) => active
                    .commands
                    .get(usize::from(i))
                    .map(|c| crate::surface::Trigger::Command { id: c.id.clone() }),
                SurfaceEntry(i) => active.slot(SlotName::Palette).get(usize::from(i)).map(|e| {
                    crate::surface::Trigger::Entry {
                        slot: SlotName::Palette,
                        id: e.id.clone(),
                    }
                }),
                _ => None,
            }
        };
        // Floats and buttons in More resolve now too, while the same lists are drawn.
        let floated = match action {
            Float(i) => self
                .palette_floatable(self.port.borrow().model())
                .get(usize::from(i))
                .map(|(key, _)| key.clone()),
            _ => None,
        };
        let hidden = match action {
            Hidden(i) => self.working_hidden_entries().get(usize::from(i)).map(|e| {
                crate::surface::Trigger::Entry {
                    slot: e.slot,
                    id: e.id.clone(),
                }
            }),
            _ => None,
        };
        self.show(None, w, cx);
        #[cfg(unix)]
        if self.terminal.expanded()
            && !matches!(
                action,
                Terminal | NewTerminal | Split | Zoom | Folder | Quote
            )
        {
            self.zoom_terminal(w, cx);
            self.editor.focus(w, cx);
        }
        match action {
            Work => self.show(Some(Sheet::Work), w, cx),
            Files => self.show_files(w, cx),
            Draft => self.editor.focus(w, cx),
            Stash => self.stash_prompt(w, cx),
            Pin => self.toggle_pin(cx),
            Waiting => self.next_waiting(w, cx),
            TaskId | Branch => {
                if let Some(t) = self.current(self.port.borrow().model()) {
                    let value = if action == TaskId { &t.id } else { &t.branch };
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(value.clone()));
                }
            }
            EditQueue => {
                self.edit_latest_queued(w, cx);
            }
            New => self.go(None, w, cx),
            Models => self.show(Some(Sheet::Models), w, cx),
            Repos => self.show(Some(Sheet::Repos), w, cx),
            Sidebar => self.toggle_rail(w, cx),
            Back | Forward => self.travel(action == Back, w, cx),
            Activity => self.inspect(View::Activity, w, cx),
            Evidence => self.inspect(View::Evidence, w, cx),
            Changes => self.inspect(View::Change, w, cx),
            FindChanges => self.find_changes(w, cx),
            ReviewNote => {
                if let Some(location) = self.review_location() {
                    self.add_review_note(&location, w, cx);
                }
            }
            Find => self.find_file(true, w, cx),
            Line => self.jump_box(true, w, cx),
            Path | Location => self.copy_path(action == Location, cx),
            #[cfg(unix)]
            Terminal => self.toggle_terminal(w, cx),
            #[cfg(unix)]
            NewTerminal | Split => self.new_terminal(action == Split, w, cx),
            #[cfg(unix)]
            Folder => self.terminal_here(w, cx),
            #[cfg(unix)]
            Zoom => self.zoom_terminal(w, cx),
            #[cfg(unix)]
            Quote => self.quote_terminal(w, cx),
            Layouts => self.open_layouts(w, cx),
            ResetLayout => self.surface_reset(cx),
            LeaveSafe => self.surface_leave_safe(cx),
            SurfaceCommand(_) | SurfaceEntry(_) => {
                if let Some(trigger) = surface_trigger {
                    self.surface_dispatch(trigger, serde_json::json!({}), w, cx);
                }
            }
            Working(verb) => self.working_verb(verb, None, w, cx),
            Recipe(i) => {
                let name = self
                    .working
                    .catalog
                    .list(self.source_path())
                    .get(usize::from(i))
                    .map(|e| e.name.clone());
                self.working_verb(crate::working_set::Verb::Recipe, name.as_deref(), w, cx);
            }
            Float(_) => {
                if let Some(key) = floated {
                    if self.working.floating.is_open(&key) {
                        self.working_dock_leaf(&key, w, cx);
                    } else {
                        self.working_float_leaf(&key, w, cx);
                    }
                }
            }
            Hidden(_) => {
                if let Some(trigger) = hidden {
                    self.surface_dispatch(trigger, serde_json::json!({}), w, cx);
                }
            }
        }
    }

    pub(super) fn command_key(&mut self, e: &KeyDownEvent, w: &Window, cx: &mut Cx<P>) -> bool {
        let key = e.keystroke.key.as_str();
        if e.keystroke.modifiers.modified() || !matches!(key, "up" | "down") {
            return false;
        }
        let count = self.commands(self.port.borrow().model(), cx).len();
        let Some(Sheet::Commands(palette)) = &mut self.sheet else {
            return false;
        };
        if !palette.field.focus_handle(cx).is_focused(w) || count == 0 {
            return false;
        }
        let step = if key == "up" { count - 1 } else { 1 };
        palette.cursor = (palette.cursor + step) % count;
        palette.scroll.scroll_to_item(palette.cursor);
        true
    }

    pub(super) fn command_view(&self, palette: &Palette, model: &Model, cx: &Cx<P>) -> Div {
        let commands = self.commands(model, cx);
        let results = scrolling(column().id("command-results"), &palette.scroll)
            .min_h_0()
            .flex_1()
            .gap(px(2.))
            .when(commands.is_empty(), |s| {
                s.child(note("No matching commands"))
            })
            .children(commands.into_iter().enumerate().map(|(i, item)| {
                let action = item.0;
                button(
                    ("command", i),
                    item.1.to_string(),
                    true,
                    cx.listener(move |p, _, w, cx| p.choose_command(action, w, cx)),
                )
                .justify_start()
                .flex_none()
                .when(i == palette.cursor, |s| s.bg(rgb(0xffefb6)))
                .child(div().flex_1())
                .when(!item.2.is_empty(), |s| s.child(note(item.2.to_string())))
            }));
        column()
            .min_h_0()
            .flex_1()
            .child(palette.field.clone())
            .child(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_words_outrank_abbreviations() {
        assert!(score("New terminal", "new") < score("Open new terminal", "new"));
        assert_eq!(score("Split terminal", "spl trm"), Some(2));
        assert_eq!(score("New terminal", "term new"), None);
    }
}
