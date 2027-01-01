//! The Working Set's private storage and its discovery of rules and recipes.
//!
//! ```text
//! app/working-set.json                           the page's state, {"schemaVersion":1,…}
//! app/working-set.damaged.json                   an unreadable earlier file, kept for the person
//! app/working-set.damaged-2.json                 the next one, and so on, never replaced
//! app/personal/rules/*.json                      the person's own rules
//! app/personal/recipes/**/*.recipe.json          the person's own recipes
//! app/personal/rules/.brief.json.812-0.part      a personal file while it is saved, never listed
//! <checkout>/.smithers/rules/*.json              rules of the current repository
//! <checkout>/.smithers/recipes/**/*.recipe.json  its recipes
//! <checkout>/<folder>/.smithers/recipes/**/*.recipe.json    nearer package overrides
//! ```
//!
//! Only the app that holds `app/lock` opens this store. One thread writes every file with the
//! private atomic writer, so a crash leaves the last complete document and a half-written one is
//! never read. A document that the reader could not read back is never written, and a new
//! personal file claims its name only while the name is free. It is staged under a hidden name
//! that nothing else has. Saving replaces only a file that the person chose to replace, and
//! opening removes only a second name that a crash left, so no other file is ever lost. Another
//! thread finds files and looks again every second. It resolves a repository
//! only through the person's own settings, stays inside the checkout, follows no link, reads only
//! regular files of this user that neither the group nor anyone else can change, and stops at the
//! limits in [`studio_ui::working_set::port`]. The person's own folders are pinned when the store
//! opens, so a folder later swapped for a link or another folder is neither read nor written.
//! Nothing here runs a program, reads attachments, changes a repository or talks to a model.

use std::collections::{HashMap, HashSet};
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, Read, Write as _};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use async_channel::Sender;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use studio_ui::Event;
use studio_ui::working_set::port::{
    self, Discovery, Found, Kind, Loaded, Origin, Request, SCHEMA_VERSION, Snapshot, Storage,
    Target,
};

use crate::host::Host;
use crate::live::Message;
use crate::surfaces::store;

const FILE: &str = "working-set.json";
const DAMAGED: &str = "working-set.damaged.json";
/// The most arrays and objects that `serde_json` nests when it reads, the document's own object
/// included. [`load`] reads with it, so a deeper document would be set aside as damaged when
/// Studio opens again. [`WorkingSet::save`] refuses one instead.
const MAX_NESTING: usize = 127;
/// Damaged documents kept side by side. Past this, saving stays off rather than replace one.
const MAX_DAMAGED: usize = 1000;
const PERSONAL: &str = "personal";
/// How often the watcher looks again. It compares metadata and reads only changed files.
const POLL: Duration = Duration::from_secs(1);

type Events = Vec<Event<studio_link::Ticket>>;

/// Working Set news from the writer or the watcher. Every part can cross threads.
pub enum Inbound {
    Saved {
        sequence: u64,
        result: Result<(), String>,
    },
    Wrote {
        kind: Kind,
        name: String,
        result: Result<(), String>,
    },
    Found {
        generation: u64,
        scan: Scan,
    },
}

/// What one look found.
#[derive(Clone, Debug)]
pub struct Scan {
    target: Option<Target>,
    files: Vec<Found>,
    problems: Vec<String>,
}

impl Scan {
    fn same(&self, other: &Self) -> bool {
        self.target == other.target
            && self.problems == other.problems
            && same_files(&self.files, &other.files)
    }
}

/// Equal paths and digests mean equal files, so no text is compared.
fn same_files(a: &[Found], b: &[Found]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| {
            a.kind == b.kind && a.origin == b.origin && a.path == b.path && a.digest == b.digest
        })
}

enum Write {
    State {
        sequence: u64,
        bytes: Vec<u8>,
    },
    Personal {
        kind: Kind,
        name: String,
        bytes: Vec<u8>,
        replace: bool,
    },
}

/// Every command carries the generation that its answer must have. A look that began before the
/// command answers with an older one, which the store drops.
enum Watch {
    Target {
        generation: u64,
        target: Option<Target>,
    },
    Refresh {
        generation: u64,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    sequence: u64,
    state: Map<String, Value>,
}

#[derive(Serialize)]
struct Outgoing<'a> {
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    sequence: u64,
    state: &'a Map<String, Value>,
}

pub struct WorkingSet {
    storage: Storage,
    discovery: Rc<Discovery>,
    scanning: bool,
    /// Why saving is off, because the file on disk must stay as it is.
    blocked: Option<String>,
    writer: Option<(mpsc::Sender<Write>, JoinHandle<()>)>,
    watcher: Option<mpsc::Sender<Watch>>,
    /// The newest watch. An answer for an older one is dropped.
    generation: u64,
    wanted: Option<Target>,
}

impl WorkingSet {
    /// Loads the document and starts the writer and the watcher. `folder` is the app's private
    /// folder, which this app holds under its lock.
    pub fn open(folder: &Path, host: Host, inbox: Sender<Message>) -> io::Result<Self> {
        Self::open_with(folder, host, inbox, POLL)
    }

