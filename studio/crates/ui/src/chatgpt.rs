//! Local Codex access for ChatGPT Voice. The desktop client owns the conversation.
//! Studio changes access or shares a Cloud result only on a person's explicit action.

use std::pin::Pin;
use std::time::{Duration, SystemTime};

use gpui::{ClipboardItem, Div, FontWeight, Role as Aria, Stateful, div, px, rgb};

use super::*;
use crate::controls::{
    DIM, EDGE, GOLD, GREEN, INK, RED, RULE, WASH, button, column, control, hit, note, primary,
    role, row, terms, tip, words,
};

/// Shown beside every Allow button and read out with it, before anything is granted.
const ENDS: &str = "Access ends when the time is up or you disconnect. Closing the chat or quitting Studio doesn’t end it.";
/// Studio cannot tell when a conversation is over, so active access always says this.
const STAYS: &str =
    "Closing the chat or quitting Studio doesn’t end access. Disconnect when you’re done.";
const EXPIRED: &str = "The time you allowed is over. Running tasks continue. To talk again, allow access and start a new chat.";
const ENDED: &str =
    "Disconnected. Running tasks continue. To talk again, allow access and start a new chat.";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Target {
    pub repository: String,
    pub route: String,
    pub base: String,
    /// The revision is checked once on open. Follow-ups stay on this task.
    pub focus: Option<Subject>,
}

/// How long a person allows access. The host keeps the time, even while Studio is closed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Life {
    Quarter,
    Half,
    /// The only one that a host from before the choice offers.
    Hour,
}

impl Life {
    const ALL: [Self; 3] = [Self::Quarter, Self::Half, Self::Hour];

    pub const fn minutes(self) -> u64 {
        match self {
            Self::Quarter => 15,
            Self::Half => 30,
            Self::Hour => 60,
        }
    }

    const fn label(self) -> &'static str {
        match self {
            Self::Quarter => "15 min",
            Self::Half => "30 min",
            Self::Hour => "1 hour",
        }
    }

    const fn button(self) -> &'static str {
        match self {
            Self::Quarter => "chatgpt-allow",
            Self::Half => "chatgpt-allow-30",
            Self::Hour => "chatgpt-allow-60",
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum Request {
    Status,
    Open(Target, Life),
    Close,
}

pub struct Grant {
    pub target: Target,
    pub expires: SystemTime,
    /// Snapshot of successful task status checks during this grant only.
    /// Opening a grant and reading an older host both return None.
    pub status_checked: Option<bool>,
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

    fn cloud(&self) -> Option<&dyn Cloud> {
        None
    }
}

/// The host's saved exit code and a private ticket bound to this specific grant.
#[derive(Clone)]
pub struct CloudPreview {
    pub code: u8,
    pub ticket: String,
}

/// Neither operation can run a check or change access.
pub trait Cloud {
    /// Match the receipt to the local record without sharing anything.
    fn preview(
        &self,
        subject: Subject,
        expires: SystemTime,
        confirmation: String,
    ) -> Pin<Box<dyn Future<Output = Option<CloudPreview>>>>;

    /// True only if the host confirmed sharing under the same grant as preview.
    fn share(
        &self,
        subject: Subject,
        expires: SystemTime,
        confirmation: String,
        ticket: String,
    ) -> Pin<Box<dyn Future<Output = bool>>>;
}

/// On an explicit click, open a new local ChatGPT chat with only the fixed,
/// unsent status draft. Never pass task or workspace data, send or start Voice.
/// Success only means the system accepted the request to open the app.
pub trait Desktop {
    fn open(&self) -> Pin<Box<dyn Future<Output = bool>>>;
}

fn cloud_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Accept one small JSON result from cloud-check --send or --status. Only the
/// confirmation survives parsing. Even the exit code must come from the host.
fn cloud_confirmation(item: &ClipboardItem) -> Option<String> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Exit<'a> {
        status: &'a str,
        code: u8,
        confirmation: &'a str,
        #[serde(rename = "source")]
        _source: Option<&'a str>,
        #[serde(rename = "guidance")]
        _guidance: Option<&'a str>,
        #[serde(rename = "historical")]
        _historical: Option<bool>,
    }

    let [gpui::ClipboardEntry::String(entry)] = item.entries() else {
        return None;
    };
    let text = &entry.text;
    if text.len() > 4096 || !text.trim_start().starts_with('{') {
        return None;
    }
    let exit: Exit = serde_json::from_str(text).ok()?;
    let id = exit.confirmation;
    (exit.status == "exited" && exit.code <= 123 && cloud_id(id)).then(|| id.to_owned())
}

#[derive(Clone, PartialEq, Eq)]
struct CloudScope {
    subject: Subject,
    candidate: studio_model::Candidate,
    expires: SystemTime,
}

enum CloudState {
    Invalid,
    Checking(String),
    Unavailable,
    Preview(String, CloudPreview),
    Sharing,
    Shared,
    Unconfirmed,
}

struct CloudResult {
    scope: CloudScope,
    state: CloudState,
    _watch: gpui::Subscription,
}

#[derive(Default)]
enum State {
    #[default]
    Idle,
    AwaitingForeground,
    Pending(&'static str),
    Unknown,
    Known(Status),
}

#[derive(PartialEq, Eq)]
struct Choice {
    repository: String,
    base: String,
    focus: Option<Subject>,
    // Keep the binding even when the model is unavailable or still to be chosen.
    route: Option<Route>,
    // Creating a branch can change permissions without changing the revision.
    applied: bool,
}

impl Choice {
    fn needs_model(&self) -> bool {
        self.focus.is_none() && !self.route.as_ref().is_some_and(runnable)
    }

    fn target(&self) -> Option<Target> {
        let route = self.route.as_ref().filter(|r| runnable(r))?;
        Some(Target {
            repository: self.repository.clone(),
            base: self.base.clone(),
            focus: self.focus.clone(),
            route: route.id.clone(),
        })
    }
}

// Dropping the reply does not stop the native command. Keep the slot until it
// finishes, even if the person disconnects or opens the sheet again.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Inspection {
    Initial,
    Refresh,
    Composer,
    Discard,
    Reopen,
}

#[derive(Default)]
pub(super) struct Panel {
    state: State,
    epoch: Option<String>,
    choice: Option<Choice>,
    offered: Vec<Route>,
    grant_route: Option<Route>,
    grant_inspected: bool,
    inspection: Option<Inspection>,
    /// A foreground return can race both a Disconnect and the read it superseded.
    recheck_composer: bool,
    access_sequence: u64,
    /// The host confirmed a Disconnect, and nothing else was asked since.
    ended: bool,
    /// The time of the last request to allow access, if nothing confirmed it.
    unconfirmed: Option<Life>,
    copied: bool,
    opening: Option<gpui::Task<()>>,
    open_failed: bool,
    timer: Option<gpui::Task<()>>,
    cloud: Option<CloudResult>,
    paste_sequence: u64,
}

