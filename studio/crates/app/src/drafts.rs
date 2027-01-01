//! Unsent text, kept on disk so that neither a crash nor a restart can lose it.
//!
//! One thread writes. A newer draft of the same task replaces one that still waits, and every answer
//! comes after the bytes are on the disk. Each file is private to this user and replaced as a whole.

use std::collections::HashMap;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::{self, JoinHandle};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use studio_model::Route;
use studio_ui::{Draft, Reference};

/// The active editor and its stash can each hold 64 KiB before JSON escaping.
const MAX_FILE: u64 = 1024 * 1024;

type Key = Option<String>;
/// Tells the outcome of one save. It runs on the writing thread.
type Report = Box<dyn Fn(Key, u64, Result<(), String>) + Send>;

pub struct Drafts {
    kept: HashMap<Key, (Draft, Vec<Draft>)>,
    queue: Arc<Queue>,
    writer: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct Queue {
    waiting: Mutex<Waiting>,
    wake: Condvar,
}

#[derive(Default)]
struct Waiting {
    /// The oldest key first. Each key appears once.
    saves: Vec<(Key, u64, String)>,
    closed: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    version: u8,
    task: Key,
    text: String,
    // Older drafts contained complete instructions. Older clients deny unknown fields,
    // so a new message can never be loaded there as a replacement instruction.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    follow_up: bool,
    selection: (usize, usize),
    reversed: bool,
    revision: Option<u64>,
    target: Option<(String, String)>,
    route: Option<Route>,
    line: Option<(String, usize)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    stash: Vec<Stored>,
}

impl Drafts {
    /// Reads every draft in `folder` and creates it when needed. An unreadable file is left alone.
    pub fn open(folder: PathBuf, report: Report) -> io::Result<Self> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&folder)?;
        let mut kept = HashMap::new();
        for entry in fs::read_dir(&folder)? {
            let path = entry?.path();
            if path.extension().is_some_and(|kind| kind == "json")
                && let Some((key, draft)) = load(&path)
            {
                kept.insert(key, draft);
            }
        }
        let queue = Arc::new(Queue::default());
        let shared = Arc::clone(&queue);
        let writer = thread::Builder::new()
            .name("studio-drafts".into())
            .spawn(move || {
                while let Some((key, sequence, text)) = shared.next() {
                    let result = store(&folder, &key, &text).map_err(|error| match error.kind() {
                        io::ErrorKind::StorageFull => {
                            "This disk is full, so the draft is not saved.".into()
                        }
                        _ => "The draft could not be saved on this Mac.".into(),
                    });
                    report(key, sequence, result);
                }
            })?;
        Ok(Self {
            kept,
            queue,
            writer: Some(writer),
        })
    }

    pub fn get(&self, key: &Key) -> Option<Draft> {
        self.kept.get(key).map(|(draft, _)| draft.clone())
    }

    pub fn stash(&self, key: &Key) -> Vec<Draft> {
        self.kept
            .get(key)
            .map(|(_, drafts)| drafts.clone())
            .unwrap_or_default()
    }

    /// Queues the draft and returns at once.
    pub fn save(&mut self, key: Key, draft: &Draft, sequence: u64) -> Result<(), String> {
        self.save_with_stash(key, draft, &[], sequence)
    }

    pub fn save_with_stash(
        &mut self,
        key: Key,
        draft: &Draft,
        stash: &[Draft],
        sequence: u64,
    ) -> Result<(), String> {
        if !studio_ui::valid_stash(stash) {
            return Err("The prompt stash exceeds its limit.".into());
        }
        let mut stored = Stored::from_draft(&key, draft);
        stored.stash = stash.iter().map(|d| Stored::from_draft(&key, d)).collect();
        let text = serde_json::to_string(&stored).map_err(|_| "The draft could not be saved.")?;
        if text.len() as u64 > MAX_FILE {
            return Err("Draft storage is full. Restore a stashed prompt to free space.".into());
        }
        self.kept
            .insert(key.clone(), (draft.clone(), stash.to_vec()));
        let mut waiting = self.queue.lock();
        if let Some(save) = waiting.saves.iter_mut().find(|(other, ..)| *other == key) {
            *save = (key, sequence, text);
        } else {
            waiting.saves.push((key, sequence, text));
        }
        self.queue.wake.notify_one();
        Ok(())
    }

    /// Writes what still waits and ends the thread.
    pub fn close(&mut self) {
        self.queue.lock().closed = true;
        self.queue.wake.notify_one();
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}

