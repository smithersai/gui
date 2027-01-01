//! The committed state of every instance on this disk, each in the folder of its own layout.
//!
//! ```text
//! state/<layout id>/<sha256 of the instance>.json            written by this version
//! state/<layout id>/<sha256 of the instance>.damaged-1.json  kept aside, never read again
//! state/<sha256 of the instance>.json                        written by earlier versions, only read
//! ```
//!
//! A file of one layout never decides anything for another. An earlier version kept every state in
//! one folder, where a name says nothing about its layout. Such a file is still read, and one that
//! does not parse is attributed by proof only: the instance that its start names, or one that this
//! layout can have, must hash to the file's name.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use studio_ui::surface::{Stored, reduce};

use super::disk::{Disk, Read, head, load, was_kept_aside};
use super::{digest, is_hash};

const MAX_STATE_FILE: u64 = 512 * 1024;
const NEWER: &str = "A newer version of Studio saved this layout's state. It stays as it is, so nothing is saved over it here.";
const UNREADABLE: &str =
    "This layout's saved state cannot be read right now, so nothing was saved over it.";
const FAILED: &str = "The state could not be saved on this Mac.";

/// A revision and a sequence. Both only grow.
pub(super) type Key = (u64, u64);

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StateFile {
    #[serde(rename = "version")]
    _version: u8,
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
    fn key(&self) -> Key {
        (self.rev, self.seq)
    }

    pub fn stored(self) -> Stored {
        Stored {
            surface: self.surface,
            schema_version: self.schema_version,
            rev: self.rev,
            seq: self.seq,
            value: self.value,
        }
    }
}

/// Why the saved states of a layout cannot be checked against a new version of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Blocked {
    Damaged,
    Newer,
    Unreadable,
}

/// The saved states of one layout.
#[derive(Debug, Default)]
pub(super) struct Saved {
    pub states: BTreeMap<String, Stored>,
    /// Files of an earlier version that do not parse and that nothing ties to a layout.
    pub unknown: usize,
}

/// Every saved state. Clones share what they know of the disk, and a writer holds it while it
/// writes, so the saver and an install never interleave and never put an older state over a newer
/// one. Whoever asks what the disk holds can wait for a whole write, so a click never asks.
#[derive(Clone)]
pub(super) struct States {
    folder: PathBuf,
    disk: Disk,
    written: Arc<Mutex<BTreeMap<String, Key>>>,
}

/// The layout that an instance belongs to, when its id can name a folder.
pub(super) fn owner(instance: &str) -> Option<&str> {
    let (id, _) = instance.split_once('@')?;
    let bytes = id.as_bytes();
    let plain = bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes.len() <= 64
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-.".contains(b));
    plain.then_some(id)
}

/// One state as its file holds it, within the size and depth that Studio reads back.
pub(super) fn encode(instance: &str, stored: &Stored) -> Result<Vec<u8>, String> {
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

/// The instance that the start of a file names, when it also proves it: its hash is the file's name.
fn named(path: &Path, stem: &str) -> Option<String> {
    let start = head(path)?;
    let key = b"\"instance\":";
    let at = start.windows(key.len()).position(|part| part == key)?;
    let found = serde_json::Deserializer::from_slice(&start[at + key.len()..])
        .into_iter::<String>()
        .next()?
        .ok()?;
    (digest(&found) == stem).then_some(found)
}

/// The state files of one folder, by the hash in their name. A folder that is missing has none.
fn listed(folder: &Path) -> io::Result<BTreeMap<String, PathBuf>> {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(error),
    };
    let mut found = BTreeMap::new();
    for entry in entries {
        let path = entry?.path();
        let stem = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".json"))
            .filter(|stem| is_hash(stem))
            .map(str::to_owned);
        if let Some(stem) = stem {
            found.insert(stem, path);
        }
    }
    Ok(found)
}

impl States {
    pub fn new(folder: PathBuf, disk: Disk) -> Self {
        Self {
            folder,
            disk,
            written: Arc::default(),
        }
    }

    /// Where this version keeps an instance, and where earlier versions did.
    fn places(&self, instance: &str) -> Option<(PathBuf, PathBuf)> {
        let name = format!("{}.json", digest(instance));
        let own = self.folder.join(owner(instance)?).join(&name);
        Some((own, self.folder.join(name)))
    }

