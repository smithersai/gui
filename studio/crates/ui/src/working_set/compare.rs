//! Compare with task: a read-only comparison of two tasks' changes by path and hunk.
//!
//! Each side is parsed from its verified unified diff, which the caller reads through the approved
//! changes reader. Rows say whether a path changed only in A, only in B or in both. A row in both
//! is flagged when hunks of the two sides touch the same base lines. Nothing merges, neither patch
//! is written and review state is untouched. A person's "Prefer" marker per path persists in
//! [`Preferences`], and [`View`] keeps the file and scroll when `1` and `2` switch side.
//!
//! The module is pure and wasm safe. Its work is linear in the patch size within fixed limits.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use studio_model::Task;

use super::items::{
    Finding, Location, Severity, Source, evidence_digest, is_id, is_key, normalize_path,
};

/// Files read from one patch.
pub const MAX_FILES: usize = 8_192;
/// Hunks read from one patch.
pub const MAX_HUNKS: usize = 65_536;
/// Overlapping hunk pairs kept per row.
pub const MAX_OVERLAPS: usize = 256;
/// Compared pairs of tasks with preferences. The least recently changed pair goes first.
pub const MAX_PAIRS: usize = 64;
/// Preferred paths per pair.
pub const MAX_PREFERENCES: usize = 512;
/// The longest path kept when the approved reader's alphabet refuses it, such as one with `:`.
const MAX_RAW_PATH_BYTES: usize = 4_096;

const NONE: &[Hunk] = &[];

/// One `@@ -a,b +c,d @@` hunk header. An omitted length is one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Hunk {
    pub old_start: u32,
    pub old_len: u32,
    pub new_start: u32,
    pub new_len: u32,
}

impl Hunk {
    /// Reads a header strictly: decimal digits only, and the closing `@@`.
    pub fn parse(header: &str) -> Option<Self> {
        let mut fields = header.strip_prefix("@@ -")?.split(' ');
        let (old_start, old_len) = range(fields.next()?)?;
        let (new_start, new_len) = range(fields.next()?.strip_prefix('+')?)?;
        (fields.next()? == "@@").then_some(Self {
            old_start,
            old_len,
            new_start,
            new_len,
        })
    }

    /// The base lines it touches, half open. An insertion touches the line it follows.
    pub fn span(&self) -> (u64, u64) {
        let start = u64::from(self.old_start);
        (start, start + u64::from(self.old_len.max(1)))
    }

    /// Whether both hunks touch a base line in common.
    pub fn overlaps(&self, other: &Self) -> bool {
        let (a, b) = (self.span(), other.span());
        a.0 < b.1 && b.0 < a.1
    }

    /// Its one-based new-side lines, for a location in the task's own files. A deletion points at
    /// the line before it.
    pub fn new_lines(&self) -> (u32, u32) {
        let start = self.new_start.max(1);
        (start, start.saturating_add(self.new_len.saturating_sub(1)))
    }
}

fn number(text: &str) -> Option<u32> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn range(field: &str) -> Option<(u32, u32)> {
    match field.split_once(',') {
        Some((start, len)) => Some((number(start)?, number(len)?)),
        None => Some((number(field)?, 1)),
    }
}

fn unquote(value: &str) -> &str {
    value
        .strip_prefix('"')
        .and_then(|inner| inner.strip_suffix('"'))
        .unwrap_or(value)
}

/// The path of `diff --git a/<path> b/<path>`. A path can itself hold ` b/`, so the two halves
/// must be equal, as the changes reader also requires.
fn git_path(both: &str) -> Option<&str> {
    if both.len() > 2 * MAX_RAW_PATH_BYTES + 8 {
        return None;
    }
    let mid = both.len() / 2;
    let left = unquote(both.get(..mid)?).strip_prefix("a/")?;
    let right = unquote(both.get(mid..)?.strip_prefix(' ')?).strip_prefix("b/")?;
    (left == right).then_some(left)
}

/// The path of a `---` or `+++` line, without a timestamp. `/dev/null` is no path.
fn side_path(field: &str, prefix: &str) -> Option<String> {
    let name = unquote(field.split_once('\t').map_or(field, |(name, _)| name));
    if name == "/dev/null" {
        return None;
    }
    clean_path(name.strip_prefix(prefix).unwrap_or(name))
}

