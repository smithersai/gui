//! Mount with `cx.new(|cx| WorkingPage::new(port, window, cx))`. Supply Geist,
//! Geist Mono and the colored mark.svg asset. Keep the port on the UI thread.
//! After updating the host session, release its mutable borrow and call
//! `page.update(cx, |page, cx| page.observe(event, window, cx))`.
//! A page and its draft namespace belong to one person and one host. Composer
//! shortcuts are local to the focused entity. No global key registration is needed.

#![forbid(unsafe_code)]

pub mod chatgpt;
mod controls;
mod editor;
mod files;
mod palette;
pub use palette::OpenCommands;
mod patch;
mod prompts;
pub use prompts::valid_stash;
/// Test proposal: local tests of one exact sealed change. See `protocol/PROPOSAL-UI.md`.
pub mod proposal;
mod review;
mod spoken;
/// Surfaces: configurable layouts, views and workflows. See `protocol/SURFACES.md`.
pub mod surface;
#[cfg(unix)]
mod terminal;
#[cfg(unix)]
pub use terminal::{CloseTerminal, TerminalDirectory};
mod voice;
/// The Working Set: lists, the Tray, recipes and reach. See `protocol/SURFACES.md`.
pub mod working_set;
mod workspace;
pub use review::{code, evidence, runs, summary_of_model};
pub mod window;

use std::{cell::RefCell, collections::HashMap, ops::Range, rc::Rc};

use gpui::{
    App, Context, FocusHandle, Focusable, ScrollHandle, UniformListScrollHandle, Window, prelude::*,
};
use studio_model::{Command, FOLLOW_UP_SEPARATOR, MAX_TEXT_BYTES, Model, Phase, Role, Route, Task};
use studio_wire::{Door, Subject};

use editor::Editor;
use patch::Diff;
use review::Confirmation;
use workspace::{Reader, Workspace};

/// Every call is synchronous and nonblocking. Return only display-safe errors.
/// A successful enqueue is not a receipt. Always report the terminal event,
/// including Unknown for every outstanding command lost on disconnect.
pub trait Port: 'static {
    /// Unique across reconnects. This can be studio_link::Ticket.
    type Ticket: Copy + Eq;

    fn model(&self) -> &Model;

    /// Only the native app can resolve local shell directories. Called on a worker.
    #[cfg(unix)]
    fn terminal_directory(&self) -> Option<TerminalDirectory> {
        None
    }
    /// Validate with the live Model::command and queue once on the person session.
    fn send(&mut self, command: Command<'_>) -> Result<Self::Ticket, String>;
    fn read_text(&mut self, digest: &str) -> Result<Self::Ticket, String>;
    /// Reads committed files, earlier instructions or installed apps through the person session.
    /// Resolve every ticket with Event::Found.
    fn lookup(&mut self, _query: studio_model::Lookup) -> Result<Self::Ticket, String> {
        Err("File browsing is unavailable on this host.".into())
    }
    fn reconnect(&mut self) -> Result<(), String>;

    /// Browser navigation only. An absent selection opens New work.
    fn selected_task(&self) -> Option<String> {
        None
    }
    fn remember_task(&mut self, _task: Option<&str>) {}

    /// Use the local cache. None as a key means the unsent new task.
    fn restore(&self, task: Option<&str>) -> Option<Draft>;
    /// The native store persists the prompt stack alongside the active draft.
    fn restore_stash(&self, _task: Option<&str>) -> Vec<Draft> {
        Vec::new()
    }
    fn save_with_stash(
        &mut self,
        task: Option<&str>,
        draft: &Draft,
        stash: &[Draft],
        sequence: u64,
    ) -> Result<(), String> {
        if !stash.is_empty() {
            return Err("This client cannot store extra drafts.".into());
        }
        self.save(task, draft, sequence)
    }
    /// Coalesce by task, preserve write order and report Saved after storage acknowledges.
    fn save(&mut self, task: Option<&str>, draft: &Draft, sequence: u64) -> Result<(), String>;

    /// The native, person-only ChatGPT Voice setup surface. No browser or dictation fallback.
    fn chatgpt_voice(&self) -> Option<&dyn chatgpt::Access> {
        None
    }

    /// Expose only on-device recognition. Permission never starts a recording.
    fn microphone(&self) -> Microphone;
    fn request_permission(&mut self) -> Result<(), String>;
    fn start_listening(&mut self, id: u64) -> Result<(), String>;
    /// Idempotent, including while starting. Shut down even on loss of the view.
    fn stop_listening(&mut self, id: u64);

    /// A local, nonblocking speech service. No network or microphone access.
    fn can_speak(&self) -> bool {
        false
    }

    /// Say one brief status summary chosen by the person. Complete an accepted
    /// request with Event::Spoken, including after an interruption.
    fn speak(&mut self, _id: u64, _text: &str) -> Result<(), String> {
        Err("Reading status aloud is unavailable.".into())
    }

    /// Interrupt local speech, including startup. Repeated calls are harmless.
    fn silence(&mut self) {}

    /// Installed Surfaces and the person's defaults. A client without Surfaces keeps Studio's
    /// compiled coding layout, which is itself the Surface `studio.coding`.
    fn surfaces(&self) -> surface::Catalog {
        surface::Catalog::default()
    }

    /// Committed state of one Surface instance, read from private local storage.
    fn surface_state(&self, _instance: &str) -> Option<surface::Stored> {
        None
    }

    /// Queue one Surface request and return at once. Answer with Event::Surface. Surface flows
    /// never travel on the host wire. Only the native app's own runner performs them.
    fn surface(&mut self, _request: surface::Request) -> Result<(), String> {
        Err("Layouts other than Studio's are unavailable in this client.".into())
    }

    /// The person's Working Set: its durable state and the rule and recipe files found for the
    /// current repository. Memory only, so call it at any time, and again after Event::Updated.
    /// A client without private storage keeps the default, which reports it unavailable.
    fn working_set(&self) -> working_set::port::Snapshot {
        working_set::port::Snapshot::default()
    }

    /// Queue one Working Set request and return at once. Saves are coalesced and written
    /// atomically, and discovery answers with Event::Updated. No request sends, runs or approves.
    fn working_set_request(&mut self, _request: working_set::port::Request) -> Result<(), String> {
        Err("The Working Set is unavailable in this client.".into())
    }

    /// Whether this client can test a sealed change on this computer. Only the native app can.
    fn tests_proposals(&self) -> bool {
        false
    }

    /// What is known about exactly this change, including from before a restart. Answer even when
    /// [`Port::tests_proposals`] is false, because a failure still holds the branch.
    fn proposal_evidence(&self, _identity: &proposal::Identity) -> Option<proposal::Evidence> {
        None
    }

    /// The one change that is being tested now.
    fn active_proposal(&self) -> Option<proposal::Identity> {
        None
    }

    /// Start one test and return at once. Call it only for a fresh press on its confirmation.
    /// Every later change of its evidence comes with Event::Updated.
    fn test_proposal(&mut self, _identity: proposal::Identity) -> Result<(), String> {
        Err("This client cannot test proposals.".into())
    }

    /// Ask the test of this change to stop. Repeated calls are harmless.
    fn stop_proposal_test(&mut self, _identity: &proposal::Identity) {}

    /// A credential-free Terminal command to preview a Cloud flow for this sealed change.
    /// Called on draw and again on copy. Neither call starts a flow or sends any data.
    fn cloud_flow_command(&self, _identity: &proposal::Identity) -> Option<String> {
        None
    }
}

