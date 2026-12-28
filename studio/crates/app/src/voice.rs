//! Runs the `StudioDictation` helper, one process for each action.
//!
//! The helper owns the microphone and recognizes speech on this Mac only. `mac/README.md` defines its
//! protocol. This side trusts nothing it says: every line is checked, every wait has a deadline of its
//! own, and words count as final only after the process has ended and released the microphone.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use studio_ui::{Microphone, Speech};

const MAX_LINE: u64 = 64 * 1024;
const MAX_WORDS: usize = 8 * 1024;

/// Each limit is a little longer than the helper's own, so the helper normally ends first.
#[derive(Clone, Copy)]
pub struct Limits {
    pub probe: Duration,
    pub allow: Duration,
    pub listen: Duration,
    /// From the release to the final words.
    pub finish: Duration,
    /// From the last event to the end of the process.
    pub exit: Duration,
}

impl Limits {
    pub const HELPER: Self = Self {
        probe: Duration::from_secs(8),
        allow: Duration::from_secs(125),
        listen: Duration::from_secs(56),
        finish: Duration::from_secs(7),
        exit: Duration::from_secs(1),
    };
}

/// What an action found. It runs on that action's thread.
pub enum Report {
    Microphone(Microphone),
    Speech { id: u64, event: Speech },
}

pub struct Voice {
    helper: Option<PathBuf>,
    limits: Limits,
    report: Arc<dyn Fn(Report) + Send + Sync>,
    microphone: Microphone,
    listening: Option<(u64, Sender<Input>)>,
}

enum Input {
    Line(Vec<u8>),
    /// The helper closed its output.
    End,
    Release,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
// Serde ignores extra fields of a variant without braces, so every variant has them.
enum Said {
    Available {},
    Ready {},
    Listening {},
    Partial { text: String },
    Ending {},
    Final { text: String },
    Unavailable { reason: Reason },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Reason {
    Unsupported,
    Microphone,
    Recognition,
    Device,
    Cancelled,
    Timeout,
    Silence,
    Oversized,
    Failed,
}

impl Reason {
    fn sentence(self) -> &'static str {
        match self {
            Self::Unsupported => "This Mac cannot recognize your language on the device.",
            Self::Microphone => {
                "Allow the microphone in System Settings, under Privacy & Security."
            }
            Self::Recognition => {
                "Allow speech recognition in System Settings, under Privacy & Security."
            }
            Self::Device => "The microphone changed or could not start. Try again.",
            Self::Cancelled => "Dictation was cancelled.",
            Self::Timeout => "Dictation took too long. Speak for less than 50 seconds.",
            Self::Silence => "No speech was heard.",
            Self::Oversized => "That was too much text for one dictation.",
            Self::Failed => "Dictation ended early. Try again.",
        }
    }
}

impl Voice {
    /// Without a helper, dictation is unavailable and typing still works.
    pub fn new(
        helper: Option<PathBuf>,
        limits: Limits,
        report: Arc<dyn Fn(Report) + Send + Sync>,
    ) -> Self {
        let microphone = Microphone::Unavailable(match helper {
            Some(_) => "Checking dictation on this Mac.".into(),
            None => "This build has no dictation helper.".into(),
        });
        Self {
            helper,
            limits,
            report,
            microphone,
            listening: None,
        }
    }

    pub fn microphone(&self) -> Microphone {
        self.microphone.clone()
    }

    /// Takes what an action found. `None` means that it came too late to matter.
    pub fn accept(&mut self, report: Report) -> Option<Option<(u64, Speech)>> {
        match report {
            Report::Microphone(state) => {
                self.microphone = state;
                Some(None)
            }
            Report::Speech { id, event } => {
                self.listening
                    .as_ref()
                    .filter(|(current, _)| *current == id)?;
                if matches!(event, Speech::Final(_) | Speech::Failed(_)) {
                    self.listening = None;
                }
                Some(Some((id, event)))
            }
        }
    }

    /// Asks what this Mac supports. It never prompts and never opens the microphone.
    pub fn probe(&self) {
        self.ask("probe", self.limits.probe);
    }

    /// Lets macOS ask the person. It never records.
    pub fn allow(&mut self) -> Result<(), String> {
        match &self.microphone {
            Microphone::NeedsPermission => {
                self.microphone = Microphone::Requesting;
                self.ask("allow", self.limits.allow);
                Ok(())
            }
            Microphone::Denied(reason) | Microphone::Unavailable(reason) => Err(reason.clone()),
            Microphone::Requesting | Microphone::Ready => Ok(()),
        }
    }

    fn ask(&self, verb: &'static str, limit: Duration) {
        let Some(helper) = self.helper.clone() else {
            return;
        };
        let (limits, report) = (self.limits, Arc::clone(&self.report));
        thread::spawn(move || {
            report(Report::Microphone(permission(
                &helper,
                verb,
                limit,
                limits.exit,
            )))
        });
    }

    /// Opens the microphone. The page calls this only for a deliberate press.
    pub fn listen(&mut self, id: u64) -> Result<(), String> {
        if self.listening.is_some() {
            return Err("Dictation is still ending. Try again in a moment.".into());
        }
        let Some(helper) = self
            .helper
            .clone()
            .filter(|_| self.microphone == Microphone::Ready)
        else {
            return Err("Dictation is not available right now.".into());
        };
        let (sender, inputs) = mpsc::channel();
        self.listening = Some((id, sender.clone()));
        let (limits, report) = (self.limits, Arc::clone(&self.report));
        thread::spawn(move || {
            let tell = |event| report(Report::Speech { id, event });
            tell(
                record(&helper, limits, sender, &inputs, &tell)
                    .map_or_else(Speech::Failed, Speech::Final),
            );
        });
        Ok(())
    }

