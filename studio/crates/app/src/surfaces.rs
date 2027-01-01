//! Installed Surfaces on this computer.
//!
//! Everything lives in the private app folder, which one app holds under its lock:
//!
//! ```text
//! surfaces/lock.json                 id → hash, approved grants and origin
//! surfaces/defaults.json             per task, path glob, new work and everywhere
//! surfaces/installed/<hash>/...      the exact files that a person reviewed
//! surfaces/state/<digest>.json       committed state of one instance
//! surfaces/engine/                   the runner's execution store
//! ```
//!
//! A bundle is installed only by `Request::Install` with the hash that the person saw. A draft in a
//! repository is listed by name and read only for Preview, Install or Develop. Flows run in the
//! host's runner, a child of this app that speaks JSON lines on its standard streams. The host wire
//! never carries them, so the paired browser is unchanged.
//!
//! The state that counted a flow's sequence is on disk before its call reaches the runner, so an
//! execution id is never used for two calls, even after a crash or a failed save.
//!
//! A new version of a layout whose flows are running waits. The lock keeps naming the version in
//! use until its last flow ends and the page has run what waited for it, then the new version's
//! migration is checked again against the state those flows left, and only then is it installed.
//! The newest states of the layout are written first, and a state that cannot be written keeps
//! the version in use. A version that the person chose waits as chosen, whatever the watched
//! draft saves in the meantime.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::rc::Rc;
use std::sync::{Arc, Mutex, PoisonError, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use async_channel::Sender;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use studio_ui::Event;
use studio_ui::surface::runtime::Engine;
use studio_ui::surface::{
    self, Answer, Bundle, Call, Catalog, DraftCard, Files, Listing, Origin, Problem, Reply,
    Request, Source, Stored, canonical_hash, reduce,
};

use crate::host::Host;
use crate::live::Message;

const MAX_STATE_FILE: u64 = 512 * 1024;
const MAX_LINE: u64 = 2 * 1024 * 1024;
/// The longest line that the runner reads. A longer call is refused here instead of lost there.
const RUNNER_LINE: usize = 1024 * 1024;
const RESTARTS: usize = 3;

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
    Line {
        generation: u64,
        line: String,
    },
    Ended {
        generation: u64,
    },
    /// The last flow of this layout ended, and the page has seen it. A version that waits for it
    /// installs now unless a binding that waited started another flow.
    Drained {
        id: String,
    },
}

