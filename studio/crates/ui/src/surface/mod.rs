//! Studio Surfaces: the working page as a configurable, declarative workflow. See
//! `protocol/SURFACES.md`.
//!
//! A Surface bundle is data that Studio interprets natively. Its layout places parts, views and
//! slots. Its views are a bounded element tree. Its bindings run local reducers, typed Studio
//! actions and declared flows, whose effects the host performs only within the grants that a
//! person approved. The coding layout itself is the compiled-in Surface `studio.coding`.
//!
//! Everything in this module except the page glue is pure Rust, so it builds for wasm as well.

pub mod expr;
pub mod ir;
pub mod layout;
mod lines;
pub(crate) mod page;
pub mod reduce;
pub(crate) mod render;
pub mod runtime;
pub mod slots;

#[cfg(test)]
mod conformance;
#[cfg(test)]
pub(crate) mod limits;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub use ir::{Bundle, Files, Grant, Problem};
pub use runtime::{Call, Stored};

use ir::{Kind, Step};
use reduce::Local;
use slots::Content;

/// Something that runs a binding. Elements are named by their pointer in the view file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trigger {
    Element {
        view: String,
        key: String,
        handler: Handler,
    },
    /// A slot entry with a button, by its slot and id. Two slots may each have an entry with one
    /// id, so the slot says which of them the person clicked.
    Entry {
        slot: slots::SlotName,
        id: String,
    },
    Command {
        id: String,
    },
    /// The open task changed its revision or phase.
    Task,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handler {
    On,
    Move,
    Click,
    Key,
    Action(usize),
    Submit,
}

/// The steps that a trigger runs now. Inputs, selects, toggles and sliders without their own
/// steps set the state they are bound to.
pub fn steps_for(
    bundle: &Bundle,
    trigger: &Trigger,
    mounted: &BTreeSet<String>,
) -> Option<Vec<Step>> {
    let bind = |pointer: &str| {
        vec![Step::Local(Local::Set {
            path: Value::String(pointer.to_owned()),
            value: json!({"$event": "/value"}),
        })]
    };
    match trigger {
        Trigger::Element { view, key, handler } => {
            let Some(Ok(found)) = bundle.views.get(view) else {
                return None;
            };
            let mut hit = None;
            found.root.walk(&mut |el| {
                if el.key == *key {
                    hit = Some(el);
                }
            });
            let el = hit?;
            let own = |steps: &[Step], pointer: &str| {
                if steps.is_empty() {
                    bind(pointer)
                } else {
                    steps.to_vec()
                }
            };
            Some(match (&el.kind, handler) {
                (
                    Kind::Button { on, .. }
                    | Kind::List { on, .. }
                    | Kind::Table { on, .. }
                    | Kind::Timer { on, .. },
                    Handler::On,
                ) => on.clone(),
                (Kind::Form { on, .. }, Handler::Submit) => on.clone(),
                (
                    Kind::Input {
                        on, bind: pointer, ..
                    },
                    Handler::Submit | Handler::On,
                ) => own(on.as_slice(), pointer.as_str()),
                (
                    Kind::Select {
                        on, bind: pointer, ..
                    }
                    | Kind::Toggle {
                        on, bind: pointer, ..
                    }
                    | Kind::Slider {
                        on, bind: pointer, ..
                    },
                    Handler::On,
                ) => own(on.as_slice(), pointer.as_str()),
                (Kind::Board { on_move, .. }, Handler::Move) => on_move.clone(),
                (Kind::Board { actions, .. }, Handler::Action(i)) => actions.get(*i)?.on.clone(),
                (Kind::Cellgrid { on_click, .. }, Handler::Click) => on_click.clone(),
                (Kind::Cellgrid { on_key, .. }, Handler::Key) => on_key.clone(),
                _ => return None,
            })
        }
        Trigger::Entry { slot, id } => {
            let active = slots::active(bundle, mounted);
            active.slot(*slot).iter().find_map(|e| match &e.content {
                Content::Button { on, .. } if e.id == *id => Some(on.clone()),
                _ => None,
            })
        }
        // `active` keeps one command per id, the one that the palette lists and a chord runs.
        Trigger::Command { id } => {
            let active = slots::active(bundle, mounted);
            active
                .commands
                .iter()
                .find(|c| c.id == *id)
                .map(|c| c.on.clone())
        }
        Trigger::Task => Some(bundle.manifest.on_task.clone()),
    }
}