    fn open_with(
        folder: &Path,
        host: Host,
        inbox: Sender<Message>,
        poll: Duration,
    ) -> io::Result<Self> {
        // The private folder belongs to this user. Discovery reads no one else's files.
        let owner = fs::metadata(folder)?.uid();
        // A problem with the person's own folders turns off only their rules and recipes.
        let personal = Private::open(folder, owner);
        let (storage, blocked) = load(folder);
        let (writes, queue) = mpsc::channel();
        let (file, own, done) = (folder.join(FILE), personal.clone(), inbox.clone());
        let writer = thread::Builder::new()
            .name("studio-working-set".into())
            .spawn(move || write_all(&queue, &file, &own, &done))?;
        let (watcher, commands) = mpsc::channel();
        let scanner = Scanner {
            host,
            personal,
            owner,
            cache: HashMap::new(),
        };
        thread::Builder::new()
            .name("studio-working-set-watch".into())
            .spawn(move || watch(scanner, &commands, &inbox, poll))?;
        Ok(Self {
            storage,
            discovery: Rc::new(Discovery {
                available: true,
                ..Discovery::default()
            }),
            scanning: true,
            blocked,
            writer: Some((writes, writer)),
            watcher: Some(watcher),
            generation: 0,
            wanted: None,
        })
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            storage: self.storage.clone(),
            discovery: self.discovery.clone(),
            scanning: self.scanning,
        }
    }

    /// One request from the page. It never waits for the disk.
    pub fn request(&mut self, request: Request) -> Result<(), String> {
        match request {
            Request::Save { state } => self.save(state),
            Request::Watch(target) => self.watch(target),
            Request::Refresh => self.refresh(),
            Request::SavePersonal {
                kind,
                name,
                text,
                replace,
            } => self.save_personal(kind, name, text, replace),
        }
    }

    /// Looks again now. A look that began earlier answers with an older generation and is
    /// dropped, so `scanning` ends only with a look that began after this request.
    fn refresh(&mut self) -> Result<(), String> {
        let generation = self.generation + 1;
        self.command(Watch::Refresh { generation })?;
        self.generation = generation;
        self.scanning = true;
        Ok(())
    }

    fn save(&mut self, state: Value) -> Result<(), String> {
        if let Some(why) = &self.blocked {
            return Err(why.clone());
        }
        let Value::Object(map) = &state else {
            return Err("The Working Set must be one JSON object.".into());
        };
        // The document's own object holds `state`, so `state` may nest one level less.
        if !nests_within(&state, MAX_NESTING - 1) {
            return Err(
                "The Working Set is nested too deeply to read back, so it was not saved.".into(),
            );
        }
        let sequence = self.storage.sequence + 1;
        let document = Outgoing {
            schema_version: SCHEMA_VERSION,
            sequence,
            state: map,
        };
        let bytes = serde_json::to_vec(&document)
            .map_err(|_| "The Working Set could not be encoded.".to_owned())?;
        if bytes.len() > port::MAX_STATE_BYTES {
            return Err(
                "The Working Set is over 2 MiB, so it was not saved. Clear old lists to make room."
                    .into(),
            );
        }
        self.write(Write::State { sequence, bytes })?;
        self.storage.state = Rc::new(state);
        self.storage.sequence = sequence;
        Ok(())
    }

    fn watch(&mut self, target: Option<Target>) -> Result<(), String> {
        if target.as_ref().is_some_and(|t| !t.valid()) {
            return Err("Rules and recipes are found only inside the repository.".into());
        }
        if target == self.wanted {
            return Ok(());
        }
        let generation = self.generation + 1;
        self.command(Watch::Target {
            generation,
            target: target.clone(),
        })?;
        self.generation = generation;
        if target.as_ref().map(|t| &t.repo) != self.wanted.as_ref().map(|t| &t.repo) {
            // Another repository's files are never shown for this one, not even while it loads.
            let old = &self.discovery;
            self.discovery = Rc::new(Discovery {
                available: true,
                revision: old.revision + 1,
                target: None,
                files: old
                    .files
                    .iter()
                    .filter(|f| f.origin == Origin::Personal)
                    .cloned()
                    .collect(),
                problems: Vec::new(),
            });
        }
        self.wanted = target;
        self.scanning = true;
        Ok(())
    }

    fn save_personal(
        &mut self,
        kind: Kind,
        name: String,
        text: String,
        replace: bool,
    ) -> Result<(), String> {
        if !port::valid_personal_name(&name) {
            return Err(
                "Name it with lowercase letters, digits and dashes, up to 64 characters.".into(),
            );
        }
        if text.len() > port::MAX_FILE_BYTES {
            return Err(format!("A {} is at most 64 KiB.", kind.noun()));
        }
        if !serde_json::from_str::<Value>(&text).is_ok_and(|json| json.is_object()) {
            return Err(format!("A {} is one JSON object.", kind.noun()));
        }
        self.write(Write::Personal {
            kind,
            name,
            bytes: text.into_bytes(),
            replace,
        })
    }

    fn write(&self, write: Write) -> Result<(), String> {
        let (writes, _) = self.writer.as_ref().ok_or("The Working Set is closed.")?;
        writes
            .send(write)
            .map_err(|_| "The Working Set cannot be saved now.".into())
    }

    fn command(&self, command: Watch) -> Result<(), String> {
        let watcher = self.watcher.as_ref().ok_or("The Working Set is closed.")?;
        watcher
            .send(command)
            .map_err(|_| "Rules and recipes cannot be found now.".into())
    }

    /// Applies news from another thread on the UI thread.
    pub fn handle(&mut self, inbound: Inbound) -> Events {
        match inbound {
            Inbound::Saved { sequence, result } => self.saved(sequence, result),
            Inbound::Wrote { kind, name, result } => {
                let said = match result {
                    Ok(()) => {
                        // The new file is listed at once rather than at the next look. A closed
                        // store simply does not look.
                        let _ = self.refresh();
                        format!("Saved your {} “{name}”.", kind.noun())
                    }
                    Err(why) => why,
                };
                vec![Event::Notice(said)]
            }
            Inbound::Found { generation, scan } => self.found(generation, scan),
        }
    }

    /// Announces only news: the newest accepted save reaching the disk, or a change in the
    /// error. A repeated or earlier answer is silent, so a page that refreshes on `Updated` and
    /// saves only real changes never saves again because of this answer.
    fn saved(&mut self, sequence: u64, result: Result<(), String>) -> Events {
        let (before, was_settled) = (self.storage.error.clone(), self.storage.settled());
        match result {
            Ok(()) => {
                self.storage.saved = self.storage.saved.max(sequence);
                self.storage.error = None;
            }
            Err(why) => self.storage.error = Some(why),
        }
        let settled = !was_settled && self.storage.settled();
        if !settled && self.storage.error == before {
            return Vec::new();
        }
        let mut events = vec![Event::Updated];
        if before.is_none()
            && let Some(why) = &self.storage.error
        {
            events.push(Event::Notice(why.clone()));
        }
        events
    }

    fn found(&mut self, generation: u64, scan: Scan) -> Events {
        if generation != self.generation {
            return Vec::new();
        }
        let answered = std::mem::replace(&mut self.scanning, false);
        let now = &self.discovery;
        if now.target == scan.target
            && now.problems == scan.problems
            && same_files(&now.files, &scan.files)
        {
            return if answered {
                vec![Event::Updated]
            } else {
                Vec::new()
            };
        }
        self.discovery = Rc::new(Discovery {
            available: true,
            revision: now.revision + 1,
            target: scan.target,
            files: scan.files,
            problems: scan.problems,
        });
        vec![Event::Updated]
    }

    /// Writes what still waits and stops watching.
    pub fn close(&mut self) {
        // The watcher ends at its next look.
        self.watcher = None;
        if let Some((writes, writer)) = self.writer.take() {
            drop(writes);
            let _ = writer.join();
        }
    }
}

