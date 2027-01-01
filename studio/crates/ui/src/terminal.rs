//! A window owns its terminal tabs. Only a local user gesture creates a shell.
//! Closing a view releases its session, while hiding the dock keeps it running.

use super::*;
use crate::controls::*;
use gpui::{
    Bounds, ClipboardItem, Entity, FontWeight, KeyDownEvent, MouseButton, Pixels, Point,
    ScrollEvent, TextAlign, TextRun, canvas, div, fill, font, point, px, rgb, size,
};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode};
use studio_terminal::{BACKGROUND, Key, Launch, Scroll, Session, Size, Updates};

gpui::actions!(studio, [CloseTerminal]);

pub type TerminalDirectory = Arc<dyn Fn(Option<&str>) -> Option<PathBuf> + Send + Sync>;

struct Tab {
    id: usize,
    label: String,
    repo: Option<String>,
    screen: Entity<Screen>,
    _focus: gpui::Subscription,
    /// The flow execution and step that a person approved this command for.
    run: Option<(String, String)>,
    reported: bool,
    _watch: Option<gpui::Subscription>,
}

#[derive(Default)]
pub(super) struct Dock {
    directory: Option<TerminalDirectory>,
    tabs: Vec<Tab>,
    serial: usize,
    active: usize,
    split: Option<usize>,
    scroll: ScrollHandle,
    pub visible: bool,
    zoom: bool,
    alert: Option<&'static str>,
}

impl Dock {
    pub fn new(directory: Option<TerminalDirectory>) -> Self {
        Self {
            directory,
            ..Default::default()
        }
    }

    pub fn available(&self) -> bool {
        self.directory.is_some()
    }
    /// Whether the terminal fills the pane below the title row. This is the one zoom decision.
    /// It holds wherever the terminal was drawn before zooming: the layout's own place, a
    /// view's embed, a float or the dock below a layout without a place for it. So Expand
    /// always does what it says, and Restore always brings back where it was.
    pub fn expanded(&self) -> bool {
        self.visible && self.zoom && self.available()
    }

    fn activate(&mut self, id: usize) {
        if self.split == Some(id) {
            self.split = Some(self.active);
        } else if self.active != id {
            self.split = None;
        }
        self.active = id;
        self.alert = None;
        if let Some(index) = self.tabs.iter().position(|tab| tab.id == id) {
            self.scroll.scroll_to_item(index);
        }
    }

    fn current(&self) -> Option<&Tab> {
        self.tabs.iter().find(|t| t.id == self.active)
    }

    /// Whether a tab runs this approved step and has not reported its end yet.
    pub(crate) fn runs(&self, execution: &str, step: &str) -> bool {
        self.tabs.iter().any(|t| {
            !t.reported
                && t.run
                    .as_ref()
                    .is_some_and(|(e, s)| e == execution && s == step)
        })
    }

    fn focus(&self, w: &mut Window, cx: &mut App) {
        if let Some(tab) = self.current() {
            w.focus(&tab.screen.read(cx).focus.clone(), cx);
        }
    }
}

const HERE: &str = if cfg!(target_os = "macos") {
    "this Mac"
} else {
    "this computer"
};

/// What the line above a terminal says. A tab stays in the checkout `own` that it opened in, or in
/// the home folder, whatever comes into view later. `viewed` names the repository in view if that
/// is another one. Otherwise the line says that the folder is not where the task's proposal is
/// made, so a command in it tells nothing about that proposal.
fn place(own: Option<&str>, viewed: Option<&str>, folder: Option<&str>) -> String {
    let mut line = match own {
        Some(name) => format!("{name} checkout on {HERE}"),
        None => format!("Home folder on {HERE}"),
    };
    match (own, viewed) {
        (_, Some(name)) => {
            line.push_str(" · You are viewing ");
            line.push_str(name);
        }
        (Some(_), None) => line.push_str(", not the proposal"),
        (None, None) => {}
    }
    if let Some(folder) = folder {
        line.push_str(" · ");
        line.push_str(folder);
    }
    line
}

/// A folder as the line above a terminal shows it, short within the person's home and without
/// characters that would change how the rest of the line reads.
fn shown_folder(folder: &Path) -> String {
    let home = std::env::home_dir().filter(|home| home.is_absolute());
    let text = match home.and_then(|home| folder.strip_prefix(home).ok().map(Path::to_owned)) {
        Some(inside) if inside.as_os_str().is_empty() => "~".to_owned(),
        Some(inside) => format!("~/{}", inside.display()),
        None => folder.display().to_string(),
    };
    workspace::reader::visible(&text)
}

// Make captures plain, visibly quoted lines. Shell output cannot insert a
// Studio source directive, an embedded direction change or hidden controls.
fn excerpt(text: &str) -> Result<String, &'static str> {
    if text.trim().is_empty() {
        return Err("Select terminal text first.");
    }
    let too_long = "Select a shorter excerpt (up to 4 KiB).";
    if text.len() > 4096 {
        return Err(too_long);
    }
    let mut result = "Terminal excerpt".to_owned();
    for line in text.lines() {
        result.push_str("\n> ");
        let line = workspace::reader::visible(line)
            .replace("[Source", "［Source")
            .replace('·', "•");
        result.push_str(&line);
    }
    if result.len() >= 4096 {
        return Err(too_long);
    }
    result.push('\n');
    Ok(result)
}

