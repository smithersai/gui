//! Reach: jump, return, label, chord and follow. This is the navigation half of the Working Set.
//!
//! All of it is ephemeral and pure. The page supplies a monotonic clock in milliseconds, whether a
//! text field has focus, and its own location type. A jump can therefore hold the page's
//! orientation capture, which is the task, part, caret and draft caret. Nothing here reads files,
//! sends, approves or executes. Go and the label overlay move focus or selection, and Follow only
//! asks the page to read through its approved reader.

use std::collections::BTreeSet;

use super::items::snippet_of;
use crate::surface::layout::Rect;
use crate::surface::slots::{Chord, RESERVED};

/// The jumps that one task remembers.
pub const JUMPS: usize = 100;
/// The tasks whose jumps are kept. The task used least recently is forgotten first.
pub const TASKS: usize = 32;
/// How far Go looks above and below for a line that moved.
pub const REANCHOR_LINES: usize = 50;
/// Label characters when the person chose none. `m` and `s` start Mark and Swap, so they are
/// never label characters.
pub const ALPHABET: &str = "fjdkalghrueiwoqptyvbcnxz";
/// A started key sequence waits this long before its hint sheet appears.
pub const HINT_MS: u64 = 400;
/// Follow waits this long after the selection last moved before it reads.
pub const FOLLOW_MS: u64 = 150;

/// Longer part ids and row keys get no label.
const ID_BYTES: usize = 256;
/// Distinct label characters. Two of them label 1,024 targets.
const LETTERS: usize = 32;
/// Keys in one sequence.
const STEPS: usize = 4;
/// Sequences in one Surface.
const SEQUENCES: usize = 64;

/// One task's jumplist. It behaves like a stack, so a new jump drops the entries ahead of the
/// cursor. It never holds two equal neighbours and never more than [`JUMPS`] entries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Jumplist<L> {
    entries: Vec<L>,
    cursor: usize,
}

impl<L> Default for Jumplist<L> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            cursor: 0,
        }
    }
}

impl<L: Clone + PartialEq> Jumplist<L> {
    /// Oldest first.
    pub fn entries(&self) -> &[L] {
        &self.entries
    }

    /// The entry being visited, or `entries().len()` at the newest position.
    pub fn cursor(&self) -> usize {
        self.cursor
    }

    /// Records where a Go starts.
    pub fn push(&mut self, from: L) {
        self.entries.truncate(self.cursor);
        if self.entries.last() != Some(&from) {
            self.entries.push(from);
        }
        self.trim();
        self.cursor = self.entries.len();
    }

    /// ⌃− returns the previous location. At the newest position `here` is kept first, so
    /// [`forward`](Self::forward) can come back to it. With nothing older it changes nothing,
    /// so a later ⌃− from somewhere else still finds every entry.
    pub fn back(&mut self, here: L) -> Option<L> {
        if self.cursor < self.entries.len() {
            let previous = self.cursor.checked_sub(1)?;
            self.cursor = previous;
            return self.entries.get(previous).cloned();
        }
        if self.entries.is_empty() {
            return None;
        }
        if self.entries.last() != Some(&here) {
            self.entries.push(here);
            self.trim();
        }
        let previous = self.entries.len().checked_sub(2)?;
        self.cursor = previous;
        self.entries.get(previous).cloned()
    }

    /// ⌃⇧− returns the next location after [`back`](Self::back).
    pub fn forward(&mut self) -> Option<L> {
        let next = self.cursor.saturating_add(1);
        let entry = self.entries.get(next)?.clone();
        self.cursor = next;
        Some(entry)
    }

    /// Drops entries the page can no longer reach, such as a closed task part. The cursor stays
    /// on the same location, or moves to the nearest newer one when its own entry went away.
    pub fn retain(&mut self, mut keep: impl FnMut(&L) -> bool) {
        let old = std::mem::take(&mut self.entries);
        let visiting = self.cursor;
        let mut cursor = None;
        for (i, entry) in old.into_iter().enumerate() {
            let kept = keep(&entry);
            let repeat = kept && self.entries.last() == Some(&entry);
            if i == visiting {
                cursor = Some(if repeat {
                    self.entries.len().saturating_sub(1)
                } else {
                    self.entries.len()
                });
            }
            if kept && !repeat {
                self.entries.push(entry);
            }
        }
        self.cursor = cursor.unwrap_or(self.entries.len()).min(self.entries.len());
    }

    fn trim(&mut self) {
        let excess = self.entries.len().saturating_sub(JUMPS);
        if excess > 0 {
            self.entries.drain(..excess);
            self.cursor = self.cursor.saturating_sub(excess);
        }
    }
}

/// Per-task jumplists and the traversal bookmark. Both are ephemeral. The workspace keeps them
/// with its orientation capture and never writes them to disk.
#[derive(Clone, Debug)]
pub struct Reach<L> {
    /// Least recently used first.
    tasks: Vec<(String, Jumplist<L>)>,
    bookmark: Option<L>,
}

impl<L> Default for Reach<L> {
    fn default() -> Self {
        Self {
            tasks: Vec::new(),
            bookmark: None,
        }
    }
}

impl<L: Clone + PartialEq> Reach<L> {
    pub fn jumps(&self, task: &str) -> Option<&Jumplist<L>> {
        self.tasks
            .iter()
            .find(|(t, _)| t == task)
            .map(|(_, list)| list)
    }

    /// Go records where it starts. A deliberate Go also ends any traversal, so Esc no longer
    /// returns to the traversal's origin.
    pub fn go(&mut self, task: &str, from: L) {
        self.bookmark = None;
        self.list(task).push(from);
    }

    /// A traversal step such as F2 or a label jump. The first step keeps `from` as the bookmark
    /// and as one jump. Later steps keep nothing, so a long traversal costs one jump.
    pub fn traverse(&mut self, task: &str, from: L) {
        if self.bookmark.is_none() {
            self.bookmark = Some(from.clone());
            self.list(task).push(from);
        }
    }

    /// Where Esc returns after a traversal. It also ends the traversal, so a second Esc does
    /// nothing.
    pub fn escape(&mut self) -> Option<L> {
        self.bookmark.take()
    }