impl Drop for WorkingSet {
    fn drop(&mut self) {
        self.close();
    }
}

/// Whether `value` nests at most `max` arrays and objects, itself included. It walks without
/// recursion and stops at the first one too deep, so no depth can exhaust the stack here or in
/// the encoder that runs after it.
fn nests_within(value: &Value, max: usize) -> bool {
    let mut waiting = vec![(value, 1_usize)];
    while let Some((value, depth)) = waiting.pop() {
        match value {
            Value::Array(_) | Value::Object(_) if depth > max => return false,
            Value::Array(items) => waiting.extend(items.iter().map(|item| (item, depth + 1))),
            Value::Object(fields) => waiting.extend(fields.values().map(|item| (item, depth + 1))),
            _ => {}
        }
    }
    true
}

/// Reads the document once, when the app opens. A file that cannot be used is set aside under a
/// name of its own and never overwritten, and one from a newer Studio stays as it is. Returns why
/// saving is off, if it is.
fn load(folder: &Path) -> (Storage, Option<String>) {
    let path = folder.join(FILE);
    // A crash between writing and renaming leaves only this partial file, which is never read.
    let _ = fs::remove_file(path.with_extension("part"));
    let mut storage = Storage {
        available: true,
        ..Storage::default()
    };
    let bytes = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return (storage, None),
        Ok(info) if info.is_file() => read_bounded(&path, &info, port::MAX_STATE_BYTES).ok(),
        _ => None,
    };
    let parsed = bytes.and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let version = parsed
        .as_ref()
        .and_then(|value| value.get("schemaVersion"))
        .and_then(Value::as_u64);
    match (version, parsed) {
        (Some(version), _) if version > u64::from(SCHEMA_VERSION) => {
            let why =
                "A newer Studio saved your Working Set. Update Studio to change it.".to_owned();
            storage.loaded = Loaded::Newer(u32::try_from(version).unwrap_or(u32::MAX));
            storage.error = Some(why.clone());
            storage.read_only = true;
            return (storage, Some(why));
        }
        (Some(version), Some(value)) if version == u64::from(SCHEMA_VERSION) => {
            if let Ok(document) = serde_json::from_value::<Document>(value)
                && document.schema_version == SCHEMA_VERSION
            {
                storage.loaded = Loaded::Restored;
                storage.state = Rc::new(Value::Object(document.state));
                storage.sequence = document.sequence;
                storage.saved = document.sequence;
                return (storage, None);
            }
        }
        _ => {}
    }
    // Anything else is damaged. Keep it for the person and start empty.
    if let Some(kept) = set_aside(folder, &path) {
        let why = format!(
            "Your Working Set could not be read, so it starts empty. The old file is kept as {kept}."
        );
        storage.loaded = Loaded::Damaged(why);
        return (storage, None);
    }
    let why =
        "Your Working Set could not be read or set aside, so Studio saves none of it.".to_owned();
    storage.loaded = Loaded::Damaged(why.clone());
    storage.error = Some(why.clone());
    storage.read_only = true;
    (storage, Some(why))
}

