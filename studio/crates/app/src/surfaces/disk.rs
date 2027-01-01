//! The private files of Surfaces: replaced as a whole, read within bounds and never lost in silence.
//!
//! A file that this version cannot read is never treated as absent. It is told apart as written by
//! a newer Studio, damaged, or unreadable for now, because each asks for something else: leave it
//! alone, keep it aside, or wait.
//!
//! Every change goes through [`Disk`] one [`Step`] at a time. In tests a plan can make any step fail,
//! or end every change from that step on as a crash does.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read as _, Write as _};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde::de::DeserializeOwned;

/// How much of a file is read to tell who wrote it when the whole does not parse.
const HEAD: u64 = 4096;
/// Damaged files kept beside one place. More than this means that something else is wrong.
const MAX_ASIDE: u32 = 99;

/// One change to the disk.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Step {
    /// A new folder.
    Make,
    /// The bytes of a partial file.
    Write,
    /// Those bytes reach the disk.
    Flush,
    /// The partial file or folder takes its place.
    Rename,
    /// The name of a file or folder reaches the disk.
    Folder,
    Remove,
}

/// The disk as Surfaces change it.
#[derive(Clone, Default)]
pub(super) struct Disk {
    #[cfg(test)]
    pub plan: Option<faults::Shared>,
}

/// What a file holds, as far as this version can tell.
#[derive(Debug)]
pub(super) enum Read<T> {
    Missing,
    Good(T),
    /// A newer Studio wrote it. It stays as it is.
    Newer,
    /// It was read, and it is not a file of any version.
    Damaged,
    /// The disk did not give it, which may pass.
    Unreadable,
}

#[derive(Deserialize)]
struct Version {
    version: u64,
}

impl Disk {
    #[cfg(not(test))]
    fn reach(&self, _: Step) -> io::Result<()> {
        Ok(())
    }

    #[cfg(test)]
    fn reach(&self, step: Step) -> io::Result<()> {
        self.plan
            .as_ref()
            .map_or(Ok(()), |plan| faults::reach(plan, step))
    }

    fn flush(&self, file: &File) -> io::Result<()> {
        #[cfg(test)]
        if self.plan.as_ref().is_some_and(faults::skips_flush) {
            return Ok(());
        }
        file.sync_all()
    }

    pub fn make(&self, path: &Path) -> io::Result<()> {
        self.reach(Step::Make)?;
        private_dir(path)
    }

    /// The names in `folder` reach the disk.
    pub fn settle(&self, folder: &Path) -> io::Result<()> {
        self.reach(Step::Folder)?;
        self.flush(&File::open(folder)?)
    }

    /// `file.part`, synced and renamed over `file`, then the folder is synced. A crash leaves either
    /// file. `Ok(false)` says that the new file is in place, but that a power cut may still bring back
    /// the one before it, so nothing that the old one needs may be removed yet.
    pub fn replace(&self, path: &Path, bytes: &[u8]) -> io::Result<bool> {
        let partial = path.with_extension("part");
        self.reach(Step::Write)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&partial)?;
        file.write_all(bytes)?;
        self.reach(Step::Flush)?;
        self.flush(&file)?;
        self.rename(&partial, path)?;
        Ok(path
            .parent()
            .is_none_or(|folder| self.settle(folder).is_ok()))
    }

    /// [`Disk::replace`], and an error unless the new file survives a power cut.
    pub fn store(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        if self.replace(path, bytes)? {
            Ok(())
        } else {
            Err(io::Error::other("the folder did not reach the disk"))
        }
    }

    pub fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.reach(Step::Rename)?;
        fs::rename(from, to)
    }

    /// Removes a file, a link or a whole folder. What is not there is already removed.
    pub fn remove(&self, path: &Path) -> io::Result<()> {
        let info = match fs::symlink_metadata(path) {
            Ok(info) => info,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        self.reach(Step::Remove)?;
        if info.is_dir() {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        }
    }

    /// Moves a damaged file beside its place, under the first free number. Nothing is deleted.
    pub fn keep_aside(&self, path: &Path) -> io::Result<()> {
        for n in 1..=MAX_ASIDE {
            let aside = aside(path, n);
            if !present(&aside) {
                self.rename(path, &aside)?;
                // The next file in this folder flushes it again, so a failure here loses nothing.
                let _ = path.parent().map(|folder| self.settle(folder));
                return Ok(());
            }
        }
        Err(io::Error::other("too many damaged files are kept here"))
    }
}

fn aside(path: &Path, n: u32) -> PathBuf {
    path.with_extension(format!("damaged-{n}.json"))
}