    /// The person typed or clicked somewhere, so the traversal is over and Esc means Esc again.
    pub fn settle(&mut self) {
        self.bookmark = None;
    }

    pub fn bookmark(&self) -> Option<&L> {
        self.bookmark.as_ref()
    }

    /// ⌃− in a task. A task without jumps has nothing to return to, and no other task's jumps
    /// are forgotten to make room for it.
    pub fn back(&mut self, task: &str, here: L) -> Option<L> {
        self.bookmark = None;
        self.known(task)?.back(here)
    }

    pub fn forward(&mut self, task: &str) -> Option<L> {
        self.bookmark = None;
        self.known(task)?.forward()
    }

    /// See [`Jumplist::retain`].
    pub fn retain(&mut self, task: &str, keep: impl FnMut(&L) -> bool) {
        if let Some((_, list)) = self.tasks.iter_mut().find(|(t, _)| t == task) {
            list.retain(keep);
        }
    }

    /// Forgets a task that was closed or removed.
    pub fn forget(&mut self, task: &str) {
        self.tasks.retain(|(t, _)| t != task);
    }

    /// The jumps of a task that has some, made the most recently used.
    fn known(&mut self, task: &str) -> Option<&mut Jumplist<L>> {
        let i = self.tasks.iter().position(|(t, _)| t == task)?;
        self.tasks[i..].rotate_left(1);
        self.tasks.last_mut().map(|(_, list)| list)
    }

    fn list(&mut self, task: &str) -> &mut Jumplist<L> {
        match self.tasks.iter().position(|(t, _)| t == task) {
            Some(i) => self.tasks[i..].rotate_left(1),
            None => {
                if self.tasks.len() >= TASKS {
                    self.tasks.remove(0);
                }
                self.tasks.push((task.to_owned(), Jumplist::default()));
            }
        }
        let last = self.tasks.len() - 1;
        &mut self.tasks[last].1
    }
}

/// Finds the line that still holds `snippet`, starting at the 0-based `line` and widening up to
/// [`REANCHOR_LINES`] above and below. Only the first line of the snippet counts, and both sides
/// compare in the form of [`snippet_of`], exactly as [`super::items::reanchor`] compares an
/// item's stored snippet. So tabs, long lines and hidden characters match either way. The
/// nearest match wins and a tie goes to the line above. A blank snippet cannot be found again,
/// so it keeps `line` while that line exists. `None` means the item is stale and nothing should
/// jump.
pub fn reanchor(text: &str, line: usize, snippet: &str) -> Option<usize> {
    let wanted = snippet_of(snippet.lines().next().unwrap_or(""));
    let start = line.saturating_sub(REANCHOR_LINES);
    let at = line - start;
    let window: Vec<&str> = text
        .lines()
        .skip(start)
        .take(at + REANCHOR_LINES + 1)
        .collect();
    if wanted.is_empty() {
        return window.get(at).map(|_| line);
    }
    for distance in 0..=REANCHOR_LINES {
        let above = at.checked_sub(distance);
        let below = (distance > 0).then_some(at + distance);
        for index in [above, below].into_iter().flatten() {
            if window.get(index).is_some_and(|l| snippet_of(l) == wanted) {
                return Some(start + index);
            }
        }
    }
    None
}

/// Something the label overlay can reach.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Target {
    /// A drawn layout leaf, by its node id.
    Part(String),
    /// A list row, by its item key.
    Row(String),
}

impl Target {
    pub fn id(&self) -> &str {
        match self {
            Self::Part(id) | Self::Row(id) => id,
        }
    }
}

/// What a key did in the label overlay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The overlay stays open and waits for more keys.
    Waiting,
    /// Focus this part. The overlay closes.
    Focus(String),
    /// A row joined or left the selection. The overlay stays open.
    Toggled { key: String, selected: bool },
    /// `m` and a part label marked that part, or cleared the mark when it was already marked.
    Marked(Option<String>),
    /// `s` and a part label. Swap `part` with `marked`, or with the focused part when nothing is
    /// marked. The overlay closes. `s` and the marked part's own label waits instead.
    Swap {
        part: String,
        marked: Option<String>,
    },
    /// ↩ gathers these row keys in the order they were selected. The overlay closes.
    Gather(Vec<String>),
    /// Esc gathers nothing. The overlay closes and focus goes back.
    Cancel,
}

