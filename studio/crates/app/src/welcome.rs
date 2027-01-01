// A first-run window is a normal working page. Only an explicit setup action
// mounts the repository picker and review. Inspection and saving run off-thread.
use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    rc::Rc,
};

use async_channel::{Receiver, Sender};
use gpui::{
    App, ClickEvent, ClipboardItem, Context, Div, ElementId, Entity, FocusHandle, Focusable,
    FontWeight, KeyDownEvent, MouseButton, PathPromptOptions, Role, ScrollAnchor, ScrollHandle,
    Stateful, Task, Text, Window, div, img, prelude::*, px, rgb,
};
use studio_app::{
    Live, Message, run_draft_window,
    setup::{self, CODEX_VERSION, Choices, FOLDERS, MAX_REPOSITORIES, Plan, Problem},
};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode};
use studio_ui::{Port, WorkingPage, window};

const PAPER: u32 = 0xfaf9f6;
const INK: u32 = 0x20211e;
const DIM: u32 = 0x60625b;
const RULE: u32 = 0xdadbd3;
const YELLOW: u32 = 0xffda45;
const RED: u32 = 0x9d302a;

pub(super) fn open(
    cx: &mut App,
    home: PathBuf,
    port: Rc<RefCell<Live>>,
    inbox: Receiver<Message>,
) -> Task<gpui::Result<()>> {
    if let Err(error) = window::install_fonts(cx) {
        return Task::ready(Err(error));
    }
    let editor = port.clone();
    let opening = cx.open_window(window::options(cx), move |w, cx| {
        cx.new(|cx| draft(home, editor, w, cx))
    });
    run_draft_window(cx, port, inbox, opening)
}

fn draft<P: Port>(
    home: PathBuf,
    port: Rc<RefCell<P>>,
    w: &mut Window,
    cx: &mut Context<WorkingPage<P>>,
) -> WorkingPage<P> {
    WorkingPage::new(port, w, cx).with_local_setup(move |w, cx| setup_view(home.clone(), w, cx))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Cancelled,
    Saved,
}

// The draft stays mounted and keeps receiving save acknowledgements while
// the picker or review has focus. Only a completed settings write connects it.
fn setup_view<P: Port>(
    home: PathBuf,
    w: &mut Window,
    cx: &mut Context<WorkingPage<P>>,
) -> gpui::AnyView {
    let (send, receive) = async_channel::bounded(1);
    cx.spawn_in(w, async move |editor, cx| {
        if let Ok(outcome) = receive.recv().await {
            let _ = editor.update_in(cx, |page, w, cx| {
                page.finish_setup(outcome == Outcome::Saved, w, cx);
            });
        }
    })
    .detach();
    cx.new(|cx| {
        let mut page = Welcome::new(home, send, w, cx);
        page.pick(Folder::Repository, cx);
        page
    })
    .into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Folder {
    /// The first repository, or another one in place of a single one.
    Repository,
    /// One more repository beside those in the plan.
    Another,
    Claude,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pending {
    Choosing,
    Inspect(u64),
    Codex(u64),
    Save,
    Returning,
}

/// What Check again repeats after the person fixed something outside Studio.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Again {
    Inspect(Vec<PathBuf>),
    Codex,
}

/// The questions that go to this computer. Only a test answers them itself.
#[derive(Clone, Copy)]
struct Computer {
    inspect: fn(&[PathBuf]) -> Result<Plan, Problem>,
    check_codex: fn(&Plan) -> Result<PathBuf, Problem>,
    create: fn(&Path, &Plan, &Choices) -> Result<(), Problem>,
}

/// A frozen copy of the choices shown for review. Going back drops every grant.
struct Review {
    login: Option<String>,
    claude_profile: Option<PathBuf>,
    codex_profile: Option<PathBuf>,
    claude: bool,
    codex: bool,
    source: bool,
}

impl Review {
    fn new(
        login: Option<&str>,
        claude_profile: Option<PathBuf>,
        codex_profile: Option<PathBuf>,
    ) -> Result<Self, &'static str> {
        if claude_profile.is_some() && login.is_none() {
            return Err("Enter the Claude Max email signed in to this profile.");
        }
        if login.is_none() && codex_profile.is_none() {
            return Err("Choose Claude, Codex or both.");
        }
        if let Some(email) = login {
            let valid = email.len() <= 200
                && !email.chars().any(|c| c.is_whitespace() || c.is_control())
                && email.split_once('@').is_some_and(|(left, right)| {
                    !left.is_empty() && !right.is_empty() && !right.contains('@')
                });
            if !valid {
                return Err("Enter the email for your Claude Max login or remove the account.");
            }
        }
        Ok(Self {
            login: login.map(str::to_owned),
            claude_profile,
            codex_profile,
            claude: false,
            codex: false,
            source: false,
        })
    }

    fn allowed(&self) -> bool {
        self.source
            && (self.login.is_some() || self.codex_profile.is_some())
            && (self.login.is_none() || self.claude)
            && (self.codex_profile.is_none() || self.codex)
    }

    fn choices(&self) -> Option<Choices> {
        self.allowed().then(|| Choices {
            claude_login: self.login.clone(),
            claude_profile: self.claude_profile.clone(),
            codex_profile: self.codex_profile.clone(),
            confirmed: true,
        })
    }
}

/// Reveal keyboard targets inside the scroll area even at the minimum window
/// height. Pointer activation should leave the item under the pointer.
struct Target {
    focus: FocusHandle,
    anchor: ScrollAnchor,
}

