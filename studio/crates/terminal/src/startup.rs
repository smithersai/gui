//! Finds the PATH that the person's own startup files set up, for the commands they approve.
//!
//! The shell that reads those files starts in `/` with a short list of variables, so neither a
//! file in a checkout nor a variable of Studio's own reaches it. Its answer is kept and used again
//! for later commands. It is only ever a list of folders. Which of them one command may use is
//! decided again at every start, against the checkout that the command runs in.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{ErrorKind, Read};
use std::os::fd::OwnedFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use crate::{Launch, avoids, ending};

pub(crate) type Variables = BTreeMap<String, String>;

/// How long the person's startup files may take to report PATH.
const PROBE: Duration = Duration::from_secs(10);
/// How long a silent probe waits before it looks for a cancel again.
const TICK: Duration = Duration::from_millis(10);
/// What the probe prints around PATH, so any words of the startup files are told apart.
const PATH_MARK: &str = "\u{1e}studio-path=";
const PATH_END: char = '\u{1e}';
/// The longest PATH that is used.
const PATH_MAX: usize = 64 * 1024;
/// The end of the output that is kept, with room for the longest PATH and its marks.
const TAIL: usize = 2 * PATH_MAX;
/// Startup files that print more than this never report PATH.
const NOISE: usize = 16 * 1024 * 1024;
/// Where the probe starts. Nobody but the system writes there, so a hook that looks for a file in
/// the current folder, such as direnv's, finds none.
const SAFE: &str = "/";
/// The PATH that the startup files begin with, as in an app that was opened from the Finder.
pub(crate) const SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

/// How long an answer is used before the files are read again even though none of them changed.
/// They can name other files, and a version manager can change its default without touching them.
const FRESH: Duration = Duration::from_secs(10 * 60);
/// The most answers that are kept. A person has one shell and one set of variables.
const KEEP: usize = 32;

/// The variables of Studio's own that an approved command and the startup files get, beside the
/// `LC_` ones. Everything else stays behind, such as a token, a key or an option that makes a
/// program load other code.
const KEPT: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "LANG",
    "LANGUAGE",
    "TZ",
    "SSH_AUTH_SOCK",
    "__CF_USER_TEXT_ENCODING",
    "ZDOTDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

/// What the system's own startup files are, in every shell that Studio asks. A folder counts as
/// changed when a file in it comes or goes.
const SYSTEM_FILES: &[&str] = &[
    "/etc/paths",
    "/etc/paths.d",
    "/etc/profile",
    "/etc/profile.d",
    "/etc/bashrc",
    "/etc/bash.bashrc",
    "/etc/zshenv",
    "/etc/zprofile",
    "/etc/zshrc",
    "/etc/zlogin",
    "/etc/zsh/zshenv",
    "/etc/zsh/zprofile",
    "/etc/zsh/zshrc",
    "/etc/zsh/zlogin",
];
const PERSONAL_FILES: &[&str] = &[
    ".zshenv",
    ".zprofile",
    ".zshrc",
    ".zlogin",
    ".bash_profile",
    ".bash_login",
    ".profile",
    ".bashrc",
];

/// What Studio says about the terminal to everything that runs in one.
pub(crate) fn terminal(folder: &Path) -> Variables {
    let folder = folder.to_string_lossy();
    [
        ("TERM", "xterm-256color"),
        ("COLORTERM", "truecolor"),
        ("TERM_PROGRAM", "Smithers Studio"),
        ("PWD", &*folder),
    ]
    .map(|(name, value)| (name.to_owned(), value.to_owned()))
    .into()
}

/// The whole environment of an approved command in `folder`: the kept ones of `inherited` and what
/// Studio says about the terminal. `extra` comes last, so it wins.
pub(crate) fn clean(
    inherited: impl Iterator<Item = (OsString, OsString)>,
    folder: &Path,
    extra: &[(&str, &str)],
) -> Variables {
    let mut env: Variables = inherited
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .filter(|(name, _)| KEPT.contains(&name.as_str()) || name.starts_with("LC_"))
        .collect();
    env.insert("PATH".into(), SYSTEM_PATH.into());
    env.extend(terminal(folder));
    env.extend(
        extra
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned())),
    );
    env
}

