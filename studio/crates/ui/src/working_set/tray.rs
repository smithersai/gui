//! The Tray holds exactly what the next send contains.
//!
//! A Tray is task-scoped. It holds files with a [`Role`], folder groups from an `@folder/`
//! mention and labelled text blocks such as rules, review notes and gathered items. Every
//! estimate is approximate at ⌈bytes/4⌉ tokens and counts the exact framing that
//! [`Tray::manifest`] writes, so a manifest within budget really is within budget.
//!
//! File text enters only through [`Tray::feed`], for a path that is already in the Tray. Pass
//! only text that the approved file reader returned for the task's pinned revision. Durable
//! state is paths, roles and budgets, in [`Preset`] and [`SentBoundary`]. File text, signatures,
//! blocks and Fit plans are ephemeral and are never persisted.
//!
//! Nothing here sends. The existing composer Send puts [`Manifest::entries`] beside the person's
//! plain message. For a host that cannot take them it appends the manifest to the message with
//! [`Manifest::compose`]. Send stays disabled while [`Tray::check`] reports a [`Blocked`] reason.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use studio_model::{TrayContents, TrayEntry, TrayRole};

/// Files in one Tray, including excluded ones.
pub const MAX_FILES: usize = 256;
/// Labelled text blocks in one Tray.
pub const MAX_BLOCKS: usize = 64;
/// Folder groups in one Tray.
pub const MAX_FOLDERS: usize = 32;
/// The approved reader's limit for one file.
pub const MAX_FILE_BYTES: usize = 128 * 1024;
/// One labelled text block.
pub const MAX_BLOCK_BYTES: usize = 64 * 1024;
/// All text that one Tray holds in memory, including signatures and blocks.
pub const MAX_TRAY_BYTES: usize = 4 * 1024 * 1024;
/// The largest token budget a person can set.
pub const MAX_BUDGET: usize = 2_000_000;
/// One repository-relative path.
pub const MAX_PATH_BYTES: usize = 512;
/// A block label, which is shown in its header line.
pub const MAX_LABEL_BYTES: usize = 160;
/// A block id or a repository id.
pub const MAX_ID_BYTES: usize = 128;
/// A preset name.
pub const MAX_NAME_BYTES: usize = 64;
/// Presets per repository.
pub const MAX_PRESETS: usize = 32;
/// Repositories that have presets.
pub const MAX_REPOS: usize = 64;
/// Members of one expanded folder.
pub const FOLDER_ENTRIES: usize = 200;
/// Path segments below an expanded folder.
pub const FOLDER_DEPTH: usize = 4;
/// Listed paths that one folder expansion reads.
pub const MAX_LISTING: usize = 50_000;

const SIGNATURE_LINES: usize = 2_000;
const SIGNATURE_LINE_BYTES: usize = 200;

/// The approximate token count of some bytes, ⌈bytes/4⌉. Always label it as approximate.
pub const fn approx_tokens(bytes: usize) -> usize {
    bytes.div_ceil(4)
}

/// `1234567` as `1,234,567`.
pub fn thousands(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// How a file takes part in the next send.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    /// Sent in full. The person declares that the model may change it.
    Editable,
    /// Sent in full as read-only context.
    Reference,
    /// Only declaration lines are sent. Rust, TypeScript, JavaScript and Python support this.
    Signatures,
    /// Kept in the Tray and not sent.
    Excluded,
}

impl Role {
    pub const fn title(self) -> &'static str {
        match self {
            Self::Editable => "Editable",
            Self::Reference => "Reference",
            Self::Signatures => "Signatures",
            Self::Excluded => "Excluded",
        }
    }

    pub const fn is_sent(self) -> bool {
        !matches!(self, Self::Excluded)
    }
}

/// What a labelled text block is. Rules serialize before files, everything else after them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockKind {
    Rule,
    Note,
    Item,
    Other,
}

impl BlockKind {
    pub const fn title(self) -> &'static str {
        match self {
            Self::Rule => "Rule",
            Self::Note => "Note",
            Self::Item => "Item",
            Self::Other => "Context",
        }
    }
}

/// Why a Tray change was refused. Every refusal leaves the Tray as it was.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayError {
    InvalidPath,
    InvalidLabel,
    InvalidName,
    InvalidRepo,
    InvalidBudget,
    NotInTray,
    /// Signatures need a Rust, TypeScript, JavaScript or Python file.
    Unsupported,
    Binary,
    TooLarge {
        limit: usize,
    },
    Full,
    /// The Tray changed after the Fit plan was made.
    Stale,
}

impl fmt::Display for TrayError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPath => f.write_str("Use a relative path inside the repository."),
            Self::InvalidLabel => f.write_str("Use a single-line id and label of up to 160 bytes."),
            Self::InvalidName => {
                f.write_str("Name the preset with a single line of up to 64 bytes.")
            }
            Self::InvalidRepo => f.write_str("That repository id is not valid."),
            Self::InvalidBudget => write!(
                f,
                "Use a budget from 1 to {} tokens.",
                thousands(MAX_BUDGET)
            ),
            Self::NotInTray => f.write_str("That file is not in the Tray."),
            Self::Unsupported => f.write_str(
                "Signatures are available for Rust, TypeScript, JavaScript and Python files.",
            ),
            Self::Binary => f.write_str("The file is not text."),
            Self::TooLarge { limit } => write!(f, "The text is over {} bytes.", thousands(*limit)),
            Self::Full => f.write_str("The Tray is full."),
            Self::Stale => f.write_str("The Tray changed. Review Fit again."),
        }
    }
}

impl std::error::Error for TrayError {}

/// Why Send is disabled.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Blocked {
    /// Some sent files have no text yet. Their tokens are unknown.
    Waiting {
        files: usize,
    },
    OverBudget {
        tokens: usize,
        budget: usize,
    },
}

impl Blocked {
    pub fn over_by(&self) -> Option<usize> {
        match self {
            Self::OverBudget { tokens, budget } => Some(tokens.saturating_sub(*budget)),
            Self::Waiting { .. } => None,
        }
    }
}

impl fmt::Display for Blocked {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Waiting { files: 1 } => f.write_str("Waiting for 1 file to load."),
            Self::Waiting { files } => write!(f, "Waiting for {files} files to load."),
            Self::OverBudget { tokens, budget } => write!(
                f,
                "≈{} of {} tokens, over by {}. Use Fit or exclude files.",
                thousands(*tokens),
                thousands(*budget),
                thousands(tokens.saturating_sub(*budget))
            ),
        }
    }
}

/// The repository-relative form of a path, or `None` when it could escape the repository,
/// hide in a dot folder or read as something else.
///
/// `./` segments and repeated slashes collapse, so `./crates//ui/lib.rs` and `crates/ui/lib.rs`
/// compare equal. The rules mirror what the approved file reader lists.
pub fn clean_path(path: &str) -> Option<String> {
    if path.is_empty()
        || path.len() > MAX_PATH_BYTES
        || path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(unsafe_char)
    {
        return None;
    }
    let mut out = String::with_capacity(path.len());
    for part in path.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part.starts_with('.') || part.trim() != part {
            return None;
        }
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(part);
    }
    (!out.is_empty()).then_some(out)
}

/// Control characters and the invisible marks that can make text read as something else.
fn unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}'
        )
}

