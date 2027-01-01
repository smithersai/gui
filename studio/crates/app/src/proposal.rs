//! Runs a project's tests on one exact sealed change and keeps what came of it.
//!
//! The trusted host program does the work in `test-proposal`. It exports the sealed tree to a
//! temporary folder and runs its own fixed command there. This side sends it one identity, accepts
//! one strict answer about the same identity and stores it. See `protocol/PROPOSAL-UI.md`.
//!
//! ```text
//! proposals/<sha256 of the identity>.json     what is known about one change
//! ```
//!
//! A record that says "started" is on disk before any process exists. Only the end of that run
//! replaces it, so an app that quits or crashes finds an unfinished test and holds the branch.
//!
//! The host reads the same records and holds the branch for every client. Its reader is
//! `host/src/proposal-hold.ts`. Both sides test `protocol/proposal-records-v1.json`, so a change to
//! the file name, the fields or their order needs both.
//!
//! Every step that can wait happens on the thread of the run.

use std::collections::HashMap;
use std::env;
use std::fs::{self, DirBuilder, File};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use async_channel::Sender;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use studio_ui::proposal::{COMMAND, Evidence, Identity, REFUSED, State, excluded, safe_summary};

use crate::host::{Host, Program};
use crate::live::Message;
use crate::surfaces::store;

const VERSION: u8 = 1;
/// One answer of the helper, without the end of its line.
const MAX_REPLY: usize = 4096;
const MAX_RECORD: u64 = 16 * 1024;
/// How late a stop or an end may be noticed.
const POLL: Duration = Duration::from_millis(20);

const MISSING: &str = "Proposal tests need the Studio host program, which this app cannot find.";
const NOT_HERE: &str = "This repository is not set up on this Mac, so nothing was tested.";
const NOT_SAVED: &str = "Studio could not save a test record on this Mac, so nothing was tested.";
const RESULT_NOT_SAVED: &str =
    "The test result could not be saved. Free some disk space, then test this proposal again.";
const RESULT_LOST: &str = "This test ended, but its result could not be saved.";

#[derive(Clone, Copy)]
pub(crate) struct Patience {
    pub run: Duration,
    /// Time for the helper to end its own processes after a stop or a timeout.
    pub grace: Duration,
}

