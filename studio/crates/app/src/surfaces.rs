//! Installed Surfaces on this computer.
//!
//! Everything lives in the private app folder, which one app holds under its lock:
//!
//! ```text
//! surfaces/lock.json                 id → hash, approved grants and origin
//! surfaces/defaults.json             per task, path glob, new work and everywhere
//! surfaces/installed/<hash>/...      the exact files that a person reviewed
//! surfaces/state/<id>/<digest>.json  committed state of one instance of one layout
//! surfaces/engine/                   the runner's execution store
//! ```
//!
//! A bundle is installed only by `Request::Install` with the hash that the person saw. A draft in a
//! repository is listed by name and read only for Preview, Install or Develop. Flows run in the
//! host's runner, a child of this app that speaks JSON lines on its standard streams. The host wire
//! never carries them, so the paired browser is unchanged.
//!
//! The state that counted a flow's sequence is on disk before its call reaches the runner, so an
//! execution id is never used for two calls, even after a crash or a failed save. Each call also
//! names the session of this app, so an id that comes back after its state was deleted is refused
//! instead of answered with the end of an older flow.
//!
//! A click never waits for the disk. It queues its state and then its call for the one thread that
//! writes states. That thread answers with a message once the state survives a power cut, and only
//! then does the window hand the call to the runner. A save that fails ends the flow instead.
//!
//! A new version of a layout whose flows are running waits. The lock keeps naming the version in
//! use until its last flow ends and the page has run what waited for it, then the new version's
//! migration is checked again against the state those flows left, and only then is it installed.
//! The newest states of the layout are written first, and a state that cannot be written keeps
//! the version in use. A version that the person chose waits as chosen, whatever the watched
//! draft saves in the meantime.
//!
//! `protocol/SURFACE-RECOVERY.md` says what each failure leaves behind and which test proves it.

mod disk;
mod flows;
mod lists;
mod process;
mod states;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Read as _};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_channel::Sender;
use serde_json::Value;
use sha2::{Digest, Sha256};
use studio_ui::Event;
use studio_ui::surface::ir::Manifest;
use studio_ui::surface::runtime::{Engine, UNAPPLIED};
use studio_ui::surface::{
    self, Bundle, Call, Catalog, DraftCard, Files, Listing, Origin, Problem, Reply, Request,
    Source, Stored, canonical_hash,
};

use crate::host::Host;
use crate::live::Message;

use disk::{Disk, Read, private_dir, read_private};
use flows::{Ask, Flows};
use lists::{Lists, LockFile, Locked};
use process::{Launch, Runner};
use states::{Blocked, Key, States, encode, owner};

const RESTARTS: usize = 3;
const MAX_SETTINGS: u64 = 64 * 1024;

type Events = Vec<Event<studio_link::Ticket>>;

/// Surface news from another thread. Every part can cross threads.
pub enum Inbound {
    Drafts {
        repo: String,
        drafts: Vec<DraftCard>,
    },
    Preview {
        source: Source,
        read: Result<(Files, String), String>,
    },
    Develop {
        files: Files,
        hash: String,
        session: u64,
    },
    /// The watched draft cannot be read, twice in a row.
    Watch {
        session: u64,
        why: String,
    },
    Saved {
        instance: String,
        rev: u64,
        result: Result<(), String>,
    },
    /// The disk answered for a call that waited. It holds the sequence, and this is the checkout of the
    /// call's repository, or it does not, and the call must never start.
    Reserved {
        reservation: u64,
        execution: String,
        result: Result<Option<PathBuf>, String>,
    },
    Line {
        generation: u64,
        line: String,
    },
    Ended {
        generation: u64,
    },
    /// The runner never said that it is ready.
    Silent {
        generation: u64,
    },
    /// The last flow of this layout ended, and the page has seen it. A version that waits for it
    /// installs now unless a binding that waited started another flow.
    Drained {
        id: String,
    },
}

/// A reviewed version that waits for the flows of the version in use.
enum Staged {
    Install {
        source: Source,
        files: Files,
        hash: String,
        develop: bool,
    },
    Develop {
        files: Files,
        hash: String,
        session: u64,
    },
}

impl Staged {
    fn hash(&self) -> &str {
        match self {
            Self::Install { hash, .. } | Self::Develop { hash, .. } => hash,
        }
    }
}

/// One state to write, already encoded and within the size that Studio reads back.
struct Save {
    instance: String,
    key: Key,
    bytes: Vec<u8>,
}

/// A call that waits until the disk holds the state that counted its sequence.
struct Reserve {
    reservation: u64,
    execution: String,
    instance: String,
    stored: Arc<Stored>,
    repo: Option<String>,
}

/// Work for the thread that writes states, in the order in which the page asked for it.
enum Job {
    Save(Save),
    Reserve(Reserve),
}

/// Writes committed states behind the page, and answers each call that waits for one.
struct Saver {
    jobs: mpsc::Receiver<Job>,
    saved: States,
    host: Host,
    inbox: Sender<Message>,
}

impl Saver {
    fn run(self) {
        while let Ok(first) = self.jobs.recv() {
            self.write(first);
        }
    }

    /// Does this job and every one that waits behind it. Only the newest state of each instance is
    /// written, and those that a call waits for come first.
    fn write(&self, first: Job) {
        let (mut saves, mut calls) = (BTreeMap::new(), Vec::new());
        let mut next = Some(first);
        while let Some(job) = next {
            match job {
                Job::Save(save) => {
                    saves.insert(save.instance.clone(), save);
                }
                Job::Reserve(call) => calls.push(call),
            }
            next = self.jobs.try_recv().ok();
        }
        for call in calls {
            // A call shares the outcome of the save that it came with. Without one, the disk holds the
            // state already, or the save before it failed and gets one more try.
            let result = match saves.remove(&call.instance).map(|save| self.save(save)) {
                Some(Err(why)) => Err(why),
                _ => self.saved.persist(&call.instance, &call.stored),
            };
            let result = result.map(|()| {
                let repo = call.repo.as_deref();
                repo.and_then(|repo| self.host.checkout(Some(repo)))
            });
            let _ = self.inbox.try_send(Message::Surface(Inbound::Reserved {
                reservation: call.reservation,
                execution: call.execution,
                result,
            }));
        }
        for save in saves.into_values() {
            let _ = self.save(save);
        }
    }