fn present(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Whether a damaged file of this place was kept aside before.
pub(super) fn was_kept_aside(path: &Path) -> bool {
    present(&aside(path, 1))
}

/// The damaged files kept beside this place, in order.
pub(super) fn kept_aside(path: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    (1..=MAX_ASIDE)
        .map(move |n| aside(path, n))
        .take_while(|path| present(path))
}

pub(super) fn private_dir(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)
}

/// A regular file of this user, not linked, of bounded size.
pub(super) fn read_private(path: &Path, max: u64) -> Option<Vec<u8>> {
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

/// The start of a regular file, whatever its size.
pub(super) fn head(path: &Path) -> Option<Vec<u8>> {
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(HEAD)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
}

/// Reads a JSON file of version 1. Everything else is told apart, and nothing is changed.
pub(super) fn load<T: DeserializeOwned>(path: &Path, max: u64) -> Read<T> {
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Read::Missing,
        Err(_) => return Read::Unreadable,
    };
    if !info.is_file() {
        return Read::Damaged;
    }
    if info.len() > max {
        return match head(path) {
            None => Read::Unreadable,
            Some(start) if claims_newer(&start) => Read::Newer,
            Some(_) => Read::Damaged,
        };
    }
    let mut bytes = Vec::new();
    let read = File::open(path).and_then(|file| file.take(max).read_to_end(&mut bytes));
    if read.is_err() {
        return Read::Unreadable;
    }
    match serde_json::from_slice::<Version>(&bytes) {
        Ok(Version { version: 1 }) => {
            serde_json::from_slice(&bytes).map_or(Read::Damaged, Read::Good)
        }
        Ok(Version { version }) if version > 1 => Read::Newer,
        Ok(_) => Read::Damaged,
        // A newer file can be cut short too. It still belongs to the newer Studio.
        Err(_) if claims_newer(&bytes) => Read::Newer,
        Err(_) => Read::Damaged,
    }
}

/// Whether a file that does not parse starts as a newer version would. Studio writes the version first.
fn claims_newer(bytes: &[u8]) -> bool {
    fn after<'a>(bytes: &'a [u8], word: &[u8]) -> Option<&'a [u8]> {
        bytes.trim_ascii_start().strip_prefix(word)
    }
    let digits = after(bytes, b"{")
        .and_then(|rest| after(rest, b"\"version\""))
        .and_then(|rest| after(rest, b":"))
        .map(|rest| {
            rest.trim_ascii_start()
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .map(|b| char::from(*b))
                .collect::<String>()
        });
    digits.is_some_and(|digits| digits.parse::<u64>().is_ok_and(|version| version > 1))
}

/// Faults for tests. Production builds hold none of this.
#[cfg(test)]
pub(super) mod faults {
    use std::io;
    use std::sync::{Arc, Mutex, PoisonError};
    use std::thread;
    use std::time::{Duration, Instant};

    use super::Step;

    /// The longest that a held flush waits. A thread that wrongly waits for the disk then fails its test
    /// instead of hanging it.
    pub const HELD: Duration = Duration::from_secs(30);

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Fault {
        /// This step fails, and the next one works again.
        Fail,
        /// The app or the Mac ends here. Nothing reaches the disk afterwards.
        Crash,
    }

    #[derive(Debug, Default)]
    pub struct Plan {
        /// The fault and how many steps still pass before it.
        pub next: Option<(u32, Fault)>,
        pub crashed: bool,
        /// Visits each flush without waiting for the disk. No test can cut the power, so a flush
        /// matters to these tests only as a place where something can fail.
        pub quick: bool,
        /// Each flush waits while this is set, as on a disk that is busy or asleep.
        pub held: bool,
        /// Every step that was reached, in order.
        pub steps: Vec<Step>,
        /// How many faults happened.
        pub hits: u64,
    }

    pub type Shared = Arc<Mutex<Plan>>;

    pub fn shared(quick: bool) -> Shared {
        Arc::new(Mutex::new(Plan {
            quick,
            ..Plan::default()
        }))
    }

    pub fn with<T>(plan: &Shared, change: impl FnOnce(&mut Plan) -> T) -> T {
        change(&mut plan.lock().unwrap_or_else(PoisonError::into_inner))
    }

    pub fn skips_flush(plan: &Shared) -> bool {
        with(plan, |plan| plan.quick)
    }

