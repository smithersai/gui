//! Context that a person attaches beside the words of one message. `protocol/TRAY.md` defines it.
//!
//! An attachment travels in its own field, so the words keep their whole limit and a quoted source
//! reference in it stays a quotation. This client sends the text and never a digest. The host names
//! what it stored in a [`TrayRow`], and the stored text is read by that digest like any other blob.

use std::collections::HashSet;
use std::fmt;

use serde::{Deserialize, Serialize};
use studio_wire::Json;

use crate::rows::{Record, is_digest, is_id, present};
use crate::{MAX_TASKS, Rejection};

/// A host with this capability takes an attachment with new work, a follow-up and a queued one.
pub const TRAY_CAPABILITY: &str = "task.tray";
/// One attachment as canonical JSON. It is independent of [`crate::MAX_TEXT_BYTES`].
pub const MAX_TRAY_BYTES: usize = 128 * 1024;
/// The files and text blocks of one attachment.
pub const MAX_TRAY_ENTRIES: usize = 320;
/// The attachments of one task, including one that waits with a queued follow-up.
pub const MAX_TRAYS: usize = 16;
/// All attachments of one task together.
pub const MAX_TRAYS_BYTES: usize = 512 * 1024;

const MAX_PATH_BYTES: usize = 512;
const MAX_LABEL_BYTES: usize = 160;
const MAX_NAMES: u64 = 8;
const VERSION: u64 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrayRole {
    /// The person expects changes here. It grants nothing by itself.
    Editable,
    Reference,
    /// Declaration lines only.
    Signatures,
}

/// One file or one labelled text. The debug output leaves out what it says.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum TrayEntry {
    File {
        role: TrayRole,
        path: String,
        text: String,
    },
    Rule {
        label: String,
        text: String,
    },
    Note {
        label: String,
        text: String,
    },
    Item {
        label: String,
        text: String,
    },
    Other {
        label: String,
        text: String,
    },
}

impl TrayEntry {
    /// The word that a model reads before the name.
    pub fn title(&self) -> &'static str {
        match self {
            Self::File { role, .. } => match role {
                TrayRole::Editable => "Editable",
                TrayRole::Reference => "Reference",
                TrayRole::Signatures => "Signatures",
            },
            Self::Rule { .. } => "Rule",
            Self::Note { .. } => "Note",
            Self::Item { .. } => "Item",
            Self::Other { .. } => "Context",
        }
    }

    /// The path of a file, or the label of a text.
    pub fn name(&self) -> &str {
        match self {
            Self::File { path, .. } => path,
            Self::Rule { label, .. }
            | Self::Note { label, .. }
            | Self::Item { label, .. }
            | Self::Other { label, .. } => label,
        }
    }

    pub fn text(&self) -> &str {
        match self {
            Self::File { text, .. }
            | Self::Rule { text, .. }
            | Self::Note { text, .. }
            | Self::Item { text, .. }
            | Self::Other { text, .. } => text,
        }
    }

    fn valid(&self) -> bool {
        let named = match self {
            Self::File { path, .. } => is_tray_path(path),
            _ => is_label(self.name()),
        };
        named && !self.text().contains('\0')
    }
}

impl fmt::Debug for TrayEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TrayEntry")
            .field("title", &self.title())
            .field("bytes", &self.text().len())
            .finish_non_exhaustive()
    }
}

/// A whole attachment, in the order in which a model reads it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrayContents {
    version: u64,
    entries: Vec<TrayEntry>,
}

impl TrayContents {
    pub fn new(entries: Vec<TrayEntry>) -> Self {
        Self {
            version: VERSION,
            entries,
        }
    }

    pub fn entries(&self) -> &[TrayEntry] {
        &self.entries
    }

    /// Reads the stored text that a [`TrayRow`] names. `None` means that it is no attachment.
    pub fn read(text: &str) -> Option<Self> {
        let contents: Self = serde_json::from_str(text).ok()?;
        contents.check().ok().map(|_| contents)
    }

    /// The bytes that count against the limits, or why the host would not take this.
    pub fn check(&self) -> Result<usize, Rejection> {
        let mut paths = HashSet::new();
        let once = self.entries.iter().all(|entry| match entry {
            TrayEntry::File { path, .. } => paths.insert(path.as_str()),
            _ => true,
        });
        if self.version != VERSION
            || !(1..=MAX_TRAY_ENTRIES).contains(&self.entries.len())
            || !once
            || !self.entries.iter().all(TrayEntry::valid)
        {
            return Err(Rejection::TrayInvalid);
        }
        let text = studio_wire::canonical(&self.json()).map_err(|_| Rejection::TrayInvalid)?;
        if text.len() > MAX_TRAY_BYTES {
            return Err(Rejection::TrayTooLarge);
        }
        Ok(text.len())
    }