/// A changed path as [`normalize_path`] gives it, or as written when only the approved reader's
/// stricter alphabet refuses it. Absolute or climbing paths and paths with controls are left out.
fn clean_path(raw: &str) -> Option<String> {
    normalize_path(raw).or_else(|| {
        let usable = raw.len() <= MAX_RAW_PATH_BYTES
            && !raw.starts_with('/')
            && !raw.chars().any(char::is_control)
            && raw.split('/').all(|part| !matches!(part, "" | "." | ".."));
        usable.then(|| raw.to_owned())
    })
}

/// The changed paths and hunks of one task.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChangeSet {
    pub task: String,
    /// The exact commit the task started from.
    pub base: String,
    /// Hunks by path, in base order. A file with only a mode or binary change has none.
    pub files: BTreeMap<String, Vec<Hunk>>,
    /// Some files or hunks were left out at a limit or could not be read.
    pub truncated: bool,
}

impl ChangeSet {
    /// A task's change set from its verified patch, against the task's base commit.
    pub fn of(task: &Task, patch: &str) -> Self {
        Self::parse(&task.id, &task.plan.base, patch)
    }

    /// Reads a unified diff, with or without `diff --git` headers. Hunk line counts decide where a
    /// hunk ends, so a removed line that reads `--- a/x` never starts a file.
    pub fn parse(task: &str, base: &str, patch: &str) -> Self {
        let mut set = Self {
            task: task.to_owned(),
            base: base.to_owned(),
            ..Self::default()
        };
        let mut read = 0;
        let mut file: Option<String> = None;
        let mut old: Option<String> = None;
        let mut header = false;
        let mut pending = false;
        let mut left = (0u32, 0u32);
        for line in patch.split('\n') {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if left != (0, 0) {
                let used = match line.as_bytes().first() {
                    Some(b' ') | None => Some((1, 1)),
                    Some(b'-') => Some((1, 0)),
                    Some(b'+') => Some((0, 1)),
                    Some(b'\\') => Some((0, 0)),
                    Some(_) => None,
                };
                if let Some((o, n)) = used {
                    left = (left.0.saturating_sub(o), left.1.saturating_sub(n));
                    continue;
                }
                left = (0, 0);
            }
            if let Some(rest) = line.strip_prefix("diff --git ") {
                set.truncated |= pending;
                file = git_path(rest)
                    .and_then(clean_path)
                    .and_then(|path| set.enter(path));
                pending = file.is_none();
                header = true;
                old = None;
            } else if let Some(rest) = line.strip_prefix("--- ") {
                if !header {
                    header = true;
                    pending = true;
                    file = None;
                }
                old = side_path(rest, "a/");
            } else if let Some(rest) = line.strip_prefix("+++ ") {
                if header && pending {
                    pending = false;
                    file = side_path(rest, "b/")
                        .or_else(|| old.take())
                        .and_then(|path| set.enter(path));
                    set.truncated |= file.is_none();
                }
                // The pair is complete, so a following `---` starts the next file even when this
                // one had no hunks.
                header = false;
            } else if let Some(rest) = line
                .strip_prefix("rename to ")
                .or_else(|| line.strip_prefix("copy to "))
            {
                // A pure rename or copy has no `---` and `+++` lines. Its new path is the file.
                if header && pending {
                    pending = false;
                    file = clean_path(unquote(rest)).and_then(|path| set.enter(path));
                    set.truncated |= file.is_none();
                }
            } else if line.starts_with("@@") {
                header = false;
                if pending {
                    pending = false;
                    file = old.take().and_then(|path| set.enter(path));
                }
                let Some(hunk) = Hunk::parse(line) else {
                    continue;
                };
                left = (hunk.old_len, hunk.new_len);
                match file.as_ref().and_then(|path| set.files.get_mut(path)) {
                    Some(hunks) if read < MAX_HUNKS => {
                        hunks.push(hunk);
                        read += 1;
                    }
                    _ => set.truncated = true,
                }
            }
        }
        set.truncated |= pending;
        for hunks in set.files.values_mut() {
            hunks.sort_unstable();
            hunks.dedup();
        }
        set
    }

    /// Starts recording a file. `None` past [`MAX_FILES`].
    fn enter(&mut self, path: String) -> Option<String> {
        if self.files.len() >= MAX_FILES && !self.files.contains_key(&path) {
            self.truncated = true;
            return None;
        }
        self.files.entry(path.clone()).or_default();
        Some(path)
    }
}

/// Which side of a comparison.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    #[default]
    A,
    B,
}