/// Restorable instruction or follow-up. Offsets are ordered UTF-16 code unit offsets.
/// The selected route records the exact catalog terms the person saw.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Draft {
    pub text: String,
    /// The text is only a new message. Never send it as a replacement, even after reconnecting.
    pub follow_up: bool,
    pub selection: Range<usize>,
    pub reversed: bool,
    pub revision: Option<u64>,
    /// Repository identity and base commit.
    pub target: Option<(String, String)>,
    pub route: Option<Route>,
    pub line: Option<Reference>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Reference {
    pub digest: String,
    /// One-based line in the exact unified diff, including its headers.
    pub line: usize,
}

#[derive(Clone, PartialEq, Eq)]
pub enum Microphone {
    Unavailable(String),
    NeedsPermission,
    Requesting,
    Denied(String),
    Ready,
}

pub enum Speech {
    Listening,
    Partial(String),
    /// Capture is now off. Deliver a single final, including on manual stop.
    Final(String),
    Failed(String),
}

pub enum Event<T> {
    /// Projection, connection or microphone capability changed.
    Updated,
    Accepted {
        ticket: T,
        task: String,
    },
    Refused {
        ticket: T,
        detail: String,
    },
    Unknown(T),
    /// Only complete, digest-verified UTF-8 text. Return an error on interruption.
    Text {
        ticket: T,
        result: Result<String, String>,
    },
    Found {
        ticket: T,
        result: Result<studio_model::Found, String>,
    },
    Saved {
        task: Option<String>,
        sequence: u64,
        result: Result<(), String>,
    },
    Speech {
        id: u64,
        event: Speech,
    },
    Spoken {
        id: u64,
        result: Result<(), String>,
    },
    /// One sentence for the person. The words after `Run: ` are a command, which the page can copy.
    Notice(String),
    /// An answer about Surfaces: the catalog, a preview, a flow's request or its result.
    Surface(surface::Reply),
}

type Key = Option<String>;
type Cx<'a, P> = Context<'a, WorkingPage<P>>;

#[derive(Default)]
struct Place {
    draft: Draft,
    stash: Vec<Draft>,
    prompts: prompts::History,
    /// A queue edit has its own undo history and never enters the saved draft.
    queue_edit: Option<Box<controls::queue::QueueEdit>>,
    /// The instruction that the page filled in by itself.
    given: Draft,
    /// Offer Retry once per failed revision. The person can still choose Follow up.
    failed_revision: Option<u64>,
    surface: ScrollHandle,
    dock: ScrollHandle,
    reader: Reader,
    details_open: bool,
    checklist_added: Option<editor::Token>,
    diff: UniformListScrollHandle,
    diff_cursor: usize,
    message: Option<String>,
    transcript: Option<String>,
    heard: Option<voice::Heard>,
    storage: Option<(u64, Storage)>,
}

enum Storage {
    Queued,
    Saved,
    Failed(String),
}

impl Place {
    fn open(port: &impl Port, key: &Key) -> Self {
        let task = key.as_deref().and_then(|id| port.model().task(id));
        // Every edit of a task names its revision. See `WorkingPage::save` for one that does not.
        let edited = port.restore(key.as_deref()).filter(|kept| match key {
            Some(_) => kept.revision.is_some(),
            None => !kept.follow_up,
        });
        let given = task.map_or_else(Draft::default, |t| match &edited {
            Some(saved) => Draft::for_mode(t, port.model(), saved.follow_up),
            None => Draft::for_task(t, port.model()),
        });
        Self {
            stash: port.restore_stash(key.as_deref()),
            draft: edited.unwrap_or_else(|| given.clone()),
            given,
            ..Self::default()
        }
    }

    fn fill(&mut self, given: Draft) {
        self.draft = given.clone();
        self.given = given;
    }

    /// With one repository or one model there is nothing to choose. After a change the person looks
    /// again, unless the request is still empty.
    fn choose_only(&mut self, model: &Model) {
        let draft = &mut self.draft;
        let empty = draft.text.is_empty() && self.transcript.is_none();
        if let [repo] = model.repos()
            && repo.ready
            && (empty || draft.target.is_none())
        {
            draft.target = Some((repo.id.clone(), repo.base.clone()));
        }
        if let Some(route) = only_model(model)
            && route.ready
            && (empty || draft.route.is_none())
        {
            draft.route = Some(route.clone());
        }
    }

    /// Whether the person has changed anything. Moving the caret changes nothing.
    fn edited(&self) -> bool {
        let (now, given) = (&self.draft, &self.given);
        now.text != given.text
            || now.follow_up != given.follow_up
            || now.revision != given.revision
            || now.target != given.target
            || now.route != given.route
            || now.line != given.line
    }
}

/// Space for the message itself, after the host's UTF-8 separator.
fn follow_up_room(task: &Task, limit: usize) -> usize {
    limit.saturating_sub(task.text.len() + FOLLOW_UP_SEPARATOR.len())
}

/// The bytes that a send carrying the Tray may hold, decided from the same key and task that
/// choose its command. Only new work and a follow-up of a listed task carry the Tray. An edit of
/// a task's full request sends the person's words alone, and a task that is no longer listed
/// gets no send, so neither may take a Tray that would then count as sent.
fn tray_room(key: &Key, task: Option<&Task>, follow_up: bool) -> Result<usize, &'static str> {
    match (key, task) {
        (None, _) => Ok(MAX_TEXT_BYTES),
        (Some(id), Some(task)) if follow_up && task.id == *id => {
            Ok(follow_up_room(task, MAX_TEXT_BYTES))
        }
        (Some(_), None) => Err("This task is no longer listed."),
        (Some(_), Some(_)) => Err(working_set::view::TRAY_NEEDS_FOLLOW_UP),
    }
}

const EDITOR_LIMIT: &str = "Shorten the follow-up to fit both in the 64 KiB editor.";

impl Draft {
    fn oversized(&self) -> bool {
        self.text.len() > studio_composer::MAX_BYTES
    }

    fn for_task(task: &Task, model: &Model) -> Self {
        let follow_up = task.phase != Phase::Failed && model.can_draft_follow_up(task);
        Self::for_mode(task, model, follow_up)
    }

    fn for_mode(task: &Task, model: &Model, follow_up: bool) -> Self {
        let text = if follow_up { "" } else { &task.text };
        let end = text.encode_utf16().count();
        Self {
            revision: Some(task.revision),
            target: Some((task.plan.repo.clone(), task.plan.base.clone())),
            follow_up,
            text: text.to_owned(),
            selection: end..end,
            route: model
                .route(&task.plan.route.id)
                .filter(|r| r.provider == task.plan.route.provider)
                .cloned(),
            ..Self::default()
        }
    }

    fn has_edits(&self, task: &Task) -> bool {
        if self.follow_up {
            !self.text.is_empty()
        } else {
            self.text != task.text
        }
    }