impl<P: Port> WorkingPage<P> {
    fn quote_selection(&mut self, w: &mut Window, cx: &mut Cx<P>) -> Result<(), &'static str> {
        if !self.terminal.visible
            || self.sheet.is_some()
            || self.editing_phrase(cx)
            || self.busy()
            || self.recording.is_some()
            || self.here.queue_edit.is_some()
            || self.here.draft.oversized()
        {
            return Err("Finish the current edit before quoting.");
        }
        let Some(tab) = self.terminal.current() else {
            return Err("Open a terminal first.");
        };
        let target = self.here.draft.target.as_ref().map(|(id, _)| id);
        if tab.repo.as_ref() != target {
            return Err("This tab opened in a different repository.");
        }
        let text = tab
            .screen
            .read(cx)
            .session
            .as_ref()
            .and_then(Session::selected)
            .ok_or("Select terminal text first.")?;
        let quote = excerpt(&text)?;
        let sep = if self.editor.text(cx).is_empty() {
            ""
        } else {
            "\n\n"
        };
        if !self
            .editor
            .append_paragraph(&format!("{sep}{quote}"), w, cx)
        {
            return Err("Shorten the draft to make room for this excerpt.");
        }
        self.changed(cx);
        self.terminal.zoom = false;
        self.editor.focus(w, cx);
        self.here.message = Some(
            "Terminal selection added. Check it for private information before sending.".into(),
        );
        Ok(())
    }

    pub(super) fn quote_terminal(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        self.terminal.alert = self.quote_selection(w, cx).err();
        cx.notify();
    }

    /// Text for a Working Set capture from the active tab of this repository: its selection, or
    /// its last `lines` lines. Nothing in the terminal changes.
    pub(super) fn terminal_text(
        &self,
        selection: bool,
        lines: usize,
        cx: &App,
    ) -> Result<String, &'static str> {
        let tab = self.terminal.current().ok_or("Open a terminal first.")?;
        let target = self.here.draft.target.as_ref().map(|(id, _)| id);
        if tab.repo.as_ref() != target {
            return Err("This tab opened in a different repository.");
        }
        let screen = tab.screen.read(cx);
        let session = screen
            .session
            .as_ref()
            .ok_or("The terminal is still starting.")?;
        if selection {
            session
                .selected()
                .filter(|s| !s.trim().is_empty())
                .ok_or("Select terminal text first.")
        } else {
            Ok(session.text(lines))
        }
    }

    /// Pastes one line of quoted words into the active tab's input and focuses it. The caller
    /// refused control characters, and no newline is added, so the person presses Return.
    pub(super) fn terminal_paste(
        &mut self,
        line: &str,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) -> Result<(), &'static str> {
        if line.chars().any(char::is_control) {
            return Err("Studio will not paste control characters.");
        }
        let tab = self.terminal.current().ok_or("Open a terminal first.")?;
        let target = self.here.draft.target.as_ref().map(|(id, _)| id);
        if tab.repo.as_ref() != target {
            return Err("This tab opened in a different repository.");
        }
        let screen = tab.screen.read(cx);
        let session = screen
            .session
            .as_ref()
            .ok_or("The terminal is still starting.")?;
        session.paste(line);
        self.terminal.visible = true;
        self.terminal.focus(w, cx);
        cx.notify();
        Ok(())
    }

    /// Whether one of this window's terminal tabs holds focus.
    pub(super) fn terminal_focused(&self, w: &Window, cx: &App) -> bool {
        self.terminal
            .tabs
            .iter()
            .any(|t| t.screen.read(cx).focus.is_focused(w))
    }

    /// Whether a focused terminal sends this key to its program. Only ⌘ chords on a Mac, and
    /// the Super key elsewhere, stay with Studio.
    pub(super) fn terminal_keeps(&self, e: &KeyDownEvent, w: &Window, cx: &App) -> bool {
        self.terminal.visible && !e.keystroke.modifiers.platform && self.terminal_focused(w, cx)
    }

    /// Hands a key to the focused terminal exactly as its own handler would take it.
    pub(super) fn terminal_forward(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        let screen = self
            .terminal
            .tabs
            .iter()
            .find(|t| t.screen.read(cx).focus.is_focused(w))
            .map(|t| t.screen.clone());
        if let Some(screen) = screen {
            screen.update(cx, |screen, cx| screen.key_down(e, w, cx));
        }
    }

    /// Focuses the active terminal tab.
    pub(super) fn terminal_focus(&self, w: &mut Window, cx: &mut App) {
        self.terminal.focus(w, cx);
    }

    /// Shows the terminal dock with its open tabs and focuses the active one. It never starts a
    /// shell. Answers whether a tab took focus.
    pub(super) fn terminal_show(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        if self.terminal.tabs.is_empty() {
            return false;
        }
        self.terminal.visible = true;
        self.terminal.focus(w, cx);
        cx.notify();
        true
    }

    pub(super) fn toggle_terminal(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.terminal.tabs.is_empty() {
            self.new_terminal(false, w, cx);
            return;
        }
        self.terminal.visible = !self.terminal.visible;
        if self.terminal.visible {
            self.terminal.focus(w, cx);
        } else {
            self.editor.focus(w, cx);
        }
        cx.notify();
    }

    pub(super) fn new_terminal(&mut self, split: bool, w: &mut Window, cx: &mut Cx<P>) {
        self.open_shell(split, None, w, cx);
    }

    pub(super) fn terminal_here(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let Some(path) = self.source_path() else {
            return;
        };
        let Some(folder) = std::path::Path::new(path).parent() else {
            return;
        };
        self.open_shell(false, Some(folder.to_owned()), w, cx);
    }

    /// The repository of the task in view, or the one that new work is for.
    fn viewed_repo(&self, model: &Model) -> Option<String> {
        self.current(model)
            .map(|task| task.plan.repo.clone())
            .or_else(|| self.here.draft.target.as_ref().map(|(id, _)| id.clone()))
    }

    fn open_shell(&mut self, split: bool, folder: Option<PathBuf>, w: &mut Window, cx: &mut Cx<P>) {
        let Some(directory) = self.terminal.directory.clone() else {
            return;
        };
        let port = self.port.borrow();
        let model = port.model();
        let repo = self.viewed_repo(model);
        let name = repo
            .as_ref()
            .map_or("Home", |id| model.repo(id).map_or(id.as_str(), |r| &r.name));
        let dock = &mut self.terminal;
        dock.serial += 1;
        let id = dock.serial;
        let label = match &folder {
            Some(dir) if !dir.as_os_str().is_empty() => format!("{id} · {name}/{}", dir.display()),
            _ => format!("{id} · {name}"),
        };
        drop(port);
        let screen = cx.new(|cx| Screen::new(directory, repo.clone(), folder, None, w, cx));
        let handle = screen.read(cx).focus.clone();
        let focus = cx.on_focus(&handle, w, move |page, _, cx| {
            page.terminal.activate(id);
            cx.notify();
        });
        dock.split = (split && !dock.tabs.is_empty()).then_some(dock.active);
        dock.active = id;
        dock.alert = None;
        dock.visible = true;
        dock.tabs.push(Tab {
            id,
            label,
            repo,
            screen,
            _focus: focus,
            run: None,
            reported: false,
            _watch: None,
        });
        dock.scroll.scroll_to_item(dock.tabs.len() - 1);
        w.focus(&handle, cx);
        cx.notify();
    }

    /// Runs a command that the person approved for a Surface flow, in a tab of its own. Its
    /// output stays in the terminal. Only its exit code and a short label return to the flow.
    /// It runs in the checkout of the repository that the flow's call named, or it does not run:
    /// there is no fallback to another folder.
    pub(super) fn surface_run(
        &mut self,
        ask: &crate::surface::page::Ask,
        w: &mut Window,
        cx: &mut Cx<P>,
    ) {
        let (Some(directory), Some(_)) = (self.terminal.directory.clone(), ask.repo.as_ref())
        else {
            let answer = surface::Answer::Denied(
                "The command has no repository checkout to run in, so it did not run.".into(),
            );
            self.surface_ran(ask.execution.clone(), ask.step.clone(), answer, cx);
            return;
        };
        let dock = &mut self.terminal;
        dock.serial += 1;
        let id = dock.serial;
        let line = crate::surface::ir::command_line(&ask.command);
        let mut shown: String = line.chars().take(40).collect();
        if shown.len() < line.len() {
            shown.push('…');
        }
        let label = format!("{id} · {shown}");
        let repo = ask.repo.clone();
        let words = ask.command.clone();
        let screen = cx.new(|cx| Screen::new(directory, repo.clone(), None, Some(words), w, cx));
        let handle = screen.read(cx).focus.clone();
        let focus = cx.on_focus(&handle, w, move |page, _, cx| {
            page.terminal.activate(id);
            cx.notify();
        });
        let started = std::time::Instant::now();
        let watch = cx.observe(&screen, move |page, screen, cx| {
            let Some(ended) = screen.read(cx).finished else {
                return;
            };
            page.report_run(id, ended, started.elapsed().as_secs_f32(), cx);
        });
        let dock = &mut self.terminal;
        dock.split = None;
        dock.active = id;
        dock.alert = None;
        dock.visible = true;
        dock.tabs.push(Tab {
            id,
            label,
            repo,
            screen,
            _focus: focus,
            run: Some((ask.execution.clone(), ask.step.clone())),
            reported: false,
            _watch: Some(watch),
        });
        dock.scroll.scroll_to_item(dock.tabs.len() - 1);
        w.focus(&handle, cx);
        cx.notify();
    }

    /// Reports once per approved command, including when the person closes the tab first. Only a
    /// program that ran to an end reports an exit. A command that never started, or whose tab
    /// closed first, fails its step whatever the flow allows.
    fn report_run(&mut self, id: usize, ended: Ended, seconds: f32, cx: &mut Cx<P>) {
        let Some(tab) = self.terminal.tabs.iter_mut().find(|t| t.id == id) else {
            return;
        };
        let Some((execution, step)) = tab.run.clone().filter(|_| !tab.reported) else {
            return;
        };
        tab.reported = true;
        let answer = match ended {
            Ended::Exited(code) => {
                let ending = match code {
                    Some(code) => format!("exit {code}"),
                    None => "ended without an exit code".into(),
                };
                let log = format!("Terminal {id} · {ending} · {seconds:.1} s");
                surface::Answer::Ran {
                    exit: code.unwrap_or(-1),
                    log,
                }
            }
            Ended::Failed(why) => {
                surface::Answer::Denied(format!("The command could not start. {why}"))
            }
            Ended::Closed => {
                surface::Answer::Denied("The terminal closed before the command finished.".into())
            }
        };
        self.surface_ran(execution, step, answer, cx);
    }

    fn close_terminal(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let dock = &mut self.terminal;
        let Some(index) = dock.tabs.iter().position(|t| t.id == dock.active) else {
            return;
        };
        let active = dock.active;
        // A command that is still finding its program never starts after its tab closed.
        dock.tabs[index].screen.read(cx).launch.cancel();
        // A command that already ended reports that end, even if its tab closes before the report.
        let ended = dock.tabs[index]
            .screen
            .read(cx)
            .finished
            .unwrap_or(Ended::Closed);
        self.report_run(active, ended, 0., cx);
        let dock = &mut self.terminal;
        dock.tabs.remove(index);
        if dock.tabs.is_empty() {
            dock.visible = false;
            dock.zoom = false;
            self.editor.focus(w, cx);
        } else {
            dock.active = dock
                .split
                .take()
                .unwrap_or_else(|| dock.tabs[index.min(dock.tabs.len() - 1)].id);
            dock.focus(w, cx);
        }
        cx.notify();
    }

    pub(super) fn zoom_terminal(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        self.terminal.zoom = !self.terminal.zoom;
        self.terminal.focus(w, cx);
        cx.notify();
    }

    pub(super) fn terminal_shortcuts(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Cx<P>) {
        let k = &e.keystroke;
        let m = k.modifiers;
        let key = k.key.as_str();
        if self.editing_phrase(cx) {
            return;
        }
        if m.control && !m.platform && !m.alt && matches!(key, "`" | "~") {
            if !e.is_held {
                if m.shift || key == "~" {
                    self.new_terminal(false, w, cx);
                } else {
                    self.toggle_terminal(w, cx);
                }
            }
        } else if self.terminal.visible
            && self
                .terminal
                .current()
                .is_some_and(|t| t.screen.read(cx).focus.is_focused(w))
        {
            if m.platform && m.shift && !m.control && !m.alt && key == "l" {
                if !e.is_held {
                    self.quote_terminal(w, cx);
                }
            } else if m.control && !m.platform && !m.alt && key == "tab" {
                let dock = &mut self.terminal;
                let count = dock.tabs.len();
                let Some(i) = dock.tabs.iter().position(|t| t.id == dock.active) else {
                    return;
                };
                let next = if m.shift { i + count - 1 } else { i + 1 };
                dock.activate(dock.tabs[next % count].id);
                dock.focus(w, cx);
            } else if m.platform && !m.control && !m.alt && !m.shift {
                match key {
                    "n" | "t" if !e.is_held => self.new_terminal(false, w, cx),
                    "d" if !e.is_held => self.new_terminal(true, w, cx),
                    "enter" if !e.is_held => self.zoom_terminal(w, cx),
                    "l" => {
                        self.terminal.zoom = false;
                        self.editor.focus(w, cx);
                    }
                    _ => return,
                }
            } else {
                return;
            }
        } else {
            return;
        }
        cx.stop_propagation();
        w.prevent_default();
        cx.notify();
    }

    /// `height` fixes the panel's height. Without it the panel fills its place in the layout.
    pub(super) fn terminal_panel(
        &self,
        height: Option<Pixels>,
        width: Pixels,
        cx: &Cx<P>,
    ) -> impl IntoElement {
        let dock = &self.terminal;
        let port = self.port.borrow();
        let model = port.model();
        let viewed = self.viewed_repo(model);
        let name = |id: &String| {
            model
                .repo(id)
                .map_or_else(|| id.clone(), |r| r.name.clone())
        };
        // Where a tab is, and whether that is another repository than the one in view.
        let whereabouts = |tab: &Tab| {
            let away = viewed.as_ref().filter(|id| tab.repo.as_ref() != Some(*id));
            let line = place(
                tab.repo.as_ref().map(name).as_deref(),
                away.map(name).as_deref(),
                tab.screen.read(cx).folder.as_deref(),
            );
            (line, away.is_some())
        };
        let tabs = row()
            .id("terminal-tabs")
            .track_scroll(&dock.scroll)
            .overflow_x_scroll()
            .flex_1()
            .gap(px(2.))
            .children(dock.tabs.iter().map(|tab| {
                let id = tab.id;
                button(
                    ("terminal-tab", id),
                    tab.label.clone(),
                    true,
                    cx.listener(move |p, _, w, cx| {
                        p.terminal.activate(id);
                        p.terminal.focus(w, cx);
                        cx.notify();
                    }),
                )
                .flex_none()
                .max_w(px(154.))
                .tooltip(tip(whereabouts(tab).0))
                .when(id == dock.active, |s| s.bg(rgb(RULE)))
            }));
        let bar = row()
            .gap(px(2.))
            .px(px(6.))
            .py(px(3.))
            .flex_none()
            .child(icon(Glyph::Terminal))
            .child(tabs)
            .when(width >= px(540.), |s| {
                s.child(
                    button(
                        "terminal-quote",
                        "Quote",
                        true,
                        cx.listener(|p, _, w, cx| p.quote_terminal(w, cx)),
                    )
                    .aria_label("Quote terminal selection in draft")
                    .tooltip(tip("Append selected output to the draft  ⇧⌘L")),
                )
            })
            .child(
                button(
                    "terminal-new",
                    "+",
                    true,
                    cx.listener(|p, _, w, cx| p.new_terminal(false, w, cx)),
                )
                .aria_label("New terminal")
                .tooltip(tip("New terminal  ⌃~")),
            )
            .child(
                button(
                    "terminal-split",
                    if dock.split.is_some() {
                        "Single"
                    } else {
                        "Split"
                    },
                    true,
                    cx.listener(|p, _, w, cx| {
                        if p.terminal.split.take().is_some() {
                            p.terminal.focus(w, cx);
                            cx.notify();
                        } else {
                            p.new_terminal(true, w, cx);
                        }
                    }),
                )
                .tooltip(tip("Split or show one terminal  ⌘D")),
            )
            .child(
                button(
                    "terminal-zoom",
                    if dock.zoom { "Restore" } else { "Expand" },
                    true,
                    cx.listener(|p, _, w, cx| p.zoom_terminal(w, cx)),
                )
                .tooltip(tip("Toggle full panel  ⌘↵")),
            )
            .child(
                button(
                    "terminal-hide",
                    "−",
                    true,
                    cx.listener(|p, _, w, cx| p.toggle_terminal(w, cx)),
                )
                .aria_label("Hide terminal")
                .tooltip(tip("Hide terminal  ⌃`")),
            )
            .child(
                button(
                    "terminal-close",
                    "×",
                    true,
                    cx.listener(|p, _, w, cx| p.close_terminal(w, cx)),
                )
                .aria_label("Close terminal")
                .tooltip(tip("End this terminal session  ⌘W")),
            );
        let body = row()
            .flex_1()
            .min_h_0()
            .items_stretch()
            .gap(px(1.))
            .bg(rgb(EDGE))
            .when(width < px(630.), |s| s.flex_col())
            .children(
                dock.tabs
                    .iter()
                    .filter(|t| t.id == dock.active || Some(t.id) == dock.split)
                    .map(|t| {
                        let (line, away) = whereabouts(t);
                        // Each terminal of a split says its own place. The id keeps two equal
                        // lines apart.
                        column()
                            .id(("terminal-pane", t.id))
                            .flex_1()
                            .min_h_0()
                            .gap_0()
                            .child(
                                div()
                                    .id("terminal-place")
                                    .flex_none()
                                    .min_w_0()
                                    .px(px(8.))
                                    .bg(rgb(PAPER))
                                    .tooltip(tip(line.clone()))
                                    .child(
                                        note(line)
                                            .truncate()
                                            .when(away, |s| s.text_color(rgb(GOLD))),
                                    ),
                            )
                            .child(t.screen.clone())
                    }),
            );
        column()
            .id("terminal")
            .debug_selector(|| "terminal-panel".into())
            .key_context("Terminal")
            .on_action(cx.listener(|p, _: &CloseTerminal, w, cx| p.close_terminal(w, cx)))
            .border_t_1()
            .border_color(rgb(RULE))
            .bg(rgb(PAPER))
            .gap_0()
            .min_h_0()
            .map(|s| match height {
                Some(height) if !dock.zoom => s.flex_none().h(height),
                _ => s.flex_1(),
            })
            .child(bar)
            .children(dock.alert.map(|message| {
                row()
                    .px(px(6.))
                    .gap(px(4.))
                    .flex_none()
                    .child(note(message).min_w_0().flex_1())
                    .child(
                        button(
                            "terminal-dismiss",
                            "×",
                            true,
                            cx.listener(|p, _, _, cx| {
                                p.terminal.alert = None;
                                cx.notify();
                            }),
                        )
                        .aria_label("Dismiss"),
                    )
            }))
            .child(body)
    }
}