impl Drop for Drafts {
    fn drop(&mut self) {
        self.close();
    }
}

impl Queue {
    fn lock(&self) -> std::sync::MutexGuard<'_, Waiting> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits for a save. `None` means that the queue is closed and empty.
    fn next(&self) -> Option<(Key, u64, String)> {
        let mut waiting = self.lock();
        while waiting.saves.is_empty() {
            if waiting.closed {
                return None;
            }
            waiting = self
                .wake
                .wait(waiting)
                .unwrap_or_else(PoisonError::into_inner);
        }
        Some(waiting.saves.remove(0))
    }
}

/// Task names come from the host, so a file is named by a digest and never by the name itself.
fn path(folder: &Path, key: &Key) -> PathBuf {
    let name = key.as_deref().map_or_else(
        || "new".to_owned(),
        |task| {
            Sha256::digest(task)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect()
        },
    );
    folder.join(name).with_extension("json")
}

fn store(folder: &Path, key: &Key, text: &str) -> io::Result<()> {
    let target = path(folder, key);
    let partial = target.with_extension("part");
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&partial)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    fs::rename(&partial, &target)?;
    File::open(folder)?.sync_all()
}

impl Stored {
    fn from_draft(key: &Key, draft: &Draft) -> Self {
        Self {
            version: 1,
            task: key.clone(),
            text: draft.text.clone(),
            follow_up: draft.follow_up,
            selection: (draft.selection.start, draft.selection.end),
            reversed: draft.reversed,
            revision: draft.revision,
            target: draft.target.clone(),
            route: draft.route.clone(),
            line: draft.line.as_ref().map(|at| (at.digest.clone(), at.line)),
            stash: Vec::new(),
        }
    }

    fn into_draft(self) -> Option<Draft> {
        let stored = self;
        let end = stored.text.encode_utf16().count();
        let (from, to) = stored.selection;
        if stored.version != 1
            || from > to
            || to > end
            || (stored.follow_up && (stored.task.is_none() || stored.revision.is_none()))
        {
            return None;
        }
        let draft = Draft {
            text: stored.text,
            follow_up: stored.follow_up,
            selection: from..to,
            reversed: stored.reversed,
            revision: stored.revision,
            target: stored.target,
            route: stored.route,
            line: stored.line.map(|(digest, line)| Reference { digest, line }),
        };
        Some(draft)
    }
}

type DraftFile = (Key, (Draft, Vec<Draft>));

fn load(path: &Path) -> Option<DraftFile> {
    if fs::symlink_metadata(path)
        .ok()
        .is_none_or(|info| !info.is_file() || info.len() > MAX_FILE)
    {
        return None;
    }
    let mut stored: Stored = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let key = stored.task.clone();
    if path != self::path(path.parent()?, &key) {
        return None;
    }
    let mut stash = vec![];
    for item in std::mem::take(&mut stored.stash) {
        if item.task != key
            || !item.stash.is_empty()
            || item.text.is_empty()
            || (key.is_some() != item.revision.is_some())
        {
            return None;
        }
        stash.push(item.into_draft()?);
    }
    if !studio_ui::valid_stash(&stash) {
        return None;
    }
    Some((key, (stored.into_draft()?, stash)))
}

#[cfg(test)]
#[path = "drafts_tests.rs"]
mod tests;