/// Where a path changed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Presence {
    OnlyA,
    OnlyB,
    Both,
}

/// One changed path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub path: String,
    pub presence: Presence,
    pub a: Vec<Hunk>,
    pub b: Vec<Hunk>,
    /// Index pairs into `a` and `b` of hunks that touch the same base lines, at most
    /// [`MAX_OVERLAPS`].
    pub overlaps: Vec<(usize, usize)>,
}

impl Row {
    fn new(path: &str, presence: Presence, a: &[Hunk], b: &[Hunk]) -> Self {
        Self {
            path: path.to_owned(),
            presence,
            a: a.to_vec(),
            b: b.to_vec(),
            overlaps: overlaps(a, b),
        }
    }

    /// Both tasks changed the same base lines here.
    pub fn flagged(&self) -> bool {
        !self.overlaps.is_empty()
    }

    pub fn hunks(&self, side: Side) -> &[Hunk] {
        match side {
            Side::A => &self.a,
            Side::B => &self.b,
        }
    }
}

/// Overlapping pairs of two sorted hunk lists, in one linear sweep.
fn overlaps(a: &[Hunk], b: &[Hunk]) -> Vec<(usize, usize)> {
    let (mut i, mut j) = (0, 0);
    let mut pairs = Vec::new();
    while let (Some(x), Some(y)) = (a.get(i), b.get(j)) {
        if pairs.len() == MAX_OVERLAPS {
            break;
        }
        if x.overlaps(y) {
            pairs.push((i, j));
        }
        if x.span().1 <= y.span().1 {
            i += 1;
        } else {
            j += 1;
        }
    }
    pairs
}

/// How many rows of each kind.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub only_a: usize,
    pub only_b: usize,
    pub both: usize,
    pub flagged: usize,
}

/// Two tasks' changes side by side, rows in path order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Comparison {
    pub a: String,
    pub b: String,
    /// The tasks started from different commits, so base lines may not correspond.
    pub base_mismatch: bool,
    /// Either side left something out.
    pub truncated: bool,
    pub rows: Vec<Row>,
}

impl Comparison {
    pub fn new(a: &ChangeSet, b: &ChangeSet) -> Self {
        let mut rows = Vec::new();
        let mut left = a.files.iter().peekable();
        let mut right = b.files.iter().peekable();
        loop {
            let order = match (left.peek(), right.peek()) {
                (None, None) => break,
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (Some((x, _)), Some((y, _))) => x.cmp(y),
            };
            let row = match order {
                Ordering::Less => left
                    .next()
                    .map(|(path, hunks)| Row::new(path, Presence::OnlyA, hunks, NONE)),
                Ordering::Greater => right
                    .next()
                    .map(|(path, hunks)| Row::new(path, Presence::OnlyB, NONE, hunks)),
                Ordering::Equal => left
                    .next()
                    .zip(right.next())
                    .map(|((path, x), (_, y))| Row::new(path, Presence::Both, x, y)),
            };
            rows.extend(row);
        }
        Self {
            a: a.task.clone(),
            b: b.task.clone(),
            base_mismatch: a.base != b.base,
            truncated: a.truncated || b.truncated,
            rows,
        }
    }