    /// Writes one state and tells the page how it went.
    fn save(&self, save: Save) -> Result<(), String> {
        let result = self.saved.write(&save.instance, save.key, &save.bytes);
        let _ = self.inbox.try_send(Message::Surface(Inbound::Saved {
            instance: save.instance,
            rev: save.key.0,
            result: result.clone(),
        }));
        result
    }
}

struct Develop {
    source: Source,
    session: u64,
    stop: mpsc::Sender<()>,
}

pub struct Surfaces {
    folder: PathBuf,
    host: Host,
    inbox: Sender<Message>,
    disk: Disk,
    lists: Lists,
    catalog: Catalog,
    /// The newest state of each instance that this window saved, on disk or not. A call that waits for
    /// one of them shares it with the saver, so a click copies none.
    states: BTreeMap<String, Arc<Stored>>,
    saved: States,
    saver: Option<mpsc::Sender<Job>>,
    saver_thread: Option<thread::JoinHandle<()>>,
    launch: Launch,
    runner: Option<Runner>,
    generation: u64,
    /// Names this run of the app in every call, so no flow of another run ever answers one.
    session: String,
    /// Open calls, their questions and their answers. They are sent again after a restart.
    flows: Flows,
    /// Reviewed versions by layout id, each waiting for the flows of the version in use.
    staged: BTreeMap<String, Staged>,
    restarts: Vec<Instant>,
    develop: Option<Develop>,
    sessions: u64,
    closed: bool,
}

/// `file.part`, synced, renamed over `file`, then the folder is synced. A crash leaves either file.
pub(crate) fn store(path: &Path, bytes: &[u8]) -> io::Result<()> {
    Disk::default().store(path, bytes)
}

/// Reads one folder of a bundle. Only the top level may hold the `views` and `flows` folders.
fn read_folder(
    dir: &Path,
    prefix: &str,
    files: &mut Files,
    total: &mut usize,
) -> Result<Vec<String>, String> {
    let mut folders = Vec::new();
    let entries = fs::read_dir(dir).map_err(|_| "The folder cannot be read.".to_owned())?;
    for entry in entries {
        let entry = entry.map_err(|_| "The folder cannot be read.".to_owned())?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "A file name is not UTF-8.".to_owned())?;
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|_| "A file cannot be read.".to_owned())?;
        let relative = format!("{prefix}{name}");
        if meta.is_dir() {
            if prefix.is_empty() && (name == "views" || name == "flows") {
                folders.push(name);
                continue;
            }
            return Err(format!("{relative} is a folder that a layout cannot have."));
        }
        if !meta.is_file() {
            return Err(format!("{relative} is a link or a special file."));
        }
        if files.len() >= surface::ir::MAX_FILES {
            return Err("A layout has at most 64 files.".into());
        }
        *total += usize::try_from(meta.len()).unwrap_or(usize::MAX);
        if *total > surface::ir::MAX_BUNDLE {
            return Err("A layout is at most 1 MiB.".into());
        }
        let bytes = read_private(&path, surface::ir::MAX_BUNDLE as u64)
            .ok_or_else(|| format!("{relative} cannot be read."))?;
        files.insert(relative, bytes);
    }
    Ok(folders)
}

/// Reads a bundle folder. Links, special files, deep folders and oversized bundles are refused,
/// and nothing is interpreted here.
pub(crate) fn read_bundle(root: &Path) -> Result<Files, String> {
    let info = fs::symlink_metadata(root).map_err(|_| "The folder is missing.".to_owned())?;
    if !info.is_dir() {
        return Err("A layout is a real folder, never a link.".into());
    }
    let (mut files, mut total) = (Files::new(), 0usize);
    for folder in read_folder(root, "", &mut files, &mut total)? {
        read_folder(
            &root.join(&folder),
            &format!("{folder}/"),
            &mut files,
            &mut total,
        )?;
    }
    Ok(files)
}

fn digest(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// 32 hexadecimal digits that no other run of the app has.
fn random() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The drafts of a configured repository, from the person's own settings only. An agent could
/// point `.smithers` or its `surfaces` folder elsewhere with a link, so only real folders count.
fn drafts_folder(host: &Host, repo: &str) -> Option<PathBuf> {
    let smithers = host.checkout(Some(repo))?.join(".smithers");
    let folder = smithers.join("surfaces");
    let real = |path: &Path| fs::symlink_metadata(path).is_ok_and(|info| info.is_dir());
    (real(&smithers) && real(&folder)).then_some(folder)
}

/// One draft folder, checked link by link. Its real path must be the checkout's own
/// `.smithers/surfaces/<name>`, so a link anywhere below the checkout is refused.
fn draft_folder(host: &Host, repo: &str, name: &str) -> Result<PathBuf, String> {
    let refused = || {
        "The repository is not configured on this Mac, or a folder of its draft is a link."
            .to_owned()
    };
    let folder = drafts_folder(host, repo).ok_or_else(refused)?.join(name);
    let checkout = host
        .checkout(Some(repo))
        .and_then(|c| c.canonicalize().ok())
        .ok_or_else(refused)?;
    let expected = checkout.join(".smithers").join("surfaces").join(name);
    let real = fs::symlink_metadata(&folder).is_ok_and(|info| info.is_dir());
    if !real || folder.canonicalize().ok().as_deref() != Some(expected.as_path()) {
        return Err(refused());
    }
    Ok(folder)
}

/// Reads a draft and checks its folders again afterwards, so a link swapped in while it was read
/// is noticed instead of followed.
fn read_draft(host: &Host, repo: &str, name: &str) -> Result<Files, String> {
    let folder = draft_folder(host, repo, name)?;
    let files = read_bundle(&folder)?;
    draft_folder(host, repo, name)?;
    Ok(files)
}

/// A lowercase sha256, as folders under `installed` and the files of states are named.
fn is_hash(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_draft(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=40).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Lists draft folder names. It reads no file inside them.
pub(crate) fn scan_drafts(host: &Host, repo: &str) -> Vec<DraftCard> {
    let Some(folder) = drafts_folder(host, repo) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&folder) else {
        return Vec::new();
    };
    let mut out: Vec<DraftCard> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let meta = fs::symlink_metadata(e.path()).ok()?;
            (meta.is_dir() && valid_draft(&name)).then(|| DraftCard {
                repo: repo.to_owned(),
                name,
            })
        })
        .take(32)
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn notice(text: impl Into<String>) -> Event<studio_link::Ticket> {
    Event::Surface(Reply::Notice(text.into()))
}

