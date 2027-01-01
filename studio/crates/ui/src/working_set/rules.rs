//! Rules: short instructions that ride along with a send when the Tray holds matching files.
//!
//! A rule file holds one rule, `{"id", "text", "globs", "optional"}`. Repository rules live in
//! `.smithers/rules/*.json`, and personal rules live in the person's own rules folder. The caller
//! discovers the files, proves that they stay inside the repository root and passes their
//! contents in as [`RuleFile`]s. Nothing here reads files, so the module builds for wasm.
//!
//! Repository rules are untrusted. They apply only after the person acknowledges the SHA-256 of
//! the canonical repository rule set. Any edit changes that hash, so an edited rule never applies
//! until the person reviews it again. Personal rules always apply.
//!
//! [`RuleAcks`] is the only durable state and belongs in `working-set.json`. A [`RuleSet`] and a
//! [`Resolution`] are rebuilt from the files and the Tray whenever either changes.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The longest glob, in bytes.
pub const MAX_GLOB: usize = 256;
/// The most rule files read per origin.
pub const MAX_RULES: usize = 256;
/// The largest rule file, in bytes.
pub const MAX_RULE_FILE: usize = 64 * 1024;
/// The longest rule text, in bytes.
pub const MAX_TEXT: usize = 16 * 1024;
/// The most repositories whose acknowledgement is remembered. The oldest is forgotten first.
pub const MAX_ACKS: usize = 64;
const MAX_GLOBS: usize = 32;
const MAX_ID: usize = 64;
const MAX_PATH: usize = 1024;
const MAX_PATHS: usize = 2000;
const MAX_MATCHED: usize = 16;
/// Glob steps that one resolution may spend before it stops matching.
const MATCH_BUDGET: u64 = 20_000_000;

/// Where a rule comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Origin {
    Personal,
    Repo,
}

impl Origin {
    /// The badge shown beside the rule.
    pub fn label(self) -> &'static str {
        match self {
            Self::Personal => "Personal",
            Self::Repo => "Repo",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Self::Personal => "personal",
            Self::Repo => "repo",
        }
    }
}

/// One discovered rule file. `path` is relative to the repository root for [`Origin::Repo`].
/// For [`Origin::Personal`] it is relative to the personal rules folder, or to the personal
/// folder as `rules/<name>.json`, which is how discovery names it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleFile {
    pub path: String,
    pub origin: Origin,
    pub contents: String,
}

/// A rule as written in its file. A rule without globs applies to every send.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub globs: Vec<String>,
    /// Optional rules are offered, and the person turns them on for one send.
    #[serde(default)]
    pub optional: bool,
}

impl Rule {
    /// Builds a checked rule, as "Save as rule" does.
    pub fn new(id: &str, text: &str, globs: &[&str], optional: bool) -> Result<Self, String> {
        let rule = Self {
            id: id.to_owned(),
            text: text.to_owned(),
            globs: globs.iter().map(|g| (*g).to_owned()).collect(),
            optional,
        };
        rule.check().map(|()| rule)
    }

    /// Parses and checks the contents of a rule file.
    pub fn parse(contents: &str) -> Result<Self, String> {
        if contents.len() > MAX_RULE_FILE {
            return Err(format!("is larger than {} KB", MAX_RULE_FILE / 1024));
        }
        let rule: Self =
            serde_json::from_str(contents).map_err(|e| format!("is not a rule: {e}"))?;
        rule.check().map(|()| rule)
    }

    fn check(&self) -> Result<(), String> {
        if !valid_id(&self.id) {
            return Err(format!(
                "needs an id of 1 to {MAX_ID} characters from a-z, 0-9, '.', '_' and '-'"
            ));
        }
        if self.text.trim().is_empty() || self.text.len() > MAX_TEXT {
            return Err(format!("needs text of 1 to {} KB", MAX_TEXT / 1024));
        }
        if self
            .text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        {
            return Err("has control characters in its text".into());
        }
        if self.globs.len() > MAX_GLOBS {
            return Err(format!("has more than {MAX_GLOBS} globs"));
        }
        self.globs.iter().try_for_each(|g| check_glob(g))
    }

    /// The pretty JSON of the rule file, for a personal rule or an unsaved project-rule buffer.
    pub fn to_file(&self) -> String {
        let mut text = serde_json::to_string_pretty(self).unwrap_or_default();
        text.push('\n');
        text
    }

    /// Where a project rule with this id belongs in a repository.
    pub fn repo_path(&self) -> String {
        format!(".smithers/rules/{}.json", self.id)
    }

    /// Where a personal rule with this id belongs in the personal rules folder.
    pub fn personal_path(&self) -> String {
        format!("{}.json", self.id)
    }

    /// SHA-256 of the canonical compact JSON, as hex.
    pub fn digest(&self) -> String {
        hex(&Sha256::digest(
            serde_json::to_string(self).unwrap_or_default().as_bytes(),
        ))
    }
}