fn epoch(model: &Model) -> Option<&str> {
    if !model.is_live() || model.door() != Some(Door::Person) {
        return None;
    }
    Some(&model.resume()?.epoch)
}

fn ready_models(model: &Model) -> impl Iterator<Item = &Route> {
    model.routes().iter().filter(|route| runnable(route))
}

impl Panel {
    fn capture_offer(&mut self, model: &Model) {
        self.offered = if self.choice.as_ref().is_some_and(Choice::needs_model) {
            ready_models(model).cloned().collect()
        } else {
            Vec::new()
        };
    }

    fn stale_grant(&self, model: &Model) -> bool {
        // The host ends access when the head moves or the route disappears.
        // Never put a green indicator on a replacement model under the same id.
        self.grant().is_some_and(|grant| {
            let target = &grant.target;
            self.epoch.is_none()
                || model
                    .repo(&target.repository)
                    .is_none_or(|r| !r.ready || r.base != target.base)
                || model.route(&target.route).is_none_or(|r| {
                    !runnable(r)
                        || self.grant_route.as_ref().is_some_and(|seen| seen != r)
                        || self
                            .choice
                            .as_ref()
                            .and_then(|choice| choice.route.as_ref())
                            .is_some_and(|seen| seen.id == r.id && r != seen)
                        || target.focus.as_ref().is_some_and(|focus| {
                            model.task(&focus.task).is_none_or(|task| {
                                task.plan.repo != target.repository
                                    || task.plan.base != target.base
                                    || task.plan.route.id != r.id
                                    || task.plan.route.provider != r.provider
                                    || task.revision < focus.revision
                            })
                        })
                })
        })
    }

    pub(super) fn check_host(&mut self, model: &Model) {
        let changed = self.epoch.as_deref() != epoch(model);
        if changed {
            self.choice = None;
        }
        if changed || self.stale_grant(model) {
            if self
                .inspection
                .is_some_and(|read| read != Inspection::Discard)
            {
                self.inspection = Some(Inspection::Discard);
                self.replace(State::Unknown);
            } else if matches!(self.state, State::Known(_) | State::AwaitingForeground) {
                self.replace(State::Unknown);
            }
        }
    }

    pub(super) fn leave_foreground(&mut self) {
        // The next foreground needs its own snapshot. Keep the read slot
        // occupied until the native command actually finishes.
        if self.inspection == Some(Inspection::Composer) {
            self.inspection = Some(Inspection::Discard);
        }
    }

    fn replace(&mut self, state: State) {
        self.state = state;
        self.grant_route = None;
        self.grant_inspected = false;
        self.ended = false;
        self.copied = false;
        self.timer = None;
        self.cloud = None;
        self.reset_open();
    }

    fn reset_open(&mut self) {
        self.opening = None;
        self.open_failed = false;
    }

    fn update_check(&mut self, inspected: &Grant) {
        // Never switch scopes or extend access on return. The person must
        // explicitly refresh to see a replacement grant.
        if let State::Known(status) = &mut self.state
            && let Some(current) = &mut status.grant
            && current.target == inspected.target
            && current.expires == inspected.expires
        {
            current.status_checked = inspected.status_checked;
            self.grant_inspected = true;
        } else {
            self.replace(State::Unknown);
        }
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
        if self.local_draft.is_some() {
            return None;
        }
        let (repository, base) = draft.target.as_ref()?;
        let repo = model.repo(repository)?;
        if !repo.ready || repo.base != *base {
            return None;
        }
        let route = draft.route.as_ref().and_then(|selected| {
            model
                .route(&selected.id)
                .filter(|r| works(r) && r.is_choice(selected))
        });
        // Only New work can offer a repository grant. Never widen a stale task.
        let (focus, applied) = match &self.key {
            Some(id) => {
                let task = model.task(id)?;
                let route = route?;
                if !draft.bound_to(task)
                    || task.plan.route.id != route.id
                    || task.plan.route.provider != route.provider
                    || !(1..=studio_wire::MAX_INTEGER).contains(&task.revision)
                {
                    return None;
                }
                (Some(task.binding()), task.phase == Phase::Applied)
            }
            None if draft.revision.is_none() && !draft.follow_up => (None, false),
            None => return None,
        };
        Some(Choice {
            repository: repository.clone(),
            base: base.clone(),
            focus,
            route: route.cloned(),
            applied,
        })
    }

    /// Preserve the exact route terms, head and branch creation state shown on entry. A host update
    /// cannot silently retarget the button, even when there is only one choice.
    fn reviewed_choice(&self, model: &Model) -> Option<&Choice> {
        let choice = self.chatgpt.choice.as_ref()?;
        if self.chatgpt.epoch.as_deref() != epoch(model) || self.voice_choice(model)? != *choice {
            return None;
        }
        // GPUI can redraw between press and release and deliver the click to a
        // new listener under the same model id. Check the whole offer on both
        // render and selection, even when the draft has no model yet.
        if choice.needs_model() && !ready_models(model).eq(&self.chatgpt.offered) {
            return None;
        }
        Some(choice)
    }

    fn show_chatgpt(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.local_draft.is_some() || self.recording.is_some() || self.sheet.is_some() {
            return;
        }
        self.show(Some(Sheet::ChatGpt), w, cx);
        if matches!(self.sheet, Some(Sheet::ChatGpt)) {
            self.chatgpt.recheck_composer = false;
            self.chatgpt.choice = self.voice_choice(self.port.borrow().model());
            if matches!(self.chatgpt.state, State::Pending(_))
                && self.chatgpt.inspection != Some(Inspection::Initial)
            {
                // The pending open or close owns the result, but the person
                // may have switched from a task to New work before reopening.
                self.chatgpt.capture_offer(self.port.borrow().model());
                return;
            }
            // Pin the host alongside the reviewed choice, even if the window
            // isn't ready or a previous sheet still owns the read slot.
            self.chatgpt.epoch = epoch(self.port.borrow().model()).map(str::to_owned);
            if self.chatgpt.inspection.is_some() {
                self.chatgpt.inspection = Some(Inspection::Reopen);
                self.chatgpt.replace(State::Unknown);
                return;
            }
            self.inspect_chatgpt_on_entry(w, cx);
        }
    }

    pub(super) fn inspect_chatgpt_on_entry(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        self.chatgpt.capture_offer(self.port.borrow().model());
        self.chatgpt.unconfirmed = None;
        self.chatgpt.replace(State::AwaitingForeground);
        self.refresh_chatgpt_on_return(w, cx);
    }

