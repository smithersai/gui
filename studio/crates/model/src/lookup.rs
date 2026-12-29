//! Questions about the committed files of a repository, and their answers.
//!
//! An answer belongs to the exact commit that its question names. Uncommitted work never appears.

use std::fmt;
use std::ops::RangeInclusive;

/// The longest filter in UTF-8 bytes.
pub const MAX_FILTER_BYTES: usize = 160;
/// The most paths in one answer. A narrower filter shows the rest.
pub const MAX_FOUND_PATHS: usize = 100;
/// The longest path in UTF-8 bytes.
pub const MAX_PATH_BYTES: usize = 512;
/// The largest file in UTF-8 bytes. A larger one is refused and never cut short.
pub const MAX_SOURCE_BYTES: usize = 128 * 1024;

/// Characters that are invisible, reorder the text around them or separate folders elsewhere.
const UNSAFE: [RangeInclusive<char>; 9] = [
    '\\'..='\\',
    ':'..=':',
    '\u{ad}'..='\u{ad}',
    '\u{61c}'..='\u{61c}',
    '\u{180e}'..='\u{180e}',
    '\u{200b}'..='\u{200f}',
    '\u{2028}'..='\u{202e}',
    '\u{2060}'..='\u{206f}',
    '\u{feff}'..='\u{feff}',
];

/// What a person wants to see. Take `repo` and `base` from the [`Repo`](crate::Repo) row on screen.
/// The debug output leaves out the filter and the path.
#[derive(Clone, PartialEq, Eq)]
pub enum Lookup {
    /// Lists paths that contain `filter` in any case. An empty filter lists all of them.
    Files {
        repo: String,
        base: String,
        filter: String,
    },
    /// Reads one whole file.
    Text {
        repo: String,
        base: String,
        path: String,
    },
}

impl Lookup {
    pub fn repo(&self) -> &str {
        match self {
            Self::Files { repo, .. } | Self::Text { repo, .. } => repo,
        }
    }

    /// The commit that the answer belongs to.
    pub fn base(&self) -> &str {
        match self {
            Self::Files { base, .. } | Self::Text { base, .. } => base,
        }
    }
}

impl fmt::Debug for Lookup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = match self {
            Self::Files { .. } => "Files",
            Self::Text { .. } => "Text",
        };
        f.debug_struct(name)
            .field("repo", &self.repo())
            .finish_non_exhaustive()
    }
}

/// A complete answer. The debug output shows sizes and never a path or content.
#[derive(Clone, PartialEq, Eq)]
pub enum Found {
    Files {
        /// Show these as literal text.
        paths: Vec<String>,
        /// Further paths match, and only a narrower filter shows them.
        more: bool,
    },
    Text {
        path: String,
        /// The whole file. Show it as literal text.
        text: String,
    },
}

impl fmt::Debug for Found {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Files { paths, more } => f
                .debug_struct("Files")
                .field("paths", &paths.len())
                .field("more", more)
                .finish(),
            Self::Text { text, .. } => f
                .debug_struct("Text")
                .field("bytes", &text.len())
                .finish_non_exhaustive(),
        }
    }
}

/// Whether the text names a place inside a repository and reads as what it is.
///
/// The host decides which of these files a person may read.
pub fn is_path(text: &str) -> bool {
    let is_unsafe = |c: char| c.is_control() || UNSAFE.iter().any(|range| range.contains(&c));
    let is_name = |name: &str| !matches!(name, "" | "." | "..");
    text.len() <= MAX_PATH_BYTES && !text.chars().any(is_unsafe) && text.split('/').all(is_name)
}