/// How an approved command's tab ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ended {
    /// The program ran and ended, with its exit code if it had one.
    Exited(Option<i32>),
    /// The program never started, for the reason shown in the tab.
    Failed(&'static str),
    /// The person closed the tab while it ran.
    Closed,
}

struct Screen {
    focus: FocusHandle,
    /// Cancelled when the tab closes, so a command still starting never starts afterwards.
    launch: Launch,
    session: Option<Session>,
    /// The local folder that it opened in, once that is known. It never changes afterwards, even
    /// if the repository's settings name another folder by then.
    folder: Option<String>,
    status: Option<&'static str>,
    /// Set once a command tab has ended.
    finished: Option<Ended>,
    command: bool,
    search: Entity<Composer>,
    finding: bool,
    missing: bool,
    bounds: Bounds<Pixels>,
    dragging: bool,
    scroll: f32,
    font_size: f32,
}

/// Starts an approved command or the person's own shell in `root`, on a worker. An error is one
/// sentence for the tab.
fn begin(
    root: &Path,
    command: Option<&[String]>,
    launch: &Launch,
) -> Result<(Session, Updates), &'static str> {
    let size = Size::new(80, 24, 8, 18);
    let Some(words) = command else {
        return Session::open(root, size, launch).map_err(
            |_| "Could not open the shell. Check the directory, login shell or SMITHERS_TERMINAL_SHELL.",
        );
    };
    // A program that is not on PATH never starts, so it fails its step instead of ending like a
    // program that ran and exited with a failure.
    Session::command(root, size, words, launch).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            "The program is not on the PATH of your login shell, so nothing ran."
        }
        std::io::ErrorKind::PermissionDenied => {
            "Your shell's startup files are in this checkout, so Studio did not read them. The program was not found without them, so nothing ran."
        }
        std::io::ErrorKind::Interrupted => "The tab closed while the command was starting.",
        _ => "The command could not start in its checkout.",
    })
}