/// The shortest trailing part of each path that no other path ends with, in input order.
///
/// `crates/ui/src/lib.rs` and `crates/app/src/lib.rs` become `ui/src/lib.rs` and
/// `app/src/lib.rs`, and a unique basename stays a basename. Equal paths keep the full path.
pub fn short_labels<S: AsRef<str>>(paths: &[S]) -> Vec<String> {
    fn pick<'a>(suffixes: &[&'a str], k: usize) -> &'a str {
        suffixes
            .get(k - 1)
            .or_else(|| suffixes.last())
            .copied()
            .unwrap_or_default()
    }
    // Each path's suffixes from the basename outwards, ending with the whole path.
    let suffixes: Vec<Vec<&str>> = paths
        .iter()
        .map(|path| {
            let path = path.as_ref();
            let mut out: Vec<&str> = path
                .rmatch_indices('/')
                .filter_map(|(i, _)| path.get(i + 1..))
                .collect();
            out.push(path);
            out
        })
        .collect();
    let deepest = suffixes.iter().map(Vec::len).max().unwrap_or(0);
    let mut labels: Vec<Option<&str>> = vec![None; suffixes.len()];
    for k in 1..=deepest {
        let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
        for s in &suffixes {
            *counts.entry(pick(s, k)).or_default() += 1;
        }
        let mut pending = false;
        for (label, s) in labels.iter_mut().zip(&suffixes) {
            if label.is_none() {
                let candidate = pick(s, k);
                if counts.get(candidate) == Some(&1) {
                    *label = Some(candidate);
                } else {
                    pending = true;
                }
            }
        }
        if !pending {
            break;
        }
    }
    labels
        .into_iter()
        .zip(&suffixes)
        .map(|(label, s)| {
            label
                .unwrap_or_else(|| s.last().copied().unwrap_or_default())
                .to_owned()
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lang {
    Rust,
    Script,
    Python,
}

/// The fence info string, which is the file extension when it is short and alphanumeric.
fn info(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((stem, ext))
            if !stem.is_empty()
                && (1..=12).contains(&ext.len())
                && ext.bytes().all(|b| b.is_ascii_alphanumeric()) =>
        {
            ext
        }
        _ => "",
    }
}

fn lang(path: &str) -> Option<Lang> {
    match info(path) {
        "rs" => Some(Lang::Rust),
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => Some(Lang::Script),
        "py" | "pyi" => Some(Lang::Python),
        _ => None,
    }
}

const RUST: &[&str] = &[
    "fn ",
    "async fn ",
    "const ",
    "static ",
    "unsafe fn ",
    "unsafe impl",
    "unsafe trait ",
    "extern ",
    "struct ",
    "enum ",
    "union ",
    "trait ",
    "impl ",
    "impl<",
    "type ",
    "mod ",
    "macro_rules!",
];
const SCRIPT: &[&str] = &[
    "function ",
    "function*",
    "async function",
    "class ",
    "abstract class ",
    "interface ",
    "type ",
    "enum ",
    "const enum ",
    "namespace ",
];
const PYTHON: &[&str] = &["def ", "async def ", "class "];

/// The rest of a Rust line after `pub`, `pub(crate)` or `pub(in path)`.
fn visibility(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("pub")?;
    if let Some(rest) = rest.strip_prefix(' ') {
        return Some(rest.trim_start());
    }
    let (_, rest) = rest.strip_prefix('(')?.split_once(')')?;
    Some(rest.trim_start())
}

fn is_field(rest: &str) -> bool {
    rest.split_once(':').is_some_and(|(name, _)| {
        !name.is_empty() && name.chars().all(|c| c == '_' || c.is_alphanumeric())
    })
}

/// Whether a line, without its indentation, starts a declaration.
fn declares(lang: Lang, line: &str) -> bool {
    match lang {
        Lang::Rust => {
            let (public, rest) = match visibility(line) {
                Some(rest) => (true, rest),
                None => (false, line),
            };
            RUST.iter().any(|p| rest.starts_with(p)) || (public && is_field(rest))
        }
        Lang::Script => {
            let mut rest = line;
            let mut exported = false;
            for prefix in ["export ", "default ", "declare "] {
                if let Some(after) = rest.strip_prefix(prefix) {
                    rest = after.trim_start();
                    exported |= prefix == "export ";
                }
            }
            SCRIPT.iter().any(|p| rest.starts_with(p))
                || (exported
                    && ["const ", "let ", "var "]
                        .iter()
                        .any(|p| rest.starts_with(p)))
        }
        Lang::Python => PYTHON.iter().any(|p| line.starts_with(p)),
    }
}

fn clip(line: &str, max: usize) -> (&str, bool) {
    if line.len() <= max {
        return (line, false);
    }
    let end = (0..=max)
        .rev()
        .find(|&i| line.is_char_boundary(i))
        .unwrap_or(0);
    (line.get(..end).unwrap_or_default(), true)
}

/// The declaration lines of a Rust, TypeScript, JavaScript or Python file, each after its
/// one-based line number, or `None` for any other file.
///
/// This is a heuristic. It keeps the first line of each declaration with its indentation, and
/// public Rust fields, and drops bodies, comments and imports. Lines are clipped to 200 bytes.
pub fn signatures(path: &str, text: &str) -> Option<String> {
    let lang = lang(path)?;
    let mut out = String::new();
    let mut kept = 0;
    for (index, line) in text.lines().enumerate() {
        let line = line.trim_end();
        if !declares(lang, line.trim_start()) {
            continue;
        }
        if kept == SIGNATURE_LINES {
            out.push_str("…\n");
            break;
        }
        kept += 1;
        let (shown, clipped) = clip(line, SIGNATURE_LINE_BYTES);
        out.push_str(&(index + 1).to_string());
        out.push_str(": ");
        out.push_str(shown);
        if clipped {
            out.push('…');
        }
        out.push('\n');
    }
    Some(out)
}

/// A code fence longer than any backtick run in the body, so no body can close it early.
fn fence_len(body: &str) -> usize {
    let mut longest = 0;
    let mut run = 0;
    for byte in body.bytes() {
        if byte == b'`' {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    (longest + 1).max(3)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(bytes);
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// One serialized attachment: a `Title: name` line, a fenced body and a blank line.
struct Frame<'a> {
    title: &'static str,
    name: &'a str,
    info: &'a str,
    body: &'a str,
    fence: usize,
}

impl Frame<'_> {
    fn newline(&self) -> bool {
        !self.body.is_empty() && !self.body.ends_with('\n')
    }

    /// Exactly the length that [`Self::render`] writes.
    fn bytes(&self) -> usize {
        let header = self.title.len() + ": ".len() + self.name.len() + 1;
        let open = self.fence + self.info.len() + 1;
        let body = self.body.len() + usize::from(self.newline());
        let close = self.fence + 2;
        header + open + body + close
    }

    fn tokens(&self) -> usize {
        approx_tokens(self.bytes())
    }

    fn render(&self, out: &mut String) {
        out.push_str(self.title);
        out.push_str(": ");
        out.push_str(self.name);
        out.push('\n');
        out.extend(std::iter::repeat_n('`', self.fence));
        out.push_str(self.info);
        out.push('\n');
        out.push_str(self.body);
        if self.newline() {
            out.push('\n');
        }
        out.extend(std::iter::repeat_n('`', self.fence));
        out.push_str("\n\n");
    }
}

/// An attachment as a person reads it back, each entry between fences that its text cannot
/// close. The host frames the same entries in the same order for a model.
pub fn framed(contents: &TrayContents) -> String {
    let mut out = String::new();
    for entry in contents.entries() {
        Frame {
            title: entry.title(),
            name: entry.name(),
            info: "",
            body: entry.text(),
            fence: fence_len(entry.text()),
        }
        .render(&mut out);
    }
    out.truncate(out.trim_end_matches('\n').len());
    out.push('\n');
    out
}

/// Approved text for one file. Ephemeral.
#[derive(Clone, Debug)]
struct Loaded {
    text: String,
    fence: usize,
    digest: String,
    /// Declaration lines and their fence, for languages that support Signatures.
    signatures: Option<(String, usize)>,
}

/// What a file row in the Tray shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileState {
    Excluded,
    /// Sent, and its text has not arrived from the approved reader.
    Waiting,
    Ready {
        tokens: usize,
    },
}

/// One file in the Tray. Its text is private and ephemeral.
#[derive(Clone, Debug)]
pub struct FileEntry {
    pub path: String,
    pub role: Role,
    /// The expanded folder that added this file, if any.
    pub folder: Option<String>,
    loaded: Option<Loaded>,
}

impl FileEntry {
    pub fn is_loaded(&self) -> bool {
        self.loaded.is_some()
    }

    /// sha256 of the approved text, in hex.
    pub fn digest(&self) -> Option<&str> {
        self.loaded.as_ref().map(|l| l.digest.as_str())
    }

    pub fn bytes(&self) -> Option<usize> {
        self.loaded.as_ref().map(|l| l.text.len())
    }

    /// Whether this file can be sent as Signatures.
    pub fn can_sign(&self) -> bool {
        lang(&self.path).is_some()
    }

    /// The approximate tokens this file would cost in `role`, with framing.
    pub fn tokens_as(&self, role: Role) -> Option<usize> {
        if role == Role::Excluded {
            return Some(0);
        }
        self.frame(role).map(|frame| frame.tokens())
    }

    pub fn tokens(&self) -> Option<usize> {
        self.tokens_as(self.role)
    }

    pub fn state(&self) -> FileState {
        match (self.role, self.tokens()) {
            (Role::Excluded, _) => FileState::Excluded,
            (_, Some(tokens)) => FileState::Ready { tokens },
            (_, None) => FileState::Waiting,
        }
    }

    fn frame(&self, role: Role) -> Option<Frame<'_>> {
        let loaded = self.loaded.as_ref()?;
        let (body, fence) = match role {
            Role::Editable | Role::Reference => (loaded.text.as_str(), loaded.fence),
            Role::Signatures => {
                let (text, fence) = loaded.signatures.as_ref()?;
                (text.as_str(), *fence)
            }
            Role::Excluded => return None,
        };
        Some(Frame {
            title: role.title(),
            name: &self.path,
            info: info(&self.path),
            body,
            fence,
        })
    }

    fn loaded_bytes(&self) -> usize {
        self.loaded.as_ref().map_or(0, |l| {
            l.text.len() + l.signatures.as_ref().map_or(0, |(s, _)| s.len())
        })
    }
}

/// A labelled text block such as a rule, a review note or a gathered item. Ephemeral.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Block {
    pub kind: BlockKind,
    /// Unique within its kind. Gathering the same id again replaces the block.
    pub id: String,
    pub label: String,
    pub text: String,
    /// Whether this block goes out with the next send. Optional rules toggle this.
    pub included: bool,
    fence: usize,
}

impl Block {
    fn new(kind: BlockKind, id: &str, label: &str, text: &str) -> Result<Self, TrayError> {
        let label = label.trim();
        if id.is_empty()
            || id.len() > MAX_ID_BYTES
            || id.chars().any(unsafe_char)
            || label.is_empty()
            || label.len() > MAX_LABEL_BYTES
            || label.chars().any(unsafe_char)
        {
            return Err(TrayError::InvalidLabel);
        }
        if text.len() > MAX_BLOCK_BYTES {
            return Err(TrayError::TooLarge {
                limit: MAX_BLOCK_BYTES,
            });
        }
        if text.contains('\0') {
            return Err(TrayError::Binary);
        }
        Ok(Self {
            kind,
            id: id.to_owned(),
            label: label.to_owned(),
            text: text.to_owned(),
            included: true,
            fence: fence_len(text),
        })
    }

    /// The approximate tokens this block costs when it is included, with framing.
    pub fn tokens(&self) -> usize {
        self.frame().tokens()
    }

    fn frame(&self) -> Frame<'_> {
        Frame {
            title: self.kind.title(),
            name: &self.label,
            info: "",
            body: &self.text,
            fence: self.fence,
        }
    }

    fn entry(&self) -> TrayEntry {
        let (label, text) = (self.label.clone(), self.text.clone());
        match self.kind {
            BlockKind::Rule => TrayEntry::Rule { label, text },
            BlockKind::Note => TrayEntry::Note { label, text },
            BlockKind::Item => TrayEntry::Item { label, text },
            BlockKind::Other => TrayEntry::Other { label, text },
        }
    }
}

/// A folder group in the Tray. Its members are Tray files whose `folder` is this path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folder {
    /// The canonical folder path, never a mention. `@scope` is the folder named `@scope`.
    pub path: String,
    /// Listed files that the Tray does not hold, each counted once: past [`FOLDER_ENTRIES`],
    /// waiting while kept children fill the group, or past the Tray's capacity.
    pub more: usize,
    /// Listed files deeper than [`FOLDER_DEPTH`].
    pub deeper: usize,
    /// The listing itself was truncated, so more files may exist.
    pub partial: bool,
}

impl Folder {
    /// `+N more` when the folder did not fit.
    pub fn overflow(&self) -> Option<String> {
        match (self.more, self.partial) {
            (0, false) => None,
            (0, true) => Some("+more".to_owned()),
            (n, _) => Some(format!("+{} more", thousands(n))),
        }
    }
}

/// A bounded folder mention, ready for [`Tray::add_folder`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Expansion {
    /// The canonical folder path.
    pub folder: String,
    /// Shallowest first, then by path.
    pub members: Vec<String>,
    /// Listed files past [`FOLDER_ENTRIES`].
    pub more: usize,
    pub deeper: usize,
    pub partial: bool,
    /// The paths that `more` counts, so a refresh counts each file the Tray lacks exactly once.
    overflow: Vec<String>,
}

/// Typed mention text without its mention marker. Exactly one leading `@` is the marker, because
/// a folder such as a package scope can itself start with `@`: `@@scope/` names `@scope/`, and
/// `@scope/` names `scope/`. Text without a marker stays as it is.
pub fn strip_mention(typed: &str) -> &str {
    let typed = typed.trim();
    typed.strip_prefix('@').unwrap_or(typed)
}

/// Expands a mention such as `@crates/ui/` over paths from the approved directory listing.
///
/// The mention loses exactly one `@`, as [`strip_mention`] says. A folder path that is already
/// canonical, such as [`Folder::path`] or text that was stripped before, goes to [`expand_path`]
/// instead, so its own leading `@` is never taken for a marker.
pub fn expand_folder<S: AsRef<str>>(
    mention: &str,
    listed: &[S],
    truncated: bool,
) -> Result<Expansion, TrayError> {
    expand_path(strip_mention(mention), listed, truncated)
}

/// Expands a canonical folder path over paths from the approved directory listing. No `@` is
/// removed, so `@scope` expands the folder named `@scope`.
///
/// At most [`FOLDER_ENTRIES`] files up to [`FOLDER_DEPTH`] segments below the folder are kept,
/// shallowest first. Paths outside the folder and unsafe paths are ignored. Pass `truncated`
/// when the listing itself was cut short.
pub fn expand_path<S: AsRef<str>>(
    folder: &str,
    listed: &[S],
    truncated: bool,
) -> Result<Expansion, TrayError> {
    let folder = clean_path(folder).ok_or(TrayError::InvalidPath)?;
    let prefix = format!("{folder}/");
    let mut found = BTreeSet::new();
    let mut deeper = BTreeSet::new();
    for raw in listed.iter().take(MAX_LISTING) {
        let Some(path) = clean_path(raw.as_ref()) else {
            continue;
        };
        let Some(rest) = path.strip_prefix(&prefix) else {
            continue;
        };
        let depth = rest.split('/').count();
        if depth > FOLDER_DEPTH {
            deeper.insert(path);
        } else {
            found.insert((depth, path));
        }
    }
    let mut found = found.into_iter().map(|(_, path)| path);
    let members = found.by_ref().take(FOLDER_ENTRIES).collect();
    let overflow: Vec<String> = found.collect();
    Ok(Expansion {
        folder,
        members,
        more: overflow.len(),
        deeper: deeper.len(),
        partial: truncated || listed.len() > MAX_LISTING,
        overflow,
    })
}

/// What an add did, for a short confirmation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Added {
    pub added: usize,
    /// Already in the Tray. Their roles did not change.
    pub present: usize,
    pub invalid: usize,
    /// Refused because the Tray is full.
    pub full: usize,
}

/// What [`Tray::feed`] did with approved text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fed {
    Loaded,
    /// The text replaced different text for the same path.
    Changed,
    Unchanged,
}

/// The Tray's approximate size. Every count includes framing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Estimate {
    /// Everything that the next send carries.
    pub tokens: usize,
    pub editable: usize,
    pub reference: usize,
    pub signatures: usize,
    /// Rules, notes and other text blocks.
    pub context: usize,
    /// Files that will be sent.
    pub files: usize,
    pub excluded: usize,
    /// Sent files whose text has not arrived. Their tokens are not counted yet.
    pub waiting: usize,
    /// Text blocks that will be sent.
    pub blocks: usize,
    pub budget: Option<usize>,
}