    fn stopped_turn(&self, task: &Task) -> bool {
        self.follow_up && task.phase == Phase::Stopped && !self.text.is_empty()
    }

    /// The same words keep the caret where the person left it.
    fn keep_caret(&mut self, old: &Self) {
        if self.text == old.text {
            self.selection = old.selection.clone();
            self.reversed = old.reversed;
        }
    }

    fn bound_to(&self, task: &Task) -> bool {
        self.revision == Some(task.revision)
            && self
                .target
                .as_ref()
                .is_some_and(|(id, base)| *id == task.plan.repo && *base == task.plan.base)
    }

    fn chosen<'a>(&self, model: &'a Model) -> Option<&'a Route> {
        let selected = self.route.as_ref()?;
        model
            .route(&selected.id)
            .filter(|live| live.is_choice(selected) && runnable(live))
    }
}

fn works(route: &Route) -> bool {
    matches!(route.role, Role::Build | Role::Ui)
}

fn only_model(model: &Model) -> Option<&Route> {
    let mut models = model.routes().iter().filter(|route| works(route));
    models.next().filter(|_| models.next().is_none())
}

fn runnable(route: &Route) -> bool {
    route.ready && works(route)
}

enum Sheet {
    Commands(palette::Palette),
    Work,
    Repos,
    Models,
    Permission,
    ChatGpt,
    VoiceModels,
    Confirm(Box<Confirmation>),
    /// Choose, preview, install or reset the layout of this window.
    Layouts,
    SurfaceInstall(Box<surface::page::Install>),
    /// A Surface flow asks to run one command. Only Run starts it.
    SurfaceAsk(Box<surface::page::Ask>),
    SurfaceProblems,
    /// Quitting would lose something in a layout. It keeps what had the keyboard before.
    Leave(Option<FocusHandle>),
}

struct Recording {
    id: u64,
    key: Key,
    revision: Option<u64>,
    decision: Option<String>,
    candidate: Option<(String, String)>,
    target: Option<(String, String)>,
    line: Option<Reference>,
    token: editor::Token,
    voice_scope: Option<voice::Scope>,
    held: bool,
    listening: bool,
    stopping: bool,
    partial: String,
    moved: bool,
}