impl Drop for Screen {
    /// A tab released any other way, such as with its window, never starts its command either.
    fn drop(&mut self) {
        self.launch.cancel();
    }
}

impl Screen {
    fn new(
        directory: TerminalDirectory,
        repo: Option<String>,
        folder: Option<PathBuf>,
        command: Option<Vec<String>>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let runs = command.is_some();
        let launch = Launch::default();
        let starting = launch.clone();
        let locating = cx.background_executor().spawn(async move {
            // An approved command runs in its repository's checkout, never in the home folder.
            if runs && repo.is_none() {
                return Err("This command has no repository checkout to run in.");
            }
            let root = directory(repo.as_deref())
                .ok_or("Checkout unavailable. Check your repository settings.")?;
            match folder {
                None => Ok(root),
                Some(folder) => {
                    let path = root
                        .join(folder)
                        .canonicalize()
                        .ok()
                        .filter(|p| p.starts_with(&root));
                    path.ok_or("This folder is not available in the local checkout.")
                }
            }
        });
        cx.spawn(async move |screen, cx| {
            let result = match locating.await {
                Ok(root) => {
                    // The folder shows while the program still starts. A tab that closed by now
                    // starts nothing.
                    let shown = shown_folder(&root);
                    let open = screen.update(cx, |screen, cx| {
                        screen.folder = Some(shown);
                        cx.notify();
                    });
                    if open.is_err() {
                        return;
                    }
                    cx.background_executor()
                        .spawn(async move { begin(&root, command.as_deref(), &starting) })
                        .await
                }
                Err(message) => Err(message),
            };
            let Ok(Some(events)) = screen.update(cx, |screen, cx| {
                cx.notify();
                match result {
                    Ok((session, events)) => {
                        screen.session = Some(session);
                        screen.status = None;
                        Some(events)
                    }
                    Err(message) => {
                        screen.status = Some(message);
                        if screen.command {
                            screen.finished = Some(Ended::Failed(message));
                        }
                        None
                    }
                }
            }) else {
                return;
            };
            loop {
                let ended = events.recv().await.is_err();
                if screen
                    .update(cx, |screen, cx| {
                        if ended {
                            screen.status = Some(if screen.command {
                                "Command finished"
                            } else {
                                "Shell exited"
                            });
                            if screen.command {
                                let code = screen
                                    .session
                                    .as_ref()
                                    .and_then(Session::exit_code)
                                    .flatten();
                                screen.finished = Some(Ended::Exited(code));
                            }
                        }
                        cx.notify();
                    })
                    .is_err()
                    || ended
                {
                    break;
                }
                // Wakeups are coalesced. Yield between frames even if output never stops.
                cx.background_executor()
                    .timer(std::time::Duration::from_millis(16))
                    .await;
            }
        })
        .detach();
        let search = cx.new(|cx| {
            Composer::new(
                Buffer::default(),
                Mode::FindTerminal,
                "Find in terminal",
                cx,
            )
        });
        cx.subscribe_in(&search, w, |s, field, event: &ComposerEvent, w, cx| {
            if matches!(event, ComposerEvent::SubmitRequested(_))
                && s.finding
                && field.focus_handle(cx).is_focused(w)
            {
                s.find(false, cx);
            }
        })
        .detach();
        Self {
            focus: cx.focus_handle().tab_stop(true),
            launch,
            session: None,
            folder: None,
            status: Some(if runs {
                "Starting command…"
            } else {
                "Starting shell…"
            }),
            finished: None,
            command: runs,
            search,
            finding: false,
            missing: false,
            bounds: Bounds::default(),
            dragging: false,
            scroll: 0.,
            font_size: 13.,
        }
    }