/// Why a version is not installed over saved states that cannot be checked.
fn blocked(manifest: &Manifest, why: Blocked) -> String {
    let (title, version) = (&manifest.title, &manifest.version);
    let why = match why {
        Blocked::Damaged => {
            "because a saved state of this layout on this Mac is damaged and cannot be read. The version in use stays. To start without that state, remove the layout and install it again. Studio keeps the damaged file."
        }
        Blocked::Newer => {
            "because a newer version of Studio saved a state of this layout. The version in use stays."
        }
        Blocked::Unreadable => {
            "because the saved states of this layout on this Mac cannot be read right now. The version in use stays."
        }
    };
    format!("{title} {version} was not installed, {why}")
}

impl Surfaces {
    pub fn open(folder: PathBuf, host: Host, inbox: Sender<Message>) -> io::Result<Self> {
        let launch: Launch = Box::new(process::start);
        let (mut surfaces, saver) = Self::parts(folder, host, inbox, Disk::default(), launch)?;
        surfaces.saver_thread = Some(
            thread::Builder::new()
                .name("studio-surface-state".into())
                .spawn(move || saver.run())?,
        );
        Ok(surfaces)
    }

    /// Everything but the thread of the saver, so a test can take each of its steps itself.
    fn parts(
        folder: PathBuf,
        host: Host,
        inbox: Sender<Message>,
        disk: Disk,
        launch: Launch,
    ) -> io::Result<(Self, Saver)> {
        for sub in ["", "installed", "state", "engine"] {
            private_dir(&folder.join(sub))?;
        }
        let saved = States::new(folder.join("state"), disk.clone());
        let (queue, jobs) = mpsc::channel::<Job>();
        let saver = Saver {
            jobs,
            saved: saved.clone(),
            host: host.clone(),
            inbox: inbox.clone(),
        };
        let mut surfaces = Self {
            lists: Lists::new(folder.clone(), disk.clone()),
            folder,
            host,
            inbox,
            disk,
            catalog: Catalog::default(),
            states: BTreeMap::new(),
            saved,
            saver: Some(queue),
            saver_thread: None,
            launch,
            runner: None,
            generation: 0,
            session: random()?,
            flows: Flows::default(),
            staged: BTreeMap::new(),
            restarts: Vec::new(),
            develop: None,
            sessions: 0,
            closed: false,
        };
        // Nothing watches a draft after a restart, so no layout stays marked as developed. The person
        // chooses Develop from folder again to resume.
        surfaces.clear_develop_flags();
        surfaces.reload();
        Ok((surfaces, saver))
    }

    pub fn catalog(&self) -> Catalog {
        self.catalog.clone()
    }

    /// Reads every installed bundle again and checks its hash. A damaged one is listed as a
    /// problem and never drawn.
    fn reload(&mut self) {
        let mut catalog = Catalog {
            defaults: self.lists.defaults(),
            ..Catalog::default()
        };
        for locked in self.lists.lock().surfaces {
            let folder = self.folder.join("installed").join(&locked.hash);
            let loaded = read_bundle(&folder).and_then(|files| {
                let hash = canonical_hash(&files);
                if hash != locked.hash {
                    return Err("The installed files no longer match their hash.".into());
                }
                surface::ir::parse(&files, &hash)
                    .map_err(|problems| format!("{} problems", problems.len()))
            });
            match loaded {
                Ok(bundle) if bundle.id() == locked.id && grant_names(&bundle) == locked.grants => {
                    let origin = if locked.develop {
                        Origin::Develop
                    } else {
                        Origin::Installed
                    };
                    catalog.listings.push(Listing {
                        bundle: Rc::new(bundle),
                        origin,
                    });
                }
                Ok(_) => catalog.problems.push((
                    locked.id.clone(),
                    vec![problem("The grants or id differ from what you approved.")],
                )),
                Err(why) => catalog
                    .problems
                    .push((locked.id.clone(), vec![problem(&why)])),
            }
        }
        for (name, why) in self.lists.problems() {
            catalog.problems.push((name, vec![problem(&why)]));
        }
        catalog.developing = self.develop.as_ref().map(|d| d.source.clone());
        self.catalog = catalog;
    }

    /// The newest state: what this window saved, else what the disk holds. A partial write is
    /// never read, because only a complete file is renamed into place.
    ///
    /// Where the state was damaged the layout starts again, and its sequence starts at the time in
    /// milliseconds, past every sequence that the lost state can have counted.
    pub fn state(&self, instance: &str) -> Option<Stored> {
        if let Some(found) = self.states.get(instance) {
            return Some(Stored::clone(found));
        }
        match self.saved.read(instance) {
            Read::Good(file) => Some(file.stored()),
            Read::Damaged => self.fresh(instance),
            Read::Missing if self.saved.was_kept_aside(instance) => self.fresh(instance),
            Read::Missing | Read::Newer | Read::Unreadable => None,
        }
    }

    fn fresh(&self, instance: &str) -> Option<Stored> {
        let listing = self.catalog.get(owner(instance)?)?;
        let manifest = &listing.bundle.manifest;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
        Some(Stored {
            surface: manifest.id.clone(),
            schema_version: manifest.schema_version,
            rev: 0,
            seq: u64::try_from(now.as_millis()).ok()?,
            value: manifest.initial.clone(),
        })
    }

    /// The instances that this layout can have here, as far as the person's settings tell. An instance
    /// of a task is known only while the person chose a layout for that task.
    fn known(&self, id: &str) -> BTreeSet<String> {
        let settings: Value = read_private(&self.host.home.join("settings.json"), MAX_SETTINGS)
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let repositories = settings["repositories"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|repository| repository["id"].as_str())
            .map(|repo| format!("{id}@repo:{repo}"));
        let tasks = self.catalog.defaults.tasks.keys();
        [format!("{id}@global"), format!("{id}@home")]
            .into_iter()
            .chain(repositories)
            .chain(tasks.map(|task| format!("{id}@task:{task}")))
            .collect()
    }