    pub fn banner(&self) -> Option<&'static str> {
        self.base_mismatch.then_some(
            "These tasks start from different base commits, so overlaps are approximate.",
        )
    }

    pub fn counts(&self) -> Counts {
        let mut counts = Counts::default();
        for row in &self.rows {
            match row.presence {
                Presence::OnlyA => counts.only_a += 1,
                Presence::OnlyB => counts.only_b += 1,
                Presence::Both => counts.both += 1,
            }
            if row.flagged() {
                counts.flagged += 1;
            }
        }
        counts
    }

    pub fn row(&self, path: &str) -> Option<&Row> {
        let at = self
            .rows
            .binary_search_by(|row| row.path.as_str().cmp(path))
            .ok()?;
        self.rows.get(at)
    }

    /// The rows of one section: Only A, Only B or Both.
    pub fn section(&self, presence: Presence) -> impl Iterator<Item = &Row> {
        self.rows.iter().filter(move |row| row.presence == presence)
    }

    /// Whether a list key came from comparing with this task B, so syncing one comparison can
    /// leave the overlaps found against other tasks open. Pass it as the sweep's `owns`.
    pub fn owns(&self, key: &str) -> bool {
        key.strip_prefix("compare/")
            .and_then(|rest| rest.strip_prefix(self.b.as_str()))
            .is_some_and(|rest| rest.starts_with('/'))
    }

    /// Flagged rows as findings for task A's compare list: task B also changed these base lines.
    /// The evidence is the overlapping hunks, so a new overlap reopens the item. Keys are
    /// `compare/<b>/<path>`, with a digest for a path too long or odd to be a key.
    pub fn findings(&self) -> Vec<Finding> {
        let title = format!("Also changed in {}", self.b);
        let flagged = self.rows.iter().filter(|row| row.flagged());
        flagged
            .filter_map(|row| {
                let &(first, _) = row.overlaps.first()?;
                let (start, end) = row.a.get(first)?.new_lines();
                let location = Location::lines(&row.path, start, end).unwrap_or(Location::Task);
                let mut evidence = vec!["compare".to_owned(), self.b.clone(), row.path.clone()];
                for &(i, j) in &row.overlaps {
                    for hunk in [row.a.get(i), row.b.get(j)].into_iter().flatten() {
                        evidence.push(format!(
                            "{},{},{},{}",
                            hunk.old_start, hunk.old_len, hunk.new_start, hunk.new_len
                        ));
                    }
                }
                let parts: Vec<&str> = evidence.iter().map(String::as_str).collect();
                let key = compare_key(&self.b, &row.path);
                let finding = Finding::new(&self.a, Source::Compare, &key, &title)?;
                Some(
                    finding
                        .with_severity(Severity::Warning)
                        .with_location(location)
                        .with_evidence(&parts),
                )
            })
            .collect()
    }
}

/// `compare/<b>/<path>`. A task id never holds `/`, so the owner always reads back. A path that
/// would make the key too long or that holds hidden characters is replaced by its digest.
fn compare_key(b: &str, path: &str) -> String {
    let key = format!("compare/{b}/{path}");
    if is_key(&key) {
        key
    } else {
        format!("compare/{b}/h:{}", &evidence_digest(&["key", path])[..32])
    }
}

/// What a person has open in a comparison. Ephemeral.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct View {
    pub path: Option<String>,
    pub side: Side,
    /// The first visible line. Switching side keeps it.
    pub scroll: u32,
}

impl View {
    /// Opens a listed path at its top. A path the comparison does not list changes nothing.
    pub fn select(&mut self, comparison: &Comparison, path: &str) -> bool {
        if comparison.row(path).is_none() {
            return false;
        }
        if self.path.as_deref() != Some(path) {
            self.path = Some(path.to_owned());
            self.scroll = 0;
        }
        true
    }

    /// Shows the other side of the same file at the same scroll.
    pub fn switch(&mut self, side: Side) {
        self.side = side;
    }

    /// `1` shows side A and `2` side B. Route keys here only while the comparison has focus,
    /// never a text field, the composer or the terminal.
    pub fn key(&mut self, key: &str) -> bool {
        let side = match key {
            "1" => Side::A,
            "2" => Side::B,
            _ => return false,
        };
        self.switch(side);
        true
    }
}

/// The Prefer markers of one pair of tasks.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pair {
    /// The preferred task id by path.
    pub prefer: BTreeMap<String, String>,
    pub touched: u64,
}

/// "Prefer" markers by compared pair and path. Durable. A marker only records a choice, and
/// nothing merges. Serialize with [`Preferences::to_value`] and read back with
/// [`Preferences::restore`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Preferences {
    /// By `a|b`, the two task ids in sorted order, so either comparison order finds them.
    pub pairs: BTreeMap<String, Pair>,
    pub clock: u64,
}

fn pair_key(a: &str, b: &str) -> Option<String> {
    (is_id(a) && is_id(b) && a != b).then(|| {
        if a < b {
            format!("{a}|{b}")
        } else {
            format!("{b}|{a}")
        }
    })
}

impl Preferences {
    /// Marks a side preferred for a listed path, or clears the marker with `None`.
    pub fn prefer(&mut self, comparison: &Comparison, path: &str, side: Option<Side>) -> bool {
        let Some(key) = pair_key(&comparison.a, &comparison.b) else {
            return false;
        };
        if comparison.row(path).is_none() {
            return false;
        }
        let Some(side) = side else {
            if let Some(pair) = self.pairs.get_mut(&key) {
                pair.prefer.remove(path);
                if pair.prefer.is_empty() {
                    self.pairs.remove(&key);
                }
            }
            return true;
        };
        let task = match side {
            Side::A => &comparison.a,
            Side::B => &comparison.b,
        };
        if !self.pairs.contains_key(&key) {
            self.evict(MAX_PAIRS - 1);
        }
        self.clock = self.clock.saturating_add(1);
        let pair = self.pairs.entry(key).or_default();
        if pair.prefer.len() >= MAX_PREFERENCES && !pair.prefer.contains_key(path) {
            return false;
        }
        pair.prefer.insert(path.to_owned(), task.clone());
        pair.touched = self.clock;
        true
    }