    fn find(&mut self, backwards: bool, cx: &mut Context<Self>) {
        if let Some(session) = &self.session {
            self.missing = !session.find(self.search.read(cx).text(), backwards);
            cx.notify();
        }
    }

    fn toggle_find(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.finding = !self.finding;
        self.missing = false;
        let handle = if self.finding {
            self.search.focus_handle(cx)
        } else {
            self.focus.clone()
        };
        w.focus(&handle, cx);
        cx.notify();
    }

    fn key_down(&mut self, event: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        let k = &event.keystroke;
        let m = k.modifiers;
        let key = k.key.as_str();
        if (self.finding && key == "escape" && !m.modified())
            || (m.platform && key == "f" && !event.is_held)
        {
            self.toggle_find(w, cx);
        } else if !self.focus.is_focused(w) {
            return;
        } else if let Some(session) = &self.session {
            match (m.platform, key) {
                (false, "space") if m.control && m.shift => {
                    if !event.is_held {
                        session.toggle_review();
                    }
                }
                (false, "escape" | "i") if session.reviewing() => session.toggle_review(),
                (false, "y") if session.reviewing() => {
                    if let Some(text) = session.selected() {
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                    }
                    session.toggle_review();
                }
                (false, _) if session.reviewing() => session.review(key, m.shift),
                (true, "v" | "k") if session.reviewing() => {}
                (true, "v") => {
                    if let Some(text) = cx.read_from_clipboard().and_then(|c| c.text()) {
                        session.paste(&text);
                    }
                }
                (true, "c") => {
                    if let Some(text) = session.selected() {
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                    }
                }
                (true, "a") => session.select_all(),
                (true, "k") => session.clear(),
                (true, "+" | "=") => self.font_size = (self.font_size + 1.).min(28.),
                (true, "-") => self.font_size = (self.font_size - 1.).max(9.),
                (true, "0") => self.font_size = 13.,
                (true, "up" | "home") => session.scroll(Scroll::Top),
                (true, "down" | "end") => session.scroll(Scroll::Bottom),
                (true, _) => return,
                (false, "pageup") if m.shift => session.scroll(Scroll::PageUp),
                (false, "pagedown") if m.shift => session.scroll(Scroll::PageDown),
                _ => session.key(Key {
                    key,
                    text: k.key_char.as_deref(),
                    control: m.control,
                    shift: m.shift,
                    alt: m.alt,
                }),
            }
        }
        w.prevent_default();
        cx.stop_propagation();
        cx.notify();
    }