impl Target {
    fn new(scroll: &ScrollHandle, w: &mut Window, cx: &mut Context<Welcome>) -> Self {
        let focus = cx.focus_handle().tab_stop(true);
        let anchor = ScrollAnchor::for_handle(scroll.clone());
        let reveal = anchor.clone();
        cx.on_focus(&focus, w, move |page, w, cx| {
            if w.last_input_was_keyboard() && page.scroll.max_offset().y > px(0.) {
                // GPUI applies the anchor's measured offset on the next frame.
                // The offset alone doesn't invalidate the painted hitboxes.
                reveal.scroll_to(w, cx);
                w.on_next_frame(|w, _| w.refresh());
            }
        })
        .detach();
        Self { focus, anchor }
    }

    fn track(&self, control: Stateful<Div>) -> Stateful<Div> {
        control
            .track_focus(&self.focus)
            .anchor_scroll(Some(self.anchor.clone()))
    }
}

struct Welcome {
    home: PathBuf,
    done: Sender<Outcome>,
    computer: Computer,
    root: FocusHandle,
    scroll: ScrollHandle,
    copy: Target,
    again_target: Target,
    change: Target,
    /// One for each repository that can be removed.
    rows: Vec<Target>,
    add: Target,
    claude: Target,
    choose_claude: Target,
    copy_profile: Target,
    codex: Target,
    source: Target,
    plan: Option<Plan>,
    login: Option<Entity<Composer>>,
    claude_profile: Option<PathBuf>,
    /// The Codex that answered with the right version. No other one reaches the review.
    checked: Option<PathBuf>,
    codex_profile: Option<PathBuf>,
    review: Option<Review>,
    pending: Option<Pending>,
    sequence: u64,
    problem: Option<Problem>,
    again: Option<Again>,
    /// The button whose command is in the clipboard.
    copied: Option<&'static str>,
}

impl Welcome {
    fn new(home: PathBuf, done: Sender<Outcome>, w: &mut Window, cx: &mut Context<Self>) -> Self {
        let root = cx.focus_handle();
        w.focus(&root, cx);
        cx.on_focus_lost(w, |page, w, cx| w.focus(&page.root, cx))
            .detach();
        let scroll = ScrollHandle::new();
        Self {
            home,
            done,
            computer: Computer {
                inspect: setup::inspect,
                check_codex: setup::check_codex,
                create: setup::create,
            },
            root,
            copy: Target::new(&scroll, w, cx),
            again_target: Target::new(&scroll, w, cx),
            change: Target::new(&scroll, w, cx),
            rows: Vec::new(),
            add: Target::new(&scroll, w, cx),
            claude: Target::new(&scroll, w, cx),
            choose_claude: Target::new(&scroll, w, cx),
            copy_profile: Target::new(&scroll, w, cx),
            codex: Target::new(&scroll, w, cx),
            source: Target::new(&scroll, w, cx),
            scroll,
            plan: None,
            login: None,
            claude_profile: None,
            checked: None,
            codex_profile: None,
            review: None,
            pending: None,
            sequence: 0,
            problem: None,
            again: None,
            copied: None,
        }
    }

    fn clear(&mut self) {
        self.problem = None;
        self.again = None;
        self.copied = None;
    }

    fn fail(
        &mut self,
        problem: impl Into<Problem>,
        again: Option<Again>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.problem = Some(problem.into());
        self.again = again;
        self.copied = None;
        if self.is_guided() {
            self.reset_focus(w, cx);
        }
        cx.notify();
    }

    /// Steps need the room of the page. A short message stays beside the buttons below it.
    fn is_guided(&self) -> bool {
        self.again.is_some()
            || self
                .problem
                .as_ref()
                .is_some_and(|problem| !problem.steps.is_empty() || problem.command.is_some())
    }

    fn paths(&self) -> Vec<PathBuf> {
        let repositories = self.plan.iter().flat_map(|plan| &plan.repositories);
        repositories.map(|one| one.path.clone()).collect()
    }

    fn codex_ready(&self) -> bool {
        let plan = self.plan.as_ref();
        self.checked.is_some() && plan.is_some_and(|plan| plan.codex == self.checked)
    }

    /// Whether a control of the setup page may act now.
    fn is_free(&self, cx: &App) -> bool {
        self.pending.is_none() && self.review.is_none() && !self.composing(cx)
    }

    fn reset_focus(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.scroll.set_offset(Default::default());
        w.focus(&self.root, cx);
        cx.notify();
    }

    fn composing(&self, cx: &App) -> bool {
        self.login
            .as_ref()
            .is_some_and(|input| input.read(cx).is_composing())
    }

