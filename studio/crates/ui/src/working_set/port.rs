//! The Working Set's port: private storage, plus discovery of rules and recipes.
//!
//! The page owns every Working Set reducer. Through [`crate::Port::working_set`] and
//! [`crate::Port::working_set_request`] a port only keeps bytes and finds files.
//!
//! - **Storage** loads one versioned document when the app opens and saves it atomically in the
//!   app's private folder. Its `state` is the page's own JSON object. The page bounds it per task
//!   and evicts the oldest entries first. The port refuses a document over [`MAX_STATE_BYTES`].
//! - **Discovery** finds the person's own rule and recipe files, and those of one repository near
//!   one folder, then watches them for changes. Each [`Found`] file carries its origin, its exact
//!   text and its parsed JSON. The page decides precedence, interprets rules and recipes, and asks
//!   the person before it trusts repository rules. The acknowledgement binds to
//!   [`super::rules::RuleSet::hash`], over the canonical rules. [`Discovery::repo_rules_hash`]
//!   only tells that some repository rule file changed.
//!
//! Nothing here sends, runs, approves or reads a task's files for attachments. Those keep using
//! [`crate::Port::lookup`] and [`crate::Port::read_text`]. No call waits for the disk. Answers
//! arrive as [`crate::Event::Updated`], after which [`crate::Port::working_set`] holds the news.
//! The port announces only news: a look that found something new or answered a request, the
//! newest accepted save reaching the disk, or a change in the save error. A repeated answer is
//! silent, so a page that saves only real changes never saves again because of its own save.
//!
//! Everything here is plain data and builds for wasm. A client without private storage keeps the
//! default [`Snapshot`], which reports the Working Set as unavailable.
//!
//! The document on disk:
//!
//! ```json
//! { "schemaVersion": 1, "sequence": 12, "state": { "…": "owned by the page" } }
//! ```
//!
//! Discovery looks in these places, in this order, from the least to the most specific:
//!
//! ```text
//! Personal  rules/*.json                  in the app's private folder
//! Personal  recipes/**/*.recipe.json
//! Repo      .smithers/rules/*.json        at the root of the repository's checkout
//! Repo      .smithers/recipes/**/*.recipe.json
//! Package   <folder>/.smithers/recipes/**/*.recipe.json, for each folder from the root to `near`
//! ```

use std::collections::BTreeMap;
use std::rc::Rc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// The version of the document that this build writes. A newer document is kept as it is.
pub const SCHEMA_VERSION: u32 = 1;
/// The whole document on disk, in bytes of compact JSON.
pub const MAX_STATE_BYTES: usize = 2 * 1024 * 1024;
/// One rule or recipe file.
pub const MAX_FILE_BYTES: usize = 64 * 1024;
/// Files in one discovery.
pub const MAX_FILES: usize = 256;
/// Text of all files in one discovery.
pub const MAX_TOTAL_BYTES: usize = 1024 * 1024;
/// Folder entries that one discovery looks at.
pub const MAX_ENTRIES: usize = 4096;
/// Folders below a `recipes` folder.
pub const MAX_DEPTH: usize = 8;
/// Problems listed by name. Any more are counted in one last sentence.
pub const MAX_PROBLEMS: usize = 32;
/// The folder that discovery looks near, relative to the repository root.
pub const MAX_NEAR_BYTES: usize = 512;
/// Folders in that path.
pub const MAX_NEAR_FOLDERS: usize = 16;
/// A repository id from the person's settings.
pub const MAX_REPO_BYTES: usize = 128;
/// The name of a personal rule or recipe.
pub const MAX_NAME_BYTES: usize = 64;

/// What the port knows now. Cloning is cheap.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    pub storage: Storage,
    pub discovery: Rc<Discovery>,
    /// A newer Watch or Refresh is still being answered. Until then `discovery` describes
    /// `discovery.target`.
    pub scanning: bool,
}