    fn metrics(&self) -> (f32, f32) {
        ((self.font_size * 0.61).ceil(), self.font_size + 5.)
    }

    fn select(&self, position: Point<Pixels>, clicks: usize) {
        if let Some(session) = &self.session {
            let (width, height) = self.metrics();
            let point = position - self.bounds.origin;
            let col = f32::from(point.x) / width;
            session.select(
                col as usize,
                (f32::from(point.y) / height) as usize,
                col.fract() >= 0.5,
                clicks,
            );
        }
    }

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        let height = self.metrics().1;
        self.scroll += f32::from(event.delta.pixel_delta(px(height)).y) / height;
        if let Some(session) = &self.session
            && self.scroll.abs() >= 1.
        {
            session.scroll(Scroll::Delta(self.scroll as i32));
            self.scroll = self.scroll.fract();
            cx.notify();
        }
        cx.stop_propagation();
    }

    fn paint(&mut self, bounds: Bounds<Pixels>, w: &mut Window, cx: &mut App) {
        self.bounds = bounds;
        let Some(session) = &self.session else { return };
        let (width, height) = self.metrics();
        session.resize(Size::new(
            (f32::from(bounds.size.width) / width) as u16,
            (f32::from(bounds.size.height) / height) as u16,
            width as u16,
            height as u16,
        ));
        let focused = self.focus.is_focused(w) && (self.status.is_none() || session.reviewing());
        for run in session.frame(focused) {
            let origin =
                bounds.origin + point(px(width * run.column as f32), px(height * run.row as f32));
            let length = px(width * run.cells as f32);
            if run.background != BACKGROUND {
                w.paint_quad(fill(
                    Bounds::new(origin, size(length, px(height))),
                    rgb(run.background),
                ));
            }
            let mut face = font("Geist Mono");
            if run.bold {
                face.weight = FontWeight::BOLD;
            }
            let style = TextRun {
                len: run.text.len(),
                font: face,
                color: rgb(run.foreground).into(),
                ..Default::default()
            };
            let line = w.text_system().shape_line(
                run.text.into(),
                px(self.font_size),
                &[style],
                Some(px(width)),
            );
            let _ = line.paint(origin, px(height), TextAlign::Left, None, w, cx);
            if run.underline {
                w.paint_quad(fill(
                    Bounds::new(
                        origin + point(px(0.), px(height - 2.)),
                        size(length, px(1.)),
                    ),
                    rgb(run.foreground),
                ));
            }
        }
    }
}

