//! The runner of declared flows as a child of this app, joined by JSON lines on its standard streams.

use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use async_channel::Sender;

use super::Inbound;
use super::disk::private_dir;
use crate::host::Host;
use crate::live::Message;

const MAX_LINE: u64 = 2 * 1024 * 1024;
/// A first start also builds the engine's store. A runner that says nothing for this long never will.
const READY: Duration = Duration::from_secs(60);
/// How long a runner may take to end by itself when the app closes its input.
const END: Duration = Duration::from_secs(1);
/// Settings of Bun for this process alone. Its just-in-time compiler is off, because with it the
/// runner needs more memory than its target allows. `protocol/SURFACES.md` has the target, the
/// measurement and the price. `host/acceptance/surfaces-memory.ts` measures with the same settings,
/// and a test compares the two lists.
const SETTINGS: [(&str, &str); 1] = [("BUN_JSC_useJIT", "false")];

/// Starts a runner. Tests put a stand-in here, so the rest of the app cannot tell them apart.
pub(super) type Launch = Box<dyn Fn(&Host, u64, &Sender<Message>) -> Result<Runner, String>>;

pub(super) struct Runner {
    /// A stand-in has no process.
    pub child: Option<Child>,
    pub writer: mpsc::Sender<String>,
    /// Held until the runner says that it is ready. Dropping it ends the wait.
    pub waits: Option<mpsc::Sender<()>>,
}

impl Runner {
    /// Queues one line. An error says that the runner never gets it.
    pub fn write(&self, line: String) -> Result<(), String> {
        self.writer
            .send(line)
            .map_err(|_| "The layout runner stopped.".into())
    }

    /// Closes the runner's input after the lines already queued and gives it a second to end on
    /// its own. It stores nothing for a question that is still open. Whatever is left is killed when
    /// the runner drops.
    pub fn finish(mut self) {
        self.writer = mpsc::channel::<String>().0;
        let Some(child) = &mut self.child else {
            return;
        };
        let until = Instant::now() + END;
        while Instant::now() < until {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Starts the host's runner with a scrubbed environment. Its lines, its end and its silence arrive as
/// messages that carry `generation`.
pub(super) fn start(
    host: &Host,
    generation: u64,
    inbox: &Sender<Message>,
) -> Result<Runner, String> {
    let Some(program) = &host.program else {
        return Err("Flows need the Studio host program, which this app cannot find.".into());
    };
    let logs = host.home.join("logs");
    private_dir(&logs).map_err(|_| "The layout runner cannot start.")?;
    // The first runner of this window starts a new log, and a restart adds to it, so the reason of
    // the crash before it stays readable.
    let mut options = OpenOptions::new();
    options.create(true).mode(0o600);
    if generation == 1 {
        options.write(true).truncate(true);
    } else {
        options.append(true);
    }
    let errors = options
        .open(logs.join("surfaces-error.log"))
        .map_err(|_| "The layout runner cannot start.")?;
    let mut command = Command::new(&program.bun);
    // The private folder is the working folder, and no `.env` file there or anywhere is read.
    command
        .arg("--no-install")
        .arg("--no-env-file")
        .arg(&program.entry)
        .args(["surfaces", "--home"])
        .arg(&host.home)
        .current_dir(&host.home)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(errors);
    // Only what a program needs to start. No token, key or account variable reaches it.
    for name in ["PATH", "HOME", "TMPDIR", "LANG"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    command.envs(SETTINGS);
    let failed = "The layout runner could not start.";
    let (writer, lines) = mpsc::channel::<String>();
    let (waits, waited) = mpsc::channel::<()>();
    let mut runner = Runner {
        child: Some(command.spawn().map_err(|_| failed)?),
        writer,
        waits: Some(waits),
    };
    // From here on a failure drops the runner, which ends the process.
    let child = runner.child.as_mut().ok_or(failed)?;
    let stdout = child.stdout.take().ok_or(failed)?;
    let stdin = child.stdin.take().ok_or(failed)?;
    let told = inbox.clone();
    thread::Builder::new()
        .name("studio-surface-runner".into())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match reader.by_ref().take(MAX_LINE).read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let message = Message::Surface(Inbound::Line { generation, line });
                        if told.try_send(message).is_err() {
                            return;
                        }
                    }
                }
            }
            let _ = told.try_send(Message::Surface(Inbound::Ended { generation }));
        })
        .map_err(|_| failed)?;
    thread::Builder::new()
        .name("studio-surface-writer".into())
        .spawn(move || write_lines(stdin, &lines))
        .map_err(|_| failed)?;
    let silent = inbox.clone();
    thread::Builder::new()
        .name("studio-surface-ready".into())
        .spawn(move || {
            if waited.recv_timeout(READY) == Err(mpsc::RecvTimeoutError::Timeout) {
                let _ = silent.try_send(Message::Surface(Inbound::Silent { generation }));
            }
        })
        .map_err(|_| failed)?;
    Ok(runner)
}

fn write_lines(mut stdin: ChildStdin, lines: &mpsc::Receiver<String>) {
    while let Ok(line) = lines.recv() {
        if stdin.write_all(line.as_bytes()).is_err()
            || stdin.write_all(b"\n").is_err()
            || stdin.flush().is_err()
        {
            return;
        }
    }
}