/// The durable document as this window last loaded or accepted it.
#[derive(Clone, Debug, PartialEq)]
pub struct Storage {
    /// False in a client without private storage, such as the browser.
    pub available: bool,
    pub loaded: Loaded,
    /// Always a JSON object. It is empty when nothing was stored. Deserialize from `&*state`.
    pub state: Rc<Value>,
    /// The number of the last accepted save. It continues across restarts.
    pub sequence: u64,
    /// The number of the last save that reached the disk.
    pub saved: u64,
    /// One sentence for the person while saving fails or is off.
    pub error: Option<String>,
    /// Saving is off until the app opens again, because the file on disk must stay as it is.
    /// A newer schema does this, and so does a damaged file that could not be set aside.
    pub read_only: bool,
}

impl Default for Storage {
    fn default() -> Self {
        Self {
            available: false,
            loaded: Loaded::Fresh,
            state: Rc::new(Value::Object(Map::new())),
            sequence: 0,
            saved: 0,
            error: None,
            read_only: false,
        }
    }
}

impl Storage {
    /// Every accepted save is on the disk.
    pub fn settled(&self) -> bool {
        self.saved >= self.sequence
    }

    /// Whether Save can be accepted at all. A single save can still fail with a sentence.
    pub fn writable(&self) -> bool {
        self.available && !self.read_only && !matches!(self.loaded, Loaded::Newer(_))
    }
}

/// What the port found when the app opened.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Loaded {
    /// No document yet, or no storage in this client.
    #[default]
    Fresh,
    Restored,
    /// The document could not be used, so the Working Set starts empty. The sentence names the
    /// file that keeps the old bytes. Each damaged document gets its own name, so an earlier
    /// copy is never replaced.
    Damaged(String),
    /// A newer Studio wrote this schema version. The file stays unchanged and saving is off.
    Newer(u32),
}

/// Rule and recipe files for the person and for one repository.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Discovery {
    /// False in a client that cannot look for files.
    pub available: bool,
    /// Changes whenever `target`, `files` or `problems` change. Cache parsed files by it.
    pub revision: u64,
    /// What `files` cover. None covers only the person's own files.
    pub target: Option<Target>,
    /// Ordered from the least to the most specific origin, then by path. See the module docs.
    pub files: Vec<Found>,
    /// Skipped files and reached limits, one sentence each, with paths relative to their origin.
    pub problems: Vec<String>,
}

impl Discovery {
    pub fn of(&self, kind: Kind) -> impl Iterator<Item = &Found> {
        self.files.iter().filter(move |found| found.kind == kind)
    }

    /// sha256 over the repository's own rules in path order, each as
    /// `rule <JSON string of path> <byte length>\0` followed by its exact text. Any change to any
    /// byte of any repository rule, or a rule added or removed, changes it. Personal rules and
    /// recipes never do. None when the repository has no rules.
    ///
    /// This is a change detector over raw files, for caches and a "rules changed" hint. It is not
    /// what the person acknowledges. Trust binds only to [`super::rules::RuleSet::hash`] through
    /// [`super::rules::RuleAcks::acknowledge`], which refuses any other hash.
    pub fn repo_rules_hash(&self) -> Option<String> {
        let rules: BTreeMap<&str, &Found> = self
            .files
            .iter()
            .filter(|found| found.kind == Kind::Rule && found.origin == Origin::Repo)
            .map(|found| (found.path.as_str(), found))
            .collect();
        if rules.is_empty() {
            return None;
        }
        let mut hash = Sha256::new();
        for rule in rules.into_values() {
            let path = serde_json::to_string(&rule.path).unwrap_or_default();
            hash.update(format!("rule {path} {}\0", rule.text.len()).as_bytes());
            hash.update(rule.text.as_bytes());
        }
        Some(hex(&hash.finalize()))
    }
}

/// The repository to look in and the folder to look near, usually the folder of the active file.
/// The port resolves `repo` only through the person's own settings.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Target {
    pub repo: String,
    /// `/`-separated and relative to the repository root. Empty is the root itself.
    pub near: String,
}

impl Target {
    /// One trailing `/` is dropped. Returns None for an absolute path, `.` or `..`, an empty
    /// folder, a name that cannot be shown, or a path over the limits.
    pub fn new(repo: &str, near: &str) -> Option<Self> {
        let near = near
            .strip_suffix('/')
            .filter(|rest| !rest.is_empty())
            .unwrap_or(near);
        let target = Self {
            repo: repo.to_owned(),
            near: near.to_owned(),
        };
        target.valid().then_some(target)
    }