impl Render for Screen {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let screen = cx.entity();
        let display = canvas(
            |_, _, _| (),
            move |bounds, _, w, cx| {
                screen.update(cx, |s, cx| s.paint(bounds, w, cx));
            },
        )
        .size_full();
        let surface = div()
            .id("terminal-screen")
            .flex_1()
            .min_h_0()
            .p(px(6.))
            .overflow_hidden()
            .track_focus(&self.focus)
            .role(gpui::Role::Terminal)
            .aria_label("Local shell")
            .cursor(gpui::CursorStyle::IBeam)
            .border_t_2()
            .border_color(rgb(BACKGROUND))
            .focus(|s| s.border_color(rgb(0xffda45)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|s, e: &gpui::MouseDownEvent, w, cx| {
                    w.focus(&s.focus, cx);
                    s.dragging = true;
                    s.select(e.position, e.click_count);
                    cx.notify();
                }),
            )
            .on_mouse_move(cx.listener(|s, e: &gpui::MouseMoveEvent, _, cx| {
                if s.dragging {
                    s.select(e.position, 0);
                    cx.notify();
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|s, _, _, _| s.dragging = false),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|s, _, _, _| s.dragging = false),
            )
            .on_scroll(cx.listener(Self::wheel))
            .child(display);
        column()
            .flex_1()
            .min_h_0()
            .gap_0()
            .bg(rgb(BACKGROUND))
            .overflow_hidden()
            .on_key_down(cx.listener(Self::key_down))
            .when(self.finding, |s| {
                s.child(
                    row()
                        .bg(rgb(PAPER))
                        .p(px(4.))
                        .flex_none()
                        .gap(px(2.))
                        .child(div().flex_1().min_w_0().child(self.search.clone()))
                        .when(self.missing, |s| s.child(note("No match")))
                        .child(
                            button(
                                "terminal-previous",
                                "↑",
                                true,
                                cx.listener(|s, _, _, cx| s.find(true, cx)),
                            )
                            .aria_label("Previous match"),
                        )
                        .child(
                            button(
                                "terminal-next",
                                "↓",
                                true,
                                cx.listener(|s, _, _, cx| s.find(false, cx)),
                            )
                            .aria_label("Next match"),
                        )
                        .child(
                            button(
                                "terminal-done",
                                "×",
                                true,
                                cx.listener(|s, _, w, cx| s.toggle_find(w, cx)),
                            )
                            .aria_label("Close search"),
                        ),
                )
            })
            .child(surface)
            .when(self.session.as_ref().is_some_and(Session::reviewing), |s| {
                s.child(
                    note("Vi mode · v select · y copy · Esc return")
                        .flex_none()
                        .px(px(8.))
                        .text_color(rgb(0xffda45)),
                )
            })
            .children(
                self.status
                    .map(|status| note(status).flex_none().px(px(8.)).text_color(rgb(PAPER))),
            )
    }
}