    pub(super) fn refresh_chatgpt_on_return(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if !w.is_window_active() || !w.is_visible() {
            return;
        }
        if self.chatgpt.inspection.is_some() || matches!(self.chatgpt.state, State::Pending(_)) {
            // Activation and visibility can describe the same foreground.
            // An inspection started on this visit already covers both.
            if self.sheet.is_none() && self.chatgpt.inspection != Some(Inspection::Composer) {
                self.chatgpt.recheck_composer = true;
            }
            return;
        }
        self.chatgpt.recheck_composer = false;
        self.chatgpt.check_host(self.port.borrow().model());
        match self.sheet {
            Some(Sheet::ChatGpt) => {
                if matches!(self.chatgpt.state, State::AwaitingForeground) || self.chatgpt.active()
                {
                    self.voice_access(Request::Status, w, cx);
                } else {
                    cx.notify();
                }
            }
            // A terminal can open or close access while Studio is away. Only
            // inspect after the person has checked access on this live host.
            None if self.local_draft.is_none()
                && self.chatgpt.epoch.is_some()
                && self.chatgpt.epoch.as_deref() == epoch(self.port.borrow().model())
                && matches!(self.chatgpt.state, State::Known(_) | State::Unknown) =>
            {
                self.start_voice_access(Request::Status, w, cx);
            }
            _ => {}
        }
    }

    fn resume_composer_check(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.chatgpt.recheck_composer && self.sheet.is_none() {
            self.refresh_chatgpt_on_return(w, cx);
        }
    }

    fn voice_access(&mut self, request: Request, w: &mut Window, cx: &mut Cx<P>) {
        let offered = match &self.sheet {
            Some(Sheet::ChatGpt) => true,
            // Ending access is one click beside the request too. Granting it always needs the sheet.
            None => matches!(request, Request::Close),
            Some(_) => false,
        };
        if offered {
            self.start_voice_access(request, w, cx);
        }
    }

    fn start_voice_access(&mut self, request: Request, w: &mut Window, cx: &mut Cx<P>) {
        if matches!(self.chatgpt.state, State::Pending(_))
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
            Request::Status if self.chatgpt.inspection.is_none() => "Checking access…",
            Request::Open(target, _)
                if matches!(&self.chatgpt.state, State::Known(s) if s.grant.is_none())
                    && self
                        .reviewed_choice(live.model())
                        .and_then(Choice::target)
                        .as_ref()
                        == Some(target) =>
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
        let changing = !matches!(request, Request::Status);
        let closing = matches!(request, Request::Close);
        let asked = match &request {
            Request::Open(_, life) => Some(*life),
            Request::Status | Request::Close => None,
        };
        if !changing && self.sheet.is_none() {
            self.chatgpt.inspection = Some(Inspection::Composer);
        } else if !changing && self.chatgpt.active() {
            // Preserve the grant, timer, scroll position and Disconnect during
            // both manual and activation-triggered inspections.
            self.chatgpt.inspection = Some(Inspection::Refresh);
        } else {
            self.chatgpt.inspection = if changing {
                self.chatgpt.recheck_composer = false;
                self.chatgpt.inspection.map(|_| Inspection::Discard)
            } else {
                Some(Inspection::Initial)
            };
            let host = epoch(live.model());
            if self.chatgpt.epoch.as_deref() != host {
                // A manual refresh can arrive before the host update event.
                self.chatgpt.choice = None;
                self.chatgpt.epoch = host.map(str::to_owned);
            }
            self.chatgpt.replace(State::Pending(label));
        }
        self.chatgpt.access_sequence += 1;
        let reply = access.request(request);
        cx.notify();
        cx.spawn_in(w, async move |page, cx| {
            let answer = reply.await;
            let _ = page.update_in(cx, |page, w, cx| {
                cx.notify();
                if !changing {
                    match page.chatgpt.inspection.take() {
                        Some(Inspection::Discard) | None => {
                            page.resume_composer_check(w, cx);
                            return;
                        }
                        Some(Inspection::Initial | Inspection::Refresh | Inspection::Reopen)
                            if !matches!(page.sheet, Some(Sheet::ChatGpt)) =>
                        {
                            page.chatgpt.replace(State::Unknown);
                            page.resume_composer_check(w, cx);
                            return;
                        }
                        Some(Inspection::Reopen) => {
                            page.inspect_chatgpt_on_entry(w, cx);
                            return;
                        }
                        Some(read @ (Inspection::Refresh | Inspection::Composer)) => {
                            page.chatgpt.check_host(page.port.borrow().model());
                            if read == Inspection::Refresh && !page.chatgpt.active() {
                                return;
                            }
                            // An external grant, even after expiry or a known
                            // off state, needs review before it can turn green.
                            if let Some(grant) = answer.as_ref().and_then(|s| s.grant.as_ref()) {
                                page.chatgpt.update_check(grant);
                                return;
                            }
                        }
                        Some(Inspection::Initial) => {}
                    }
                } else if matches!(page.sheet, Some(Sheet::ChatGpt)) {
                    // Bring the new access state into view on a short screen.
                    page.dialog.set_offset(Default::default());
                }
                let confirmed = answer.is_some();
                page.chatgpt
                    .replace(answer.map_or(State::Unknown, State::Known));
                page.chatgpt.ended = closing && confirmed;
                if asked.is_some() {
                    page.chatgpt.unconfirmed = asked.filter(|_| !confirmed);
                }
                let live = page.port.borrow();
                page.chatgpt.check_host(live.model());
                if let Some(grant) = page.chatgpt.grant() {
                    let expires = grant.expires;
                    page.chatgpt.grant_route = live.model().route(&grant.target.route).cloned();
                    page.chatgpt.grant_inspected = !changing;
                    page.chatgpt.timer = Some(cx.spawn(async move |page, cx| {
                        while let Some((_, delay)) = countdown(expires, SystemTime::now()) {
                            cx.background_executor().timer(delay).await;
                            if page.update(cx, |_, cx| cx.notify()).is_err() {
                                break;
                            }
                        }
                    }));
                }
                drop(live);
                page.resume_composer_check(w, cx);
            });
        })
        .detach();
    }

    /// End access without opening the sheet. The button goes away with the grant,
    /// so the keyboard returns to the request.
    fn disconnect_from_work(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        self.voice_access(Request::Close, w, cx);
        if let Some(edit) = &self.here.queue_edit {
            w.focus(&edit.field.focus_handle(cx), cx);
        } else {
            self.editor.focus(w, cx);
        }
    }