fn valid_id(id: &str) -> bool {
    (1..=MAX_ID).contains(&id.len())
        && id.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
        && !id.starts_with('.')
}

/// Checks that a glob is repository-relative and within the limits.
pub fn check_glob(glob: &str) -> Result<(), String> {
    if glob.is_empty() || glob.len() > MAX_GLOB {
        return Err(format!("needs globs of 1 to {MAX_GLOB} bytes"));
    }
    if glob.starts_with('/') || glob.starts_with("./") || glob.contains('\\') {
        return Err(format!(
            "has a glob that is not relative to the repository: {glob}"
        ));
    }
    if glob.chars().any(char::is_control) || glob.split('/').any(|s| s == "..") {
        return Err(format!("has a glob that leaves the repository: {glob}"));
    }
    Ok(())
}

/// A repository-relative path, or `None` when it is empty, absolute or escapes with `..`.
fn normalize(path: &str) -> Option<&str> {
    let mut path = path;
    while let Some(rest) = path.strip_prefix("./") {
        path = rest;
    }
    let bad = path.is_empty()
        || path.len() > MAX_PATH
        || path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || path.split('/').any(|s| s == "..");
    (!bad).then_some(path)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Token {
    Char(char),
    /// `?`: one character other than `/`.
    One,
    /// `*`: any run within one folder.
    Star,
    /// `**` inside a segment: any run, across folders.
    Deep,
    /// `**/` at a segment start. It consumes nothing and is always followed by `Deep` and
    /// `Char('/')`. Its empty moves enter `Deep`, for one or more whole folders, or skip past the
    /// `/`, for zero folders. Once `Deep` consumes a character, the only way on is a real `/`, so
    /// the rest of the pattern starts only at the start of a folder or file name.
    Dirs,
}

/// A compiled glob. `*` stays within one folder, `**` crosses folders, `**/` matches zero or
/// more whole folders and `?` is one character. So `**/lib.rs` matches `lib.rs` and `a/b/lib.rs`
/// but never `zlib.rs`. Matching runs in `O(pattern × path)` with no backtracking.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Glob {
    tokens: Vec<Token>,
}

impl Glob {
    pub fn new(pattern: &str) -> Result<Self, String> {
        check_glob(pattern)?;
        let chars: Vec<char> = pattern.chars().collect();
        let mut tokens = Vec::with_capacity(chars.len());
        let mut i = 0;
        while let Some(&c) = chars.get(i) {
            let start = i;
            i += 1;
            match c {
                '?' => tokens.push(Token::One),
                '*' => {
                    while chars.get(i) == Some(&'*') {
                        i += 1;
                    }
                    let boundary = start == 0 || chars.get(start - 1) == Some(&'/');
                    if i - start == 1 {
                        tokens.push(Token::Star);
                    } else if boundary && chars.get(i) == Some(&'/') {
                        i += 1;
                        tokens.extend([Token::Dirs, Token::Deep, Token::Char('/')]);
                    } else {
                        tokens.push(Token::Deep);
                    }
                }
                c => tokens.push(Token::Char(c)),
            }
        }
        Ok(Self { tokens })
    }

    /// Whether the repository-relative path matches.
    pub fn matches(&self, path: &str) -> bool {
        let mut budget = u64::MAX;
        self.run(path, &mut budget)
    }

    /// Simulates the pattern as a set of states, spending one budget step per state and character.
    fn run(&self, path: &str, budget: &mut u64) -> bool {
        let Some(path) = normalize(path) else {
            return false;
        };
        let n = self.tokens.len();
        let cost = n as u64 + 1;
        let mut now = vec![false; n + 1];
        now[0] = true;
        self.close(&mut now);
        for c in path.chars() {
            if *budget < cost {
                *budget = 0;
                return false;
            }
            *budget -= cost;
            let mut next = vec![false; n + 1];
            for (i, token) in self.tokens.iter().enumerate() {
                if !now[i] {
                    continue;
                }
                match *token {
                    Token::Char(x) if x == c => next[i + 1] = true,
                    Token::One if c != '/' => next[i + 1] = true,
                    Token::Star if c != '/' => next[i] = true,
                    Token::Deep => next[i] = true,
                    // `Dirs` only leads on through its empty moves.
                    _ => {}
                }
            }
            self.close(&mut next);
            if !next.contains(&true) {
                return false;
            }
            now = next;
        }
        now[n]
    }

    /// Follows the empty matches forward. Every empty move goes to a later state, so one pass is enough.
    fn close(&self, set: &mut [bool]) {
        for (i, token) in self.tokens.iter().enumerate() {
            if !set[i] {
                continue;
            }
            match token {
                Token::Star | Token::Deep => set[i + 1] = true,
                Token::Dirs => {
                    // Into `Deep`, or past `Deep` and its `/` for zero folders.
                    set[i + 1] = true;
                    if let Some(skip) = set.get_mut(i + 3) {
                        *skip = true;
                    }
                }
                Token::Char(_) | Token::One => {}
            }
        }
    }
}