impl Recording {
    fn still_bound(&self, key: &Key, draft: &Draft, task: Option<&Task>) -> bool {
        !self.moved
            && self.key == *key
            && self.target == draft.target
            && self.line == draft.line
            && task.map(|t| t.revision) == self.revision
            && task.is_none_or(|t| draft.bound_to(t))
            && question(task) == self.decision.as_deref()
            && task
                .and_then(|t| t.candidate.as_ref())
                .map(|c| (&c.digest, &c.diff))
                == self.candidate.as_ref().map(|(id, diff)| (id, diff))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Delivery {
    Now,
    After,
}

enum Intent {
    Submit(Box<Draft>),
    Queue(Box<Draft>),
    ReplaceQueued { ticket: String, text: String },
    Unqueue(String),
    Stop,
    Recheck,
    Propose,
    Deny,
    Press,
}

struct Pending<T> {
    ticket: T,
    key: Key,
    intent: Intent,
    rev: Option<u64>,
    accepted: Option<String>,
    /// What this send took from the Tray and the exact text it carried. It settles only once
    /// the host accepts the send.
    tray: Option<Box<(working_set::desk::Carried, String)>>,
}

// Only first-run drafts have an entry point to the platform's setup view.
// A fresh view on each visit cannot retain account or source approvals.
type OpenSetup<P> = dyn Fn(&mut Window, &mut Context<WorkingPage<P>>) -> gpui::AnyView;

struct LocalDraft<P: Port> {
    open: Box<OpenSetup<P>>,
    setup: Option<gpui::AnyView>,
}

/// A durable host projection plus transient, per-task view state.
/// No work is launched from a render or a speech callback.
pub struct WorkingPage<P: Port> {
    port: Rc<RefCell<P>>,
    local_draft: Option<LocalDraft<P>>,
    editor: Editor,
    search: Editor,
    root: FocusHandle,
    heading: FocusHandle,
    rail_focus: FocusHandle,
    diff_focus: FocusHandle,
    sheet: Option<Sheet>,
    dialog: ScrollHandle,
    key: Key,
    here: Place,
    history: HashMap<Key, Place>,
    back: Vec<Key>,
    forward: Vec<Key>,
    rail: UniformListScrollHandle,
    rail_cursor: usize,
    rail_hidden: bool,
    #[cfg(unix)]
    terminal: terminal::Dock,
    waiting: usize,
    workspace: Workspace<P::Ticket>,
    files: Option<files::Browser<P::Ticket>>,
    pinned: std::collections::HashSet<String>,
    needs_you: bool,
    filtered: Option<Vec<usize>>,
    requests: Vec<Pending<P::Ticket>>,
    blob: Option<(P::Ticket, String)>,
    failed_blob: Option<String>,
    diff: Option<Diff>,
    chatgpt: chatgpt::Panel,
    recording: Option<Recording>,
    reading: Option<spoken::Playback>,
    speaker_focus: FocusHandle,
    sequence: u64,
    notice: Option<String>,
    /// The person opened the folded request of this task.
    whole: bool,
    earlier_turns: bool,
    surfaces: surface::page::Surfaces,
    working: working_set::view::Working<P::Ticket>,
}

impl<P: Port> WorkingPage<P> {
    pub fn new(port: Rc<RefCell<P>>, window: &mut Window, cx: &mut Cx<P>) -> Self {
        // Resolve the destination once, before loading any draft. Reconnects
        // and later snapshots must never switch the person to another task.
        let rail = UniformListScrollHandle::new();
        let mut rail_cursor = 0;
        let mut key = None;
        if controls::browser(cx) {
            let mut live = port.borrow_mut();
            let model = live.model();
            if model.is_live()
                && model.door() == Some(Door::Person)
                && let Some(id) = live.selected_task()
            {
                if let Some(ix) = model.tasks().iter().position(|task| task.id == id) {
                    key = Some(id);
                    rail_cursor = ix;
                    rail.scroll_to_item(ix, gpui::ScrollStrategy::Nearest);
                } else {
                    live.remember_task(None);
                }
            }
        }
        let here = Place::open(&*port.borrow(), &key);
        let editor = Editor::new(false, window, cx);
        let search = Editor::new(true, window, cx);
        cx.observe_window_activation(window, |page, window, cx| {
            if window.is_window_active() {
                page.refresh_chatgpt_on_return(window, cx);
            } else {
                page.deactivate(window, cx);
            }
        })
        .detach();
        cx.observe_window_visibility(window, |page, visibility, window, cx| {
            if visibility.is_visible() {
                page.refresh_chatgpt_on_return(window, cx);
            } else {
                page.deactivate(window, cx);
            }
        })
        .detach();
        // A control can disappear once it is used. The keyboard then continues from the page.
        cx.on_focus_lost(window, |page, window, cx| {
            if page.setup_view().is_some() {
                return;
            }
            if page.recording.as_ref().is_some_and(|r| r.stopping) {
                // The person pressed Stop, so they still wait for their words in this draft.
                page.editor.focus(window, cx);
            } else {
                page.deactivate(window, cx);
                window.focus(&page.root, cx);
            }
        })
        .detach();
        cx.on_release(|page, _| page.interrupt()).detach();
        // The close button of the window asks here. `window::may_quit` and `window::close` ask for
        // the menu and its shortcuts. A browser tab has its own rules and saves no layout state.
        if !controls::browser(cx) {
            let page = cx.weak_entity();
            window.on_window_should_close(cx, move |window, cx| {
                page.update(cx, |page, cx| page.may_leave(window, cx))
                    .unwrap_or(true)
            });
        }
        #[cfg(unix)]
        let terminal = terminal::Dock::new(port.borrow().terminal_directory());
        // Holding Option while Studio opens starts in Studio's own layout.
        let surfaces =
            surface::page::Surfaces::new(port.borrow().surfaces(), window.modifiers().alt);
        let working = Self::working_new(&port.borrow(), window, cx);
        let mut page = Self {
            surfaces,
            working,
            #[cfg(unix)]
            terminal,
            port,
            local_draft: None,
            here,
            editor,
            search,
            root: cx.focus_handle(),
            heading: cx.focus_handle(),
            rail_focus: cx.focus_handle().tab_stop(true),
            diff_focus: cx.focus_handle().tab_stop(true),
            sheet: None,
            dialog: ScrollHandle::new(),
            key,
            history: HashMap::new(),
            back: Vec::new(),
            forward: Vec::new(),
            rail,
            rail_cursor,
            rail_hidden: false,
            waiting: 0,
            workspace: Workspace::new(cx),
            files: None,
            pinned: Default::default(),
            needs_you: false,
            filtered: None,
            requests: Vec::new(),
            blob: None,
            failed_blob: None,
            diff: None,
            chatgpt: chatgpt::Panel::default(),
            recording: None,
            reading: None,
            speaker_focus: cx.focus_handle().tab_stop(true),
            sequence: 0,
            notice: None,
            whole: false,
            earlier_turns: false,
        };
        page.filter(cx);
        page.load_editor(window, cx);
        page.editor.focus(window, cx);
        page
    }

    /// Opt in only when the person opened a draft before configuring a host.
    /// This is independent of connection status, including real disconnects.
    pub fn with_local_setup(
        mut self,
        open: impl Fn(&mut Window, &mut Context<Self>) -> gpui::AnyView + 'static,
    ) -> Self {
        self.local_draft = Some(LocalDraft {
            open: Box::new(open),
            setup: None,
        });
        self
    }

    fn setup_view(&self) -> Option<&gpui::AnyView> {
        self.local_draft.as_ref()?.setup.as_ref()
    }

    fn open_setup(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        if self.local_draft.is_none()
            || self.setup_view().is_some()
            || self.editor.marked(cx)
            || self.search.marked(cx)
            || self.change_marked(cx)
            || self.files_marked(cx)
        {
            return;
        }
        // The editor, undo history, save acknowledgements and voice session stay
        // attached to this window. Only the displayed view changes.
        self.interrupt();
        self.changed(cx);
        self.sheet = None;
        if let Some(draft) = self.local_draft.as_mut() {
            draft.setup = Some((draft.open)(w, cx));
        }
        cx.notify();
    }

    /// Return to the same draft. Only a completed settings write connects it.
    pub fn finish_setup(&mut self, saved: bool, w: &mut Window, cx: &mut Context<Self>) {
        let Some(local) = &mut self.local_draft else {
            return;
        };
        if local.setup.take().is_none() {
            return;
        }
        if saved {
            self.local_draft = None;
            self.notice = self.port.borrow_mut().reconnect().err();
        }
        if self.here.draft.oversized() {
            w.focus(&self.root, cx);
        } else {
            self.editor.focus(w, cx);
        }
        cx.notify();
    }

    /// Call on the main thread, after releasing any borrow of the port.
    pub fn observe(&mut self, event: Event<P::Ticket>, window: &mut Window, cx: &mut Cx<P>) {
        if self
            .workspace
            .layout_event(&event, self.port.borrow().model())
        {
            cx.notify();
            return;
        }
        let refresh = matches!(event, Event::Updated | Event::Surface(_));
        match event {
            Event::Updated => {
                self.filter(cx);
                self.reconcile(window, cx);
                self.check_context(window, cx);
                self.check_playback();
                self.chatgpt.check_host(self.port.borrow().model());
            }
            Event::Found { ticket, result } if self.working.owns(ticket) => {
                self.working_found(ticket, result, window, cx);
            }
            Event::Text { ticket, result } if self.working.owns(ticket) => {
                self.working_read_text(ticket, result, cx);
            }
            Event::Accepted { ticket, task } => {
                if let Some(pending) = self.requests.iter_mut().find(|p| p.ticket == ticket) {
                    pending.accepted = Some(task);
                    self.reconcile(window, cx);
                }
            }
            Event::Refused { ticket, detail } => {
                self.failed(ticket, detail);
                self.follow(window, cx);
            }
            Event::Unknown(ticket) => {
                let detail =
                    "Outcome unknown. Check the latest work before repeating this request.";
                self.failed(ticket, detail.into());
                self.follow(window, cx);
            }
            Event::Found { ticket, result } if self.workspace.waiting_for_apps(ticket) => {
                self.found_apps(result, window);
            }
            Event::Found { ticket, result } if self.workspace.waiting_for_request(ticket) => {
                self.found_request(result, window);
            }
            Event::Found { ticket, result } => self.found(ticket, result, window, cx),
            Event::Text { ticket, result } => self.received_text(ticket, result, cx),
            Event::Saved {
                task,
                sequence,
                result,
            } => {
                if let Some(place) = self.place_mut(&task)
                    && let Some((current, status)) = &mut place.storage
                    && *current == sequence
                {
                    *status = result.map_or_else(Storage::Failed, |_| Storage::Saved);
                }
            }
            Event::Speech { id, event } => self.speech(id, event, window, cx),
            Event::Spoken { id, result } => self.spoken(id, result),
            Event::Notice(message) => self.notice = Some(message),
            Event::Surface(reply) => self.surface_event(reply, window, cx),
        }
        if refresh {
            self.working_refresh(cx);
        }
        cx.notify();
    }

    fn place_mut(&mut self, key: &Key) -> Option<&mut Place> {
        if *key == self.key {
            Some(&mut self.here)
        } else {
            self.history.get_mut(key)
        }
    }

    fn save(&mut self, key: &Key) {
        self.sequence += 1;
        let sequence = self.sequence;
        let port = self.port.clone();
        if let Some(place) = self.place_mut(key) {
            if place.draft.oversized() {
                return;
            }
            // An instruction that nobody edited is not kept. The task has its current text.
            let nothing = Draft::default();
            let draft = if key.is_some() && !place.edited() {
                &nothing
            } else {
                &place.draft
            };
            let result =
                port.borrow_mut()
                    .save_with_stash(key.as_deref(), draft, &place.stash, sequence);
            place.storage = Some((
                sequence,
                result.map_or_else(Storage::Failed, |_| Storage::Queued),
            ));
        }
    }

    fn changed(&mut self, cx: &mut Cx<P>) {
        if !self.here.draft.oversized()
            && !self.editor.marked(cx)
            && self.editor.sync(&mut self.here.draft, cx)
        {
            self.save(&self.key.clone());
        }
        cx.notify();
    }

    fn editing_phrase(&self, cx: &App) -> bool {
        matches!(&self.sheet, Some(Sheet::Commands(p)) if p.field.read(cx).is_composing())
            || self.files_marked(cx)
            || self.editor.marked(cx)
            || self.search.marked(cx)
            || self.here.queue_edit.as_ref().is_some_and(|e| e.marked(cx))
    }

    fn show(&mut self, sheet: Option<Sheet>, window: &mut Window, cx: &mut Cx<P>) {
        if self.local_draft.is_some() && matches!(sheet, Some(Sheet::Repos | Sheet::Models)) {
            self.open_setup(window, cx);
            return;
        }
        if self.editing_phrase(cx) {
            return;
        }
        self.interrupt();
        if matches!(sheet, Some(Sheet::Repos)) {
            // The list's selection belongs to this repository, so it closes with the list.
            self.files = None;
            self.working.browse.clear();
        }
        self.workspace.clear_request();
        self.workspace.cancel_loading_apps();
        self.dialog = ScrollHandle::new();
        // Another sheet can cover a request to run a command. It waits for the person again.
        if let Some(Sheet::SurfaceAsk(ask)) =
            self.sheet.take_if(|s| matches!(s, Sheet::SurfaceAsk(_)))
        {
            self.surfaces.asks.push_front(*ask);
        }
        self.sheet = sheet;
        match self.sheet {
            Some(Sheet::Work) => self.search.focus(window, cx),
            Some(Sheet::Commands(ref palette)) => window.focus(&palette.field.focus_handle(cx), cx),
            Some(_) => window.focus(&self.heading, cx),
            None => {
                if let Some(edit) = &self.here.queue_edit {
                    window.focus(&edit.field.focus_handle(cx), cx);
                } else {
                    self.editor.focus(window, cx);
                }
            }
        }
        self.filter(cx);
        cx.notify();
    }

    fn deactivate(&mut self, window: &mut Window, cx: &mut Cx<P>) {
        if !window.is_window_active() || !window.is_visible() {
            self.chatgpt.leave_foreground();
        }
        self.interrupt();
        if matches!(self.sheet, Some(Sheet::Confirm(_))) {
            self.show(None, window, cx);
        }
        cx.notify();
    }

    fn go(&mut self, key: Key, window: &mut Window, cx: &mut Cx<P>) {
        if self.editing_phrase(cx) {
            return;
        }
        self.files = None;
        if key != self.key {
            self.back.push(self.key.clone());
            self.forward.clear();
            self.visit(key, window, cx);
        } else {
            self.show(None, window, cx);
        }
    }

    fn travel(&mut self, back: bool, window: &mut Window, cx: &mut Cx<P>) {
        if self.editing_phrase(cx) || self.sheet.is_some() {
            return;
        }
        if back && (self.leave_files(window, cx) || self.leave_reader(window, cx)) {
            return;
        }
        let (from, to) = if back {
            (&mut self.back, &mut self.forward)
        } else {
            (&mut self.forward, &mut self.back)
        };
        if let Some(key) = from.pop() {
            to.push(self.key.clone());
            self.visit(key, window, cx);
        }
    }

    fn visit(&mut self, key: Key, window: &mut Window, cx: &mut Cx<P>) {
        self.interrupt();
        self.changed(cx);
        let place = self
            .history
            .remove(&key)
            .unwrap_or_else(|| Place::open(&*self.port.borrow(), &key));
        self.history.insert(
            std::mem::replace(&mut self.key, key),
            std::mem::replace(&mut self.here, place),
        );
        if controls::browser(cx) {
            self.port.borrow_mut().remember_task(self.key.as_deref());
        }
        self.files = None;
        self.workspace.close();
        self.whole = false;
        self.earlier_turns = false;
        self.load_editor(window, cx);
        self.show(None, window, cx);
        self.check_context(window, cx);
    }

    fn current<'a>(&self, model: &'a Model) -> Option<&'a Task> {
        self.key.as_deref().and_then(|id| model.task(id))
    }

