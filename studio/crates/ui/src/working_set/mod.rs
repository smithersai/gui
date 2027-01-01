//! The Working Set: gather, find and return.
//!
//! Four primitives that every Surface can bind, built from pure, wasm-safe reducers:
//!
//! - **Lists** ([`items`], [`capture`], [`compare`]) hold things that need attention.
//! - **Tray** ([`tray`], [`picker`], [`rules`]) holds exactly what the next send contains.
//! - **Recipes** ([`recipes`]) are typed prompt templates that fill the draft.
//! - **Reach** ([`reach`], [`overlay`]) jumps, follows, floats and returns.
//!
//! Three verbs apply to any item, and none of them executes: Go reveals it and records a jump,
//! Follow previews it while focus stays put, and Gather adds it to the Tray. The Tray reaches the
//! model only through the composer's existing Send. Nothing here sends, approves or runs.
//!
//! [`desk`] keeps every durable part in one bounded JSON object that the port stores in
//! `working-set.json`. `view` is the native page's glue: the keys, the verbs and the reads through
//! the approved reader. `panel` draws the floating panel, the composer chips and the labels.

pub mod capture;
pub mod compare;
pub mod desk;
pub mod items;
pub mod overlay;
pub(crate) mod panel;
pub mod picker;
pub mod port;
pub mod reach;
pub mod recipes;
pub mod rules;
pub mod tray;
pub(crate) mod view;

/// One Working Set action. A Surface binds it as a step `{"do": "<id>"}`, the palette lists it
/// and `studio.coding` gives it a default key. Every verb only moves focus or edits drafts, the
/// Tray and the person's own lists, so it carries no authority of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Verb {
    /// F2: the next unresolved item, in attention order.
    Next,
    /// ⇧F2: the previous unresolved item.
    Previous,
    /// ⇧⌘U: the most urgent unread item in any task.
    Unread,
    /// ⌥⌘U: moves the current item behind all others.
    Defer,
    /// ⌥⌘[: the task's previous list, with its own cursor.
    Older,
    /// ⌥⌘]: the task's next list.
    Newer,
    /// ⌃−: back along the task's jumplist.
    Back,
    /// ⌃⇧−: forward along the jumplist.
    Forward,
    /// ⌘;: two-character labels on parts and rows.
    Labels,
    /// ⌥⌘F: inside a summonable part it floats that part, or docks it again. Elsewhere it shows
    /// the Working Set panel, and pressed again there it floats the next summonable part.
    Float,
    /// ⌥⌘T: the Tray.
    Tray,
    /// Proposes sending the largest references as signatures.
    Fit,
    /// ⌥⌘↩: gathers the task's open review notes into one Tray block.
    Notes,
    /// ⌥⌘R: the recipe form.
    Recipe,
    /// ⌥⌘K: capture rows from the terminal.
    Capture,
    /// Compare this task's changes with another task's.
    Compare,
    /// ⌥⌘/: a side question as a draft for new work.
    Aside,
    /// Hide, reorder and pin the entries of the request, the rail, the run panel, placed slots
    /// and settings, and float parts.
    Customize,
}

impl Verb {
    pub const ALL: [Verb; 18] = [
        Verb::Next,
        Verb::Previous,
        Verb::Unread,
        Verb::Defer,
        Verb::Older,
        Verb::Newer,
        Verb::Back,
        Verb::Forward,
        Verb::Labels,
        Verb::Float,
        Verb::Tray,
        Verb::Fit,
        Verb::Notes,
        Verb::Recipe,
        Verb::Capture,
        Verb::Compare,
        Verb::Aside,
        Verb::Customize,
    ];