/// One call that the runner has not answered yet.
struct Open {
    surface: String,
    hash: String,
    /// The call in the form the runner reads. It is resent after a restart.
    line: String,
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

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Locked {
    id: String,
    hash: String,
    grants: BTreeSet<String>,
    develop: bool,
    /// The draft folder that the person develops from, if any.
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct LockFile {
    version: u8,
    surfaces: Vec<Locked>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct DefaultsFile {
    version: u8,
    tasks: BTreeMap<String, String>,
    paths: Vec<(String, String)>,
    home: Option<String>,
    user: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StateFile {
    version: u8,
    instance: String,
    surface: String,
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    rev: u64,
    seq: u64,
    value: Value,
}

/// The same fields as [`StateFile`], borrowed, so a save never copies the state to encode it.
#[derive(Serialize)]
struct StateOut<'a> {
    version: u8,
    instance: &'a str,
    surface: &'a str,
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    rev: u64,
    seq: u64,
    value: &'a Value,
}

impl StateFile {
    fn stored(self) -> Stored {
        Stored {
            surface: self.surface,
            schema_version: self.schema_version,
            rev: self.rev,
            seq: self.seq,
            value: self.value,
        }
    }
}

/// One state file to write, already encoded and within the size that Studio reads back.
struct Save {
    instance: String,
    key: (u64, u64),
    bytes: Vec<u8>,
}

/// The revision and sequence of each state on disk. Writers hold it while they write, so the
/// saver and a call's reservation never interleave and never put an older state over a newer one.
#[derive(Clone, Default)]
struct Written(Arc<Mutex<HashMap<String, (u64, u64)>>>);

fn state_path(folder: &Path, instance: &str) -> PathBuf {
    folder.join(format!("{}.json", digest(instance)))
}

fn encode(instance: &str, stored: &Stored) -> Result<Vec<u8>, String> {
    let file = StateOut {
        version: 1,
        instance,
        surface: &stored.surface,
        schema_version: stored.schema_version,
        rev: stored.rev,
        seq: stored.seq,
        value: &stored.value,
    };
    // A deeper value would be written but never read back, and its sequence would be lost with it.
    if reduce::deeper_than(&stored.value, reduce::MAX_NESTING) {
        return Err(
            "The layout's state nests deeper than Studio reads back, so it was not saved.".into(),
        );
    }
    let bytes =
        serde_json::to_vec(&file).map_err(|_| "The state could not be encoded.".to_owned())?;
    if bytes.len() as u64 > MAX_STATE_FILE {
        return Err("The layout's state is larger than Studio keeps, so it was not saved.".into());
    }
    Ok(bytes)
}

fn write_state(
    folder: &Path,
    written: &Written,
    instance: &str,
    key: (u64, u64),
    bytes: &[u8],
) -> Result<(), String> {
    let mut done = written.0.lock().unwrap_or_else(PoisonError::into_inner);
    if done.get(instance).is_some_and(|on_disk| *on_disk >= key) {
        return Ok(());
    }
    store(&state_path(folder, instance), bytes)
        .map_err(|_| "The state could not be saved on this Mac.".to_owned())?;
    done.insert(instance.to_owned(), key);
    Ok(())
}

struct Runner {
    child: Child,
    writer: mpsc::Sender<String>,
}

impl Runner {
    /// Closes the runner's input after the lines already queued and gives it a second to end on
    /// its own. It stores nothing for a question that is still open, so the same call resumes
    /// after the next start. Whatever is left is killed when the runner drops.
    fn finish(mut self) {
        self.writer = mpsc::channel::<String>().0;
        let until = Instant::now() + Duration::from_secs(1);
        while Instant::now() < until {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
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
    catalog: Catalog,
    states: HashMap<String, Stored>,
    written: Written,
    saver: Option<mpsc::Sender<Save>>,
    saver_thread: Option<thread::JoinHandle<()>>,
    runner: Option<Runner>,
    generation: u64,
    /// Open calls by execution id. They are resent after a restart.
    calls: BTreeMap<String, Open>,
    /// Reviewed versions by layout id, each waiting for the flows of the version in use.
    staged: BTreeMap<String, Staged>,
    /// The person's answers by execution and step, kept until the flow ends. A runner that
    /// restarted before it read one asks again, and the same answer goes back without a new sheet.
    answers: BTreeMap<(String, String), String>,
    restarts: Vec<Instant>,
    develop: Option<Develop>,
    sessions: u64,
    closed: bool,
}

/// `file.part`, synced, renamed over `file`, then the folder is synced. A crash leaves either file.
pub(crate) fn store(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let partial = path.with_extension("part");
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&partial)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&partial, path)?;
    if let Some(parent) = path.parent() {
        File::open(parent)?.sync_all()?;
    }
    Ok(())
}

fn private_dir(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)
}

/// A regular file of this user, not linked, of bounded size.
fn read_private(path: &Path, max: u64) -> Option<Vec<u8>> {
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_file() || info.len() > max {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(max)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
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

/// A folder name under `installed`, which is always a lowercase sha256.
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

impl Surfaces {
    pub fn open(folder: PathBuf, host: Host, inbox: Sender<Message>) -> io::Result<Self> {
        for sub in ["", "installed", "state", "engine"] {
            private_dir(&folder.join(sub))?;
        }
        let written = Written::default();
        let (saver, saves) = mpsc::channel::<Save>();
        let (state_folder, done, on_disk) = (folder.join("state"), inbox.clone(), written.clone());
        let saver_thread = thread::Builder::new()
            .name("studio-surface-state".into())
            .spawn(move || {
                while let Ok(first) = saves.recv() {
                    // Coalesce: only the newest state of each instance is written.
                    let mut batch: BTreeMap<String, Save> =
                        BTreeMap::from([(first.instance.clone(), first)]);
                    while let Ok(next) = saves.try_recv() {
                        batch.insert(next.instance.clone(), next);
                    }
                    for (instance, save) in batch {
                        let result =
                            write_state(&state_folder, &on_disk, &instance, save.key, &save.bytes);
                        let rev = save.key.0;
                        let _ = done.try_send(Message::Surface(Inbound::Saved {
                            instance,
                            rev,
                            result,
                        }));
                    }
                }
            })?;
        let mut surfaces = Self {
            folder,
            host,
            inbox,
            catalog: Catalog::default(),
            states: HashMap::new(),
            written,
            saver: Some(saver),
            saver_thread: Some(saver_thread),
            runner: None,
            generation: 0,
            calls: BTreeMap::new(),
            staged: BTreeMap::new(),
            answers: BTreeMap::new(),
            restarts: Vec::new(),
            develop: None,
            sessions: 0,
            closed: false,
        };
        // Nothing watches a draft after a restart, so no layout stays marked as developed. The person
        // chooses Develop from folder again to resume.
        surfaces.clear_develop_flags();
        surfaces.reload();
        Ok(surfaces)
    }

    pub fn catalog(&self) -> Catalog {
        self.catalog.clone()
    }

    fn lock(&self) -> LockFile {
        read_private(&self.folder.join("lock.json"), 256 * 1024)
            .and_then(|bytes| serde_json::from_slice::<LockFile>(&bytes).ok())
            .filter(|l| l.version == 1)
            .unwrap_or(LockFile {
                version: 1,
                surfaces: Vec::new(),
            })
    }

    fn write_lock(&self, lock: &LockFile) -> Result<(), String> {
        let bytes =
            serde_json::to_vec_pretty(lock).map_err(|_| "The layout list could not be encoded.")?;
        store(&self.folder.join("lock.json"), &bytes)
            .map_err(|_| "The layout list could not be saved.".into())
    }

    fn defaults(&self) -> surface::Defaults {
        let file = read_private(&self.folder.join("defaults.json"), 256 * 1024)
            .and_then(|bytes| serde_json::from_slice::<DefaultsFile>(&bytes).ok())
            .filter(|d| d.version == 1)
            .unwrap_or_default();
        surface::Defaults {
            tasks: file.tasks,
            paths: file.paths,
            home: file.home,
            user: file.user,
        }
    }

    fn write_defaults(&self, defaults: &surface::Defaults) -> Result<(), String> {
        let file = DefaultsFile {
            version: 1,
            tasks: defaults.tasks.clone(),
            paths: defaults.paths.clone(),
            home: defaults.home.clone(),
            user: defaults.user.clone(),
        };
        let bytes =
            serde_json::to_vec_pretty(&file).map_err(|_| "Defaults could not be encoded.")?;
        store(&self.folder.join("defaults.json"), &bytes)
            .map_err(|_| "Defaults could not be saved.".into())
    }

    /// Reads every installed bundle again and checks its hash. A damaged one is listed as a
    /// problem and never drawn.
    fn reload(&mut self) {
        let mut catalog = Catalog {
            defaults: self.defaults(),
            ..Catalog::default()
        };
        for locked in self.lock().surfaces {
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
        catalog.developing = self.develop.as_ref().map(|d| d.source.clone());
        self.catalog = catalog;
    }

    fn read_state(&self, path: &Path) -> Option<StateFile> {
        let file: StateFile = serde_json::from_slice(&read_private(path, MAX_STATE_FILE)?).ok()?;
        (file.version == 1).then_some(file)
    }

    /// The newest state: what this window saved, else what the disk holds. A partial write is
    /// never read, because only a complete file is renamed into place.
    pub fn state(&self, instance: &str) -> Option<Stored> {
        if let Some(found) = self.states.get(instance) {
            return Some(found.clone());
        }
        let file = self.read_state(&state_path(&self.folder.join("state"), instance))?;
        (file.instance == instance).then(|| file.stored())
    }

    /// Every saved state of this layout must open in the new version, migrated where its schema
    /// is older. Otherwise the new version is not installed and the version in use stays.
    ///
    /// A state file that cannot be read could belong to this layout, so it refuses the new
    /// version too, as does a folder that cannot be listed. Nothing is skipped in silence.
    fn opens_saved_states(&self, bundle: &Rc<Bundle>) -> Result<(), String> {
        let manifest = &bundle.manifest;
        let unreadable = || {
            format!(
                "{} {} was not installed, because a saved layout state on this Mac cannot be read. The version in use stays.",
                manifest.title, manifest.version
            )
        };
        let mut found: BTreeMap<String, Stored> = BTreeMap::new();
        let entries = match fs::read_dir(self.folder.join("state")) {
            Ok(entries) => Some(entries),
            // Nothing was ever saved here, so no saved state can refuse the new version.
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(_) => return Err(unreadable()),
        };
        for entry in entries.into_iter().flatten() {
            let path = entry.map_err(|_| unreadable())?.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let file = self.read_state(&path).ok_or_else(unreadable)?;
            if file.surface == bundle.id() {
                found.insert(file.instance.clone(), file.stored());
            }
        }
        for (instance, stored) in &self.states {
            if stored.surface == bundle.id() {
                found.insert(instance.clone(), stored.clone());
            }
        }
        for (instance, stored) in found {
            Engine::default()
                .open(&instance, bundle.clone(), Some(stored))
                .map_err(|why| {
                    format!(
                        "{} {} cannot open its saved state. {why} The version in use stays.",
                        manifest.title, manifest.version
                    )
                })?;
        }
        Ok(())
    }

    /// Writes the newest state of every instance of this layout that the disk does not hold yet.
    /// A new version replaces the one in use only over states that are on disk. A state that only
    /// this window holds, such as one whose save failed, is lost in a crash, and the older state on
    /// disk might not open in the new version, while the files of the version it fits are gone.
    fn persist_states(&self, bundle: &Bundle) -> Result<(), String> {
        let manifest = &bundle.manifest;
        let unsaved = || {
            format!(
                "{} {} was not installed, because Studio could not save this layout's newest state on this Mac. The version in use stays.",
                manifest.title, manifest.version
            )
        };
        let folder = self.folder.join("state");
        for (instance, stored) in self.states.iter().filter(|(_, s)| s.surface == bundle.id()) {
            let bytes = encode(instance, stored).map_err(|_| unsaved())?;
            write_state(
                &folder,
                &self.written,
                instance,
                (stored.rev, stored.seq),
                &bytes,
            )
            .map_err(|_| unsaved())?;
        }
        Ok(())
    }

    /// Whether a flow of another version of this layout is still open. Its version must stay
    /// installed until it ends, because the runner admits only the version that the lock names.
    fn busy(&self, id: &str, hash: &str) -> bool {
        self.calls
            .values()
            .any(|open| open.surface == id && open.hash != hash)
    }

    /// After a flow of `id` ended: once the page has seen that end and run what waited for it, a
    /// version that waits tries to install. The message is queued behind the events of this turn.
    fn drain_later(&self, id: &str) {
        if self.staged.contains_key(id) && !self.calls.values().any(|open| open.surface == id) {
            let _ = self
                .inbox
                .try_send(Message::Surface(Inbound::Drained { id: id.to_owned() }));
        }
    }

    /// Installs a version that waited, unless a flow of the version in use started again. Its
    /// saved states are checked again first, because the flows that ended may have changed them.
    fn drained(&mut self, id: &str) -> Vec<Event<studio_link::Ticket>> {
        match self.staged.get(id) {
            Some(staged) if !self.busy(id, staged.hash()) => {}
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

    fn reply(&self, reply: Reply) -> Vec<Event<studio_link::Ticket>> {
        vec![Event::Surface(reply)]
    }

    /// One request from the page. Results arrive later as events.
    pub fn request(&mut self, request: Request) -> Result<Vec<Event<studio_link::Ticket>>, String> {
        match request {
            Request::Save { instance, stored } => {
                // What this window saved or, after a restart, what the disk holds is the newest.
                let newest = self.state(&instance).map_or((0, 0), |s| (s.rev, s.seq));
                if (stored.rev, stored.seq) < newest {
                    return Err("An older state cannot replace a newer one.".into());
                }
                let bytes = encode(&instance, &stored)?;
                let saver = self
                    .saver
                    .as_ref()
                    .ok_or("Layout state cannot be saved now.")?;
                let save = Save {
                    instance: instance.clone(),
                    key: (stored.rev, stored.seq),
                    bytes,
                };
                saver
                    .send(save)
                    .map_err(|_| "Layout state cannot be saved now.".to_owned())?;
                self.states.insert(instance, stored);
                Ok(Vec::new())
            }
            Request::Call(call) => self.call(call),
            Request::Answer {
                execution,
                step,
                answer,
            } => {
                // The flow already ended, or never started here. Nothing runs for a late answer.
                if !self.calls.contains_key(&execution) {
                    return Ok(Vec::new());
                }
                let line = match answer {
                    Answer::Ran { exit, log } => json!({ "t": "answer", "execution": execution, "step": step, "approved": true, "exit": exit, "log": log }),
                    Answer::Denied(reason) => json!({ "t": "answer", "execution": execution, "step": step, "approved": false, "reason": reason }),
                }
                .to_string();
                self.answers.insert((execution, step), line.clone());
                // A runner that stopped before it read this asks again after its restart, and the
                // kept answer replies then.
                if self.runner.is_some() {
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
            Request::Remove { id } => {
                // A version that waited for this layout's flows never installs after its removal.
                self.staged.remove(&id);
                let mut lock = self.lock();
                let removed: Vec<Locked> = lock
                    .surfaces
                    .iter()
                    .filter(|l| l.id == id)
                    .cloned()
                    .collect();
                lock.surfaces.retain(|l| l.id != id);
                self.write_lock(&lock)?;
                let mut defaults = self.defaults();
                defaults.drop_surface(&id);
                self.write_defaults(&defaults)?;
                // The watched draft is the folder that the removed layout came from, whatever its id.
                let watched = self.develop.as_ref().is_some_and(|d| match &d.source {
                    Source::Draft { repo, name } => removed.iter().any(|l| {
                        l.repo.as_deref() == Some(repo.as_str())
                            && l.name.as_deref() == Some(name.as_str())
                    }),
                    Source::Example(_) => false,
                });
                if watched {
                    self.stop_developing();
                }
                self.sweep(&lock);
                self.reload();
                Ok(self.reply(Reply::Catalog))
            }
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
                let mut defaults = self.defaults();
                defaults.set(scope, surface);
                self.write_defaults(&defaults)?;
                self.catalog.defaults = defaults;
                Ok(self.reply(Reply::Catalog))
            }
        }
    }

    fn install_request(
        &mut self,
        source: Source,
        hash: String,
        develop: bool,
    ) -> Result<Vec<Event<studio_link::Ticket>>, String> {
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
    ) -> Result<Vec<Event<studio_link::Ticket>>, String> {
        let bundle = Rc::new(
            surface::ir::parse(&files, &hash)
                .map_err(|p| format!("The layout has {} problems.", p.len()))?,
        );
        self.opens_saved_states(&bundle)?;
        let id = bundle.id().to_owned();
        if self.busy(&id, &hash) {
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
        let replaced = self.lock().surfaces.into_iter().find(|l| l.id == id);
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
        events.push(notice(format!(
            "Installed {} {}. Choose where to use it in Layout.",
            bundle.manifest.title, bundle.manifest.version
        )));
        Ok(events)
    }

    /// Writes the files under their hash and the approval in the lock. `unwatched` clears every
    /// other entry's developed mark in the same write, because the watcher stopped. A developed
    /// entry is then the only one marked, because one folder is watched at a time.
    fn install(
        &self,
        bundle: &Bundle,
        files: &Files,
        source: &Source,
        develop: bool,
        unwatched: bool,
    ) -> Result<(), String> {
        let installed = self.folder.join("installed");
        let target = installed.join(&bundle.hash);
        // A folder of this name is reused only while its files still match the name.
        let intact = read_bundle(&target).is_ok_and(|found| canonical_hash(&found) == bundle.hash);
        if !intact {
            let partial = installed.join(format!(".{}.part", bundle.hash));
            let _ = fs::remove_dir_all(&partial);
            let failed = |_| "The layout could not be saved on this Mac.".to_owned();
            private_dir(&partial).map_err(failed)?;
            for (name, bytes) in files {
                let path = partial.join(name);
                if let Some(parent) = path.parent() {
                    private_dir(parent).map_err(failed)?;
                }
                store(&path, bytes).map_err(failed)?;
            }
            match fs::symlink_metadata(&target) {
                Ok(info) if info.is_dir() => fs::remove_dir_all(&target).map_err(failed)?,
                Ok(_) => fs::remove_file(&target).map_err(failed)?,
                Err(_) => {}
            }
            fs::rename(&partial, &target).map_err(failed)?;
        }
        let mut lock = self.lock();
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
        self.write_lock(&lock)?;
        self.sweep(&lock);
        Ok(())
    }

    /// Removes installed folders that the lock no longer names, such as each version that a
    /// developed draft replaced. A new version is installed only when no flow of the one it
    /// replaces is open, so a flow never loses the folder of the version that started it.
    fn sweep(&self, lock: &LockFile) {
        let keep: BTreeSet<&str> = lock.surfaces.iter().map(|l| l.hash.as_str()).collect();
        let Ok(entries) = fs::read_dir(self.folder.join("installed")) else {
            return;
        };
        for entry in entries.filter_map(Result::ok) {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if is_hash(&name) && !keep.contains(name.as_str()) {
                let _ = fs::remove_dir_all(entry.path());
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
        let mut lock = self.lock();
        if lock.surfaces.iter().any(|l| l.develop) {
            for l in &mut lock.surfaces {
                l.develop = false;
            }
            let _ = self.write_lock(&lock);
        }
    }

    /// Stops watching, so the developed layout becomes an ordinary installed one. A developed mark
    /// that no watcher stands behind is cleared too, so stopping always reconciles the lock.
    fn stop_developing(&mut self) {
        self.stop_watcher();
        self.clear_develop_flags();
    }

    /// Applies news from another thread on the UI thread.
    pub fn handle(&mut self, inbound: Inbound) -> Vec<Event<studio_link::Ticket>> {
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
            Inbound::Line { generation, line } if generation == self.generation && !self.closed => {
                self.line(&line)
            }
            Inbound::Ended { generation } if generation == self.generation && !self.closed => {
                self.ended()
            }
            Inbound::Drained { id } if !self.closed => self.drained(&id),
            Inbound::Line { .. } | Inbound::Ended { .. } | Inbound::Drained { .. } => Vec::new(),
        }
    }

    /// A saved draft: hot apply when its grants are unchanged and its saved states open in it,
    /// else ask the person again or keep the last good version.
    fn developed(
        &mut self,
        files: Files,
        hash: String,
        session: u64,
    ) -> Vec<Event<studio_link::Ticket>> {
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
                if self.busy(&id, &hash) {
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

    fn call(&mut self, call: Call) -> Result<Vec<Event<studio_link::Ticket>>, String> {
        // The save that counted this call's sequence reaches the disk before the runner sees the id.
        // If it cannot, nothing is sent, so a later click after a crash never reuses this id.
        let stored = self
            .states
            .get(&call.instance)
            .filter(|s| s.surface == call.surface && s.seq >= call.seq)
            .cloned()
            .ok_or("Studio has not saved this layout's state, so the flow did not start.")?;
        let bytes = encode(&call.instance, &stored)?;
        write_state(
            &self.folder.join("state"),
            &self.written,
            &call.instance,
            (stored.rev, stored.seq),
            &bytes,
        )?;
        let workspace = call
            .repo
            .as_deref()
            .and_then(|repo| self.host.checkout(Some(repo)));
        let line = json!({
            "t": "call",
            "execution": call.execution,
            "instance": call.instance,
            "surface": call.surface,
            "hash": call.hash,
            "flow": call.flow,
            "base": call.base,
            "seq": call.seq,
            "input": call.input,
            "task": call.task,
            "workspace": workspace,
        })
        .to_string();
        if line.len() > RUNNER_LINE {
            return Err("The flow's input is larger than 1 MiB, so it did not start.".into());
        }
        let open = Open {
            surface: call.surface.clone(),
            hash: call.hash.clone(),
            line: line.clone(),
        };
        self.calls.insert(call.execution.clone(), open);
        let sent = self.send(line);
        if sent.is_err() {
            self.calls.remove(&call.execution);
            self.drain_later(&call.surface);
        }
        sent
    }

    fn send(&mut self, line: String) -> Result<Vec<Event<studio_link::Ticket>>, String> {
        if self.runner.is_none() {
            self.start()?;
            // A fresh runner receives every open call first, then this line if it is new.
            let open: Vec<String> = self.calls.values().map(|o| o.line.clone()).collect();
            for call in open {
                self.write(call)?;
            }
            if self.calls.values().any(|c| c.line == line) {
                return Ok(Vec::new());
            }
        }
        self.write(line)?;
        Ok(Vec::new())
    }

    fn write(&mut self, line: String) -> Result<(), String> {
        let runner = self
            .runner
            .as_ref()
            .ok_or("The layout runner is not running.")?;
        runner
            .writer
            .send(line)
            .map_err(|_| "The layout runner stopped.".into())
    }

    fn start(&mut self) -> Result<(), String> {
        if self.closed {
            return Err("Studio is closing.".into());
        }
        let Some(program) = self.host.program.clone() else {
            return Err("Flows need the Studio host program, which this app cannot find.".into());
        };
        self.generation += 1;
        let generation = self.generation;
        let logs = self.host.home.join("logs");
        private_dir(&logs).map_err(|_| "The layout runner cannot start.")?;
        // The first runner of this window starts a new log, and a restart adds to it, so the reason of
        // the crash before it stays readable.
        let mut options = OpenOptions::new();
        options.create(true).mode(0o600);
        if generation == 1 {
            options.write(true).truncate(true);
        } else {
            options.append(true);
        }
        let errors = options
            .open(logs.join("surfaces-error.log"))
            .map_err(|_| "The layout runner cannot start.")?;
        let mut command = Command::new(&program.bun);
        // The private folder is the working folder, and no `.env` file there or anywhere is read.
        command
            .arg("--no-install")
            .arg("--no-env-file")
            .arg(&program.entry)
            .args(["surfaces", "--home"])
            .arg(&self.host.home)
            .current_dir(&self.host.home)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(errors);
        // Only what a program needs to start. No token, key or account variable reaches it.
        for name in ["PATH", "HOME", "TMPDIR", "LANG"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        let mut child = command
            .spawn()
            .map_err(|_| "The layout runner could not start.")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("The layout runner could not start.")?;
        let stdin = child
            .stdin
            .take()
            .ok_or("The layout runner could not start.")?;
        let inbox = self.inbox.clone();
        thread::Builder::new()
            .name("studio-surface-runner".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    let mut line = String::new();
                    match reader.by_ref().take(MAX_LINE).read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let message = Message::Surface(Inbound::Line { generation, line });
                            if inbox.try_send(message).is_err() {
                                return;
                            }
                        }
                    }
                }
                let _ = inbox.try_send(Message::Surface(Inbound::Ended { generation }));
            })
            .map_err(|_| "The layout runner could not start.")?;
        let (writer, lines) = mpsc::channel::<String>();
        thread::Builder::new()
            .name("studio-surface-writer".into())
            .spawn(move || write_lines(stdin, &lines))
            .map_err(|_| "The layout runner could not start.")?;
        self.runner = Some(Runner { child, writer });
        Ok(())
    }

    /// Forgets the kept answers of a flow that ended.
    fn ended_flow(&mut self, execution: &str) {
        self.answers.retain(|(e, _), _| e != execution);
    }

    fn line(&mut self, line: &str) -> Vec<Event<studio_link::Ticket>> {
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
            Some("ask") => {
                let step = text("step");
                // The person answered before the runner restarted. The same answer goes again, and
                // nobody is asked twice for one step.
                if let Some(kept) = self
                    .answers
                    .get(&(execution.clone(), step.clone()))
                    .cloned()
                {
                    let _ = self.write(kept);
                    return Vec::new();
                }
                let command: Option<Vec<String>> = message
                    .get("command")
                    .and_then(Value::as_array)
                    .and_then(|words| {
                        words
                            .iter()
                            .map(|w| w.as_str().map(str::to_owned))
                            .collect()
                    });
                match command {
                    Some(command)
                        if self.calls.contains_key(&execution)
                            && surface::ir::valid_command(&command) =>
                    {
                        self.reply(Reply::Ask {
                            execution,
                            step,
                            title: text("title"),
                            command,
                        })
                    }
                    // Nobody can be shown this question, so the flow ends as declined instead of waiting.
                    _ => {
                        let reason = "Studio cannot show this command, so it did not run.";
                        let line = json!({ "t": "answer", "execution": execution, "step": step, "approved": false, "reason": reason });
                        let _ = self.write(line.to_string());
                        Vec::new()
                    }
                }
            }
            Some(kind @ ("done" | "refused")) => {
                let Some(open) = self.calls.remove(&execution) else {
                    return Vec::new();
                };
                self.ended_flow(&execution);
                // The page settles this flow in the same turn, before the queued message is read.
                self.drain_later(&open.surface);
                let settled = if kind == "done" {
                    let patch = message
                        .get("patch")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let ok = message.get("ok").and_then(Value::as_bool).unwrap_or(false);
                    let reason = message
                        .get("reason")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    Reply::Settled {
                        execution,
                        ok,
                        patch,
                        reason,
                    }
                } else {
                    let reason = Some(text("detail"))
                        .filter(|d| !d.is_empty())
                        .or_else(|| Some(text("code")));
                    Reply::Settled {
                        execution,
                        ok: false,
                        patch: Vec::new(),
                        reason,
                    }
                };
                self.reply(settled)
            }
            _ => Vec::new(),
        }
    }

    /// The runner ended. Open calls go to a new runner with the same execution ids.
    fn ended(&mut self) -> Vec<Event<studio_link::Ticket>> {
        self.runner = None;
        if self.calls.is_empty() {
            return Vec::new();
        }
        let now = Instant::now();
        self.restarts
            .retain(|at| now.duration_since(*at) < Duration::from_secs(60));
        let mut events = self.reply(Reply::Lost);
        if self.restarts.len() < RESTARTS {
            self.restarts.push(now);
            if self.start().is_ok() {
                let open: Vec<String> = self.calls.values().map(|o| o.line.clone()).collect();
                if open.into_iter().all(|call| self.write(call).is_ok()) {
                    events.push(Event::Surface(Reply::Resent));
                    return events;
                }
            }
        }
        self.answers.clear();
        let mut ended = BTreeSet::new();
        for (execution, open) in std::mem::take(&mut self.calls) {
            ended.insert(open.surface);
            events.push(Event::Surface(Reply::Settled {
                execution,
                ok: false,
                patch: Vec::new(),
                reason: Some("The layout runner stopped. Nothing was applied.".into()),
            }));
        }
        for id in ended {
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
        // Lines and the end of this runner say nothing now, and nothing restarts it.
        self.generation += 1;
        self.calls.clear();
        self.answers.clear();
        if let Some(runner) = self.runner.take() {
            runner.finish();
        }
        self.saver = None;
        if let Some(saver) = self.saver_thread.take() {
            let _ = saver.join();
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

fn write_lines(mut stdin: ChildStdin, lines: &mpsc::Receiver<String>) {
    while let Ok(line) = lines.recv() {
        if stdin.write_all(line.as_bytes()).is_err()
            || stdin.write_all(b"\n").is_err()
            || stdin.flush().is_err()
        {
            return;
        }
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