    /// Every saved state of this layout must open in the new version, migrated where its schema
    /// is older. Otherwise the new version is not installed and the version in use stays.
    ///
    /// A state of this layout that cannot be read refuses the new version too, as does a folder that
    /// cannot be listed. What belongs to another layout never does. Returns how many files of an
    /// earlier version are left that do not parse and belong to no layout that Studio can name.
    fn opens_saved_states(&self, bundle: &Rc<Bundle>) -> Result<usize, String> {
        let (id, manifest) = (bundle.id(), &bundle.manifest);
        let here: Vec<(&String, &Stored)> = self
            .states
            .iter()
            .map(|(name, stored)| (name, &**stored))
            .filter(|(_, stored)| stored.surface == id)
            .collect();
        let held: BTreeSet<String> = here.iter().map(|(name, _)| (*name).clone()).collect();
        let mut saved = self
            .saved
            .of(id, &self.known(id), &held)
            .map_err(|why| blocked(manifest, why))?;
        for (instance, stored) in here {
            saved.states.insert(instance.clone(), stored.clone());
        }
        for (instance, stored) in saved.states {
            Engine::default()
                .open(&instance, bundle.clone(), Some(stored))
                .map_err(|why| {
                    format!(
                        "{} {} cannot open its saved state. {why} The version in use stays.",
                        manifest.title, manifest.version
                    )
                })?;
        }
        Ok(saved.unknown)
    }

    /// Writes the newest state of every instance of this layout that the disk does not hold yet.
    /// A new version replaces the one in use only over states that are on disk. A state that only
    /// this window holds, such as one whose save failed, is lost in a crash, and the older state on
    /// disk might not open in the new version, while the files of the version it fits are gone.
    fn persist_states(&self, bundle: &Bundle) -> Result<(), String> {
        let manifest = &bundle.manifest;
        for (instance, stored) in self.states.iter().filter(|(_, s)| s.surface == bundle.id()) {
            self.saved.persist(instance, stored).map_err(|_| {
                format!(
                    "{} {} was not installed, because Studio could not save this layout's newest state on this Mac. The version in use stays.",
                    manifest.title, manifest.version
                )
            })?;
        }
        Ok(())
    }

    /// Queues a job for the thread that writes states. It never waits for the disk.
    fn queue(&self, job: Job) -> Result<(), String> {
        self.saver
            .as_ref()
            .and_then(|saver| saver.send(job).ok())
            .ok_or_else(|| "Layout state cannot be saved now.".into())
    }

    /// After a flow of `id` ended: once the page has seen that end and run what waited for it, a
    /// version that waits tries to install. The message is queued behind the events of this turn.
    fn drain_later(&self, id: &str) {
        if self.staged.contains_key(id) && !self.flows.running(id) {
            let _ = self
                .inbox
                .try_send(Message::Surface(Inbound::Drained { id: id.to_owned() }));
        }
    }

    /// Installs a version that waited, unless a flow of the version in use started again. Its
    /// saved states are checked again first, because the flows that ended may have changed them.
    fn drained(&mut self, id: &str) -> Events {
        match self.staged.get(id) {
            Some(staged) if !self.flows.busy(id, staged.hash()) => {}
            _ => return Vec::new(),
        }
        match self.staged.remove(id) {
            Some(Staged::Install {
                source,
                files,
                hash,
                develop,
            }) => self
                .install_files(source, files, hash, develop)
                .unwrap_or_else(|why| vec![notice(why)]),
            Some(Staged::Develop {
                files,
                hash,
                session,
            }) => self.developed(files, hash, session),
            None => Vec::new(),
        }
    }

    fn reply(&self, reply: Reply) -> Events {
        vec![Event::Surface(reply)]
    }

    /// One request from the page. Results arrive later as events.
    pub fn request(&mut self, request: Request) -> Result<Events, String> {
        if self.closed {
            return Err("Studio is closing.".into());
        }
        match request {
            Request::Save { instance, stored } => {
                if owner(&instance) != Some(stored.surface.as_str()) {
                    return Err("This state names no layout that Studio can keep.".into());
                }
                // What this window saved or, after a restart, what the disk holds is the newest.
                let key = (stored.rev, stored.seq);
                let newest = match self.states.get(&instance) {
                    Some(here) => Some((here.rev, here.seq)),
                    None => self.saved.newest(&instance),
                };
                if newest.is_some_and(|newest| key < newest) {
                    return Err("An older state cannot replace a newer one.".into());
                }
                let bytes = encode(&instance, &stored)?;
                let save = Save {
                    instance: instance.clone(),
                    key,
                    bytes,
                };
                self.queue(Job::Save(save))?;
                self.states.insert(instance, Arc::new(stored));
                Ok(Vec::new())
            }
            Request::Call(call) => self.call(&call),
            Request::Answer {
                execution,
                step,
                answer,
            } => {
                // A flow that ended, a question that nobody asked and one that was answered already need
                // no answer. Nothing runs for a late one.
                if let Some(line) = self.flows.answer(&execution, &step, &answer) {
                    // A runner that stopped before it read this asks again after its restart, and the
                    // kept answer replies then.
                    let _ = self.write(line);
                }
                Ok(Vec::new())
            }
            Request::Drafts { repo } => {
                let (host, inbox) = (self.host.clone(), self.inbox.clone());
                thread::spawn(move || {
                    let drafts = scan_drafts(&host, &repo);
                    let _ = inbox.try_send(Message::Surface(Inbound::Drafts { repo, drafts }));
                });
                Ok(Vec::new())
            }
            Request::Preview(source) => {
                let (host, inbox) = (self.host.clone(), self.inbox.clone());
                thread::spawn(move || {
                    let read = read_source(&host, &source).map(|files| {
                        let hash = canonical_hash(&files);
                        (files, hash)
                    });
                    let _ = inbox.try_send(Message::Surface(Inbound::Preview { source, read }));
                });
                Ok(Vec::new())
            }
            Request::Install {
                source,
                hash,
                develop,
            } => self.install_request(source, hash, develop),
            Request::Remove { id } => self.remove(&id),
            Request::StopDeveloping => {
                // A developed version that waited for a flow never starts watching afterwards.
                self.staged.retain(|_, s| {
                    !matches!(
                        s,
                        Staged::Develop { .. } | Staged::Install { develop: true, .. }
                    )
                });
                self.stop_developing();
                self.reload();
                Ok(self.reply(Reply::Catalog))
            }
            Request::Default { scope, surface } => {
                self.catalog.defaults = self
                    .lists
                    .change_defaults(|defaults| defaults.set(scope, surface))?;
                Ok(self.reply(Reply::Catalog))
            }
        }
    }