/// The shell and flags that find the PATH of an approved command. zsh and bash read their
/// interactive startup files with `-i`, as the person's own tabs do, because installers such as
/// Bun's and nvm put their folders on PATH there. Other sh shells read `-l`. A shell that does not
/// read `-c` the way sh does, such as fish or nu, is replaced by zsh, or sh where there is no zsh.
pub(crate) fn command_shell(shell: &str) -> (String, Vec<String>) {
    let name = Path::new(shell)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let interactive = || vec!["-l".to_owned(), "-i".to_owned()];
    match name {
        "zsh" | "bash" => (shell.to_owned(), interactive()),
        "sh" | "dash" | "ksh" | "mksh" | "yash" => (shell.to_owned(), vec!["-l".to_owned()]),
        _ if Path::new("/bin/zsh").is_file() => ("/bin/zsh".to_owned(), interactive()),
        _ => ("/bin/sh".to_owned(), vec!["-l".to_owned()]),
    }
}

/// One file as it was: device, inode, size and the times of its last changes. None where there is
/// no file.
type Seen = Option<(u64, u64, u64, (i64, i64), (i64, i64))>;

struct Answer {
    shell: String,
    env: Variables,
    files: Vec<Seen>,
    at: Instant,
    path: String,
}

static ANSWERS: Mutex<Vec<Answer>> = Mutex::new(Vec::new());

/// The person's startup files, read by one shell with one set of variables.
pub(crate) struct Startup {
    shell: String,
    flags: Vec<String>,
    env: Variables,
    /// The shell itself and every file that it may read by its own rules, there or not.
    files: Vec<PathBuf>,
}

impl Startup {
    pub(crate) fn new(shell: &str, extra: &[(&str, &str)]) -> Self {
        let (shell, flags) = command_shell(shell);
        let env = clean(std::env::vars_os(), Path::new(SAFE), extra);
        let folder = |name: &str| env.get(name).map(PathBuf::from).filter(|f| f.is_absolute());
        let home = folder("HOME");
        // Many people's `.zshenv` moves the other zsh files here.
        let moved = folder("XDG_CONFIG_HOME")
            .or_else(|| home.as_ref().map(|home| home.join(".config")))
            .map(|config| config.join("zsh"));
        let files = [PathBuf::from(&shell)]
            .into_iter()
            .chain(SYSTEM_FILES.iter().map(PathBuf::from))
            .chain(
                [home, folder("ZDOTDIR"), moved]
                    .into_iter()
                    .flatten()
                    .flat_map(|folder| PERSONAL_FILES.iter().map(move |file| folder.join(file))),
            )
            .collect();
        Self {
            shell,
            flags,
            env,
            files,
        }
    }

    /// Whether none of the files leads through the checkout. An agent writes there, so a startup
    /// file that does, as in a checkout of the person's dotfiles, is not read for a command in it.
    pub(crate) fn avoids(&self, checkout: (u64, u64)) -> bool {
        self.files
            .iter()
            .all(|file| std::fs::metadata(file).is_err() || avoids(file, checkout))
    }

    fn look(&self) -> Vec<Seen> {
        self.files
            .iter()
            .map(|file| {
                let found = std::fs::metadata(file).ok()?;
                Some((
                    found.dev(),
                    found.ino(),
                    found.size(),
                    (found.mtime(), found.mtime_nsec()),
                    (found.ctime(), found.ctime_nsec()),
                ))
            })
            .collect()
    }