/// What a Surface can see and what it currently shows. Read-only.
#[derive(Clone, Debug)]
pub struct Snapshot {
    pub id: String,
    pub version: String,
    pub hash: String,
    pub origin: Origin,
    pub reason: Reason,
    pub instance: String,
    pub class: layout::Class,
    /// `root`, `path`, `focusedItem`, `route`, `viewport` and, with `task.read`, `task`.
    pub context: Value,
    pub state: Value,
    pub rev: u64,
    pub mounted: Vec<String>,
    pub commands: Vec<String>,
    pub keys: Vec<String>,
    pub slots: Vec<String>,
    pub conflicts: Vec<String>,
    pub running: usize,
    pub waiting_decisions: usize,
    pub notice: Option<String>,
    pub skipped: Vec<String>,
}

/// The id of the compiled-in coding layout. It is always available and never needs a grant.
pub const CODING: &str = "studio.coding";

macro_rules! bundle_files {
    ($folder:literal: $($file:literal),+ $(,)?) => {
        &[$(($file, include_str!(concat!("../../../../protocol/surfaces/", $folder, "/", $file)))),+]
    };
}

/// Where the Layouts sheet offers a bundle that ships inside Studio.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shelf {
    /// Useful in daily work as it is. The sheet lists it right after the person's own layouts.
    Ready,
    /// Shows what a layout can do, or has not been studied in daily use yet. The sheet keeps it
    /// under Examples and authoring, which starts closed.
    Example,
}

/// A bundle that ships inside Studio.
pub struct Embedded {
    pub id: &'static str,
    pub shelf: Shelf,
    pub files: &'static [(&'static str, &'static str)],
}

const CODING_FILES: Embedded = Embedded {
    id: CODING,
    shelf: Shelf::Ready,
    files: bundle_files!("studio.coding": "surface.json"),
};

/// Surfaces that a person can preview and install from the Layouts sheet, in the order it lists
/// them.
pub const EXAMPLES: &[Embedded] = &[
    Embedded {
        id: "intake-form",
        shelf: Shelf::Ready,
        files: bundle_files!("intake-form": "surface.json", "views/intake.json"),
    },
    Embedded {
        id: "release-board",
        shelf: Shelf::Example,
        files: bundle_files!(
            "release-board": "surface.json",
            "views/board.json",
            "views/readiness.json",
            "views/status.json",
            "flows/checks.json"
        ),
    },
    Embedded {
        id: "focus-gauge",
        shelf: Shelf::Example,
        files: bundle_files!("focus-gauge": "surface.json", "views/focus.json"),
    },
    Embedded {
        id: "tic-tac-toe",
        shelf: Shelf::Example,
        files: bundle_files!("tic-tac-toe": "surface.json", "views/game.json"),
    },
];

impl Embedded {
    pub fn files(&self) -> Files {
        self.files
            .iter()
            .map(|(name, text)| ((*name).to_owned(), text.as_bytes().to_vec()))
            .collect()
    }

    pub fn bundle(&self) -> Result<Bundle, Vec<Problem>> {
        let files = self.files();
        let hash = canonical_hash(&files);
        if self.id == CODING {
            ir::parse_builtin(&files, &hash)
        } else {
            ir::parse(&files, &hash)
        }
    }
}

pub fn example(id: &str) -> Option<&'static Embedded> {
    EXAMPLES.iter().find(|e| e.id == id)
}