    /// The entry to the sheet with the state of access, and Disconnect while access
    /// is active or unknown. A conversation that has closed changes neither.
    pub(super) fn chatgpt_button(&self, model: &Model, narrow: bool, cx: &Cx<P>) -> Option<Div> {
        if self.local_draft.is_some()
            || model.door() == Some(Door::Frame)
            || (epoch(model).is_none() && matches!(self.chatgpt.state, State::Idle))
        {
            return None;
        }
        self.port.borrow().chatgpt_voice()?;
        let enabled = self.recording.is_none() && !self.editor.marked(cx) && !self.files_marked(cx);
        let panel = &self.chatgpt;
        let left = panel
            .grant()
            .map(|g| countdown(g.expires, SystemTime::now()));
        let (tone, state, hint) = match (&panel.state, left) {
            (State::Pending(label), _) => (DIM, (*label).to_owned(), *label),
            (State::Unknown, _) => (
                GOLD,
                "Review access".into(),
                "Open to check ChatGPT access and its scope, or disconnect.",
            ),
            (_, Some(Some((minutes, _)))) => (
                GREEN,
                format!("{minutes} min left"),
                "Access was active at last check. Closing the chat doesn’t end it.",
            ),
            (_, Some(None)) => (
                INK,
                "Access expired".into(),
                "The last grant expired. Open to check access.",
            ),
            (State::Idle, _) => (
                INK,
                String::new(),
                "Check access or set up experimental voice chat in the ChatGPT desktop app.",
            ),
            _ if panel.ended => (
                INK,
                "Access off at last check".into(),
                "Studio confirmed your last disconnect. Open to check access.",
            ),
            _ => (
                INK,
                String::new(),
                "Open to check ChatGPT access or set up voice chat.",
            ),
        };
        let hint = match panel.grant().map(|g| &g.target) {
            _ if !enabled => "Finish dictating or editing first.".to_owned(),
            Some(target) if tone == GREEN => {
                let scope = match &target.focus {
                    Some(focus) => format!("task {} only", focus.task),
                    None => format!("matching tasks in repository {}", target.repository),
                };
                format!(
                    "At last check, ChatGPT had access to {scope}. Closing the chat doesn’t end it. Disconnect to change access."
                )
            }
            _ => hint.to_owned(),
        };
        let label = if state.is_empty() {
            "ChatGPT Voice".to_owned()
        } else {
            format!("ChatGPT Voice · {state}")
        };
        // Dictation disables the entry. It never hides that access is active.
        let color = if enabled { tone } else { DIM };
        let entry = button(
            "chatgpt-voice",
            label,
            enabled,
            cx.listener(|page, _, w, cx| page.show_chatgpt(w, cx)),
        )
        .debug_selector(|| "chatgpt-voice".into())
        .flex_none()
        .px(px(if narrow { 5. } else { 9. }))
        .aria_description(hint.clone())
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
        .when(tone == GREEN || tone == GOLD, |s| {
            s.child(div().size(px(6.)).rounded(px(3.)).bg(rgb(tone)))
        });
        let end = (tone == GREEN || tone == GOLD).then(|| {
            let hint = "End ChatGPT access now. Running tasks continue.";
            hit(
                "chatgpt-end",
                "Disconnect ChatGPT",
                true,
                cx.listener(|page, _, w, cx| page.disconnect_from_work(w, cx)),
            )
            .debug_selector(|| "chatgpt-end".into())
            .flex_none()
            .px(px(if narrow { 5. } else { 9. }))
            .aria_description(hint)
            .tooltip(tip(hint))
            .text_color(rgb(RED))
            .hover(|s| s.bg(rgb(WASH)))
            .active(|s| s.bg(rgb(RULE)))
            .child("Disconnect")
        });
        Some(row().flex_wrap().gap(px(4.)).child(entry).children(end))
    }

    /// One click grants exactly the time on the button. The shortest one is recommended.
    fn allow_button(&self, target: &Target, life: Life, cx: &Cx<P>) -> Stateful<Div> {
        let shortest = life == Life::Quarter;
        let name = if target.focus.is_some() {
            format!("Allow this task for {}", life.label())
        } else {
            format!("Allow for {}", life.label())
        };
        let shown = if shortest {
            name.clone()
        } else {
            life.label().to_owned()
        };
        let target = target.clone();
        let allow = hit(
            life.button(),
            name,
            true,
            cx.listener(move |page, _, w, cx| {
                page.voice_access(Request::Open(target.clone(), life), w, cx);
            }),
        )
        .debug_selector(move || life.button().into())
        .aria_description(ENDS)
        .child(shown);
        if shortest {
            primary(allow, true)
        } else {
            allow
                .flex_none()
                .border_color(rgb(EDGE))
                .hover(|s| s.bg(rgb(WASH)))
                .active(|s| s.bg(rgb(RULE)))
        }
    }

    fn voice_task_link(&self, model: &Model, cx: &App) -> Option<(&Target, SystemTime, u64)> {
        let panel = &self.chatgpt;
        let grant = panel.grant()?;
        let focus = grant.target.focus.as_ref()?;
        if !matches!(self.sheet, Some(Sheet::ChatGpt))
            || self.key.as_ref() == Some(&focus.task)
            || self.local_draft.is_some()
            || self.recording.is_some()
            || self.here.queue_edit.is_some()
            || self.editing_phrase(cx)
            || self.port.borrow().chatgpt_voice().is_none()
            || panel.inspection.is_some()
            || panel.grant_route.is_none()
            || !panel.active()
            || panel.epoch.as_deref() != epoch(model)
            || panel.stale_grant(model)
        {
            return None;
        }
        Some((&grant.target, grant.expires, panel.access_sequence))
    }