impl Outcome {
    pub fn closes(&self) -> bool {
        matches!(
            self,
            Self::Focus(_) | Self::Swap { .. } | Self::Gather(_) | Self::Cancel
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verb {
    Go,
    Mark,
    Swap,
}

/// The `⌘;` label overlay. Labels are two characters, assigned once when it opens and frozen
/// after, so a list that reorders underneath keeps every label on its key. It is modal while
/// open, so it takes every key, and it is ephemeral.
#[derive(Clone, Debug)]
pub struct Labels {
    letters: Vec<char>,
    labels: Vec<(String, Target)>,
    first: Option<char>,
    verb: Verb,
    selected: Vec<String>,
    marked: Option<String>,
}

impl Labels {
    /// Labels the visible parts and then the visible rows, in the order given. Duplicates, empty
    /// ids and ids over 256 bytes get no label, and neither does anything past the square of
    /// the alphabet. The alphabet drops `m`, `s`, repeats and characters that are not printable
    /// ASCII, and falls back to [`ALPHABET`] when fewer than two remain.
    pub fn open(
        alphabet: &str,
        parts: impl IntoIterator<Item = impl Into<String>>,
        rows: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        let letters = letters(alphabet);
        let mut seen = BTreeSet::new();
        let labels = parts
            .into_iter()
            .map(|p| Target::Part(p.into()))
            .chain(rows.into_iter().map(|r| Target::Row(r.into())))
            .filter(|t| !t.id().is_empty() && t.id().len() <= ID_BYTES && seen.insert(t.clone()))
            .take(letters.len() * letters.len())
            .enumerate()
            .map(|(i, target)| {
                let pair = [letters[i / letters.len()], letters[i % letters.len()]];
                (pair.iter().collect::<String>(), target)
            })
            .collect();
        Self {
            letters,
            labels,
            first: None,
            verb: Verb::Go,
            selected: Vec::new(),
            marked: None,
        }
    }

    /// Every label with its target, in the order they were given.
    pub fn entries(&self) -> &[(String, Target)] {
        &self.labels
    }

    pub fn label(&self, target: &Target) -> Option<&str> {
        self.labels
            .iter()
            .find(|(_, t)| t == target)
            .map(|(l, _)| l.as_str())
    }

    /// The first character typed so far, so the overlay can dim labels that no longer match.
    pub fn typed(&self) -> Option<char> {
        self.first
    }

    /// Row keys in the order they were selected.
    pub fn selected(&self) -> &[String] {
        &self.selected
    }

    pub fn marked(&self) -> Option<&str> {
        self.marked.as_deref()
    }

    /// The tag on a labelled part, with its label, its number among parts and its size, such as
    /// `fj 2 · 640×480`.
    pub fn badge(&self, part: &str, rect: Rect) -> Option<String> {
        self.labels
            .iter()
            .filter(|(_, t)| matches!(t, Target::Part(_)))
            .enumerate()
            .find(|(_, (_, t))| t.id() == part)
            .map(|(i, (label, _))| {
                format!(
                    "{label} {} · {}×{}",
                    i + 1,
                    rect.w.round() as u32,
                    rect.h.round() as u32
                )
            })
    }

    /// Takes one key by its name, such as `f`, `enter`, `escape` or `backspace`.
    pub fn press(&mut self, key: &str) -> Outcome {
        match key {
            "escape" => return Outcome::Cancel,
            "enter" => return Outcome::Gather(self.selected.clone()),
            "backspace" => {
                self.first = None;
                self.verb = Verb::Go;
                return Outcome::Waiting;
            }
            _ => {}
        }
        let mut chars = key.chars();
        let (Some(c), None) = (chars.next(), chars.next()) else {
            return Outcome::Waiting;
        };
        let c = c.to_ascii_lowercase();
        if self.first.is_none() && (c == 'm' || c == 's') {
            self.verb = if c == 'm' { Verb::Mark } else { Verb::Swap };
            return Outcome::Waiting;
        }
        if !self.letters.contains(&c) {
            return Outcome::Waiting;
        }
        let Some(first) = self.first.take() else {
            if self.labels.iter().any(|(l, _)| l.starts_with(c)) {
                self.first = Some(c);
            }
            return Outcome::Waiting;
        };
        let verb = std::mem::replace(&mut self.verb, Verb::Go);
        let wanted: String = [first, c].iter().collect();
        let Some(target) = self
            .labels
            .iter()
            .find(|(l, _)| *l == wanted)
            .map(|(_, t)| t.clone())
        else {
            return Outcome::Waiting;
        };
        match (verb, target) {
            (Verb::Go, Target::Part(id)) => Outcome::Focus(id),
            (Verb::Go, Target::Row(key)) => {
                let selected = match self.selected.iter().position(|k| *k == key) {
                    Some(i) => {
                        self.selected.remove(i);
                        false
                    }
                    None => {
                        self.selected.push(key.clone());
                        true
                    }
                };
                Outcome::Toggled { key, selected }
            }
            (Verb::Mark, Target::Part(id)) => {
                self.marked = if self.marked.as_ref() == Some(&id) {
                    None
                } else {
                    Some(id)
                };
                Outcome::Marked(self.marked.clone())
            }
            // `s` on the marked part itself swaps nothing. The mark stays, so the person can pick
            // the other part, and the focused part is never swapped by surprise.
            (Verb::Swap, Target::Part(id)) if self.marked.as_ref() == Some(&id) => Outcome::Waiting,
            (Verb::Swap, Target::Part(id)) => Outcome::Swap {
                part: id,
                marked: self.marked.take(),
            },
            (Verb::Mark | Verb::Swap, Target::Row(_)) => Outcome::Waiting,
        }
    }
}

fn letters(alphabet: &str) -> Vec<char> {
    let mut out: Vec<char> = Vec::new();
    for c in alphabet.chars().take(1024).map(|c| c.to_ascii_lowercase()) {
        if out.len() == LETTERS {
            break;
        }
        if c.is_ascii_graphic() && c != 'm' && c != 's' && !out.contains(&c) {
            out.push(c);
        }
    }
    if out.len() < 2 {
        ALPHABET.chars().collect()
    } else {
        out
    }
}

/// One declared key sequence, such as `ctrl-x n`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sequence {
    pub keys: Vec<Chord>,
    pub command: String,
}

/// What a key press did to the sequence state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Press {
    /// Not part of any sequence, so the key goes through.
    Pass,
    /// A sequence started or went on. The key is consumed.
    Waiting,
    /// A sequence finished. Run this command through its normal binding. The key is consumed.
    Run(String),
    /// Esc, or a key that continues no sequence. Nothing runs and the key is consumed.
    Cancel,
}

/// Sequence keybindings and the one sequence in progress. Ephemeral.
#[derive(Clone, Debug, Default)]
pub struct Chords {
    mac: bool,
    sequences: Vec<Sequence>,
    pending: Vec<Chord>,
    since: u64,
}

impl Chords {
    /// Accepts `(keys, command)` pairs such as `("ctrl-x n", "studio.list.next")`. The first key
    /// needs ⌘, Ctrl or ⌥ and may not be reserved. Later keys may be plain. A sequence that
    /// repeats or starts another is refused. Refusals come back as sentences for Settings.
    /// Whether the first key also runs a single-key command is for the page to check.
    pub fn new<'a>(
        mac: bool,
        bindings: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> (Self, Vec<String>) {
        let mut chords = Self {
            mac,
            ..Self::default()
        };
        let mut conflicts = Vec::new();
        for (text, command) in bindings {
            let refused = match parse_sequence(text) {
                Err(why) => Some(why),
                Ok(keys) if keys.first().is_some_and(|k| reserved(k, mac)) => {
                    Some("Studio reserves its first key.".to_owned())
                }
                Ok(keys) => match chords
                    .sequences
                    .iter()
                    .find(|s| s.keys.iter().zip(&keys).all(|(a, b)| same(a, b, mac)))
                {
                    Some(other) => Some(format!(
                        "{} already uses it or starts with it.",
                        other.command
                    )),
                    None if chords.sequences.len() >= SEQUENCES => {
                        Some(format!("A Surface declares at most {SEQUENCES} sequences."))
                    }
                    None => {
                        chords.sequences.push(Sequence {
                            keys,
                            command: command.to_owned(),
                        });
                        None
                    }
                },
            };
            if let Some(why) = refused {
                let shown: String = text.chars().take(64).collect();
                conflicts.push(format!("{command} cannot use {shown}. {why}"));
            }
        }
        (chords, conflicts)
    }