    /// The newest state of an instance on disk. The layout's own folder decides. The earlier place
    /// counts when that folder has none, or when an older Studio ran since and wrote a newer one.
    pub fn read(&self, instance: &str) -> Read<StateFile> {
        let Some((own, earlier)) = self.places(instance) else {
            return Read::Missing;
        };
        let mine = |read: Read<StateFile>| match read {
            Read::Good(file)
                if file.instance != instance || Some(file.surface.as_str()) != owner(instance) =>
            {
                Read::Damaged
            }
            other => other,
        };
        match (
            mine(load(&own, MAX_STATE_FILE)),
            mine(load(&earlier, MAX_STATE_FILE)),
        ) {
            (Read::Missing, earlier) => earlier,
            (Read::Good(own), Read::Good(earlier)) => {
                // No sequence that either of them used comes back.
                let seq = own.seq.max(earlier.seq);
                let newest = if earlier.key() > own.key() {
                    earlier
                } else {
                    own
                };
                Read::Good(StateFile { seq, ..newest })
            }
            (own, _) => own,
        }
    }

    /// The revision and sequence that the disk holds for an instance.
    pub fn newest(&self, instance: &str) -> Option<Key> {
        match self.read(instance) {
            Read::Good(file) => Some(file.key()),
            _ => None,
        }
    }

    /// Whether this session already knows that the disk holds this state or a newer one.
    pub fn holds(&self, instance: &str, key: Key) -> bool {
        let written = self.written.lock().unwrap_or_else(PoisonError::into_inner);
        written.get(instance).is_some_and(|on_disk| *on_disk >= key)
    }

    /// Whether a damaged state of this instance was kept aside, so its sequences are unknown.
    pub fn was_kept_aside(&self, instance: &str) -> bool {
        self.places(instance)
            .is_some_and(|(own, earlier)| was_kept_aside(&own) || was_kept_aside(&earlier))
    }

    /// Writes one state unless the disk holds it or a newer one. It returns only once the state
    /// survives a power cut. A damaged file is kept aside first, and one that a newer Studio wrote,
    /// or that cannot be read for now, is never replaced.
    pub fn write(&self, instance: &str, key: Key, bytes: &[u8]) -> Result<(), String> {
        let mut written = self.written.lock().unwrap_or_else(PoisonError::into_inner);
        let (own, _) = self
            .places(instance)
            .ok_or("This state names no layout that Studio can keep.")?;
        let folder = own.parent().unwrap_or(&self.folder);
        // The first write of an instance looks at what an earlier session, or a save that failed, left.
        // This app holds the folder alone, so later ones know.
        let first = !written.contains_key(instance);
        if first {
            let found = match self.read(instance) {
                Read::Good(file) => Some(file.key()),
                Read::Newer => return Err(NEWER.into()),
                Read::Unreadable => return Err(UNREADABLE.into()),
                Read::Missing => None,
                // Only the layout's own place is written, so an earlier one stays where it is.
                Read::Damaged if fs::symlink_metadata(&own).is_err() => None,
                Read::Damaged => {
                    self.disk.keep_aside(&own).map_err(|_| FAILED)?;
                    None
                }
            };
            // Whoever wrote it can have stopped between the rename and the folder's flush, and then a
            // power cut still brings the file before it back. So it counts only after a flush here.
            if let Some(found) = found.filter(|found| *found >= key) {
                self.settle(folder).map_err(|_| FAILED)?;
                written.insert(instance.to_owned(), found);
                return Ok(());
            }
        } else if written.get(instance).is_some_and(|on_disk| *on_disk >= key) {
            return Ok(());
        }
        if !folder.is_dir() {
            self.disk.make(folder).map_err(|_| FAILED)?;
            if self.disk.settle(&self.folder).is_err() {
                // The next save makes the folder again, so its own name is flushed before a state in it
                // counts as saved.
                let _ = self.disk.remove(folder);
                return Err(FAILED.into());
            }
        } else if first {
            // An app that ended right after it made this folder never flushed the folder's own name.
            self.disk.settle(&self.folder).map_err(|_| FAILED)?;
        }
        self.disk.store(&own, bytes).map_err(|_| FAILED)?;
        written.insert(instance.to_owned(), key);
        Ok(())
    }

    /// Encodes and writes one state unless the disk holds it, and returns once it survives a power cut.
    pub fn persist(&self, instance: &str, stored: &Stored) -> Result<(), String> {
        let key = (stored.rev, stored.seq);
        if self.holds(instance, key) {
            return Ok(());
        }
        self.write(instance, key, &encode(instance, stored)?)
    }