    /// Removes a layout. Once the list without it is in use the layout is gone, so whatever fails
    /// after that is said and never brings half of it back.
    fn remove(&mut self, id: &str) -> Result<Events, String> {
        let mut lock = self.lists.lock_to_change()?;
        let (removed, kept): (Vec<Locked>, Vec<Locked>) =
            lock.surfaces.into_iter().partition(|l| l.id == id);
        lock.surfaces = kept;
        let settled = self.lists.write_lock(&lock)?;
        // A version that waited for this layout's flows never installs after its removal.
        self.staged.remove(id);
        let choices = self
            .lists
            .change_defaults(|defaults| defaults.drop_surface(id));
        // The watched draft is the folder that the removed layout came from, whatever its id.
        let watched = self.develop.as_ref().is_some_and(|d| match &d.source {
            Source::Draft { repo, name } => removed.iter().any(|l| {
                l.repo.as_deref() == Some(repo.as_str()) && l.name.as_deref() == Some(name.as_str())
            }),
            Source::Example(_) => false,
        });
        if watched {
            self.stop_developing();
        }
        // The person chose to start without this layout. Its damaged states stay beside their places,
        // and the others stay in use for the day it is installed again.
        self.saved.set_aside(id, &self.known(id));
        if settled {
            self.sweep(&lock);
        }
        self.reload();
        let mut events = self.reply(Reply::Catalog);
        if let Err(why) = choices {
            events.push(notice(format!(
                "The layout was removed, but where it was chosen is still saved. {why}"
            )));
        }
        Ok(events)
    }

    fn install_request(
        &mut self,
        source: Source,
        hash: String,
        develop: bool,
    ) -> Result<Events, String> {
        if develop && !matches!(source, Source::Draft { .. }) {
            return Err("Only a draft folder in a repository can be developed.".into());
        }
        let files = read_source(&self.host, &source)?;
        if canonical_hash(&files) != hash {
            return Err("The layout changed after you reviewed it. Preview it again.".into());
        }
        self.install_files(source, files, hash, develop)
    }

    /// Installs the reviewed files, or keeps them until the flows of the version in use end.
    fn install_files(
        &mut self,
        source: Source,
        files: Files,
        hash: String,
        develop: bool,
    ) -> Result<Events, String> {
        let bundle = Rc::new(
            surface::ir::parse(&files, &hash)
                .map_err(|p| format!("The layout has {} problems.", p.len()))?,
        );
        let unknown = self.opens_saved_states(&bundle)?;
        let id = bundle.id().to_owned();
        if self.flows.busy(&id, &hash) {
            let manifest = &bundle.manifest;
            let waits = format!(
                "{} {} installs when the flow that is running now ends. Until then the version in use stays.",
                manifest.title, manifest.version
            );
            self.staged.insert(
                id,
                Staged::Install {
                    source,
                    files,
                    hash,
                    develop,
                },
            );
            return Ok(vec![notice(waits)]);
        }
        self.staged.remove(&id);
        // The states that were checked are on disk before the version they fit is replaced.
        self.persist_states(&bundle)?;
        // One folder is watched at a time. A watcher that this install replaces stops before the new
        // entry is written, so the approval that follows is never cleared by the old one.
        let replaced = self.lists.lock().surfaces.into_iter().find(|l| l.id == id);
        let stop = develop
            || self.develop.as_ref().is_some_and(|d| d.source == source)
            || replaced.is_some_and(|l| l.develop);
        if stop {
            self.stop_watcher();
        }
        // Nothing watches after a stop, so no entry stays marked as developed, whatever its id.
        if let Err(why) = self.install(&bundle, &files, &source, develop, stop) {
            if stop {
                self.clear_develop_flags();
                self.reload();
            }
            return Err(why);
        }
        if develop && !self.start_developing(source, hash) {
            // Nothing watches the folder, so the layout is an ordinary installed one.
            self.clear_develop_flags();
        }
        self.reload();
        let mut events = self.reply(Reply::Catalog);
        let mut said = format!(
            "Installed {} {}. Choose where to use it in Layout.",
            bundle.manifest.title, bundle.manifest.version
        );
        if unknown > 0 {
            said.push_str(&format!(
                " Studio cannot tell which layout {unknown} damaged state {} of an earlier version belonged to, so nothing was done with {}.",
                if unknown == 1 { "file" } else { "files" },
                if unknown == 1 { "it" } else { "them" }
            ));
        }
        events.push(notice(said));
        Ok(events)
    }

