//! Questions about committed files, the earlier requests of a task and the installed views, and
//! their answers.
//!
//! An answer about files or a request belongs to the exact commit or revision that its question
//! names. Uncommitted work never appears.

use std::fmt;
use std::ops::RangeInclusive;

use crate::AppView;

/// A host that keeps earlier requests lists this capability as proven. No other host is asked.
pub const HISTORY_CAPABILITY: &str = "task.history";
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

/// What a person wants to see. Take `repo` and `base` from the [`Repo`](crate::Repo) row on screen,
/// and `task` from the [`Task`](crate::Task) row. The debug output leaves out the filter and the
/// path.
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
    /// Reads what a person asked for in one revision of a task. Ask only when a person wants it.
    Request {
        task: String,
        /// From 1 to the task's current revision.
        revision: u64,
    },
    /// Reads the views installed on this host. Ask only when a person opens them. The question
    /// names no task, so drop the answer yourself if the task or revision on screen has changed.
    Apps,
}

impl fmt::Debug for Lookup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Files { repo, .. } => f
                .debug_struct("Files")
                .field("repo", repo)
                .finish_non_exhaustive(),
            Self::Text { repo, .. } => f
                .debug_struct("Text")
                .field("repo", repo)
                .finish_non_exhaustive(),
            Self::Request { task, revision } => f
                .debug_struct("Request")
                .field("task", task)
                .field("revision", revision)
                .finish(),
            Self::Apps => f.write_str("Apps"),
        }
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
    Request {
        task: String,
        revision: u64,
        /// The whole request. Show it as literal text, and never send or restore it on its own.
        /// `None` means that the revision existed and the host no longer keeps its text.
        text: Option<String>,
    },
    Apps {
        /// At least one view.
        views: Vec<AppView>,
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
            Self::Request {
                task,
                revision,
                text,
            } => f
                .debug_struct("Request")
                .field("task", task)
                .field("revision", revision)
                .field("bytes", &text.as_ref().map(String::len))
                .finish(),
            Self::Apps { views } => write!(f, "Apps({})", views.len()),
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