    pub fn sequences(&self) -> &[Sequence] {
        &self.sequences
    }

    /// The keys typed so far.
    pub fn pending(&self) -> &[Chord] {
        &self.pending
    }

    /// Takes one key down. `pressed.secondary` is ⌘ or the Windows key. While a text field,
    /// the composer, an input or the terminal has focus, nothing is intercepted and any started
    /// sequence is dropped.
    pub fn press(&mut self, pressed: &Chord, now: u64, typing: bool) -> Press {
        if typing {
            self.pending.clear();
            return Press::Pass;
        }
        let depth = self.pending.len();
        if depth > 0 && pressed.key == "escape" {
            self.pending.clear();
            return Press::Cancel;
        }
        let mac = self.mac;
        let next = self.sequences.iter().find(|s| {
            s.keys
                .iter()
                .zip(&self.pending)
                .all(|(a, b)| same(a, b, mac))
                && s.keys.get(depth).is_some_and(|k| {
                    k.matches(
                        &pressed.key,
                        mac,
                        pressed.secondary,
                        pressed.control,
                        pressed.alt,
                        pressed.shift,
                    )
                })
        });
        let Some(sequence) = next else {
            if depth == 0 {
                return Press::Pass;
            }
            self.pending.clear();
            return Press::Cancel;
        };
        if sequence.keys.len() == depth + 1 {
            let command = sequence.command.clone();
            self.pending.clear();
            return Press::Run(command);
        }
        let step = sequence.keys[depth].clone();
        self.pending.push(step);
        self.since = now;
        Press::Waiting
    }

    /// Drops a started sequence, for example when focus moves.
    pub fn cancel(&mut self) {
        self.pending.clear();
    }

    /// When the hint sheet is due, so the page can set one timer.
    pub fn hint_at(&self) -> Option<u64> {
        (!self.pending.is_empty()).then_some(self.since.saturating_add(HINT_MS))
    }

    /// Exactly the declared continuations of the started sequence, once it has waited
    /// [`HINT_MS`], in declaration order. A continuation that needs more keys has no command.
    pub fn hint(&self, now: u64) -> Option<Vec<(&Chord, Option<&str>)>> {
        if self.pending.is_empty() || now.saturating_sub(self.since) < HINT_MS {
            return None;
        }
        let depth = self.pending.len();
        let mut out: Vec<(&Chord, Option<&str>)> = Vec::new();
        for s in &self.sequences {
            let Some(key) = s.keys.get(depth) else {
                continue;
            };
            if !s
                .keys
                .iter()
                .zip(&self.pending)
                .all(|(a, b)| same(a, b, self.mac))
            {
                continue;
            }
            let command = (s.keys.len() == depth + 1).then_some(s.command.as_str());
            if !out.iter().any(|(k, _)| same(k, key, self.mac)) {
                out.push((key, command));
            }
        }
        Some(out)
    }
}

/// `ctrl-x n` or `cmd-k shift-t 1`: two to four keys separated by spaces.
pub fn parse_sequence(text: &str) -> Result<Vec<Chord>, String> {
    if text.len() > 64 {
        return Err("The key sequence is too long.".into());
    }
    let words: Vec<&str> = text.split_whitespace().collect();
    if !(2..=STEPS).contains(&words.len()) {
        return Err(format!("A key sequence needs 2 to {STEPS} keys."));
    }
    words
        .iter()
        .enumerate()
        .map(|(i, word)| {
            if i == 0 {
                Chord::parse(word)
            } else {
                continuation(word)
            }
        })
        .collect()
}

/// A later key of a sequence may be plain, because the sequence already took the keyboard.
fn continuation(word: &str) -> Result<Chord, String> {
    if let Ok(chord) = Chord::parse(word) {
        return Ok(chord);
    }
    let (shift, key) = word
        .strip_prefix("shift-")
        .map_or((false, word), |k| (true, k));
    let key = key.to_ascii_lowercase();
    let single = key.chars().count() == 1 && key.chars().all(|c| c.is_ascii_graphic());
    let named = matches!(
        key.as_str(),
        "enter" | "space" | "tab" | "up" | "down" | "left" | "right" | "backspace" | "delete"
    );
    if single || named {
        Ok(Chord {
            secondary: false,
            control: false,
            alt: false,
            shift,
            key,
        })
    } else {
        Err(format!("{word} is not a key."))
    }
}

/// Studio holds this key on this platform. On a Mac ⌃X is free while ⌘X is cut. Off a Mac
/// they are one key, so both are held.
fn reserved(chord: &Chord, mac: bool) -> bool {
    RESERVED
        .iter()
        .filter_map(|r| Chord::parse(r).ok())
        .any(|r| same(&r, chord, mac))
}

/// Two declared keys are the same key. Off a Mac, ⌘ and Ctrl are one modifier.
fn same(a: &Chord, b: &Chord, mac: bool) -> bool {
    let modifiers = if mac {
        a.secondary == b.secondary && a.control == b.control
    } else {
        (a.secondary || a.control) == (b.secondary || b.control)
    };
    a.key == b.key && a.alt == b.alt && a.shift == b.shift && modifiers
}

/// A read that the page should start through its approved reader. Answer with
/// [`Follow::accept`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fetch<K> {
    pub generation: u64,
    pub key: K,
}

/// Follow previews the selected item beside the list while focus stays in the list. Moves are
/// debounced by [`FOLLOW_MS`]. Every move starts a new generation, so a slow read of an earlier
/// selection is dropped. It holds keys only, never file contents, and is ephemeral.
#[derive(Clone, Debug)]
pub struct Follow<K> {
    generation: u64,
    selected: Option<K>,
    due: Option<u64>,
    shown: Option<K>,
    frozen: bool,
}