    fn load_editor(&self, window: &mut Window, cx: &mut App) {
        let draft = &self.here.draft;
        let full = draft.follow_up
            && self
                .current(self.port.borrow().model())
                .is_some_and(|task| {
                    draft.bound_to(task) && follow_up_room(task, MAX_TEXT_BYTES) == 0
                });
        self.editor.load(draft, full, window, cx);
    }

    /// Another surface can change the request. The page shows the new one unless the person edited
    /// the old one, which is theirs to resolve.
    fn follow(&mut self, window: &mut Window, cx: &mut Cx<P>) {
        // `reconcile` settles what this page sent, and it compares the draft with that.
        let sent = |p: &Pending<_>| {
            p.key == self.key && matches!(p.intent, Intent::Submit(_) | Intent::Queue(_))
        };
        if self.editor.marked(cx) || self.recording.is_some() || self.requests.iter().any(sent) {
            return;
        }
        self.changed(cx);
        let next = {
            let live = self.port.borrow();
            let model = live.model();
            if self.key.is_none()
                && model.is_live()
                && !matches!(
                    self.sheet,
                    Some(Sheet::Models | Sheet::ChatGpt | Sheet::VoiceModels)
                )
            {
                self.here.choose_only(model);
            }
            let current = self.current(model);
            // Recovery can go through Unknown or arrive directly at Failed.
            // Give both paths the same default without undoing a later mode switch.
            let offer_retry = match current {
                Some(task) if model.is_live() && task.phase == Phase::Failed => {
                    self.here.failed_revision.replace(task.revision) != Some(task.revision)
                }
                _ => false,
            };
            current.and_then(|task| {
                let draft = &self.here.draft;
                let closed = model.is_live()
                    && draft.follow_up
                    && (offer_retry || !model.can_draft_follow_up(task));
                if (draft.bound_to(task) && !closed) || self.here.edited() {
                    return None;
                }
                // Someone editing the whole instruction stays in that mode across remote edits.
                let mut next = Draft::for_mode(task, model, draft.follow_up && !closed);
                if closed && draft.bound_to(task) {
                    // A stop can arrive with new terms under the same route ID.
                    // Changing composer mode is not consent to those terms.
                    next.route.clone_from(&draft.route);
                }
                Some(next)
            })
        };
        if let Some(mut next) = next {
            next.keep_caret(&self.here.draft);
            self.here.fill(next);
            self.load_editor(window, cx);
        }
    }