    /// Writes the files under their hash and the approval in the lock. `unwatched` clears every
    /// other entry's developed mark in the same write, because the watcher stopped. A developed
    /// entry is then the only one marked, because one folder is watched at a time.
    ///
    /// The lock is the one step that decides. Before it the version in use is whole, after it the new
    /// one is, and a crash in between leaves only files that the next install removes.
    fn install(
        &self,
        bundle: &Bundle,
        files: &Files,
        source: &Source,
        develop: bool,
        unwatched: bool,
    ) -> Result<(), String> {
        let mut lock = self.lists.lock_to_change()?;
        let installed = self.folder.join("installed");
        let target = installed.join(&bundle.hash);
        // A folder of this name is reused only while its files still match the name.
        let intact = read_bundle(&target).is_ok_and(|found| canonical_hash(&found) == bundle.hash);
        let placed = if intact {
            Ok(())
        } else {
            self.place(&installed, &target, &bundle.hash, files)
        };
        placed
            .and_then(|()| self.disk.settle(&installed))
            .map_err(|_| "The layout could not be saved on this Mac.")?;
        lock.surfaces.retain(|l| l.id != bundle.id());
        if develop || unwatched {
            for l in &mut lock.surfaces {
                l.develop = false;
            }
        }
        let (repo, name) = match source {
            Source::Draft { repo, name } => (Some(repo.clone()), Some(name.clone())),
            Source::Example(_) => (None, None),
        };
        lock.surfaces.push(Locked {
            id: bundle.id().to_owned(),
            hash: bundle.hash.clone(),
            grants: grant_names(bundle),
            develop,
            repo,
            name,
        });
        // While a power cut could bring the old list back, the files that it names stay.
        if self.lists.write_lock(&lock)? {
            self.sweep(&lock);
        }
        Ok(())
    }

    /// Writes a bundle beside its place and moves it there as a whole.
    fn place(&self, installed: &Path, target: &Path, hash: &str, files: &Files) -> io::Result<()> {
        let partial = installed.join(format!(".{hash}.part"));
        self.disk.remove(&partial)?;
        self.disk.make(&partial)?;
        for (name, bytes) in files {
            let path = partial.join(name);
            if let Some(parent) = path.parent()
                && !parent.is_dir()
            {
                self.disk.make(parent)?;
            }
            self.disk.store(&path, bytes)?;
        }
        self.disk.settle(&partial)?;
        self.disk.remove(target)?;
        self.disk.rename(&partial, target)
    }

    /// Removes installed folders that the lock no longer names, such as each version that a
    /// developed draft replaced, and what an interrupted install left. A new version is installed only
    /// when no flow of the one it replaces is open, so a flow never loses the folder of the version
    /// that started it. Folders that a damaged list named stay with the copy of that list.
    fn sweep(&self, lock: &LockFile) {
        let keep: BTreeSet<&str> = lock.surfaces.iter().map(|l| l.hash.as_str()).collect();
        let in_backup = self.lists.backup_names();
        let Ok(entries) = fs::read_dir(self.folder.join("installed")) else {
            return;
        };
        for entry in entries.filter_map(Result::ok) {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let partial = name
                .strip_prefix('.')
                .and_then(|name| name.strip_suffix(".part"))
                .is_some_and(is_hash);
            let unused = is_hash(&name) && !keep.contains(name.as_str()) && !in_backup(&name);
            if partial || unused {
                let _ = self.disk.remove(&entry.path());
            }
        }
    }