/// Whether `path` matches `pattern`. Invalid patterns and paths never match.
pub fn glob_match(pattern: &str, path: &str) -> bool {
    Glob::new(pattern).is_ok_and(|g| g.matches(path))
}

/// A rule file that could not be used, with a sentence that says why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Problem {
    pub path: String,
    pub message: String,
}

/// A checked rule with where it came from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Loaded {
    pub origin: Origin,
    pub path: String,
    pub rule: Rule,
    pub digest: String,
    #[serde(skip)]
    globs: Vec<Glob>,
}

impl Loaded {
    /// `repo:<id>` or `personal:<id>`, unique within a set.
    pub fn key(&self) -> String {
        format!("{}:{}", self.origin.key(), self.rule.id)
    }
}

/// Every usable rule of one repository plus the personal rules. Ephemeral.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleSet {
    /// Sorted by origin and id.
    pub rules: Vec<Loaded>,
    pub problems: Vec<Problem>,
    /// SHA-256 of the canonical repository rules, or `None` when the repository has none. This is
    /// the hash that the person acknowledges and that [`RuleAcks::acknowledge`] accepts. The
    /// port's raw-byte hash only tells that some file changed.
    pub hash: Option<String>,
}

impl RuleSet {
    /// Checks every file. Bad files become problems, and a repeated id keeps the first path.
    pub fn load(files: &[RuleFile]) -> Self {
        let mut order: Vec<&RuleFile> = files.iter().collect();
        order.sort_by(|a, b| (a.origin, &a.path).cmp(&(b.origin, &b.path)));
        let mut set = Self::default();
        let mut counts = BTreeMap::<Origin, usize>::new();
        let mut seen = BTreeSet::new();
        for file in order {
            let n = counts.entry(file.origin).or_default();
            *n += 1;
            let n = *n;
            let problem = |message: String| Problem {
                path: file.path.chars().take(MAX_PATH).collect(),
                message,
            };
            if n > MAX_RULES {
                if n == MAX_RULES + 1 {
                    set.problems.push(problem(format!(
                        "Only the first {MAX_RULES} {} rules are read.",
                        file.origin.key()
                    )));
                }
                continue;
            }
            if !rule_file_name(file) {
                set.problems.push(problem(
                    "is not a rule file. Rules are .smithers/rules/<name>.json.".into(),
                ));
                continue;
            }
            match Rule::parse(&file.contents) {
                Ok(rule) if !seen.insert((file.origin, rule.id.clone())) => {
                    set.problems.push(problem(format!(
                        "repeats the rule id {}, so it is ignored.",
                        rule.id
                    )));
                }
                Ok(rule) => {
                    let globs = rule
                        .globs
                        .iter()
                        .filter_map(|g| Glob::new(g).ok())
                        .collect();
                    let digest = rule.digest();
                    set.rules.push(Loaded {
                        origin: file.origin,
                        path: file.path.clone(),
                        rule,
                        digest,
                        globs,
                    });
                }
                Err(message) => set.problems.push(problem(message)),
            }
        }
        set.rules
            .sort_by(|a, b| (a.origin, &a.rule.id).cmp(&(b.origin, &b.rule.id)));
        set.hash = repo_hash(&set.rules);
        set
    }

    /// Loads a JSON array of [`RuleFile`]s. Entries that do not parse become problems.
    pub fn from_json(value: &serde_json::Value) -> Self {
        let mut files = Vec::new();
        let mut problems = Vec::new();
        for (i, entry) in value.as_array().into_iter().flatten().enumerate() {
            match serde_json::from_value::<RuleFile>(entry.clone()) {
                Ok(file) => files.push(file),
                Err(e) => problems.push(Problem {
                    path: format!("#{i}"),
                    message: format!("is not a rule file entry: {e}"),
                }),
            }
        }
        let mut set = Self::load(&files);
        problems.append(&mut set.problems);
        set.problems = problems;
        set
    }

    /// The id to digest map of the repository rules, as acknowledged.
    fn repo_digests(&self) -> BTreeMap<String, String> {
        self.rules
            .iter()
            .filter(|r| r.origin == Origin::Repo)
            .map(|r| (r.rule.id.clone(), r.digest.clone()))
            .collect()
    }
}

/// `.smithers/rules/<name>.json` for the repository. A personal rule is `<name>.json`, or
/// `rules/<name>.json` as discovery names it inside the personal folder.
fn rule_file_name(file: &RuleFile) -> bool {
    let name = match file.origin {
        Origin::Repo => file.path.strip_prefix(".smithers/rules/"),
        Origin::Personal => Some(file.path.strip_prefix("rules/").unwrap_or(&file.path)),
    };
    name.and_then(|n| n.strip_suffix(".json"))
        .is_some_and(|stem| {
            (1..=128).contains(&stem.len())
                && !stem.starts_with('.')
                && !stem.contains(['/', '\\'])
                && !stem.chars().any(char::is_control)
        })
}