    /// The names in a layout's folder, its own name and those in the earlier place reach the disk.
    fn settle(&self, folder: &Path) -> io::Result<()> {
        if folder.is_dir() {
            self.disk.settle(folder)?;
        }
        self.disk.settle(&self.folder)
    }

    /// Every saved state of one layout. `known` are the instances that it can have here, and `held`
    /// those whose newest state this window holds, which a damaged file says nothing about.
    ///
    /// A file of this layout that cannot be used stops here, because nothing may be installed over
    /// a state that was skipped. A file of another layout never does.
    pub fn of(
        &self,
        surface: &str,
        known: &BTreeSet<String>,
        held: &BTreeSet<String>,
    ) -> Result<Saved, Blocked> {
        let mut saved = Saved::default();
        let hashes = |names: &BTreeSet<String>| -> BTreeSet<String> {
            names.iter().map(|name| digest(name)).collect()
        };
        let (known, held) = (hashes(known), hashes(held));
        let own = listed(&self.folder.join(surface)).map_err(|_| Blocked::Unreadable)?;
        for (stem, path) in &own {
            match load::<StateFile>(path, MAX_STATE_FILE) {
                Read::Good(file) if digest(&file.instance) == *stem && file.surface == surface => {
                    saved.states.insert(file.instance.clone(), file.stored());
                }
                Read::Good(_) | Read::Damaged if held.contains(stem) => {}
                Read::Good(_) | Read::Damaged => return Err(Blocked::Damaged),
                Read::Newer => return Err(Blocked::Newer),
                Read::Unreadable => return Err(Blocked::Unreadable),
                Read::Missing => {}
            }
        }
        let earlier = listed(&self.folder).map_err(|_| Blocked::Unreadable)?;
        for (stem, path) in &earlier {
            let why = match load::<StateFile>(path, MAX_STATE_FILE) {
                Read::Good(file) => {
                    // A copy under another name is never opened, so it decides nothing.
                    if file.surface == surface
                        && digest(&file.instance) == *stem
                        && let Read::Good(newest) = self.read(&file.instance)
                    {
                        saved.states.insert(file.instance, newest.stored());
                    }
                    continue;
                }
                Read::Missing => continue,
                Read::Damaged => Blocked::Damaged,
                Read::Newer => Blocked::Newer,
                Read::Unreadable => Blocked::Unreadable,
            };
            // The layout's own folder, or what this window holds, already replaced this file.
            if own.contains_key(stem) || held.contains(stem) {
                continue;
            }
            match named(path, stem) {
                Some(instance) if owner(&instance) == Some(surface) => return Err(why),
                Some(_) => {}
                None if known.contains(stem) => return Err(why),
                None => saved.unknown += 1,
            }
        }
        Ok(saved)
    }