    /// Checked again by the port, because the fields are public.
    pub fn valid(&self) -> bool {
        let repo = !self.repo.is_empty()
            && self.repo.len() <= MAX_REPO_BYTES
            && !self.repo.chars().any(char::is_control);
        let near = self.near.is_empty()
            || (self.near.len() <= MAX_NEAR_BYTES
                && self.near.split('/').count() <= MAX_NEAR_FOLDERS
                && self.near.split('/').all(displayable));
        repo && near
    }

    /// The folders from the root to `near`, outermost first.
    pub fn folders(&self) -> impl Iterator<Item = &str> {
        self.near.split('/').filter(|folder| !folder.is_empty())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Rule,
    Recipe,
}

impl Kind {
    /// The folder that holds this kind, below `.smithers/` or in the personal folder.
    pub fn folder(self) -> &'static str {
        match self {
            Self::Rule => "rules",
            Self::Recipe => "recipes",
        }
    }

    /// The end of every file name of this kind.
    pub fn suffix(self) -> &'static str {
        match self {
            Self::Rule => ".json",
            Self::Recipe => ".recipe.json",
        }
    }

    pub fn noun(self) -> &'static str {
        match self {
            Self::Rule => "rule",
            Self::Recipe => "recipe",
        }
    }
}

/// Where a file came from, from the least to the most specific.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    /// The person's private folder. Never shared and never part of a repository.
    Personal,
    /// `.smithers/` at the repository root.
    Repo,
    /// `.smithers/` in this folder, relative to the root. A longer folder is nearer.
    Package(String),
}

impl Origin {
    /// The source badge.
    pub fn badge(&self) -> &'static str {
        match self {
            Self::Personal => "Personal",
            Self::Repo => "Repo",
            Self::Package(_) => "Package",
        }
    }
}

/// One rule or recipe file. Treat its text and JSON as untrusted data.
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub kind: Kind,
    pub origin: Origin,
    /// The path inside its `rules` or `recipes` folder without the suffix, such as `editor` or
    /// `api/review-api`.
    pub name: String,
    /// For display and diffs: relative to the repository root, such as
    /// `crates/ui/.smithers/recipes/review.recipe.json`, or to the personal folder, such as
    /// `rules/brief.json`. Never an absolute path.
    pub path: String,
    /// sha256 of the text, in lowercase hexadecimal.
    pub digest: String,
    /// The exact UTF-8 text of the file, at most [`MAX_FILE_BYTES`].
    pub text: String,
    /// The parsed text. Always a JSON object.
    pub json: Value,
}

/// What the page asks of the port. Each request returns at once.
#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    /// Keep this state, which must be a JSON object. The port numbers accepted saves in
    /// [`Storage::sequence`], writes only the newest of several waiting ones, and says when one
    /// fails with [`crate::Event::Notice`] and [`Storage::error`].
    Save { state: Value },
    /// Find and watch files for this repository near this folder, or only the person's own with
    /// None. Asking for the current target again does nothing. Another repository's files are
    /// dropped at once, so they are never shown for this one.
    Watch(Option<Target>),
    /// Look again now, for example after the person asks.
    Refresh,
    /// Write one of the person's own rules or recipes, `<name>.json` or `<name>.recipe.json`, in
    /// the private folder. The text must be one JSON object. Without `replace` an existing file
    /// stays, and the person is told. Repository files are never written.
    SavePersonal {
        kind: Kind,
        name: String,
        text: String,
        replace: bool,
    },
}