    fn check_context(&mut self, window: &mut Window, cx: &mut Cx<P>) {
        self.follow(window, cx);
        let port = self.port.clone();
        let live = port.borrow();
        let model = live.model();
        let task = self.current(model);
        self.check_files(model, window, cx);
        if self.here.reader.revision != task.map(|t| t.revision) {
            self.whole = false;
            self.earlier_turns = false;
            self.here.surface.set_offset(Default::default());
        }
        self.workspace.follow(task, model, &mut self.here);
        let digest = task
            .and_then(|t| t.candidate.as_ref())
            .map(|c| c.diff.as_str());
        let invalid = match &self.sheet {
            Some(Sheet::Confirm(open)) if !self.confirmation_current(open, model, cx) => {
                Some(open.stale_message())
            }
            _ => None,
        };
        // A disconnected or replaced workspace cannot revive a pending voice shortcut.
        if let Some(r) = &mut self.recording
            && r.voice_scope != voice::Scope::current(model, &self.here.draft)
        {
            r.voice_scope = None;
        }
        let stop = self.recording.as_ref().is_some_and(|r| {
            live.microphone() != Microphone::Ready
                || !r.still_bound(&self.key, &self.here.draft, task)
        });
        if self
            .blob
            .as_ref()
            .is_some_and(|(_, d)| Some(d.as_str()) != digest)
        {
            self.blob = None;
            self.workspace.indexing = None;
        }
        if self
            .diff
            .as_ref()
            .is_some_and(|d| Some(d.digest.as_str()) != digest)
        {
            self.diff = None;
        }
        let request = digest.filter(|d| {
            model.is_live()
                && self.blob.is_none()
                && self.failed_blob.as_deref() != Some(*d)
                && self.diff.as_ref().is_none_or(|diff| diff.digest != *d)
        });
        let request = request.map(str::to_owned);
        drop(live);
        if stop {
            self.interrupt();
        }
        if let Some(message) = invalid {
            self.show(None, window, cx);
            self.here.message = Some(message.into());
        }
        if let Some(digest) = request {
            self.load_diff(digest);
        }
    }

    fn load_diff(&mut self, digest: String) {
        match self.port.borrow_mut().read_text(&digest) {
            Ok(ticket) => {
                self.failed_blob = None;
                self.blob = Some((ticket, digest));
            }
            Err(message) => {
                self.failed_blob = Some(digest);
                self.here.message = Some(message);
            }
        }
    }

    fn busy(&self) -> bool {
        self.requests.iter().any(|p| p.key == self.key)
    }

