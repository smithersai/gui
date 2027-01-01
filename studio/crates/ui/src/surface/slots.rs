//! Named slots, commands and key chords.
//!
//! Built-in entries of a slot use multiples of 100. A Surface entry with the same order comes after
//! the built-in one, and entries of equal order sort by id, so the result never depends on file
//! order. An entry, command or key that names a mounted view exists only while that view is drawn,
//! whether the manifest or another view declares it. Within a slot an entry id names one entry,
//! and a command id names one command, so a click or a chord always runs what the person sees.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

use super::ir::{Bundle, Step, Studio};
use super::layout::Part;
use crate::working_set::Verb;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum SlotName {
    Rail,
    Header,
    Composer,
    Run,
    Settings,
    Palette,
    Beside,
}

impl SlotName {
    pub const ALL: [SlotName; 7] = [
        SlotName::Rail,
        SlotName::Header,
        SlotName::Composer,
        SlotName::Run,
        SlotName::Settings,
        SlotName::Palette,
        SlotName::Beside,
    ];

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.name() == name)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Rail => "rail",
            Self::Header => "header",
            Self::Composer => "composer",
            Self::Run => "run",
            Self::Settings => "settings",
            Self::Palette => "palette",
            Self::Beside => "beside",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Content {
    Button {
        label: String,
        icon: Option<String>,
        on: Vec<Step>,
    },
    View(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub slot: SlotName,
    pub id: String,
    pub order: i32,
    /// `view:<id>`. The entry exists only while that view is mounted.
    pub mounted: Option<String>,
    pub content: Content,
}

/// Swaps a built-in part for a view. The built-in part always remains the fallback.
#[derive(Clone, Debug, PartialEq)]
pub struct Replacement {
    pub part: Part,
    pub view: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Command {
    pub id: String,
    pub title: String,
    pub key: Option<Chord>,
    pub mounted: Option<String>,
    pub on: Vec<Step>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Chord {
    /// ⌘ on a Mac, Ctrl elsewhere.
    pub secondary: bool,
    pub control: bool,
    pub alt: bool,
    pub shift: bool,
    pub key: String,
}

/// Studio's own shortcuts. A Surface can never take them.
pub const RESERVED: &[&str] = &[
    "cmd-shift-p",
    "cmd-k",
    "cmd-n",
    "cmd-l",
    "cmd-b",
    "cmd-p",
    "cmd-o",
    "cmd-[",
    "cmd-]",
    "cmd-s",
    "cmd-f",
    "cmd-g",
    "cmd-d",
    "cmd-q",
    "cmd-w",
    "cmd-z",
    "cmd-shift-z",
    "cmd-c",
    "cmd-v",
    "cmd-x",
    "cmd-a",
    "cmd-t",
    "cmd-enter",
    "cmd-shift-enter",
    "cmd-shift-m",
    "cmd-shift-e",
    "cmd-shift-d",
    "cmd-shift-l",
    "cmd-shift-c",
    "cmd-alt-c",
    "cmd-alt-m",
    "cmd-alt-l",
    "cmd-1",
    "cmd-2",
    "cmd-3",
    "cmd-4",
    "cmd-5",
    "cmd-6",
    "cmd-7",
    "cmd-8",
    "cmd-9",
    "ctrl-`",
    "ctrl-~",
    "ctrl-shift-`",
    "ctrl-tab",
    "ctrl-shift-tab",
    "ctrl-shift-space",
    "alt-up",
    "f8",
    "shift-f8",
];

impl Chord {
    /// `cmd-shift-r`, `ctrl-alt-j` or `f5`. A plain letter would take typing away, so a chord
    /// needs ⌘, Ctrl or ⌥ unless it is a function key.
    pub fn parse(text: &str) -> Result<Self, String> {
        let words: Vec<&str> = text.split('-').collect();
        let Some((key, modifiers)) = words.split_last() else {
            return Err("A key chord is empty.".into());
        };
        // `-` separates the words, so the minus key is spelled `minus`.
        let key = if key.eq_ignore_ascii_case("minus") {
            "-".to_owned()
        } else {
            key.to_ascii_lowercase()
        };
        let mut chord = Chord {
            secondary: false,
            control: false,
            alt: false,
            shift: false,
            key,
        };
        for word in modifiers {
            let flag = match *word {
                "cmd" | "secondary" => &mut chord.secondary,
                "ctrl" => &mut chord.control,
                "alt" => &mut chord.alt,
                "shift" => &mut chord.shift,
                // A problem never repeats an invisible mark, so Settings reads exactly.
                _ if invisible(word) => {
                    return Err("A modifier cannot hold a space or an invisible mark.".into());
                }
                _ => return Err(format!("{word} is not a modifier.")),
            };
            if *flag {
                return Err(format!("{word} appears twice."));
            }
            *flag = true;
        }
        let function = chord.key.len() >= 2
            && chord.key.starts_with('f')
            && chord.key[1..]
                .parse::<u8>()
                .is_ok_and(|n| (1..=12).contains(&n));
        // One visible character. A literal space is spelled `space`, so Studio's own
        // `ctrl-shift-space` can never be taken by writing it another way.
        let mut chars = chord.key.chars();
        let single = matches!((chars.next(), chars.next()), (Some(c), None) if !unseen(c));
        let printable = single
            || matches!(
                chord.key.as_str(),
                "enter" | "space" | "up" | "down" | "left" | "right" | "backspace" | "delete"
            );
        if !function && !printable {
            return Err(match chord.key.as_str() {
                "" => "A chord ends with its key, such as cmd-shift-r.".into(),
                " " => "Write space for the space bar.".into(),
                key if invisible(key) => "A key cannot be a space or an invisible mark.".into(),
                key => format!("{key} is not a key."),
            });
        }
        if !function && !(chord.secondary || chord.control || chord.alt) {
            return Err("A chord needs ⌘, Ctrl or ⌥.".into());
        }
        Ok(chord)
    }

    pub fn reserved(&self) -> bool {
        // Every frame asks this for every command, so the list is parsed once.
        static PRESSES: LazyLock<BTreeSet<Chord>> = LazyLock::new(|| {
            RESERVED
                .iter()
                .filter_map(|r| Chord::parse(r).ok())
                .map(|chord| chord.press())
                .collect()
        });
        PRESSES.contains(&self.press())
    }

    /// Whether two chords are one press on some platform. Ctrl stands for the secondary modifier
    /// off a Mac, so `cmd-j` and `ctrl-j` are one press there.
    pub fn collides(&self, other: &Chord) -> bool {
        self.press() == other.press()
    }

    /// The chord as a press off a Mac, where ⌘ and Ctrl are one key.
    fn press(&self) -> Chord {
        Chord {
            secondary: self.secondary || self.control,
            control: false,
            ..self.clone()
        }
    }

    /// The Working Set verb that `studio.coding` runs on this chord. Another Surface may bind the
    /// chord to exactly that verb, and to nothing else, so Studio's keys mean one thing everywhere.
    pub fn studio_verb(&self) -> Option<Verb> {
        static PRESSES: LazyLock<Vec<(Chord, Verb)>> = LazyLock::new(|| {
            Verb::ALL
                .into_iter()
                .filter_map(|verb| Some((Chord::parse(verb.default_key()?).ok()?.press(), verb)))
                .collect()
        });
        let press = self.press();
        PRESSES
            .iter()
            .find(|(key, _)| *key == press)
            .map(|(_, verb)| *verb)
    }

    /// `platform` is ⌘ or the Windows key. Off a Mac, Ctrl is the secondary modifier.
    pub fn matches(
        &self,
        key: &str,
        mac: bool,
        platform: bool,
        control: bool,
        alt: bool,
        shift: bool,
    ) -> bool {
        let modifiers = if mac {
            self.secondary == platform && self.control == control
        } else {
            !platform && (self.secondary || self.control) == control
        };
        self.key == key && modifiers && self.alt == alt && self.shift == shift
    }

    pub fn label(&self, mac: bool) -> String {
        let mut out = String::new();
        if mac {
            if self.control {
                out.push('⌃');
            }
            if self.alt {
                out.push('⌥');
            }
            if self.shift {
                out.push('⇧');
            }
            if self.secondary {
                out.push('⌘');
            }
        } else {
            for (on, name) in [
                (self.secondary || self.control, "Ctrl+"),
                (self.alt, "Alt+"),
                (self.shift, "Shift+"),
            ] {
                if on {
                    out.push_str(name);
                }
            }
        }
        out.push_str(&self.key.to_uppercase());
        out
    }
}

/// A space or a mark that a person cannot see in a chord.
fn unseen(c: char) -> bool {
    c.is_whitespace() || super::ir::hidden(c)
}

fn invisible(text: &str) -> bool {
    text.chars().any(unseen)
}

/// One item of a merged slot.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Item<'a> {
    Builtin(&'static str),
    Entry(&'a Entry),
}

pub fn merge<'a>(builtins: &[(&'static str, i32)], entries: &[&'a Entry]) -> Vec<Item<'a>> {
    let mut all: Vec<(i32, u8, String, Item<'a>)> = builtins
        .iter()
        .map(|(name, order)| (*order, 0, (*name).to_owned(), Item::Builtin(name)))
        .chain(
            entries
                .iter()
                .map(|e| (e.order, 1, e.id.clone(), Item::Entry(e))),
        )
        .collect();
    all.sort_by(|a, b| (a.0, a.1, &a.2).cmp(&(b.0, b.1, &b.2)));
    all.into_iter().map(|(.., item)| item).collect()
}

/// The contributions that exist right now.
#[derive(Clone, Debug, Default)]
pub struct Active<'a> {
    pub entries: BTreeMap<SlotName, Vec<&'a Entry>>,
    pub commands: Vec<&'a Command>,
    /// Chords that work, with the command they run.
    pub keys: Vec<(&'a Chord, &'a Command)>,
    /// Sentences for Settings about chords that were refused.
    pub conflicts: Vec<String>,
    pub replacements: Vec<&'a Replacement>,
}

impl<'a> Active<'a> {
    pub fn slot(&self, slot: SlotName) -> &[&'a Entry] {
        self.entries.get(&slot).map_or(&[], Vec::as_slice)
    }

    pub fn replacement(&self, part: Part) -> Option<&'a Replacement> {
        self.replacements.iter().copied().find(|r| r.part == part)
    }
}

/// The replacements that can draw. A view that did not load leaves the built-in part in place.
fn replacements(bundle: &Bundle) -> impl Iterator<Item = &Replacement> {
    bundle
        .manifest
        .replacements
        .iter()
        .filter(|r| matches!(bundle.views.get(&r.view), Some(Ok(_))))
}

/// The same answer as [`Active::replacement`], without resolving slots, commands and chords.
pub fn replacement(bundle: &Bundle, part: Part) -> Option<&Replacement> {
    replacements(bundle).find(|r| r.part == part)
}

fn live(mounted: &Option<String>, views: &BTreeSet<String>) -> bool {
    mounted
        .as_deref()
        .is_none_or(|m| m.strip_prefix("view:").is_some_and(|v| views.contains(v)))
}

/// Resolves what the bundle contributes while these views are mounted.
pub fn active<'a>(bundle: &'a Bundle, views: &BTreeSet<String>) -> Active<'a> {
    let mut out = Active::default();
    let manifest = &bundle.manifest;
    let mut entries: Vec<&Entry> = manifest
        .slots
        .iter()
        .filter(|e| live(&e.mounted, views))
        .collect();
    let mut commands: Vec<&Command> = manifest
        .commands
        .iter()
        .filter(|c| live(&c.mounted, views))
        .collect();
    // A view's own contributions obey their `when` too: one that names another view exists only
    // while both are drawn.
    for id in views {
        if let Some(Ok(view)) = bundle.views.get(id) {
            entries.extend(view.slots.iter().filter(|e| live(&e.mounted, views)));
            commands.extend(view.commands.iter().filter(|c| live(&c.mounted, views)));
        }
    }
    // A command id names one command, so the palette, a chord and a sequence all run the one
    // that is listed. The manifest comes first and views follow in id order.
    let mut ids: BTreeSet<String> = BTreeSet::new();
    commands.retain(|command| {
        let first = ids.insert(command.id.clone());
        if !first {
            out.conflicts.push(format!(
                "Two commands are named {}. Only the first one is kept.",
                command.id
            ));
        }
        first
    });
    // An entry is named by its slot and id. The manifest comes first and views follow in id
    // order, so when a view repeats a name the earlier entry stays and Settings says why.
    let mut named: BTreeSet<(SlotName, &str)> = BTreeSet::new();
    for entry in entries {
        if named.insert((entry.slot, entry.id.as_str())) {
            out.entries.entry(entry.slot).or_default().push(entry);
        } else {
            out.conflicts.push(format!(
                "Two {} entries are named {}. Only the first one is shown.",
                entry.slot.name(),
                entry.id
            ));
        }
    }
    // Chords are compared as presses, so `cmd-j` and `ctrl-j` never both run off a Mac.
    let coding = bundle.id() == super::CODING;
    let mut taken: BTreeMap<Chord, &str> = BTreeMap::new();
    for command in &commands {
        let Some(chord) = &command.key else {
            continue;
        };
        // Studio's Working Set keys keep their meaning in every Surface. Another Surface can
        // bind one only to the very verb that Studio runs on it.
        let studio = !coding
            && chord.studio_verb().is_some_and(|verb| {
                command.on != [Step::Studio(Studio::Working { verb, name: None })]
            });
        if chord.reserved() || studio {
            out.conflicts.push(format!(
                "{} cannot use {} because Studio reserves it.",
                command.title,
                chord.label(true)
            ));
        } else if let Some(first) = taken.get(&chord.press()) {
            out.conflicts.push(format!(
                "{} cannot use {} because {first} already does.",
                command.title,
                chord.label(true)
            ));
        } else {
            taken.insert(chord.press(), &command.title);
            out.keys.push((chord, command));
        }
    }
    out.commands = commands;
    out.replacements = replacements(bundle).collect();
    // Settings lists each sentence once, in the order it was found.
    let mut said = BTreeSet::new();
    out.conflicts.retain(|c| said.insert(c.clone()));
    out
}