impl<K> Default for Follow<K> {
    fn default() -> Self {
        Self {
            generation: 0,
            selected: None,
            due: None,
            shown: None,
            frozen: false,
        }
    }
}

impl<K: Clone + PartialEq> Follow<K> {
    /// The selection moved. `None` clears the preview unless it is frozen.
    pub fn select(&mut self, key: Option<K>, now: u64) {
        self.generation = self.generation.wrapping_add(1);
        self.selected = key;
        self.due = None;
        if self.frozen {
            return;
        }
        match &self.selected {
            None => self.shown = None,
            Some(key) if self.shown.as_ref() == Some(key) => {}
            Some(_) => self.due = Some(now.saturating_add(FOLLOW_MS)),
        }
    }

    /// When the page should call [`poll`](Self::poll) next.
    pub fn due(&self) -> Option<u64> {
        self.due
    }

    /// The read to start now, once the selection has rested.
    pub fn poll(&mut self, now: u64) -> Option<Fetch<K>> {
        if self.frozen || now < self.due? {
            return None;
        }
        self.due = None;
        let key = self.selected.clone()?;
        Some(Fetch {
            generation: self.generation,
            key,
        })
    }

    /// Takes a finished read and answers whether to show it. Only the newest generation shows,
    /// and nothing replaces a frozen preview.
    pub fn accept(&mut self, fetch: &Fetch<K>) -> bool {
        if self.frozen
            || fetch.generation != self.generation
            || self.selected.as_ref() != Some(&fetch.key)
        {
            return false;
        }
        self.shown = Some(fetch.key.clone());
        true
    }

    /// Space holds the preview where it is, or lets it follow the selection again. Reads in
    /// flight are dropped either way. Released with nothing selected, the preview clears, as
    /// [`select`](Self::select) would have done. Answers whether it is frozen now.
    pub fn toggle_freeze(&mut self, now: u64) -> bool {
        self.frozen = !self.frozen;
        self.generation = self.generation.wrapping_add(1);
        self.due = None;
        if !self.frozen {
            match &self.selected {
                None => self.shown = None,
                Some(key) if self.shown.as_ref() == Some(key) => {}
                Some(_) => self.due = Some(now),
            }
        }
        self.frozen
    }

    pub fn shown(&self) -> Option<&K> {
        self.shown.as_ref()
    }