    /// Ends a recording and discards its words, because nobody is left to read them.
    pub fn close(&mut self) {
        if let Some((_, sender)) = self.listening.take() {
            let _ = sender.send(Input::End);
        }
    }

    /// Ends the recording and keeps its words. Repeating it changes nothing.
    pub fn stop(&mut self, id: u64) {
        if let Some((current, sender)) = &self.listening
            && *current == id
        {
            let _ = sender.send(Input::Release);
        }
    }
}

/// The helper also ends when its input closes, so dropping this ends every action.
struct Action {
    child: Child,
}

impl Action {
    fn start(helper: &Path, verb: &str, sender: Sender<Input>) -> Option<Self> {
        let mut child = Command::new(helper)
            .arg(verb)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut output = BufReader::new(child.stdout.take()?);
        thread::spawn(move || {
            loop {
                let mut line = Vec::new();
                let count = output
                    .by_ref()
                    .take(MAX_LINE + 1)
                    .read_until(b'\n', &mut line);
                let input = if count.is_ok_and(|count| count > 0) {
                    Input::Line(line)
                } else {
                    Input::End
                };
                let ended = matches!(input, Input::End);
                if sender.send(input).is_err() || ended {
                    return;
                }
            }
        });
        Some(Self { child })
    }

    /// Whether the process ended by itself, in time and without an error.
    fn ended_well(&mut self, limit: Duration) -> bool {
        let end = Instant::now() + limit;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) if Instant::now() < end => thread::sleep(Duration::from_millis(5)),
                _ => return false,
            }
        }
    }
}

impl Drop for Action {
    fn drop(&mut self) {
        // Neither call does anything to a process that has already been collected.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn parse(line: &[u8]) -> Option<Said> {
    let line = line
        .strip_suffix(b"\n")
        .filter(|line| (line.len() as u64) < MAX_LINE)?;
    let said: Said = serde_json::from_slice(line).ok()?;
    let fits = match &said {
        Said::Partial { text } | Said::Final { text } => {
            !text.trim().is_empty() && text.len() <= MAX_WORDS
        }
        _ => true,
    };
    fits.then_some(said)
}

fn permission(helper: &Path, verb: &str, limit: Duration, exit: Duration) -> Microphone {
    let broken =
        || Microphone::Unavailable("The dictation helper did not answer correctly.".into());
    let (sender, inputs) = mpsc::channel();
    let Some(mut action) = Action::start(helper, verb, sender) else {
        return broken();
    };
    let said = match inputs.recv_timeout(limit) {
        Ok(Input::Line(line)) => parse(&line),
        _ => None,
    };
    if !action.ended_well(exit) {
        return broken();
    }
    match said {
        Some(Said::Ready {}) => Microphone::Ready,
        Some(Said::Available {}) if verb == "probe" => Microphone::NeedsPermission,
        Some(Said::Unavailable {
            reason: reason @ (Reason::Microphone | Reason::Recognition),
        }) => Microphone::Denied(reason.sentence().into()),
        Some(Said::Unavailable {
            reason: Reason::Timeout | Reason::Cancelled,
        }) if verb == "allow" => Microphone::NeedsPermission,
        Some(Said::Unavailable { reason }) => Microphone::Unavailable(reason.sentence().into()),
        _ => broken(),
    }
}

/// Follows one recording to its end and returns the final words.
fn record(
    helper: &Path,
    limits: Limits,
    sender: Sender<Input>,
    inputs: &mpsc::Receiver<Input>,
    tell: &dyn Fn(Speech),
) -> Result<String, String> {
    let failed = || Reason::Failed.sentence().to_owned();
    let mut action = Action::start(helper, "listen", sender).ok_or_else(failed)?;
    let mut end = Instant::now() + limits.listen;
    let (mut released, mut capturing) = (false, false);
    loop {
        let input = match inputs.recv_timeout(end.saturating_duration_since(Instant::now())) {
            Ok(input) => input,
            Err(RecvTimeoutError::Timeout) => return Err(Reason::Timeout.sentence().into()),
            Err(RecvTimeoutError::Disconnected) => return Err(failed()),
        };
        match input {
            Input::Release if released => {}
            Input::Release => {
                released = true;
                end = end.min(Instant::now() + limits.finish);
                // The input stays open, because closing it would discard the words.
                let sent = action
                    .child
                    .stdin
                    .as_mut()
                    .is_some_and(|input| input.write_all(b"s").is_ok());
                if !sent {
                    // The helper may have ended on its own just now. Its last line still counts.
                    end = end.min(Instant::now() + limits.exit);
                }
            }
            Input::End => return Err(failed()),
            Input::Line(line) => match parse(&line).ok_or_else(failed)? {
                Said::Listening {} if !capturing => {
                    capturing = true;
                    tell(Speech::Listening);
                }
                Said::Partial { text } if capturing => tell(Speech::Partial(text)),
                Said::Ending {} if capturing => {}
                Said::Final { text } if capturing => {
                    return if action.ended_well(limits.exit) {
                        Ok(text)
                    } else {
                        Err(failed())
                    };
                }
                Said::Unavailable { reason } => return Err(reason.sentence().into()),
                _ => return Err(failed()),
            },
        }
    }
}

#[cfg(test)]
#[path = "voice_tests.rs"]
mod tests;