    pub(crate) fn json(&self) -> Json {
        // Strings and numbers alone always have a JSON form.
        serde_json::to_value(self).unwrap_or_default()
    }
}

/// What a row says about one attachment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TrayFacts<'a> {
    /// Names the stored text.
    pub digest: &'a str,
    pub bytes: u64,
    pub files: u64,
    pub blocks: u64,
    /// The first entries. The stored text has all of them.
    pub names: &'a [String],
}

impl TrayFacts<'_> {
    /// Entries that the row counts and does not name.
    pub fn unnamed(&self) -> u64 {
        (self.files + self.blocks).saturating_sub(self.names.len() as u64)
    }

    fn valid(&self) -> bool {
        let limit = MAX_TRAY_ENTRIES as u64;
        self.files <= limit
            && self.blocks <= limit
            && (1..=limit).contains(&(self.files + self.blocks))
            && (1..=MAX_TRAY_BYTES as u64).contains(&self.bytes)
            && is_digest(self.digest)
            && self.names.len() as u64 == (self.files + self.blocks).min(MAX_NAMES)
            && self.names.iter().all(|name| is_label(name))
    }
}

/// An attachment that went out with the message of `revision`. Every later revision keeps it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SentTray {
    pub digest: String,
    pub bytes: u64,
    pub files: u64,
    pub blocks: u64,
    pub names: Vec<String>,
    pub revision: u64,
}

impl SentTray {
    pub fn facts(&self) -> TrayFacts<'_> {
        TrayFacts {
            digest: &self.digest,
            bytes: self.bytes,
            files: self.files,
            blocks: self.blocks,
            names: &self.names,
        }
    }
}

/// An attachment that waits with the queued follow-up of `ticket`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WaitingTray {
    pub digest: String,
    pub bytes: u64,
    pub files: u64,
    pub blocks: u64,
    pub names: Vec<String>,
    pub ticket: String,
}

impl WaitingTray {
    pub fn facts(&self) -> TrayFacts<'_> {
        TrayFacts {
            digest: &self.digest,
            bytes: self.bytes,
            files: self.files,
            blocks: self.blocks,
            names: &self.names,
        }
    }
}

/// The attachments of one task. A task without any has no row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrayRow {
    pub id: String,
    /// Counts the changes of this row. It says nothing about the task.
    pub rev: u64,
    /// Oldest first.
    pub sent: Vec<SentTray>,
    #[serde(deserialize_with = "present")]
    pub queued: Option<WaitingTray>,
}

impl TrayRow {
    /// Every attachment, with the waiting one last.
    pub fn all(&self) -> impl Iterator<Item = TrayFacts<'_>> {
        self.sent
            .iter()
            .map(SentTray::facts)
            .chain(self.queued.iter().map(WaitingTray::facts))
    }

    /// Whether the host would take another attachment of this size.
    pub fn has_room(&self, bytes: usize) -> bool {
        let held: u64 = self.all().map(|facts| facts.bytes).sum();
        self.all().count() < MAX_TRAYS && held + bytes as u64 <= MAX_TRAYS_BYTES as u64
    }
}

impl Record for TrayRow {
    const TABLE: &'static str = "trays";
    const LIMIT: usize = MAX_TASKS;

    fn id(&self) -> &str {
        &self.id
    }

    fn valid(&self, rev: u64) -> bool {
        let mut newest = 0;
        let ordered = self
            .sent
            .iter()
            .all(|sent| std::mem::replace(&mut newest, sent.revision) < sent.revision);
        rev > 0
            && self.rev == rev
            && ordered
            && self.queued.as_ref().is_none_or(|next| is_id(&next.ticket))
            && self.all().all(|facts| facts.valid())
            && self.all().count() <= MAX_TRAYS
            && self.all().map(|facts| facts.bytes).sum::<u64>() <= MAX_TRAYS_BYTES as u64
    }
}

/// Control characters and the invisible marks that can make a name read as something else.
fn is_unsafe(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}'
        )
}

fn is_label(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= MAX_LABEL_BYTES
        && text.trim() == text
        && !text.chars().any(is_unsafe)
}

fn is_tray_path(text: &str) -> bool {
    text.len() <= MAX_PATH_BYTES
        && !text.contains('\\')
        && !text.chars().any(is_unsafe)
        && text
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && part.trim() == part)
}