    /// The step name, such as `studio.list.next`.
    pub fn id(self) -> &'static str {
        match self {
            Self::Next => "studio.list.next",
            Self::Previous => "studio.list.previous",
            Self::Unread => "studio.list.unread",
            Self::Defer => "studio.list.defer",
            Self::Older => "studio.list.older",
            Self::Newer => "studio.list.newer",
            Self::Back => "studio.reach.back",
            Self::Forward => "studio.reach.forward",
            Self::Labels => "studio.reach.labels",
            Self::Float => "studio.reach.float",
            Self::Tray => "studio.tray.open",
            Self::Fit => "studio.tray.fit",
            Self::Notes => "studio.notes.send",
            Self::Recipe => "studio.recipe.insert",
            Self::Capture => "studio.capture.open",
            Self::Compare => "studio.compare.open",
            Self::Aside => "studio.aside.open",
            Self::Customize => "studio.slot.customize",
        }
    }

    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|verb| verb.id() == id)
    }

    /// The palette title. Each one says what happens, and none of them sends.
    pub fn title(self) -> &'static str {
        match self {
            Self::Next => "Next item that needs you",
            Self::Previous => "Previous item that needs you",
            Self::Unread => "Most urgent unread item",
            Self::Defer => "Defer current item",
            Self::Older => "Previous list",
            Self::Newer => "Next list",
            Self::Back => "Jump back",
            Self::Forward => "Jump forward",
            Self::Labels => "Show labels",
            Self::Float => "Show Working Set",
            Self::Tray => "Open Tray",
            Self::Fit => "Fit Tray to budget",
            Self::Notes => "Gather review notes into Tray",
            Self::Recipe => "Insert recipe…",
            Self::Capture => "Capture from terminal…",
            Self::Compare => "Compare with task…",
            Self::Aside => "Ask an aside…",
            Self::Customize => "Customize slots and floats…",
        }
    }

    /// The default chord in `studio.coding`, for hints. A Surface can bind another.
    pub fn default_key(self) -> Option<&'static str> {
        Some(match self {
            Self::Next => "f2",
            Self::Previous => "shift-f2",
            Self::Unread => "cmd-shift-u",
            Self::Defer => "cmd-alt-u",
            Self::Older => "cmd-alt-[",
            Self::Newer => "cmd-alt-]",
            Self::Back => "ctrl-minus",
            Self::Forward => "ctrl-shift-minus",
            Self::Labels => "cmd-;",
            Self::Float => "cmd-alt-f",
            Self::Tray => "cmd-alt-t",
            Self::Notes => "cmd-alt-enter",
            Self::Recipe => "cmd-alt-r",
            Self::Capture => "cmd-alt-k",
            Self::Aside => "cmd-alt-/",
            Self::Fit | Self::Compare | Self::Customize => return None,
        })
    }
}

/// What a Surface adds to the Working Set: its `lists[]`, `captures[]`, key `sequences` and the
/// ids of `summonable` layout leaves. Empty for a Surface without them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Spec {
    /// Each list with the state pointer that approved flows patch, if it binds one.
    pub lists: Vec<(items::ListSpec, Option<String>)>,
    pub captures: Vec<capture::Capture>,
    /// `(keys, command id)`, such as `("ctrl-x n", "next-item")`.
    pub sequences: Vec<(String, String)>,
    /// Layout node ids that ⌥⌘F can float.
    pub summonable: Vec<String>,
    /// Entries that could not be used, one sentence each with its pointer. The Lists panel shows
    /// them as error tiles and the rest of the Surface keeps working.
    pub problems: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_verb_has_a_unique_id_and_a_title_and_parses_back() {
        let mut ids = std::collections::BTreeSet::new();
        for verb in Verb::ALL {
            assert!(ids.insert(verb.id()), "{} is repeated", verb.id());
            assert_eq!(Verb::parse(verb.id()), Some(verb));
            assert!(!verb.title().is_empty());
            assert!(verb.id().starts_with("studio."));
        }
        assert_eq!(Verb::parse("studio.list.approve"), None, "no verb approves");
    }

    #[test]
    fn default_keys_parse_and_never_take_a_reserved_chord() {
        use crate::surface::slots::Chord;
        for verb in Verb::ALL {
            let Some(key) = verb.default_key() else {
                continue;
            };
            let chord = Chord::parse(key).unwrap_or_else(|e| panic!("{key}: {e}"));
            assert!(!chord.reserved(), "{key} is reserved by Studio");
        }
    }
}
