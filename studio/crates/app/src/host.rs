//! Finds the host on this computer, or starts it as a process of its own.

use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde::Deserialize;
use studio_wire::Token;

/// A first start also builds the browser page and opens the journal.
const START: Duration = Duration::from_secs(20);
const MAX_FILE: u64 = 64 * 1024;

#[derive(Clone)]
pub struct Host {
    /// The private folder that holds the settings and all work.
    pub home: PathBuf,
    /// Without a program this app only joins a host that already runs.
    pub program: Option<Program>,
}

#[derive(Clone)]
pub struct Program {
    pub bun: PathBuf,
    /// The host's `main.ts` in a checkout, and its `main.js` in an app bundle.
    pub entry: PathBuf,
}

#[derive(Deserialize)]
struct Session {
    socket: PathBuf,
}

#[derive(Deserialize)]
struct Identity {
    native: String,
}

#[derive(Deserialize)]
struct Settings {
    repositories: Vec<Checkout>,
}

#[derive(Deserialize)]
struct Checkout {
    id: String,
    path: PathBuf,
}

impl Host {
    /// Resolve only locally configured IDs, never a path supplied by a task or a peer.
    pub(crate) fn checkout(&self, repo: Option<&str>) -> Option<PathBuf> {
        let Some(id) = repo else {
            return env::home_dir();
        };
        let file = self.home.join("settings.json");
        if !file.symlink_metadata().ok()?.is_file() {
            return None;
        }
        let settings: Settings = read(&file)?;
        let mut matches = settings.repositories.into_iter().filter(|r| r.id == id);
        let path = matches.next()?.path;
        (matches.next().is_none() && path.is_absolute() && path.is_dir()).then_some(path)
    }

    /// Whether the last host ended without closing. A host that a person stops removes this file.
    pub fn crashed(&self) -> bool {
        self.home.join("run/session.json").exists()
    }

    /// The socket and the token of a running host. This blocks for as long as a start may take.
    ///
    /// An error is one sentence for the person.
    pub fn reach(&self) -> Result<(PathBuf, Token), String> {
        if let Some(found) = self.find() {
            return Ok(found);
        }
        let Some(program) = &self.program else {
            return Err("The Studio host is not running.".into());
        };
        if !self.home.join("settings.json").exists() {
            let home = if usual_home().as_ref() == Some(&self.home) {
                String::new()
            } else {
                format!(" --home {}", quoted(&self.home))
            };
            return Err(format!(
                "Choose a repository first. Run: {} {} init --repo PATH{home}",
                quoted(&program.bun),
                quoted(&program.entry)
            ));
        }
        let started = self.start(program);
        // Another app may have started the host at the same moment. Then its host is the one to use.
        self.find().ok_or_else(|| {
            started
                .err()
                .unwrap_or_else(|| "The Studio host ended right after its start.".into())
        })
    }

    fn find(&self) -> Option<(PathBuf, Token)> {
        let run = self.home.join("run");
        let Session { socket } = read(&run.join("session.json"))?;
        let Identity { native } = read(&run.join("identity.json"))?;
        // A dead host leaves its files behind. Only an answer proves that one listens.
        UnixStream::connect(&socket).ok()?;
        Some((socket, Token(native)))
    }

    fn start(&self, program: &Program) -> Result<(), String> {
        let problem = |_| "The Studio host could not be started.".to_owned();
        let logs = self.home.join("logs");
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&logs)
            .map_err(problem)?;
        let said = logs.join("host-error.log");
        let errors = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&said)
            .map_err(problem)?;
        let mut child = Command::new(&program.bun)
            .arg("--no-install")
            .arg(&program.entry)
            .args(["serve", "--home"])
            .arg(&self.home)
            // Bun reads settings from its working folder, so that must be the private one.
            .current_dir(&self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(errors)
            // Quitting this app, or Ctrl+C in its terminal, must not end the work.
            .process_group(0)
            .spawn()
            .map_err(problem)?;
        let ready = wait_until_ready(&mut child);
        if ready == Some(false) {
            let _ = child.kill();
        }
        // Collects the exit status later, so the process table keeps no trace of a stopped host.
        let ended = thread::Builder::new()
            .name("studio-host".into())
            .spawn(move || child.wait().is_ok());
        match ready {
            Some(true) => Ok(()),
            Some(false) => Err("The Studio host took too long to start.".into()),
            None => {
                let _ = ended.map(|thread| thread.join());
                Err(first_line(&said)
                    .unwrap_or_else(|| "The Studio host could not be started.".into()))
            }
        }
    }
}

/// `Some(false)` after the time limit and `None` when the host ended instead.
fn wait_until_ready(child: &mut Child) -> Option<bool> {
    let output = child.stdout.take()?;
    let (sender, line) = mpsc::channel();
    thread::spawn(move || {
        let mut text = String::new();
        let count = BufReader::new(output.take(MAX_FILE)).read_line(&mut text);
        let _ = sender.send(count.is_ok_and(|count| count > 0));
    });
    match line.recv_timeout(START) {
        Ok(true) => Some(true),
        Ok(false) | Err(mpsc::RecvTimeoutError::Disconnected) => None,
        Err(mpsc::RecvTimeoutError::Timeout) => Some(false),
    }
}

fn read<T: for<'a> Deserialize<'a>>(path: &Path) -> Option<T> {
    let mut text = String::new();
    File::open(path)
        .ok()?
        .take(MAX_FILE)
        .read_to_string(&mut text)
        .ok()?;
    serde_json::from_str(&text).ok()
}

/// The private folder that the app and the command line use when nobody names one.
pub fn usual_home() -> Option<PathBuf> {
    Some(env::home_dir()?.join("Library/Application Support/Smithers Studio"))
}

/// One word of a command that a person pastes into a shell.
fn quoted(path: &Path) -> String {
    let path = path.display().to_string();
    let plain = |c: char| c.is_ascii_alphanumeric() || "/._-@+".contains(c);
    if path.chars().all(plain) {
        return path;
    }
    format!("'{}'", path.replace('\'', r"'\''"))
}

/// The host explains a refused start in one sentence.
fn first_line(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let line = text.lines().next()?.trim();
    (!line.is_empty() && line.len() <= 400).then(|| line.to_owned())
}

#[cfg(test)]
#[path = "host_tests.rs"]
mod tests;