/// Moves a damaged document to the first free recovery name and answers that name. An earlier
/// copy is never replaced. A hard link claims a name only while it is free, and it does not
/// follow a link. A file system that cannot link gets a rename to a name that was just found
/// free, which is safe because only the app that holds the lock writes in this folder.
fn set_aside(folder: &Path, path: &Path) -> Option<String> {
    for n in 1..=MAX_DAMAGED {
        let name = if n == 1 {
            DAMAGED.to_owned()
        } else {
            format!("working-set.damaged-{n}.json")
        };
        let kept = folder.join(&name);
        match fs::hard_link(path, &kept) {
            Ok(()) => {
                // Both names hold the old bytes now. If the first cannot be removed, the next
                // save replaces only that name, and the kept copy stays.
                let _ = fs::remove_file(path);
                return Some(name);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => match fs::symlink_metadata(&kept) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return fs::rename(path, &kept).ok().map(|()| name);
                }
                _ => {}
            },
        }
    }
    None
}

/// Reads the regular file that `info` describes, at most `max` bytes. The opened file must be that
/// same file, so a link that replaced it in the meantime is never followed.
fn read_bounded(path: &Path, info: &Metadata, max: usize) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file() || opened.dev() != info.dev() || opened.ino() != info.ino() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(io::ErrorKind::FileTooLarge.into());
    }
    Ok(bytes)
}

/// Writes on its own thread. Only the newest waiting state is written, and every personal file is.
fn write_all(
    queue: &mpsc::Receiver<Write>,
    file: &Path,
    personal: &Private,
    done: &Sender<Message>,
) {
    while let Ok(first) = queue.recv() {
        let mut state = None;
        let mut files = Vec::new();
        for write in std::iter::once(first).chain(std::iter::from_fn(|| queue.try_recv().ok())) {
            match write {
                Write::State { sequence, bytes } => state = Some((sequence, bytes)),
                Write::Personal {
                    kind,
                    name,
                    bytes,
                    replace,
                } => files.push((kind, name, bytes, replace)),
            }
        }
        if let Some((sequence, bytes)) = state {
            let result = store(file, &bytes).map_err(|error| match error.kind() {
                io::ErrorKind::StorageFull => {
                    "This disk is full, so the Working Set is not saved.".to_owned()
                }
                _ => "The Working Set could not be saved on this Mac.".to_owned(),
            });
            let _ = done.try_send(Message::WorkingSet(Inbound::Saved { sequence, result }));
        }
        for (kind, name, bytes, replace) in files {
            let result = write_personal(personal, kind, &name, &bytes, replace);
            let _ = done.try_send(Message::WorkingSet(Inbound::Wrote { kind, name, result }));
        }
    }
}

/// Writes one of the person's own files, only inside the pinned folder of its kind. Without
/// `replace`, a file of that name is never replaced, even one that another editor makes while
/// this one is written.
fn write_personal(
    personal: &Private,
    kind: Kind,
    name: &str,
    bytes: &[u8],
    replace: bool,
) -> Result<(), String> {
    let noun = kind.noun();
    let folder = personal
        .folder(kind)
        .map_err(|why| format!("{why} Your {noun} was not saved."))?;
    let path = folder.join(format!("{name}{}", kind.suffix()));
    store_fresh(&path, bytes, replace).map_err(|error| match error.kind() {
        io::ErrorKind::AlreadyExists => {
            format!("You already have a {noun} named “{name}”. Nothing was replaced.")
        }
        io::ErrorKind::StorageFull => format!("This disk is full, so your {noun} is not saved."),
        _ => format!("Your {noun} could not be saved on this Mac."),
    })
}

/// The private atomic writer for the person's own files. The whole file is staged first, then
/// [`publish`] puts it in place in one step, so a crash leaves either no file or all of it.
fn store_fresh(path: &Path, bytes: &[u8], replace: bool) -> io::Result<()> {
    let staged = stage(path, bytes)?;
    let published = publish(&staged, path, replace);
    // A rename moved the staged name away. A link or a refusal leaves it, and discovery lists a
    // file only while it has one name, so the staged name goes now, only while it is still ours.
    let cleared = if replace && published.is_ok() {
        Ok(())
    } else {
        staged.discard()
    };
    published?;
    cleared?;
    match path.parent() {
        Some(parent) => File::open(parent)?.sync_all(),
        None => Ok(()),
    }
}

/// Staging names tried for one save. Each one is made new, so a name that anything already has
/// is skipped. It is never reused, removed or written through.
const STAGING_TRIES: u32 = 64;

/// A file that [`stage`] made, with the device and inode that tell it apart from anything that
/// takes its name later.
struct Staged {
    path: PathBuf,
    dev: u64,
    ino: u64,
}

impl Staged {
    /// Whether the staged name still names the staged file.
    fn holds(&self) -> bool {
        fs::symlink_metadata(&self.path)
            .is_ok_and(|info| info.is_file() && info.dev() == self.dev && info.ino() == self.ino)
    }

    /// Removes the staged name while it still names the staged file. A file that took the name
    /// in the meantime stays.
    fn discard(&self) -> io::Result<()> {
        if self.holds() {
            fs::remove_file(&self.path)
        } else {
            Ok(())
        }
    }
}