    pub fn preferred(&self, comparison: &Comparison, path: &str) -> Option<Side> {
        let key = pair_key(&comparison.a, &comparison.b)?;
        let task = self.pairs.get(&key)?.prefer.get(path)?;
        if *task == comparison.a {
            Some(Side::A)
        } else if *task == comparison.b {
            Some(Side::B)
        } else {
            None
        }
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or_default()
    }

    /// Reads what [`Preferences::to_value`] wrote. Malformed pairs and markers for a task outside
    /// their pair are dropped, and every bound holds.
    pub fn restore(value: &Value) -> Self {
        let mut prefs = Self {
            clock: value.get("clock").and_then(Value::as_u64).unwrap_or(0),
            pairs: BTreeMap::new(),
        };
        let stored = value.get("pairs").and_then(Value::as_object);
        for (key, pair) in stored.into_iter().flatten() {
            let Some((a, b)) = key.split_once('|') else {
                continue;
            };
            let Ok(mut pair) = Pair::deserialize(pair) else {
                continue;
            };
            if pair_key(a, b).as_deref() != Some(key.as_str()) {
                continue;
            }
            // Only paths a comparison can list, so malformed ones cannot take the room of real
            // markers.
            pair.prefer.retain(|path, task| {
                (task.as_str() == a || task.as_str() == b)
                    && clean_path(path).as_deref() == Some(path.as_str())
            });
            if pair.prefer.len() > MAX_PREFERENCES {
                pair.prefer = pair.prefer.into_iter().take(MAX_PREFERENCES).collect();
            }
            if pair.prefer.is_empty() {
                continue;
            }
            prefs.clock = prefs.clock.max(pair.touched);
            prefs.pairs.insert(key.clone(), pair);
        }
        prefs.evict(MAX_PAIRS);
        prefs
    }

