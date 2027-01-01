//! A local command palette. The list is fixed by Studio and filtered to actions
//! available on the current surface. Neither typing nor opening it dispatches work.
use super::*;
use crate::controls::*;
use gpui::{Div, Entity, KeyDownEvent, div, px, rgb};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode};
use workspace::View;

gpui::actions!(studio, [OpenCommands]);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Work,
    Files,
    Draft,
    New,
    Models,
    Repos,
    Sidebar,
    Back,
    Forward,
    Activity,
    Evidence,
    Changes,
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
}

#[derive(Clone, Copy)]
struct Item(Action, &'static str, &'static str);

pub(super) struct Palette {
    wide: bool,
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
                    let selected = p.commands(p.port.borrow().model(), cx).get(index).copied();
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
                wide: w.viewport_size().width >= px(controls::RAIL_MIN),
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
            Item(Work, "Search work", "⌘K"),
            Item(New, "New work", "⌘N"),
            Item(Draft, "Focus request", "⌘L"),
            Item(Models, "Choose model", ""),
        ];
        if self.key.is_none() {
            commands.push(Item(Repos, "Choose repository", ""));
        }
        if self.can_show_files(model) {
            commands.push(Item(Files, "Open files", "⌘P"));
        }
        if !self.back.is_empty() {
            commands.push(Item(Back, "Go back", "⌘["));
        }
        if !self.forward.is_empty() {
            commands.push(Item(Forward, "Go forward", "⌘]"));
        }
        if palette.wide {
            commands.push(Item(Sidebar, "Toggle sidebar", "⌘B"));
        }
        if self.current(model).is_some() && self.files.is_none() {
            commands.extend([
                Item(Activity, "Show activity", ""),
                Item(Evidence, "Show evidence", "⇧⌘E"),
            ]);
            if self.diff.is_some() {
                commands.push(Item(Changes, "Show changes", "⇧⌘D"));
            }
        }
        if self.source_path().is_some() {
            commands.extend([
                Item(Find, "Find in file", "⌘F"),
                Item(Line, "Go to line", "⌘G"),
                Item(Path, "Copy relative path", "⇧⌘C"),
                Item(Location, "Copy path and line", "⌥⌘C"),
            ]);
        }
        #[cfg(unix)]
        if self.terminal.available() {
            commands.extend([
                Item(Terminal, "Toggle terminal", "⌃`"),
                Item(NewTerminal, "New terminal", "⌃~"),
            ]);
            if self.terminal.visible {
                commands.extend([
                    Item(Split, "Split terminal", "⌘D"),
                    Item(Zoom, "Toggle terminal zoom", "⌘↵"),
                ]);
            }
            if self.source_path().is_some() {
                commands.push(Item(Folder, "Open terminal in file directory", ""));
            }
        }
        commands.retain(|item| score(item.1, &query).is_some());
        commands.sort_by_key(|item| score(item.1, &query));
        commands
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
        self.show(None, w, cx);
        #[cfg(unix)]
        if self.terminal.expanded()
            && !matches!(action, Terminal | NewTerminal | Split | Zoom | Folder)
        {
            self.zoom_terminal(w, cx);
            self.editor.focus(w, cx);
        }
        match action {
            Work => self.show(Some(Sheet::Work), w, cx),
            Files => self.show_files(w, cx),
            Draft => self.editor.focus(w, cx),
            New => self.go(None, w, cx),
            Models => self.show(Some(Sheet::Models), w, cx),
            Repos => self.show(Some(Sheet::Repos), w, cx),
            Sidebar => self.toggle_rail(w, cx),
            Back | Forward => self.travel(action == Back, w, cx),
            Activity => self.inspect(View::Activity, w, cx),
            Evidence => self.inspect(View::Evidence, w, cx),
            Changes => self.inspect(View::Change, w, cx),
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
                button(
                    ("command", i),
                    item.1,
                    true,
                    cx.listener(move |p, _, w, cx| p.choose_command(item.0, w, cx)),
                )
                .justify_start()
                .flex_none()
                .when(i == palette.cursor, |s| s.bg(rgb(0xffefb6)))
                .child(div().flex_1())
                .when(!item.2.is_empty(), |s| s.child(note(item.2)))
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
