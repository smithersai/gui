// The first page of a Studio window. Inspect and create run on the background
// executor. The window keeps the same native frame when the editor takes over.
use std::{cell::RefCell, path::PathBuf, rc::Rc};

use async_channel::{Receiver, Sender};
use gpui::{
    App, ClickEvent, Context, Div, Entity, FocusHandle, Focusable, FontWeight, KeyDownEvent,
    MouseButton, PathPromptOptions, Role, ScrollAnchor, ScrollHandle, Stateful, Task, Text, Window,
    WindowHandle, div, img, prelude::*, px, rgb,
};
use studio_app::{
    Live, Message, run_draft_window, run_window,
    setup::{self, Choices, Plan},
};
use studio_composer::{Buffer, Composer, ComposerEvent, Mode};
use studio_ui::{WorkingPage, window};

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
    let (enter, entered) = async_channel::bounded(1);
    let first = cx.open_window(window::options(cx), move |w, cx| {
        cx.new(|cx| Welcome::new(home, enter, w, cx))
    });
    cx.spawn(async move |cx| {
        let first = first.await?;
        // Closing the window before choosing a repository drops the sender.
        let Ok(entry) = entered.recv().await else {
            return Ok(());
        };
        first.update(cx, |welcome, w, cx| {
            w.replace_root(cx, |w, cx| {
                let page = WorkingPage::new(port.clone(), w, cx);
                if entry == Entry::Draft {
                    let home = welcome.home.clone();
                    page.with_local_setup(move |w, cx| reopen(home.clone(), w, cx))
                } else {
                    page
                }
            });
        })?;
        let page = WindowHandle::new(first.window_id());
        cx.update(|cx| {
            let window = Task::ready(Ok(page));
            match entry {
                Entry::Draft => run_draft_window(cx, port, inbox, window),
                Entry::Configured => run_window(cx, port, inbox, window),
            }
        })
        .await
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Entry {
    Draft,
    Configured,
}

// The draft page remains the window root and delivery target. This child
// only owns the current setup session and returns one result to its parent.
fn reopen(home: PathBuf, w: &mut Window, cx: &mut Context<WorkingPage<Live>>) -> gpui::AnyView {
    let (send, receive) = async_channel::bounded(1);
    cx.spawn_in(w, async move |editor, cx| {
        if let Ok(entry) = receive.recv().await {
            let _ = editor.update_in(cx, |page, w, cx| {
                page.finish_setup(entry == Entry::Configured, w, cx);
            });
        }
    })
    .detach();
    cx.new(|cx| {
        let mut welcome = Welcome::new(home, send, w, cx);
        welcome.from_draft = true;
        welcome
    })
    .into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Folder {
    Repository,
    Claude,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pending {
    Choosing,
    Inspect(u64),
    Save,
    Enter,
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
                reveal.scroll_to(w, cx);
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
    enter: Sender<Entry>,
    from_draft: bool,
    root: FocusHandle,
    scroll: ScrollHandle,
    change: Target,
    claude: Target,
    choose_claude: Target,
    codex: Target,
    source: Target,
    plan: Option<Plan>,
    login: Option<Entity<Composer>>,
    claude_profile: Option<PathBuf>,
    codex_profile: Option<PathBuf>,
    review: Option<Review>,
    pending: Option<Pending>,
    sequence: u64,
    error: Option<String>,
}

impl Welcome {
    fn new(home: PathBuf, enter: Sender<Entry>, w: &mut Window, cx: &mut Context<Self>) -> Self {
        let root = cx.focus_handle();
        w.focus(&root, cx);
        cx.on_focus_lost(w, |page, w, cx| w.focus(&page.root, cx))
            .detach();
        let scroll = ScrollHandle::new();
        Self {
            home,
            enter,
            from_draft: false,
            root,
            change: Target::new(&scroll, w, cx),
            claude: Target::new(&scroll, w, cx),
            choose_claude: Target::new(&scroll, w, cx),
            codex: Target::new(&scroll, w, cx),
            source: Target::new(&scroll, w, cx),
            scroll,
            plan: None,
            login: None,
            claude_profile: None,
            codex_profile: None,
            review: None,
            pending: None,
            sequence: 0,
            error: None,
        }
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
        if self.pending.is_some() || self.review.is_some() || self.composing(cx) {
            return;
        }
        // Only the explicit native selection becomes a profile. Never enumerate
        // accounts or try to infer the login from files in the folder.
        match what {
            Folder::Claude if self.login.is_none() => return,
            Folder::Codex if self.plan.as_ref().is_none_or(|p| p.codex.is_none()) => return,
            _ => {}
        }
        self.pending = Some(Pending::Choosing);
        self.error = None;
        cx.notify();
        let selection = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(
                match what {
                    Folder::Repository => "Choose repository",
                    Folder::Claude => "Use Claude Code profile",
                    Folder::Codex => "Use Codex profile",
                }
                .into(),
            ),
        });
        cx.spawn(async move |this, cx| {
            let result = selection.await;
            let _ = this.update_in(cx, |page, _, cx| {
                page.pending = None;
                match result {
                    Ok(Ok(Some(paths))) if paths.len() == 1 => {
                        let path = paths.into_iter().next().expect("one selected folder");
                        match what {
                            Folder::Repository => page.inspect(path, cx),
                            Folder::Claude => page.claude_profile = Some(path),
                            Folder::Codex => page.codex_profile = Some(path),
                        }
                    }
                    Ok(Ok(None)) => {}
                    _ => page.error = Some("Could not open the folder picker. Try again.".into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn inspect(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        self.sequence += 1;
        let id = self.sequence;
        self.pending = Some(Pending::Inspect(id));
        self.error = None;
        cx.notify();
        let work = cx.background_spawn(async move { setup::inspect(&path) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update_in(cx, |page, w, cx| {
                if page.pending != Some(Pending::Inspect(id)) {
                    return;
                }
                page.pending = None;
                match result {
                    Ok(plan) => {
                        page.plan = Some(plan);
                        page.login = None;
                        page.claude_profile = None;
                        page.codex_profile = None;
                        page.review = None;
                        page.reset_focus(w, cx);
                    }
                    Err(message) => page.error = Some(message),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn toggle_login(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.pending.is_some() || self.review.is_some() || self.composing(cx) {
            return;
        }
        self.error = None;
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
                    ComposerEvent::Changed(_) => page.error = None,
                    ComposerEvent::Rejected(error) => page.error = Some(error.to_string()),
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
        let login = self.login.as_ref().map(|input| input.read(cx).text());
        match Review::new(
            login,
            self.claude_profile.clone(),
            self.codex_profile.clone(),
        ) {
            Ok(grants) => {
                self.error = None;
                self.review = Some(grants);
                self.reset_focus(w, cx);
            }
            Err(message) => {
                self.error = Some(message.into());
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
        self.pending = Some(Pending::Save);
        self.error = None;
        cx.notify();
        let home = self.home.clone();
        let plan = plan.clone();
        let work = cx.background_spawn(async move { setup::create(&home, &plan, &choices) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update_in(cx, |page, w, cx| {
                match result {
                    Ok(()) => page.enter(Entry::Configured),
                    Err(message) => {
                        // A stale plan must be inspected and confirmed again.
                        page.pending = None;
                        page.review = None;
                        page.error = Some(message);
                        page.reset_focus(w, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn enter(&mut self, entry: Entry) {
        self.pending = Some(Pending::Enter);
        let _ = self.enter.try_send(entry);
    }

    fn back(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.composing(cx) {
            return;
        }
        match self.pending {
            Some(Pending::Inspect(_)) => self.pending = None,
            Some(_) => return,
            None if self.from_draft && self.plan.is_none() => {
                self.enter(Entry::Draft);
                return;
            }
            None if self.review.take().is_some() => {}
            None => {
                self.plan = None;
                self.claude_profile = None;
                self.codex_profile = None;
                self.login = None;
            }
        }
        self.error = None;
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
                self.pick(Folder::Repository, cx)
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

fn text(id: &'static str, value: impl Into<String>) -> Div {
    div()
        .min_w_0()
        .child(Text::new(id.into(), value.into().into()))
}

fn note(id: &'static str, value: impl Into<String>) -> Div {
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
    id: &'static str,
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

/// Static artwork. The microphone is never opened during setup.
fn welcome_mark(compact: bool) -> Div {
    let wave = |reverse: bool| {
        let height = [
            5., 11., 6., 20., 32., 16., 9., 28., 46., 34., 15., 8., 13., 26., 43., 56., 30., 18.,
            9., 14., 7.,
        ];
        let count = if compact { 13 } else { height.len() };
        row()
            .gap(px(if compact { 4. } else { 5. }))
            .children((0..count).map(|index| {
                let i = if reverse { count - index - 1 } else { index };
                let h = height[height.len() - count + i];
                let color = if h >= 40. {
                    0xe5ae0c
                } else if i < 3 {
                    0xbcbdb4
                } else {
                    INK
                };
                div()
                    .w(px(3.))
                    .h(px(h * if compact { 0.73 } else { 1. }))
                    .rounded(px(2.))
                    .bg(rgb(color))
            }))
    };
    row()
        .gap(px(if compact { 16. } else { 23. }))
        .child(wave(false))
        .child(img("mark.svg").size(px(if compact { 60. } else { 76. })))
        .child(wave(true))
}

fn rule() -> Div {
    div().h(px(1.)).w_full().flex_none().bg(rgb(RULE))
}

impl Welcome {
    fn repository(&self, plan: &Plan, cx: &Context<Self>) -> Div {
        column()
            .gap(px(6.))
            .flex_none()
            .child(
                row()
                    .flex_wrap()
                    .justify_between()
                    .child(text("repository", "Repository").font_weight(FontWeight::SEMIBOLD))
                    .when(self.review.is_none(), |s| {
                        s.child(
                            action(
                                "change",
                                "Change",
                                self.pending.is_none(),
                                false,
                                cx.listener(|p, _, _, cx| p.pick(Folder::Repository, cx)),
                            )
                            .aria_keyshortcuts("Meta+O")
                            .when(self.pending.is_none(), |s| self.change.track(s)),
                        )
                    }),
            )
            .child(
                note("root-path", plan.repository.display().to_string())
                    .font_family("Geist Mono")
                    .text_color(rgb(INK)),
            )
            .child(note(
                "folders",
                format!("Source folders · {}", plan.folders.join(", ")),
            ))
            .child(note(
                "author",
                format!("Git author · {} <{}>", plan.author_name, plan.author_email),
            ))
    }

    fn accounts(&self, plan: &Plan, cx: &Context<Self>) -> Div {
        let active = self.pending.is_none();
        let mut body = column()
            .gap(px(9.))
            .flex_none()
            .child(text("clients", "Models").font_weight(FontWeight::SEMIBOLD));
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
                                    "Remove"
                                } else {
                                    "Add account"
                                },
                                active,
                                false,
                                cx.listener(|p, _, w, cx| p.toggle_login(w, cx)),
                            )
                            .when(active, |s| self.claude.track(s)),
                        ),
                )
                .child(note("claude-path", binary.display().to_string()).font_family("Geist Mono"));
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
                        if p.pending.is_some() || p.review.is_some() || p.composing(cx) {
                            return;
                        }
                        if p.claude_profile.take().is_some() {
                            p.error = None;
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
            body = body.child(note("no-claude", "Claude Code not found"));
        }
        if let Some(binary) = &plan.codex {
            body = body
                .child(
                    row()
                        .justify_between()
                        .flex_wrap()
                        .child(text("astra", "Astra · Codex with ChatGPT"))
                        .child(
                            action(
                                "codex",
                                if self.codex_profile.is_some() {
                                    "Remove profile"
                                } else {
                                    "Choose profile"
                                },
                                active,
                                false,
                                cx.listener(|p, _, _, cx| {
                                    if p.codex_profile.take().is_none() {
                                        p.pick(Folder::Codex, cx);
                                    } else {
                                        p.error = None;
                                        cx.notify();
                                    }
                                }),
                            )
                            .when(active, |s| self.codex.track(s)),
                        ),
                )
                .child(note("codex-path", binary.display().to_string()).font_family("Geist Mono"));
            if let Some(path) = &self.codex_profile {
                body = body.child(note("profile", format!("Profile · {}", path.display())));
            } else {
                body = body.child(note(
                    "profile-help",
                    "Choose a private, locked ChatGPT profile used only by Studio.",
                ));
            }
        } else {
            body = body.child(note("no-codex", "Codex not found"));
        }
        if self.login.is_none() && self.codex_profile.is_none() {
            body = body.child(note("local", "Choose at least one signed-in client to save this workspace. Skip setup to draft without a model."));
        } else {
            body = body.child(note(
                "availability",
                "Studio checks the login and model before sending a request.",
            ));
        }
        body
    }

    fn consent(
        &self,
        id: &'static str,
        label: &'static str,
        checked: bool,
        target: &Target,
        toggle: fn(&mut Review),
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let active = self.pending.is_none();
        row()
            .id(id)
            .role(Role::CheckBox)
            .aria_label(label)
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
        let mut body = column().gap(px(6.)).flex_none();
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
                .child(self.consent("allow-codex",
                    "This is my ChatGPT login. My plan covers this use with extra usage off. Only Studio can change this profile. No local tools, settings, MCP servers, hooks or automatic updates apply.",
                    grants.codex, &self.codex, |g| g.codex = !g.codex, cx));
        }
        let permission = match (grants.login.is_some(), grants.codex_profile.is_some()) {
            (true, true) => {
                "I allow Studio to send my request and committed source from these folders to the selected provider, Anthropic or OpenAI, when I start work."
            }
            (true, false) => {
                "I allow Studio to send my request and committed source from these folders to Anthropic when I start work."
            }
            (false, true) => {
                "I allow Studio to send my request and committed source from these folders to OpenAI when I start work."
            }
            (false, false) => "Choose a model to continue.",
        };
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
                "Save settings to {}",
                self.home.join("settings.json").display()
            ),
        ))
    }

    fn contents(&self, compact: bool, cx: &Context<Self>) -> Div {
        let idle = self.pending.is_none();
        let mut body = column().flex_none().w_full().max_w(px(650.)).gap(px(15.));
        if let Some(plan) = &self.plan {
            let title = if self.review.is_some() {
                "Review access"
            } else {
                "Set up this workspace"
            };
            body = body
                .child(heading(title))
                .child(self.repository(plan, cx))
                .child(rule());
            if let Some(grants) = &self.review {
                body = body.child(self.confirmations(plan, grants, cx));
            } else {
                body = body.child(self.accounts(plan, cx));
            }
        } else {
            let mac = cx.platform_info().is_mac();
            let choose = action(
                "choose",
                "Choose repository",
                idle,
                true,
                cx.listener(|p, _, _, cx| p.pick(Folder::Repository, cx)),
            )
            .h(px(39.))
            .aria_keyshortcuts(if mac { "Meta+O" } else { "Control+O" })
            .child(
                div()
                    .text_size(px(12.))
                    .child(if mac { "⌘O" } else { "Ctrl+O" }),
            );
            let draft = action(
                "skip",
                if self.from_draft {
                    "Back to draft"
                } else {
                    "Open a draft"
                },
                idle,
                false,
                cx.listener(|p, _, _, cx| {
                    if p.pending.is_none() {
                        p.enter(Entry::Draft);
                    }
                    cx.notify();
                }),
            )
            .h(px(39.))
            .aria_description(if self.from_draft {
                "Return to your draft without saving settings."
            } else {
                "Skip setup and draft without a model."
            })
            .when(self.from_draft, |s| s.aria_keyshortcuts("Escape"));
            body = body
                .max_w(px(568.))
                .items_center()
                .text_center()
                .gap(px(11.))
                .child(welcome_mark(compact))
                .child(
                    heading("Welcome to Smithers")
                        .mt(px(if compact { 8. } else { 13. }))
                        .text_size(px(if compact { 26. } else { 32. }))
                        .line_height(px(if compact { 34. } else { 41. })),
                )
                .child(
                    text(
                        "intro",
                        "Choose a local Git repository, then speak or type a request.",
                    )
                    .text_size(px(16.))
                    .line_height(px(23.)),
                )
                .child(
                    row()
                        .mt(px(10.))
                        .gap(px(10.))
                        .justify_center()
                        .flex_wrap()
                        .child(choose)
                        .child(draft),
                )
                .child(note(
                    "first-access",
                    "Review source access before saving. Dictation needs separate permission.",
                ))
                .when_some(self.error.as_ref(), |s, message| {
                    s.child(text("setup-error", message).text_color(rgb(RED)))
                });
        }
        body
    }
}

impl Render for Welcome {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ready = self.pending.is_none();
        let first = self.plan.is_none();
        let height = f32::from(w.viewport_size().height);
        let compact = w.viewport_size().width < px(596.);
        let top = if first {
            (height * 0.44 - 150.).max(24.)
        } else {
            24.
        };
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
                    .when(!first, |s| {
                        s.border_b_1()
                            .border_color(rgb(RULE))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(img("mark.svg").size(px(23.)))
                            .child("Smithers")
                            .child(note("welcome", "Setup"))
                    })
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
                    .pt(px(top))
                    .pb(px(24.))
                    .px(px(20.))
                    .child(self.contents(compact, cx)),
            );
        let mut footer = column().gap(px(8.)).w_full().max_w(px(650.)).flex_none();
        if !first && let Some(error) = &self.error {
            footer = footer.child(text("setup-error", error).text_color(rgb(RED)));
        }
        if let Some(busy) = self.pending {
            let label = match busy {
                Pending::Choosing => "Waiting for folder selection…",
                Pending::Inspect(_) => "Reading repository…",
                Pending::Save => "Saving settings…",
                Pending::Enter => "Opening Studio…",
            };
            footer = footer.child(row().justify_between().child(note("busy", label)).when(
                matches!(busy, Pending::Inspect(_)),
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
        } else if !first {
            let mut nav = row().flex_wrap().justify_between().child(
                action(
                    "back",
                    "Back",
                    ready,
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
                        "Save and open",
                        grants.allowed(),
                        true,
                        cx.listener(|p, _, _, cx| p.save(cx)),
                    ));
            } else if self.login.is_none() && self.codex_profile.is_none() {
                nav = nav.child(action(
                    "skip",
                    if self.from_draft {
                        "Back to draft"
                    } else {
                        "Skip setup"
                    },
                    ready,
                    false,
                    cx.listener(|p, _, _, cx| {
                        if p.pending.is_none() {
                            p.enter(Entry::Draft);
                        }
                        cx.notify();
                    }),
                ));
            } else {
                nav = nav.child(action(
                    "review",
                    "Review access",
                    ready,
                    true,
                    cx.listener(|p, _, w, cx| p.review(w, cx)),
                ));
            }
            footer = footer.child(nav);
        }
        shell.when(!first || !ready, |s| {
            s.child(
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
        })
    }
}

#[cfg(test)]
#[path = "welcome_tests.rs"]
mod tests;