/// The bundles of [`EXAMPLES`] with their place in it. The Layouts sheet asks in every frame, so
/// they are read once.
pub(crate) fn examples() -> Vec<(usize, &'static Embedded, Rc<Bundle>)> {
    thread_local! {
        static READ: Vec<(usize, &'static Embedded, Rc<Bundle>)> = EXAMPLES
            .iter()
            .enumerate()
            .filter_map(|(i, example)| Some((i, example, Rc::new(example.bundle().ok()?))))
            .collect();
    }
    READ.with(Clone::clone)
}

/// The compiled-in coding layout. Tests prove that it parses, so this never fails in a build.
pub fn coding() -> Rc<Bundle> {
    Rc::new(
        CODING_FILES
            .bundle()
            .unwrap_or_else(|problems| panic!("studio.coding is invalid: {problems:?}")),
    )
}

/// sha256 over the sorted files: `file <json path> <length>\0` and then the bytes of each.
pub fn canonical_hash(files: &Files) -> String {
    let mut hash = Sha256::new();
    for (path, bytes) in files {
        let name = serde_json::to_string(path).unwrap_or_default();
        hash.update(format!("file {name} {}\0", bytes.len()).as_bytes());
        hash.update(bytes);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    BuiltIn,
    Installed,
    /// Installed from a draft folder that Studio watches while the person develops.
    Develop,
    /// Drawn with zero grants until the person installs it.
    Preview,
}

#[derive(Clone, Debug)]
pub struct Listing {
    pub bundle: Rc<Bundle>,
    pub origin: Origin,
}

/// Where a default applies, from the most specific.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    Task(String),
    /// A glob over `<repo>/<path>`, such as `orchard/**`.
    Path(String),
    /// New work, when no task is open.
    Home,
    /// Everywhere else.
    User,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Defaults {
    pub tasks: BTreeMap<String, String>,
    pub paths: Vec<(String, String)>,
    pub home: Option<String>,
    pub user: Option<String>,
}

impl Defaults {
    pub fn set(&mut self, scope: Scope, surface: Option<String>) {
        match scope {
            Scope::Task(task) => match surface {
                Some(s) => {
                    self.tasks.insert(task, s);
                }
                None => {
                    self.tasks.remove(&task);
                }
            },
            Scope::Path(glob) => {
                self.paths.retain(|(g, _)| *g != glob);
                if let Some(s) = surface {
                    self.paths.insert(0, (glob, s));
                }
            }
            Scope::Home => self.home = surface,
            Scope::User => self.user = surface,
        }
    }

    /// Forgets a removed Surface everywhere.
    pub fn drop_surface(&mut self, id: &str) {
        self.tasks.retain(|_, s| s != id);
        self.paths.retain(|(_, s)| s != id);
        if self.home.as_deref() == Some(id) {
            self.home = None;
        }
        if self.user.as_deref() == Some(id) {
            self.user = None;
        }
    }
}

/// A draft folder in `.smithers/surfaces/<name>/` of a repository. Studio lists it and never loads
/// it until the person chooses Preview.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftCard {
    pub repo: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    Example(String),
    Draft { repo: String, name: String },
}

impl Source {
    pub fn label(&self) -> String {
        match self {
            Self::Example(id) => format!("Example {id}"),
            Self::Draft { name, .. } => format!(".smithers/surfaces/{name}"),
        }
    }
}

/// What the port knows about installed Surfaces.
#[derive(Clone, Debug, Default)]
pub struct Catalog {
    pub listings: Vec<Listing>,
    pub defaults: Defaults,
    /// Installed bundles that failed to load, with their problems.
    pub problems: Vec<(String, Vec<Problem>)>,
    /// The draft that Studio watches, if any.
    pub developing: Option<Source>,
}

impl Catalog {
    pub fn get(&self, id: &str) -> Option<&Listing> {
        self.listings.iter().find(|l| l.bundle.id() == id)
    }
}

/// Why a Surface is in use, for the switcher.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reason {
    Task,
    Path(String),
    Home,
    User,
    BuiltIn,
    Preview,
    Safe,
}