/// Lowercase letters, digits and dashes, starting with a letter or digit.
pub fn valid_personal_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=MAX_NAME_BYTES).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// A file or folder name that is safe to show and to join to a path. It has 1 to 255 bytes, is
/// not `.` or `..`, and has no separator, control character or bidirectional formatting.
pub fn displayable(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name.chars().any(|c| {
            c == '/'
                || c == '\\'
                || c.is_control()
                || matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

/// sha256 of the text, in lowercase hexadecimal.
pub fn digest(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_target_stays_inside_its_repository() {
        let ui = Target::new("orchard", "crates/ui/").unwrap();
        assert_eq!(ui.near, "crates/ui");
        assert_eq!(ui.folders().collect::<Vec<_>>(), ["crates", "ui"]);
        assert_eq!(Target::new("orchard", "").unwrap().folders().count(), 0);
        for near in [
            "/",
            "/etc",
            "../x",
            "a/../b",
            "a/./b",
            "a//b",
            "a\\b",
            "a/\u{202e}b",
            "a/\n",
            "a//",
        ] {
            assert!(
                Target::new("orchard", near).is_none(),
                "{near:?} must be refused"
            );
        }
        assert!(Target::new("", "").is_none());
        assert!(Target::new(&"r".repeat(MAX_REPO_BYTES + 1), "").is_none());
        let deep = ["d"; MAX_NEAR_FOLDERS + 1].join("/");
        assert!(Target::new("orchard", &deep).is_none());
        let forged = Target {
            repo: "orchard".into(),
            near: "../x".into(),
        };
        assert!(!forged.valid(), "a target built by hand is checked too");
        let kept = serde_json::to_value(&ui).unwrap();
        assert_eq!(kept, json!({ "repo": "orchard", "near": "crates/ui" }));
        assert_eq!(serde_json::from_value::<Target>(kept).unwrap(), ui);
    }

    #[test]
    fn personal_names_are_plain() {
        for good in ["brief", "review-api", "a", "0day"] {
            assert!(valid_personal_name(good), "{good}");
        }
        let long = "x".repeat(MAX_NAME_BYTES + 1);
        for bad in [
            "",
            "Brief",
            "-x",
            "a b",
            "a/b",
            "../a",
            "a.json",
            long.as_str(),
        ] {
            assert!(!valid_personal_name(bad), "{bad}");
        }
    }

    #[test]
    fn the_rule_hash_covers_every_byte_of_repository_rules_only() {
        let rule = |origin: Origin, path: &str, text: &str| Found {
            kind: Kind::Rule,
            origin,
            name: "x".into(),
            path: path.into(),
            digest: digest(text),
            text: text.into(),
            json: json!({}),
        };
        let mut discovery = Discovery::default();
        assert_eq!(discovery.repo_rules_hash(), None);
        discovery.files = vec![
            rule(Origin::Repo, ".smithers/rules/a.json", "{}"),
            rule(Origin::Repo, ".smithers/rules/b.json", "{\"x\":1}"),
        ];
        let hash = discovery.repo_rules_hash().unwrap();
        assert_eq!(hash.len(), 64);
        discovery.files.reverse();
        assert_eq!(
            discovery.repo_rules_hash().unwrap(),
            hash,
            "listing order does not matter"
        );
        discovery
            .files
            .push(rule(Origin::Personal, "rules/p.json", "{}"));
        let mut recipe = rule(Origin::Repo, ".smithers/recipes/r.recipe.json", "{}");
        recipe.kind = Kind::Recipe;
        discovery.files.push(recipe);
        assert_eq!(
            discovery.repo_rules_hash().unwrap(),
            hash,
            "only repository rules count"
        );
        assert_eq!(discovery.of(Kind::Recipe).count(), 1);
        discovery.files[0].text = "{\"x\":2}".into();
        assert_ne!(
            discovery.repo_rules_hash().unwrap(),
            hash,
            "one changed byte asks again"
        );
    }

    #[test]
    fn a_client_without_storage_reports_the_working_set_unavailable() {
        let snapshot = Snapshot::default();
        assert!(!snapshot.storage.available && !snapshot.discovery.available);
        assert_eq!(*snapshot.storage.state, json!({}));
        assert!(!snapshot.storage.writable() && snapshot.storage.settled());
        let open = Storage {
            available: true,
            ..Storage::default()
        };
        assert!(open.writable());
        assert!(
            !Storage {
                read_only: true,
                ..open.clone()
            }
            .writable(),
            "a file that must stay as it is turns saving off"
        );
        assert!(
            !Storage {
                loaded: Loaded::Newer(2),
                ..open
            }
            .writable()
        );
        assert_eq!(
            digest(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            serde_json::to_value(Origin::Package("crates/ui".into())).unwrap(),
            json!({ "package": "crates/ui" })
        );
        assert_eq!(
            (
                Kind::Recipe.folder(),
                Kind::Recipe.suffix(),
                Kind::Rule.noun()
            ),
            ("recipes", ".recipe.json", "rule")
        );
    }
}
