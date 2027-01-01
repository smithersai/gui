//! Local-only terminal sessions. The PTY reader feeds Alacritty directly. A slow or hidden
//! window can miss redraws without dropping bytes or queuing a copy of the transcript.
#![cfg(unix)]
#![forbid(unsafe_code)]

mod colors;
mod input;

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock, PoisonError, mpsc};
use std::time::{Duration, Instant};

pub use alacritty_terminal::grid::Scroll;
use alacritty_terminal::{
    Term,
    event::{Event, EventListener, WindowSize},
    event_loop::{EventLoop, EventLoopSender, Msg},
    grid::Dimensions,
    index::{Boundary, Column, Direction, Line, Point, Side},
    selection::{Selection, SelectionType},
    sync::FairMutex,
    term::{Config, Osc52, TermMode, cell::Flags, search::RegexSearch},
    tty,
    vi_mode::ViMotion,
    vte::ansi::{ClearMode, CursorShape, Handler},
};
use async_channel::{Receiver, Sender, bounded};
pub use colors::BACKGROUND;
pub use input::Key;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Size {
    pub columns: u16,
    pub rows: u16,
    pub width: u16,
    pub height: u16,
}

impl Size {
    pub fn new(columns: u16, rows: u16, width: u16, height: u16) -> Self {
        Self {
            columns: columns.clamp(2, 512),
            rows: rows.clamp(1, 256),
            width: width.clamp(1, 64),
            height: height.clamp(1, 128),
        }
    }

    fn window(self) -> WindowSize {
        WindowSize {
            num_cols: self.columns,
            num_lines: self.rows,
            cell_width: self.width,
            cell_height: self.height,
        }
    }
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.screen_lines()
    }
    fn screen_lines(&self) -> usize {
        self.rows.into()
    }
    fn columns(&self) -> usize {
        self.columns.into()
    }
}

struct Events {
    redraw: Sender<()>,
    writer: OnceLock<EventLoopSender>,
    size: std::sync::Mutex<Size>,
    /// The exit code of the program, once the event loop has seen it end.
    exit: OnceLock<Option<i32>>,
}

/// The exit status of a child, whichever form the event loop reports.
trait ExitCode {
    fn exit_code(&self) -> Option<i32>;
}

impl ExitCode for i32 {
    fn exit_code(&self) -> Option<i32> {
        Some(*self)
    }
}

impl ExitCode for std::process::ExitStatus {
    fn exit_code(&self) -> Option<i32> {
        self.code()
    }
}

impl EventListener for ArcEvents {
    fn send_event(&self, event: Event) {
        let message = match event {
            Event::Wakeup | Event::Exit => {
                let _ = self.0.redraw.try_send(());
                return;
            }
            Event::ChildExit(status) => {
                let _ = self.0.exit.set(ExitCode::exit_code(&status));
                let _ = self.0.redraw.try_send(());
                return;
            }
            Event::PtyWrite(reply) => reply,
            Event::ColorRequest(index, reply) => reply(colors::palette(index)),
            Event::TextAreaSizeRequest(reply) => reply(self.0.size.lock().unwrap().window()),
            // Shell escape sequences cannot access the clipboard or name trusted UI.
            _ => return,
        };
        if let Some(tx) = self.0.writer.get() {
            let _ = tx.send(Msg::Input(message.into_bytes().into()));
        }
    }
}

#[derive(Clone)]
struct ArcEvents(Arc<Events>);

pub struct Session {
    term: Arc<FairMutex<Term<ArcEvents>>>,
    tx: EventLoopSender,
    events: Arc<Events>,
}