/// The hidden name that staging tries for `file` on `attempt`, such as `.brief.json.812-0.part`.
/// Discovery skips hidden names, so a staged file is never listed. Only [`staged_for`] reads
/// these names, to find the file that one publishes.
fn staging_name(file: &str, attempt: u32) -> String {
    format!(".{file}.{}-{attempt}.part", std::process::id())
}

/// The file that a staging name publishes, such as `brief.json` for `.brief.json.812-0.part`.
/// Any other name, such as an editor's `brief.part`, answers `None`.
fn staged_for(name: &str) -> Option<&str> {
    let inner = name.strip_prefix('.')?.strip_suffix(".part")?;
    let (file, token) = inner.rsplit_once('.')?;
    let (process, attempt) = token.split_once('-')?;
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    (!file.is_empty() && digits(process) && digits(attempt)).then_some(file)
}

/// Writes `bytes` to a new hidden file beside `path`. The file is always made new under a name
/// that nothing has, so no other file is ever removed, replaced or written through, even one
/// with a staging name.
fn stage(path: &Path, bytes: &[u8]) -> io::Result<Staged> {
    let (Some(folder), Some(file)) = (
        path.parent(),
        path.file_name().and_then(|name| name.to_str()),
    ) else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    for attempt in 0..STAGING_TRIES {
        let partial = folder.join(staging_name(file, attempt));
        let mut out = match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&partial)
        {
            Ok(out) => out,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        // A staged file that cannot be told apart from others is left as it is. It is hidden.
        let info = out.metadata()?;
        let staged = Staged {
            path: partial,
            dev: info.dev(),
            ino: info.ino(),
        };
        if let Err(error) = out.write_all(bytes).and_then(|()| out.sync_all()) {
            let _ = staged.discard();
            return Err(error);
        }
        return Ok(staged);
    }
    Err(io::Error::other("every staging name is taken"))
}

/// Puts a staged file at `path`. A replace renames over the entry in this folder, and never
/// follows a link there. Otherwise a hard link claims `path` only while it is free, in one step,
/// so a file that appeared after the person chose the name keeps its bytes and the save answers
/// `AlreadyExists`. A file system that cannot link refuses the save rather than risk a replace.
/// A file that took the staged name in the meantime is never published.
fn publish(staged: &Staged, path: &Path, replace: bool) -> io::Result<()> {
    if !staged.holds() {
        return Err(io::Error::other("the staged file was replaced"));
    }
    if replace {
        fs::rename(&staged.path, path)
    } else {
        fs::hard_link(&staged.path, path)
    }
}

/// Whether `partial` and `published` are two names of one plain file that has no other name.
/// Removing either name then loses no byte.
fn second_name(partial: &Path, published: &Path) -> bool {
    let (Ok(partial), Ok(published)) = (
        fs::symlink_metadata(partial),
        fs::symlink_metadata(published),
    ) else {
        return false;
    };
    partial.is_file()
        && published.is_file()
        && partial.dev() == published.dev()
        && partial.ino() == published.ino()
        && partial.nlink() == 2
}

/// Looks at once, then after every request and every `poll`. It always answers a request, and
/// answers a look only when something changed.
fn watch(
    mut scanner: Scanner,
    commands: &mpsc::Receiver<Watch>,
    inbox: &Sender<Message>,
    poll: Duration,
) {
    let (mut generation, mut target, mut answer) = (0, None, true);
    let mut last: Option<Scan> = None;
    loop {
        let scan = scanner.scan(target.as_ref());
        if answer || last.as_ref().is_none_or(|last| !last.same(&scan)) {
            let message = Message::WorkingSet(Inbound::Found {
                generation,
                scan: scan.clone(),
            });
            if inbox.try_send(message).is_err() {
                return;
            }
            answer = false;
            last = Some(scan);
        }
        let first = match commands.recv_timeout(poll) {
            Ok(command) => command,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return,
        };
        for command in std::iter::once(first).chain(std::iter::from_fn(|| commands.try_recv().ok()))
        {
            match command {
                Watch::Target {
                    generation: next,
                    target: wanted,
                } => {
                    generation = next;
                    target = wanted;
                }
                Watch::Refresh { generation: next } => generation = next,
            }
            answer = true;
        }
    }
}

/// The watcher's reader. It keeps each file's contents while its metadata stays the same.
struct Scanner {
    host: Host,
    personal: Private,
    owner: u32,
    cache: HashMap<PathBuf, (Stamp, Result<Content, String>)>,
}

/// The person's own `rules` and `recipes` folders, pinned when the store opens.
///
/// Each level is made on its own, so a link in its place is never followed, and must be a real
/// folder of this user that neither the group nor anyone else can change. Its device and inode
/// are kept. Every look and every write checks all three again first, so a folder swapped for a
/// link or for another folder, such as a checkout's `.smithers`, is never read as the person's
/// own and never written through. A problem holds until Studio opens again.
#[derive(Clone)]
struct Private {
    root: PathBuf,
    owner: u32,
    /// `personal`, `personal/rules` and `personal/recipes`, or why they are not used.
    pins: Result<Vec<Pin>, String>,
}

#[derive(Clone)]
struct Pin {
    path: PathBuf,
    shown: String,
    dev: u64,
    ino: u64,
}