impl Estimate {
    pub fn over_by(&self) -> Option<usize> {
        self.budget
            .and_then(|budget| self.tokens.checked_sub(budget))
            .filter(|&over| over > 0)
    }

    /// `≈2,345 of 4,000 tokens (approximate)`.
    pub fn label(&self) -> String {
        let tokens = thousands(self.tokens);
        match self.budget {
            Some(budget) => format!("≈{tokens} of {} tokens (approximate)", thousands(budget)),
            None => format!("≈{tokens} tokens (approximate)"),
        }
    }
}

/// One Reference that Fit would send as Signatures.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Demotion {
    pub path: String,
    pub before: usize,
    pub after: usize,
}

/// A proposal to show before anything changes. [`Tray::apply_fit`] applies it on confirm.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FitPlan {
    /// The Tray revision this plan was made for.
    pub revision: u64,
    /// Largest Reference first.
    pub demote: Vec<Demotion>,
    pub before: usize,
    pub after: usize,
    pub budget: usize,
}

impl FitPlan {
    pub fn saved(&self) -> usize {
        self.before.saturating_sub(self.after)
    }

    pub fn fits(&self) -> bool {
        self.after <= self.budget
    }

    pub fn summary(&self) -> String {
        let count = self.demote.len();
        let files = if count == 1 { "file" } else { "files" };
        let mut out = format!(
            "Send {count} reference {files} as signatures to save ≈{} tokens.",
            thousands(self.saved())
        );
        if !self.fits() {
            out.push_str(&format!(
                " Still over by {}.",
                thousands(self.after.saturating_sub(self.budget))
            ));
        }
        out
    }
}

/// What Fit can do for the current Tray.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Fit {
    NoBudget,
    Fits,
    Waiting {
        files: usize,
    },
    /// No Reference would get smaller as Signatures. Editable files are never demoted.
    Stuck {
        over_by: usize,
    },
    Plan(FitPlan),
}

/// One attachment in a manifest. Holds no file text, so it can be stored or shown freely.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// The shortest unique label for files, the block label otherwise.
    pub label: String,
    /// Text blocks are always Reference.
    pub role: Role,
    pub tokens: usize,
    pub kind: AttachmentKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AttachmentKind {
    File { path: String, digest: String },
    Block { kind: BlockKind, id: String },
}

/// The deterministic serialization of a Tray for one send. Ephemeral, because it holds file
/// text. The same Tray always produces the same manifest.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Manifest {
    /// Rules, then Editable, Reference and Signatures files in Tray order, then other blocks.
    pub text: String,
    pub attachments: Vec<Attachment>,
    /// The same content for a host that takes it beside the message, in the same order.
    pub entries: Vec<TrayEntry>,
    /// The sum of the attachments' approximate tokens, never below ⌈text bytes/4⌉.
    pub tokens: usize,
    /// sha256 of `text`, in hex.
    pub digest: String,
}

impl Manifest {
    pub fn is_empty(&self) -> bool {
        self.attachments.is_empty()
    }

    /// The person's plain message followed by the attachments. An empty manifest returns the
    /// message untouched, so Send behaves exactly as it does without a Tray.
    pub fn compose(&self, message: &str) -> String {
        if self.text.is_empty() {
            return message.to_owned();
        }
        let message = message.trim_end();
        let text = self.text.trim_end();
        if message.is_empty() {
            format!("{text}\n")
        } else {
            format!("{message}\n\n{text}\n")
        }
    }

    /// The ids of sent blocks of one kind, such as the notes to mark sent after a real send.
    pub fn blocks(&self, kind: BlockKind) -> impl Iterator<Item = &str> {
        self.attachments.iter().filter_map(move |a| match &a.kind {
            AttachmentKind::Block { kind: k, id } if *k == kind => Some(id.as_str()),
            _ => None,
        })
    }
}

#[derive(Default)]
struct Writer {
    text: String,
    attachments: Vec<Attachment>,
    entries: Vec<TrayEntry>,
    tokens: usize,
}

impl Writer {
    fn push(
        &mut self,
        frame: &Frame<'_>,
        label: &str,
        role: Role,
        kind: AttachmentKind,
        entry: TrayEntry,
    ) {
        let tokens = frame.tokens();
        frame.render(&mut self.text);
        self.tokens += tokens;
        self.entries.push(entry);
        self.attachments.push(Attachment {
            label: label.to_owned(),
            role,
            tokens,
            kind,
        });
    }

    fn block(&mut self, block: &Block) {
        let kind = AttachmentKind::Block {
            kind: block.kind,
            id: block.id.clone(),
        };
        self.push(
            &block.frame(),
            &block.label,
            Role::Reference,
            kind,
            block.entry(),
        );
    }
}

/// The edit set of the last real send. Durable and small, with paths only.
///
/// Review uses it to badge a change to a file outside the declared edit set. It never changes
/// review state, and later Tray edits do not move it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SentBoundary {
    pub editable: BTreeSet<String>,
    /// Every file that the send carried, in any role.
    pub files: BTreeSet<String>,
    /// sha256 of the manifest text that was sent.
    pub digest: String,
}

impl SentBoundary {
    /// Call this only after the host accepted the send that carried `manifest`.
    pub fn from_manifest(manifest: &Manifest) -> Self {
        let mut out = Self {
            digest: manifest.digest.clone(),
            ..Self::default()
        };
        for attachment in &manifest.attachments {
            if let AttachmentKind::File { path, .. } = &attachment.kind {
                out.files.insert(path.clone());
                if attachment.role == Role::Editable {
                    out.editable.insert(path.clone());
                }
            }
        }
        out
    }

    /// Whether the send declared any Editable file. Without one, nothing is outside.
    pub fn declared(&self) -> bool {
        !self.editable.is_empty()
    }

    /// Whether a changed path is outside the declared edit set. A path that cannot be
    /// normalized counts as outside.
    pub fn outside(&self, path: &str) -> bool {
        self.declared() && clean_path(path).is_none_or(|path| !self.editable.contains(&path))
    }

    pub fn outside_of<'a>(&self, changed: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
        changed
            .into_iter()
            .filter(|path| self.outside(path))
            .collect()
    }

    /// A stored boundary, or `None` when anything in it is malformed.
    pub fn decode(value: &Value) -> Option<Self> {
        let boundary = Self::deserialize(value).ok()?;
        let clean = |set: &BTreeSet<String>| {
            set.len() <= MAX_FILES
                && set
                    .iter()
                    .all(|p| clean_path(p).as_deref() == Some(p.as_str()))
        };
        let digest = boundary.digest.is_empty()
            || (boundary.digest.len() == 64
                && boundary
                    .digest
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        (clean(&boundary.files)
            && clean(&boundary.editable)
            && boundary.editable.is_subset(&boundary.files)
            && digest)
            .then_some(boundary)
    }
}

/// One file in a preset. Durable.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetFile {
    pub path: String,
    pub role: Role,
}

/// A named set of paths, roles and a budget. Durable, and never holds file text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    pub name: String,
    #[serde(default)]
    pub files: Vec<PresetFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<usize>,
}

impl Preset {
    /// A trimmed name, clean unique paths and a budget in range. Signatures on a file that
    /// cannot have them becomes Reference.
    pub fn checked(mut self) -> Result<Self, TrayError> {
        let name = self.name.trim();
        if name.is_empty() || name.len() > MAX_NAME_BYTES || name.chars().any(unsafe_char) {
            return Err(TrayError::InvalidName);
        }
        self.name = name.to_owned();
        if self.files.len() > MAX_FILES {
            return Err(TrayError::Full);
        }
        if self.budget.is_some_and(|b| !(1..=MAX_BUDGET).contains(&b)) {
            return Err(TrayError::InvalidBudget);
        }
        let mut seen = BTreeSet::new();
        for file in &mut self.files {
            file.path = clean_path(&file.path).ok_or(TrayError::InvalidPath)?;
            if !seen.insert(file.path.clone()) {
                return Err(TrayError::InvalidPath);
            }
            if file.role == Role::Signatures && lang(&file.path).is_none() {
                file.role = Role::Reference;
            }
        }
        Ok(self)
    }
}

fn valid_repo(repo: &str) -> bool {
    !repo.is_empty() && repo.len() <= MAX_ID_BYTES && !repo.chars().any(unsafe_char)
}

/// Named presets per repository, for `working-set.json`. Durable.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Presets {
    #[serde(default)]
    pub repos: BTreeMap<String, Vec<Preset>>,
}

impl Presets {
    /// Reads stored presets and drops anything malformed instead of failing.
    pub fn decode(value: &Value) -> Self {
        let mut out = Self::default();
        let Some(repos) = value.get("repos").and_then(Value::as_object) else {
            return out;
        };
        for (repo, list) in repos.iter().take(MAX_REPOS * 4) {
            if out.repos.len() >= MAX_REPOS {
                break;
            }
            let Some(list) = list.as_array().filter(|_| valid_repo(repo)) else {
                continue;
            };
            let mut kept: Vec<Preset> = Vec::new();
            for item in list.iter().take(MAX_PRESETS * 4) {
                if kept.len() >= MAX_PRESETS {
                    break;
                }
                let Some(preset) = Preset::deserialize(item)
                    .ok()
                    .and_then(|p| p.checked().ok())
                else {
                    continue;
                };
                if kept.iter().all(|k| k.name != preset.name) {
                    kept.push(preset);
                }
            }
            if !kept.is_empty() {
                out.repos.insert(repo.clone(), kept);
            }
        }
        out
    }

    pub fn encode(&self) -> Value {
        serde_json::to_value(self).unwrap_or_default()
    }

    pub fn list(&self, repo: &str) -> &[Preset] {
        self.repos.get(repo).map(Vec::as_slice).unwrap_or_default()
    }

    pub fn get(&self, repo: &str, name: &str) -> Option<&Preset> {
        self.list(repo).iter().find(|p| p.name == name)
    }

    /// Saves a preset, replacing one with the same name.
    pub fn save(&mut self, repo: &str, preset: Preset) -> Result<(), TrayError> {
        if !valid_repo(repo) {
            return Err(TrayError::InvalidRepo);
        }
        let preset = preset.checked()?;
        if !self.repos.contains_key(repo) && self.repos.len() >= MAX_REPOS {
            return Err(TrayError::Full);
        }
        let list = self.repos.entry(repo.to_owned()).or_default();
        if let Some(slot) = list.iter_mut().find(|p| p.name == preset.name) {
            *slot = preset;
            return Ok(());
        }
        if list.len() >= MAX_PRESETS {
            return Err(TrayError::Full);
        }
        list.push(preset);
        Ok(())
    }

    pub fn remove(&mut self, repo: &str, name: &str) -> bool {
        let Some(list) = self.repos.get_mut(repo) else {
            return false;
        };
        let before = list.len();
        list.retain(|p| p.name != name);
        let removed = list.len() != before;
        if list.is_empty() {
            self.repos.remove(repo);
        }
        removed
    }
}

/// Exactly what the next send contains, for one task.
///
/// Durable through [`Tray::preset`] and [`Tray::last_sent`]: paths, roles, the budget and the
/// last sent edit set. Ephemeral: file text, signatures, blocks, folder groups and revisions.
/// Every change bumps [`Tray::revision`], which invalidates earlier Fit plans.
#[derive(Clone, Debug, Default)]
pub struct Tray {
    files: Vec<FileEntry>,
    blocks: Vec<Block>,
    folders: Vec<Folder>,
    budget: Option<usize>,
    revision: u64,
    last_sent: Option<SentBoundary>,
}

impl Tray {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn files(&self) -> &[FileEntry] {
        &self.files
    }

    pub fn blocks(&self) -> &[Block] {
        &self.blocks
    }

    pub fn folders(&self) -> &[Folder] {
        &self.folders
    }