impl Reason {
    pub fn describe(&self) -> String {
        match self {
            Self::Task => "Chosen for this task".into(),
            Self::Path(glob) => format!("Default for {glob}"),
            Self::Home => "Default for new work".into(),
            Self::User => "Your default".into(),
            Self::BuiltIn => "Studio layout".into(),
            Self::Preview => "Preview with no grants".into(),
            Self::Safe => "Safe layout".into(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Place<'a> {
    pub task: Option<&'a str>,
    pub repo: Option<&'a str>,
    pub path: Option<&'a str>,
}

/// The cascade: task choice, path glob, home default, user default, then `studio.coding`.
/// A missing choice is skipped with a sentence, so the person can see why.
pub fn resolve<'c>(
    catalog: &'c Catalog,
    place: Place<'_>,
) -> (Option<&'c Listing>, Reason, Vec<String>) {
    let mut skipped = Vec::new();
    let defaults = &catalog.defaults;
    let mut candidates: Vec<(&str, Reason)> = Vec::new();
    if let Some(task) = place.task
        && let Some(id) = defaults.tasks.get(task)
    {
        candidates.push((id, Reason::Task));
    }
    if let Some(repo) = place.repo {
        let subject = match place.path {
            Some(path) => format!("{repo}/{path}"),
            None => repo.to_owned(),
        };
        for (pattern, id) in &defaults.paths {
            if glob(pattern, &subject) || glob(pattern, &format!("{subject}/")) {
                candidates.push((id, Reason::Path(pattern.clone())));
            }
        }
    }
    if place.task.is_none()
        && let Some(id) = &defaults.home
    {
        candidates.push((id, Reason::Home));
    }
    if let Some(id) = &defaults.user {
        candidates.push((id, Reason::User));
    }
    for (id, reason) in candidates {
        if id == CODING {
            return (None, reason, skipped);
        }
        match catalog.get(id) {
            Some(listing) => return (Some(listing), reason, skipped),
            None => {
                // One missing Surface chosen in two places is said once.
                let why = format!("{id} is not installed or could not load.");
                if !skipped.contains(&why) {
                    skipped.push(why);
                }
            }
        }
    }
    (None, Reason::BuiltIn, skipped)
}

/// `*` stays within one folder, `**` crosses folders and `?` is one character.
pub fn glob(pattern: &str, text: &str) -> bool {
    fn at(p: &[char], t: &[char], budget: &mut u32) -> bool {
        if *budget == 0 {
            return false;
        }
        *budget -= 1;
        match p.split_first() {
            None => t.is_empty(),
            Some(('*', rest)) if rest.first() == Some(&'*') => {
                let rest = &rest[1..];
                (0..=t.len()).any(|i| at(rest, &t[i..], budget))
            }
            Some(('*', rest)) => {
                let limit = t.iter().position(|c| *c == '/').unwrap_or(t.len());
                (0..=limit).any(|i| at(rest, &t[i..], budget))
            }
            Some(('?', rest)) => t.first().is_some_and(|c| *c != '/') && at(rest, &t[1..], budget),
            Some((c, rest)) => t.first() == Some(c) && at(rest, &t[1..], budget),
        }
    }
    if pattern.len() > 128 || text.len() > 512 {
        return false;
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    at(&p, &t, &mut 20_000)
}

/// The key of a Surface's state: one per repository, task or everything, as the manifest says.
pub fn instance_of(bundle: &Bundle, repo: Option<&str>, task: Option<&str>) -> String {
    let id = bundle.id();
    match bundle.manifest.instance {
        ir::Instance::Global => format!("{id}@global"),
        ir::Instance::Repo => match repo {
            Some(repo) => format!("{id}@repo:{repo}"),
            None => format!("{id}@home"),
        },
        ir::Instance::Task => match task {
            Some(task) => format!("{id}@task:{task}"),
            None => format!("{id}@home"),
        },
    }
}

/// How a person answered a request to run a command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    Ran { exit: i32, log: String },
    Denied(String),
}

/// What the page asks of the port.
#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    /// Persist committed state. Answer with [`Reply::Saved`].
    Save {
        instance: String,
        stored: Stored,
    },
    /// Start or resume one flow execution. The same execution id never runs twice.
    Call(Call),
    Answer {
        execution: String,
        step: String,
        answer: Answer,
    },
    /// List the draft folders of a repository. Nothing in them is read.
    Drafts {
        repo: String,
    },
    Preview(Source),
    /// Install exactly the bundle with this hash, which the person reviewed.
    Install {
        source: Source,
        hash: String,
        develop: bool,
    },
    Remove {
        id: String,
    },
    StopDeveloping,
    Default {
        scope: Scope,
        surface: Option<String>,
    },
}

/// What the port tells the page.
#[derive(Clone, Debug)]
pub enum Reply {
    /// Installed Surfaces or defaults changed. Read [`crate::Port::surfaces`] again.
    Catalog,
    Drafts {
        repo: String,
        drafts: Vec<DraftCard>,
    },
    Preview {
        source: Source,
        result: Result<Rc<Bundle>, Vec<Problem>>,
    },
    /// A flow asks the person to run a command in a local terminal.
    Ask {
        execution: String,
        step: String,
        title: String,
        command: Vec<String>,
    },
    /// A flow ended. `patch` is the success or failure patch that the flow declared.
    Settled {
        execution: String,
        ok: bool,
        patch: Vec<Value>,
        reason: Option<String>,
    },
    /// The runner stopped. The port resends every open call with the same execution id.
    Lost,
    Resent,
    Saved {
        instance: String,
        rev: u64,
        result: Result<(), String>,
    },
    /// A watched draft changed its grants, so the person must review it again.
    Reprompt {
        source: Source,
        bundle: Rc<Bundle>,
    },
    Notice(String),
}