impl Private {
    fn open(folder: &Path, owner: u32) -> Self {
        let root = folder.join(PERSONAL);
        let levels = [
            (root.clone(), PERSONAL.to_owned()),
            (
                root.join(Kind::Rule.folder()),
                format!("{PERSONAL}/{}", Kind::Rule.folder()),
            ),
            (
                root.join(Kind::Recipe.folder()),
                format!("{PERSONAL}/{}", Kind::Recipe.folder()),
            ),
        ];
        // The first problem stops the rest, so nothing is ever made inside a folder that failed.
        let pins = levels
            .into_iter()
            .map(|(path, shown)| Pin::make(path, shown, owner))
            .collect();
        let private = Self { root, owner, pins };
        private.clear_partials();
        private
    }

    /// Removes a staged name that a crash left after [`publish`] linked the file and before
    /// [`store_fresh`] removed the staged name. The file then has two names, and discovery would
    /// skip it as linked from elsewhere. A name goes only when it is a staging name inside a
    /// folder whose pins hold, and it names the same plain file as the name it publishes, with no
    /// third name. Removing it then loses no byte. Anything else stays, such as an editor's
    /// `brief.part` or a staged copy that a crash left before it was published. Nothing shows that
    /// Studio made that copy, and discovery never lists it.
    ///
    /// [`WorkingSet::open_with`] runs this before the writer and the watcher start, and they use
    /// the same pins, so no save of this app races it.
    fn clear_partials(&self) {
        for kind in [Kind::Rule, Kind::Recipe] {
            let Ok(folder) = self.folder(kind) else {
                return;
            };
            let Ok(entries) = fs::read_dir(&folder) else {
                continue;
            };
            for entry in entries.take(port::MAX_ENTRIES).flatten() {
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                let Some(file) = staged_for(name) else {
                    continue;
                };
                if !file
                    .strip_suffix(kind.suffix())
                    .is_some_and(port::valid_personal_name)
                {
                    continue;
                }
                let partial = folder.join(name);
                if second_name(&partial, &folder.join(file)) {
                    let _ = fs::remove_file(&partial);
                }
            }
        }
    }

    /// Whether every pinned folder is still the same private folder.
    fn check(&self) -> Result<(), String> {
        let pins = self.pins.as_ref().map_err(String::clone)?;
        pins.iter().try_for_each(|pin| pin.holds(self.owner))
    }

    /// The folder of one kind, once every pin holds.
    fn folder(&self, kind: Kind) -> Result<PathBuf, String> {
        self.check()?;
        Ok(self.root.join(kind.folder()))
    }
}

impl Pin {
    /// Makes one level without following a link, then pins it.
    fn make(path: PathBuf, shown: String, owner: u32) -> Result<Self, String> {
        match DirBuilder::new().mode(0o700).create(&path) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => {
                return Err(format!(
                    "Studio cannot make your folder {shown}, so your own rules and recipes are off."
                ));
            }
            _ => {}
        }
        let info = fs::symlink_metadata(&path).map_err(|_| {
            format!(
                "Studio cannot read your folder {shown}, so your own rules and recipes are off."
            )
        })?;
        own_folder(&info, owner, &shown)?;
        Ok(Self {
            dev: info.dev(),
            ino: info.ino(),
            path,
            shown,
        })
    }

    fn holds(&self, owner: u32) -> Result<(), String> {
        let info = fs::symlink_metadata(&self.path)
            .ok()
            .filter(|info| info.dev() == self.dev && info.ino() == self.ino)
            .ok_or_else(|| {
                format!(
                    "Your folder {} changed while Studio was open, so your own rules and recipes are off until Studio opens again.",
                    self.shown
                )
            })?;
        own_folder(&info, owner, &self.shown)
    }
}