/// `sha256("smithers.rules.v1\n" + "<id> <rule digest>\n"...)` over the repository rules in id order.
/// Ids cannot hold spaces or newlines, so the encoding is unambiguous.
fn repo_hash(rules: &[Loaded]) -> Option<String> {
    let mut repo: Vec<&Loaded> = rules.iter().filter(|r| r.origin == Origin::Repo).collect();
    if repo.is_empty() {
        return None;
    }
    repo.sort_by(|a, b| a.rule.id.cmp(&b.rule.id));
    let mut hash = Sha256::new();
    hash.update(b"smithers.rules.v1\n");
    for r in repo {
        hash.update(format!("{} {}\n", r.rule.id, r.digest).as_bytes());
    }
    Some(hex(&hash.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// What the person reviewed for one repository. Durable.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoAck {
    /// The canonical repository root, as the app names it.
    pub repo: String,
    pub hash: String,
    /// Rule id to digest, so a later review can name what changed.
    #[serde(default)]
    pub rules: BTreeMap<String, String>,
}

/// Every repository acknowledgement, oldest first. Durable, in `working-set.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleAcks {
    #[serde(default)]
    pub repos: Vec<RepoAck>,
}

impl RuleAcks {
    /// Reads stored acknowledgements and drops anything malformed.
    pub fn from_json(value: &serde_json::Value) -> Self {
        let mut acks: Self = serde_json::from_value(value.clone()).unwrap_or_default();
        acks.sanitize();
        acks
    }

    /// Keeps well-formed, unique entries within the limits. Storage is untrusted.
    pub fn sanitize(&mut self) {
        let mut seen = BTreeSet::new();
        let mut kept: Vec<RepoAck> = self
            .repos
            .drain(..)
            .rev()
            .filter(|a| {
                !a.repo.is_empty()
                    && a.repo.len() <= MAX_PATH
                    && is_digest(&a.hash)
                    && a.rules.len() <= MAX_RULES
                    && a.rules.iter().all(|(id, d)| valid_id(id) && is_digest(d))
                    && seen.insert(a.repo.clone())
            })
            .take(MAX_ACKS)
            .collect();
        kept.reverse();
        self.repos = kept;
    }

    pub fn get(&self, repo: &str) -> Option<&RepoAck> {
        self.repos.iter().find(|a| a.repo == repo)
    }

    /// Records that the person reviewed the rule set whose hash they saw. It succeeds only when
    /// `reviewed` is still the current hash, so a rule edited during review is not trusted.
    pub fn acknowledge(&mut self, repo: &str, set: &RuleSet, reviewed: &str) -> bool {
        if repo.is_empty() || repo.len() > MAX_PATH || set.hash.as_deref() != Some(reviewed) {
            return false;
        }
        self.repos.retain(|a| a.repo != repo);
        self.repos.push(RepoAck {
            repo: repo.to_owned(),
            hash: reviewed.to_owned(),
            rules: set.repo_digests(),
        });
        let extra = self.repos.len().saturating_sub(MAX_ACKS);
        self.repos.drain(..extra);
        true
    }

    /// Forgets a repository, so its rules stop applying.
    pub fn revoke(&mut self, repo: &str) {
        self.repos.retain(|a| a.repo != repo);
    }
}

fn is_digest(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether repository rules may apply, and what the person must review first.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub trusted: bool,
    pub added: Vec<String>,
    pub changed: Vec<String>,
    pub removed: Vec<String>,
    /// Such as "review 1 changed rule". `None` when trusted.
    pub notice: Option<String>,
}

impl Review {
    pub fn of(set: &RuleSet, ack: Option<&RepoAck>) -> Self {
        let Some(hash) = &set.hash else {
            return Self {
                trusted: true,
                ..Self::default()
            };
        };
        if ack.is_some_and(|a| a.hash == *hash) {
            return Self {
                trusted: true,
                ..Self::default()
            };
        }
        let now = set.repo_digests();
        let Some(ack) = ack else {
            let notice = Some(format!("review {}", count(now.len(), "repo rule")));
            return Self {
                added: now.into_keys().collect(),
                notice,
                ..Self::default()
            };
        };
        let mut review = Self::default();
        for (id, digest) in &now {
            match ack.rules.get(id) {
                None => review.added.push(id.clone()),
                Some(old) if old != digest => review.changed.push(id.clone()),
                Some(_) => {}
            }
        }
        review.removed = ack
            .rules
            .keys()
            .filter(|id| !now.contains_key(*id))
            .cloned()
            .collect();
        let parts: Vec<String> = [
            (&review.changed, "changed rule"),
            (&review.added, "new rule"),
            (&review.removed, "removed rule"),
        ]
        .into_iter()
        .filter(|(ids, _)| !ids.is_empty())
        .map(|(ids, noun)| count(ids.len(), noun))
        .collect();
        review.notice = Some(if parts.is_empty() {
            "review the repo rules".into()
        } else {
            format!("review {}", parts.join(", "))
        });
        review
    }
}

fn count(n: usize, noun: &str) -> String {
    if n == 1 {
        format!("1 {noun}")
    } else {
        format!("{n} {noun}s")
    }
}

/// A rule that matches the Tray.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub key: String,
    pub id: String,
    pub origin: Origin,
    pub text: String,
    pub optional: bool,
    /// Up to 16 matching Tray paths. Empty for a rule without globs.
    pub matched: Vec<String>,
}