    /// Keeps every damaged state of a layout aside, which the person chose by removing the layout.
    /// Files of a newer Studio and files that cannot be read for now stay where they are.
    pub fn set_aside(&self, surface: &str, known: &BTreeSet<String>) {
        let known: BTreeSet<String> = known.iter().map(|name| digest(name)).collect();
        let damaged =
            |path: &Path| matches!(load::<StateFile>(path, MAX_STATE_FILE), Read::Damaged);
        for path in listed(&self.folder.join(surface))
            .unwrap_or_default()
            .values()
        {
            if damaged(path) {
                let _ = self.disk.keep_aside(path);
            }
        }
        for (stem, path) in listed(&self.folder).unwrap_or_default() {
            let ours = || match named(&path, &stem) {
                Some(instance) => owner(&instance) == Some(surface),
                None => known.contains(&stem),
            };
            if damaged(&path) && ours() {
                let _ = self.disk.keep_aside(&path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::disk::Step;
    use super::super::disk::faults::{Fault, shared, with};
    use super::*;
    use crate::testing::Folder;

    fn stored(surface: &str, rev: u64, seq: u64) -> Stored {
        Stored {
            surface: surface.into(),
            schema_version: 1,
            rev,
            seq,
            value: json!({ "rev": rev }),
        }
    }

    fn save(states: &States, instance: &str, rev: u64, seq: u64) -> Result<(), String> {
        let stored = stored(owner(instance).unwrap(), rev, seq);
        let bytes = encode(instance, &stored).unwrap();
        states.write(instance, (rev, seq), &bytes)
    }

    /// A state where an earlier version kept it.
    fn earlier(folder: &Folder, instance: &str, rev: u64, seq: u64) -> PathBuf {
        let bytes = encode(instance, &stored(owner(instance).unwrap(), rev, seq)).unwrap();
        let path = folder.0.join(format!("{}.json", digest(instance)));
        fs::write(&path, bytes).unwrap();
        path
    }

    fn states(folder: &Folder) -> States {
        States::new(folder.0.clone(), Disk::default())
    }

    fn none() -> BTreeSet<String> {
        BTreeSet::new()
    }

    #[test]
    fn a_state_of_an_earlier_version_is_read_and_stays_as_a_backup() {
        let folder = Folder::new();
        let old = earlier(&folder, "board@repo:orchard", 7, 3);
        let before = fs::read(&old).unwrap();
        let first = states(&folder);
        assert_eq!(first.newest("board@repo:orchard"), Some((7, 3)));
        save(&first, "board@repo:orchard", 6, 3).unwrap();
        assert_eq!(
            first.newest("board@repo:orchard"),
            Some((7, 3)),
            "never older"
        );
        save(&first, "board@repo:orchard", 8, 4).unwrap();
        assert_eq!(fs::read(&old).unwrap(), before);
        let own = folder.0.join("board").join(old.file_name().unwrap());
        assert!(own.is_file());

        // An older Studio ran in between. Its newer state counts, and no sequence comes back.
        earlier(&folder, "board@repo:orchard", 9, 2);
        let second = states(&folder);
        assert_eq!(second.newest("board@repo:orchard"), Some((9, 4)));
        let saved = second.of("board", &none(), &none()).unwrap();
        assert_eq!(saved.states["board@repo:orchard"].seq, 4);
    }

    #[test]
    fn only_a_layouts_own_damage_stops_it() {
        let folder = Folder::new();
        let all = states(&folder);
        save(&all, "board@global", 1, 0).unwrap();
        save(&all, "gauge@global", 1, 0).unwrap();
        let name = format!("{}.json", digest("gauge@global"));
        fs::write(folder.0.join("gauge").join(&name), b"{ not json").unwrap();
        assert_eq!(all.of("board", &none(), &none()).unwrap().states.len(), 1);
        assert_eq!(
            all.of("gauge", &none(), &none()).unwrap_err(),
            Blocked::Damaged
        );
        let held = BTreeSet::from(["gauge@global".to_owned()]);
        assert!(
            all.of("gauge", &none(), &held).is_ok(),
            "this window holds it"
        );

        // In the earlier folder a cut file still names its instance, and its name proves it.
        let cut = earlier(&folder, "gauge@task:t1", 4, 2);
        let whole = fs::read(&cut).unwrap();
        fs::write(&cut, &whole[..whole.len() - 4]).unwrap();
        let board = all.of("board", &none(), &none()).unwrap();
        assert_eq!((board.states.len(), board.unknown), (1, 0));
        // A file without any words belongs to nobody, unless this layout can have that instance.
        let blank = folder.0.join(format!("{}.json", digest("board@task:t9")));
        fs::write(&blank, [0u8; 64]).unwrap();
        assert_eq!(all.of("board", &none(), &none()).unwrap().unknown, 1);
        let known = BTreeSet::from(["board@task:t9".to_owned()]);
        assert_eq!(
            all.of("board", &known, &none()).unwrap_err(),
            Blocked::Damaged
        );
        // A lie about the instance proves nothing.
        fs::write(&blank, b"{\"version\":1,\"instance\":\"gauge@global\"").unwrap();
        assert_eq!(all.of("board", &none(), &none()).unwrap().unknown, 1);

        // Removing the layout keeps its own damage aside and touches nothing else.
        all.set_aside("gauge", &none());
        let gauge = all.of("gauge", &none(), &none()).unwrap();
        assert!(gauge.states.is_empty());
        assert!(all.was_kept_aside("gauge@global") && all.was_kept_aside("gauge@task:t1"));
        assert!(blank.is_file());
    }

    #[test]
    fn a_newer_file_is_never_replaced_and_a_damaged_one_is_kept() {
        let folder = Folder::new();
        fs::create_dir(folder.0.join("board")).unwrap();
        let own = |instance: &str| {
            folder
                .0
                .join("board")
                .join(format!("{}.json", digest(instance)))
        };
        let newer = br#"{"version":2,"instance":"board@global","cells":"#;
        fs::write(own("board@global"), newer).unwrap();
        let all = states(&folder);
        let refused = save(&all, "board@global", 9, 9).unwrap_err();
        assert!(refused.contains("newer version of Studio"), "{refused}");
        assert_eq!(fs::read(own("board@global")).unwrap(), newer);
        assert_eq!(
            all.of("board", &none(), &none()).unwrap_err(),
            Blocked::Newer
        );
        fs::write(own("board@home"), b"\0\0").unwrap();
        all.set_aside("board", &none());
        assert_eq!(fs::read(own("board@global")).unwrap(), newer);
        assert!(all.was_kept_aside("board@home"));

        fs::write(own("board@repo:orchard"), b"{").unwrap();
        save(&all, "board@repo:orchard", 1, 1).unwrap();
        assert_eq!(all.newest("board@repo:orchard"), Some((1, 1)));
        let kept = own("board@repo:orchard").with_extension("damaged-1.json");
        assert_eq!(fs::read(kept).unwrap(), b"{");
    }

    /// A save replaced the file, but the folder's flush failed. A retry finds the new file there, and
    /// it must not count as saved before that flush, because a power cut can still undo the rename.
    #[test]
    fn a_retry_never_trusts_a_file_whose_name_was_not_flushed() {
        let folder = Folder::new();
        let plan = shared(true);
        let disk = Disk {
            plan: Some(plan.clone()),
        };
        let all = States::new(folder.0.clone(), disk);
        let steps = || with(&plan, |p| std::mem::take(&mut p.steps));
        // The sixth step is the flush after the rename.
        with(&plan, |p| p.next = Some((5, Fault::Fail)));
        assert!(save(&all, "board@global", 1, 1).is_err());
        assert_eq!(
            steps(),
            [
                Step::Make,
                Step::Folder,
                Step::Write,
                Step::Flush,
                Step::Rename,
                Step::Folder
            ]
        );
        assert_eq!(states(&folder).newest("board@global"), Some((1, 1)));

        for at in 0..2 {
            with(&plan, |p| p.next = Some((at, Fault::Fail)));
            assert!(save(&all, "board@global", 1, 1).is_err(), "flush {at}");
            assert!(!all.holds("board@global", (1, 1)));
        }
        steps();
        save(&all, "board@global", 1, 1).unwrap();
        assert_eq!(steps(), [Step::Folder, Step::Folder]);
        assert!(all.holds("board@global", (1, 1)));

        // An app that ended right after it made a folder left that name unflushed as well. Only the
        // first save of an instance pays for it.
        fs::create_dir(folder.0.join("gauge")).unwrap();
        save(&all, "gauge@global", 1, 1).unwrap();
        let store = [Step::Write, Step::Flush, Step::Rename, Step::Folder];
        let first = steps();
        assert_eq!((first[0], &first[1..]), (Step::Folder, &store[..]));
        save(&all, "gauge@global", 2, 1).unwrap();
        assert_eq!(steps(), store);
    }

    #[test]
    fn a_fault_at_any_step_of_a_save_is_told_and_loses_no_state() {
        // The first save of a layout also makes its folder, and one over damage keeps that aside.
        for damaged in [false, true] {
            for fault in [Fault::Fail, Fault::Crash] {
                for at in 0..8 {
                    let folder = Folder::new();
                    if damaged {
                        fs::create_dir(folder.0.join("board")).unwrap();
                        let name = format!("{}.json", digest("board@global"));
                        fs::write(folder.0.join("board").join(name), b"{").unwrap();
                    }
                    let plan = shared(true);
                    let disk = Disk {
                        plan: Some(plan.clone()),
                    };
                    let all = States::new(folder.0.clone(), disk);
                    with(&plan, |p| p.next = Some((at, fault)));
                    let told = save(&all, "board@global", 1, 1);
                    let after = states(&folder);
                    let found = after.newest("board@global");
                    if told.is_ok() {
                        assert_eq!(found, Some((1, 1)), "{damaged} {fault:?} {at}");
                    }
                    if damaged && found.is_none() {
                        let kept = after.was_kept_aside("board@global");
                        let there = matches!(after.read("board@global"), Read::Damaged);
                        assert!(kept || there, "the damaged file is never gone");
                    }
                    if fault == Fault::Fail {
                        with(&plan, |p| p.next = None);
                        save(&all, "board@global", 1, 1).unwrap();
                        assert_eq!(states(&folder).newest("board@global"), Some((1, 1)));
                    }
                }
            }
        }
    }
}