/// A real folder of this user that neither the group nor anyone else can change.
fn own_folder(info: &Metadata, owner: u32, shown: &str) -> Result<(), String> {
    let why = if info.file_type().is_symlink() {
        "is a link"
    } else if !info.is_dir() {
        "is not a folder"
    } else if info.uid() != owner {
        "belongs to another user"
    } else if info.mode() & 0o022 != 0 {
        "can be changed by others"
    } else {
        return Ok(());
    };
    Err(format!(
        "Your folder {shown} {why}, so your own rules and recipes are off."
    ))
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Stamp {
    dev: u64,
    ino: u64,
    len: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl Stamp {
    fn of(info: &Metadata) -> Self {
        Self {
            dev: info.dev(),
            ino: info.ino(),
            len: info.len(),
            modified: (info.mtime(), info.mtime_nsec()),
            changed: (info.ctime(), info.ctime_nsec()),
        }
    }
}

#[derive(Clone)]
struct Content {
    text: String,
    json: Value,
    digest: String,
}

impl Scanner {
    fn scan(&mut self, target: Option<&Target>) -> Scan {
        let mut walk = Walk {
            owner: self.owner,
            cache: &mut self.cache,
            seen: HashSet::new(),
            files: Vec::new(),
            problems: Vec::new(),
            unsaid: 0,
            entries: 0,
            bytes: 0,
            full: false,
            limited: false,
        };
        match self.personal.check() {
            Ok(()) => {
                for kind in [Kind::Rule, Kind::Recipe] {
                    walk.kind_folder(
                        kind,
                        &self.personal.root.join(kind.folder()),
                        kind.folder(),
                        &Origin::Personal,
                    );
                }
                // A folder swapped during the look takes back everything the look found in it.
                if let Err(why) = self.personal.check() {
                    walk.forget(&Origin::Personal);
                    walk.problem(why);
                }
            }
            Err(why) => walk.problem(why),
        }
        if let Some(target) = target {
            repo(&self.host, &mut walk, target);
        }
        let seen = std::mem::take(&mut walk.seen);
        let scan = walk.finish(target.cloned());
        self.cache.retain(|path, _| seen.contains(path));
        scan
    }
}

/// The repository's own files, then nearer package recipes from the root down to `near`.
fn repo(host: &Host, walk: &mut Walk<'_>, target: &Target) {
    let Some(root) = host
        .checkout(Some(target.repo.as_str()))
        .and_then(|path| path.canonicalize().ok())
    else {
        walk.problem("This repository is not set up on this Mac, so only your own rules and recipes are listed.".into());
        return;
    };
    let Ok(info) = fs::metadata(&root) else {
        return;
    };
    if info.uid() != walk.owner {
        walk.problem(
            "The repository belongs to another user, so Studio reads no rules or recipes there."
                .into(),
        );
        return;
    }
    if info.mode() & 0o022 != 0 {
        walk.problem(
            "Others can change the repository folder, so Studio reads no rules or recipes there."
                .into(),
        );
        return;
    }
    let smithers = root.join(".smithers");
    if walk.folder(&smithers, ".smithers") {
        walk.kind_folder(
            Kind::Rule,
            &smithers.join("rules"),
            ".smithers/rules",
            &Origin::Repo,
        );
        walk.kind_folder(
            Kind::Recipe,
            &smithers.join("recipes"),
            ".smithers/recipes",
            &Origin::Repo,
        );
    }
    // The root is canonical and no folder below it may be a link, so every read stays inside.
    let (mut here, mut within) = (root, String::new());
    for folder in target.folders() {
        here.push(folder);
        if !within.is_empty() {
            within.push('/');
        }
        within.push_str(folder);
        match fs::symlink_metadata(&here) {
            Ok(info) if info.file_type().is_symlink() => {
                walk.problem(format!(
                    "{within} is a link, so Studio looks no nearer for recipes."
                ));
                return;
            }
            Ok(info) if info.is_dir() && walk.trusted(&info, &within) => {}
            _ => return,
        }
        let smithers = here.join(".smithers");
        if walk.folder(&smithers, &format!("{within}/.smithers")) {
            let origin = Origin::Package(within.clone());
            walk.kind_folder(
                Kind::Recipe,
                &smithers.join("recipes"),
                &format!("{within}/.smithers/recipes"),
                &origin,
            );
        }
    }
}

/// One look. It counts what it touches, so a huge or hostile tree costs a bounded amount.
struct Walk<'a> {
    owner: u32,
    cache: &'a mut HashMap<PathBuf, (Stamp, Result<Content, String>)>,
    seen: HashSet<PathBuf>,
    files: Vec<Found>,
    problems: Vec<String>,
    unsaid: usize,
    entries: usize,
    bytes: usize,
    /// No more files fit, so the look stops.
    full: bool,
    /// A limit was reached and said.
    limited: bool,
}

impl Walk<'_> {
    /// Lists one `rules` or `recipes` folder. Rules are flat and recipes can nest.
    fn kind_folder(&mut self, kind: Kind, dir: &Path, shown: &str, origin: &Origin) {
        if self.folder(dir, shown) {
            self.list(kind, dir, shown, "", origin, 0);
        }
    }

    fn list(
        &mut self,
        kind: Kind,
        dir: &Path,
        shown: &str,
        inner: &str,
        origin: &Origin,
        depth: usize,
    ) {
        let Some(names) = self.names(dir, shown) else {
            return;
        };
        for name in names {
            if self.full {
                return;
            }
            let path = dir.join(&name);
            let here = format!("{shown}/{name}");
            let Ok(info) = fs::symlink_metadata(&path) else {
                continue;
            };
            if info.file_type().is_symlink() {
                self.problem(format!("{here} is a link, so Studio skipped it."));
                continue;
            }
            let within = format!("{inner}{name}");
            if info.is_dir() {
                if kind != Kind::Recipe {
                    continue;
                }
                if depth >= port::MAX_DEPTH {
                    self.problem(format!(
                        "{here} is nested too deeply, so Studio skipped it."
                    ));
                } else if self.trusted(&info, &here) {
                    self.list(kind, &path, &here, &format!("{within}/"), origin, depth + 1);
                }
                continue;
            }
            if let Some(stem) = within
                .strip_suffix(kind.suffix())
                .filter(|stem| !stem.is_empty() && !stem.ends_with('/'))
            {
                self.file(kind, &path, &info, &here, stem.to_owned(), origin);
            }
        }
    }

    /// Sorted names that can be shown, without hidden ones. None when the folder cannot be read
    /// or the entry limit was already reached. Names looked at before the limit are still used.
    fn names(&mut self, dir: &Path, shown: &str) -> Option<Vec<String>> {
        if self.entries >= port::MAX_ENTRIES {
            self.limit();
            return None;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            self.problem(format!("{shown} cannot be read."));
            return None;
        };
        let mut names = Vec::new();
        for entry in entries {
            if self.entries >= port::MAX_ENTRIES {
                self.limit();
                break;
            }
            self.entries += 1;
            let Ok(entry) = entry else { continue };
            match entry.file_name().into_string() {
                Ok(name) if name.starts_with('.') => {}
                Ok(name) if port::displayable(&name) => names.push(name),
                _ => self.problem(format!(
                    "A name in {shown} cannot be shown, so Studio skipped it."
                )),
            }
        }
        names.sort_unstable();
        Some(names)
    }

    /// Whether `dir` is a real folder that this user owns and nobody else can change. A missing
    /// folder is simply absent.
    fn folder(&mut self, dir: &Path, shown: &str) -> bool {
        match fs::symlink_metadata(dir) {
            Ok(info) if info.file_type().is_symlink() => {
                self.problem(format!(
                    "{shown} is a link, so Studio does not look inside it."
                ));
                false
            }
            Ok(info) if info.is_dir() => self.trusted(&info, shown),
            Ok(_) => {
                self.problem(format!("{shown} is not a folder."));
                false
            }
            Err(_) => false,
        }
    }

    /// This user's, and neither its group nor anyone else can change it.
    fn trusted(&mut self, info: &Metadata, shown: &str) -> bool {
        if info.uid() != self.owner {
            self.problem(format!(
                "{shown} belongs to another user, so Studio skipped it."
            ));
            false
        } else if info.mode() & 0o002 != 0 {
            self.problem(format!("Anyone can change {shown}, so Studio skipped it."));
            false
        } else if info.mode() & 0o020 != 0 {
            self.problem(format!(
                "Others in its group can change {shown}, so Studio skipped it."
            ));
            false
        } else {
            true
        }
    }

    fn file(
        &mut self,
        kind: Kind,
        path: &Path,
        info: &Metadata,
        shown: &str,
        name: String,
        origin: &Origin,
    ) {
        if !info.is_file() {
            self.problem(format!(
                "{shown} is not a regular file, so Studio skipped it."
            ));
            return;
        }
        if !self.trusted(info, shown) {
            return;
        }
        if info.nlink() > 1 {
            self.problem(format!(
                "{shown} is also linked from elsewhere, so Studio skipped it."
            ));
            return;
        }
        let len = usize::try_from(info.len()).unwrap_or(usize::MAX);
        if len > port::MAX_FILE_BYTES {
            self.problem(format!("{shown} is over 64 KiB, so Studio skipped it."));
            return;
        }
        if self.files.len() >= port::MAX_FILES
            || self.bytes.saturating_add(len) > port::MAX_TOTAL_BYTES
        {
            self.stop();
            return;
        }
        let stamp = Stamp::of(info);
        self.seen.insert(path.to_owned());
        let content = match self.cache.get(path) {
            Some((kept, content)) if *kept == stamp => content.clone(),
            _ => {
                let content = read(path, info, shown);
                self.cache.insert(path.to_owned(), (stamp, content.clone()));
                content
            }
        };
        match content {
            Ok(Content { text, json, digest }) => {
                self.bytes += text.len();
                self.files.push(Found {
                    kind,
                    origin: origin.clone(),
                    name,
                    path: shown.to_owned(),
                    digest,
                    text,
                    json,
                });
            }
            Err(why) => self.problem(why),
        }
    }

    fn problem(&mut self, text: String) {
        if self.problems.contains(&text) {
            return;
        }
        if self.problems.len() < port::MAX_PROBLEMS {
            self.problems.push(text);
        } else {
            self.unsaid += 1;
        }
    }

    /// No more files fit, so the look stops.
    fn stop(&mut self) {
        self.limit();
        self.full = true;
    }

    /// A limit was reached. This is always said once, even when other problems fill the list.
    fn limit(&mut self) {
        if !self.limited {
            self.limited = true;
            self.problems.push(
                "Studio lists at most 256 rule and recipe files, 1 MiB of their text and 4,096 folder entries. Some are not listed."
                    .into(),
            );
        }
    }

    /// Takes back every file of one origin, with its bytes.
    fn forget(&mut self, origin: &Origin) {
        let gone: usize = self
            .files
            .iter()
            .filter(|f| f.origin == *origin)
            .map(|f| f.text.len())
            .sum();
        self.bytes = self.bytes.saturating_sub(gone);
        self.files.retain(|f| f.origin != *origin);
    }

    fn finish(self, target: Option<Target>) -> Scan {
        let mut problems = self.problems;
        match self.unsaid {
            0 => {}
            1 => problems.push("1 more problem is not listed.".into()),
            n => problems.push(format!("{n} more problems are not listed.")),
        }
        Scan {
            target,
            files: self.files,
            problems,
        }
    }
}

fn read(path: &Path, info: &Metadata, shown: &str) -> Result<Content, String> {
    let bytes = read_bounded(path, info, port::MAX_FILE_BYTES)
        .map_err(|_| format!("{shown} cannot be read."))?;
    let text = String::from_utf8(bytes).map_err(|_| format!("{shown} is not UTF-8 text."))?;
    let json: Value = serde_json::from_str(&text).map_err(|error| {
        format!(
            "{shown} is not valid JSON at line {}, column {}.",
            error.line(),
            error.column()
        )
    })?;
    if !json.is_object() {
        return Err(format!("{shown} must hold one JSON object."));
    }
    Ok(Content {
        digest: port::digest(&text),
        text,
        json,
    })
}

#[cfg(test)]
#[path = "working_set_tests.rs"]
mod tests;
