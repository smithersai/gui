//! What the person approved and chose: `lock.json` and `defaults.json`.
//!
//! A list that this version cannot read approves nothing, and it is never written over in silence. A
//! damaged one is kept aside before the next change, one of a newer Studio stays as it is, and one
//! that cannot be read for now refuses the change.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use studio_ui::surface::Defaults;

use super::disk::{Disk, Read, kept_aside, load, read_private};

/// The runner reads no longer lock than this either.
const MAX_LIST: u64 = 256 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Locked {
    pub id: String,
    pub hash: String,
    pub grants: BTreeSet<String>,
    pub develop: bool,
    /// The draft folder that the person develops from, if any.
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LockFile {
    version: u8,
    pub surfaces: Vec<Locked>,
}

impl Default for LockFile {
    fn default() -> Self {
        Self {
            version: 1,
            surfaces: Vec::new(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DefaultsFile {
    version: u8,
    tasks: BTreeMap<String, String>,
    paths: Vec<(String, String)>,
    home: Option<String>,
    user: Option<String>,
}

impl From<&Defaults> for DefaultsFile {
    fn from(defaults: &Defaults) -> Self {
        Self {
            version: 1,
            tasks: defaults.tasks.clone(),
            paths: defaults.paths.clone(),
            home: defaults.home.clone(),
            user: defaults.user.clone(),
        }
    }
}

impl From<DefaultsFile> for Defaults {
    fn from(file: DefaultsFile) -> Self {
        Self {
            tasks: file.tasks,
            paths: file.paths,
            home: file.home,
            user: file.user,
        }
    }
}

/// One of the two lists, with the words that name it to the person.
#[derive(Clone, Copy)]
struct List {
    file: &'static str,
    name: &'static str,
}

const LOCK: List = List {
    file: "lock.json",
    name: "The list of installed layouts",
};
const DEFAULTS: List = List {
    file: "defaults.json",
    name: "The list of layout choices",
};

pub(super) struct Lists {
    folder: PathBuf,
    disk: Disk,
}

impl Lists {
    pub fn new(folder: PathBuf, disk: Disk) -> Self {
        Self { folder, disk }
    }

    /// The approved layouts. A list that cannot be read approves none.
    pub fn lock(&self) -> LockFile {
        match self.read(LOCK) {
            Read::Good(lock) => lock,
            _ => LockFile::default(),
        }
    }

    /// The approved layouts, for a change that [`Lists::write_lock`] follows.
    pub fn lock_to_change(&self) -> Result<LockFile, String> {
        Ok(self.to_change(LOCK)?.unwrap_or_default())
    }

    /// `Ok(false)` says that the new list is in use, but that a power cut may bring the one before it
    /// back, so the files that the old one names must stay.
    pub fn write_lock(&self, lock: &LockFile) -> Result<bool, String> {
        self.write(LOCK, lock)
    }

    pub fn defaults(&self) -> Defaults {
        match self.read::<DefaultsFile>(DEFAULTS) {
            Read::Good(file) => file.into(),
            _ => Defaults::default(),
        }
    }

    /// Changes the person's choices. What it returns is what the disk now holds.
    pub fn change_defaults(&self, change: impl FnOnce(&mut Defaults)) -> Result<Defaults, String> {
        let mut defaults = self
            .to_change::<DefaultsFile>(DEFAULTS)?
            .map_or_else(Defaults::default, Defaults::from);
        change(&mut defaults);
        self.write(DEFAULTS, &DefaultsFile::from(&defaults))?;
        Ok(defaults)
    }

    /// What is wrong with either list, as a short name and a sentence.
    pub fn problems(&self) -> Vec<(String, String)> {
        let lock = self.trouble(LOCK, &self.read::<LockFile>(LOCK));
        let defaults = self.trouble(DEFAULTS, &self.read::<DefaultsFile>(DEFAULTS));
        [("Installed layouts", lock), ("Layout choices", defaults)]
            .into_iter()
            .filter_map(|(name, why)| Some((name.to_owned(), why?)))
            .collect()
    }

    /// Whether a damaged list that was kept aside names these files. They are not removed, because that
    /// list may be all that is left of an approval.
    pub fn backup_names(&self) -> impl Fn(&str) -> bool + use<> {
        let kept: Vec<String> = kept_aside(&self.folder.join(LOCK.file))
            .filter_map(|path| read_private(&path, MAX_LIST))
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .collect();
        move |hash| kept.iter().any(|text| text.contains(hash))
    }

    fn read<T: DeserializeOwned>(&self, list: List) -> Read<T> {
        load(&self.folder.join(list.file), MAX_LIST)
    }

    fn trouble<T>(&self, list: List, read: &Read<T>) -> Option<String> {
        let name = list.name;
        match read {
            Read::Missing | Read::Good(_) => None,
            Read::Newer => Some(format!(
                "{name} was written by a newer version of Studio. It stays as it is, so nothing can be changed here."
            )),
            Read::Damaged => Some(format!(
                "{name} is damaged. Studio keeps the damaged file and starts a new list with your next change."
            )),
            Read::Unreadable => Some(format!(
                "{name} cannot be read right now, so nothing was changed."
            )),
        }
    }

    fn to_change<T: DeserializeOwned>(&self, list: List) -> Result<Option<T>, String> {
        let read = self.read::<T>(list);
        match read {
            Read::Good(found) => Ok(Some(found)),
            Read::Missing => Ok(None),
            Read::Damaged => {
                self.disk
                    .keep_aside(&self.folder.join(list.file))
                    .map_err(|_| {
                        format!(
                            "{} is damaged and could not be kept aside, so nothing was changed.",
                            list.name
                        )
                    })?;
                Ok(None)
            }
            Read::Newer | Read::Unreadable => Err(self.trouble(list, &read).unwrap_or_default()),
        }
    }

    fn write<T: Serialize>(&self, list: List, value: &T) -> Result<bool, String> {
        let bytes = serde_json::to_vec_pretty(value)
            .map_err(|_| format!("{} could not be encoded.", list.name))?;
        // A longer list would be written once and never read again.
        if bytes.len() as u64 > MAX_LIST {
            return Err(format!("{} is full, so nothing was changed.", list.name));
        }
        self.disk
            .replace(&self.folder.join(list.file), &bytes)
            .map_err(|_| format!("{} could not be saved.", list.name))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use studio_ui::surface::Scope;

    use super::*;
    use crate::testing::Folder;

    fn lists(folder: &Folder) -> Lists {
        Lists::new(folder.0.clone(), Disk::default())
    }

    #[test]
    fn a_damaged_list_is_kept_aside_and_a_newer_one_is_never_changed() {
        let folder = Folder::new();
        let lists = lists(&folder);
        let (lock, choices) = (folder.0.join("lock.json"), folder.0.join("defaults.json"));
        let hash = "ab".repeat(32);
        let cut = format!("{{\"version\":1,\"surfaces\":[{{\"id\":\"board\",\"hash\":\"{hash}\"");
        fs::write(&lock, &cut).unwrap();
        assert!(lists.lock().surfaces.is_empty());
        assert_eq!(lists.problems().len(), 1);
        assert!(!lists.backup_names()(&hash));
        let changed = lists.lock_to_change().unwrap();
        lists.write_lock(&changed).unwrap();
        assert!(lists.problems().is_empty());
        let kept = folder.0.join("lock.damaged-1.json");
        assert_eq!(fs::read_to_string(kept).unwrap(), cut);
        assert!(lists.backup_names()(&hash) && !lists.backup_names()(&"cd".repeat(32)));

        let newer = "{\"version\":2,\"surfaces\":{}}";
        fs::write(&lock, newer).unwrap();
        fs::write(&choices, newer).unwrap();
        assert!(lists.lock_to_change().is_err());
        let refused = lists
            .change_defaults(|d| d.set(Scope::User, Some("board".into())))
            .unwrap_err();
        assert!(refused.contains("newer version of Studio"), "{refused}");
        for path in [&lock, &choices] {
            assert_eq!(fs::read_to_string(path).unwrap(), newer);
        }
        assert_eq!(lists.problems().len(), 2);
    }

    #[test]
    fn a_full_list_refuses_one_more_instead_of_losing_every_choice() {
        let folder = Folder::new();
        let lists = lists(&folder);
        let task = |n: usize| Scope::Task(format!("task-{n}-{}", "x".repeat(200)));
        lists
            .change_defaults(|d| {
                for n in 0..1_000 {
                    d.set(task(n), Some("board".into()));
                }
            })
            .unwrap();
        let refused = lists
            .change_defaults(|d| {
                for n in 1_000..2_000 {
                    d.set(task(n), Some("board".into()));
                }
            })
            .unwrap_err();
        assert!(refused.contains("is full"), "{refused}");
        assert_eq!(lists.defaults().tasks.len(), 1_000);
    }
}
