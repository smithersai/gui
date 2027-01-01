//! Local-only terminal sessions. The PTY reader feeds Alacritty directly. A slow or hidden
//! window can miss redraws without dropping bytes or queuing a copy of the transcript.
#![cfg(unix)]
#![forbid(unsafe_code)]

mod colors;
mod input;

use std::io;
use std::path::Path;
use std::sync::{Arc, OnceLock};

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
}

impl EventListener for ArcEvents {
    fn send_event(&self, event: Event) {
        let message = match event {
            Event::Wakeup | Event::Exit => {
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

impl Session {
    /// Call on a worker. The receiver closes once the PTY exits, including reader failures.
    pub fn open(root: &Path, size: Size) -> io::Result<(Self, Receiver<()>)> {
        let shell = login_shell(
            std::env::var("SMITHERS_TERMINAL_SHELL").ok(),
            std::env::var("SHELL").ok(),
        )?;
        Self::spawn(root, size, tty::Shell::new(shell, vec!["-l".into()]))
    }

    fn spawn(root: &Path, size: Size, shell: tty::Shell) -> io::Result<(Self, Receiver<()>)> {
        if !root.is_absolute() || !root.is_dir() {
            return Err(io::Error::other("Terminal directory is unavailable"));
        }
        let options = tty::Options {
            shell: Some(shell),
            working_directory: Some(root.into()),
            env: [
                ("TERM".into(), "xterm-256color".into()),
                ("COLORTERM".into(), "truecolor".into()),
                ("TERM_PROGRAM".into(), "Smithers Studio".into()),
                ("PWD".into(), root.to_string_lossy().into_owned()),
            ]
            .into(),
            ..Default::default()
        };
        let pty = tty::new(&options, size.window(), 0)?;
        let (redraw, rx) = bounded(1);
        let events = Arc::new(Events {
            redraw,
            writer: OnceLock::new(),
            size: std::sync::Mutex::new(size),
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
