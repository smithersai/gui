//! Reads one short status summary aloud with the speech program of macOS, one process each time.
//!
//! It asks no provider, and it reads nothing until a person asks. The text goes through a private
//! pipe, so this app puts it in no argument, file or log. A process gets its text only after
//! [`ReadAloud`] can kill it, so nothing starts to speak once [`ReadAloud::silence`] has returned.

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

const SAY: &str = "/usr/bin/say";
/// About a minute of speech. It also fits in an empty pipe, so writing it never waits.
const MAX_TEXT: usize = 1000;
/// Ends a program that hangs, and a text that takes far longer than a summary should.
pub const LIMIT: Duration = Duration::from_secs(120);
/// How late the end of a reading may be noticed. A stop is noticed at once.
const POLL: Duration = Duration::from_millis(25);

const UNAVAILABLE: &str = "This computer cannot read aloud.";
const FAILED: &str = "Reading aloud ended early. Try again.";
const TOO_LONG: &str = "Reading aloud took too long and was stopped.";

/// Runs on the thread of the reading, after its process is gone.
type Report = Arc<dyn Fn(u64, Result<(), String>) + Send + Sync>;

/// The program that ships with macOS. No setting, variable or search path can name another one.
pub fn system() -> Option<PathBuf> {
    let say = Path::new(SAY);
    (cfg!(target_os = "macos") && say.is_file()).then(|| say.to_owned())
}

pub struct ReadAloud {
    program: Option<PathBuf>,
    limit: Duration,
    report: Report,
    /// The newest reading, until its report is accepted.
    current: Option<(u64, Arc<Turn>)>,
}

impl ReadAloud {
    /// Without a program, reading aloud is unavailable.
    pub fn new(program: Option<PathBuf>, limit: Duration, report: Report) -> Self {
        Self {
            program,
            limit,
            report,
            current: None,
        }
    }

    pub fn available(&self) -> bool {
        self.program.is_some()
    }

    /// Stops the current reading and uses this program from now on. `None` ends reading for good.
    pub fn set_program(&mut self, program: Option<PathBuf>) {
        self.silence();
        self.program = program;
    }

    /// Replaces the current reading. After an error nothing is being read.
    ///
    /// Every accepted reading is reported once. A reading that was stopped on purpose is no error.
    pub fn speak(&mut self, id: u64, text: &str) -> Result<(), String> {
        self.silence();
        let program = self.program.clone().ok_or(UNAVAILABLE)?;
        if self.is_current(id) {
            return Err("The last reading is still ending. Try again in a moment.".into());
        }
        let text = checked(text)?.to_owned();
        let turn = Arc::new(Turn::default());
        let reading = Arc::clone(&turn);
        let (limit, report) = (self.limit, Arc::clone(&self.report));
        thread::Builder::new()
            .name("studio-aloud".into())
            .spawn(move || report(id, read(&program, &text, limit, &reading)))
            .map_err(|_| FAILED)?;
        self.current = Some((id, turn));
        Ok(())
    }

    /// Kills the process before it returns, and never waits for it. Repeating it changes nothing.
    pub fn silence(&self) {
        if let Some((_, turn)) = &self.current {
            turn.stop();
        }
    }

    /// Takes the report of a reading. One that was replaced earlier changes nothing here.
    pub fn accept(&mut self, id: u64) {
        if self.is_current(id) {
            self.current = None;
        }
    }

    fn is_current(&self, id: u64) -> bool {
        self.current.as_ref().is_some_and(|(last, _)| *last == id)
    }
}

impl Drop for ReadAloud {
    fn drop(&mut self) {
        self.silence();
    }
}

/// The text exactly as it came, if it is short, visible and free of commands for the voice.
fn checked(text: &str) -> Result<&str, &'static str> {
    if text.len() > MAX_TEXT {
        return Err("That is too long to read aloud.");
    }
    if text.trim().is_empty() {
        return Err("There is nothing to read aloud.");
    }
    // macOS obeys commands such as [[rate 500]] inside the text that it speaks.
    if text.contains("[[") || text.contains("]]") || text.chars().any(hidden) {
        return Err("That text cannot be read aloud.");
    }
    Ok(text)
}

/// Whether the page would not show this character, or would show the others in another order.
fn hidden(c: char) -> bool {
    match c {
        '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{FEFF}' => true,
        '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{E0000}'..='\u{E007F}' => true,
        _ => c.is_control(),
    }
}

/// One reading, shared by the page's thread and its own.
#[derive(Default)]
struct Turn {
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    stopped: bool,
    child: Option<Child>,
}

impl State {
    fn kill(&mut self) {
        if let Some(child) = &mut self.child {
            // This does nothing to a process that has already been collected.
            let _ = child.kill();
        }
    }
}

impl Turn {
    /// Nobody holds this lock while waiting for a process, so the page never waits here either.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn stop(&self) {
        let mut state = self.lock();
        state.stopped = true;
        state.kill();
        self.changed.notify_all();
    }

    /// Gives the text to a new process and follows it to its end.
    fn follow(&self, mut child: Child, text: &str, limit: Duration) -> Result<(), String> {
        let input = child.stdin.take();
        let _collect = Collect(self);
        let stopped = {
            let mut state = self.lock();
            state.child = Some(child);
            state.stopped
        };
        // It was stopped while it started. It has no text yet, so it ends in silence.
        if stopped {
            return Ok(());
        }
        // The input closes right after the text, which tells the program that the text is complete.
        let given = input.is_some_and(|mut input| input.write_all(text.as_bytes()).is_ok());
        self.outcome(given, limit)
    }

    fn outcome(&self, given: bool, limit: Duration) -> Result<(), String> {
        let end = Instant::now() + limit;
        let mut state = self.lock();
        loop {
            if state.stopped {
                return Ok(());
            }
            match state.child.as_mut().map(Child::try_wait) {
                Some(Ok(None)) if given => {}
                Some(Ok(Some(status))) if given && status.success() => return Ok(()),
                _ => return Err(FAILED.into()),
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(TOO_LONG.into());
            }
            state = self
                .changed
                .wait_timeout(state, left.min(POLL))
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }
}

/// Ends and collects the process however its reading ends.
struct Collect<'a>(&'a Turn);

impl Drop for Collect<'_> {
    fn drop(&mut self) {
        let child = {
            let mut state = self.0.lock();
            state.kill();
            state.child.take()
        };
        if let Some(mut child) = child {
            let _ = child.wait();
        }
    }
}

/// `-f -` reads the text from the input, so no text can be taken for an option.
fn start(program: &Path) -> io::Result<Child> {
    Command::new(program)
        .args(["-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

fn read(program: &Path, text: &str, limit: Duration, turn: &Turn) -> Result<(), String> {
    if turn.lock().stopped {
        return Ok(());
    }
    let child = start(program).map_err(|_| FAILED)?;
    turn.follow(child, text, limit)
}

#[cfg(test)]
#[path = "read_aloud_tests.rs"]
mod tests;
