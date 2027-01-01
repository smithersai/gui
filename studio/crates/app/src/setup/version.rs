//! Asks one installed Codex which release it is.
//!
//! The host accepts a single release and refuses any other one before every attempt, so setup asks the
//! same question first. The program gets one word and an empty folder in place of a profile. It gets no
//! variable of this app, so it finds no login to use.
//!
//! Only `check_codex` of the module above calls this, after the program passed the rules for every client.

use std::env;
use std::fs::{self, DirBuilder};
use std::io::Read;
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{self, Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use super::limits::quoted;
use super::{Problem, is_repository};

/// The only release that the host accepts. `host/src/codex.ts` names the same one.
pub const CODEX_VERSION: &str = "0.169.1";

/// As long as the host waits. The first start of a large program can take a while on a Mac.
const PATIENCE: Duration = Duration::from_secs(30);
const MAX_ANSWER: u64 = 4096;
/// The host starts clients with the same one.
const CLEAN_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Release {
    Supported,
    /// Another release, by the number that it printed.
    Other(String),
    /// It did not start, did not end in time or printed something else.
    Unknown,
}

pub(super) fn ask(program: &Path) -> Release {
    ask_within(program, PATIENCE)
}

pub(super) fn ask_within(program: &Path, patience: Duration) -> Release {
    Scratch::new()
        .and_then(|scratch| answer(program, &scratch.0, patience))
        .map_or(Release::Unknown, |out| read(&out))
}

pub(super) fn missing() -> Problem {
    install(Problem::from(
        "No native Codex program was found on this computer.",
    ))
}

pub(super) fn other(found: &str) -> Problem {
    install(Problem::from(format!(
        "This computer has Codex CLI {found}. Studio works only with {CODEX_VERSION}, because it knows how to check the answers of that release alone."
    )))
}

pub(super) fn unknown(program: &Path) -> Problem {
    Problem::from("Codex did not tell its version, so setup cannot confirm it.")
        .step("Run the command below in Terminal. macOS may ask you to allow the program first.")
        .step(format!(
            "It should print codex-cli {CODEX_VERSION}. Then choose Check again."
        ))
        .step("Astra is optional. You can also continue with Claude Code alone.")
        .run(format!("{} --version", quoted(program)))
}

/// Setup never downloads a program, so the steps say what to get and where it has to be.
fn install(problem: Problem) -> Problem {
    problem
        .step(format!(
            "Get the native {CODEX_VERSION} program from the official releases of openai/codex on GitHub. An npm install starts through a script, which Studio refuses."
        ))
        .step("Save it as ~/.local/bin/codex, as a file that only you can change. Setup looks there first, then in /opt/homebrew/bin, /usr/local/bin and /usr/bin. Your shell may then start this release for codex as well.")
        .step("Choose Check again. Astra is optional, so you can also continue with Claude Code alone.")
}

/// A new empty folder that only this person can open. It goes away with everything in it.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Option<Self> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let parent = env::temp_dir().canonicalize().ok()?;
        // A client may take settings from a project around its folder. The host refuses that too.
        if parent.ancestors().any(is_repository) {
            return None;
        }
        // A name that is taken is never reused, whoever made it.
        (0..8).find_map(|_| {
            let number = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = parent.join(format!("studio-version-{}-{number}", process::id()));
            DirBuilder::new().mode(0o700).create(&path).ok()?;
            Some(Self(path))
        })
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn answer(program: &Path, folder: &Path, patience: Duration) -> Option<Vec<u8>> {
    let end = Instant::now() + patience;
    let mut child = Command::new(program)
        .arg("--version")
        .current_dir(folder)
        .env_clear()
        .env("PATH", CLEAN_PATH)
        .envs(["HOME", "TMPDIR", "CODEX_HOME"].map(|name| (name, folder)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .ok()?;
    let Some((exit, out)) = collect(&mut child, end) else {
        stop(&mut child);
        return None;
    };
    exit.success().then_some(out)
}

/// Bounds the output and the exit. A program can close its output and keep running.
fn collect(child: &mut Child, end: Instant) -> Option<(ExitStatus, Vec<u8>)> {
    let stdout = child.stdout.take()?;
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut out = Vec::new();
        let read = stdout.take(MAX_ANSWER + 1).read_to_end(&mut out);
        // Otherwise the dropped sender ends the wait at once.
        if read.is_ok_and(|size| size as u64 <= MAX_ANSWER) {
            let _ = send.send(out);
        }
    });
    let left = || end.saturating_duration_since(Instant::now());
    let out = receive.recv_timeout(left()).ok()?;
    while !left().is_zero() {
        if let Some(exit) = child.try_wait().ok()? {
            return Some((exit, out));
        }
        thread::sleep(left().min(Duration::from_millis(10)));
    }
    None
}

/// Ends the program and whatever it started. The standard library signals one process only, so `kill`
/// signals the group. The program is not collected before, so its id still names its own group.
fn stop(child: &mut Child) {
    let _ = Command::new("/bin/kill")
        .args(["-KILL", "--", &format!("-{}", child.id())])
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

/// The host compares the whole line, so setup does too.
fn read(out: &[u8]) -> Release {
    let text = std::str::from_utf8(out).unwrap_or_default().trim();
    match text.strip_prefix("codex-cli ") {
        Some(CODEX_VERSION) => Release::Supported,
        Some(number) if is_number(number) => Release::Other(number.to_owned()),
        _ => Release::Unknown,
    }
}

/// Only a short number is repeated to the person, never other output.
fn is_number(text: &str) -> bool {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b".-+".contains(&byte);
    text.len() <= 40
        && text.starts_with(|first: char| first.is_ascii_digit())
        && text.bytes().all(plain)
}

#[cfg(test)]
#[path = "version_tests.rs"]
mod tests;