    pub fn frozen(&self) -> bool {
        self.frozen
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chord(text: &str) -> Chord {
        Chord::parse(text).or_else(|_| continuation(text)).unwrap()
    }

    fn key(name: &str) -> Chord {
        Chord {
            secondary: false,
            control: false,
            alt: false,
            shift: false,
            key: name.into(),
        }
    }

    fn typed(labels: &mut Labels, label: &str) -> Outcome {
        let mut last = Outcome::Waiting;
        for c in label.chars() {
            last = labels.press(&c.to_string());
        }
        last
    }

    #[test]
    fn go_back_and_forward_walk_the_jumplist_like_a_stack() {
        let mut list = Jumplist::default();
        list.push("A#3");
        assert_eq!(
            list.back("B#2"),
            Some("A#3"),
            "⌃− after Go from A#3 to B#2 restores A#3"
        );
        assert_eq!(list.back("A#3"), None, "nothing is older");
        assert_eq!(list.forward(), Some("B#2"));
        assert_eq!(list.forward(), None);
        assert_eq!(list.back("B#2"), Some("A#3"));
        list.push("A#3");
        assert_eq!(list.entries(), ["A#3"], "a new Go drops what was ahead");
        assert_eq!(list.cursor(), 1);
    }

    #[test]
    fn jumplist_keeps_the_newest_hundred() {
        let mut list = Jumplist::default();
        for i in 0..150 {
            list.push(i);
        }
        assert_eq!(list.entries().len(), JUMPS);
        assert_eq!(list.entries().first(), Some(&50));
        assert_eq!(list.back(150), Some(149));
        assert_eq!(
            list.entries().len(),
            JUMPS,
            "keeping the current place still respects the bound"
        );
        assert_eq!(list.forward(), Some(150));
    }

    #[test]
    fn jumplist_invariants_hold_for_any_sequence_of_moves() {
        let mut list = Jumplist::default();
        let mut seed = 0x2545_f491_u32;
        for _ in 0..20_000 {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            let at = seed % 512;
            match seed % 5 {
                0 | 1 => list.push(at),
                2 => {
                    let newest = list.cursor() == list.entries().len();
                    if list.back(at).is_some() && newest {
                        assert_eq!(
                            list.forward(),
                            Some(at),
                            "forward returns to where back started"
                        );
                    }
                }
                3 => {
                    list.forward();
                }
                _ => list.retain(|l| l % 61 != at % 61),
            }
            assert!(list.entries().len() <= JUMPS);
            assert!(list.cursor() <= list.entries().len());
            assert!(
                list.entries().windows(2).all(|w| w[0] != w[1]),
                "no equal neighbours"
            );
        }
    }

    #[test]
    fn retain_keeps_the_cursor_on_the_same_location() {
        let mut list = Jumplist::default();
        for l in ["a", "b", "a", "c"] {
            list.push(l);
        }
        assert_eq!(list.back("d"), Some("c"));
        assert_eq!(list.back("c"), Some("a"));
        list.retain(|l| *l != "b");
        assert_eq!(
            list.entries(),
            ["a", "c", "d"],
            "the neighbours that met are merged"
        );
        assert_eq!(list.cursor(), 0);
        assert_eq!(list.forward(), Some("c"));
        list.retain(|l| *l != "c");
        assert_eq!(list.entries(), ["a", "d"]);
        assert_eq!(
            list.entries().get(list.cursor()),
            Some(&"d"),
            "a removed entry moves the cursor newer"
        );
    }

    #[test]
    fn escape_returns_to_where_a_traversal_began_once() {
        let mut reach = Reach::default();
        reach.traverse("t1", "draft@4");
        reach.traverse("t1", "approval");
        reach.traverse("t2", "note");
        assert_eq!(reach.bookmark(), Some(&"draft@4"));
        assert_eq!(reach.escape(), Some("draft@4"));
        assert_eq!(reach.escape(), None, "a second Esc does nothing");
        assert_eq!(
            reach.jumps("t1").map(Jumplist::entries),
            Some(&["draft@4"][..]),
            "a traversal costs one jump"
        );
        assert!(reach.jumps("t2").is_none());
        reach.traverse("t1", "x");
        reach.go("t1", "y");
        assert_eq!(reach.escape(), None, "a deliberate Go ends the traversal");
        reach.traverse("t1", "z");
        reach.settle();
        assert_eq!(reach.escape(), None, "typing ends the traversal");
    }

    #[test]
    fn jumps_are_per_task_and_the_least_recent_task_is_forgotten() {
        let mut reach = Reach::default();
        for i in 0..TASKS {
            reach.go(&format!("t{i}"), i);
        }
        reach.go("t0", 100);
        reach.go("new", 0);
        assert!(reach.jumps("t0").is_some(), "t0 was used recently");
        assert!(reach.jumps("t1").is_none(), "t1 was used least recently");
        assert_eq!(reach.back("t0", 7), Some(100));
        assert_eq!(reach.back("t5", 7), Some(5), "tasks never share jumps");
        reach.retain("t5", |l| *l != 5);
        assert_eq!(reach.back("t5", 7), None);
        reach.forget("t5");
        assert!(reach.jumps("t5").is_none());
    }

    #[test]
    fn reanchor_follows_a_moved_line_and_marks_a_deleted_one_stale() {
        let text = "fn a() {}\nlet x = 1;\nfail();\n";
        assert_eq!(reanchor(text, 2, "fail();"), Some(2));
        let moved = "// one\n// two\nfn a() {}\nlet x = 1;\n    fail();\n";
        assert_eq!(
            reanchor(moved, 2, "  fail();  "),
            Some(4),
            "two lines inserted above"
        );
        assert_eq!(
            reanchor("fn a() {}\nlet x = 1;\n", 2, "fail();"),
            None,
            "deleted"
        );
        let far = format!("{}fail();\n", "\n".repeat(REANCHOR_LINES + 3));
        assert_eq!(
            reanchor(&far, 2, "fail();"),
            None,
            "farther than the window"
        );
        let near = format!("{}fail();\n", "\n".repeat(REANCHOR_LINES + 2));
        assert_eq!(
            reanchor(&near, 2, "fail();"),
            Some(REANCHOR_LINES + 2),
            "at the edge of the window"
        );
        assert_eq!(
            reanchor("x\nfail\ny\nfail\n", 2, "fail"),
            Some(1),
            "a tie goes above"
        );
        assert_eq!(
            reanchor(text, 2, "fail();\nignored"),
            Some(2),
            "only the first snippet line counts"
        );
        assert_eq!(reanchor(text, 1, "   "), Some(1));
        assert_eq!(reanchor(text, 9, ""), None);
        assert_eq!(
            reanchor(text, usize::MAX, "fail();"),
            None,
            "a wild line number cannot overflow"
        );
    }

    #[test]
    fn frozen_labels_gather_exactly_the_original_keys() {
        let rows = ["fail:a", "ok:b", "fail:c"];
        let mut labels = Labels::open(ALPHABET, ["/layouts/wide/root/children/0"], rows);
        let label =
            |labels: &Labels, key: &str| labels.label(&Target::Row(key.into())).unwrap().to_owned();
        let (a, c) = (label(&labels, "fail:a"), label(&labels, "fail:c"));
        assert_eq!(
            typed(&mut labels, &a),
            Outcome::Toggled {
                key: "fail:a".into(),
                selected: true
            }
        );
        assert_eq!(
            typed(&mut labels, &c.to_uppercase()),
            Outcome::Toggled {
                key: "fail:c".into(),
                selected: true
            }
        );
        assert_eq!(
            label(&labels, "fail:a"),
            a,
            "labels never move once assigned"
        );
        let outcome = labels.press("enter");
        assert!(outcome.closes());
        assert_eq!(
            outcome,
            Outcome::Gather(vec!["fail:a".into(), "fail:c".into()])
        );
        assert_eq!(
            typed(&mut labels, &a),
            Outcome::Toggled {
                key: "fail:a".into(),
                selected: false
            }
        );
        assert_eq!(labels.selected(), ["fail:c"]);
        let escape = labels.press("escape");
        assert_eq!(escape, Outcome::Cancel, "Esc gathers nothing");
        assert!(escape.closes());
    }

    #[test]
    fn part_labels_focus_mark_and_swap_but_rows_cannot_be_swapped() {
        let mut labels = Labels::open(ALPHABET, ["p1", "p2", "p3"], ["row"]);
        let label = |labels: &Labels, target: Target| labels.label(&target).unwrap().to_owned();
        let (p1, p2, p3) = (
            label(&labels, Target::Part("p1".into())),
            label(&labels, Target::Part("p2".into())),
            label(&labels, Target::Part("p3".into())),
        );
        let row = label(&labels, Target::Row("row".into()));
        assert_eq!(labels.press("m"), Outcome::Waiting);
        assert_eq!(typed(&mut labels, &p2), Outcome::Marked(Some("p2".into())));
        assert_eq!(labels.marked(), Some("p2"));
        assert_eq!(labels.press("m"), Outcome::Waiting);
        assert_eq!(
            typed(&mut labels, &row),
            Outcome::Waiting,
            "a row cannot be marked"
        );
        assert!(
            labels.selected().is_empty(),
            "and is not selected by accident"
        );
        labels.press("s");
        let swap = typed(&mut labels, &p3);
        assert_eq!(
            swap,
            Outcome::Swap {
                part: "p3".into(),
                marked: Some("p2".into())
            }
        );
        assert!(swap.closes());
        labels.press("s");
        assert_eq!(
            typed(&mut labels, &p1),
            Outcome::Swap {
                part: "p1".into(),
                marked: None
            },
            "no mark swaps with the focused part"
        );
        let first = p1.chars().next().unwrap().to_string();
        labels.press(&first);
        assert_eq!(labels.typed(), p1.chars().next());
        assert_eq!(labels.press("backspace"), Outcome::Waiting);
        assert_eq!(labels.typed(), None);
        assert_eq!(typed(&mut labels, &p1), Outcome::Focus("p1".into()));
        assert_eq!(
            labels.press("shift-tab"),
            Outcome::Waiting,
            "named keys do nothing"
        );
    }

    #[test]
    fn the_alphabet_is_configurable_and_bounds_the_labels() {
        let labels = Labels::open("aAm s\u{7}b", ["p1", "p1", ""], ["r1", "r2", "r3", "r4"]);
        let shown: Vec<&str> = labels.entries().iter().map(|(l, _)| l.as_str()).collect();
        assert_eq!(
            shown,
            ["aa", "ab", "ba", "bb"],
            "m, s, repeats and controls are dropped"
        );
        assert_eq!(labels.label(&Target::Part("p1".into())), Some("aa"));
        assert_eq!(labels.label(&Target::Row("r3".into())), Some("bb"));
        assert_eq!(
            labels.label(&Target::Row("r4".into())),
            None,
            "past the square of the alphabet"
        );
        let fallback = Labels::open("m", ["p"], Vec::<String>::new());
        assert_eq!(
            fallback.entries().first().map(|(l, _)| l.as_str()),
            Some("ff")
        );
        let long = "x".repeat(ID_BYTES + 1);
        assert!(
            Labels::open(ALPHABET, [long], Vec::<String>::new())
                .entries()
                .is_empty()
        );
    }

    #[test]
    fn part_badges_show_the_label_number_and_size() {
        let labels = Labels::open(ALPHABET, ["p1", "p2"], ["row"]);
        let rect = Rect {
            x: 0.,
            y: 0.,
            w: 640.,
            h: 480.4,
        };
        assert_eq!(labels.badge("p2", rect).as_deref(), Some("fj 2 · 640×480"));
        assert_eq!(labels.badge("row", rect), None);
    }

    #[test]
    fn a_sequence_hints_exactly_its_declared_continuations_after_400_ms() {
        let (mut chords, conflicts) = Chords::new(
            true,
            [
                ("ctrl-x n", "list.next"),
                ("ctrl-x p", "list.previous"),
                ("ctrl-x r v", "reach.view"),
            ],
        );
        assert!(conflicts.is_empty(), "{conflicts:?}");
        assert_eq!(chords.press(&chord("ctrl-x"), 1_000, false), Press::Waiting);
        assert_eq!(chords.hint(1_399), None);
        assert_eq!(chords.hint_at(), Some(1_400));
        let listed: Vec<(String, Option<&str>)> = chords
            .hint(1_400)
            .unwrap()
            .into_iter()
            .map(|(k, c)| (k.label(true), c))
            .collect();
        assert_eq!(
            listed,
            [
                ("N".to_owned(), Some("list.next")),
                ("P".to_owned(), Some("list.previous")),
                ("R".to_owned(), None)
            ]
        );
        assert_eq!(chords.press(&chord("r"), 1_500, false), Press::Waiting);
        assert_eq!(chords.hint(1_899), None, "each key restarts the wait");
        assert_eq!(chords.hint(1_900).map(|h| h.len()), Some(1));
        assert_eq!(
            chords.press(&chord("v"), 2_000, false),
            Press::Run("reach.view".into())
        );
        assert!(chords.pending().is_empty());
        assert_eq!(chords.hint_at(), None);
    }

    #[test]
    fn escape_or_a_stray_key_cancels_and_dispatches_nothing() {
        let (mut chords, _) = Chords::new(true, [("ctrl-x n", "list.next")]);
        assert_eq!(
            chords.press(&key("escape"), 0, false),
            Press::Pass,
            "Esc alone is not ours"
        );
        chords.press(&chord("ctrl-x"), 0, false);
        assert_eq!(chords.press(&key("escape"), 10, false), Press::Cancel);
        assert!(chords.pending().is_empty());
        assert_eq!(chords.hint(1_000), None);
        chords.press(&chord("ctrl-x"), 0, false);
        assert_eq!(
            chords.press(&chord("q"), 10, false),
            Press::Cancel,
            "a stray key is swallowed"
        );
        assert_eq!(
            chords.press(&chord("n"), 20, false),
            Press::Pass,
            "and the sequence is over"
        );
        assert_eq!(chords.press(&chord("ctrl-y"), 30, false), Press::Pass);
    }

    #[test]
    fn typing_focus_is_never_intercepted() {
        let (mut chords, _) = Chords::new(true, [("ctrl-x n", "list.next")]);
        assert_eq!(
            chords.press(&chord("ctrl-x"), 0, true),
            Press::Pass,
            "the terminal keeps ⌃X"
        );
        chords.press(&chord("ctrl-x"), 0, false);
        assert_eq!(
            chords.press(&chord("n"), 10, true),
            Press::Pass,
            "focus moved into the composer"
        );
        assert!(chords.pending().is_empty());
    }

    #[test]
    fn reserved_repeated_and_overlapping_sequences_are_refused() {
        let bindings = [
            ("cmd-k x", "a"),
            ("ctrl-x n", "b"),
            ("ctrl-x n", "c"),
            ("ctrl-x", "d"),
            ("ctrl-x n q", "e"),
            ("x n", "f"),
            ("ctrl-x escape", "g"),
            ("ctrl-x shift-n", "h"),
        ];
        let (chords, conflicts) = Chords::new(true, bindings);
        let kept: Vec<&str> = chords
            .sequences()
            .iter()
            .map(|s| s.command.as_str())
            .collect();
        assert_eq!(kept, ["b", "h"]);
        assert_eq!(conflicts.len(), 6, "{conflicts:?}");
        assert!(conflicts[0].starts_with("a cannot use cmd-k x."));
        let (chords, conflicts) = Chords::new(
            false,
            [("cmd-j n", "a"), ("ctrl-j n", "b"), ("ctrl-x n", "c")],
        );
        assert_eq!(
            (chords.sequences().len(), conflicts.len()),
            (1, 2),
            "off a Mac ⌘ and Ctrl are one key, so ⌃X is cut"
        );
    }

    #[test]
    fn follow_debounces_moves_and_shows_only_the_newest_read() {
        let mut follow = Follow::default();
        follow.select(Some("a"), 0);
        assert_eq!(follow.poll(149), None);
        let first = follow.poll(150).unwrap();
        assert_eq!(follow.poll(151), None, "one read per rest");
        follow.select(Some("b"), 160);
        follow.select(Some("c"), 170);
        assert_eq!(follow.due(), Some(170 + FOLLOW_MS));
        let third = follow.poll(320).unwrap();
        assert_eq!(third.key, "c");
        assert!(follow.accept(&third));
        assert!(
            !follow.accept(&first),
            "the first read took 500 ms and is dropped"
        );
        assert_eq!(follow.shown(), Some(&"c"));
        follow.select(Some("c"), 400);
        assert_eq!(follow.due(), None, "the shown item is not read again");
        follow.select(None, 500);
        assert_eq!(follow.shown(), None);
    }

    #[test]
    fn a_frozen_preview_holds_until_released() {
        let mut follow = Follow::default();
        follow.select(Some("a"), 0);
        let a = follow.poll(150).unwrap();
        assert!(follow.accept(&a));
        follow.select(Some("b"), 160);
        let b = follow.poll(310).unwrap();
        assert!(follow.toggle_freeze(320));
        assert!(
            !follow.accept(&b),
            "a read in flight does not replace a frozen preview"
        );
        follow.select(Some("c"), 330);
        follow.select(None, 340);
        assert_eq!(follow.poll(10_000), None);
        assert_eq!(follow.shown(), Some(&"a"));
        follow.select(Some("d"), 350);
        assert!(!follow.toggle_freeze(400));
        assert!(!follow.frozen());
        let d = follow.poll(400).unwrap();
        assert_eq!(
            d.key, "d",
            "releasing follows the current selection at once"
        );
        assert!(follow.accept(&d));
    }

    #[test]
    fn back_with_nothing_older_changes_nothing() {
        let mut list = Jumplist::default();
        assert_eq!(list.back("A"), None);
        assert!(list.entries().is_empty(), "an empty list stays empty");
        list.push("A");
        assert_eq!(list.back("A"), None, "standing on the only jump");
        assert_eq!((list.entries(), list.cursor()), (&["A"][..], 1));
        assert_eq!(
            list.back("B"),
            Some("A"),
            "the jump is still reachable from elsewhere"
        );
        assert_eq!(list.forward(), Some("B"));

        let mut reach = Reach::default();
        reach.traverse("t1", "origin");
        assert_eq!(reach.escape(), Some("origin"));
        assert_eq!(
            reach.back("t1", "origin"),
            None,
            "⌃− at the origin after Esc"
        );
        assert_eq!(
            reach.jumps("t1").map(Jumplist::entries),
            Some(&["origin"][..])
        );
        assert_eq!(reach.back("t1", "moved"), Some("origin"));
        assert_eq!(reach.forward("t1"), Some("moved"));
    }

    #[test]
    fn back_and_forward_in_a_task_without_jumps_forget_no_other_task() {
        let mut reach = Reach::default();
        for i in 0..TASKS {
            reach.go(&format!("t{i}"), i);
        }
        assert_eq!(reach.back("unknown", 7), None);
        assert_eq!(reach.forward("unknown"), None);
        assert!(reach.jumps("unknown").is_none());
        assert!(
            reach.jumps("t0").is_some(),
            "the least recent task keeps its jumps"
        );
        reach.traverse("t0", 0);
        assert_eq!(reach.back("unknown", 7), None);
        assert_eq!(reach.bookmark(), None, "⌃− still ends the traversal");
    }

    #[test]
    fn releasing_a_frozen_preview_with_nothing_selected_clears_it() {
        let mut follow = Follow::default();
        follow.select(Some("a"), 0);
        let a = follow.poll(150).unwrap();
        assert!(follow.accept(&a));
        assert!(follow.toggle_freeze(200));
        follow.select(None, 250);
        assert_eq!(follow.shown(), Some(&"a"), "frozen, it holds");
        assert!(!follow.toggle_freeze(300));
        assert_eq!(
            (follow.frozen(), follow.shown(), follow.due()),
            (false, None, None)
        );

        follow.select(Some("b"), 400);
        let b = follow.poll(550).unwrap();
        assert!(follow.accept(&b));
        follow.toggle_freeze(600);
        follow.toggle_freeze(700);
        assert_eq!(
            (follow.shown(), follow.due()),
            (Some(&"b"), None),
            "the shown item is not read again"
        );
    }

    #[test]
    fn swapping_the_marked_part_with_itself_waits_and_keeps_the_mark() {
        let mut labels = Labels::open(ALPHABET, ["p1", "p2"], Vec::<String>::new());
        let label =
            |labels: &Labels, id: &str| labels.label(&Target::Part(id.into())).unwrap().to_owned();
        let (p1, p2) = (label(&labels, "p1"), label(&labels, "p2"));
        labels.press("m");
        assert_eq!(typed(&mut labels, &p1), Outcome::Marked(Some("p1".into())));
        labels.press("s");
        let itself = typed(&mut labels, &p1);
        assert_eq!(itself, Outcome::Waiting);
        assert!(!itself.closes());
        assert_eq!(labels.marked(), Some("p1"));
        labels.press("s");
        assert_eq!(
            typed(&mut labels, &p2),
            Outcome::Swap {
                part: "p2".into(),
                marked: Some("p1".into())
            }
        );
    }

    #[test]
    fn reanchor_compares_lines_in_the_form_items_store() {
        let text = "fn a() {}\nlet\tx =\t1;\n";
        assert_eq!(
            reanchor(text, 1, &snippet_of("let\tx =\t1;")),
            Some(1),
            "tabs stored as spaces"
        );
        assert_eq!(
            reanchor(text, 0, "let\tx =\t1;"),
            Some(1),
            "a raw snippet still matches"
        );
        let long = "y".repeat(400);
        assert_eq!(
            reanchor(&format!("x\n{long}\n"), 1, &snippet_of(&long)),
            Some(1),
            "a cut snippet"
        );
        let hidden = "call(\u{200b}x)";
        assert_eq!(
            reanchor(&format!("{hidden}\n"), 0, &snippet_of(hidden)),
            Some(0),
            "escaped characters"
        );
        assert_eq!(reanchor(text, 1, &snippet_of("let y = 2;")), None);
    }
}