    /// The last answer, while it is fresh and every file is as it was before that answer.
    pub(crate) fn remembered(&self) -> Option<String> {
        let files = self.look();
        let answers = ANSWERS.lock().unwrap_or_else(PoisonError::into_inner);
        answers
            .iter()
            .find(|a| a.shell == self.shell && a.env == self.env)
            .filter(|a| a.files == files && a.at.elapsed() < FRESH)
            .map(|a| a.path.clone())
    }

    /// Reads the startup files now and keeps what they answer. Without an answer in time, or once
    /// the launch is cancelled, None.
    pub(crate) fn ask(&self, launch: &Launch) -> Option<String> {
        // Looked at before the files are read, so a change meanwhile asks again next time.
        let files = self.look();
        let path = self.probe(launch)?;
        let mut answers = ANSWERS.lock().unwrap_or_else(PoisonError::into_inner);
        answers.retain(|a| a.shell != self.shell || a.env != self.env);
        if answers.len() >= KEEP {
            answers.remove(0);
        }
        answers.push(Answer {
            shell: self.shell.clone(),
            env: self.env.clone(),
            files,
            at: Instant::now(),
            path: path.clone(),
        });
        Some(path)
    }

    /// The shell reads the startup files in a process of its own and prints PATH between two marks.
    /// Whatever those files do there, such as changing the folder, stays in that process. It is
    /// then stopped together with whatever the files started and left in its group or below it.
    ///
    /// The worker itself reads, in short waits, so there is no reader thread that a program which
    /// keeps the output open could hold back.
    fn probe(&self, launch: &Launch) -> Option<String> {
        let (mut output, input) = UnixStream::pair().ok()?;
        output.set_read_timeout(Some(TICK)).ok()?;
        let mut command = Command::new(&self.shell);
        command
            .args(&self.flags)
            // A backslash keeps an alias of the startup files from replacing `command`.
            .args(["-c", r#"\command printf '\036studio-path=%s\036' "$PATH""#])
            .current_dir(SAFE)
            .env_clear()
            .envs(&self.env)
            .stdin(Stdio::null())
            .stdout(OwnedFd::from(input))
            .stderr(Stdio::null());
        if own_group(&self.flags) {
            command.process_group(0);
        }
        let mut child = command.spawn().ok()?;
        // Closes Studio's copy of the shell's side, so the end of the output is seen.
        drop(command);
        let until = Instant::now() + PROBE;
        let mut seen = Vec::new();
        let mut total = 0;
        let mut chunk = [0u8; 4096];
        let path = loop {
            // Files that never stop printing are cancelled like silent ones.
            if launch.cancelled() || Instant::now() >= until {
                break None;
            }
            let read = match output.read(&mut chunk) {
                Ok(0) => break None,
                Ok(read) => &chunk[..read],
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) =>
                {
                    continue;
                }
                Err(_) => break None,
            };
            seen.extend_from_slice(read);
            total += read.len();
            if read.contains(&0x1e)
                && let Some(path) = marked_path(&seen)
            {
                break Some(path);
            }
            if total > NOISE {
                break None;
            }
            if seen.len() > 2 * TAIL {
                seen.drain(..seen.len() - TAIL);
            }
        };
        ending::stop(&mut child);
        path
    }
}

/// Whether the probe runs in a process group of its own, so that stopping it also stops what its
/// startup files started. An interactive zsh or bash that can reach a terminal of Studio's would
/// stop itself in a group of its own, waiting to take that terminal, so then it shares Studio's
/// group. The app that people open has no terminal, so there every probe has its own.
fn own_group(flags: &[String]) -> bool {
    !flags.iter().any(|flag| flag == "-i") || std::fs::File::open("/dev/tty").is_err()
}

/// PATH between the marks, if it is there whole and names at least one absolute folder.
pub(crate) fn marked_path(seen: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(seen);
    let start = text.rfind(PATH_MARK)? + PATH_MARK.len();
    let rest = &text[start..];
    let path = &rest[..rest.find(PATH_END)?];
    (path.len() <= PATH_MAX && std::env::split_paths(path).any(|f| f.is_absolute()))
        .then(|| path.to_owned())
}
