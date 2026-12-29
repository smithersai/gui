//! Local Codex access for ChatGPT Voice. The desktop client owns the conversation.
//! Studio only issues and revokes a scoped grant on a person's explicit action.

use std::pin::Pin;
use std::time::{Duration, SystemTime};

use gpui::{ClipboardItem, Div, FontWeight, Role as Aria, Stateful, div, px, rgb};

use super::*;
use crate::controls::{
    DIM, EDGE, GOLD, GREEN, INK, RED, RULE, WASH, button, column, control, note, primary, row,
    terms, tip, words,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Target {
    pub repository: String,
    pub route: String,
    pub base: String,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Request {
    Status,
    Open(Target),
    Close,
}

pub struct Grant {
    pub target: Target,
    pub expires: SystemTime,
}

pub struct Status {
    /// One reviewed command for manual registration. Never execute it.
    pub connect: String,
    pub grant: Option<Grant>,
}

/// Resolve once without blocking GPUI. None means that access is unknown,
/// including when a change may have taken effect before a timeout.
pub type Reply = Pin<Box<dyn Future<Output = Option<Status>>>>;

pub trait Access {
    fn request(&self, request: Request) -> Reply;

    fn desktop(&self) -> Option<&dyn Desktop> {
        None
    }
}

/// Open the app alone, without passing a prompt, task or workspace.
pub trait Desktop {
    fn open(&self) -> Pin<Box<dyn Future<Output = bool>>>;
}

#[derive(Default)]
enum State {
    #[default]
    Idle,
    Pending(&'static str),
    Unknown,
    Known(Status),
}

#[derive(PartialEq, Eq)]
struct Choice {
    target: Target,
    route: Route,
}

#[derive(Default)]
pub(super) struct Panel {
    state: State,
    epoch: Option<String>,
    choice: Option<Choice>,
    copied: bool,
    opening: Option<gpui::Task<()>>,
    open_failed: bool,
    timer: Option<gpui::Task<()>>,
}

fn epoch(model: &Model) -> Option<&str> {
    if !model.is_live() || model.door() != Some(Door::Person) {
        return None;
    }
    Some(&model.resume()?.epoch)
}

impl Panel {
    pub(super) fn check_host(&mut self, model: &Model) {
        let changed = self.epoch.as_deref() != epoch(model);
        if changed {
            self.choice = None;
        }
        // The host ends access when the head moves or the route disappears.
        // Never put a green indicator on a replacement model under the same id.
        let stale = self.grant().is_some_and(|grant| {
            let target = &grant.target;
            model
                .repo(&target.repository)
                .is_none_or(|r| !r.ready || r.base != target.base)
                || model.route(&target.route).is_none_or(|r| {
                    !runnable(r)
                        || self
                            .choice
                            .as_ref()
                            .is_some_and(|choice| choice.target == *target && r != &choice.route)
                })
        });
        if (changed || stale) && matches!(self.state, State::Known(_)) {
            self.state = State::Unknown;
            self.copied = false;
            self.timer = None;
            self.reset_open();
        }
    }

    fn reset_open(&mut self) {
        self.opening = None;
        self.open_failed = false;
    }

    fn active(&self) -> bool {
        self.grant().is_some_and(|g| g.expires > SystemTime::now())
    }

    fn grant(&self) -> Option<&Grant> {
        match &self.state {
            State::Known(status) => status.grant.as_ref(),
            _ => None,
        }
    }
}

/// Wake at the next change of the displayed minute. This never contacts the host.
fn countdown(expires: SystemTime, now: SystemTime) -> Option<(u64, Duration)> {
    let left = expires.duration_since(now).ok().filter(|d| !d.is_zero())?;
    let full = (left - Duration::from_nanos(1)).as_secs() / 60;
    Some((full + 1, left - Duration::from_secs(full * 60)))
}

impl<P: Port> WorkingPage<P> {
    fn voice_choice(&self, model: &Model) -> Option<Choice> {
        epoch(model)?;
        let draft = &self.here.draft;
        if self.local_draft.is_some()
            || (self.key.is_some() && self.current(model).is_none_or(|task| !draft.bound_to(task)))
        {
            return None;
        }
        let (repository, base) = draft.target.as_ref()?;
        let repo = model.repo(repository)?;
        if !repo.ready || repo.base != *base {
            return None;
        }
        let route = draft.chosen(model)?;
        Some(Choice {
            target: Target {
                repository: repository.clone(),
                route: route.id.clone(),
                base: base.clone(),
            },
            route: route.clone(),
        })
    }

    /// Preserve the exact route terms and head shown on entry. A host update
    /// cannot silently retarget the button, even when there is only one choice.
    fn reviewed_target(&self, model: &Model) -> Option<&Target> {
        let choice = self.chatgpt.choice.as_ref()?;
        (self.chatgpt.epoch.as_deref() == epoch(model) && self.voice_choice(model)? == *choice)
            .then_some(&choice.target)
    }

    fn show_chatgpt(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.local_draft.is_some() || self.recording.is_some() || self.sheet.is_some() {
            return;
        }
        self.show(Some(Sheet::ChatGpt), w, cx);
        if matches!(self.sheet, Some(Sheet::ChatGpt)) {
            self.chatgpt.choice = self.voice_choice(self.port.borrow().model());
            self.voice_access(Request::Status, w, cx);
        }
    }

    fn voice_access(&mut self, request: Request, w: &Window, cx: &mut Cx<P>) {
        if !matches!(self.sheet, Some(Sheet::ChatGpt))
            || matches!(self.chatgpt.state, State::Pending(_))
            || !w.is_window_active()
            || !w.is_visible()
        {
            return;
        }
        let live = self.port.borrow();
        if live.model().door() == Some(Door::Frame) {
            return;
        }
        let Some(access) = live.chatgpt_voice() else {
            return;
        };
        let label = match &request {
            Request::Status => "Checking access…",
            Request::Open(target)
                if matches!(&self.chatgpt.state, State::Known(s) if s.grant.is_none())
                    && self.reviewed_target(live.model()) == Some(target) =>
            {
                "Allowing access…"
            }
            Request::Close
                if self.chatgpt.grant().is_some()
                    || matches!(self.chatgpt.state, State::Unknown) =>
            {
                "Disconnecting…"
            }
            _ => return,
        };
        self.chatgpt.epoch = epoch(live.model()).map(str::to_owned);
        self.chatgpt.state = State::Pending(label);
        self.chatgpt.timer = None;
        self.chatgpt.copied = false;
        self.chatgpt.reset_open();
        let changing = !matches!(request, Request::Status);
        let reply = access.request(request);
        cx.notify();
        cx.spawn(async move |page, cx| {
            let answer = reply.await;
            let _ = page.update(cx, |page, cx| {
                page.chatgpt.state = answer.map_or(State::Unknown, State::Known);
                page.chatgpt.check_host(page.port.borrow().model());
                if changing && matches!(page.sheet, Some(Sheet::ChatGpt)) {
                    // Bring the new access state into view on a short screen.
                    page.dialog.set_offset(Default::default());
                }
                if let Some(grant) = page.chatgpt.grant() {
                    let expires = grant.expires;
                    page.chatgpt.timer = Some(cx.spawn(async move |page, cx| {
                        while let Some((_, delay)) = countdown(expires, SystemTime::now()) {
                            cx.background_executor().timer(delay).await;
                            if page.update(cx, |_, cx| cx.notify()).is_err() {
                                break;
                            }
                        }
                    }));
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn chatgpt_button(
        &self,
        model: &Model,
        narrow: bool,
        cx: &Cx<P>,
    ) -> Option<Stateful<Div>> {
        if self.local_draft.is_some()
            || model.door() == Some(Door::Frame)
            || (epoch(model).is_none() && matches!(self.chatgpt.state, State::Idle))
        {
            return None;
        }
        self.port.borrow().chatgpt_voice()?;
        let enabled = self.recording.is_none() && !self.editor.marked(cx) && !self.files_marked(cx);
        let (color, hint) = match &self.chatgpt.state {
            _ if !enabled => (DIM, "Finish dictating or editing first."),
            State::Pending(label) => (DIM, *label),
            State::Unknown => (GOLD, "Check ChatGPT access or disconnect."),
            _ if self.chatgpt.active() => (GREEN, "Access active. Check time left or disconnect."),
            _ => (INK, "Set up voice chat in the ChatGPT desktop app."),
        };
        Some(
            button(
                "chatgpt-voice",
                "ChatGPT Voice",
                enabled,
                cx.listener(|page, _, w, cx| page.show_chatgpt(w, cx)),
            )
            .debug_selector(|| "chatgpt-voice".into())
            .flex_none()
            .px(px(if narrow { 5. } else { 9. }))
            .aria_description(hint)
            .tooltip(tip(hint))
            .text_color(rgb(color))
            .when(!narrow, |s| {
                s.flex_row_reverse().child(
                    row().gap(px(2.)).children(
                        [5., 11., 16., 9., 5.]
                            .map(|h| div().w(px(2.)).h(px(h)).rounded(px(1.)).bg(rgb(color))),
                    ),
                )
            })
            .when(color == GREEN || color == GOLD, |s| {
                s.child(div().size(px(6.)).rounded(px(3.)).bg(rgb(color)))
            }),
        )
    }

    fn open_chatgpt(&mut self, w: &Window, cx: &mut Cx<P>) {
        let live = self.port.borrow();
        self.chatgpt.check_host(live.model());
        if !matches!(self.sheet, Some(Sheet::ChatGpt))
            || !w.is_window_active()
            || !w.is_visible()
            || epoch(live.model()).is_none()
            || !self.chatgpt.active()
            || self.chatgpt.opening.is_some()
        {
            return;
        }
        let Some(desktop) = live.chatgpt_voice().and_then(Access::desktop) else {
            return;
        };
        let opened = desktop.open();
        self.chatgpt.open_failed = false;
        // Independent of the grant. Disconnect remains available throughout.
        self.chatgpt.opening = Some(cx.spawn(async move |page, cx| {
            let success = opened.await;
            let _ = page.update(cx, |page, cx| {
                page.chatgpt.opening = None;
                page.chatgpt.open_failed = !success;
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn registration(&self, cx: &Cx<P>) -> Div {
        let enabled = matches!(self.chatgpt.state, State::Known(_));
        section("One-time setup", None)
            .child(note(
                "In Terminal, check “codex mcp list” for smithers-studio. If it’s missing, review and run the copied command once. It can overwrite an existing entry.",
            ))
            .child(
                row().flex_wrap().child(
                    button(
                        "chatgpt-copy",
                        "Copy setup command",
                        enabled,
                        cx.listener(|page, _, _, cx| {
                            if let State::Known(status) = &page.chatgpt.state
                                && matches!(page.sheet, Some(Sheet::ChatGpt))
                            {
                                cx.write_to_clipboard(ClipboardItem::new_string(status.connect.clone()));
                                page.chatgpt.copied = true;
                                cx.notify();
                            }
                        }),
                    )
                    .debug_selector(|| "chatgpt-copy".into())
                    .border_color(rgb(EDGE)),
                )
                .when(self.chatgpt.copied, |s| s.child(status_line("chatgpt-copy-result", "Command copied", GREEN))),
            )
    }

    pub(super) fn chatgpt_sheet(&self, model: &Model, cx: &Cx<P>) -> Div {
        let grant = self.chatgpt.grant();
        let (status, color) = match &self.chatgpt.state {
            State::Idle => ("Check access".into(), DIM),
            State::Pending(label) => ((*label).to_owned(), DIM),
            State::Unknown => ("Access unknown".into(), RED),
            State::Known(_) => match grant {
                Some(g) => match countdown(g.expires, SystemTime::now()) {
                    Some((minutes, _)) => (format!("Access active · {minutes} min left"), GREEN),
                    None => ("Access expired · Refresh to check".into(), GOLD),
                },
                None => ("Access off".into(), DIM),
            },
        };
        let mut access = column().flex_none().gap(px(10.)).child(
            row()
                .flex_wrap()
                .justify_between()
                .child(status_line("chatgpt-status", &status, color))
                .child(button(
                    "chatgpt-refresh",
                    "Refresh",
                    !matches!(self.chatgpt.state, State::Pending(_)),
                    cx.listener(|page, _, w, cx| page.voice_access(Request::Status, w, cx)),
                )),
        );
        let target = self.reviewed_target(model);
        if matches!(self.chatgpt.state, State::Known(_))
            && let Some(target) = grant.map(|g| &g.target).or(target)
        {
            let repo = model.repo(&target.repository);
            let name = repo.map_or(&target.repository, |r| &r.name);
            let base: String = target.base.chars().take(10).collect();
            let route = model.route(&target.route);
            let branch = repo
                .filter(|repo| repo.base == target.base)
                .and_then(|repo| repo.branch.as_deref())
                .map(|branch| format!(" · {branch}"))
                .unwrap_or_default();
            access = access.child(
                column()
                    .gap(px(4.))
                    .rounded(px(6.))
                    .bg(rgb(WASH))
                    .p(px(12.))
                    .child(
                        div()
                            .font_weight(FontWeight::MEDIUM)
                            .child(words(format!("{name}{branch} · {base}"))),
                    )
                    .child(note(route.map_or_else(
                        || target.route.clone(),
                        |route| format!("{} · {}", route.name, terms(route)),
                    ))),
            );
        }
        access = access.child(words(
            "For up to one hour, local Codex tasks in ChatGPT can check status, start work, and follow up on or stop any matching task. Only you can approve a branch in Studio.",
        ));
        if matches!(self.chatgpt.state, State::Known(_)) {
            access = access.child(note("ChatGPT receives task status and branch names. Running tasks continue after you disconnect."));
        }
        if matches!(self.chatgpt.state, State::Unknown) {
            access = access.child(note("Studio couldn’t confirm access. Refresh to check, or disconnect to revoke any active grant.").text_color(rgb(RED)));
        }
        if grant.is_some() || matches!(self.chatgpt.state, State::Unknown) {
            access = access.child(
                row().justify_end().child(
                    button(
                        "chatgpt-disconnect",
                        "Disconnect",
                        true,
                        cx.listener(|page, _, w, cx| page.voice_access(Request::Close, w, cx)),
                    )
                    .debug_selector(|| "chatgpt-disconnect".into())
                    .text_color(rgb(RED))
                    .border_color(rgb(EDGE)),
                ),
            );
        } else if matches!(self.chatgpt.state, State::Known(_)) {
            if let Some(target) = target.cloned() {
                access = access.child(
                    row().child(primary(
                        control(
                            "chatgpt-allow",
                            "Allow for 1 hour",
                            true,
                            cx.listener(move |page, _, w, cx| {
                                page.voice_access(Request::Open(target.clone()), w, cx);
                            }),
                        )
                        .debug_selector(|| "chatgpt-allow".into()),
                        true,
                    )),
                );
            } else {
                access = access.child(
                    note("Choose a current repository and model in New work, then reopen ChatGPT Voice.")
                        .text_color(rgb(GOLD)),
                );
            }
        }
        let available = self.chatgpt.active()
            && epoch(model).is_some()
            && self
                .port
                .borrow()
                .chatgpt_voice()
                .and_then(Access::desktop)
                .is_some();
        let open = available.then(|| {
            let ready = self.chatgpt.opening.is_none();
            button(
                "open-chatgpt",
                if ready { "Open ChatGPT" } else { "Opening…" },
                ready,
                cx.listener(|page, _, w, cx| page.open_chatgpt(w, cx)),
            )
            .debug_selector(|| "open-chatgpt".into())
            .border_color(rgb(EDGE))
            .aria_description("Opens the desktop app. Start a voice chat there.")
        });
        let next = section("Talk in ChatGPT", open)
            .when(available && self.chatgpt.open_failed, |s| {
                s.child(status_line(
                    "chatgpt-open-error",
                    "Couldn’t open ChatGPT. Open it from Applications.",
                    RED,
                ))
            })
            .child(words(
                "Open a new local Codex task in the ChatGPT desktop app and start a voice chat. ChatGPT handles the microphone and audio. F8 is for dictation in Studio.",
            ))
            .child(note("Try “Use Smithers Studio to check my work.” If the tools are missing, restart ChatGPT."));
        let setup = self.registration(cx);
        let body = column().gap(px(18.)).flex_none();
        if grant.is_some() || matches!(self.chatgpt.state, State::Unknown) {
            body.child(access).child(next).child(setup)
        } else {
            body.child(setup).child(access).child(next)
        }
    }
}

fn section(title: &'static str, action: Option<Stateful<Div>>) -> Div {
    column()
        .flex_none()
        .border_t_1()
        .border_color(rgb(RULE))
        .pt(px(14.))
        .child(
            row()
                .flex_wrap()
                .justify_between()
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .text_size(px(16.))
                        .child(words(title)),
                )
                .children(action),
        )
}

fn status_line(id: &'static str, text: &str, color: u32) -> Stateful<Div> {
    row()
        .id(id)
        .role(Aria::Status)
        .aria_label(text.to_owned())
        .text_color(rgb(color))
        .font_weight(FontWeight::MEDIUM)
        .child(div().size(px(7.)).rounded(px(4.)).bg(rgb(color)))
        .child(text.to_owned())
}

#[cfg(all(test, unix))]
#[path = "chatgpt_tests.rs"]
mod tests;