    pub fn budget(&self) -> Option<usize> {
        self.budget
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn last_sent(&self) -> Option<&SentBoundary> {
        self.last_sent.as_ref()
    }

    pub fn is_empty(&self) -> bool {
        self.files.is_empty() && self.blocks.is_empty()
    }

    pub fn file(&self, path: &str) -> Option<&FileEntry> {
        let path = clean_path(path)?;
        self.files.iter().find(|f| f.path == path)
    }

    /// The shortest unique label of each file, in Tray order.
    pub fn labels(&self) -> Vec<String> {
        short_labels(
            &self
                .files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
        )
    }

    /// Adds one file without text. Returns `false` when it is already in the Tray, whose role
    /// then stays as it was.
    pub fn add_file(&mut self, path: &str, role: Role) -> Result<bool, TrayError> {
        let path = clean_path(path).ok_or(TrayError::InvalidPath)?;
        if role == Role::Signatures && lang(&path).is_none() {
            return Err(TrayError::Unsupported);
        }
        if self.files.iter().any(|f| f.path == path) {
            return Ok(false);
        }
        if self.files.len() >= MAX_FILES {
            return Err(TrayError::Full);
        }
        self.files.push(FileEntry {
            path,
            role,
            folder: None,
            loaded: None,
        });
        self.touch();
        Ok(true)
    }

    /// Adds files in order, each once, such as a picker's gathered selection.
    pub fn add_files<S: AsRef<str>>(&mut self, paths: &[S], role: Role) -> Added {
        let mut added = Added::default();
        for path in paths {
            match self.add_file(path.as_ref(), role) {
                Ok(true) => added.added += 1,
                Ok(false) => added.present += 1,
                Err(TrayError::Full) => added.full += 1,
                Err(_) => added.invalid += 1,
            }
        }
        added
    }

    /// Removes one file. A folder group left without files goes with it.
    pub fn remove(&mut self, path: &str) -> bool {
        let Ok(index) = self.index(path) else {
            return false;
        };
        self.files.remove(index);
        self.prune_folders();
        self.touch();
        true
    }

    pub fn set_role(&mut self, path: &str, role: Role) -> Result<(), TrayError> {
        let index = self.index(path)?;
        let Some(entry) = self.files.get_mut(index) else {
            return Err(TrayError::NotInTray);
        };
        if role == Role::Signatures && lang(&entry.path).is_none() {
            return Err(TrayError::Unsupported);
        }
        if entry.role != role {
            entry.role = role;
            self.touch();
        }
        Ok(())
    }

    /// Excludes a sent file, or brings an excluded one back as Reference. Toggling never
    /// promotes a file to Editable.
    pub fn toggle(&mut self, path: &str) -> Result<Role, TrayError> {
        let index = self.index(path)?;
        let Some(entry) = self.files.get_mut(index) else {
            return Err(TrayError::NotInTray);
        };
        let next = if entry.role == Role::Excluded {
            Role::Reference
        } else {
            Role::Excluded
        };
        entry.role = next;
        self.touch();
        Ok(next)
    }

    /// Adds an expanded folder as toggleable Reference children, at most [`FOLDER_ENTRIES`] per
    /// group. Expanding the same folder again refreshes its children and keeps their roles.
    ///
    /// Only a whole listing proves that a child is gone, so only a complete expansion drops
    /// children it no longer lists. A partial or capped one keeps every child with its role, so
    /// a file that the person excluded never comes back as a Reference. A file belongs to the
    /// first group that added it, and a group left without files is dropped.
    ///
    /// [`Folder::more`] counts each listed file that the Tray does not hold once. A kept child
    /// that a refresh listed past the cap is still in the Tray, so it is not counted.
    pub fn add_folder(&mut self, expansion: Expansion) -> Added {
        let Expansion {
            folder,
            members,
            more,
            deeper,
            partial,
            overflow,
        } = expansion;
        let mut added = Added::default();
        if clean_path(&folder).as_deref() != Some(folder.as_str()) {
            added.invalid = members.len();
            return added;
        }
        if !self.folders.iter().any(|f| f.path == folder) && self.folders.len() >= MAX_FOLDERS {
            added.full = members.len();
            return added;
        }
        // An expansion whose `more` was raised after it was made counts files whose paths it
        // does not carry. They cannot be matched, so each counts as missing and the listing as
        // incomplete.
        let unknown = more.saturating_sub(overflow.len());
        let prefix = format!("{folder}/");
        let mut fresh: Vec<String> = Vec::new();
        // Listed files that the group does not take now.
        let mut waiting = overflow;
        for path in members {
            match clean_path(&path) {
                Some(path) if path.starts_with(&prefix) && !fresh.contains(&path) => {
                    if fresh.len() < FOLDER_ENTRIES {
                        fresh.push(path);
                    } else {
                        waiting.push(path);
                    }
                }
                _ => added.invalid += 1,
            }
        }
        let complete = !partial && waiting.is_empty() && unknown == 0;
        if complete {
            self.files.retain(|f| {
                f.folder.as_deref() != Some(folder.as_str()) || fresh.contains(&f.path)
            });
        }
        let mut members = self
            .files
            .iter()
            .filter(|f| f.folder.as_deref() == Some(folder.as_str()))
            .count();
        for path in fresh {
            if self.files.iter().any(|f| f.path == path) {
                added.present += 1;
            } else if members >= FOLDER_ENTRIES {
                // Kept children fill the group, so a newly listed file waits in the overflow.
                waiting.push(path);
            } else if self.files.len() >= MAX_FILES {
                added.full += 1;
                waiting.push(path);
            } else {
                self.files.push(FileEntry {
                    path,
                    role: Role::Reference,
                    folder: Some(folder.clone()),
                    loaded: None,
                });
                members += 1;
                added.added += 1;
            }
        }
        let held: BTreeSet<&str> = self.files.iter().map(|f| f.path.as_str()).collect();
        let missing: BTreeSet<&str> = waiting
            .iter()
            .map(String::as_str)
            .filter(|path| !held.contains(path))
            .collect();
        let group = Folder {
            path: folder,
            more: missing.len().saturating_add(unknown),
            deeper,
            partial,
        };
        match self.folders.iter_mut().find(|f| f.path == group.path) {
            Some(slot) => *slot = group,
            None => self.folders.push(group),
        }
        self.prune_folders();
        self.touch();
        added
    }

    /// Removes a folder group and the children it added. Files that another group added stay.
    ///
    /// `folder` is the group's canonical path, as [`Folder::path`] holds it, never a mention. So
    /// `@scope` removes the group of the folder `@scope` and leaves the group of `scope`. Pass
    /// typed mention text through [`strip_mention`] first.
    pub fn remove_folder(&mut self, folder: &str) -> bool {
        let Some(folder) = clean_path(folder) else {
            return false;
        };
        let before = self.folders.len();
        self.folders.retain(|f| f.path != folder);
        if self.folders.len() == before {
            return false;
        }
        self.files
            .retain(|f| f.folder.as_deref() != Some(folder.as_str()));
        self.prune_folders();
        self.touch();
        true
    }

    /// Drops every folder group that no longer has a file in the Tray, so an empty Tray has no
    /// groups and a group never holds a slot for nothing.
    fn prune_folders(&mut self) {
        let files = &self.files;
        self.folders.retain(|group| {
            files
                .iter()
                .any(|f| f.folder.as_deref() == Some(group.path.as_str()))
        });
    }

    /// Sent files that still need text, in Tray order. Request each through the approved
    /// reader and pass the result to [`Tray::feed`].
    pub fn wanted(&self) -> impl Iterator<Item = &str> {
        self.files
            .iter()
            .filter(|f| f.role.is_sent() && f.loaded.is_none())
            .map(|f| f.path.as_str())
    }

    /// Accepts approved text for a file that is already in the Tray. Text for any other path
    /// is refused, so only what the person gathered can reach the model.
    pub fn feed(&mut self, path: &str, text: String) -> Result<Fed, TrayError> {
        let index = self.index(path)?;
        if text.len() > MAX_FILE_BYTES {
            return Err(TrayError::TooLarge {
                limit: MAX_FILE_BYTES,
            });
        }
        if text.contains('\0') {
            return Err(TrayError::Binary);
        }
        let Some(entry) = self.files.get(index) else {
            return Err(TrayError::NotInTray);
        };
        let digest = sha256_hex(text.as_bytes());
        let fed = match entry.loaded.as_ref() {
            Some(loaded) if loaded.digest == digest => return Ok(Fed::Unchanged),
            Some(_) => Fed::Changed,
            None => Fed::Loaded,
        };
        let signatures = signatures(&entry.path, &text).map(|s| {
            let fence = fence_len(&s);
            (s, fence)
        });
        let incoming = text.len() + signatures.as_ref().map_or(0, |(s, _)| s.len());
        if self.used_bytes().saturating_sub(entry.loaded_bytes()) + incoming > MAX_TRAY_BYTES {
            return Err(TrayError::Full);
        }
        if let Some(entry) = self.files.get_mut(index) {
            entry.loaded = Some(Loaded {
                fence: fence_len(&text),
                text,
                digest,
                signatures,
            });
        }
        self.touch();
        Ok(fed)
    }

    /// Drops all file text, for example when the task's pinned revision changes. Paths and
    /// roles stay, and [`Tray::wanted`] lists them again.
    pub fn forget_contents(&mut self) {
        for file in &mut self.files {
            file.loaded = None;
        }
        self.touch();
    }

    /// Gathers one labelled text block, such as a note, an item or a rule. The same kind and id
    /// replaces the earlier block in place. Explicit gathering always includes the block.
    pub fn gather(
        &mut self,
        kind: BlockKind,
        id: &str,
        label: &str,
        text: &str,
    ) -> Result<(), TrayError> {
        let block = Block::new(kind, id, label, text)?;
        let index = self
            .blocks
            .iter()
            .position(|b| b.kind == kind && b.id == block.id);
        let old = index
            .and_then(|i| self.blocks.get(i))
            .map_or(0, |b| b.text.len());
        if self.used_bytes().saturating_sub(old) + block.text.len() > MAX_TRAY_BYTES {
            return Err(TrayError::Full);
        }
        let full = self.blocks.len() >= MAX_BLOCKS;
        match index.and_then(|i| self.blocks.get_mut(i)) {
            Some(slot) => *slot = block,
            None if full => return Err(TrayError::Full),
            None => self.blocks.push(block),
        }
        self.touch();
        Ok(())
    }

    /// Replaces every block of one kind with `(id, label, text)` items, keeping the include
    /// toggle of ids that stay. Rules use this whenever the Tray's files change. The first of
    /// two equal ids wins. Nothing changes when any item is invalid or the Tray would overflow.
    /// Items equal to the current blocks change nothing either, so the revision stays and a Fit
    /// plan made before a repeated rule sync still applies.
    pub fn set_blocks<'a>(
        &mut self,
        kind: BlockKind,
        items: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
    ) -> Result<(), TrayError> {
        let items: Vec<_> = items.into_iter().take(MAX_BLOCKS + 1).collect();
        if items.len() > MAX_BLOCKS {
            return Err(TrayError::Full);
        }
        let mut fresh: Vec<Block> = Vec::with_capacity(items.len());
        for (id, label, text) in items {
            let mut block = Block::new(kind, id, label, text)?;
            if fresh.iter().any(|b| b.id == block.id) {
                continue;
            }
            if let Some(old) = self
                .blocks
                .iter()
                .find(|b| b.kind == kind && b.id == block.id)
            {
                block.included = old.included;
            }
            fresh.push(block);
        }
        let current = self.blocks.iter().filter(|b| b.kind == kind);
        if current.clone().count() == fresh.len() && current.zip(&fresh).all(|(a, b)| a == b) {
            return Ok(());
        }
        let (others, other_bytes) = self
            .blocks
            .iter()
            .filter(|b| b.kind != kind)
            .fold((0, 0), |(n, bytes), b| (n + 1, bytes + b.text.len()));
        let file_bytes: usize = self.files.iter().map(FileEntry::loaded_bytes).sum();
        let fresh_bytes: usize = fresh.iter().map(|b| b.text.len()).sum();
        if others + fresh.len() > MAX_BLOCKS
            || file_bytes + other_bytes + fresh_bytes > MAX_TRAY_BYTES
        {
            return Err(TrayError::Full);
        }
        self.blocks.retain(|b| b.kind != kind);
        self.blocks.extend(fresh);
        self.touch();
        Ok(())
    }

    /// Flips whether a block goes out with the next send. Returns the new state.
    pub fn toggle_block(&mut self, kind: BlockKind, id: &str) -> Option<bool> {
        let block = self
            .blocks
            .iter_mut()
            .find(|b| b.kind == kind && b.id == id)?;
        block.included = !block.included;
        let included = block.included;
        self.touch();
        Some(included)
    }