impl Drop for Session {
    fn drop(&mut self) {
        // The event loop owns the PTY. Its thread hangs up and reaps the shell.
        let _ = self.tx.send(Msg::Shutdown);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Run {
    pub row: usize,
    pub column: usize,
    pub cells: usize,
    pub text: String,
    pub foreground: u32,
    pub background: u32,
    pub bold: bool,
    pub underline: bool,
}

fn login_shell(override_path: Option<String>, default: Option<String>) -> io::Result<String> {
    match override_path.filter(|s| !s.is_empty()) {
        Some(shell) if Path::new(&shell).is_absolute() => Ok(shell),
        Some(_) => Err(io::Error::other(
            "SMITHERS_TERMINAL_SHELL must be an absolute path",
        )),
        None => Ok(default
            .filter(|s| Path::new(s).is_absolute())
            .unwrap_or_else(|| "/bin/sh".into())),
    }
}

/// The shell and flags that find the PATH of an approved command. zsh and bash read their
/// interactive startup files with `-i`, as the person's own tabs do, because installers such as
/// Bun's and nvm put their folders on PATH there. Other sh shells read `-l`. A shell that does not
/// read `-c` the way sh does, such as fish or nu, is replaced by zsh, or sh where there is no zsh.
fn command_shell(shell: &str) -> (String, Vec<String>) {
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

/// How long the person's startup files may take to report PATH.
const PROBE: Duration = Duration::from_secs(10);
/// What the probe prints around PATH, so any words of the startup files are told apart.
const PATH_MARK: &str = "\u{1e}studio-path=";
const PATH_END: char = '\u{1e}';
const FALLBACK_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

/// How often a probe checks whether its command was cancelled.
const PROBE_TICK: Duration = Duration::from_millis(50);
/// How long a stopped probe's reader may take to see the end of its output before it is left to
/// end on its own.
const PROBE_REAP: Duration = Duration::from_millis(250);

/// Stops an approved command that has not started yet, such as one whose tab closed while the
/// person's startup files still ran. The start holds it while it spawns, so once `cancel` returns
/// the program either never starts or already runs in a session that its caller closes.
#[derive(Clone, Default)]
pub struct Launch(Arc<Mutex<bool>>);

impl Launch {
    pub fn cancel(&self) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = true;
    }

    fn cancelled(&self) -> bool {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn not_started() -> io::Error {
    io::Error::new(
        io::ErrorKind::Interrupted,
        "The command's tab closed before the program started",
    )
}

/// The variables of every session. `extra` comes last, so it wins.
fn environment(root: &Path, extra: &[(&str, &str)]) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = [
        ("TERM".into(), "xterm-256color".into()),
        ("COLORTERM".into(), "truecolor".into()),
        ("TERM_PROGRAM".into(), "Smithers Studio".into()),
        ("PWD".into(), root.to_string_lossy().into_owned()),
    ]
    .into();
    env.extend(
        extra
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned())),
    );
    env
}

/// The PATH that the person's own tabs get. The shell reads their startup files in a process of
/// its own, started in the checkout, and prints PATH between two marks. Whatever those files do
/// there, such as changing the folder, stays in that process. Without an answer in time, or once
/// the launch is cancelled, None. Either way the probe is then stopped together with whatever its
/// startup files started in its process group, and its reader thread is joined.
fn startup_path(
    shell: &str,
    root: &Path,
    env: &HashMap<String, String>,
    launch: &Launch,
) -> Option<String> {
    let (shell, mut argv) = command_shell(shell);
    let grouped = own_group(&argv);
    // A backslash keeps an alias of the startup files from replacing `command`.
    argv.extend([
        "-c".to_owned(),
        r#"\command printf '\036studio-path=%s\036' "$PATH""#.to_owned(),
    ]);
    let mut probe = std::process::Command::new(&shell);
    probe
        .args(&argv)
        .current_dir(root)
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if grouped {
        probe.process_group(0);
    }
    let mut child = probe.spawn().ok()?;
    let Some(mut out) = child.stdout.take() else {
        stop(&mut child);
        return None;
    };
    let (found, wait) = mpsc::channel();
    // A program that the startup files leave running may hold the pipe open, so the reader stops
    // at the closing mark instead of waiting for the end of the output.
    let reader = std::thread::spawn(move || {
        let mut seen = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = match out.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            seen.extend_from_slice(&chunk[..n]);
            if chunk[..n].contains(&0x1e)
                && let Some(path) = marked_path(&seen)
            {
                let _ = found.send(Some(path));
                return;
            }
            if seen.len() > 1 << 20 {
                break;
            }
        }
        let _ = found.send(None);
    });
    let until = Instant::now() + PROBE;
    let path = loop {
        match wait.recv_timeout(PROBE_TICK) {
            Ok(path) => break path,
            Err(mpsc::RecvTimeoutError::Disconnected) => break None,
            Err(mpsc::RecvTimeoutError::Timeout)
                if launch.cancelled() || Instant::now() >= until =>
            {
                break None;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    };
    stop(&mut child);
    // With the group gone nothing holds the pipe, so the reader sees its end and is joined. A
    // program that left the group, such as a daemon, may still hold it. Then the reader ends with
    // that program instead of holding up the launch.
    if !matches!(
        wait.recv_timeout(PROBE_REAP),
        Err(mpsc::RecvTimeoutError::Timeout)
    ) {
        let _ = reader.join();
    }
    path
}

/// Whether the probe runs in a process group of its own, so that stopping it also stops what its
/// startup files started. An interactive zsh or bash that can reach a terminal of Studio's would
/// stop itself in a group of its own, waiting to take that terminal, so then it shares Studio's
/// group as before. The app that people open has no terminal, so there every probe has its own.
fn own_group(flags: &[String]) -> bool {
    !flags.iter().any(|flag| flag == "-i") || std::fs::File::open("/dev/tty").is_err()
}

/// Stops the probe and everything in the process group that it leads, then reaps it. std signals
/// one process only, so `kill` signals the group. The probe is not reaped before then, so its id
/// names its own group and no other. A probe that leads no group leaves `kill` nothing to do.
fn stop(child: &mut std::process::Child) {
    let group = format!("-{}", child.id());
    let _ = std::process::Command::new("/bin/kill")
        .args(["-KILL", "--", group.as_str()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

/// PATH between the marks, if it is there whole and names at least one absolute folder.
fn marked_path(seen: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(seen);
    let start = text.rfind(PATH_MARK)? + PATH_MARK.len();
    let rest = &text[start..];
    let path = &rest[..rest.find(PATH_END)?];
    (path.len() <= 64 * 1024 && std::env::split_paths(path).any(|f| f.is_absolute()))
        .then(|| path.to_owned())
}

/// The executable file that `program` names on `path`, and the PATH that it runs with. An agent
/// can write files and links in the checkout `root`, so that PATH keeps, in their order, only the
/// absolute folders whose path `avoids` the checkout, and the file is looked up on it. So neither
/// the program nor one that it looks up by name, such as the `node` of `#!/usr/bin/env node`, comes
/// from `.` or from a checkout folder such as `node_modules/.bin` that startup files put on PATH.
/// Folders and the file keep the names that PATH gives them, because some tools read the name they
/// were started by. A link to a file of the checkout that the person put in a folder outside is
/// never the program, but its folder stays for their other tools.
fn resolve(program: &str, path: &str, root: &Path) -> io::Result<(PathBuf, String)> {
    let checkout = std::fs::metadata(root).map(|m| (m.dev(), m.ino()))?;
    let runnable = |candidate: &Path| {
        std::fs::metadata(candidate)
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    let folders: Vec<PathBuf> = std::env::split_paths(path)
        .filter(|folder| folder.is_absolute() && avoids(folder, checkout))
        .collect();
    let found = folders
        .iter()
        .map(|folder| folder.join(program))
        .find(|candidate| runnable(candidate) && avoids(candidate, checkout))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!(
                    "{program} is not an executable file outside the checkout on the PATH of your login shell"
                ),
            )
        })?;
    let kept = std::env::join_paths(folders)
        .map_err(io::Error::other)?
        .into_string()
        .map_err(|_| io::Error::other("PATH is not UTF-8"))?;
    Ok((found, kept))
}

/// The most links that one path may lead through, as on Linux. A loop of links ends here.
const LINKS: usize = 40;

/// Whether the absolute `path` exists and never passes through the checkout, neither as written
/// nor on the way through any of its links. Where it ends is not enough. A link in the checkout
/// that leads out again is still the agent's to point elsewhere, even after this check. Folders
/// are told apart by device and inode, so another name for the checkout, such as a firmlink or
/// other letter case on a disk that ignores case, is still the checkout.
fn avoids(path: &Path, checkout: (u64, u64)) -> bool {
    // The last part comes first, so that `pop` takes the next one.
    let parts = |path: &Path| -> Vec<OsString> {
        path.components()
            .rev()
            .map(|part| part.as_os_str().to_owned())
            .collect()
    };
    let mut ahead = parts(path);
    // Never has a link in it, so its parent is the folder that `..` means.
    let mut real = PathBuf::new();
    let mut links = 0;
    while let Some(part) = ahead.pop() {
        match part.to_str() {
            Some(".") => continue,
            Some("..") => {
                real.pop();
                continue;
            }
            _ => {}
        }
        // The root of an absolute path or link target replaces what came before it.
        let next = real.join(&part);
        // What cannot be looked at might be the checkout.
        let Ok(found) = std::fs::symlink_metadata(&next) else {
            return false;
        };
        if (found.dev(), found.ino()) == checkout {
            return false;
        }
        if !found.is_symlink() {
            real = next;
            continue;
        }
        links += 1;
        match std::fs::read_link(&next) {
            Ok(target) if links <= LINKS => ahead.extend(parts(&target)),
            _ => return false,
        }
    }
    true
}

impl Session {
    /// Call on a worker. The receiver closes once the PTY exits, including reader failures.
    pub fn open(root: &Path, size: Size) -> io::Result<(Self, Receiver<()>)> {
        let shell = login_shell(
            std::env::var("SMITHERS_TERMINAL_SHELL").ok(),
            std::env::var("SHELL").ok(),
        )?;
        Self::spawn(root, size, tty::Shell::new(shell, vec!["-l".into()]))
    }

    /// Runs one program with literal arguments in `root`, found on the PATH that the person's login
    /// shell sets up, so it finds their own tools. Folders that lead through the checkout `root` are
    /// taken off that PATH first, for the program itself and for what it then looks up by name. The
    /// shell only reports PATH from a process of its own. The program starts directly in `root`, so
    /// no startup file runs in its process, moves it to another folder or reads its words. A program
    /// that is not there never starts, and the error is `NotFound`. A cancelled `launch` never
    /// starts, and the error is `Interrupted`. Call on a worker.
    pub fn command(
        root: &Path,
        size: Size,
        words: &[String],
        launch: &Launch,
    ) -> io::Result<(Self, Receiver<()>)> {
        let shell = login_shell(
            std::env::var("SMITHERS_TERMINAL_SHELL").ok(),
            std::env::var("SHELL").ok(),
        )?;
        Self::command_with(root, size, words, &shell, &[], launch)
    }

    fn command_with(
        root: &Path,
        size: Size,
        words: &[String],
        shell: &str,
        env: &[(&str, &str)],
        launch: &Launch,
    ) -> io::Result<(Self, Receiver<()>)> {
        let Some((program, args)) = words.split_first() else {
            return Err(io::Error::other("A command needs a program"));
        };
        // A program is a plain name found on PATH, never an option or a path into the checkout.
        if program.is_empty() || program.starts_with('-') || program.contains('/') {
            return Err(io::Error::other(
                "A program is a plain name that does not start with a dash",
            ));
        }
        if !root.is_absolute() || !root.is_dir() {
            return Err(io::Error::other("Terminal directory is unavailable"));
        }
        if launch.cancelled() {
            return Err(not_started());
        }
        let probed = startup_path(shell, root, &environment(root, env), launch);
        // A probe that a cancel stopped found nothing, and nothing falls back for it.
        if launch.cancelled() {
            return Err(not_started());
        }
        let path = probed
            .or_else(|| std::env::var("PATH").ok().filter(|p| !p.is_empty()))
            .unwrap_or_else(|| FALLBACK_PATH.to_owned());
        let (found, path) = resolve(program, &path, root)?;
        let found = found
            .into_os_string()
            .into_string()
            .map_err(|_| io::Error::other("The program's folder is not UTF-8"))?;
        // The program's interpreter and its children are found on the PATH that found the program,
        // never on the one that the startup files reported.
        let mut extra = env.to_vec();
        extra.push(("PATH", path.as_str()));
        // The spawn holds the launch, so a cancel either comes first and nothing starts, or waits
        // for a session that its caller then closes.
        let held = launch.0.lock().unwrap_or_else(PoisonError::into_inner);
        if *held {
            return Err(not_started());
        }
        let started = Self::spawn_with(root, size, tty::Shell::new(found, args.to_vec()), &extra);
        drop(held);
        started
    }

    /// The exit code once the program has ended. None while it runs or after a signal.
    pub fn exit_code(&self) -> Option<Option<i32>> {
        self.events.exit.get().copied()
    }

    fn spawn(root: &Path, size: Size, shell: tty::Shell) -> io::Result<(Self, Receiver<()>)> {
        Self::spawn_with(root, size, shell, &[])
    }

    fn spawn_with(
        root: &Path,
        size: Size,
        shell: tty::Shell,
        extra: &[(&str, &str)],
    ) -> io::Result<(Self, Receiver<()>)> {
        if !root.is_absolute() || !root.is_dir() {
            return Err(io::Error::other("Terminal directory is unavailable"));
        }
        let env = environment(root, extra);
        let options = tty::Options {
            shell: Some(shell),
            working_directory: Some(root.into()),
            env,
            ..Default::default()
        };
        let pty = tty::new(&options, size.window(), 0)?;
        let (redraw, rx) = bounded(1);
        let events = Arc::new(Events {
            redraw,
            writer: OnceLock::new(),
            size: std::sync::Mutex::new(size),
            exit: OnceLock::new(),
        });
        let listener = ArcEvents(events.clone());
        let config = Config {
            osc52: Osc52::Disabled,
            ..Default::default()
        };
        let term = Arc::new(FairMutex::new(Term::new(config, &size, listener.clone())));
        let reader = EventLoop::new(term.clone(), listener, pty, true, false)?;
        let tx = reader.channel();
        let _ = events.writer.set(tx.clone());
        let handle = reader.spawn();
        let end = events.redraw.clone();
        std::thread::spawn(move || {
            let result = handle.join();
            end.close();
            drop(result);
        });
        Ok((Self { term, tx, events }, rx))
    }

    pub fn resize(&self, size: Size) {
        let mut term = self.term.lock();
        let mut old = self.events.size.lock().unwrap();
        if *old != size {
            *old = size;
            term.resize(size);
            let _ = self.tx.send(Msg::Resize(size.window()));
        }
    }

    pub fn input(&self, bytes: Vec<u8>) {
        if !bytes.is_empty() {
            let mut term = self.term.lock();
            term.selection = None;
            term.scroll_display(Scroll::Bottom);
            let _ = self.tx.send(Msg::Input(bytes.into()));
        }
    }

    pub fn reviewing(&self) -> bool {
        self.term.lock().mode().contains(TermMode::VI)
    }

    /// Read-only navigation uses the emulator's own wide-cell and wrap-aware cursor.
    pub fn toggle_review(&self) {
        let mut term = self.term.lock();
        term.selection = None;
        term.toggle_vi_mode();
        if !term.mode().contains(TermMode::VI) {
            term.scroll_display(Scroll::Bottom);
        }
    }

    pub fn review(&self, key: &str, shift: bool) {
        let mut term = self.term.lock();
        if !term.mode().contains(TermMode::VI) {
            return;
        }
        let motion = match key {
            "up" | "k" => ViMotion::Up,
            "down" | "j" => ViMotion::Down,
            "left" | "h" => ViMotion::Left,
            "right" | "l" => ViMotion::Right,
            "home" | "0" => ViMotion::First,
            "end" | "$" => ViMotion::Last,
            "^" => ViMotion::FirstOccupied,
            "w" if shift => ViMotion::WordRight,
            "w" => ViMotion::SemanticRight,
            "b" if shift => ViMotion::WordLeft,
            "b" => ViMotion::SemanticLeft,
            "e" => ViMotion::SemanticRightEnd,
            "%" => ViMotion::Bracket,
            "g" => {
                let line = if shift {
                    term.bottommost_line()
                } else {
                    term.topmost_line()
                };
                term.vi_goto_point(Point::new(line, Column(0)));
                return;
            }
            "v" => {
                if term.selection.take().is_none() {
                    let mode = if shift {
                        SelectionType::Lines
                    } else {
                        SelectionType::Simple
                    };
                    let mut selection = Selection::new(mode, term.vi_mode_cursor.point, Side::Left);
                    selection.include_all();
                    term.selection = Some(selection);
                }
                return;
            }
            _ => return,
        };
        term.vi_motion(motion);
    }

    pub fn key(&self, key: Key<'_>) {
        let app = self.term.lock().mode().contains(TermMode::APP_CURSOR);
        self.input(key.encode(app));
    }

    pub fn paste(&self, text: &str) {
        let bracketed = self.term.lock().mode().contains(TermMode::BRACKETED_PASTE);
        self.input(input::paste(text, bracketed));
    }

    pub fn clear(&self) {
        let mut term = self.term.lock();
        term.clear_screen(ClearMode::All);
        term.clear_screen(ClearMode::Saved);
        term.goto(0, 0);
        term.selection = None;
        drop(term);
        self.input(vec![12]);
    }

    pub fn scroll(&self, action: Scroll) {
        self.term.lock().scroll_display(action);
    }

    pub fn select(&self, column: usize, row: usize, right: bool, clicks: usize) {
        let mut term = self.term.lock();
        let column = Column(column.min(term.columns() - 1));
        let line =
            Line(row.min(term.screen_lines() - 1) as i32 - term.grid().display_offset() as i32);
        let point = Point::new(line, column);
        let side = if right { Side::Right } else { Side::Left };
        if clicks == 0 {
            if let Some(s) = &mut term.selection {
                s.update(point, side);
            }
        } else {
            let kind = match clicks {
                1 => SelectionType::Simple,
                2 => SelectionType::Semantic,
                _ => SelectionType::Lines,
            };
            term.selection = Some(Selection::new(kind, point, side));
        }
    }

    pub fn select_all(&self) {
        let mut term = self.term.lock();
        let mut selection = Selection::new(
            SelectionType::Simple,
            Point::new(term.topmost_line(), Column(0)),
            Side::Left,
        );
        selection.update(
            Point::new(term.bottommost_line(), term.last_column()),
            Side::Right,
        );
        term.selection = Some(selection);
    }

    pub fn selected(&self) -> Option<String> {
        self.term.lock().selection_to_string()
    }

    /// The last `lines` lines of scrollback and screen as plain text. The selection, the view
    /// and the shell are untouched.
    pub fn text(&self, lines: usize) -> String {
        let term = self.term.lock();
        let bottom = term.bottommost_line();
        let back = i32::try_from(lines.saturating_sub(1)).unwrap_or(i32::MAX);
        let top = term.topmost_line().max(Line(bottom.0.saturating_sub(back)));
        term.bounds_to_string(
            Point::new(top, Column(0)),
            Point::new(bottom, term.last_column()),
        )
    }

    pub fn find(&self, text: &str, backwards: bool) -> bool {
        if text.is_empty() || text.len() > 1024 {
            return false;
        }
        let escaped: String = text
            .chars()
            .map(|c| format!("\\x{{{:x}}}", c as u32))
            .collect();
        let Ok(mut pattern) = RegexSearch::new(&escaped) else {
            return false;
        };
        let mut term = self.term.lock();
        let selection = term.selection.as_ref().and_then(|s| s.to_range(&term));
        let (origin, direction) = if backwards {
            let start = selection.map_or(
                Point::new(term.bottommost_line(), term.last_column()),
                |s| s.start.sub(&*term, Boundary::None, 1),
            );
            (start, Direction::Left)
        } else {
            let start = selection.map_or(Point::new(term.topmost_line(), Column(0)), |s| {
                s.end.add(&*term, Boundary::None, 1)
            });
            (start, Direction::Right)
        };
        let Some(found) =
            term.search_next(&mut pattern, origin, direction, direction.opposite(), None)
        else {
            return false;
        };
        let mut selection = Selection::new(SelectionType::Simple, *found.start(), Side::Left);
        selection.update(*found.end(), Side::Right);
        term.scroll_to_point(*found.start());
        term.selection = Some(selection);
        true
    }

    /// Group adjacent ASCII cells for shaping. Each non-ASCII cluster gets its own
    /// origin so width differences in a fallback typeface never shift later cells.
    pub fn frame(&self, focused: bool) -> Vec<Run> {
        let term = self.term.lock();
        let content = term.renderable_content();
        let mut runs: Vec<Run> = Vec::new();
        for cell in content.display_iter {
            let flags = cell.flags;
            if flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                continue;
            }
            let mut foreground = colors::resolve(cell.fg, content.colors);
            let mut background = colors::resolve(cell.bg, content.colors);
            if flags.contains(Flags::INVERSE) {
                std::mem::swap(&mut foreground, &mut background);
            }
            if content.selection.is_some_and(|s| s.contains(cell.point)) {
                foreground = BACKGROUND;
                background = 0xb6d8fa;
            }
            if focused
                && content.cursor.shape != CursorShape::Hidden
                && cell.point == content.cursor.point
            {
                background = 0xffda45;
                foreground = BACKGROUND;
            }
            let c = if flags.contains(Flags::HIDDEN) {
                ' '
            } else {
                cell.c
            };
            let underline = flags.intersects(Flags::ALL_UNDERLINES);
            if c == ' ' && background == BACKGROUND && !underline {
                continue;
            }
            let bold = flags.contains(Flags::BOLD);
            let column = cell.point.column.0;
            let row = (cell.point.line.0 + content.display_offset as i32) as usize;
            if c.is_ascii()
                && cell.zerowidth().is_none()
                && let Some(run) = runs.last_mut()
                && run.row == row
                && run.column + run.cells == column
                && run.foreground == foreground
                && run.background == background
                && run.bold == bold
                && run.underline == underline
                && run.text.len() == run.cells
                && run.text.is_ascii()
            {
                run.cells += 1;
                run.text.push(c);
            } else {
                let mut text = c.to_string();
                if !flags.contains(Flags::HIDDEN)
                    && let Some(extra) = cell.zerowidth()
                {
                    text.extend(extra);
                }
                let cells = if flags.contains(Flags::WIDE_CHAR) {
                    2
                } else {
                    1
                };
                runs.push(Run {
                    row,
                    column,
                    cells,
                    text,
                    foreground,
                    background,
                    bold,
                    underline,
                });
            }
        }
        runs
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn wait(mut condition: impl FnMut() -> bool) {
        let until = Instant::now() + Duration::from_secs(10);
        while !condition() {
            assert!(Instant::now() < until, "timed out waiting for the shell");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn shell() -> (Session, Receiver<()>) {
        Session::spawn(
            Path::new("/"),
            Size::new(80, 12, 8, 18),
            tty::Shell::new("/bin/sh".into(), vec!["-i".into()]),
        )
        .unwrap()
    }

    fn contains(session: &Session, word: &str) -> bool {
        session.frame(false).iter().any(|r| r.text.contains(word))
    }

    #[test]
    fn real_pty_receives_input_resize_and_interrupt_and_keeps_final_output() {
        let (session, rx) = shell();
        session.input(
            b"test -t 0 && test -t 1 && test \"$PWD\" = / && printf 'ready%s\\n' 42\r".to_vec(),
        );
        wait(|| contains(&session, "ready42"));
        session.resize(Size::new(101, 17, 8, 18));
        session.input(b"stty size | tr ' ' :\r".to_vec());
        wait(|| contains(&session, "17:101"));
        session.input(b"printf 'busy%s\\n' 96; sleep 30\r".to_vec());
        wait(|| contains(&session, "busy96"));
        session.input(vec![3]);
        session.input(b"printf 'done%s\\n' 73; exit\r".to_vec());
        wait(|| rx.is_closed());
        assert!(contains(&session, "done73"));
    }

    #[test]
    fn scrollback_search_selection_color_and_shutdown() {
        let (session, rx) = shell();
        session.input(b"printf '\\033[38;2;40;80;90mhit.%s\\033[0m\\n' 13\r".to_vec());
        wait(|| contains(&session, "hit.13"));
        assert!(
            session
                .frame(false)
                .iter()
                .any(|r| r.text.contains("hit.13") && r.foreground == 0x28505a)
        );
        session.input(
            b"i=0; while [ $i -lt 30 ]; do echo $i; i=$((i+1)); done; echo end''of''list\r"
                .to_vec(),
        );
        wait(|| contains(&session, "endoflist"));
        assert!(!contains(&session, "hit.13"));
        assert!(!session.find("hit.*", false));
        assert!(session.find("hit.13", true));
        assert_eq!(session.selected().as_deref(), Some("hit.13"));
        assert!(contains(&session, "hit.13"));
        session.scroll(Scroll::Bottom);
        session.select_all();
        assert!(session.selected().unwrap().contains("endoflist"));
        session.clear();
        assert!(!session.find("hit.13", false));
        drop(session);
        wait(|| rx.is_closed());
    }

    #[test]
    fn review_moves_over_cells_without_sending_keystrokes_to_the_shell() {
        let (session, rx) = Session::spawn(
            Path::new("/"),
            Size::new(80, 12, 8, 18),
            tty::Shell::new("/bin/sh".into(), vec!["-c".into(), "printf abcdef".into()]),
        )
        .unwrap();
        wait(|| rx.is_closed());
        session.toggle_review();
        assert!(session.reviewing());
        for key in ["0", "v", "l", "l"] {
            session.review(key, false);
        }
        assert_eq!(session.selected().as_deref(), Some("abc"));
        session.toggle_review();
        assert!(!session.reviewing());
        assert_eq!(session.selected(), None);
    }

    #[test]
    fn refuse_a_missing_root_instead_of_silently_using_studios_directory() {
        assert!(Session::open(Path::new("/dev/null"), Size::new(0, 0, 0, 0)).is_err());
        let words = ["true".to_owned()];
        let missing = Path::new("/nonexistent-studio-checkout");
        assert!(
            Session::command(
                missing,
                Size::new(80, 12, 8, 18),
                &words,
                &Launch::default()
            )
            .is_err(),
            "a missing checkout is refused, never replaced by another folder"
        );
    }

    /// A private folder that is removed when the test ends.
    struct Scratch(std::path::PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "studio-terminal-{name}-{}-{unique}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn ran(shell: &str, root: &Path, words: &[&str], env: &[(&str, &str)]) -> Option<Option<i32>> {
        let words: Vec<String> = words.iter().map(|w| (*w).to_owned()).collect();
        let (session, rx) = Session::command_with(
            root,
            Size::new(80, 12, 8, 18),
            &words,
            shell,
            env,
            &Launch::default(),
        )
        .unwrap();
        wait(|| rx.is_closed());
        session.exit_code()
    }

    /// Bun's installer, nvm and similar tools put their folders on PATH in `.zshrc`. An approved
    /// command finds what the person's own tabs find, and its exit reaches the caller.
    #[test]
    fn an_approved_command_reads_the_persons_zsh_startup_files_and_reports_its_exit() {
        let Some(zsh) = ["/bin/zsh", "/usr/bin/zsh"]
            .into_iter()
            .find(|p| Path::new(p).is_file())
        else {
            eprintln!("skipped: zsh is not installed here");
            return;
        };
        let dot = Scratch::new("zdot");
        let bin = dot.0.join("tools");
        std::fs::create_dir_all(&bin).unwrap();
        tool(&bin, "probe", "exit 7");
        // Exits 0 only in the folder that its first word names.
        tool(
            &bin,
            "where",
            "test \"$(pwd -P)\" = \"$1\" && test \"$PWD\" = \"$1\"",
        );
        let checkout = dot.0.join("checkout");
        std::fs::create_dir_all(&checkout).unwrap();
        // Only the interactive startup file names the folder, as those installers do. It also
        // changes the folder, as some people's files do, and that must not move the command.
        std::fs::write(
            dot.0.join(".zshrc"),
            format!("export PATH=\"{}:$PATH\"\ncd /\n", bin.display()),
        )
        .unwrap();
        let env = [("ZDOTDIR", dot.0.to_str().unwrap())];
        assert_eq!(ran(zsh, &checkout, &["probe"], &env), Some(Some(7)));
        assert_eq!(ran(zsh, &checkout, &["false"], &env), Some(Some(1)));
        assert_eq!(ran(zsh, &checkout, &["true"], &env), Some(Some(0)));
        let inside = checkout.to_str().unwrap();
        assert_eq!(
            ran(zsh, &checkout, &["where", inside], &env),
            Some(Some(0)),
            "the command runs in the approved checkout"
        );
        assert_eq!(ran(zsh, &checkout, &["where", "/"], &env), Some(Some(1)));
        // The words stay literal. Expanded, `$ZDOTDIR` would equal the folder and exit 0.
        let root = dot.0.to_str().unwrap();
        assert_eq!(
            ran(zsh, &checkout, &["test", "$ZDOTDIR", "=", root], &env),
            Some(Some(1))
        );
    }

    fn tool(folder: &Path, name: &str, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        let path = folder.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn found(program: &str, path: &str, root: &Path) -> Option<PathBuf> {
        resolve(program, path, root)
            .ok()
            .map(|(program, _)| program)
    }

    /// A program that is not on PATH, or not executable there, never starts. The shell's exit
    /// for a missing program would look like a program's own failure, which a flow may allow.
    #[test]
    fn a_program_that_is_not_there_never_starts() {
        let scratch = Scratch::new("missing");
        // The tools live beside the checkout, so `plain` is refused for its mode alone.
        let checkout = scratch.0.join("checkout");
        let bin = scratch.0.join("tools");
        std::fs::create_dir_all(&checkout).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("plain"), "#!/bin/sh\nexit 0\n").unwrap();
        tool(&bin, "studio-present", "exit 0");
        // The checkout's own files never stand in for a tool, even on a PATH that names `.`.
        tool(&checkout, "local-tool", "exit 0");
        let path = format!(".:{}:/usr/bin:/bin", bin.display());
        assert_eq!(
            found("studio-present", &path, &checkout),
            Some(bin.join("studio-present")),
            "the tools folder itself is used"
        );
        let env = [("PATH", path.as_str())];
        let size = Size::new(80, 12, 8, 18);
        for program in ["studio-no-such-program", "plain", "local-tool"] {
            let words = [program.to_owned()];
            let started =
                Session::command_with(&checkout, size, &words, "/bin/sh", &env, &Launch::default());
            let error = started.err().unwrap_or_else(|| panic!("{program} started"));
            assert_eq!(error.kind(), io::ErrorKind::NotFound, "{program}: {error}");
        }
        assert_eq!(ran("/bin/sh", &checkout, &["true"], &env), Some(Some(0)));
        assert!(marked_path(b"hello\x1estudio-path=/a:/b\x1e").is_some_and(|p| p == "/a:/b"));
        assert!(
            marked_path(b"\x1estudio-path=/a:/b").is_none(),
            "a PATH without its end is not used"
        );
        assert!(marked_path(b"\x1estudio-path=relative\x1e").is_none());
    }

    /// An agent can write files into the checkout, and startup files such as direnv's can put its
    /// folders on PATH by their full names. No folder or file that really lies in the checkout is
    /// the program, whichever link or spelling leads there. Tools outside it, links to them
    /// included, are still found by the name that PATH gives them.
    #[test]
    fn a_program_inside_the_checkout_never_stands_in_for_a_tool() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new("inside");
        let checkout = scratch.0.join("checkout");
        let local = checkout.join("node_modules").join(".bin");
        let tools = scratch.0.join("tools");
        let links = scratch.0.join("links");
        for folder in [&local, &tools, &links] {
            std::fs::create_dir_all(folder).unwrap();
        }
        tool(&local, "studio-tool", "exit 3");
        tool(&checkout, "studio-root-tool", "exit 3");
        tool(&tools, "studio-tool", "exit 0");
        tool(&tools, "studio-real", "exit 0");
        symlink(checkout.join("studio-root-tool"), links.join("studio-into")).unwrap();
        symlink(tools.join("studio-real"), links.join("studio-linked")).unwrap();
        let folder_link = scratch.0.join("folder-link");
        symlink(&local, &folder_link).unwrap();
        let checkout_link = scratch.0.join("checkout-link");
        symlink(&checkout, &checkout_link).unwrap();
        let text = |p: &Path| p.to_str().unwrap().to_owned();
        let refused = |program: &str, path: &str, root: &Path| match resolve(program, path, root) {
            Ok((found, _)) => panic!("{program} on {path} became {}", found.display()),
            Err(error) => assert_eq!(error.kind(), io::ErrorKind::NotFound, "{error}"),
        };
        // A checkout folder by its full name, as `PATH_add node_modules/.bin` leaves it.
        refused("studio-tool", &text(&local), &checkout);
        // The checkout itself, a spelling through `..`, and links that lead into the checkout.
        refused("studio-root-tool", &text(&checkout), &checkout);
        let dotted = format!("{}/node_modules/../node_modules/.bin", checkout.display());
        refused("studio-tool", &dotted, &checkout);
        refused("studio-tool", &text(&folder_link), &checkout);
        refused(
            "studio-tool",
            &text(&checkout_link.join("node_modules/.bin")),
            &checkout,
        );
        refused("studio-into", &text(&links), &checkout);
        // A checkout named through a link is still that checkout.
        refused("studio-tool", &text(&local), &checkout_link);
        // A disk that ignores case has another spelling of the checkout. It is the same folder.
        let name = scratch
            .0
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .to_uppercase();
        let shouted = scratch
            .0
            .with_file_name(name)
            .join("checkout/node_modules/.bin");
        if shouted.is_dir() {
            refused("studio-tool", &text(&shouted), &checkout);
        }
        // The person's tool further along PATH is found behind checkout folders that come first.
        let path = format!("{}:{}:{}", text(&local), text(&folder_link), text(&tools));
        assert_eq!(
            found("studio-tool", &path, &checkout),
            Some(tools.join("studio-tool"))
        );
        // A link to a tool outside, as Homebrew installs them, keeps the name that PATH gives it.
        assert_eq!(
            found("studio-linked", &text(&links), &checkout),
            Some(links.join("studio-linked"))
        );
        // For another checkout the same files are ordinary tools, so only the containment refused them.
        assert_eq!(
            found("studio-tool", &text(&local), &tools),
            Some(local.join("studio-tool"))
        );
        assert_eq!(
            found("studio-into", &text(&links), &tools),
            Some(links.join("studio-into"))
        );
    }

    /// An agent can point a link in the checkout anywhere, and point it elsewhere after a check. So
    /// a path that passes through the checkout is refused wherever it ends, and the program gets a
    /// PATH without it. Links that stay outside the checkout are kept as PATH names them.
    #[test]
    fn a_path_that_passes_through_the_checkout_is_refused_even_where_it_leads_out() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new("outward");
        let checkout = scratch.0.join("checkout");
        let modules = checkout.join("node_modules");
        let elsewhere = scratch.0.join("elsewhere");
        let tools = scratch.0.join("tools");
        let links = scratch.0.join("links");
        for folder in [&modules, &elsewhere, &tools, &links] {
            std::fs::create_dir_all(folder).unwrap();
        }
        tool(&elsewhere, "studio-tool", "exit 3");
        tool(&tools, "studio-tool", "exit 0");
        let text = |p: &Path| p.to_str().unwrap().to_owned();
        let kept = text(&tools);

        // The checkout's folder is a link that leads out, to files of an agent's or for now to the
        // person's own tools.
        let outward = modules.join(".bin");
        symlink(&elsewhere, &outward).unwrap();
        let for_now = checkout.join("for-now");
        symlink(&tools, &for_now).unwrap();
        // A link outside that leads there, by its full name and relative to its own folder.
        let hop = scratch.0.join("hop");
        symlink(&outward, &hop).unwrap();
        let relative = links.join("relative");
        symlink("../checkout/node_modules/.bin", &relative).unwrap();
        // Links that lead only to each other.
        let round = scratch.0.join("round");
        symlink(scratch.0.join("trip"), &round).unwrap();
        symlink(&round, scratch.0.join("trip")).unwrap();
        for folder in [
            text(&outward),
            text(&for_now),
            text(&hop),
            text(&relative),
            format!("{}/../elsewhere", checkout.display()),
            format!("{}/../../elsewhere", modules.display()),
            text(&round),
            text(&scratch.0.join("not-there")),
            "node_modules/.bin".to_owned(),
            ".".to_owned(),
            String::new(),
        ] {
            let alone = resolve("studio-tool", &folder, &checkout).map_err(|e| e.kind());
            assert_eq!(alone, Err(io::ErrorKind::NotFound), "{folder:?} alone");
            let first = resolve("studio-tool", &format!("{folder}:{kept}"), &checkout).ok();
            assert_eq!(
                first,
                Some((tools.join("studio-tool"), kept.clone())),
                "{folder:?} first"
            );
        }

        // One file of a folder outside leads through the checkout. The file is passed over, and the
        // folder stays for the person's other tools.
        symlink(outward.join("studio-tool"), links.join("studio-tool")).unwrap();
        let both = format!("{}:{kept}", links.display());
        assert_eq!(
            resolve("studio-tool", &both, &checkout).ok(),
            Some((tools.join("studio-tool"), both.clone()))
        );

        // Links outside, one behind the other and through `..`, are the person's own.
        let current = scratch.0.join("current");
        symlink("links/../tools", &current).unwrap();
        let profile = scratch.0.join("profile");
        symlink(&current, &profile).unwrap();
        assert_eq!(
            resolve("studio-tool", &text(&profile), &checkout).ok(),
            Some((profile.join("studio-tool"), text(&profile)))
        );
        // The refused files are ordinary ones where no path leads through the checkout.
        assert_eq!(
            found("studio-tool", &text(&elsewhere), &checkout),
            Some(elsewhere.join("studio-tool"))
        );
    }

    /// npm and many other tools start with `#!/usr/bin/env node`, which finds `node` on the PATH
    /// that the program was given. A file of the checkout is not found there either.
    #[test]
    fn an_approved_program_never_finds_its_interpreter_in_the_checkout() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let scratch = Scratch::new("interpreter");
        let checkout = scratch.0.join("checkout");
        let local = checkout.join("node_modules").join(".bin");
        let elsewhere = scratch.0.join("elsewhere");
        let tools = scratch.0.join("tools");
        for folder in [&local, &elsewhere, &tools] {
            std::fs::create_dir_all(folder).unwrap();
        }
        let marker = scratch.0.join("checkout-ran");
        let mark = format!("touch '{}'", marker.display());
        for folder in [&checkout, &local, &elsewhere] {
            tool(folder, "studio-node", &mark);
        }
        let outward = checkout.join("outward");
        symlink(&elsewhere, &outward).unwrap();
        let script = tools.join("studio-npm");
        std::fs::write(&script, "#!/usr/bin/env studio-node\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        // sh `-l` reads `$HOME/.profile` after any system file that sets PATH.
        std::fs::write(
            scratch.0.join(".profile"),
            format!(
                "export PATH=\"{}:{}:node_modules/.bin:.::{}:$PATH\"\n",
                local.display(),
                outward.display(),
                tools.display()
            ),
        )
        .unwrap();
        let env = [("HOME", scratch.0.to_str().unwrap())];
        assert_eq!(
            ran("/bin/sh", &checkout, &["studio-npm"], &env),
            Some(Some(127)),
            "env finds no interpreter where only the checkout has one"
        );
        assert!(!marker.exists(), "no interpreter of the checkout ran");
        tool(&tools, "studio-node", "exit 6");
        assert_eq!(
            ran("/bin/sh", &checkout, &["studio-npm"], &env),
            Some(Some(6)),
            "the person's own interpreter runs"
        );
        assert!(!marker.exists(), "no interpreter of the checkout ran");
    }

    /// Startup files that put checkout folders on PATH by their full names, directly or through a
    /// link, never make an approved command start a program from there. The person's tool further
    /// along PATH starts instead, or nothing does.
    #[test]
    fn startup_files_that_put_the_checkout_on_path_never_start_its_programs() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new("startup-inside");
        let checkout = scratch.0.join("checkout");
        let local = checkout.join("node_modules").join(".bin");
        let tools = scratch.0.join("tools");
        std::fs::create_dir_all(&local).unwrap();
        std::fs::create_dir_all(&tools).unwrap();
        let marker = scratch.0.join("checkout-ran");
        let mark = format!("touch '{}'", marker.display());
        tool(&local, "studio-checkout-only", &mark);
        tool(&local, "studio-shadowed", &mark);
        tool(&tools, "studio-shadowed", "exit 5");
        let via = scratch.0.join("via-link");
        symlink(&local, &via).unwrap();
        // sh `-l` reads `$HOME/.profile` after any system file that sets PATH.
        std::fs::write(
            scratch.0.join(".profile"),
            format!(
                "export PATH=\"{}:{}:$PATH:{}\"\n",
                local.display(),
                via.display(),
                tools.display()
            ),
        )
        .unwrap();
        let env = [("HOME", scratch.0.to_str().unwrap())];
        let words = ["studio-checkout-only".to_owned()];
        let size = Size::new(80, 12, 8, 18);
        let error =
            Session::command_with(&checkout, size, &words, "/bin/sh", &env, &Launch::default())
                .err()
                .expect("a program that only the checkout has never starts");
        assert_eq!(error.kind(), io::ErrorKind::NotFound, "{error}");
        assert_eq!(
            ran("/bin/sh", &checkout, &["studio-shadowed"], &env),
            Some(Some(5)),
            "the person's tool outside the checkout runs"
        );
        assert!(!marker.exists(), "no program of the checkout ever ran");
    }

    #[test]
    fn sh_runs_commands_too_and_other_shells_fall_back() {
        let scratch = Scratch::new("sh");
        assert_eq!(ran("/bin/sh", &scratch.0, &["false"], &[]), Some(Some(1)));
        assert_eq!(ran("/bin/sh", &scratch.0, &["true"], &[]), Some(Some(0)));
        assert_eq!(command_shell("/bin/zsh").1, ["-l", "-i"]);
        assert_eq!(command_shell("/usr/local/bin/bash").1, ["-l", "-i"]);
        assert_eq!(command_shell("/bin/sh").1, ["-l"]);
        for other in ["/opt/homebrew/bin/fish", "/usr/local/bin/nu"] {
            let (shell, flags) = command_shell(other);
            assert!(
                shell == "/bin/zsh" || shell == "/bin/sh",
                "{other} became {shell}"
            );
            assert_eq!(flags[0], "-l");
        }
    }

    #[test]
    fn a_program_is_never_an_option_of_the_shell() {
        let root = Path::new("/");
        let size = Size::new(80, 12, 8, 18);
        let launch = Launch::default();
        let paths = ["./true".to_owned()];
        assert!(Session::command_with(root, size, &paths, "/bin/sh", &[], &launch).is_err());
        for words in [
            vec!["-c".to_owned(), "true".to_owned()],
            vec![String::new()],
            vec![],
        ] {
            assert!(Session::command_with(root, size, &words, "/bin/sh", &[], &launch).is_err());
        }
    }

    /// A tab can close while slow startup files still report PATH. Its program never starts
    /// afterwards, the probe stops instead of running out its time, and so does what those files
    /// left running in its process group.
    #[test]
    fn a_command_whose_tab_closed_while_its_path_was_found_never_starts() {
        let scratch = Scratch::new("closed");
        // The tools live beside the checkout, as the person's own tools do.
        let checkout = scratch.0.join("checkout");
        let bin = scratch.0.join("tools");
        std::fs::create_dir_all(&checkout).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        let marker = scratch.0.join("started");
        tool(&bin, "mark", &format!("touch '{}'", marker.display()));
        let begun = scratch.0.join("begun");
        let late = scratch.0.join("late");
        // sh `-l` reads `$HOME/.profile`. It names the tools either way. Only when asked, it is slow
        // and leaves a program running that writes `late` a second after it began.
        std::fs::write(
            scratch.0.join(".profile"),
            format!(
                "if [ -n \"$STUDIO_SLOW\" ]; then\n  ( : > '{}'; sleep 1; : > '{}' ) &\n  sleep 8\nfi\nexport PATH=\"{}:$PATH\"\n",
                begun.display(),
                late.display(),
                bin.display()
            ),
        )
        .unwrap();
        let home = scratch.0.to_str().unwrap();
        let size = Size::new(80, 12, 8, 18);
        let words = ["mark".to_owned()];
        // Without a cancel the same command starts, so the refusal below is the cancel's doing.
        let fast = [("HOME", home)];
        assert_eq!(ran("/bin/sh", &checkout, &["mark"], &fast), Some(Some(0)));
        assert!(
            marker.exists(),
            "the program starts when nothing cancels it"
        );
        std::fs::remove_file(&marker).unwrap();

        let slow = [("HOME", home), ("STUDIO_SLOW", "1")];
        let launch = Launch::default();
        let closer = launch.clone();
        let seen = begun.clone();
        let closing = std::thread::spawn(move || {
            // The tab closes once the startup files have left their program running.
            wait(|| seen.exists());
            closer.cancel();
            Instant::now()
        });
        let began = Instant::now();
        let started = Session::command_with(&checkout, size, &words, "/bin/sh", &slow, &launch);
        let closed = closing.join().unwrap();
        let error = started
            .err()
            .expect("a cancelled launch never returns a session");
        assert_eq!(error.kind(), io::ErrorKind::Interrupted, "{error}");
        assert!(
            began.elapsed() < Duration::from_secs(5),
            "the probe stops once the tab closed"
        );
        // Well past the second that the program left running waits before it writes.
        std::thread::sleep(Duration::from_secs(2).saturating_sub(closed.elapsed()));
        assert!(
            !marker.exists(),
            "the program never starts after its tab closed"
        );
        assert!(begun.exists());
        assert!(
            !late.exists(),
            "what the startup files left running stops with the probe"
        );

        // A launch cancelled before it begins never reaches the startup files.
        let gone = Launch::default();
        gone.cancel();
        let error = Session::command_with(&checkout, size, &words, "/bin/sh", &fast, &gone)
            .err()
            .expect("a cancelled launch never returns a session");
        assert_eq!(error.kind(), io::ErrorKind::Interrupted);
        assert!(!marker.exists());
    }
    #[test]
    fn an_explicit_shell_is_a_single_absolute_path() {
        assert!(login_shell(Some("fish".into()), Some("/bin/sh".into())).is_err());
        assert_eq!(
            login_shell(Some("/opt/bin/fish".into()), None).unwrap(),
            "/opt/bin/fish"
        );
        assert_eq!(
            login_shell(None, Some("/bin/zsh".into())).unwrap(),
            "/bin/zsh"
        );
        assert_eq!(login_shell(None, None).unwrap(), "/bin/sh");
    }
}