    fn follow_up_limit(&self, model: &Model) -> Option<&'static str> {
        let draft = &self.here.draft;
        let task = self.current(model)?;
        if !draft.follow_up || !draft.bound_to(task) || task.queued.is_some() {
            return None;
        }
        // Before dictation, check that even one byte could be sent.
        if draft.text.len().max(1) <= follow_up_room(task, MAX_TEXT_BYTES) {
            return None;
        }
        if draft.text.len() > follow_up_room(task, studio_composer::MAX_BYTES) {
            return Some(EDITOR_LIMIT);
        }
        // A queue-only host closes the queue at Review. The unsent message
        // can still be carried into a correction on this same revision.
        let retained_in_review = task.phase == Phase::Review
            && !draft.text.is_empty()
            && model.supports_queue()
            && task.decision.is_none()
            && !task.stop_requested
            && task.applied.is_none()
            && !task
                .runs
                .iter()
                .any(|run| run.flow == studio_model::Flow::Apply);
        if files::incomplete_scope(task) || !(model.can_draft_follow_up(task) || retained_in_review)
        {
            return None;
        }
        Some(if draft.text.is_empty() {
            "Edit the request to make room within 16 KiB."
        } else {
            "Edit the full request to fit 16 KiB. Your follow-up stays in the draft."
        })
    }

    fn blocked<'a>(&self, model: &'a Model, delivery: Delivery, cx: &App) -> Option<&'a str> {
        let draft = &self.here.draft;
        if self.recording.is_some() {
            return Some("Finish dictation and review your words.");
        }
        if self.here.transcript.is_some() {
            return Some("Insert or discard your transcript first.");
        }
        if draft.line.is_some() {
            return Some("Insert the line reference or clear the selection.");
        }
        if self.editor.marked(cx) {
            return Some("Finish editing this phrase.");
        }
        if self.busy() {
            return Some("Waiting for the host…");
        }
        if self.here.queue_edit.is_some() {
            return Some("Finish editing the queued follow-up first.");
        }
        if let Some(queued) = self.current(model).and_then(|task| task.queued.as_ref()) {
            return Some(if queued.held {
                "Remove the held follow-up before sending another request."
            } else {
                "Wait for the queued follow-up or remove it first."
            });
        }
        if let Some(reason) = self.follow_up_limit(model) {
            return Some(reason);
        }
        if draft
            .text
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()
        {
            return Some(if draft.follow_up {
                if controls::browser(cx) {
                    "Write a follow-up."
                } else {
                    "Dictate or type a follow-up."
                }
            } else {
                "Describe what should change."
            });
        }
        if draft.text.len() > MAX_TEXT_BYTES {
            return Some("Shorten this request to 16 KiB.");
        }
        if self.local_draft.is_some() {
            return Some("Set up a repository and model to start work.");
        }
        if !model.is_live() {
            return Some("Reconnect to send your request.");
        }
        if let Some(task) = self.current(model) {
            if !draft.bound_to(task) {
                return Some("Review the new revision before sending.");
            }
            if files::needs_scope_edit(task, draft) {
                return Some(files::EDIT_SCOPE);
            }
            if task.phase == Phase::Unknown {
                return Some(
                    if review::CheckIssue::of(task) == Some(review::CheckIssue::Unknown) {
                        "Check the Cloudflare job in cfbox. This task is on hold."
                    } else {
                        "An earlier outcome is unknown. This task is on hold."
                    },
                );
            }
            if draft.follow_up {
                if delivery == Delivery::After && !model.allows_queue(task) {
                    return Some("Nothing can be queued now. Your message is still here.");
                }
                if delivery == Delivery::Now && !model.allows_follow_up(task) {
                    return Some("Follow-ups are unavailable. Your message is still here.");
                }
                if draft.text.contains("[Source ") {
                    return Some("Edit the full request to change source references.");
                }
                if draft.route.as_ref().is_some_and(|route| {
                    route.id != task.plan.route.id || route.provider != task.plan.route.provider
                }) {
                    return Some("Use the same model for a follow-up.");
                }
            } else if task.text == draft.text
                && !matches!(task.phase, Phase::Failed | Phase::Stopped)
            {
                return Some("Edit the full instruction to change this work.");
            }
            if matches!(task.phase, Phase::Applying | Phase::Stopping) {
                return Some("Wait for the host to resolve the current work.");
            }
        } else {
            if self.key.is_some() {
                return Some("This task is no longer listed.");
            }
            let Some((repo, base)) = &draft.target else {
                return Some("Choose a repository to start.");
            };
            if model.repo(repo).is_none_or(|r| !r.ready || r.base != *base) {
                return Some("Review the repository and choose its current base.");
            }
        }
        if draft.chosen(model).is_none() {
            // The model that the person means knows best what is missing.
            let meant = draft.route.as_ref().and_then(|r| model.route(&r.id));
            let reason = meant
                .or_else(|| only_model(model))
                .and_then(|r| r.reason.as_deref());
            let choose = "Choose a ready model for implementation or interface work.";
            return Some(reason.unwrap_or(choose));
        }
        None
    }

    fn submit(&mut self, delivery: Delivery, window: &mut Window, cx: &mut Cx<P>) {
        if self.sheet.is_some() || self.editor.marked(cx) || self.here.queue_edit.is_some() {
            return;
        }
        self.changed(cx);
        if let Some(reason) = self.blocked(self.port.borrow().model(), delivery, cx) {
            // These notices track the live ticket or draft. Don't leave a
            // sticky copy when the person removes the ticket or fixes the scope.
            if reason != files::EDIT_SCOPE
                && self.follow_up_limit(self.port.borrow().model()) != Some(reason)
                && self
                    .current(self.port.borrow().model())
                    .is_none_or(|t| t.queued.is_none())
            {
                self.here.message = Some(reason.into());
            }
            return;
        }
        let draft = self.here.draft.clone();
        let Some(route) = draft.route.as_ref() else {
            return;
        };
        let Some((repo, base)) = &draft.target else {
            return;
        };
        // The Tray rides with new work and follow-ups. A host that takes it beside the person's
        // own words gets both apart, so neither uses the other's space. An older one gets it
        // after the words, in the same 16 KiB. An empty Tray leaves the text exactly as typed.
        let beside = self.port.borrow().model().supports_tray();
        let composed = if beside {
            self.working_attach().map(|found| match found {
                Some((contents, carried)) => (draft.text.clone(), Some(carried), Some(contents)),
                None => (draft.text.clone(), None, None),
            })
        } else {
            self.working_compose(&draft.text)
                .map(|(text, tray)| (text, tray, None))
        };
        let (text, tray, contents) = match composed {
            Ok(composed) => composed,
            Err(reason) => {
                self.here.message = Some(reason);
                return;
            }
        };
        let with_tray = |command| match &contents {
            Some(tray) => Command::WithTray {
                tray,
                command: Box::new(command),
            },
            None => command,
        };
        if tray.is_some() {
            // An edit of a task's full request carries no Tray. A follow-up whose request
            // already fills the limit has no room, which is the size sentence.
            let room = {
                let live = self.port.borrow();
                tray_room(&self.key, self.current(live.model()), draft.follow_up)
            };
            let room = match room {
                Ok(room) => room,
                Err(why) => {
                    self.here.message = Some(why.into());
                    return;
                }
            };
            if !beside && text.len() > room {
                self.here.message = Some(
                    "With the Tray this request is over 16 KiB. Use Fit or exclude files.".into(),
                );
                return;
            }
        }
        let before = self.requests.len();
        if delivery == Delivery::After {
            let (Some(task), Some(revision), true) = (&self.key, draft.revision, draft.follow_up)
            else {
                return;
            };
            self.enqueue(
                with_tray(Command::Queue {
                    expect: Subject {
                        task: task.clone(),
                        revision,
                    },
                    route: &route.id,
                    text: &text,
                }),
                Intent::Queue(Box::new(draft.clone())),
                cx,
            );
            self.attach_tray(before, tray, &draft.text);
            return;
        }
        let command = if let (Some(task), Some(revision)) = (&self.key, draft.revision) {
            let expect = Subject {
                task: task.clone(),
                revision,
            };
            if draft.follow_up {
                Command::FollowUp {
                    expect,
                    route: &route.id,
                    text: &text,
                }
            } else if self
                .current(self.port.borrow().model())
                .is_some_and(|t| draft.has_edits(t))
            {
                self.review_correction(window, cx);
                return;
            } else {
                // Only an unchanged retry can bypass the review sheet. It sends the full request
                // alone, so it never leaves with a Tray that would then count as sent.
                if tray.is_some() {
                    self.here.message = Some(working_set::view::TRAY_NEEDS_FOLLOW_UP.into());
                    return;
                }
                Command::Revise {
                    expect,
                    route: &route.id,
                    text: &draft.text,
                }
            }
        } else if self.key.is_none() && !draft.follow_up {
            Command::Start {
                repo,
                base,
                route: &route.id,
                text: &text,
            }
        } else {
            return;
        };
        self.enqueue(
            with_tray(command),
            Intent::Submit(Box::new(draft.clone())),
            cx,
        );
        self.attach_tray(before, tray, &draft.text);
    }

    /// Remembers what a send carried from the Tray, so it settles only after the host accepts.
    /// A send that the port refused at once made no request, so its Tray stays as it was. The
    /// words and the Tray are kept as one text, however they travelled, because a note counts as
    /// sent only when that text holds it.
    fn attach_tray(
        &mut self,
        before: usize,
        tray: Option<working_set::desk::Carried>,
        words: &str,
    ) {
        if let Some(carried) = tray
            && self.requests.len() > before
            && let Some(pending) = self.requests.last_mut()
        {
            let text = carried.manifest.compose(words);
            pending.tray = Some(Box::new((carried, text)));
        }
    }

    fn enqueue(&mut self, command: Command<'_>, intent: Intent, cx: &mut Cx<P>) {
        let stop = matches!(intent, Intent::Stop);
        if self
            .requests
            .iter()
            .any(|p| p.key == self.key && (!stop || matches!(p.intent, Intent::Stop)))
        {
            return;
        }
        let rev = {
            let port = self.port.borrow();
            let model = port.model();
            if !model.is_live() {
                return;
            }
            self.current(model).map(|t| t.rev)
        };
        self.silence();
        let replacing = matches!(intent, Intent::ReplaceQueued { .. });
        match self.port.borrow_mut().send(command) {
            Ok(ticket) => {
                self.requests.push(Pending {
                    ticket,
                    key: self.key.clone(),
                    intent,
                    rev,
                    accepted: None,
                    tray: None,
                });
                if !replacing {
                    self.here.message = None;
                }
            }
            Err(message) if replacing => self.here.queue_error(message),
            Err(message) => self.here.message = Some(message),
        }
        cx.notify();
    }

    fn failed(&mut self, ticket: P::Ticket, message: String) {
        if let Some(index) = self.requests.iter().position(|p| p.ticket == ticket) {
            let pending = self.requests.remove(index);
            if matches!(pending.intent, Intent::ReplaceQueued { .. }) {
                if let Some(place) = self.place_mut(&pending.key) {
                    place.queue_error(message);
                }
                if pending.key != self.key {
                    self.notice = Some(
                        "Couldn’t confirm a queued change. Return to that task to review it."
                            .into(),
                    );
                }
                return;
            }
            if let Some(place) = self.place_mut(&pending.key) {
                place.message = Some(message.clone());
            }
            if pending.key != self.key {
                self.notice = Some(message);
            }
        }
    }

    // Receipts and projection updates can arrive in either order. Never replace
    // a person's newer draft or take focus away from a different task.
    fn reconcile(&mut self, window: &mut Window, cx: &mut Cx<P>) {
        let port = self.port.clone();
        for index in (0..self.requests.len()).rev() {
            let pending = &self.requests[index];
            let Some(id) = &pending.accepted else {
                continue;
            };
            let live = port.borrow();
            let model = live.model();
            let Some(task) = model.task(id) else { continue };
            if !model.is_live() || pending.rev.is_some_and(|rev| task.rev <= rev) {
                continue;
            }
            if pending.key.as_ref().is_some_and(|key| key != id) {
                continue;
            }
            match &pending.intent {
                Intent::Submit(sent) if sent.revision.is_some_and(|rev| task.revision <= rev) => {
                    continue;
                }
                // A queue change advances the row, not the scope. A progress report
                // could have arrived before our receipt while the old ticket was still present.
                Intent::Unqueue(ticket) | Intent::ReplaceQueued { ticket, .. }
                    if task.queued.as_ref().is_some_and(|q| q.id == *ticket) =>
                {
                    continue;
                }
                // One step with no ticket cannot include our queue. Two steps could
                // already include both the accepted queue and removal on a second device.
                Intent::Queue(sent)
                    if sent.revision == Some(task.revision)
                        && task.queued.is_none()
                        && pending.rev.is_some_and(|rev| task.rev == rev + 1) =>
                {
                    continue;
                }
                _ => {}
            }
            let id = id.clone();
            let pending = self.requests.remove(index);
            if let Intent::ReplaceQueued { text, .. } = &pending.intent {
                self.finish_queue_edit(&pending.key, text, window, cx);
                continue;
            }
            // A queue receipt can arrive after Stop, bypassing the mode
            // change in follow(). The same revision keeps its reviewed terms.
            let keep_terms = matches!(&pending.intent, Intent::Queue(sent) if sent.bound_to(task));
            let (Intent::Submit(sent) | Intent::Queue(sent)) = pending.intent else {
                continue;
            };
            if let Some(place) = self.place_mut(&pending.key) {
                place.prompts.remember(&sent);
            }
            let mut next = if pending.key.is_some() {
                Draft::for_task(task, model)
            } else {
                Draft {
                    route: sent.route.clone(),
                    target: sent.target.clone(),
                    ..Draft::default()
                }
            };
            if keep_terms {
                next.route.clone_from(&sent.route);
            }
            drop(live);
            // The host accepted this send, so what it carried from the Tray now counts as sent.
            if let Some(carried) = pending.tray {
                let (carried, text) = *carried;
                self.working_sent(&pending.key, &id, &carried, &text);
            }
            let current = self.key == pending.key;
            if current && (self.editor.marked(cx) || self.recording.is_some()) {
                continue;
            }
            if current {
                self.changed(cx);
            }
            let Some(place) = self.place_mut(&pending.key) else {
                continue;
            };
            let draft = &place.draft;
            if draft.text != sent.text
                || draft.follow_up != sent.follow_up
                || draft.revision != sent.revision
                || draft.target != sent.target
                || draft.route != sent.route
                || draft.line != sent.line
            {
                place.message = Some("Earlier request accepted. Your edits are still here.".into());
                continue;
            }
            next.keep_caret(draft);
            if pending.key.is_some() {
                place.fill(next);
            } else {
                place.draft = next;
            }
            place.message = None;
            self.save(&pending.key);
            if current {
                self.load_editor(window, cx);
                if pending.key.is_some() && self.sheet.is_none() && self.files.is_none() {
                    self.editor.focus(window, cx);
                }
                if pending.key.is_none() && self.sheet.is_none() {
                    self.go(Some(id), window, cx);
                }
            }
        }
    }

    fn start_recording(&mut self, held: bool, window: &mut Window, cx: &mut Cx<P>) {
        // Capture and transcript recovery both belong to the ordinary draft.
        if self.sheet.is_some()
            || self.here.queue_edit.is_some()
            || self.busy()
            || self.recording.is_some()
            || self.here.transcript.is_some()
            || self.editor.marked(cx)
            || self.here.draft.oversized()
            || self.files_marked(cx)
            || !window.is_visible()
            || !window.is_window_active()
        {
            return;
        }
        let port = self.port.clone();
        let live = port.borrow();
        if live.microphone() != Microphone::Ready {
            return;
        }
        let task = self.current(live.model());
        if self.key.is_some() && task.is_none_or(|t| !self.here.draft.bound_to(t)) {
            self.here.message = Some("Review the current revision before dictating.".into());
            cx.notify();
            return;
        }
        self.editor.focus(window, cx);
        self.sequence += 1;
        let id = self.sequence;
        let recording = Recording {
            id,
            key: self.key.clone(),
            revision: task.map(|t| t.revision),
            decision: question(task).map(str::to_owned),
            token: self.editor.token(cx),
            voice_scope: voice::Scope::current(live.model(), &self.here.draft),
            candidate: task
                .and_then(|t| t.candidate.as_ref())
                .map(|c| (c.digest.clone(), c.diff.clone())),
            target: self.here.draft.target.clone(),
            line: self.here.draft.line.clone(),
            held,
            listening: false,
            stopping: false,
            partial: String::new(),
            moved: false,
        };
        drop(live);
        self.silence();
        match port.borrow_mut().start_listening(id) {
            Ok(()) => {
                self.here.heard = None;
                self.recording = Some(recording);
            }
            Err(message) => self.here.message = Some(message),
        }
        cx.notify();
    }

    fn stop_recording(&mut self) {
        if let Some(r) = &mut self.recording
            && !r.stopping
        {
            r.stopping = true;
            self.port.borrow_mut().stop_listening(r.id);
        }
    }

    fn interrupt(&mut self) {
        self.silence();
        if let Some(r) = &mut self.recording {
            r.moved = true;
        }
        self.stop_recording();
    }

    fn speech(&mut self, id: u64, event: Speech, window: &mut Window, cx: &mut Cx<P>) {
        let Some(r) = self.recording.as_mut().filter(|r| r.id == id) else {
            return;
        };
        match event {
            Speech::Listening => r.listening = true,
            Speech::Partial(text) => r.partial = text,
            terminal => {
                let Some(mut r) = self.recording.take() else {
                    return;
                };
                let (words, intent, error) = match terminal {
                    Speech::Final(words) => {
                        let intent = studio_model::spoken::parse(&words);
                        (words, intent, None)
                    }
                    Speech::Failed(error) => (std::mem::take(&mut r.partial), None, Some(error)),
                    _ => return,
                };
                let valid = {
                    let port = self.port.borrow();
                    let task = self.current(port.model());
                    r.still_bound(&self.key, &self.here.draft, task)
                        && window.is_window_active()
                        && window.is_visible()
                        && port.microphone() == Microphone::Ready
                        && error.is_none()
                        && r.token == self.editor.token(cx)
                        && (intent != Some(studio_model::spoken::Intent::Recap)
                            || self.editor.focused(window, cx))
                        && !self.editor.marked(cx)
                        && !self.files_marked(cx)
                        && self.sheet.is_none()
                        && self.setup_view().is_none()
                        && (intent.is_none()
                            || (r.listening
                                && r.voice_scope.is_some()
                                && r.voice_scope
                                    == voice::Scope::current(port.model(), &self.here.draft)))
                };
                if valid && let Some(intent) = intent {
                    self.voice_intent(intent, words, r.token, window, cx);
                } else if valid
                    && !words.is_empty()
                    && self.editor.insert(r.token, &words, window, cx)
                {
                    self.changed(cx);
                } else if let Some(place) = self.place_mut(&r.key) {
                    if !words.is_empty() {
                        place.transcript = Some(words);
                    }
                    if let Some(error) = error {
                        place.message = Some(error);
                    }
                    if self.key != r.key {
                        self.notice = Some(
                            "Dictation ended. Return to the previous draft to review it.".into(),
                        );
                    }
                }
                // An update may have waited for the end of the recording.
                self.follow(window, cx);
            }
        }
    }
}

fn question(task: Option<&Task>) -> Option<&str> {
    task?.decision.as_ref().map(|d| d.id.as_str())
}

impl<P: Port> Focusable for WorkingPage<P> {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.root.clone()
    }
}