    pub fn remove_block(&mut self, kind: BlockKind, id: &str) -> bool {
        let before = self.blocks.len();
        self.blocks.retain(|b| b.kind != kind || b.id != id);
        let removed = self.blocks.len() != before;
        if removed {
            self.touch();
        }
        removed
    }

    pub fn set_budget(&mut self, budget: Option<usize>) -> Result<(), TrayError> {
        if budget.is_some_and(|b| !(1..=MAX_BUDGET).contains(&b)) {
            return Err(TrayError::InvalidBudget);
        }
        if self.budget != budget {
            self.budget = budget;
            self.touch();
        }
        Ok(())
    }

    pub fn estimate(&self) -> Estimate {
        let mut out = Estimate {
            budget: self.budget,
            ..Estimate::default()
        };
        for file in &self.files {
            if !file.role.is_sent() {
                out.excluded += 1;
                continue;
            }
            out.files += 1;
            let Some(tokens) = file.tokens() else {
                out.waiting += 1;
                continue;
            };
            match file.role {
                Role::Editable => out.editable += tokens,
                Role::Reference => out.reference += tokens,
                Role::Signatures => out.signatures += tokens,
                Role::Excluded => {}
            }
        }
        for block in self.blocks.iter().filter(|b| b.included) {
            out.blocks += 1;
            out.context += block.tokens();
        }
        out.tokens = out.editable + out.reference + out.signatures + out.context;
        out
    }

    /// Whether Send may carry this Tray. The page disables Send and shows the reason otherwise.
    pub fn check(&self) -> Result<(), Blocked> {
        let estimate = self.estimate();
        if estimate.waiting > 0 {
            return Err(Blocked::Waiting {
                files: estimate.waiting,
            });
        }
        match estimate.budget {
            Some(budget) if estimate.tokens > budget => Err(Blocked::OverBudget {
                tokens: estimate.tokens,
                budget,
            }),
            _ => Ok(()),
        }
    }

    /// Proposes sending the largest References as Signatures until the Tray fits. Nothing
    /// changes until the person confirms with [`Tray::apply_fit`]. Editable files, blocks and
    /// files without a signature heuristic are never touched.
    pub fn propose_fit(&self) -> Fit {
        let Some(budget) = self.budget else {
            return Fit::NoBudget;
        };
        let estimate = self.estimate();
        if estimate.waiting > 0 {
            return Fit::Waiting {
                files: estimate.waiting,
            };
        }
        if estimate.tokens <= budget {
            return Fit::Fits;
        }
        let mut candidates: Vec<Demotion> = self
            .files
            .iter()
            .filter(|f| f.role == Role::Reference)
            .filter_map(|f| {
                let before = f.tokens_as(Role::Reference)?;
                let after = f.tokens_as(Role::Signatures)?;
                (after < before).then(|| Demotion {
                    path: f.path.clone(),
                    before,
                    after,
                })
            })
            .collect();
        candidates.sort_by(|a, b| b.before.cmp(&a.before).then_with(|| a.path.cmp(&b.path)));
        let mut after = estimate.tokens;
        let mut demote = Vec::new();
        for candidate in candidates {
            if after <= budget {
                break;
            }
            after = after.saturating_sub(candidate.before - candidate.after);
            demote.push(candidate);
        }
        if demote.is_empty() {
            return Fit::Stuck {
                over_by: estimate.tokens - budget,
            };
        }
        Fit::Plan(FitPlan {
            revision: self.revision,
            demote,
            before: estimate.tokens,
            after,
            budget,
        })
    }

    /// Applies a confirmed plan. A plan made for an earlier revision, or one that names
    /// anything except a Reference with signatures, changes nothing.
    pub fn apply_fit(&mut self, plan: &FitPlan) -> Result<usize, TrayError> {
        if plan.revision != self.revision || plan.demote.len() > MAX_FILES {
            return Err(TrayError::Stale);
        }
        let mut indices = Vec::with_capacity(plan.demote.len());
        for demotion in &plan.demote {
            let index = self
                .files
                .iter()
                .position(|f| {
                    f.path == demotion.path
                        && f.role == Role::Reference
                        && f.tokens_as(Role::Signatures).is_some()
                })
                .ok_or(TrayError::Stale)?;
            indices.push(index);
        }
        for index in indices {
            if let Some(entry) = self.files.get_mut(index) {
                entry.role = Role::Signatures;
            }
        }
        self.touch();
        Ok(plan.saved())
    }

    /// Serializes the Tray for one send, or says why Send is disabled. Excluded files and
    /// blocks are left out. Rules come first, then files by role in Tray order, then notes,
    /// items and other blocks in gather order.
    pub fn manifest(&self) -> Result<Manifest, Blocked> {
        self.check()?;
        let labels = self.labels();
        let mut out = Writer::default();
        for block in self
            .blocks
            .iter()
            .filter(|b| b.included && b.kind == BlockKind::Rule)
        {
            out.block(block);
        }
        for (role, sent) in [
            (Role::Editable, TrayRole::Editable),
            (Role::Reference, TrayRole::Reference),
            (Role::Signatures, TrayRole::Signatures),
        ] {
            for (file, label) in self
                .files
                .iter()
                .zip(&labels)
                .filter(|(f, _)| f.role == role)
            {
                let (Some(frame), Some(loaded)) = (file.frame(role), file.loaded.as_ref()) else {
                    return Err(Blocked::Waiting { files: 1 });
                };
                let kind = AttachmentKind::File {
                    path: file.path.clone(),
                    digest: loaded.digest.clone(),
                };
                let entry = TrayEntry::File {
                    role: sent,
                    path: file.path.clone(),
                    text: frame.body.to_owned(),
                };
                out.push(&frame, label, role, kind, entry);
            }
        }
        for block in self
            .blocks
            .iter()
            .filter(|b| b.included && b.kind != BlockKind::Rule)
        {
            out.block(block);
        }
        let digest = sha256_hex(out.text.as_bytes());
        Ok(Manifest {
            text: out.text,
            attachments: out.attachments,
            entries: out.entries,
            tokens: out.tokens,
            digest,
        })
    }

    /// Records the edit set of the last real send, or restores a stored one.
    pub fn set_last_sent(&mut self, boundary: Option<SentBoundary>) {
        self.last_sent = boundary;
    }

    /// The current paths, roles and budget as a named preset.
    pub fn preset(&self, name: &str) -> Result<Preset, TrayError> {
        Preset {
            name: name.to_owned(),
            files: self
                .files
                .iter()
                .map(|f| PresetFile {
                    path: f.path.clone(),
                    role: f.role,
                })
                .collect(),
            budget: self.budget,
        }
        .checked()
    }

    /// Replaces the Tray's files with a preset's, keeping text already loaded for the same
    /// paths. Blocks stay. The preset's budget applies when it has one.
    pub fn apply_preset(&mut self, preset: &Preset) -> Added {
        let mut previous: BTreeMap<String, Loaded> = std::mem::take(&mut self.files)
            .into_iter()
            .filter_map(|f| Some((f.path, f.loaded?)))
            .collect();
        self.folders.clear();
        let mut added = Added::default();
        for (i, file) in preset.files.iter().enumerate() {
            if self.files.len() >= MAX_FILES {
                added.full += preset.files.len() - i;
                break;
            }
            let Some(path) = clean_path(&file.path) else {
                added.invalid += 1;
                continue;
            };
            if self.files.iter().any(|f| f.path == path) {
                added.present += 1;
                continue;
            }
            let role = if file.role == Role::Signatures && lang(&path).is_none() {
                Role::Reference
            } else {
                file.role
            };
            let loaded = previous.remove(&path);
            self.files.push(FileEntry {
                path,
                role,
                folder: None,
                loaded,
            });
            added.added += 1;
        }
        if let Some(budget) = preset.budget.filter(|b| (1..=MAX_BUDGET).contains(b)) {
            self.budget = Some(budget);
        }
        self.touch();
        added
    }

    /// Empties files, folders and blocks. The budget and the last sent edit set stay.
    pub fn clear(&mut self) {
        self.files.clear();
        self.folders.clear();
        self.blocks.clear();
        self.touch();
    }

    fn index(&self, path: &str) -> Result<usize, TrayError> {
        let path = clean_path(path).ok_or(TrayError::InvalidPath)?;
        self.files
            .iter()
            .position(|f| f.path == path)
            .ok_or(TrayError::NotInTray)
    }

    fn used_bytes(&self) -> usize {
        self.files
            .iter()
            .map(FileEntry::loaded_bytes)
            .sum::<usize>()
            + self.blocks.iter().map(|b| b.text.len()).sum::<usize>()
    }