    /// Keeps at most `keep` pairs, the most recently changed.
    fn evict(&mut self, keep: usize) {
        if self.pairs.len() <= keep {
            return;
        }
        let mut ranked: Vec<(u64, String)> = self
            .pairs
            .iter()
            .map(|(key, pair)| (pair.touched, key.clone()))
            .collect();
        ranked.sort_unstable();
        let extra = self.pairs.len() - keep;
        for (_, key) in ranked.into_iter().take(extra) {
            self.pairs.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
    const OTHER_BASE: &str = "89abcdef0123456789abcdef0123456789abcdef";

    const A_PATCH: &str = concat!(
        "diff --git a/docs/same.md b/docs/same.md\n",
        "index 1111111..2222222 100644\n",
        "--- a/docs/same.md\n",
        "+++ b/docs/same.md\n",
        "@@ -1 +1 @@\n",
        "-Title\n",
        "+New title\n",
        "diff --git a/src/only_a.rs b/src/only_a.rs\n",
        "new file mode 100644\n",
        "index 0000000..3333333\n",
        "--- /dev/null\n",
        "+++ b/src/only_a.rs\n",
        "@@ -0,0 +1,2 @@\n",
        "+fn a() {}\n",
        "+fn b() {}\n",
        "diff --git a/src/shared.rs b/src/shared.rs\n",
        "index 4444444..5555555 100644\n",
        "--- a/src/shared.rs\n",
        "+++ b/src/shared.rs\n",
        "@@ -10,3 +10,4 @@ fn retry()\n",
        " let tries = 3;\n",
        "-loop {\n",
        "+for _ in 0..tries {\n",
        "+    attempt();\n",
        " }\n",
        "@@ -40 +41 @@\n",
        "-old\n",
        "+new\n",
    );

    /// Its deleted file removes a line that reads like a file header.
    const B_PATCH: &str = concat!(
        "diff --git a/docs/same.md b/docs/same.md\n",
        "--- a/docs/same.md\n",
        "+++ b/docs/same.md\n",
        "@@ -30 +30 @@\n",
        "-Footer\n",
        "+New footer\n",
        "diff --git a/src/only_b.rs b/src/only_b.rs\n",
        "deleted file mode 100644\n",
        "--- a/src/only_b.rs\n",
        "+++ /dev/null\n",
        "@@ -1,2 +0,0 @@\n",
        "-fn gone() {}\n",
        "--- a/looks-like-a-header\n",
        "diff --git a/src/shared.rs b/src/shared.rs\n",
        "--- a/src/shared.rs\n",
        "+++ b/src/shared.rs\n",
        "@@ -12,2 +12,2 @@\n",
        "-}\n",
        "-// end\n",
        "+}\n",
        "+// done\n",
    );

    fn sides() -> (ChangeSet, ChangeSet) {
        (
            ChangeSet::parse("t1", BASE, A_PATCH),
            ChangeSet::parse("t2", BASE, B_PATCH),
        )
    }

    fn hunk(old_start: u32, old_len: u32, new_start: u32, new_len: u32) -> Hunk {
        Hunk {
            old_start,
            old_len,
            new_start,
            new_len,
        }
    }

    #[test]
    fn vibe_kanban_rows_split_only_a_only_b_and_both_with_exactly_one_flagged() {
        let (a_text, b_text) = (A_PATCH.to_owned(), B_PATCH.to_owned());
        let a = ChangeSet::parse("t1", BASE, &a_text);
        let b = ChangeSet::parse("t2", BASE, &b_text);
        assert!(!a.truncated && !b.truncated);
        let cmp = Comparison::new(&a, &b);
        let rows: Vec<(&str, Presence, bool)> = cmp
            .rows
            .iter()
            .map(|row| (row.path.as_str(), row.presence, row.flagged()))
            .collect();
        let expected = [
            ("docs/same.md", Presence::Both, false),
            ("src/only_a.rs", Presence::OnlyA, false),
            ("src/only_b.rs", Presence::OnlyB, false),
            ("src/shared.rs", Presence::Both, true),
        ];
        assert_eq!(rows, expected);
        let shared = cmp.row("src/shared.rs").unwrap();
        assert_eq!(shared.overlaps, [(0, 0)]);
        assert_eq!(shared.hunks(Side::B), [hunk(12, 2, 12, 2)]);
        assert_eq!(
            cmp.row("src/only_b.rs").unwrap().hunks(Side::B),
            [hunk(1, 2, 0, 0)]
        );
        let counts = Counts {
            only_a: 1,
            only_b: 1,
            both: 2,
            flagged: 1,
        };
        assert_eq!(cmp.counts(), counts);
        assert_eq!(cmp.section(Presence::Both).count(), 2);
        assert_eq!(cmp.banner(), None);

        // Nothing merges. Both patches and both change sets are as they were.
        assert_eq!((a_text.as_str(), b_text.as_str()), (A_PATCH, B_PATCH));
        assert_eq!((a, b), sides());
        let moved = ChangeSet::parse("t2", OTHER_BASE, B_PATCH);
        assert!(Comparison::new(&sides().0, &moved).banner().is_some());
    }

    #[test]
    fn hunk_headers_parse_strictly_and_insertions_touch_the_line_they_follow() {
        let insert = Hunk::parse("@@ -5,0 +6,2 @@ fn x()").unwrap();
        assert_eq!(insert, hunk(5, 0, 6, 2));
        assert_eq!(Hunk::parse("@@ -7 +7 @@"), Some(hunk(7, 1, 7, 1)));
        for bad in [
            "@@ -+1 +1 @@",
            "@@ -1 1 @@",
            "@@ -1,x +1 @@",
            "@@ -1 +1",
            "@@ -99999999999 +1 @@",
            "@@ - +1 @@",
        ] {
            assert_eq!(Hunk::parse(bad), None, "{bad}");
        }
        assert!(insert.overlaps(&hunk(5, 1, 5, 1)));
        assert!(!insert.overlaps(&hunk(6, 1, 8, 1)));
        assert_eq!(insert.new_lines(), (6, 7));
        assert_eq!(hunk(3, 2, 2, 0).new_lines(), (2, 2));
    }

    #[test]
    fn switching_sides_keeps_file_and_scroll_and_the_preference_survives_restart() {
        let (a, b) = sides();
        let cmp = Comparison::new(&a, &b);
        let mut view = View::default();
        assert!(view.select(&cmp, "src/shared.rs"));
        view.scroll = 42;
        assert!(view.key("2"));
        let shown = (view.side, view.path.as_deref(), view.scroll);
        assert_eq!(shown, (Side::B, Some("src/shared.rs"), 42));
        assert!(view.key("1"));
        assert_eq!((view.side, view.scroll), (Side::A, 42));
        assert!(!view.key("3") && !view.select(&cmp, "missing.rs"));
        assert_eq!(view.path.as_deref(), Some("src/shared.rs"));

        let mut prefs = Preferences::default();
        assert!(prefs.prefer(&cmp, "src/shared.rs", Some(Side::B)));
        assert!(!prefs.prefer(&cmp, "missing.rs", Some(Side::A)));
        let stored = prefs.to_value().to_string();
        let restored = Preferences::restore(&serde_json::from_str(&stored).unwrap());
        assert_eq!(restored, prefs);
        assert_eq!(restored.preferred(&cmp, "src/shared.rs"), Some(Side::B));
        let flipped = Comparison::new(&b, &a);
        assert_eq!(restored.preferred(&flipped, "src/shared.rs"), Some(Side::A));
        assert!(prefs.prefer(&cmp, "src/shared.rs", None));
        assert_eq!(prefs.preferred(&cmp, "src/shared.rs"), None);
        assert!(prefs.pairs.is_empty());
    }

    #[test]
    fn preferences_restore_only_well_formed_pairs_and_keep_the_newest() {
        let value = json!({"clock": 3, "pairs": {
            "t1|t2": {"prefer": {"src/shared.rs": "t2", "x.rs": "t9"}, "touched": 7},
            "t2|t1": {"prefer": {"a": "t1"}, "touched": 1},
            "bad": {"prefer": {}, "touched": 1},
            "t1|t3": "nope"
        }});
        let prefs = Preferences::restore(&value);
        assert_eq!(prefs.pairs.keys().collect::<Vec<_>>(), ["t1|t2"]);
        assert_eq!(prefs.pairs["t1|t2"].prefer.len(), 1);
        assert_eq!(prefs.clock, 7);

        let a = sides().0;
        let mut prefs = Preferences::default();
        for n in 0..=MAX_PAIRS {
            let other = ChangeSet::parse(&format!("o{n}"), BASE, B_PATCH);
            let cmp = Comparison::new(&a, &other);
            assert!(prefs.prefer(&cmp, "src/shared.rs", Some(Side::A)));
        }
        assert_eq!(prefs.pairs.len(), MAX_PAIRS);
        assert!(!prefs.pairs.contains_key("o0|t1"));
    }

    #[test]
    fn flagged_rows_become_findings_for_task_a_and_a_new_overlap_changes_the_digest() {
        let (a, b) = sides();
        let found = Comparison::new(&a, &b).findings();
        assert_eq!(found.len(), 1);
        let finding = &found[0];
        let kind = (finding.task.as_str(), finding.source, finding.severity);
        assert_eq!(kind, ("t1", Source::Compare, Severity::Warning));
        assert_eq!(finding.location.label(), "src/shared.rs:10–13");
        assert_eq!(finding.title, "Also changed in t2");

        let shifted = B_PATCH.replace("@@ -12,2 +12,2 @@", "@@ -11,2 +11,2 @@");
        let changed = Comparison::new(&a, &ChangeSet::parse("t2", BASE, &shifted)).findings();
        assert_eq!(changed[0].key, finding.key);
        assert_ne!(changed[0].digest, finding.digest);
    }

    #[test]
    fn malformed_patches_stay_bounded_and_never_panic() {
        for text in [
            "",
            "@@ -1 +1 @@\n+x",
            "diff --git a/x\n",
            "diff --git a/../../etc b/../../etc\n@@ -1 +1 @@\n-a\n+b\n",
            "\u{0}\n---\n+++\n@@\n",
            "--- a/p\n+++ b/p\n@@ -1,4000000000 +1 @@\n-x\n",
            "diff --git a/é b/é\n\u{feff}@@ -1 +1 @@\n",
        ] {
            let set = ChangeSet::parse("t1", BASE, text);
            assert!(Comparison::new(&set, &set).rows.len() <= 1, "{text:?}");
        }
        let climbing = "diff --git a/../../etc b/../../etc\n@@ -1 +1 @@\n-a\n+b\n";
        let climbing = ChangeSet::parse("t1", BASE, climbing);
        assert!(climbing.files.is_empty() && climbing.truncated);
        let colon = "diff --git a/src/a:b.rs b/src/a:b.rs\n@@ -1 +1 @@\n-a\n+b\n";
        assert_eq!(
            ChangeSet::parse("t1", BASE, colon).files["src/a:b.rs"].len(),
            1
        );
        let crlf =
            "diff --git a/x.rs b/x.rs\r\n--- a/x.rs\r\n+++ b/x.rs\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n";
        assert_eq!(ChangeSet::parse("t1", BASE, crlf).files["x.rs"].len(), 1);

        let many: String = (1..=MAX_HUNKS + 10)
            .map(|at| format!("@@ -{at} +{at} @@\n"))
            .collect();
        let set = ChangeSet::parse("t1", BASE, &format!("--- a/f\n+++ b/f\n{many}"));
        assert!(set.truncated);
        assert_eq!(set.files["f"].len(), MAX_HUNKS);
    }

    #[test]
    fn renames_and_copies_list_their_new_path_without_truncating() {
        let patch = concat!(
            "diff --git a/src/old.rs b/src/new.rs\n",
            "similarity index 100%\n",
            "rename from src/old.rs\n",
            "rename to src/new.rs\n",
            "diff --git a/src/base.rs b/src/copy.rs\n",
            "similarity index 100%\n",
            "copy from src/base.rs\n",
            "copy to src/copy.rs\n",
            "diff --git a/src/moved.rs b/src/edited.rs\n",
            "similarity index 90%\n",
            "rename from src/moved.rs\n",
            "rename to src/edited.rs\n",
            "--- a/src/moved.rs\n",
            "+++ b/src/edited.rs\n",
            "@@ -3 +3 @@\n",
            "-a\n",
            "+b\n",
        );
        let set = ChangeSet::parse("t1", BASE, patch);
        assert!(!set.truncated);
        let paths: Vec<&String> = set.files.keys().collect();
        assert_eq!(paths, ["src/copy.rs", "src/edited.rs", "src/new.rs"]);
        assert!(set.files["src/new.rs"].is_empty());
        assert_eq!(set.files["src/edited.rs"], [hunk(3, 1, 3, 1)]);
        let cmp = Comparison::new(&set, &ChangeSet::parse("t2", BASE, ""));
        assert!(
            cmp.section(Presence::OnlyA)
                .any(|row| row.path == "src/new.rs")
        );
    }

    #[test]
    fn a_hunkless_file_pair_ends_its_header_and_a_refused_path_marks_truncation() {
        let plain = "--- a/p\n+++ b/p\n--- a/q\n+++ b/q\n@@ -1 +1 @@\n-a\n+b\n";
        let set = ChangeSet::parse("t1", BASE, plain);
        assert_eq!(set.files["q"], [hunk(1, 1, 1, 1)], "the hunk belongs to q");
        assert!(set.files["p"].is_empty() && !set.truncated);
        let refused = ChangeSet::parse("t1", BASE, "--- a/../x\n+++ b/../x\n");
        assert!(refused.files.is_empty() && refused.truncated);
    }

    #[test]
    fn restored_preferences_keep_only_paths_a_comparison_can_list() {
        let value = json!({"pairs": {"t1|t2": {"prefer": {
            "ok.rs": "t1", "src/a:b.rs": "t2", "./ok.rs": "t1", "a//b.rs": "t2",
            "../x.rs": "t1", "": "t2", "bad\u{7}.rs": "t1"
        }, "touched": 1}}});
        let prefs = Preferences::restore(&value);
        let kept: Vec<&String> = prefs.pairs["t1|t2"].prefer.keys().collect();
        assert_eq!(kept, ["ok.rs", "src/a:b.rs"]);
    }

    #[test]
    fn compare_keys_name_their_other_task_so_each_comparison_owns_its_own() {
        let (a, b) = sides();
        let cmp = Comparison::new(&a, &b);
        let key = cmp.findings().remove(0).key;
        assert_eq!(key, "compare/t2/src/shared.rs");
        assert!(cmp.owns(&key));
        let other = Comparison::new(&a, &ChangeSet::parse("t2x", BASE, B_PATCH));
        let theirs = other.findings().remove(0).key;
        assert!(!other.owns(&key) && other.owns(&theirs) && !cmp.owns(&theirs));
        let long = compare_key("t2", &format!("src/{}.rs", "d".repeat(300)));
        assert!(is_key(&long) && long.starts_with("compare/t2/h:") && cmp.owns(&long));
    }
}