    /// Watches one draft folder. The folder chain is checked again on every read, so a folder
    /// that becomes a link is never followed, and a draft that stays unreadable is reported.
    fn start_developing(&mut self, source: Source, hash: String) -> bool {
        let Source::Draft { repo, name } = &source else {
            return false;
        };
        if draft_folder(&self.host, repo, name).is_err() {
            return false;
        }
        self.sessions += 1;
        let session = self.sessions;
        let (stop, stopped) = mpsc::channel::<()>();
        let (inbox, host, repo, name) = (
            self.inbox.clone(),
            self.host.clone(),
            repo.clone(),
            name.clone(),
        );
        let spawned = thread::Builder::new()
            .name("studio-surface-develop".into())
            .spawn(move || {
                let mut last = hash;
                let mut failing: Option<String> = None;
                let mut misses = 0u8;
                while matches!(
                    stopped.recv_timeout(Duration::from_secs(1)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    let message = match read_draft(&host, &repo, &name) {
                        Ok(files) => {
                            (misses, failing) = (0, None);
                            let now = canonical_hash(&files);
                            if now == last {
                                continue;
                            }
                            last = now.clone();
                            Inbound::Develop {
                                files,
                                hash: now,
                                session,
                            }
                        }
                        // A save can leave a file half written for a moment, so only a second miss counts.
                        Err(why) => {
                            misses = misses.saturating_add(1);
                            if misses < 2 || failing.as_deref() == Some(why.as_str()) {
                                continue;
                            }
                            failing = Some(why.clone());
                            Inbound::Watch { session, why }
                        }
                    };
                    if inbox.try_send(Message::Surface(message)).is_err() {
                        return;
                    }
                }
            });
        if spawned.is_err() {
            return false;
        }
        self.develop = Some(Develop {
            source,
            session,
            stop,
        });
        true
    }

    /// Stops the watcher and leaves the lock as it is.
    fn stop_watcher(&mut self) {
        if let Some(d) = self.develop.take() {
            let _ = d.stop.send(());
        }
    }

    fn clear_develop_flags(&self) {
        let mut lock = self.lists.lock();
        if lock.surfaces.iter().any(|l| l.develop) {
            for l in &mut lock.surfaces {
                l.develop = false;
            }
            let _ = self.lists.write_lock(&lock);
        }
    }

    /// Stops watching, so the developed layout becomes an ordinary installed one. A developed mark
    /// that no watcher stands behind is cleared too, so stopping always reconciles the lock.
    fn stop_developing(&mut self) {
        self.stop_watcher();
        self.clear_develop_flags();
    }

    /// Applies news from another thread on the UI thread.
    pub fn handle(&mut self, inbound: Inbound) -> Events {
        match inbound {
            Inbound::Drafts { repo, drafts } => self.reply(Reply::Drafts { repo, drafts }),
            Inbound::Preview { source, read } => {
                let result = match read {
                    Ok((files, hash)) => surface::ir::parse(&files, &hash).map(Rc::new),
                    Err(why) => Err(vec![problem(&why)]),
                };
                self.reply(Reply::Preview { source, result })
            }
            Inbound::Develop {
                files,
                hash,
                session,
            } => self.developed(files, hash, session),
            Inbound::Watch { session, why } => match &self.develop {
                Some(d) if d.session == session => {
                    vec![notice(format!(
                        "Develop from folder cannot read the draft. {why} The last good version stays in use."
                    ))]
                }
                _ => Vec::new(),
            },
            Inbound::Saved {
                instance,
                rev,
                result,
            } => self.reply(Reply::Saved {
                instance,
                rev,
                result,
            }),
            Inbound::Reserved {
                reservation,
                execution,
                result,
            } if !self.closed => self.reserved(reservation, execution, result),
            Inbound::Line { generation, line } if generation == self.generation && !self.closed => {
                self.line(&line)
            }
            Inbound::Ended { generation } if generation == self.generation && !self.closed => {
                self.ended()
            }
            Inbound::Silent { generation } if generation == self.generation && !self.closed => {
                // The runner can become ready while this message is on its way.
                if self.runner.as_ref().is_some_and(|r| r.waits.is_some()) {
                    self.give_up("The layout runner did not start in time.")
                } else {
                    Vec::new()
                }
            }
            Inbound::Drained { id } if !self.closed => self.drained(&id),
            Inbound::Reserved { .. }
            | Inbound::Line { .. }
            | Inbound::Ended { .. }
            | Inbound::Silent { .. }
            | Inbound::Drained { .. } => Vec::new(),
        }
    }

    /// A saved draft: hot apply when its grants are unchanged and its saved states open in it,
    /// else ask the person again or keep the last good version.
    fn developed(&mut self, files: Files, hash: String, session: u64) -> Events {
        let Some(develop) = self.develop.as_ref().filter(|d| d.session == session) else {
            return Vec::new();
        };
        let source = develop.source.clone();
        let bundle = match surface::ir::parse(&files, &hash) {
            Ok(bundle) => Rc::new(bundle),
            Err(problems) => {
                let id = match &source {
                    Source::Draft { name, .. } => name.clone(),
                    Source::Example(id) => id.clone(),
                };
                self.catalog.problems.retain(|(i, _)| *i != id);
                self.catalog.problems.push((id, problems));
                let mut events = self.reply(Reply::Catalog);
                events.push(notice(
                    "The saved draft has problems. The last good version stays in use.",
                ));
                return events;
            }
        };
        // A version that the person chose on the install sheet waits for a flow. It installs as they
        // chose, and a save of the watched draft never takes its place.
        if matches!(self.staged.get(bundle.id()), Some(Staged::Install { .. })) {
            return vec![notice(
                "The saved draft was not applied, because the version you chose to install waits for the flow that is running now.",
            )];
        }
        let approved = self
            .lists
            .lock()
            .surfaces
            .into_iter()
            .find(|l| l.develop && l.id == bundle.id());
        match approved {
            Some(locked) if grant_names(&bundle) == locked.grants => {
                // A migration that fails leaves the installed version, its files and its lock entry.
                if let Err(why) = self.opens_saved_states(&bundle) {
                    return vec![notice(why)];
                }
                // A flow of the version in use finishes on it. The newest save applies after it.
                let id = bundle.id().to_owned();
                if self.flows.busy(&id, &hash) {
                    self.staged.insert(
                        id,
                        Staged::Develop {
                            files,
                            hash,
                            session,
                        },
                    );
                    return vec![notice(
                        "The saved draft applies when the flow that is running now ends.",
                    )];
                }
                self.staged.remove(&id);
                if let Err(why) = self.persist_states(&bundle) {
                    return vec![notice(why)];
                }
                if let Err(why) = self.install(&bundle, &files, &source, true, true) {
                    return vec![notice(why)];
                }
                self.reload();
                self.reply(Reply::Catalog)
            }
            _ => {
                // The newest save needs the person again. An older save of this draft that waited
                // for a flow is not the draft any more, so it never applies afterwards.
                self.staged.retain(|_, s| !matches!(s, Staged::Develop { session: waiting, .. } if *waiting == session));
                self.reply(Reply::Reprompt { source, bundle })
            }
        }
    }

    /// Opens a call and returns at once. Its line waits for [`Self::reserved`].
    fn call(&mut self, call: &Call) -> Result<Events, String> {
        let stored = self
            .states
            .get(&call.instance)
            .filter(|s| s.surface == call.surface && s.seq >= call.seq)
            .ok_or("Studio has not saved this layout's state, so the flow did not start.")?
            .clone();
        // This very call is open already, and its runner has it or gets it when it starts again.
        let Some(reservation) = self.flows.start(call, &self.session)? else {
            return Ok(Vec::new());
        };
        let reserve = Reserve {
            reservation,
            execution: call.execution.clone(),
            instance: call.instance.clone(),
            stored,
            repo: call.repo.clone(),
        };
        if let Err(why) = self.queue(Job::Reserve(reserve)) {
            self.flows.end(&call.execution);
            self.drain_later(&call.surface);
            return Err(why);
        }
        Ok(Vec::new())
    }

    /// The disk answered for a call. The save that counted its sequence is there before the runner sees
    /// the id. If it is not, nothing is sent, so a click after a crash never reuses an id.
    fn reserved(
        &mut self,
        reservation: u64,
        execution: String,
        result: Result<Option<PathBuf>, String>,
    ) -> Events {
        // A flow that ended meanwhile, as when the runner was given up, was settled then.
        if !self.flows.waits(&execution, reservation) {
            return Vec::new();
        }
        let sent = result.and_then(|workspace| {
            self.flows.release(&execution, workspace);
            self.deliver(&execution)
        });
        let Err(why) = sent else {
            return Vec::new();
        };
        // If the runner got the line after all, its question names a flow that is not open, so it is
        // declined.
        if let Some(surface) = self.flows.end(&execution) {
            self.drain_later(&surface);
        }
        self.reply(Reply::Settled {
            execution,
            ok: false,
            patch: Vec::new(),
            reason: Some(why),
        })
    }

    /// Sends a call that the disk answered. A fresh runner receives every such call, and this one with
    /// them.
    fn deliver(&mut self, execution: &str) -> Result<(), String> {
        let lines: Vec<String> = if self.runner.is_some() {
            self.flows.line(execution).into_iter().collect()
        } else {
            self.start()?;
            self.flows.lines()
        };
        lines.into_iter().try_for_each(|line| self.write(line))
    }

    fn write(&self, line: String) -> Result<(), String> {
        self.runner
            .as_ref()
            .ok_or("The layout runner is not running.")?
            .write(line)
    }

    fn start(&mut self) -> Result<(), String> {
        if self.closed {
            return Err("Studio is closing.".into());
        }
        self.generation += 1;
        self.runner = Some((self.launch)(&self.host, self.generation, &self.inbox)?);
        Ok(())
    }

    fn line(&mut self, line: &str) -> Events {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Vec::new();
        };
        let text = |key: &str| {
            message
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let execution = text("execution");
        match message.get("t").and_then(Value::as_str) {
            Some("ready") => {
                if let Some(runner) = &mut self.runner {
                    runner.waits = None;
                }
                Vec::new()
            }
            Some("ask") => {
                let step = text("step");
                let command: Option<Vec<String>> = message
                    .get("command")
                    .and_then(Value::as_array)
                    .and_then(|words| {
                        words
                            .iter()
                            .map(|w| w.as_str().map(str::to_owned))
                            .collect()
                    });
                match self.flows.ask(&execution, &step, command.clone()) {
                    Ask::Show => self.reply(Reply::Ask {
                        execution,
                        step,
                        title: text("title"),
                        command: command.unwrap_or_default(),
                    }),
                    Ask::Answered(line) | Ask::Decline(line) => {
                        let _ = self.write(line);
                        Vec::new()
                    }
                }
            }
            Some(kind @ ("done" | "refused")) => {
                // No runner has a call that waits for the disk, so no line ends one.
                if !self.flows.sent(&execution) {
                    return Vec::new();
                }
                let Some(surface) = self.flows.end(&execution) else {
                    return Vec::new();
                };
                // The page settles this flow in the same turn, before the queued message is read.
                self.drain_later(&surface);
                let patch = message.get("patch").and_then(Value::as_array);
                let settled = match (kind, patch) {
                    ("done", Some(patch)) => Reply::Settled {
                        execution,
                        ok: message.get("ok").and_then(Value::as_bool).unwrap_or(false),
                        patch: patch.clone(),
                        reason: message
                            .get("reason")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    },
                    // Without its patch a success would keep only the optimistic steps.
                    ("done", None) => Reply::Settled {
                        execution,
                        ok: false,
                        patch: Vec::new(),
                        reason: Some(format!("The flow's result was damaged. {UNAPPLIED}")),
                    },
                    _ => Reply::Settled {
                        execution,
                        ok: false,
                        patch: Vec::new(),
                        reason: Some(text("detail"))
                            .filter(|d| !d.is_empty())
                            .or_else(|| Some(text("code"))),
                    },
                };
                self.reply(settled)
            }
            _ => Vec::new(),
        }
    }

    /// The runner ended. Open calls go to a new runner with the same execution ids. A call that waits
    /// for the disk was never with this one, and it starts a runner itself when its time comes.
    fn ended(&mut self) -> Events {
        self.runner = None;
        if !self.flows.any_sent() {
            return Vec::new();
        }
        let now = Instant::now();
        self.restarts
            .retain(|at| now.duration_since(*at) < Duration::from_secs(60));
        let mut events = self.reply(Reply::Lost);
        if self.restarts.len() < RESTARTS {
            self.restarts.push(now);
            let resent = self.start().is_ok()
                && self
                    .flows
                    .lines()
                    .into_iter()
                    .all(|call| self.write(call).is_ok());
            if resent {
                events.push(Event::Surface(Reply::Resent));
                return events;
            }
        }
        events.extend(self.give_up("The layout runner stopped."));
        events
    }

    /// Ends every open flow as failed, and the runner with them. A click starts another one. A command
    /// of these flows may have run or still run in its tab, so each reason says so after `why`.
    fn give_up(&mut self, why: &str) -> Events {
        self.runner = None;
        let mut events = Vec::new();
        let mut layouts = BTreeSet::new();
        for (execution, surface) in self.flows.end_all() {
            layouts.insert(surface);
            events.push(Event::Surface(Reply::Settled {
                execution,
                ok: false,
                patch: Vec::new(),
                reason: Some(format!("{why} {UNAPPLIED}")),
            }));
        }
        for id in layouts {
            self.drain_later(&id);
        }
        events.push(Event::Surface(Reply::Resent));
        events
    }

    /// Stops watching, closes the runner's input and waits for every queued state to be written.
    /// Nothing starts again afterwards.
    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.stop_developing();
        // Lines and the end of this runner say nothing now, and nothing restarts it. Open flows,
        // questions and answers end here, and the next start of the app knows none of them. A call that
        // waits for the disk never starts. Its sequence is still written below, and is not used again.
        self.generation += 1;
        self.flows.end_all();
        if let Some(runner) = self.runner.take() {
            runner.finish();
        }
        self.saver = None;
        if let Some(saver) = self.saver_thread.take() {
            let _ = saver.join();
        }
        // A state whose save failed before, such as on a full disk, gets one more try.
        for (instance, stored) in &self.states {
            let _ = self.saved.persist(instance, stored);
        }
        // Every flow ends with the app, so a reviewed version that waited for one installs now, once
        // the queued states are written, after the same check of its saved states and only if its
        // newest states are on disk. Nothing starts watching a folder while closing.
        for staged in std::mem::take(&mut self.staged).into_values() {
            if let Staged::Install {
                source,
                files,
                hash,
                ..
            } = staged
            {
                let _ = self.install_files(source, files, hash, false);
            }
        }
    }
}

impl Drop for Surfaces {
    fn drop(&mut self) {
        self.close();
    }
}

fn read_source(host: &Host, source: &Source) -> Result<Files, String> {
    match source {
        Source::Example(id) => surface::example(id)
            .map(surface::Embedded::files)
            .ok_or_else(|| "This example is not part of Studio.".into()),
        Source::Draft { repo, name } => {
            if !valid_draft(name) {
                return Err("The draft name is not valid.".into());
            }
            read_draft(host, repo, name)
        }
    }
}

fn grant_names(bundle: &Bundle) -> BTreeSet<String> {
    bundle
        .manifest
        .grants
        .iter()
        .map(|g| g.name().to_owned())
        .collect()
}

fn problem(message: &str) -> Problem {
    Problem {
        file: "bundle".into(),
        pointer: String::new(),
        message: message.into(),
    }
}

#[cfg(test)]
#[path = "surfaces_tests.rs"]
mod tests;

#[cfg(test)]
mod schedule;