    fn touch(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const EDIT: &str = "crates/ui/src/lib.rs";
    const BIG: &str = "crates/app/src/big.rs";

    /// Text whose block in `role` is exactly `tokens` tokens, starting with `head`.
    fn sized(path: &str, role: Role, tokens: usize, head: &str) -> String {
        let empty = Frame {
            title: role.title(),
            name: path,
            info: info(path),
            body: "",
            fence: 3,
        }
        .bytes();
        let mut text = head.to_owned();
        text.push_str(&"x".repeat(tokens * 4 - empty - head.len() - 1));
        text.push('\n');
        text
    }

    fn tray_with(files: &[(&str, Role, String)]) -> Tray {
        let mut tray = Tray::new();
        for (path, role, text) in files {
            assert_eq!(tray.add_file(path, *role), Ok(true));
            assert_eq!(tray.feed(path, text.clone()), Ok(Fed::Loaded));
        }
        tray
    }

    #[test]
    fn fit_demotes_the_reference_and_keeps_editable_bytes_identical() {
        let editable = sized(EDIT, Role::Editable, 2_000, "pub fn edit() {}\n");
        let head = "pub struct Big;\nimpl Big {\n    pub fn new() -> Self {\n";
        let reference = sized(BIG, Role::Reference, 3_000, head);
        let mut tray = tray_with(&[
            (EDIT, Role::Editable, editable.clone()),
            (BIG, Role::Reference, reference),
        ]);
        tray.set_budget(Some(4_000)).unwrap();
        let before = tray.estimate();
        assert_eq!(
            (before.editable, before.reference, before.tokens),
            (2_000, 3_000, 5_000)
        );
        assert_eq!(
            tray.check(),
            Err(Blocked::OverBudget {
                tokens: 5_000,
                budget: 4_000
            })
        );

        let Fit::Plan(plan) = tray.propose_fit() else {
            panic!("Fit should propose a plan");
        };
        assert_eq!(
            plan.demote
                .iter()
                .map(|d| d.path.as_str())
                .collect::<Vec<_>>(),
            [BIG]
        );
        assert!(plan.fits());
        assert!(plan.summary().contains("1 reference file"));
        assert_eq!(tray.file(BIG).map(|f| f.role), Some(Role::Reference));

        assert_eq!(tray.apply_fit(&plan), Ok(plan.saved()));
        assert_eq!(tray.file(BIG).map(|f| f.role), Some(Role::Signatures));
        assert_eq!(tray.file(EDIT).map(|f| f.role), Some(Role::Editable));
        let manifest = tray.manifest().unwrap();
        assert_eq!(manifest.tokens, plan.after);
        assert!(manifest.tokens <= 4_000);
        assert!(approx_tokens(manifest.text.len()) <= 4_000);
        assert!(
            manifest
                .text
                .contains(&format!("Editable: {EDIT}\n```rs\n{editable}```\n"))
        );
        assert!(manifest.text.contains(&format!(
            "Signatures: {BIG}\n```rs\n1: pub struct Big;\n2: impl Big {{\n3:     pub fn new() -> Self {{\n```\n"
        )));
        assert_eq!(tray.apply_fit(&plan), Err(TrayError::Stale));
    }

    #[test]
    fn a_lone_editable_over_budget_disables_send_with_the_excess() {
        let text = sized(EDIT, Role::Editable, 5_000, "");
        let mut tray = tray_with(&[(EDIT, Role::Editable, text)]);
        tray.set_budget(Some(4_000)).unwrap();
        let blocked = tray.check().unwrap_err();
        assert_eq!(blocked.over_by(), Some(1_000));
        assert!(blocked.to_string().contains("over by 1,000"), "{blocked}");
        assert_eq!(tray.manifest(), Err(blocked));
        assert_eq!(tray.propose_fit(), Fit::Stuck { over_by: 1_000 });
        assert_eq!(
            tray.estimate().label(),
            "≈5,000 of 4,000 tokens (approximate)"
        );
        tray.set_budget(Some(5_000)).unwrap();
        assert_eq!(tray.check(), Ok(()));
        assert_eq!(tray.propose_fit(), Fit::Fits);
    }

    #[test]
    fn fit_takes_the_largest_references_first_and_stops_once_within_budget() {
        let a = "crates/x/a.rs";
        let b = "crates/x/b.ts";
        let md = "docs/notes.md";
        let mut tray = tray_with(&[
            (EDIT, Role::Editable, sized(EDIT, Role::Editable, 3_000, "")),
            (
                a,
                Role::Reference,
                sized(a, Role::Reference, 1_500, "pub fn a() {}\n"),
            ),
            (
                b,
                Role::Reference,
                sized(b, Role::Reference, 1_200, "export function b() {}\n"),
            ),
            (
                md,
                Role::Reference,
                sized(md, Role::Reference, 2_000, "# Notes\n"),
            ),
        ]);
        let names = |fit: Fit| match fit {
            Fit::Plan(plan) => plan.demote.into_iter().map(|d| d.path).collect::<Vec<_>>(),
            other => panic!("expected a plan, got {other:?}"),
        };
        tray.set_budget(Some(6_300)).unwrap();
        assert_eq!(names(tray.propose_fit()), [a]);
        tray.set_budget(Some(5_500)).unwrap();
        assert_eq!(names(tray.propose_fit()), [a, b]);
        tray.set_budget(Some(4_000)).unwrap();
        let Fit::Plan(plan) = tray.propose_fit() else {
            panic!("Fit should still propose the demotions it has");
        };
        assert!(!plan.fits());
        assert!(plan.summary().contains("Still over by"));
        assert_eq!(
            tray.set_role(md, Role::Signatures),
            Err(TrayError::Unsupported)
        );

        tray.toggle(md).unwrap();
        assert_eq!(tray.apply_fit(&plan), Err(TrayError::Stale));
        let forged = FitPlan {
            revision: tray.revision(),
            demote: vec![Demotion {
                path: EDIT.into(),
                before: 1,
                after: 0,
            }],
            before: 1,
            after: 0,
            budget: 1,
        };
        assert_eq!(tray.apply_fit(&forged), Err(TrayError::Stale));
        assert_eq!(tray.file(EDIT).map(|f| f.role), Some(Role::Editable));
        assert_eq!(tray.file(a).map(|f| f.role), Some(Role::Reference));
    }

    #[test]
    fn folder_mentions_are_bounded_and_report_overflow() {
        let mut listed: Vec<String> = (0..250).map(|i| format!("crates/gen/f{i:03}.rs")).collect();
        listed.extend(
            [
                "crates/a/b/c/d/deep.rs",
                "docs/outside.md",
                "crates/gen/f000.rs",
                "crates/../escape.rs",
                "crates/.hidden/x.rs",
            ]
            .map(String::from),
        );
        let expansion = expand_folder("@crates/", &listed, false).unwrap();
        assert_eq!(expansion.folder, "crates");
        assert_eq!(expansion.members.len(), FOLDER_ENTRIES);
        assert_eq!(
            (expansion.more, expansion.deeper, expansion.partial),
            (50, 1, false)
        );
        assert_eq!(
            expansion.members.first().map(String::as_str),
            Some("crates/gen/f000.rs")
        );

        let mut tray = Tray::new();
        assert_eq!(tray.add_folder(expansion).added, FOLDER_ENTRIES);
        assert_eq!(tray.folders()[0].overflow().as_deref(), Some("+50 more"));
        assert!(
            tray.files()
                .iter()
                .all(|f| { f.role == Role::Reference && f.folder.as_deref() == Some("crates") })
        );
        assert_eq!(tray.wanted().count(), FOLDER_ENTRIES);
        assert!(expand_folder("@../", &listed, false).is_err());
        assert!(expand_folder("@crates/", &listed, true).unwrap().partial);
        assert!(
            !tray.remove_folder("@crates/"),
            "a mention is not a group's path"
        );
        assert_eq!(tray.files().len(), FOLDER_ENTRIES);
        assert!(tray.remove_folder("crates/"));
        assert!(tray.files().is_empty() && tray.folders().is_empty());
    }

    #[test]
    fn duplicate_basenames_get_unique_suffixes_and_exclusion_updates_the_estimate() {
        let listed = [
            "crates/ui/src/lib.rs",
            "crates/app/src/lib.rs",
            "crates/ui/src/tray.rs",
        ];
        let mut tray = Tray::new();
        tray.add_folder(expand_folder("@crates/", &listed, false).unwrap());
        assert_eq!(
            tray.labels(),
            ["app/src/lib.rs", "ui/src/lib.rs", "tray.rs"]
        );
        for path in listed {
            tray.feed(path, format!("// {path}\npub fn f() {{}}\n"))
                .unwrap();
        }
        let before = tray.estimate();
        let app = "crates/app/src/lib.rs";
        let cost = tray.file(app).and_then(FileEntry::tokens).unwrap();

        assert_eq!(tray.toggle(app), Ok(Role::Excluded));
        assert_eq!(
            tray.file(app).map(FileEntry::state),
            Some(FileState::Excluded)
        );
        let after = tray.estimate();
        assert_eq!(after.tokens, before.tokens - cost);
        assert_eq!((after.files, after.excluded), (2, 1));
        let manifest = tray.manifest().unwrap();
        assert!(!manifest.text.contains(app));
        let labels: Vec<_> = manifest
            .attachments
            .iter()
            .map(|a| a.label.as_str())
            .collect();
        assert_eq!(labels, ["ui/src/lib.rs", "tray.rs"]);

        assert_eq!(tray.toggle(app), Ok(Role::Reference));
        assert_eq!(tray.estimate().tokens, before.tokens);
        // Refreshing the folder keeps roles and drops children that are gone.
        tray.set_role(app, Role::Editable).unwrap();
        let refreshed = expand_folder("@crates", &listed[..2], false).unwrap();
        assert_eq!(tray.add_folder(refreshed).present, 2);
        assert_eq!(tray.file(app).map(|f| f.role), Some(Role::Editable));
        assert!(tray.file("crates/ui/src/tray.rs").is_none());
    }

    #[test]
    fn a_partial_refresh_never_brings_an_excluded_child_back() {
        let listed = ["src/a.rs", "src/private.rs", "src/z.rs"];
        let mut tray = Tray::new();
        tray.add_folder(expand_folder("@src/", &listed, false).unwrap());
        assert_eq!(tray.toggle("src/private.rs"), Ok(Role::Excluded));

        // A cut-short listing that omits the file proves nothing, so the child and its role stay.
        let truncated = expand_folder("@src/", &["src/a.rs"], true).unwrap();
        assert_eq!(tray.add_folder(truncated).present, 1);
        assert_eq!(
            tray.file("src/private.rs").map(|f| f.role),
            Some(Role::Excluded)
        );
        assert_eq!(tray.file("src/z.rs").map(|f| f.role), Some(Role::Reference));
        assert_eq!(tray.folders()[0].overflow().as_deref(), Some("+more"));

        // The whole listing finds it again, still excluded, and nothing of it is sent.
        let whole = expand_folder("@src/", &listed, false).unwrap();
        assert_eq!(tray.add_folder(whole).present, 3);
        assert_eq!(
            tray.file("src/private.rs").map(|f| f.role),
            Some(Role::Excluded)
        );
        assert!(!tray.wanted().any(|p| p == "src/private.rs"));

        // Only a whole listing that lacks a child drops it.
        let gone = expand_folder("@src/", &["src/a.rs", "src/z.rs"], false).unwrap();
        tray.add_folder(gone);
        assert!(tray.file("src/private.rs").is_none());
        assert_eq!(tray.files().len(), 2);
    }

    #[test]
    fn a_capped_refresh_keeps_displaced_children_and_their_roles() {
        let mut listed: Vec<String> = (1..=FOLDER_ENTRIES + 1)
            .map(|i| format!("gen/f{i:03}.rs"))
            .collect();
        let mut tray = Tray::new();
        tray.add_folder(expand_folder("@gen/", &listed, false).unwrap());
        let last = format!("gen/f{FOLDER_ENTRIES:03}.rs");
        assert_eq!(tray.toggle(&last), Ok(Role::Excluded));

        // A new file sorts first and pushes the excluded one past the cap of the listing.
        listed.push("gen/f000.rs".into());
        let capped = expand_folder("@gen/", &listed, false).unwrap();
        assert!(!capped.members.contains(&last) && capped.more == 2);
        let added = tray.add_folder(capped);
        assert_eq!((added.added, added.present), (0, FOLDER_ENTRIES - 1));
        assert_eq!(tray.file(&last).map(|f| f.role), Some(Role::Excluded));
        assert!(
            tray.file("gen/f000.rs").is_none(),
            "the group stays within its cap"
        );
        assert_eq!(tray.files().len(), FOLDER_ENTRIES);
        // Only f000 and f201 are missing. The excluded child past the cap is still held.
        assert_eq!(tray.folders()[0].more, 2);
        assert_eq!(tray.folders()[0].overflow().as_deref(), Some("+2 more"));

        // A listed file that the Tray holds on its own is not missing either.
        let extra = format!("gen/f{:03}.rs", FOLDER_ENTRIES + 1);
        assert_eq!(tray.add_file(&extra, Role::Reference), Ok(true));
        tray.add_folder(expand_folder("@gen/", &listed, false).unwrap());
        assert_eq!(tray.folders()[0].overflow().as_deref(), Some("+1 more"));
    }

    #[test]
    fn the_overflow_counts_each_file_the_full_tray_refused_once() {
        let mut tray = Tray::new();
        let solo: Vec<String> = (0..MAX_FILES - 3).map(|i| format!("solo/{i}.rs")).collect();
        assert_eq!(tray.add_files(&solo, Role::Reference).added, MAX_FILES - 3);
        let listed = ["lib/a.rs", "lib/b.rs", "lib/c.rs", "lib/d.rs", "lib/e.rs"];
        let added = tray.add_folder(expand_folder("@lib/", &listed, false).unwrap());
        assert_eq!((added.added, added.full), (3, 2));
        assert_eq!(tray.folders()[0].overflow().as_deref(), Some("+2 more"));

        // Refreshing while still full counts the same two files, not four.
        let added = tray.add_folder(expand_folder("@lib/", &listed, false).unwrap());
        assert_eq!((added.present, added.full), (3, 2));
        assert_eq!(tray.folders()[0].more, 2);

        // With room again the refresh takes them in and the overflow empties.
        assert!(tray.remove("solo/0.rs") && tray.remove("solo/1.rs"));
        let added = tray.add_folder(expand_folder("@lib/", &listed, false).unwrap());
        assert_eq!((added.added, added.present, added.full), (2, 3, 0));
        assert_eq!(tray.folders()[0].overflow(), None);
    }

    #[test]
    fn one_marker_is_stripped_so_a_scoped_folder_gathers_only_its_own_files() {
        let listed = ["@scope/a.ts", "scope/b.ts"];
        assert_eq!(strip_mention(" @@scope/ "), "@scope/");
        assert_eq!(strip_mention("@scope/"), "scope/");
        assert_eq!(strip_mention("scope/"), "scope/");

        let scoped = expand_folder("@@scope/", &listed, false).unwrap();
        assert_eq!(scoped.folder, "@scope");
        assert_eq!(scoped.members, ["@scope/a.ts"]);
        let plain = expand_folder("@scope/", &listed, false).unwrap();
        assert_eq!(plain.folder, "scope");
        assert_eq!(plain.members, ["scope/b.ts"]);
        assert_eq!(
            expand_folder("scope", &listed, false).unwrap(),
            plain,
            "no marker, no change"
        );
        // A canonical path is never read as a mention, so its own `@` stays.
        assert_eq!(expand_path("@scope", &listed, false).unwrap(), scoped);
        assert_eq!(expand_path("scope/", &listed, false).unwrap(), plain);
        assert_eq!(
            expand_folder("@", &listed, false),
            Err(TrayError::InvalidPath)
        );

        let mut tray = Tray::new();
        assert_eq!(tray.add_folder(scoped).added, 1);
        assert_eq!(tray.add_folder(plain).added, 1);
        for path in listed {
            tray.feed(path, format!("export const from = \"{path}\";\n"))
                .unwrap();
        }
        let sent = |tray: &Tray| -> Vec<String> {
            let manifest = tray.manifest().unwrap();
            manifest
                .attachments
                .iter()
                .filter_map(|a| match &a.kind {
                    AttachmentKind::File { path, .. } => Some(path.clone()),
                    AttachmentKind::Block { .. } => None,
                })
                .collect()
        };
        let groups = |tray: &Tray| -> Vec<String> {
            tray.folders().iter().map(|f| f.path.clone()).collect()
        };
        assert_eq!(sent(&tray), listed);
        assert_eq!(groups(&tray), ["@scope", "scope"]);
        assert_eq!(
            tray.file("@scope/a.ts").and_then(|f| f.folder.as_deref()),
            Some("@scope")
        );

        // Removal takes the group's own path, so each name removes only its own group.
        assert!(tray.remove_folder("@scope"));
        assert_eq!(sent(&tray), ["scope/b.ts"]);
        assert_eq!(groups(&tray), ["scope"]);
        assert!(
            !tray.remove_folder("@scope"),
            "the plain group is not the scoped one"
        );
        assert_eq!(sent(&tray), ["scope/b.ts"]);
        assert!(tray.remove_folder(strip_mention("@scope/")));
        assert!(tray.is_empty() && tray.folders().is_empty());
    }

    #[test]
    fn removing_every_child_drops_the_group_and_frees_its_slot() {
        let mut tray = Tray::new();
        for i in 0..MAX_FOLDERS {
            let file = format!("f{i}/a.rs");
            tray.add_folder(expand_folder(&format!("@f{i}/"), &[file.as_str()], false).unwrap());
            assert!(tray.remove(&file));
            assert!(
                tray.is_empty() && tray.folders().is_empty(),
                "group {i} is gone with its file"
            );
        }
        let added = tray.add_folder(expand_folder("@more/", &["more/a.rs"], false).unwrap());
        assert_eq!((added.added, added.full), (1, 0));
        assert_eq!(tray.folders().len(), 1);

        // An expansion with no files leaves no group behind.
        tray.add_folder(expand_folder("@empty/", &["elsewhere/x.rs"], false).unwrap());
        assert_eq!(
            tray.folders()
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["more"]
        );

        // A file belongs to the group that added it first. An inner group with no files of its
        // own is dropped, and removing the outer one takes the shared files.
        tray.add_folder(expand_folder("@more/", &["more/a.rs", "more/in/b.rs"], false).unwrap());
        tray.add_folder(expand_folder("@more/in/", &["more/in/b.rs"], false).unwrap());
        assert_eq!(tray.folders().len(), 1);
        assert!(tray.remove_folder("more"));
        assert!(tray.is_empty() && tray.folders().is_empty());
    }

    #[test]
    fn a_repeated_rule_sync_keeps_the_revision_and_the_fit_plan() {
        let head = "pub fn big() {}\n";
        let mut tray = tray_with(&[(
            BIG,
            Role::Reference,
            sized(BIG, Role::Reference, 3_000, head),
        )]);
        let rules = [("r1", "No unwrap", "Avoid unwrap.")];
        tray.set_blocks(BlockKind::Rule, rules).unwrap();
        tray.set_budget(Some(1_000)).unwrap();
        let Fit::Plan(plan) = tray.propose_fit() else {
            panic!("Fit should propose a plan");
        };
        let revision = tray.revision();
        tray.set_blocks(BlockKind::Rule, rules).unwrap();
        assert_eq!(tray.revision(), revision, "the same rules change nothing");
        assert_eq!(tray.apply_fit(&plan), Ok(plan.saved()));

        let revision = tray.revision();
        tray.set_blocks(
            BlockKind::Rule,
            [("r1", "No unwrap", "Avoid unwrap in tests too.")],
        )
        .unwrap();
        assert_eq!(tray.revision(), revision + 1, "a changed rule is news");
        tray.toggle_block(BlockKind::Rule, "r1");
        let revision = tray.revision();
        tray.set_blocks(
            BlockKind::Rule,
            [("r1", "No unwrap", "Avoid unwrap in tests too.")],
        )
        .unwrap();
        assert_eq!(
            tray.revision(),
            revision,
            "the kept toggle is part of the same block"
        );
        tray.set_blocks(BlockKind::Rule, std::iter::empty())
            .unwrap();
        assert!(tray.blocks().is_empty());
    }

    #[test]
    fn short_labels_pick_the_shortest_unique_suffix() {
        assert_eq!(
            short_labels(&["a/one.rs", "b/two.rs"]),
            ["one.rs", "two.rs"]
        );
        assert_eq!(
            short_labels(&["lib.rs", "src/lib.rs", "a/src/lib.rs"]),
            ["lib.rs", "src/lib.rs", "a/src/lib.rs"]
        );
        assert_eq!(short_labels(&["x/y", "z/x/y"]), ["x/y", "z/x/y"]);
        assert_eq!(short_labels(&["d/a.rs", "d/a.rs"]), ["d/a.rs", "d/a.rs"]);
        assert!(short_labels::<&str>(&[]).is_empty());
    }

    #[test]
    fn feed_accepts_only_text_for_files_in_the_tray() {
        let mut tray = Tray::new();
        assert_eq!(tray.feed(EDIT, "x".into()), Err(TrayError::NotInTray));
        tray.add_file(EDIT, Role::Reference).unwrap();
        assert_eq!(
            tray.feed("../secret", "x".into()),
            Err(TrayError::InvalidPath)
        );
        assert_eq!(tray.feed(EDIT, "a\0b".into()), Err(TrayError::Binary));
        assert_eq!(
            tray.feed(EDIT, "x".repeat(MAX_FILE_BYTES + 1)),
            Err(TrayError::TooLarge {
                limit: MAX_FILE_BYTES
            })
        );
        assert_eq!(tray.wanted().collect::<Vec<_>>(), [EDIT]);
        assert_eq!(
            tray.file(EDIT).map(FileEntry::state),
            Some(FileState::Waiting)
        );

        let revision = tray.revision();
        assert_eq!(tray.feed(EDIT, "one\n".into()), Ok(Fed::Loaded));
        assert_eq!(tray.feed(EDIT, "one\n".into()), Ok(Fed::Unchanged));
        assert_eq!(tray.revision(), revision + 1);
        assert_eq!(tray.feed(EDIT, "two\n".into()), Ok(Fed::Changed));
        assert_eq!(
            tray.file(EDIT).and_then(FileEntry::digest).map(str::len),
            Some(64)
        );
        assert_eq!(tray.wanted().count(), 0);

        tray.forget_contents();
        assert_eq!(tray.check(), Err(Blocked::Waiting { files: 1 }));
        assert_eq!(
            Blocked::Waiting { files: 1 }.to_string(),
            "Waiting for 1 file to load."
        );
        tray.set_budget(Some(10)).unwrap();
        assert_eq!(tray.propose_fit(), Fit::Waiting { files: 1 });
    }

    #[test]
    fn the_tray_caps_files_and_total_text() {
        let mut tray = Tray::new();
        let paths: Vec<String> = (0..=MAX_FILES).map(|i| format!("src/{i}.rs")).collect();
        let added = tray.add_files(&paths, Role::Reference);
        assert_eq!((added.added, added.full), (MAX_FILES, 1));
        let again = tray.add_files(&paths[..2], Role::Editable);
        assert_eq!(again.present, 2);
        assert_eq!(tray.file("src/0.rs").map(|f| f.role), Some(Role::Reference));
        assert_eq!(
            tray.add_files(&["../x", "a\nb"], Role::Reference).invalid,
            2
        );

        let mut tray = Tray::new();
        let chunk = "y".repeat(MAX_FILE_BYTES);
        let count = MAX_TRAY_BYTES / MAX_FILE_BYTES;
        for i in 0..=count {
            tray.add_file(&format!("docs/{i}.md"), Role::Reference)
                .unwrap();
        }
        for i in 0..count {
            assert_eq!(
                tray.feed(&format!("docs/{i}.md"), chunk.clone()),
                Ok(Fed::Loaded)
            );
        }
        assert_eq!(
            tray.feed(&format!("docs/{count}.md"), chunk),
            Err(TrayError::Full)
        );
        assert_eq!(
            tray.gather(BlockKind::Note, "n", "Note", "z"),
            Err(TrayError::Full)
        );
    }

    #[test]
    fn blocks_serialize_once_with_rules_first_and_optional_toggles() {
        let mut tray = tray_with(&[(EDIT, Role::Editable, "pub fn f() {}\n".into())]);
        tray.gather(
            BlockKind::Note,
            "n1",
            "crates/ui/src/lib.rs:3",
            "> fix this",
        )
        .unwrap();
        let rules = [
            ("r1", "No unwrap", "Avoid unwrap."),
            ("r2", "Brevity", "Be brief."),
        ];
        tray.set_blocks(BlockKind::Rule, rules).unwrap();
        tray.set_blocks(
            BlockKind::Rule,
            [
                ("r1", "No unwrap", "Avoid unwrap in library code."),
                ("r2", "Brevity", "Be brief."),
                ("r1", "Duplicate", "ignored"),
            ],
        )
        .unwrap();
        assert_eq!(tray.toggle_block(BlockKind::Rule, "r2"), Some(false));

        let manifest = tray.manifest().unwrap();
        let text = &manifest.text;
        assert_eq!(text.matches("Rule: No unwrap\n").count(), 1);
        assert!(text.contains("Avoid unwrap in library code.") && !text.contains("ignored"));
        assert!(!text.contains("Be brief."));
        let rule = text.find("Rule: No unwrap").unwrap();
        let file = text.find("Editable: crates/ui/src/lib.rs").unwrap();
        let note = text.find("Note: crates/ui/src/lib.rs:3").unwrap();
        assert!(rule < file && file < note);
        assert_eq!(manifest.blocks(BlockKind::Note).collect::<Vec<_>>(), ["n1"]);

        // A rule that stops matching leaves, and the optional toggle survives the refresh.
        tray.set_blocks(BlockKind::Rule, [("r2", "Brevity", "Be brief.")])
            .unwrap();
        let kept: Vec<_> = tray
            .blocks()
            .iter()
            .filter(|b| b.kind == BlockKind::Rule)
            .map(|b| (b.id.as_str(), b.included))
            .collect();
        assert_eq!(kept, [("r2", false)]);

        tray.gather(BlockKind::Note, "n1", "crates/ui/src/lib.rs:3", "> now")
            .unwrap();
        assert_eq!(
            tray.blocks()
                .iter()
                .filter(|b| b.kind == BlockKind::Note)
                .count(),
            1
        );
        assert_eq!(
            tray.gather(BlockKind::Note, "n2", "two\nlines", "x"),
            Err(TrayError::InvalidLabel)
        );
        assert_eq!(
            tray.gather(BlockKind::Note, "", "label", "x"),
            Err(TrayError::InvalidLabel)
        );
        assert_eq!(
            tray.set_blocks(
                BlockKind::Rule,
                [("r3", "ok", "x"), ("r4", "bad\u{202e}", "y")]
            ),
            Err(TrayError::InvalidLabel)
        );
        assert!(tray.blocks().iter().any(|b| b.id == "r2"));
        assert!(tray.remove_block(BlockKind::Note, "n1"));
        assert!(!tray.remove_block(BlockKind::Note, "n1"));
    }

    #[test]
    fn manifest_framing_matches_the_estimate_and_escapes_fences() {
        let mut tray = tray_with(&[
            (
                "docs/a.md",
                Role::Reference,
                "let s = \"```\";\n````\n".into(),
            ),
            ("src/b.rs", Role::Editable, "no newline".into()),
            ("src/empty.rs", Role::Reference, String::new()),
        ]);
        tray.gather(BlockKind::Item, "i", "Failure", "").unwrap();
        let manifest = tray.manifest().unwrap();
        assert!(
            manifest
                .text
                .starts_with("Editable: src/b.rs\n```rs\nno newline\n```\n\n")
        );
        assert!(manifest.text.contains("Reference: docs/a.md\n`````md\n"));
        assert!(
            manifest
                .text
                .contains("Reference: src/empty.rs\n```rs\n```\n")
        );
        assert!(manifest.text.ends_with("Item: Failure\n```\n```\n\n"));
        assert_eq!(manifest.tokens, tray.estimate().tokens);
        assert_eq!(
            manifest.attachments.iter().map(|a| a.tokens).sum::<usize>(),
            manifest.tokens
        );
        assert!(approx_tokens(manifest.text.len()) <= manifest.tokens);
        assert_eq!(manifest.digest, sha256_hex(manifest.text.as_bytes()));
        assert_eq!(tray.manifest(), Ok(manifest.clone()));

        for body in ["", "x", "x\n", "```", "a\n````\n"] {
            let frame = Frame {
                title: "Note",
                name: "n",
                info: "",
                body,
                fence: fence_len(body),
            };
            let mut out = String::new();
            frame.render(&mut out);
            assert_eq!(out.len(), frame.bytes(), "{body:?}");
        }

        let composed = manifest.compose("  Fix it. \n");
        assert_eq!(
            composed,
            format!("  Fix it.\n\n{}\n", manifest.text.trim_end())
        );
        assert_eq!(Manifest::default().compose("as typed \n"), "as typed \n");
        let attachment = serde_json::to_value(&manifest.attachments[0]).unwrap();
        assert_eq!(attachment["kind"]["type"], "file");
        assert_eq!(attachment["role"], "editable");
    }

    #[test]
    fn the_entries_beside_the_words_are_the_manifest_in_the_same_order() {
        let mut tray = tray_with(&[
            (
                "docs/a.md",
                Role::Reference,
                "See [Source a.rs:1 · repo@abc]\n````\n".into(),
            ),
            (EDIT, Role::Editable, "pub fn edit() {}\n".into()),
            (
                BIG,
                Role::Signatures,
                "pub fn big() {\n    hidden();\n}\n".into(),
            ),
            ("README.md", Role::Excluded, "# left out\n".into()),
        ]);
        for (kind, id, label, text) in [
            (BlockKind::Other, "log", "Log", "no newline"),
            (BlockKind::Rule, "brief", "Brief", "Be brief."),
            (BlockKind::Note, "notes", "Review notes", "Rename this"),
        ] {
            tray.gather(kind, id, label, text).unwrap();
        }
        let manifest = tray.manifest().unwrap();
        let named: Vec<_> = manifest
            .entries
            .iter()
            .map(|entry| (entry.title(), entry.name()))
            .collect();
        assert_eq!(
            named,
            [
                ("Rule", "Brief"),
                ("Editable", EDIT),
                ("Reference", "docs/a.md"),
                ("Signatures", BIG),
                ("Context", "Log"),
                ("Note", "Review notes"),
            ]
        );
        assert_eq!(manifest.entries.len(), manifest.attachments.len());
        assert_eq!(
            manifest.entries[2].text(),
            "See [Source a.rs:1 · repo@abc]\n````\n",
            "a quotation stays as it is"
        );
        assert!(
            !manifest.entries[3].text().contains("hidden"),
            "signatures alone travel"
        );

        // What a person previews and what the reader shows later have the same entries.
        let shown = framed(&TrayContents::new(manifest.entries.clone()));
        for text in [&manifest.text, &shown] {
            let mut rest = text.as_str();
            for entry in &manifest.entries {
                let head = format!("{}: {}\n", entry.title(), entry.name());
                let at = rest.find(&head).expect("the entry is named in order");
                rest = &rest[at + head.len()..];
                assert!(rest.contains(entry.text()), "{head}");
            }
            assert!(!text.contains("left out"));
        }
    }

    #[test]
    fn presets_round_trip_paths_and_roles_without_contents() {
        let mut tray = tray_with(&[
            (EDIT, Role::Editable, "pub fn secret_body() {}\n".into()),
            (BIG, Role::Signatures, "pub fn big() {}\n".into()),
            ("README.md", Role::Excluded, "# hi\n".into()),
        ]);
        tray.set_budget(Some(8_000)).unwrap();
        let preset = tray.preset("  Core ").unwrap();
        assert_eq!(preset.name, "Core");
        let mut presets = Presets::default();
        presets.save("orchard", preset).unwrap();
        let json = presets.encode();
        assert!(!json.to_string().contains("secret_body"));
        let decoded = Presets::decode(&json);
        assert_eq!(decoded, presets);

        let mut fresh = Tray::new();
        let added = fresh.apply_preset(decoded.get("orchard", "Core").unwrap());
        assert_eq!(added.added, 3);
        let roles: Vec<_> = fresh
            .files()
            .iter()
            .map(|f| (f.path.as_str(), f.role))
            .collect();
        assert_eq!(
            roles,
            [
                (EDIT, Role::Editable),
                (BIG, Role::Signatures),
                ("README.md", Role::Excluded)
            ]
        );
        assert_eq!(fresh.budget(), Some(8_000));
        assert_eq!(fresh.wanted().collect::<Vec<_>>(), [EDIT, BIG]);
        tray.apply_preset(decoded.get("orchard", "Core").unwrap());
        assert_eq!(tray.wanted().count(), 0);

        let empty = |name: &str| Preset {
            name: name.into(),
            files: Vec::new(),
            budget: None,
        };
        assert_eq!(
            presets.save("orchard", empty("\n")),
            Err(TrayError::InvalidName)
        );
        assert_eq!(presets.save("", empty("ok")), Err(TrayError::InvalidRepo));
        for i in 1..MAX_PRESETS {
            presets.save("orchard", empty(&format!("p{i}"))).unwrap();
        }
        assert_eq!(
            presets.save("orchard", empty("one more")),
            Err(TrayError::Full)
        );
        presets.save("orchard", empty("Core")).unwrap();
        assert!(presets.remove("orchard", "Core"));
        assert!(!presets.remove("orchard", "Core"));
    }

    #[test]
    fn stored_presets_drop_malformed_entries() {
        let value = json!({"repos": {
            "orchard": [
                {"name": "ok", "files": [{"path": "src/a.rs", "role": "editable"}], "budget": 100},
                {"name": "escape", "files": [{"path": "../x", "role": "reference"}]},
                {"name": "ok", "files": []},
                {"name": "", "files": []},
                {"name": "budget", "files": [], "budget": 0},
                {"name": "role", "files": [{"path": "a.rs", "role": "owner"}]},
                {"name": "twice", "files": [
                    {"path": "a.rs", "role": "reference"},
                    {"path": "./a.rs", "role": "reference"}
                ]},
                "junk"
            ],
            "": [{"name": "ok", "files": []}],
            "other": "not a list"
        }});
        let presets = Presets::decode(&value);
        assert_eq!(presets.repos.keys().collect::<Vec<_>>(), ["orchard"]);
        let names: Vec<_> = presets
            .list("orchard")
            .iter()
            .map(|p| p.name.as_str())
            .collect();
        assert_eq!(names, ["ok"]);
        assert!(presets.list("missing").is_empty());
        assert_eq!(Presets::decode(&json!([])), Presets::default());
    }

    #[test]
    fn the_last_sent_boundary_flags_edits_outside_the_declared_set() {
        let mut tray = tray_with(&[
            (EDIT, Role::Editable, "a\n".into()),
            (BIG, Role::Reference, "b\n".into()),
        ]);
        let manifest = tray.manifest().unwrap();
        let boundary = SentBoundary::from_manifest(&manifest);
        tray.set_last_sent(Some(boundary.clone()));
        tray.set_role(BIG, Role::Editable).unwrap();

        let sent = tray.last_sent().unwrap();
        assert!(!sent.outside(EDIT));
        assert!(!sent.outside("./crates//ui/src/lib.rs"));
        assert!(sent.outside(BIG));
        assert!(sent.outside("crates/new.rs"));
        assert!(sent.outside("../escape.rs"));
        assert_eq!(
            sent.outside_of([EDIT, BIG, "docs/x.md"]),
            [BIG, "docs/x.md"]
        );
        assert_eq!(sent.digest, manifest.digest);

        let value = serde_json::to_value(&boundary).unwrap();
        assert_eq!(SentBoundary::decode(&value), Some(boundary));
        let escape = json!({"editable": ["../x"], "files": ["../x"], "digest": ""});
        assert_eq!(SentBoundary::decode(&escape), None);
        let loose = json!({"editable": ["a.rs"], "files": [], "digest": ""});
        assert_eq!(SentBoundary::decode(&loose), None);
        assert_eq!(SentBoundary::decode(&json!({"digest": "XYZ"})), None);

        let reference = tray_with(&[(BIG, Role::Reference, "b\n".into())])
            .manifest()
            .unwrap();
        assert!(!SentBoundary::from_manifest(&reference).outside("anything.rs"));
    }

    #[test]
    fn signatures_keep_declaration_lines_only() {
        let rust = "use std::fmt;\n\npub struct A {\n    pub name: String,\n    secret: u8,\n}\nimpl A {\n    pub(crate) fn new() -> Self {\n        let x = 1;\n        Self { .. }\n    }\n}\n// fn commented()\nmacro_rules! m { () => {} }\n";
        assert_eq!(
            signatures("src/a.rs", rust).unwrap(),
            "3: pub struct A {\n4:     pub name: String,\n7: impl A {\n8:     pub(crate) fn new() -> Self {\n14: macro_rules! m { () => {} }\n"
        );
        let python = "import os\nclass Foo:\n    def bar(self):\n        return 1\nasync def baz():\n    pass\n";
        assert_eq!(
            signatures("tool.py", python).unwrap(),
            "2: class Foo:\n3:     def bar(self):\n5: async def baz():\n"
        );
        let script = "import x from \"y\";\nexport function f(a: string): void {\nexport const LIMIT = 3;\nconst local = 4;\nexport default class Widget {\ninterface Props {\n";
        assert_eq!(
            signatures("web/app.tsx", script).unwrap(),
            "2: export function f(a: string): void {\n3: export const LIMIT = 3;\n5: export default class Widget {\n6: interface Props {\n"
        );
        assert_eq!(signatures("README.md", "fn x() {}"), None);
        let long = format!("pub fn {}() {{}}", "é".repeat(150));
        let clipped = signatures("a.rs", &long).unwrap();
        assert!(clipped.ends_with("…\n") && clipped.len() <= SIGNATURE_LINE_BYTES + 10);
    }

    #[test]
    fn paths_normalize_or_are_refused() {
        assert_eq!(
            clean_path("./crates//ui/./lib.rs").as_deref(),
            Some("crates/ui/lib.rs")
        );
        assert_eq!(clean_path("crates/ui/").as_deref(), Some("crates/ui"));
        let long = "a".repeat(MAX_PATH_BYTES + 1);
        for bad in [
            "",
            "/etc/passwd",
            "a/../b",
            "..",
            ".git/config",
            "a\\b",
            "a/\u{202e}b",
            "a/ b",
            "a\nb",
            "./",
            long.as_str(),
        ] {
            assert_eq!(clean_path(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn budgets_and_numbers_are_checked() {
        let mut tray = Tray::new();
        assert_eq!(tray.propose_fit(), Fit::NoBudget);
        assert_eq!(tray.set_budget(Some(0)), Err(TrayError::InvalidBudget));
        assert_eq!(
            tray.set_budget(Some(MAX_BUDGET + 1)),
            Err(TrayError::InvalidBudget)
        );
        assert_eq!(tray.set_budget(Some(MAX_BUDGET)), Ok(()));
        assert_eq!(
            tray.manifest(),
            Ok(Manifest {
                digest: sha256_hex(b""),
                ..Manifest::default()
            })
        );
        assert_eq!(
            [0, 999, 1_000, 1_234_567].map(thousands),
            ["0", "999", "1,000", "1,234,567"]
        );
        assert_eq!(approx_tokens(0), 0);
        assert_eq!(approx_tokens(5), 2);
    }
}