/// The rules for the next send. Ephemeral, rebuilt whenever the Tray or the rules change.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    /// Rules that serialize into the send, each once, personal first and then by id.
    pub applied: Vec<Applied>,
    /// Optional rules that match but are off for this send.
    pub offered: Vec<Applied>,
    /// Matching repository rules held back until the person reviews the rule set.
    pub withheld: usize,
    pub review: Review,
    /// Matching stopped at the work budget, so some rules may be missing.
    pub truncated: bool,
}

/// Matches the rules against the Tray paths. `enabled` holds the keys of the optional rules that
/// the person turned on for this send.
pub fn resolve(
    set: &RuleSet,
    ack: Option<&RepoAck>,
    paths: &[&str],
    enabled: &BTreeSet<String>,
) -> Resolution {
    let mut unique = BTreeSet::new();
    let paths: Vec<&str> = paths
        .iter()
        .copied()
        .filter_map(normalize)
        .filter(|p| unique.insert(*p))
        .take(MAX_PATHS)
        .collect();
    let review = Review::of(set, ack);
    let mut out = Resolution {
        review,
        ..Resolution::default()
    };
    let mut budget = MATCH_BUDGET;
    for loaded in &set.rules {
        let matched: Vec<String> = paths
            .iter()
            .filter(|p| loaded.globs.iter().any(|g| g.run(p, &mut budget)))
            .take(MAX_MATCHED)
            .map(|p| (*p).to_owned())
            .collect();
        if budget == 0 {
            out.truncated = true;
            break;
        }
        if !loaded.globs.is_empty() && matched.is_empty() {
            continue;
        }
        if loaded.origin == Origin::Repo && !out.review.trusted {
            out.withheld += 1;
            continue;
        }
        let key = loaded.key();
        let rule = &loaded.rule;
        let applied = Applied {
            id: rule.id.clone(),
            origin: loaded.origin,
            text: rule.text.clone(),
            optional: rule.optional,
            matched,
            key,
        };
        if rule.optional && !enabled.contains(&applied.key) {
            out.offered.push(applied);
        } else {
            out.applied.push(applied);
        }
    }
    out
}

impl Resolution {
    /// The composer chip, such as "3 rules", or `None` when no rule applies.
    pub fn chip(&self) -> Option<String> {
        (!self.applied.is_empty()).then(|| count(self.applied.len(), "rule"))
    }