impl Patience {
    /// The helper ends a run after 90 seconds, which leaves it time to answer. After a stop it gives
    /// its own processes two seconds and then removes its copy of the project.
    pub const HELPER: Self = Self {
        run: Duration::from_secs(120),
        grace: Duration::from_secs(5),
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Outcome {
    Started,
    Passed,
    Failed,
    Unavailable,
    Stopped,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    version: u8,
    identity: Identity,
    command: String,
    outcome: Outcome,
    summary: String,
    unresolved: bool,
}

impl Record {
    fn new(identity: &Identity, outcome: Outcome, summary: String, unresolved: bool) -> Self {
        Self {
            version: VERSION,
            identity: identity.clone(),
            command: COMMAND.to_owned(),
            outcome,
            summary,
            unresolved: unresolved && outcome != Outcome::Passed,
        }
    }

    fn valid(&self, identity: &Identity) -> bool {
        self.version == VERSION
            && self.identity == *identity
            && self.command == COMMAND
            && safe_summary(&self.summary).is_some()
            && !(self.unresolved && self.outcome == Outcome::Passed)
    }

    fn evidence(self) -> Evidence {
        Evidence {
            identity: self.identity,
            state: match self.outcome {
                // Nothing runs when a record is read, so this test never came to its end.
                Outcome::Started => State::Interrupted,
                Outcome::Passed => State::Passed,
                Outcome::Failed => State::Failed,
                Outcome::Unavailable => State::Unavailable,
                Outcome::Stopped => State::Stopped,
            },
            summary: self.summary,
            unresolved: self.unresolved,
        }
    }
}

struct Active {
    identity: Identity,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
struct Known {
    /// What was read or learned in this session. `None` means that no record exists.
    evidence: HashMap<Identity, Option<Evidence>>,
    active: Option<Active>,
    closed: bool,
}

struct Shared {
    folder: PathBuf,
    host: Host,
    inbox: Sender<Message>,
    patience: Patience,
    known: Mutex<Known>,
}

/// Tests one proposal at a time. Dropping it stops the test.
pub(crate) struct Proposals {
    shared: Arc<Shared>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Proposals {
    pub fn new(folder: PathBuf, host: Host, inbox: Sender<Message>, patience: Patience) -> Self {
        Self {
            shared: Arc::new(Shared {
                folder,
                host,
                inbox,
                patience,
                known: Mutex::default(),
            }),
            worker: None,
        }
    }

    pub fn available(&self) -> bool {
        program(&self.shared.host).is_some()
    }

    /// Reads a record once and remembers it, so drawing the page reads no file again.
    pub fn evidence(&self, identity: &Identity) -> Option<Evidence> {
        let mut known = self.shared.lock();
        if let Some(found) = known.evidence.get(identity) {
            return found.clone();
        }
        let found = read(&self.shared.folder, identity);
        known.evidence.insert(identity.clone(), found.clone());
        found
    }

    pub fn active(&self) -> Option<Identity> {
        let known = self.shared.lock();
        known.active.as_ref().map(|active| active.identity.clone())
    }

    /// Starts one test. The caller has checked that a person approved exactly this identity.
    pub fn start(&mut self, identity: Identity) -> Result<(), String> {
        if !self.available() {
            return Err(MISSING.into());
        }
        let previous = self.evidence(&identity);
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut known = self.shared.lock();
            if known.closed {
                return Err("Studio is closing.".into());
            }
            if known.active.is_some() {
                return Err("Another proposal is being tested. Wait for it or stop it.".into());
            }
            let running = Evidence {
                identity: identity.clone(),
                state: State::Running,
                summary: "This takes up to 90 seconds.".into(),
                unresolved: previous.as_ref().is_some_and(Evidence::sticks),
            };
            known.evidence.insert(identity.clone(), Some(running));
            known.active = Some(Active {
                identity: identity.clone(),
                stop: stop.clone(),
            });
        }
        let (shared, name, before) = (self.shared.clone(), identity.clone(), previous.clone());
        let worker = thread::Builder::new()
            .name("studio-proposal-test".into())
            .spawn(move || {
                let unresolved = before.as_ref().is_some_and(Evidence::sticks);
                match shared.run(&name, unresolved, &stop) {
                    Ok((evidence, notice)) => shared.settle(&name, Some(evidence), notice),
                    // Nothing ran, so what was known before still stands.
                    Err(why) => shared.settle(&name, before, Some(why)),
                }
            });
        match worker {
            Ok(worker) => {
                self.worker = Some(worker);
                Ok(())
            }
            Err(_) => {
                self.shared.settle(&identity, previous, None);
                Err("The proposal test could not start.".into())
            }
        }
    }

    /// Asks the test of this identity to stop. Its thread reports the end.
    pub fn stop(&self, identity: &Identity) {
        let mut known = self.shared.lock();
        let Some(active) = known.active.as_ref().filter(|a| a.identity == *identity) else {
            return;
        };
        active.stop.store(true, Ordering::SeqCst);
        if let Some(Some(evidence)) = known.evidence.get_mut(identity) {
            evidence.state = State::Stopping;
        }
    }

    /// Ends a test and waits until its processes are gone. Its record keeps saying "started".
    pub fn close(&mut self) {
        {
            let mut known = self.shared.lock();
            known.closed = true;
            if let Some(active) = &known.active {
                active.stop.store(true, Ordering::SeqCst);
            }
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Drop for Proposals {
    fn drop(&mut self) {
        self.close();
    }
}

impl Shared {
    /// Nobody holds this lock while waiting for a process, so the page never waits for one.
    fn lock(&self) -> MutexGuard<'_, Known> {
        self.known.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn settle(&self, identity: &Identity, evidence: Option<Evidence>, notice: Option<String>) {
        {
            let mut known = self.lock();
            known.active = None;
            known.evidence.insert(identity.clone(), evidence);
        }
        let _ = self.inbox.try_send(Message::Proposal(notice));
    }

    /// An error means that no process started.
    fn run(
        &self,
        identity: &Identity,
        unresolved: bool,
        stop: &AtomicBool,
    ) -> Result<(Evidence, Option<String>), String> {
        let command = self.command(identity)?;
        let line = request(identity).ok_or(NOT_SAVED)?;
        let record =
            |outcome, summary: &str| Record::new(identity, outcome, summary.to_owned(), unresolved);
        let started = record(Outcome::Started, "Studio ended before this test did.");
        self.keep(&started).ok_or(NOT_SAVED)?;
        let ended = match ask(command, &line, self.patience, stop) {
            Ok(bytes) => match decode(&bytes, identity) {
                Some((outcome, summary)) => record(outcome, &summary),
                None => record(
                    Outcome::Unavailable,
                    "The test helper gave no answer that Studio accepts.",
                ),
            },
            // Quitting is not a decision about the test, so the record stays unfinished.
            Err(End::Stopped) if self.lock().closed => return Ok((started.evidence(), None)),
            Err(End::Stopped) => record(Outcome::Stopped, "You stopped this test."),
            Err(End::TimedOut) => record(Outcome::Unavailable, "The test ran out of time."),
            Err(End::Broken) => record(
                Outcome::Unavailable,
                "The test helper could not run on this Mac.",
            ),
        };
        if self.keep(&ended).is_some() {
            return Ok((ended.evidence(), None));
        }
        // The record still says "started", and the host reads that one. A result that only this app
        // knows therefore never frees the branch here while every other client is refused.
        let mut evidence = ended.evidence();
        if evidence.hold().is_none() {
            evidence = started.evidence();
            evidence.summary = RESULT_LOST.to_owned();
        }
        Ok((evidence, Some(RESULT_NOT_SAVED.to_owned())))
    }

    fn keep(&self, record: &Record) -> Option<()> {
        let bytes = serde_json::to_vec(record).ok()?;
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.folder)
            .ok()?;
        store(&path(&self.folder, &record.identity)?, &bytes).ok()
    }

    /// The one command line. Nothing of the project, the task or the change is part of it.
    fn command(&self, identity: &Identity) -> Result<Command, String> {
        let program = program(&self.host).ok_or(MISSING)?;
        let checkout = self.host.checkout(Some(&identity.repo)).ok_or(NOT_HERE)?;
        let real = checkout.canonicalize().map_err(|_| NOT_HERE)?;
        if excluded(&identity.repo) || refused(&checkout) || refused(&real) {
            return Err(REFUSED.into());
        }
        let mut command = Command::new(&program.bun);
        command
            .args(["--no-install", "--no-env-file"])
            .arg(&program.entry)
            .args(["test-proposal", "--home"])
            .arg(&self.host.home)
            // Bun reads settings from its working folder, so that must be the private one.
            .current_dir(&self.host.home)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Output of a project's tests can hold secrets. Studio neither shows nor keeps it.
            .stderr(Stdio::null())
            .process_group(0);
        // Only what a program needs to start. No token, key or account variable reaches it.
        for name in ["PATH", "HOME", "TMPDIR", "LANG"] {
            if let Some(value) = env::var_os(name) {
                command.env(name, value);
            }
        }
        Ok(command)
    }
}

fn program(host: &Host) -> Option<&Program> {
    host.program
        .as_ref()
        .filter(|p| p.bun.is_absolute() && p.entry.is_absolute() && host.home.is_absolute())
}

/// The name of the person's own home folder says nothing about a project in it.
fn refused(checkout: &Path) -> bool {
    let home = env::home_dir();
    let inside = home.and_then(|home| checkout.strip_prefix(home).ok().map(Path::to_owned));
    excluded(&inside.as_deref().unwrap_or(checkout).to_string_lossy())
}

/// The one line that the helper reads.
fn request(identity: &Identity) -> Option<Vec<u8>> {
    let mut line = serde_json::to_vec(identity).ok()?;
    line.push(b'\n');
    Some(line)
}

fn path(folder: &Path, identity: &Identity) -> Option<PathBuf> {
    let bytes = serde_json::to_vec(identity).ok()?;
    let name: String = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Some(folder.join(format!("{name}.json")))
}

/// Only a missing file means that nothing is known. Anything else that is not a valid record of
/// exactly this identity holds the branch, because it could hide a failure.
fn read(folder: &Path, identity: &Identity) -> Option<Evidence> {
    let path = path(folder, identity)?;
    let info = fs::symlink_metadata(&path);
    if info
        .as_ref()
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        return None;
    }
    let plain = info.is_ok_and(|info| info.is_file() && info.len() <= MAX_RECORD);
    let record = plain
        .then(|| {
            let mut bytes = Vec::new();
            File::open(&path)
                .ok()?
                .take(MAX_RECORD)
                .read_to_end(&mut bytes)
                .ok()?;
            serde_json::from_slice::<Record>(&bytes).ok()
        })
        .flatten()
        .filter(|record| record.valid(identity));
    Some(record.map_or_else(
        || Evidence {
            identity: identity.clone(),
            state: State::Unreadable,
            summary: "Studio cannot read the saved result.".into(),
            unresolved: false,
        },
        Record::evidence,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    repo: String,
    task: String,
    revision: u64,
    base: String,
    candidate: String,
    tree: String,
    status: String,
    summary: String,
}

/// Accepts one line about exactly this identity. Everything else is no answer, and no answer never
/// passes. A failure stays one even if its words cannot be shown.
fn decode(bytes: &[u8], identity: &Identity) -> Option<(Outcome, String)> {
    let line = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    // Serde also reads a struct from an array, so the first byte matters.
    if line.len() > MAX_REPLY || !line.starts_with(b"{") || line.contains(&b'\n') {
        return None;
    }
    let reply: Reply = serde_json::from_slice(line).ok()?;
    let named = Identity {
        repo: reply.repo,
        task: reply.task,
        revision: reply.revision,
        base: reply.base,
        candidate: reply.candidate,
        tree: reply.tree,
    };
    if named != *identity {
        return None;
    }
    let summary = safe_summary(&reply.summary);
    match reply.status.as_str() {
        "passed" => Some((Outcome::Passed, summary?)),
        "failed" => {
            let summary = summary.unwrap_or_else(|| "The tests failed.".into());
            Some((Outcome::Failed, summary))
        }
        "unavailable" => Some((Outcome::Unavailable, summary?)),
        _ => None,
    }
}

enum End {
    Stopped,
    TimedOut,
    Broken,
}

/// Gives the line to a new process and returns what it printed, if it ended well and in time.
fn ask(
    mut command: Command,
    line: &[u8],
    patience: Patience,
    stop: &AtomicBool,
) -> Result<Vec<u8>, End> {
    if stop.load(Ordering::SeqCst) {
        return Err(End::Stopped);
    }
    let end = Instant::now() + patience.run;
    let mut child = command.spawn().map_err(|_| End::Broken)?;
    // The line fits in an empty pipe, so this never waits. The input closes right after it.
    let given = child
        .stdin
        .take()
        .is_some_and(|mut input| input.write_all(line).is_ok());
    let (send, output) = mpsc::sync_channel(1);
    let reading = child.stdout.take().is_some_and(|stdout| {
        thread::Builder::new()
            .name("studio-proposal-reply".into())
            .spawn(move || {
                let mut bytes = Vec::new();
                // Two more bytes than an answer and the end of its line show that it is too long.
                let read = stdout.take(MAX_REPLY as u64 + 2).read_to_end(&mut bytes);
                // Otherwise the dropped sender ends the wait at once.
                if read.is_ok() {
                    let _ = send.send(bytes);
                }
            })
            .is_ok()
    });
    let answer = if given && reading {
        wait(&mut child, &output, end, stop)
    } else {
        Err(End::Broken)
    };
    match answer {
        Ok((status, bytes)) if status.success() => Ok(bytes),
        Ok(_) => Err(End::Broken),
        Err(why) => {
            finish(&mut child, &output, patience.grace);
            Err(why)
        }
    }
}

/// Bounds the output and the exit. A process can close its output and keep running. An error means
/// that it was not collected yet.
fn wait(
    child: &mut Child,
    output: &Receiver<Vec<u8>>,
    end: Instant,
    stop: &AtomicBool,
) -> Result<(ExitStatus, Vec<u8>), End> {
    let mut bytes: Option<Vec<u8>> = None;
    loop {
        if stop.load(Ordering::SeqCst) {
            return Err(End::Stopped);
        }
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(End::TimedOut);
        }
        if bytes.is_none() {
            match output.recv_timeout(left.min(POLL)) {
                Ok(read) => bytes = Some(read),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(End::Broken),
            }
            continue;
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok((status, bytes.unwrap_or_default())),
            Ok(None) => thread::sleep(left.min(POLL)),
            Err(_) => return Err(End::Broken),
        }
    }
}

/// Lets the helper end its own processes, then ends whatever is left of its group. The helper is not
/// collected before the last signal, so its id still names its own group.
fn finish(child: &mut Child, output: &Receiver<Vec<u8>>, grace: Duration) {
    signal(child, "-TERM");
    // The output closes when the helper is gone.
    let _ = output.recv_timeout(grace);
    signal(child, "-KILL");
    let _ = child.kill();
    let _ = child.wait();
}

/// The standard library signals one process only, so `kill` signals the group.
fn signal(child: &Child, name: &str) {
    let _ = Command::new("/bin/kill")
        .args([name, "--", &format!("-{}", child.id())])
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(test)]
#[path = "proposal_tests.rs"]
mod tests;