    fn voice_task_button(&self, model: &Model, cx: &Cx<P>) -> Option<Stateful<Div>> {
        let (target, expires, sequence) = self.voice_task_link(model, cx)?;
        let target = target.clone();
        let id = target.focus.as_ref()?.task.clone();
        // A redraw between press and release must not adopt a new inspection.
        // Later turns on the same grant keep this link.
        Some(
            button(
                ("chatgpt-show-task", sequence),
                "Show task",
                true,
                cx.listener(move |page, _, w, cx| {
                    if w.is_window_active()
                        && w.is_visible()
                        && page.voice_task_link(page.port.borrow().model(), cx)
                            == Some((&target, expires, sequence))
                    {
                        page.go(Some(id.clone()), w, cx);
                    }
                }),
            )
            .debug_selector(|| "chatgpt-show-task".into())
            .aria_description("View this task in Studio and keep your current draft.")
            .border_color(rgb(EDGE))
            .flex_none(),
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
            || self.chatgpt.inspection.is_some()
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

    fn cloud_scope(&self, model: &Model) -> Option<CloudScope> {
        let panel = &self.chatgpt;
        let grant = panel.grant()?;
        let task = self.current(model)?;
        if !matches!(self.sheet, Some(Sheet::ChatGpt))
            || grant.target.focus.as_ref()?.task != task.id
            || self.local_draft.is_some()
            || panel.grant_route.is_none()
            || panel.epoch.as_deref() != epoch(model)
            || !panel.active()
            || panel.stale_grant(model)
        {
            return None;
        }
        self.port.borrow().chatgpt_voice()?.cloud()?;
        // A focused grant follows later turns. Pin the current sealed revision,
        // which can be newer than the revision at the time of the grant.
        Some(CloudScope {
            subject: task.binding(),
            candidate: task.candidate.clone()?,
            expires: grant.expires,
        })
    }

    fn paste_cloud(&mut self, scope: &CloudScope, w: &Window, cx: &mut Cx<P>) {
        if !w.is_window_active()
            || !w.is_visible()
            || self.chatgpt.inspection.is_some()
            || self.cloud_scope(self.port.borrow().model()).as_ref() != Some(scope)
            || matches!(
                self.chatgpt.cloud.as_ref().map(|r| &r.state),
                Some(CloudState::Sharing)
            )
        {
            return;
        }
        let live = self.port.borrow();
        let Some(cloud) = live.chatgpt_voice().and_then(Access::cloud) else {
            return;
        };
        self.chatgpt.paste_sequence += 1;
        let paste = self.chatgpt.paste_sequence;
        let state = match cx
            .read_from_clipboard()
            .as_ref()
            .and_then(cloud_confirmation)
        {
            None => CloudState::Invalid,
            Some(id) => {
                let reply = cloud.preview(scope.subject.clone(), scope.expires, id.clone());
                cx.spawn(async move |page, cx| {
                    let preview = reply.await;
                    let _ = page.update(cx, |page, cx| {
                        if let Some(result) = page.current_cloud_result(paste)
                            && let CloudState::Checking(id) = &mut result.state
                        {
                            result.state = match preview {
                                Some(p) if p.code <= 123 && cloud_id(&p.ticket) => {
                                    CloudState::Preview(std::mem::take(id), p)
                                }
                                _ => CloudState::Unavailable,
                            };
                            cx.notify();
                        }
                    });
                })
                .detach();
                CloudState::Checking(id)
            }
        };
        self.chatgpt.cloud = Some(CloudResult {
            scope: scope.clone(),
            state,
            // Closing the sheet, changing tasks and grant expiry all notify
            // the page. Observe only while there is something to discard.
            _watch: cx.observe_self(|page, _| {
                let current = page.cloud_scope(page.port.borrow().model());
                if page.chatgpt.cloud.as_ref().map(|r| &r.scope) != current.as_ref() {
                    page.chatgpt.cloud = None;
                }
            }),
        });
        cx.notify();
    }

    // A late answer must never adopt a later paste or a changed revision,
    // even if the page has not observed that host update yet.
    fn current_cloud_result(&mut self, paste: u64) -> Option<&mut CloudResult> {
        if self.chatgpt.paste_sequence != paste {
            return None;
        }
        let scope = self.cloud_scope(self.port.borrow().model())?;
        self.chatgpt.cloud.as_mut().filter(|r| r.scope == scope)
    }

    fn share_cloud(&mut self, paste: u64, w: &Window, cx: &mut Cx<P>) {
        if !w.is_window_active()
            || !w.is_visible()
            || self.chatgpt.inspection.is_some()
            || self.chatgpt.paste_sequence != paste
        {
            return;
        }
        let live = self.port.borrow();
        let Some(scope) = self.cloud_scope(live.model()) else {
            return;
        };
        let Some(result) = self.chatgpt.cloud.as_mut().filter(|r| r.scope == scope) else {
            return;
        };
        let CloudState::Preview(id, preview) = &result.state else {
            return;
        };
        let Some(cloud) = live.chatgpt_voice().and_then(Access::cloud) else {
            return;
        };
        let reply = cloud.share(
            scope.subject,
            scope.expires,
            id.clone(),
            preview.ticket.clone(),
        );
        result.state = CloudState::Sharing;
        cx.notify();
        // Disconnect stays available, and a late answer can't replace a new
        // preview or restore state discarded when the person left the sheet.
        cx.spawn(async move |page, cx| {
            let shared = reply.await;
            let _ = page.update(cx, |page, cx| {
                if let Some(result) = page.current_cloud_result(paste) {
                    result.state = if shared {
                        CloudState::Shared
                    } else {
                        CloudState::Unconfirmed
                    };
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn cloud_result(&self, model: &Model, cx: &Cx<P>) -> Option<Div> {
        let scope = self.cloud_scope(model)?;
        let state = self
            .chatgpt
            .cloud
            .as_ref()
            .filter(|r| r.scope == scope)
            .map(|r| &r.state);
        let ready = self.chatgpt.inspection.is_none();
        let paste = self.chatgpt.paste_sequence;
        let revision = scope.subject.revision;
        let (detail, color) = match state {
            None => ("Paste the JSON from a manual Cloud check.".into(), DIM),
            Some(CloudState::Invalid) => (
                "Copy the full JSON result of a finished Cloud check.".into(),
                RED,
            ),
            Some(CloudState::Checking(_)) => ("Checking the local record…".into(), DIM),
            Some(CloudState::Unavailable) => (
                "Studio couldn’t match this receipt to the current revision.".into(),
                RED,
            ),
            Some(CloudState::Preview(id, preview)) => (
                format!(
                    "Receipt {}… · Exit code {} · Revision {revision}",
                    &id[..8],
                    preview.code
                ),
                INK,
            ),
            Some(CloudState::Sharing) => ("Sharing the exit code…".into(), DIM),
            Some(CloudState::Shared) => (
                "Exit code shared. Ask ChatGPT about the Cloud check.".into(),
                GREEN,
            ),
            Some(CloudState::Unconfirmed) => (
                "Sharing unconfirmed. Check the receipt and task revision.".into(),
                RED,
            ),
        };
        // Keep Paste first. A second click at the same point can never share.
        let actions = row()
            .id(("chatgpt-cloud", self.chatgpt.access_sequence))
            .flex_wrap()
            .child(
                button(
                    "chatgpt-cloud-paste",
                    "Paste Cloud result",
                    ready && !matches!(state, Some(CloudState::Sharing)),
                    cx.listener(move |page, _, w, cx| page.paste_cloud(&scope, w, cx)),
                )
                .debug_selector(|| "chatgpt-cloud-paste".into())
                .aria_description("Match the Cloud check JSON on the clipboard to a local record. Nothing is shared.")
                .flex_none()
                .border_color(rgb(EDGE)),
            )
            .when_some(state.and_then(|s| match s {
                CloudState::Preview(_, preview) => Some(preview.code),
                _ => None,
            }), |s, code| {
                s.child(
                    button(
                        ("chatgpt-cloud-share", paste),
                        "Share exit code",
                        ready,
                        cx.listener(move |page, _, w, cx| page.share_cloud(paste, w, cx)),
                    )
                    .debug_selector(|| "chatgpt-cloud-share".into())
                    .aria_description(format!(
                        "Share exit code {code} for revision {revision} with local clients that have access."
                    ))
                    .flex_none()
                    .border_color(rgb(EDGE)),
                )
            });
        Some(
            column()
                .gap(px(5.))
                .border_t_1()
                .border_color(rgb(RULE))
                .pt(px(10.))
                .child(words(format!("Smithers Cloud · Revision {revision}")))
                .child(note("If you share, local clients can read only the past command’s exit code until this task changes or access ends. Disconnect ends sharing. Sharing doesn’t verify tests or change the project."))
                .child(status_line("chatgpt-cloud-result", &detail, color))
                .child(actions),
        )
    }

    fn registration(&self, cx: &Cx<P>) -> Div {
        let enabled = matches!(self.chatgpt.state, State::Known(_));
        let copy = button(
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
        .aria_description("Review before running. This can overwrite a smithers-studio entry.")
        .border_color(rgb(EDGE));
        // Confirm beside the button. Below the note, a short window can hide it. The
        // room is reserved, so the button doesn't move under the pointer.
        let title = column()
            .min_h(px(40.))
            .justify_center()
            .gap_0()
            .child(
                div()
                    .id("chatgpt-setup")
                    .role(Aria::Heading)
                    .aria_level(2)
                    .aria_label("One-time setup")
                    .font_weight(FontWeight::MEDIUM)
                    .child("One-time setup"),
            )
            .when(self.chatgpt.copied, |s| {
                s.child(
                    status_line("chatgpt-copy-result", "Command copied", GREEN)
                        .debug_selector(|| "chatgpt-copy-result".into()),
                )
            });
        column()
            .flex_none()
            .border_t_1()
            .border_color(rgb(RULE))
            .pt(px(10.))
            .child(row().flex_wrap().justify_between().child(title).child(copy))
            .child(note(
                "First time? Run “codex mcp list” in Terminal. If smithers-studio is missing, review and run the copied command once. It can overwrite an entry.",
            ))
            // Below the command, so the smallest window still shows every choice above it.
            .child(note(
                "Voice is experimental because we haven’t verified a complete spoken session. Check every result in Studio, or type your request instead.",
            ))
    }

    /// Use the grant's task, even when a different draft is open behind the sheet.
    fn voice_next_step(model: &Model, task: &Task) -> &'static str {
        if task.phase != Phase::Applied
            && let Some(queued) = &task.queued
        {
            if !queued.held {
                return "Ask “Did the queued follow-up start?” before adding another.";
            }
            // Only the task editor knows if an unchanged draft can take the message.
            return if !model.supports_queue() {
                "Review the held follow-up in Studio. It won’t start on its own."
            } else if task.phase == Phase::Stopped {
                "To keep the held follow-up, choose Use in draft if shown, or Copy before removing it."
            } else {
                "In Studio, copy the held follow-up before removing it. It won’t run on its own."
            };
        }
        match task.phase {
            Phase::Starting | Phase::Working | Phase::Checking | Phase::Review
                if follow_up_room(task, MAX_TEXT_BYTES) == 0 =>
            {
                "The request is full. Shorten it in Studio before adding more."
            }
            Phase::Starting | Phase::Working | Phase::Checking if model.allows_queue(task) => {
                "Say “Queue this for after the current work” and give the next instruction."
            }
            Phase::Starting | Phase::Working | Phase::Checking => {
                "Ask “How’s this task going?” for a quick update."
            }
            Phase::Review if model.allows_follow_up(task) => {
                "Ask “What did Studio check?” or give a follow-up on this task."
            }
            Phase::Review => "Ask “What did Studio check?” and review the changes in Studio.",
            Phase::Deciding => "Review the change and decide about the branch in Studio.",
            Phase::Applying => "Ask “Has Studio finished creating the branch?”",
            Phase::Stopping => "Wait for the task to stop before changing the request in Studio.",
            Phase::Stopped => "Review the stopped task in Studio before sending a revised request.",
            Phase::Failed if files::incomplete_scope(task) => {
                "Review the source references in Studio before trying again."
            }
            Phase::Failed => "Check the failure in Studio before trying again.",
            Phase::Unknown => "The outcome is unknown. Check Studio and avoid retrying.",
            Phase::Applied => "Ask “Which branch and commit did Studio record?”",
        }
    }

    /// Only the host's latest inspection is evidence. Opening an app or allowing
    /// access says nothing about whether a client has checked status.
    fn chatgpt_check(&self, grant: &Grant, model: &Model, task: Option<&Task>, cx: &Cx<P>) -> Div {
        let (check, detail) = match grant.status_checked {
            Some(true) => (
                "Studio handled a status check after you allowed access",
                "This is past activity. Studio can’t verify who asked, whether a reply arrived or who’s connected.",
            ),
            Some(false) => (
                "No status check at last refresh",
                "If an older chat stalls, try a fresh one.",
            ),
            None => (
                "Status check unconfirmed",
                if self.chatgpt.grant_inspected {
                    "Older hosts can’t report status checks."
                } else {
                    "After the reply, return here or choose Refresh."
                },
            ),
        };
        let receipt = row()
            .flex_wrap()
            .gap(px(6.))
            .child(
                div()
                    .id("chatgpt-check")
                    .role(Aria::Status)
                    .aria_label(check)
                    .font_weight(FontWeight::MEDIUM)
                    .child(check),
            )
            .child(note(detail));
        let checked = grant.status_checked == Some(true);
        let next = match task {
            Some(task) if checked => format!(
                "If the reply matches, keep the same chat. {}",
                Self::voice_next_step(model, task)
            ),
            Some(_) => "Match the reply to the task above. Keep using the same chat.".into(),
            None if grant.target.focus.is_some() => {
                "Check the task in Studio before continuing.".into()
            }
            None => "Check the repository and task in the reply. Use the same chat to start or continue work.".into(),
        };
        let mut check = column().gap(px(8.));
        if checked {
            check = check.child(words(&next));
        }
        let desktop = self
            .port
            .borrow()
            .chatgpt_voice()
            .and_then(Access::desktop)
            .is_some();
        if desktop {
            let opening = self.chatgpt.opening.is_some();
            let ready = !opening && self.chatgpt.inspection.is_none();
            let hint = if checked {
                "Optional. Opens a fresh local chat with an unsent status draft."
            } else {
                "Opens a fresh local chat with an unsent status draft. Send it or use Voice, then switch back to Studio."
            };
            let label = if opening {
                "Opening…"
            } else if checked {
                "Open ChatGPT · New chat"
            } else {
                "Open ChatGPT"
            };
            let launch = cx.listener(|page, _: &gpui::ClickEvent, w, cx| page.open_chatgpt(w, cx));
            // After a check, leave the current conversation as the natural next step.
            let open = if checked {
                button("open-chatgpt", label, ready, launch)
                    .flex_none()
                    .border_color(rgb(EDGE))
            } else {
                primary(control("open-chatgpt", label, ready, launch), ready)
            }
            .debug_selector(|| "open-chatgpt".into())
            .aria_description(hint);
            check = check.child(
                row()
                    .flex_wrap()
                    .gap(px(10.))
                    .child(open)
                    .child(note(hint).flex_1().min_w(px(165.))),
            );
        }
        if desktop && self.chatgpt.open_failed {
            check = check.child(status_line(
                "chatgpt-open-error",
                "Couldn’t open ChatGPT. Open it from Applications.",
                RED,
            ));
        }
        if !desktop || self.chatgpt.open_failed {
            check = check.child(words(if checked {
                "Need to start over? In a new local chat, ask “Check task status in Smithers Studio once now. Check again for each status question. Change nothing.”"
            } else {
                "In a new local chat, ask “Check task status in Smithers Studio once now. Check again for each status question. Change nothing.” Then switch back to Studio."
            }));
        }
        if !checked {
            check = check.child(words(next));
        }
        check.child(receipt)
    }

    fn voice_model_action(&mut self, picked: Option<&Route>, w: &mut Window, cx: &mut Cx<P>) {
        let live = self.port.borrow();
        let model = live.model();
        if !matches!(self.sheet, Some(Sheet::ChatGpt))
            || !matches!(&self.chatgpt.state, State::Known(status) if status.grant.is_none())
            || self.chatgpt.inspection.is_some()
            || self.recording.is_some()
            || !w.is_window_active()
            || !w.is_visible()
            || live.chatgpt_voice().is_none()
        {
            return;
        }
        let Some(choice) = self.reviewed_choice(model) else {
            return;
        };
        if choice.applied || choice.route.as_ref().is_some_and(runnable) {
            return;
        }
        let Some(route) = picked else {
            drop(live);
            self.show(Some(Sheet::VoiceModels), w, cx);
            return;
        };
        // A stale button cannot select changed terms, even under the same route id.
        if choice.focus.is_some() || !runnable(route) || model.route(&route.id) != Some(route) {
            return;
        }
        self.here.draft.route = Some(route.clone());
        self.chatgpt.choice = self.voice_choice(model);
        drop(live);
        self.save(&None);
        self.dialog.set_offset(Default::default());
        w.focus(&self.heading, cx);
        cx.notify();
    }

    fn voice_models(&self, model: &Model, choice: Option<&Choice>, cx: &Cx<P>) -> Div {
        let warning = |message: &str| note(message).text_color(rgb(GOLD));
        if self
            .current(model)
            .is_some_and(|task| task.phase == Phase::Applied)
        {
            return warning(
                "This task already has a branch. Check the repository and model, then reopen ChatGPT Voice.",
            );
        }
        let Some(choice) = choice else {
            return warning(if self.key.is_some() {
                "Check this task’s revision, repository and model. Reopen ChatGPT Voice when the model is ready."
            } else if self.chatgpt.choice.is_some() {
                "The repository or model changed. Reopen ChatGPT Voice to review it."
            } else {
                "Choose a current repository in New work, then reopen ChatGPT Voice."
            });
        };
        let mut body = column();
        if let Some(route) = &choice.route {
            body = body.child(warning(&format!("{} isn’t ready.", route.name)));
            if let Some(reason) = route
                .reason
                .as_deref()
                .filter(|text| !text.trim().is_empty())
            {
                body = body.child(note(reason));
            }
        }
        if choice.needs_model() {
            if !self.chatgpt.offered.is_empty() {
                let name = model
                    .repo(&choice.repository)
                    .map_or(&choice.repository, |r| &r.name);
                body = body.child(words(format!(
                    "Choose a model for New work in {name}, then review access."
                )));
                for route in &self.chatgpt.offered {
                    let picked = route.clone();
                    let details = voice_terms(route);
                    let id = format!("chatgpt-choose-{}", route.id);
                    let select = button(
                        id.clone(),
                        "Use this model",
                        true,
                        cx.listener(move |page, _, w, cx| {
                            page.voice_model_action(Some(&picked), w, cx)
                        }),
                    )
                    .debug_selector(move || id.clone())
                    .aria_description(format!("{} · {details}", route.name))
                    .border_color(rgb(EDGE));
                    body = body.child(
                        column()
                            .id(format!("chatgpt-model-{}", route.id))
                            .gap(px(3.))
                            .rounded(px(6.))
                            .bg(rgb(WASH))
                            .p(px(10.))
                            .child(
                                row()
                                    .flex_wrap()
                                    .justify_between()
                                    .child(
                                        div()
                                            .font_weight(FontWeight::MEDIUM)
                                            .child(words(&route.name)),
                                    )
                                    .child(select),
                            )
                            .child(note(details)),
                    );
                }
                return body;
            }
            body = body.child(warning("No coding models are ready."));
        }
        body.child(
            row().child(
                button(
                    "chatgpt-models",
                    "Open Models",
                    true,
                    cx.listener(|page, _, w, cx| page.voice_model_action(None, w, cx)),
                )
                .debug_selector(|| "chatgpt-models".into())
                .border_color(rgb(EDGE)),
            ),
        )
    }

    pub(super) fn chatgpt_sheet(&self, model: &Model, cx: &Cx<P>) -> Div {
        let grant = self.chatgpt.grant();
        let remaining = grant.and_then(|g| countdown(g.expires, SystemTime::now()));
        let (status, color) = match &self.chatgpt.state {
            State::Idle => ("Check access".into(), DIM),
            State::AwaitingForeground => ("Bring Studio forward to check access.".into(), DIM),
            State::Pending(label) => ((*label).to_owned(), DIM),
            State::Unknown if self.chatgpt.inspection == Some(Inspection::Reopen) => {
                ("Checking access…".into(), DIM)
            }
            State::Unknown => ("Access unknown".into(), RED),
            State::Known(_) => match grant {
                Some(_) => match remaining {
                    Some((minutes, _)) => (format!("Access active · {minutes} min left"), GREEN),
                    None => ("Access expired · Refresh to check".into(), GOLD),
                },
                None => ("Access off".into(), DIM),
            },
        };
        let can_disconnect = grant.is_some() || matches!(self.chatgpt.state, State::Unknown);
        let actions = row()
            .child(
                button(
                    "chatgpt-refresh",
                    "Refresh",
                    self.chatgpt.inspection.is_none()
                        && !matches!(
                            self.chatgpt.state,
                            State::AwaitingForeground | State::Pending(_)
                        ),
                    cx.listener(|page, _, w, cx| page.voice_access(Request::Status, w, cx)),
                )
                .debug_selector(|| "chatgpt-refresh".into())
                .aria_description("Check access and past status checks without extending access."),
            )
            .when(can_disconnect, |s| {
                s.child(
                    button(
                        "chatgpt-disconnect",
                        "Disconnect",
                        true,
                        cx.listener(|page, _, w, cx| page.voice_access(Request::Close, w, cx)),
                    )
                    .debug_selector(|| "chatgpt-disconnect".into())
                    .text_color(rgb(RED))
                    .border_color(rgb(EDGE)),
                )
            });
        // Keep this compact. In the smallest window, 390 by 544, an offer for New work
        // fits with its setup command. Longer reviews scroll.
        let mut access = column()
            .flex_none()
            .child(
                row()
                    .flex_wrap()
                    .justify_between()
                    .child(
                        row()
                            .child(status_line("chatgpt-status", &status, color))
                            // Said before anything is allowed. It shares the line of the short
                            // "Access off", so the offer below keeps its place.
                            .when(
                                grant.is_none() && matches!(self.chatgpt.state, State::Known(_)),
                                |s| s.child(note("Experimental")),
                            ),
                    )
                    .child(actions),
            )
            .when(remaining.is_some(), |s| s.child(note(STAYS)))
            .when(grant.is_some() && remaining.is_none(), |s| {
                s.child(note(EXPIRED))
            })
            .when(self.chatgpt.ended, |s| s.child(note(ENDED)));
        let choice = self.reviewed_choice(model);
        let target = choice.and_then(Choice::target);
        if matches!(self.chatgpt.state, State::Known(_))
            && let Some(target) = grant.map(|g| &g.target).or(target.as_ref())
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
            let focused_task = target
                .focus
                .as_ref()
                .and_then(|focus| model.task(&focus.task));
            let applied = focused_task.is_some_and(|task| task.phase == Phase::Applied);
            let task = focused_task.map(|task| {
                let title = self.workspace.task_title(task, model);
                let shown =
                    crate::files::compact_references(title).unwrap_or_else(|| title.to_owned());
                column()
                    .gap(px(2.))
                    .child(
                        row()
                            .child(
                                div()
                                    .id("chatgpt-task")
                                    .debug_selector(|| "chatgpt-task".into())
                                    .role(Aria::Heading)
                                    .aria_level(2)
                                    .aria_label(title.to_owned())
                                    .min_w_0()
                                    .flex_1()
                                    .truncate()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(shown),
                            )
                            .children(self.voice_task_button(model, cx)),
                    )
                    .child(note(format!(
                        "Revision {} · One task only · {}",
                        task.revision, task.id
                    )))
            });
            access = access.child(
                column()
                    .gap(px(4.))
                    .rounded(px(6.))
                    .bg(rgb(WASH))
                    .p(px(10.))
                    .children(task)
                    .child(
                        div()
                            .font_weight(FontWeight::MEDIUM)
                            .child(words(format!("{name}{branch} · {base}"))),
                    )
                    .child(note(route.map_or_else(
                        || target.route.clone(),
                        |route| format!("{} · {}", route.name, voice_terms(route)),
                    ))),
            );
            if let Some(current) = grant.filter(|_| remaining.is_some() && epoch(model).is_some()) {
                access = access
                    .child(self.chatgpt_check(current, model, focused_task, cx))
                    .children(self.cloud_result(model, cx));
            }
            if grant.is_none() || remaining.is_some() {
                let permissions = column().gap(px(5.)).when(grant.is_some(), |s| {
                    s.mt(px(4.))
                        .border_t_1()
                        .border_color(rgb(RULE))
                        .pt(px(14.))
                });
                let permissions = if applied {
                    permissions
                        .child(words(
                            "Studio created a local branch. Any local client can read the creation record, including the branch name, commit and available file counts.",
                        ))
                        .child(note(
                            "The record may differ from the current Git state. It excludes paths and source code from the diff.",
                        ))
                        .child(note(
                            "With this access, clients can’t resume this task, start another or access other tasks.",
                        ))
                } else {
                    permissions
                        .child(words(if target.focus.is_some() {
                            "Any local client can see task status and branch names, wait, follow up or stop this task. It can’t start new tasks or access other tasks."
                        } else {
                            "Any local client can see task status and branch names, start work, wait, follow up on or stop any matching task."
                        }))
                        .when(target.focus.is_some(), |s| {
                            s.child(note(
                                "Status can include file counts for a finished change. It excludes paths and source code from the diff.",
                            ))
                        })
                        .child(note(if model.supports_queue() {
                            "Clients can queue or remove follow-ups. Some hosts let them replace one while work runs. Disconnecting leaves running and queued work in place."
                        } else {
                            "Running tasks continue after you disconnect."
                        }))
                };
                let approval = if target.focus.is_some() && model.supports_layout() {
                    "ChatGPT can suggest a view for this task. Only you can accept it or approve a branch in Studio."
                } else {
                    "Only you can approve a branch in Studio."
                };
                let pending_view = remaining.is_some()
                    && model.supports_layout()
                    && focused_task
                        .and_then(|task| model.layout(&task.id))
                        .is_some_and(|view| view.suggestion.is_some());
                access = access.child(
                    permissions
                        .debug_selector(|| "chatgpt-permissions".into())
                        .child(note(approval))
                        .when(pending_view, |s| {
                            s.child(note(
                                "View suggestion pending. In this task, open My view. Choose Preview when available, then Use view or Dismiss.",
                            ))
                        }),
                );
            }
        }
        if matches!(self.chatgpt.state, State::Unknown)
            && self.chatgpt.inspection != Some(Inspection::Reopen)
        {
            access = access.child(note("Studio couldn’t confirm access. Refresh to check, or disconnect to revoke any active grant.").text_color(rgb(RED)));
        }
        if grant.is_none()
            && matches!(self.chatgpt.state, State::Known(_) | State::Unknown)
            && self
                .chatgpt
                .unconfirmed
                .is_some_and(|life| life != Life::Hour)
        {
            // Never fall back to a longer time without asking.
            access = access.child(note(
                "The last request wasn’t confirmed. An older host only knows 1 hour. If it fails again, restart the host or choose 1 hour.",
            ));
        }
        if grant.is_none() && matches!(self.chatgpt.state, State::Known(_)) {
            if let Some(target) = target {
                access = access
                    .child(
                        row()
                            .flex_wrap()
                            .children(Life::ALL.map(|life| self.allow_button(&target, life, cx))),
                    )
                    .child(note(ENDS));
            } else {
                access = access.child(self.voice_models(model, choice, cx));
            }
        }
        column()
            .gap(px(12.))
            .flex_none()
            .child(access)
            .when(matches!(self.chatgpt.state, State::Known(_)), |body| {
                body.child(self.registration(cx))
            })
    }
}

fn voice_terms(route: &Route) -> String {
    format!(
        "{} · {} · {}",
        terms(route),
        role(route.role),
        route.provider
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