    /// A deterministic preview of the applied rules, each exactly once, for the rule sheet.
    ///
    /// This text never reaches a send by itself. Rules go out only as Tray blocks, through
    /// `Tray::set_blocks(BlockKind::Rule, …)`, so the Tray's budget, estimate and manifest
    /// count them. Appending this text to a draft would bypass the budget.
    pub fn render(&self) -> String {
        let mut out = String::new();
        for (i, rule) in self.applied.iter().enumerate() {
            if i == 0 {
                out.push_str("Rules:\n");
            }
            out.push_str(&format!("\n[{}]\n{}\n", rule.key, rule.text.trim_end()));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPO: &str = "/work/studio";

    fn repo(name: &str, contents: &str) -> RuleFile {
        RuleFile {
            path: format!(".smithers/rules/{name}.json"),
            origin: Origin::Repo,
            contents: contents.into(),
        }
    }

    fn personal(name: &str, contents: &str) -> RuleFile {
        RuleFile {
            path: format!("{name}.json"),
            origin: Origin::Personal,
            contents: contents.into(),
        }
    }

    const EDITOR: &str = r#"{"id":"editor-style","text":"Keep editor code allocation free.","globs":["crates/editor/**/*.rs"]}"#;

    #[test]
    fn glob_truth_table() {
        let table = [
            ("crates/editor/**/*.rs", "crates/editor/src/lib.rs", true),
            ("crates/editor/**/*.rs", "crates/editor/lib.rs", true),
            (
                "crates/editor/**/*.rs",
                "crates/editor/src/deep/er/x.rs",
                true,
            ),
            ("crates/editor/**/*.rs", "crates/editorx/lib.rs", false),
            ("crates/editor/**/*.rs", "crates/editor/src/lib.rst", false),
            ("crates/editor/**/*.rs", "README.md", false),
            ("*.rs", "lib.rs", true),
            ("*.rs", "src/lib.rs", false),
            ("**/*.rs", "lib.rs", true),
            ("**/*.rs", "a/b/lib.rs", true),
            ("**/*.rs", "a/b/lib.md", false),
            ("src/?.rs", "src/a.rs", true),
            ("src/?.rs", "src/ab.rs", false),
            ("a?b", "a/b", false),
            ("docs/**", "docs/a/b.md", true),
            ("docs/**", "docs", false),
            ("src/*", "src/a", true),
            ("src/*", "src/a/b", false),
            ("a**b", "a/x/b", true),
            ("**", "any/thing/at/all", true),
            ("README.md", "README.md", true),
            ("README.md", "readme.md", false),
            ("README.md", "./README.md", true),
            ("docs/é?.md", "docs/éa.md", true),
            ("*", "../secret", false),
            ("**", "/etc/passwd", false),
            ("", "a", false),
            ("/abs/*", "abs/x", false),
            ("../*", "x", false),
            // `**/` matches whole folders only, so the next part starts at a name.
            ("**/lib.rs", "lib.rs", true),
            ("**/lib.rs", "a/lib.rs", true),
            ("**/lib.rs", "a/b/lib.rs", true),
            ("**/lib.rs", "mylib.rs", false),
            ("**/lib.rs", "src/zlib.rs", false),
            ("**/lib.rs", "a/mylib.rs", false),
            ("src/**/test.rs", "src/test.rs", true),
            ("src/**/test.rs", "src/unit/test.rs", true),
            ("src/**/test.rs", "src/mytest.rs", false),
            ("src/**/test.rs", "src/contest.rs", false),
            ("src/**/test.rs", "src/unit/contest.rs", false),
            ("**/test/**", "test/x.rs", true),
            ("**/test/**", "src/test/x.rs", true),
            ("**/test/**", "src/latest/x.rs", false),
            ("**/README.md", "docs/README.md", true),
            ("**/README.md", "docs/NOTREADME.md", false),
            ("**/migrations/**", "db/migrations/001.sql", true),
            ("**/migrations/**", "db/oldmigrations/001.sql", false),
            ("crates/**/auth/*.rs", "crates/auth/x.rs", true),
            ("crates/**/auth/*.rs", "crates/api/auth/x.rs", true),
            ("crates/**/auth/*.rs", "crates/oauth/login.rs", false),
            ("crates/editor/**/lib.rs", "crates/editor/not_lib.rs", false),
            ("**/?.rs", "a.rs", true),
            ("**/?.rs", "ab.rs", false),
            ("**/?.rs", "x/ab.rs", false),
            ("docs/**/", "docs/a/", true),
            ("docs/**/", "docs/a", false),
            ("docs/**/", "docs/readme.md", false),
            ("a/**/b", "a/b", true),
            ("a/**/b", "a/x/y/b", true),
            ("a/**/b", "a/xb", false),
            ("a/**/**/b", "a/b", true),
            ("a/**/**/b", "a/x/b", true),
            ("a/**/**/b", "a/xb", false),
        ];
        for (pattern, path, want) in table {
            assert_eq!(glob_match(pattern, path), want, "{pattern} against {path}");
        }
    }

    #[test]
    fn glob_limits_and_pathological_patterns_stay_bounded() {
        assert!(Glob::new(&"a".repeat(MAX_GLOB)).is_ok());
        assert!(Glob::new(&"a".repeat(MAX_GLOB + 1)).is_err());
        assert!(Glob::new("bad\u{1b}glob").is_err());
        let pattern = format!("{}b", "*a".repeat(60));
        assert!(!glob_match(&pattern, &"a".repeat(MAX_PATH)));
        assert!(glob_match(&pattern, &format!("{}b", "a".repeat(200))));
        let deep = "**/".repeat(80) + "*.rs";
        assert!(glob_match(&deep, &("x/".repeat(300) + "y.rs")));
        let mut budget = 10;
        assert!(!Glob::new("**").is_ok_and(|g| g.run("long/path/name", &mut budget)));
        assert_eq!(budget, 0);
    }

    #[test]
    fn cursor_rule_applies_once_and_follows_the_tray() {
        let set = RuleSet::load(&[repo("editor", EDITOR)]);
        let mut acks = RuleAcks::default();
        let hash = set.hash.clone().expect("a repo rule set has a hash");
        assert!(acks.acknowledge(REPO, &set, &hash));
        let none = BTreeSet::new();
        let tray = [
            "crates/editor/src/lib.rs",
            "crates/editor/src/buffer.rs",
            "./crates/editor/src/lib.rs",
        ];
        let got = resolve(&set, acks.get(REPO), &tray, &none);
        assert_eq!(got.chip().as_deref(), Some("1 rule"));
        assert_eq!(got.applied.len(), 1);
        assert_eq!(
            got.applied[0].matched,
            ["crates/editor/src/lib.rs", "crates/editor/src/buffer.rs"]
        );
        let block = got.render();
        assert_eq!(
            block.matches("Keep editor code allocation free.").count(),
            1
        );
        assert!(block.starts_with("Rules:\n\n[repo:editor-style]\n"));
        let swapped = resolve(&set, acks.get(REPO), &["README.md"], &none);
        assert!(swapped.applied.is_empty());
        assert_eq!(swapped.chip(), None);
        assert_eq!(swapped.render(), "");
    }

    #[test]
    fn an_edited_repo_rule_needs_review_before_it_applies() {
        let before = RuleSet::load(&[
            repo("editor", EDITOR),
            repo(
                "docs",
                r#"{"id":"docs","text":"Use short sentences.","globs":["**/*.md"]}"#,
            ),
        ]);
        let mut acks = RuleAcks::default();
        assert!(acks.acknowledge(REPO, &before, before.hash.as_deref().unwrap_or_default()));
        let edited = EDITOR.replace("allocation free", "fast");
        let after = RuleSet::load(&[
            repo("editor", &edited),
            repo(
                "docs",
                r#"{"id":"docs","text":"Use short sentences.","globs":["**/*.md"]}"#,
            ),
        ]);
        assert_ne!(before.hash, after.hash);
        let tray = ["crates/editor/src/lib.rs", "README.md"];
        let got = resolve(&after, acks.get(REPO), &tray, &BTreeSet::new());
        assert!(got.applied.is_empty());
        assert_eq!(got.withheld, 2);
        assert_eq!(got.review.changed, ["editor-style"]);
        assert_eq!(got.review.notice.as_deref(), Some("review 1 changed rule"));
        assert!(
            !acks.acknowledge(REPO, &after, before.hash.as_deref().unwrap_or_default()),
            "a stale hash is refused"
        );
        assert!(acks.acknowledge(REPO, &after, after.hash.as_deref().unwrap_or_default()));
        let trusted = resolve(&after, acks.get(REPO), &tray, &BTreeSet::new());
        assert_eq!(trusted.chip().as_deref(), Some("2 rules"));
        assert!(trusted.render().contains("Keep editor code fast."));
    }

    #[test]
    fn unacknowledged_repo_rules_are_withheld_and_personal_rules_apply() {
        let set = RuleSet::load(&[
            repo("editor", EDITOR),
            personal("tone", r#"{"id":"tone","text":"Answer briefly."}"#),
            personal(
                "tests",
                r#"{"id":"tests","text":"Add a test.","globs":["**/*.rs"],"optional":true}"#,
            ),
        ]);
        let tray = ["crates/editor/src/lib.rs"];
        let off = resolve(&set, None, &tray, &BTreeSet::new());
        assert_eq!(off.review.notice.as_deref(), Some("review 1 repo rule"));
        assert_eq!(off.withheld, 1);
        assert_eq!(
            off.applied
                .iter()
                .map(|a| a.key.as_str())
                .collect::<Vec<_>>(),
            ["personal:tone"]
        );
        assert_eq!(
            off.offered
                .iter()
                .map(|a| a.key.as_str())
                .collect::<Vec<_>>(),
            ["personal:tests"]
        );
        let on = BTreeSet::from(["personal:tests".to_owned()]);
        let got = resolve(&set, None, &tray, &on);
        assert_eq!(
            got.applied
                .iter()
                .map(|a| a.key.as_str())
                .collect::<Vec<_>>(),
            ["personal:tests", "personal:tone"]
        );
        assert!(got.offered.is_empty());
        let no_tray = resolve(&set, None, &[], &on);
        assert_eq!(
            no_tray.chip().as_deref(),
            Some("1 rule"),
            "a rule without globs always applies"
        );
    }

    #[test]
    fn bad_files_become_problems_and_the_first_id_wins() {
        let set = RuleSet::load(&[
            repo("a", r#"{"id":"same","text":"first","globs":[]}"#),
            repo("b", r#"{"id":"same","text":"second"}"#),
            repo("c", r#"{"id":"Bad Id","text":"x"}"#),
            repo("d", r#"{"id":"d","text":"x","extra":1}"#),
            repo("e", r#"{"id":"e","text":"x","globs":["../outside/*"]}"#),
            repo("f", "not json"),
            RuleFile {
                path: ".smithers/rules/nested/g.json".into(),
                origin: Origin::Repo,
                contents: EDITOR.into(),
            },
            RuleFile {
                path: "elsewhere/h.json".into(),
                origin: Origin::Repo,
                contents: EDITOR.into(),
            },
        ]);
        assert_eq!(set.rules.len(), 1);
        assert_eq!(set.rules[0].rule.text, "first");
        let paths: Vec<&str> = set.problems.iter().map(|p| p.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                ".smithers/rules/b.json",
                ".smithers/rules/c.json",
                ".smithers/rules/d.json",
                ".smithers/rules/e.json",
                ".smithers/rules/f.json",
                ".smithers/rules/nested/g.json",
                "elsewhere/h.json",
            ]
        );
    }

    #[test]
    fn personal_rules_load_as_discovery_names_them() {
        let saved = Rule::new("brief", "Answer briefly.\r\nCite lines.", &[], false)
            .expect("CRLF text is fine");
        let set = RuleSet::load(&[
            RuleFile {
                path: "rules/brief.json".into(),
                origin: Origin::Personal,
                contents: saved.to_file(),
            },
            personal("tone", r#"{"id":"tone","text":"Be kind."}"#),
            RuleFile {
                path: "rules/nested/x.json".into(),
                origin: Origin::Personal,
                contents: EDITOR.into(),
            },
            RuleFile {
                path: "recipes/x.json".into(),
                origin: Origin::Personal,
                contents: EDITOR.into(),
            },
        ]);
        let keys: Vec<String> = set.rules.iter().map(Loaded::key).collect();
        assert_eq!(keys, ["personal:brief", "personal:tone"]);
        let paths: Vec<&str> = set.problems.iter().map(|p| p.path.as_str()).collect();
        assert_eq!(paths, ["recipes/x.json", "rules/nested/x.json"]);
        assert!(Rule::new("nul", "a\u{0}b", &[], false).is_err());
    }

    #[test]
    fn the_hash_ignores_file_order_and_personal_rules() {
        let a = RuleSet::load(&[repo("x", EDITOR), repo("y", r#"{"id":"y","text":"why"}"#)]);
        let b = RuleSet::load(&[
            personal("p", r#"{"id":"p","text":"mine"}"#),
            repo("y", r#"{"id":"y","text":"why"}"#),
            repo("x", EDITOR),
        ]);
        assert_eq!(a.hash, b.hash);
        assert!(a.hash.as_deref().is_some_and(is_digest));
        assert_eq!(
            RuleSet::load(&[personal("p", r#"{"id":"p","text":"mine"}"#)]).hash,
            None
        );
    }

    #[test]
    fn save_as_rule_round_trips_through_a_file() {
        let rule = Rule::new(
            "api-errors",
            "Return typed errors.",
            &["crates/api/**"],
            false,
        )
        .expect("valid");
        assert_eq!(rule.repo_path(), ".smithers/rules/api-errors.json");
        assert_eq!(rule.personal_path(), "api-errors.json");
        assert_eq!(Rule::parse(&rule.to_file()), Ok(rule.clone()));
        assert!(Rule::new("api errors", "x", &[], false).is_err());
        assert!(Rule::new("ok", "  ", &[], false).is_err());
        assert!(Rule::new("ok", "bell \u{7}", &[], false).is_err());
        assert!(Rule::parse(&" ".repeat(MAX_RULE_FILE + 1)).is_err());
    }

    #[test]
    fn acknowledgements_persist_sanitize_and_evict_the_oldest() {
        let set = RuleSet::load(&[repo("editor", EDITOR)]);
        let hash = set.hash.clone().unwrap_or_default();
        let mut acks = RuleAcks::default();
        for i in 0..MAX_ACKS + 3 {
            assert!(acks.acknowledge(&format!("/repo/{i}"), &set, &hash));
        }
        assert_eq!(acks.repos.len(), MAX_ACKS);
        assert!(acks.get("/repo/0").is_none());
        assert!(acks.get(&format!("/repo/{}", MAX_ACKS + 2)).is_some());
        let stored = serde_json::to_value(&acks).expect("serializes");
        assert_eq!(RuleAcks::from_json(&stored), acks);
        let hostile = serde_json::json!({"repos": [
            {"repo": "/a", "hash": "not a digest"},
            {"repo": "", "hash": hash},
            {"repo": "/b", "hash": hash, "rules": {"Bad Id": hash}},
            {"repo": "/c", "hash": hash},
            {"repo": "/c", "hash": hash, "rules": {"editor-style": set.rules[0].digest}},
        ]});
        let cleaned = RuleAcks::from_json(&hostile);
        assert_eq!(cleaned.repos.len(), 1);
        assert_eq!(
            cleaned.repos[0].rules.len(),
            1,
            "the newest entry for a repo wins"
        );
        assert_eq!(
            RuleAcks::from_json(&serde_json::json!("garbage")),
            RuleAcks::default()
        );
        acks.revoke(&format!("/repo/{}", MAX_ACKS + 2));
        assert!(acks.get(&format!("/repo/{}", MAX_ACKS + 2)).is_none());
    }

    #[test]
    fn rule_sets_load_from_json_for_the_page() {
        let value = serde_json::json!([
            {"path": ".smithers/rules/editor.json", "origin": "repo", "contents": EDITOR},
            {"path": 7},
        ]);
        let set = RuleSet::from_json(&value);
        assert_eq!(set.rules.len(), 1);
        assert_eq!(set.problems.len(), 1);
        assert_eq!(set.problems[0].path, "#1");
        let view = serde_json::to_value(resolve(
            &set,
            None,
            &["crates/editor/a.rs"],
            &BTreeSet::new(),
        ))
        .expect("serializes");
        assert_eq!(view["withheld"], 1);
        assert_eq!(view["review"]["notice"], "review 1 repo rule");
    }
}