    pub fn reach(plan: &Shared, step: Step) -> io::Result<()> {
        // Only the thread that asked waits. The plan stays open to the others meanwhile.
        let since = Instant::now();
        while step == Step::Flush && with(plan, |plan| plan.held) && since.elapsed() < HELD {
            thread::sleep(Duration::from_millis(1));
        }
        with(plan, |plan| {
            if plan.crashed {
                return Err(io::Error::other("the app is gone"));
            }
            plan.steps.push(step);
            match plan.next {
                None => Ok(()),
                Some((0, fault)) => {
                    plan.next = None;
                    plan.hits += 1;
                    plan.crashed = fault == Fault::Crash;
                    Err(io::Error::other(format!("{fault:?} at {step:?}")))
                }
                Some((left, fault)) => {
                    plan.next = Some((left - 1, fault));
                    Ok(())
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use serde::Serialize;

    use super::faults::{Fault, shared, with};
    use super::*;
    use crate::testing::{Folder, mode};

    #[derive(Debug, Deserialize, PartialEq, Serialize)]
    #[serde(deny_unknown_fields)]
    struct Note {
        version: u8,
        text: String,
    }

    fn kind(read: &Read<Note>) -> &'static str {
        match read {
            Read::Missing => "missing",
            Read::Good(_) => "good",
            Read::Newer => "newer",
            Read::Damaged => "damaged",
            Read::Unreadable => "unreadable",
        }
    }

    #[test]
    fn a_file_that_cannot_be_used_is_told_apart_from_one_that_is_not_there() {
        let folder = Folder::new();
        let path = folder.0.join("note.json");
        assert_eq!(kind(&load(&path, 1000)), "missing");
        let long = format!("{{\"version\":2,\"text\":\"{}\"}}", "x".repeat(2000));
        let old = format!("{{\"version\":1,\"text\":\"{}\"}}", "x".repeat(2000));
        for (text, expected) in [
            ("{\"version\":1,\"text\":\"a\"}", "good"),
            ("{\"version\":2,\"lines\":[]}", "newer"),
            ("{ \"version\" : 12 , \"lines\": [", "newer"),
            (long.as_str(), "newer"),
            (old.as_str(), "damaged"),
            ("{\"version\":1,\"text\":\"a", "damaged"),
            ("{\"version\":1,\"text\":\"a\",\"more\":1}", "damaged"),
            ("{\"version\":0,\"text\":\"a\"}", "damaged"),
            ("{\"text\":\"\\\"version\\\":2\"", "damaged"),
            ("", "damaged"),
            ("\0\0\0\0", "damaged"),
        ] {
            fs::write(&path, text).unwrap();
            let start = &text[..text.len().min(40)];
            assert_eq!(kind(&load(&path, 1000)), expected, "{start}");
        }
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert_eq!(kind(&load(&path, 1000)), "damaged");
    }

    #[test]
    fn a_fault_at_any_step_leaves_the_old_file_or_the_new_one() {
        let folder = Folder::new();
        let path = folder.0.join("note.json");
        for fault in [Fault::Fail, Fault::Crash] {
            for at in 0..4 {
                fs::write(&path, b"old").unwrap();
                let plan = shared(true);
                let disk = Disk {
                    plan: Some(plan.clone()),
                };
                with(&plan, |p| p.next = Some((at, fault)));
                let stored = disk.store(&path, b"new");
                assert!(stored.is_err(), "{fault:?} at {at} is never told as saved");
                let found = fs::read(&path).unwrap();
                // Only the last step, the folder's own flush, comes after the new file is in place.
                let expected: &[u8] = if at == 3 { b"new" } else { b"old" };
                assert_eq!(found, expected, "{fault:?} at {at}");
                let again = disk.store(&path, b"newer");
                assert_eq!(again.is_err(), fault == Fault::Crash);
            }
        }
        let disk = Disk::default();
        assert!(disk.replace(&path, b"real").unwrap());
        assert_eq!(
            (fs::read(&path).unwrap(), mode(&path)),
            (b"real".to_vec(), 0o600)
        );
    }

    #[test]
    fn damaged_files_are_kept_in_order_and_never_over_each_other() {
        let folder = Folder::new();
        let path = folder.0.join("note.json");
        let disk = Disk::default();
        assert!(!was_kept_aside(&path));
        for text in ["one", "two", "three"] {
            fs::write(&path, text).unwrap();
            disk.keep_aside(&path).unwrap();
            assert!(!path.exists());
        }
        assert!(was_kept_aside(&path));
        let kept: Vec<String> = kept_aside(&path)
            .map(|path| fs::read_to_string(path).unwrap())
            .collect();
        assert_eq!(kept, ["one", "two", "three"]);
    }
}