    fn pick(&mut self, what: Folder, cx: &mut Context<Self>) {
        if !self.is_free(cx) {
            return;
        }
        // Only the explicit native selection becomes a profile. Never enumerate
        // accounts or try to infer the login from files in the folder.
        match what {
            Folder::Another if self.plan.is_none() => return,
            Folder::Claude if self.login.is_none() => return,
            Folder::Codex if !self.codex_ready() => return,
            _ => {}
        }
        // A problem stays until a folder is chosen, so a cancelled picker
        // brings the person back to the steps they were following.
        self.pending = Some(Pending::Choosing);
        cx.notify();
        let selection = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(
                match what {
                    Folder::Repository => "Choose repository",
                    Folder::Another => "Add repository",
                    Folder::Claude => "Use Claude Code profile",
                    Folder::Codex => "Use dedicated Codex profile",
                }
                .into(),
            ),
        });
        cx.spawn(async move |this, cx| {
            let result = selection.await;
            let _ = this.update_in(cx, |page, w, cx| {
                page.pending = None;
                match result {
                    Ok(Ok(Some(paths))) if paths.len() == 1 => {
                        let path = paths.into_iter().next().expect("one selected folder");
                        match what {
                            Folder::Repository => page.inspect(vec![path], cx),
                            Folder::Another => {
                                let mut all = page.paths();
                                all.push(path);
                                page.inspect(all, cx);
                            }
                            Folder::Claude => {
                                page.clear();
                                page.claude_profile = Some(path);
                            }
                            Folder::Codex => {
                                page.clear();
                                page.codex_profile = Some(path);
                            }
                        }
                    }
                    Ok(Ok(None))
                        if what == Folder::Repository
                            && page.plan.is_none()
                            && page.problem.is_none() =>
                    {
                        page.finish(Outcome::Cancelled);
                    }
                    Ok(Ok(None)) => {}
                    _ => page.fail("Could not open the folder picker. Try again.", None, w, cx),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Reads all repositories together, because programs, names and the author
    /// depend on every one of them. A failure keeps the plan that was there.
    fn inspect(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        self.sequence += 1;
        let id = self.sequence;
        self.pending = Some(Pending::Inspect(id));
        self.clear();
        cx.notify();
        let inspect = self.computer.inspect;
        let work = cx.background_spawn(async move {
            let result = inspect(&paths);
            (result, paths)
        });
        cx.spawn(async move |this, cx| {
            let (result, paths) = work.await;
            let _ = this.update_in(cx, |page, w, cx| {
                if page.pending != Some(Pending::Inspect(id)) {
                    return;
                }
                page.pending = None;
                match result {
                    Ok(plan) => page.accept(plan, w, cx),
                    Err(problem) => page.fail(problem, Some(Again::Inspect(paths)), w, cx),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Accounts don't belong to a repository, so they stay chosen while their
    /// program does. Every consent ends, because it was about another plan.
    fn accept(&mut self, plan: Plan, w: &mut Window, cx: &mut Context<Self>) {
        if plan.claude.is_none() {
            self.login = None;
            self.claude_profile = None;
        }
        if plan.codex.is_none() {
            self.codex_profile = None;
        }
        // Another program needs its own answer, even for a profile that stays.
        if plan.codex != self.checked {
            self.checked = None;
        }
        self.plan = Some(plan);
        self.review = None;
        self.clear();
        self.reset_focus(w, cx);
    }

    fn remove(&mut self, index: usize, cx: &mut Context<Self>) {
        let mut paths = self.paths();
        if self.is_free(cx) && paths.len() > 1 && index < paths.len() {
            paths.remove(index);
            self.inspect(paths, cx);
        }
    }

    /// Starts the installed Codex once for its version. A person asks for it
    /// with a button, so opening setup or using Claude alone never does.
    fn check_codex(&mut self, cx: &mut Context<Self>) {
        if !self.is_free(cx) {
            return;
        }
        let Some(plan) = self.plan.clone() else {
            return;
        };
        self.sequence += 1;
        let id = self.sequence;
        self.pending = Some(Pending::Codex(id));
        self.clear();
        cx.notify();
        let check = self.computer.check_codex;
        let work = cx.background_spawn(async move { check(&plan) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update_in(cx, |page, w, cx| {
                if page.pending != Some(Pending::Codex(id)) {
                    return;
                }
                page.pending = None;
                match result {
                    Ok(program) => {
                        // It may be newly installed. The page and the review show its path.
                        if let Some(plan) = page.plan.as_mut() {
                            plan.codex = Some(program.clone());
                        }
                        page.checked = Some(program);
                        w.focus(&page.codex.focus, cx);
                    }
                    Err(problem) => {
                        page.checked = None;
                        page.codex_profile = None;
                        page.fail(problem, Some(Again::Codex), w, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn check_again(&mut self, cx: &mut Context<Self>) {
        if !self.is_free(cx) {
            return;
        }
        match self.again.clone() {
            Some(Again::Inspect(paths)) => self.inspect(paths, cx),
            Some(Again::Codex) => self.check_codex(cx),
            None => {}
        }
    }

    /// The person runs the command. Setup only puts it in the clipboard.
    fn copy_command(&mut self, button: &'static str, command: String, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(command));
        self.copied = Some(button);
        cx.notify();
    }

    fn toggle_login(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.is_free(cx) {
            return;
        }
        self.clear();
        if self.login.take().is_some() {
            self.claude_profile = None;
            w.focus(&self.root, cx);
        } else {
            let input =
                cx.new(|cx| Composer::new(Buffer::default(), Mode::Email, "Claude Max email", cx));
            cx.subscribe_in(&input, w, |page, field, event: &ComposerEvent, w, cx| {
                if page.login.as_ref() != Some(field)
                    || page.review.is_some()
                    || page.pending.is_some()
                {
                    return;
                }
                match event {
                    ComposerEvent::Changed(_) => page.clear(),
                    ComposerEvent::Rejected(error) => page.fail(error.to_string(), None, w, cx),
                    ComposerEvent::SubmitRequested(token)
                        if *token == field.read(cx).edit_token()
                            && field.focus_handle(cx).is_focused(w) =>
                    {
                        page.review(w, cx);
                    }
                    _ => {}
                }
                cx.notify();
            })
            .detach();
            w.focus(&input.focus_handle(cx), cx);
            self.login = Some(input);
        }
        cx.notify();
    }

    fn review(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.pending.is_some()
            || self.review.is_some()
            || self.plan.is_none()
            || self.composing(cx)
        {
            return;
        }
        if self.codex_profile.is_some() && !self.codex_ready() {
            self.fail("Check the Codex version before you review.", None, w, cx);
            return;
        }
        let login = self.login.as_ref().map(|input| input.read(cx).text());
        match Review::new(
            login,
            self.claude_profile.clone(),
            self.codex_profile.clone(),
        ) {
            Ok(grants) => {
                self.clear();
                self.review = Some(grants);
                self.reset_focus(w, cx);
            }
            Err(message) => {
                self.fail(message, None, w, cx);
                if let Some(input) = &self.login {
                    w.focus(&input.focus_handle(cx), cx);
                }
            }
        }
        cx.notify();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let (None, Some(plan), Some(choices)) = (
            self.pending,
            &self.plan,
            self.review.as_ref().and_then(Review::choices),
        ) else {
            return;
        };
        let plan = plan.clone();
        self.pending = Some(Pending::Save);
        self.clear();
        cx.notify();
        let home = self.home.clone();
        let create = self.computer.create;
        let work = cx.background_spawn(async move { create(&home, &plan, &choices) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update_in(cx, |page, w, cx| {
                match result {
                    Ok(()) => page.finish(Outcome::Saved),
                    Err(problem) => {
                        // A stale plan must be inspected and confirmed again. The
                        // version can be the reason, so it counts as unknown too.
                        page.pending = None;
                        page.review = None;
                        page.checked = None;
                        let again = Again::Inspect(page.paths());
                        page.fail(problem, Some(again), w, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn finish(&mut self, outcome: Outcome) {
        self.pending = Some(Pending::Returning);
        let _ = self.done.try_send(outcome);
    }

    fn back(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.composing(cx) {
            return;
        }
        match self.pending {
            // Cancelling keeps the repositories that were inspected before.
            Some(Pending::Inspect(_) | Pending::Codex(_)) if self.plan.is_some() => {
                self.pending = None;
            }
            Some(Pending::Choosing | Pending::Save | Pending::Returning) => return,
            None if self.review.take().is_some() => {}
            _ => {
                self.finish(Outcome::Cancelled);
                return;
            }
        }
        self.clear();
        self.reset_focus(w, cx);
    }

    fn keys(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.composing(cx) {
            return;
        }
        let m = e.keystroke.modifiers;
        match e.keystroke.key.as_str() {
            "tab" if !m.platform && !m.control && !m.alt => {
                if m.shift {
                    w.focus_prev(cx)
                } else {
                    w.focus_next(cx)
                }
            }
            "escape" if !e.is_held => self.back(w, cx),
            "pageup" | "pagedown" if !m.modified() => {
                let mut offset = self.scroll.offset();
                let page = self.scroll.bounds().size.height * 0.8;
                offset.y += if e.keystroke.key == "pageup" {
                    page
                } else {
                    -page
                };
                self.scroll.set_offset(offset);
                cx.notify();
            }
            "o" if !e.is_held && m.secondary(cx) && !m.shift && !m.alt => {
                // With several repositories, a shortcut never replaces them all.
                let several = self.paths().len() > 1;
                self.pick(
                    if several {
                        Folder::Another
                    } else {
                        Folder::Repository
                    },
                    cx,
                )
            }
            "enter"
                if !e.is_held
                    && self.plan.is_none()
                    && !m.modified()
                    && self.root.is_focused(w) =>
            {
                self.pick(Folder::Repository, cx)
            }
            _ => return,
        }
        w.prevent_default();
        cx.stop_propagation();
    }
}

fn row() -> Div {
    div().flex().flex_row().items_center().min_w_0().gap(px(8.))
}

fn column() -> Div {
    div().flex().flex_col().min_w_0().gap(px(10.))
}

fn text(id: impl Into<ElementId>, value: impl Into<String>) -> Div {
    div()
        .min_w_0()
        .child(Text::new(id.into(), value.into().into()))
}

/// A line to paste into Terminal.
fn code(id: impl Into<ElementId>, value: impl Into<String>) -> Div {
    note(id, value)
        .font_family("Geist Mono")
        .text_color(rgb(INK))
        .px(px(8.))
        .py(px(5.))
        .rounded(px(4.))
        .bg(rgb(0xefefe9))
}

fn note(id: impl Into<ElementId>, value: impl Into<String>) -> Div {
    text(id, value)
        .text_color(rgb(DIM))
        .text_size(px(13.))
        .line_height(px(19.))
}

fn heading(label: &'static str) -> Stateful<Div> {
    div()
        .id("welcome-heading")
        .role(Role::Heading)
        .aria_level(1)
        .aria_label(label)
        .text_size(px(24.))
        .line_height(px(31.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(label)
}

fn action(
    id: impl Into<ElementId>,
    title: &'static str,
    enabled: bool,
    primary: bool,
    click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let base = row()
        .id(id)
        .role(Role::Button)
        .aria_label(title)
        .h(px(35.))
        .px(px(12.))
        .rounded(px(5.))
        .justify_center()
        .flex_none()
        .font_weight(FontWeight::MEDIUM)
        .text_size(px(13.))
        .line_height(px(18.))
        .border_1()
        .border_color(rgb(RULE))
        .child(title);
    if !enabled {
        return base
            .bg(rgb(0xefefe9))
            .text_color(rgb(DIM))
            .aria_description("Unavailable");
    }
    base.focusable()
        .tab_stop(true)
        .cursor_pointer()
        .when(primary, |s| s.bg(rgb(YELLOW)).border_color(rgb(INK)))
        .focus_visible(|s| s.border_2().border_color(rgb(INK)))
        .hover(move |s| s.bg(rgb(if primary { 0xffe46e } else { 0xecebe4 })))
        .on_click(click)
}

fn rule() -> Div {
    div().h(px(1.)).w_full().flex_none().bg(rgb(RULE))
}

impl Welcome {
    /// What happened, what to do about it and a way to try the same again.
    fn guide(&self, problem: &Problem, cx: &Context<Self>) -> Stateful<Div> {
        let active = self.pending.is_none();
        let steps = problem.steps.iter().enumerate().map(|(index, step)| {
            row()
                .items_start()
                .child(note(("step-number", index), format!("{}.", index + 1)).flex_none())
                .child(note(("step", index), step).flex_1().text_color(rgb(INK)))
        });
        let mut buttons = row().flex_wrap();
        let mut body = column()
            .id("setup-problem")
            .role(Role::Group)
            .aria_label("Setup needs your help")
            .flex_none()
            .gap(px(8.))
            .p(px(12.))
            .rounded(px(6.))
            .border_1()
            .border_color(rgb(RED))
            .child(text("setup-error", &problem.message).text_color(rgb(RED)))
            .when_some(problem.repository.as_ref(), |s, path| {
                s.child(note("problem-path", path.display().to_string()).font_family("Geist Mono"))
            })
            .children(steps);
        if let Some(command) = &problem.command {
            body = body.child(code("problem-command", command));
            let command = command.clone();
            buttons = buttons.child(
                action(
                    "copy-command",
                    if self.copied == Some("copy-command") {
                        "Copied"
                    } else {
                        "Copy command"
                    },
                    active,
                    false,
                    cx.listener(move |p, _, _, cx| {
                        p.copy_command("copy-command", command.clone(), cx)
                    }),
                )
                .when(active, |s| self.copy.track(s)),
            );
        }
        if self.again.is_some() {
            buttons = buttons.child(
                action(
                    "check-again",
                    "Check again",
                    active,
                    true,
                    cx.listener(|p, _, _, cx| p.check_again(cx)),
                )
                .when(active, |s| self.again_target.track(s)),
            );
        }
        body.child(buttons)
    }

    fn repositories(&self, plan: &Plan, cx: &Context<Self>) -> Div {
        let active = self.pending.is_none();
        let editing = self.review.is_none();
        let count = plan.repositories.len();
        let several = count > 1;
        let title = if several {
            format!("Repositories · {count}")
        } else {
            "Repository".to_owned()
        };
        let each = plan.repositories.iter().enumerate().map(|(index, one)| {
            column()
                .gap(px(4.))
                .flex_none()
                .when(several, |s| {
                    s.child(
                        row()
                            .justify_between()
                            .child(
                                text(("name", index), &one.name)
                                    .flex_1()
                                    .font_weight(FontWeight::MEDIUM),
                            )
                            .when(editing, |s| {
                                s.child(
                                    action(
                                        ("remove", index),
                                        "Remove",
                                        active,
                                        false,
                                        cx.listener(move |p, _, _, cx| p.remove(index, cx)),
                                    )
                                    .aria_label(format!("Remove {}", one.name))
                                    .map(|s| {
                                        match self.rows.get(index) {
                                            Some(target) if active => target.track(s),
                                            _ => s,
                                        }
                                    }),
                                )
                            }),
                    )
                })
                .child(
                    note(("root-path", index), one.path.display().to_string())
                        .font_family("Geist Mono")
                        .text_color(rgb(INK)),
                )
                .child(note(
                    ("folders", index),
                    format!("Source folders · {}", one.folders.join(", ")),
                ))
        });
        column()
            .gap(px(8.))
            .flex_none()
            .child(
                row()
                    .flex_wrap()
                    .justify_between()
                    .child(text("repository", title).font_weight(FontWeight::SEMIBOLD))
                    .when(editing && !several, |s| {
                        s.child(
                            action(
                                "change",
                                "Change",
                                active,
                                false,
                                cx.listener(|p, _, _, cx| p.pick(Folder::Repository, cx)),
                            )
                            .aria_keyshortcuts("Meta+O")
                            .when(active, |s| self.change.track(s)),
                        )
                    }),
            )
            .children(each)
            .child(note(
                "author",
                format!("Git author · {} <{}>", plan.author_name, plan.author_email),
            ))
            .child(note(
                "source-limits",
                "✓ Ready for Studio. Work starts from the last commit. Models can read only source files in these folders. Uncommitted changes stay out, and so do build and config files such as package.json.",
            ))
            .when(editing && count < MAX_REPOSITORIES, |s| {
                s.child(
                    row().child(
                        action(
                            "add",
                            "Add repository",
                            active,
                            false,
                            cx.listener(|p, _, _, cx| p.pick(Folder::Another, cx)),
                        )
                        .when(several, |s| s.aria_keyshortcuts("Meta+O"))
                        .when(active, |s| self.add.track(s)),
                    ),
                )
            })
    }

    /// The version comes first, because a profile is only useful for a Codex
    /// that the host accepts.
    fn astra(&self, plan: &Plan, cx: &Context<Self>) -> Div {
        let active = self.pending.is_none();
        let ready = self.codex_ready();
        let requirement = if ready {
            format!(
                "✓ Codex CLI {CODEX_VERSION} confirmed. Studio checks it again for every attempt."
            )
        } else {
            format!(
                "Astra requires Codex CLI {CODEX_VERSION} exactly. Check version starts the program once with --version. It gets no account or settings of yours."
            )
        };
        let profile = "Use a private, locked Codex profile signed in with ChatGPT. Reserve it for Studio, separate from chat and MCP.";
        let chosen = ready && self.codex_profile.is_some();
        let (title, label) = match (ready, &plan.codex) {
            (true, _) if chosen => ("Remove Astra", "Remove Astra"),
            (true, _) => ("Choose profile", "Choose profile"),
            (false, Some(_)) => ("Check version", "Check version"),
            (false, None) => ("Look again", "Look for Codex again"),
        };
        let mut body = column()
            .gap(px(9.))
            .flex_none()
            .child(note("codex-requirement", &requirement).text_color(rgb(INK)))
            .child(note("profile-help", profile))
            .child(
                row()
                    .justify_between()
                    .flex_wrap()
                    .child(text(
                        "astra",
                        if plan.claude.is_some() {
                            "Astra · Optional"
                        } else {
                            "Astra · Codex"
                        },
                    ))
                    .child(
                        action(
                            "codex",
                            title,
                            active,
                            false,
                            cx.listener(|p, _, _, cx| {
                                if !p.is_free(cx) {
                                    return;
                                }
                                if !p.codex_ready() {
                                    p.check_codex(cx);
                                } else if p.codex_profile.take().is_some() {
                                    p.clear();
                                    cx.notify();
                                } else {
                                    p.pick(Folder::Codex, cx);
                                }
                            }),
                        )
                        .aria_label(label)
                        .when(!chosen, |s| {
                            s.aria_description(format!("{requirement} {profile}"))
                        })
                        .when(active, |s| self.codex.track(s)),
                    ),
            );
        body = body.child(match &plan.codex {
            Some(binary) => {
                note("codex-path", binary.display().to_string()).font_family("Geist Mono")
            }
            None => note("no-codex", "Codex CLI not found for Astra."),
        });
        if let Some(path) = &self.codex_profile {
            return body.child(note("profile", format!("Profile · {}", path.display())));
        }
        let Some(binary) = plan.codex.as_ref().filter(|_| ready) else {
            return body;
        };
        let command = setup::codex_profile_command(binary);
        body.child(note(
            "new-profile",
            "No profile yet? Run this in Terminal to make one and sign in. Then choose the folder codex-studio in your home folder.",
        ))
        .child(code("profile-command", &command))
        .child(
            row().child(
                action(
                    "copy-profile",
                    if self.copied == Some("copy-profile") {
                        "Copied"
                    } else {
                        "Copy command"
                    },
                    active,
                    false,
                    cx.listener(move |p, _, _, cx| {
                        p.copy_command("copy-profile", command.clone(), cx)
                    }),
                )
                .when(active, |s| self.copy_profile.track(s)),
            ),
        )
    }

    fn accounts(&self, plan: &Plan, cx: &Context<Self>) -> Div {
        let active = self.pending.is_none();
        let mut body = column()
            .gap(px(9.))
            .flex_none()
            .child(text("clients", "Coding models").font_weight(FontWeight::SEMIBOLD))
            .child(note(
                "conversation",
                if plan.claude.is_some() {
                    "Claude Code alone can do all the coding. ChatGPT Voice is optional and experimental. To try it, register Studio via MCP separately for the desktop app."
                } else {
                    "ChatGPT Voice is optional and experimental. To try it, register Studio via MCP separately for the desktop app."
                },
            ));
        if let Some(binary) = &plan.claude {
            body = body
                .child(
                    row()
                        .justify_between()
                        .flex_wrap()
                        .child(text("opus", "Claude Opus · Claude Max"))
                        .child(
                            action(
                                "claude",
                                if self.login.is_some() {
                                    "Remove Claude"
                                } else {
                                    "Use Claude Code"
                                },
                                active,
                                false,
                                cx.listener(|p, _, w, cx| p.toggle_login(w, cx)),
                            )
                            .when(active, |s| self.claude.track(s)),
                        ),
                )
                .child(note("claude-path", binary.display().to_string()).font_family("Geist Mono"))
                .child(note(
                    "claude-account",
                    "Needs Claude Max, signed in on this computer. Run claude auth status in Terminal to see the account.",
                ));
            if let Some(field) = &self.login {
                let named = self.claude_profile.is_some();
                let label = self.claude_profile.as_ref().map_or_else(
                    || "Default Claude Code profile".to_owned(),
                    |path| format!("Claude profile · {}", path.display()),
                );
                let folder = action(
                    "claude-profile",
                    if named {
                        "Use default"
                    } else {
                        "Choose folder"
                    },
                    active,
                    false,
                    cx.listener(|p, _, _, cx| {
                        if !p.is_free(cx) {
                            return;
                        }
                        if p.claude_profile.take().is_some() {
                            p.clear();
                            cx.notify();
                        } else {
                            p.pick(Folder::Claude, cx);
                        }
                    }),
                )
                .aria_label(if named {
                    "Use default Claude Code profile"
                } else {
                    "Choose Claude Code profile folder"
                })
                .when(active, |s| self.choose_claude.track(s));
                body = body.child(field.clone())
                    .child(row().justify_between().child(note("max-login", label).flex_1()).child(folder))
                    .when(!named && cx.platform_info().is_mac(), |s| {
                        s.child(note("choose-path", "For another login, choose its profile folder. Press ⇧⌘G in the picker to enter a path."))
                    });
            }
        } else {
            body = body
                .child(
                    row()
                        .justify_between()
                        .flex_wrap()
                        .child(text("no-claude", "Claude Code not found"))
                        .child(
                            action(
                                "look-claude",
                                "Look again",
                                active,
                                false,
                                cx.listener(|p, _, _, cx| {
                                    if p.is_free(cx) {
                                        let paths = p.paths();
                                        p.inspect(paths, cx);
                                    }
                                }),
                            )
                            .aria_label("Look for Claude Code again")
                            .when(active, |s| self.claude.track(s)),
                        ),
                )
                .child(note(
                    "claude-help",
                    "Install the native Claude Code, sign in with Claude Max, then look again. Setup looks in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin and /usr/bin. It skips scripts, programs that others can change and anything inside your repositories.",
                ));
        }
        body = body
            .child(rule())
            .when(plan.claude.is_some(), |s| {
                s.child(note(
                    "recommendation",
                    "We recommend Claude Opus for implementation and Astra for UI work.",
                ))
            })
            .child(self.astra(plan, cx));
        let guidance = match (self.login.is_some(), self.codex_profile.is_some()) {
            (true, true) => {
                "Choose one model for each task. Studio checks the login and model before sending your request."
            }
            (true, false) => "Only Opus is selected for implementation and UI work.",
            (false, true) => "Only Astra is selected for implementation and UI work.",
            (false, false) if plan.claude.is_none() && plan.codex.is_none() => {
                "Studio needs Claude Code or Codex to start work. You can keep drafting locally."
            }
            (false, false) if plan.claude.is_some() && plan.codex.is_some() => {
                "Unsure about Astra? Use Claude Code alone."
            }
            (false, false) if plan.codex.is_some() => {
                "Unsure about Astra? Go back to your draft without saving."
            }
            (false, false) => "Choose your signed-in Claude Max account to review access.",
        };
        body.child(note("availability", guidance))
    }

    fn consent(
        &self,
        id: &'static str,
        label: impl Into<gpui::SharedString>,
        checked: bool,
        target: &Target,
        toggle: fn(&mut Review),
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let active = self.pending.is_none();
        let label = label.into();
        row()
            .id(id)
            .debug_selector(move || id.into())
            .role(Role::CheckBox)
            .aria_label(label.clone())
            .aria_toggled(checked.into())
            .items_start()
            .px(px(7.))
            .py(px(6.))
            .rounded(px(5.))
            .flex_none()
            .border_1()
            .border_color(gpui::transparent_black())
            .when(active, |s| {
                target
                    .track(s)
                    .tab_stop(true)
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(0xefefe9)))
                    .focus_visible(|s| s.border_color(rgb(INK)))
                    .on_click(cx.listener(move |page, _, _, cx| {
                        if page.pending.is_none()
                            && let Some(grants) = page.review.as_mut()
                        {
                            toggle(grants);
                            cx.notify();
                        }
                    }))
            })
            .child(
                row()
                    .mt(px(1.))
                    .size(px(17.))
                    .flex_none()
                    .justify_center()
                    .rounded(px(4.))
                    .border_1()
                    .border_color(rgb(INK))
                    .when(checked, |s| {
                        s.bg(rgb(YELLOW))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("✓")
                    }),
            )
            .child(div().flex_1().min_w_0().child(label))
    }

    fn confirmations(&self, plan: &Plan, grants: &Review, cx: &Context<Self>) -> Div {
        let mut body = column().gap(px(6.)).flex_none().child(note(
            "model-scope",
            "The model proposes changes without running commands. Studio runs checks separately.",
        ));
        if let (Some(email), Some(binary)) = (&grants.login, &plan.claude) {
            let profile = grants.claude_profile.as_ref().map_or_else(
                || "Default Claude Code profile".to_owned(),
                |path| format!("Claude profile · {}", path.display()),
            );
            body = body
                .child(text("claude-route", "Implementation · Claude Opus · xhigh").font_weight(FontWeight::SEMIBOLD))
                .child(note("claude-log", format!("claude-opus-5-6 · {}\nPersonal Max · {email}\n{profile}", binary.display())))
                .child(self.consent("allow-claude",
                    "This is my signed-in Max account. My plan covers this use with extra usage off. No managed hooks, API key helpers or model overrides apply.",
                    grants.claude, &self.claude, |g| g.claude = !g.claude, cx));
        }
        if let (Some(path), Some(binary)) = (&grants.codex_profile, &plan.codex) {
            let role = if grants.login.is_some() {
                "Interface"
            } else {
                "Implementation"
            };
            body = body
                .child(text("codex-route", format!("{role} · Codex Astra · xhigh")).font_weight(FontWeight::SEMIBOLD))
                .child(note("codex-log", format!("gpt-6.3-astra · {}\nPersonal ChatGPT · {}", binary.display(), path.display())))
                .child(note("codex-version", format!(
                    "✓ Codex CLI {CODEX_VERSION} confirmed. Setup asks the program once more when you save."
                )))
                .child(self.consent("allow-codex",
                    "This is my ChatGPT login. My plan covers this use with extra usage off. Only Studio can use or change this profile. No chat, local tools, settings, MCP servers, hooks or automatic updates apply.",
                    grants.codex, &self.codex, |g| g.codex = !g.codex, cx));
            let help = if grants.login.is_some() {
                "Unsure? Go back and remove Astra to use Claude Code alone."
            } else if plan.claude.is_some() {
                "Unsure? Go back, remove Astra and choose Claude Code."
            } else {
                "Unsure? Go back to your draft without saving."
            };
            body = body.child(note("astra-back", help));
        }
        let provider = match (grants.login.is_some(), grants.codex_profile.is_some()) {
            (true, true) => Some("the selected provider, Anthropic or OpenAI,"),
            (true, false) => Some("Anthropic"),
            (false, true) => Some("OpenAI"),
            (false, false) => None,
        };
        let scope = match plan.repositories.len() {
            1 => "these folders".to_owned(),
            count => format!("the folders listed for all {count} repositories"),
        };
        let permission = provider.map_or_else(
            || "Choose a model to continue.".to_owned(),
            |provider| {
                format!(
                    "I allow Studio to send my request and committed source from {scope} to {provider} when I start work."
                )
            },
        );
        body.child(self.consent(
            "source-access",
            permission,
            grants.source,
            &self.source,
            |g| g.source = !g.source,
            cx,
        ))
        .child(note(
            "settings-target",
            format!(
                "Setup saves these choices once to {}. You’ll return to your draft before starting work.",
                self.home.join("settings.json").display()
            ),
        ))
        .child(note(
            "first-task",
            "Next, Studio checks each account and model without sending a prompt. Then ask for one small change and choose Start. Read the result under Changes. Studio’s own check looks only for leftover merge markers, so test a change before you rely on it. Your files stay as they are, and Studio creates no branch until you confirm it.",
        ))
    }

    fn contents(&self, cx: &Context<Self>) -> Div {
        let title = if self.plan.is_none() {
            "Choose a repository"
        } else if self.review.is_some() {
            "Review access"
        } else {
            "Set up this workspace"
        };
        let guide = self.problem.as_ref().filter(|_| self.is_guided());
        let body = column()
            .flex_none()
            .w_full()
            .max_w(px(650.))
            .gap(px(15.))
            .child(heading(title))
            .when_some(guide, |s, problem| s.child(self.guide(problem, cx)));
        let Some(plan) = &self.plan else {
            return body
                .child(note("checkout", "Choose the root folder of a local Git repository. Your draft stays in this window. You can add more repositories after the first one."))
                .child(note("works", "Works with an ordinary full checkout that has at least one commit, and with Git 2.32 or later."))
                .child(note("shared", format!(
                    "Studio uses only committed source files in these folders: {}",
                    FOLDERS.join(" ")
                )))
                .child(note("not-shared", "Models can’t read or change build and config files such as package.json."))
                .child(note("local-tests", "Test proposal is optional and only for Bun tests that need no packages, network or other programs. For any other project, skip it, create the branch and run your own tests there."))
                .child(note("not-yet", "Not supported yet: submodules, committed symbolic links, Git LFS and other content filters, sparse checkouts, partial clones and linked worktrees. If setup finds one, it names it, changes nothing and suggests a way around it where there is one."))
                .child(note("accounts-needed", format!(
                    "To start work, you also need Claude Code signed in with Claude Max, or Codex CLI {CODEX_VERSION} signed in with ChatGPT."
                )));
        };
        let body = body.child(self.repositories(plan, cx)).child(rule());
        if let Some(grants) = &self.review {
            body.child(self.confirmations(plan, grants, cx))
        } else {
            body.child(self.accounts(plan, cx))
        }
    }
}

impl Render for Welcome {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let repositories = self.plan.as_ref().map_or(0, |plan| plan.repositories.len());
        while self.rows.len() < repositories {
            let target = Target::new(&self.scroll, w, cx);
            self.rows.push(target);
        }
        let shell = column()
            .id("studio-welcome")
            .role(Role::Application)
            .aria_label("Smithers setup")
            .size_full()
            .gap_0()
            .overflow_hidden()
            .track_focus(&self.root)
            .font_family("Geist")
            .text_size(px(14.))
            .line_height(px(21.))
            .bg(rgb(PAPER))
            .text_color(rgb(INK))
            .on_key_down(cx.listener(Self::keys))
            .child(
                row()
                    .h(px(44.))
                    .w_full()
                    .flex_none()
                    .pl(px(if cfg!(target_os = "macos") { 82. } else { 16. }))
                    .border_b_1()
                    .border_color(rgb(RULE))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(img("mark.svg").size(px(23.)))
                    .child("Smithers")
                    .child(note("welcome", "Setup"))
                    .on_mouse_down(MouseButton::Left, |event, window, _| {
                        if event.click_count == 2 {
                            window.titlebar_double_click()
                        } else {
                            window.start_window_move()
                        }
                    }),
            )
            .child(
                column()
                    .id("setup-scroll")
                    .track_scroll(&self.scroll)
                    .overflow_y_scroll()
                    .min_h_0()
                    .flex_1()
                    .items_center()
                    .py(px(24.))
                    .px(px(20.))
                    .child(self.contents(cx)),
            );
        let mut footer = column().gap(px(8.)).w_full().max_w(px(650.)).flex_none();
        if let Some(problem) = self.problem.as_ref().filter(|_| !self.is_guided()) {
            footer = footer.child(text("setup-error", &problem.message).text_color(rgb(RED)));
        }
        if let Some(busy) = self.pending {
            let label = match busy {
                Pending::Choosing => "Waiting for folder selection…",
                Pending::Inspect(_) => "Reading repositories and looking for clients…",
                Pending::Codex(_) => "Asking Codex for its version…",
                Pending::Save => "Saving settings…",
                Pending::Returning => "Returning to your draft…",
            };
            footer = footer.child(row().justify_between().child(note("busy", label)).when(
                matches!(busy, Pending::Inspect(_) | Pending::Codex(_)),
                |s| {
                    s.child(action(
                        "cancel",
                        "Cancel",
                        true,
                        false,
                        cx.listener(|p, _, w, cx| p.back(w, cx)),
                    ))
                },
            ));
        } else {
            let mut nav = row().flex_wrap().justify_between().child(
                action(
                    "back",
                    if self.review.is_some() {
                        "Back"
                    } else {
                        "Back to draft"
                    },
                    true,
                    false,
                    cx.listener(|p, _, w, cx| p.back(w, cx)),
                )
                .aria_keyshortcuts("Escape"),
            );
            if let Some(grants) = self.review.as_ref() {
                let total = 1
                    + usize::from(grants.login.is_some())
                    + usize::from(grants.codex_profile.is_some());
                let checked = usize::from(grants.claude)
                    + usize::from(grants.codex)
                    + usize::from(grants.source);
                nav = nav
                    .child(note("approvals", format!("{checked} of {total} confirmed")))
                    .child(action(
                        "save",
                        "Save setup",
                        grants.allowed(),
                        true,
                        cx.listener(|p, _, _, cx| p.save(cx)),
                    ));
            } else if self.plan.is_none() {
                // Reachable only after an invalid path or a picker failure.
                nav = nav.child(
                    action(
                        "choose",
                        "Choose repository",
                        true,
                        true,
                        cx.listener(|p, _, _, cx| p.pick(Folder::Repository, cx)),
                    )
                    .aria_keyshortcuts(if cx.platform_info().is_mac() {
                        "Meta+O"
                    } else {
                        "Control+O"
                    }),
                );
            } else if self.login.is_some() || self.codex_profile.is_some() {
                nav = nav.child(action(
                    "review",
                    "Review access",
                    true,
                    true,
                    cx.listener(|p, _, w, cx| p.review(w, cx)),
                ));
            }
            footer = footer.child(nav);
        }
        shell.child(
            column()
                .flex_none()
                .items_center()
                .w_full()
                .px(px(20.))
                .py(px(13.))
                .border_t_1()
                .border_color(rgb(RULE))
                .child(footer),
        )
    }
}

#[cfg(test)]
#[path = "welcome_tests.rs"]
mod tests;