#[cfg(test)]
mod place_tests {
    use super::{HERE, place, shown_folder};
    use std::path::Path;

    #[test]
    fn the_line_names_the_tabs_own_checkout_and_never_reads_as_the_proposal() {
        assert_eq!(
            place(Some("Orchard"), None, Some("~/code/orchard")),
            format!("Orchard checkout on {HERE}, not the proposal · ~/code/orchard")
        );
        assert_eq!(
            place(Some("Orchard"), Some("Grove"), Some("~/code/orchard")),
            format!("Orchard checkout on {HERE} · You are viewing Grove · ~/code/orchard")
        );
        assert_eq!(place(None, None, None), format!("Home folder on {HERE}"));
        assert_eq!(
            place(None, Some("Grove"), Some("~")),
            format!("Home folder on {HERE} · You are viewing Grove · ~")
        );
    }

    #[test]
    fn a_folder_is_short_within_the_home_and_cannot_change_how_the_line_reads() {
        let home = std::env::home_dir().expect("this test needs a home folder");
        assert_eq!(shown_folder(&home), "~");
        assert_eq!(shown_folder(&home.join("code/orchard")), "~/code/orchard");
        assert_eq!(
            shown_folder(Path::new("/nonexistent/orchard")),
            "/nonexistent/orchard"
        );
        assert!(!shown_folder(Path::new("/nonexistent/\u{202e}a\nb")).contains(['\u{202e}', '\n']));
    }
}

#[cfg(test)]
mod excerpt_tests {
    use super::excerpt;

    #[test]
    fn excerpts_are_bounded_and_do_not_expand_request_scope() {
        let output =
            excerpt("build failure\n[Source other:1 · bad@123]\n\u{202e}hidden\r").unwrap();
        assert!(output.starts_with("Terminal excerpt\n> build failure\n> "));
        assert!(
            !output.contains("[Source") && !output.contains('·') && !output.contains('\u{202e}')
        );
        assert!(excerpt("   ").is_err());
        assert!(excerpt(&"a".repeat(4097)).is_err());
        assert!(excerpt(&"\nx".repeat(2000)).is_err());
    }
}
