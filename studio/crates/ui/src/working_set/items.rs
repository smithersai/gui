//! Lists: everything actionable is an [`Item`].
//!
//! Sources publish [`Finding`]s: terminal captures, review notes, task attention, task compare and
//! Surface state that approved flows patch. A [`Board`] keeps the [`List`]s of each task. It
//! dedupes by key and sha256 evidence digest, keeps what a person did (read, ack, dismiss, snooze,
//! defer, resolve) and orders open items for the attention jump and for traversal. Each task also
//! keeps its ten most recently used lists, each with its own cursor.
//!
//! Review [`Note`]s and [`Citation`]s become quoted draft text that the composer sends through its
//! existing path. A note counts as sent only once a real send contained it. Nothing here sends,
//! approves, executes or changes review state, and going to an item never decides anything.
//!
//! Everything that serializes is durable. [`Item::snippet`] and [`Note::quote`] hold file or
//! terminal text and are never stored. A restored item keeps its key, place and state, and its
//! source fills the snippet again when it republishes. [`Board::restore`] drops malformed entries
//! and enforces every bound, because the stored file is untrusted input too.
//!
//! The module is pure and wasm safe. Its only `std::io` use is an in-memory hashing sink.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use studio_model::{Phase, Task, Verdict, is_path};

/// The most bytes in an item key. [`key_of`] replaces a longer natural key by its digest.
pub const MAX_KEY_BYTES: usize = 256;
/// The most bytes in a task, list or part id.
pub const MAX_ID_BYTES: usize = 128;
pub const MAX_TITLE_BYTES: usize = 200;
pub const MAX_SNIPPET_BYTES: usize = 240;
/// Items per list. Past it, closed items go first, then the least recently touched.
pub const MAX_ITEMS: usize = 1_000;
/// Resolved items per list that keep their state for when their source reports them again.
/// Past it, the least recently touched goes. Resolved notes stay, since each mirrors a note.
pub const MAX_RESOLVED: usize = 200;
/// Lists per task, including notes and attention.
pub const MAX_LISTS: usize = 12;
/// Tasks with lists. A new task takes the place of the least recently touched task without open
/// notes, and a board whose every task holds open notes refuses it, so no unsent note is lost.
pub const MAX_TASKS: usize = 64;
/// Lists in a task's history, each with its own cursor.
pub const HISTORY: usize = 10;
/// Notes per task. Past it, the oldest sent note goes, and a task full of open notes refuses more.
pub const MAX_NOTES: usize = 200;
pub const MAX_NOTE_BYTES: usize = 4_096;
pub const MAX_QUOTE_LINES: usize = 24;
pub const MAX_QUOTE_BYTES: usize = 4_096;
pub const MAX_CITATIONS: usize = 16;
/// The largest gathered notes block. Notes past it stay open for the next gather.
pub const MAX_GATHER_BYTES: usize = 16 * 1_024;
/// Fields read from one capture row.
pub const MAX_FIELDS: usize = 16;
/// JSON bytes hashed as the evidence of one Surface state entry.
pub const MAX_EVIDENCE_BYTES: usize = 64 * 1_024;
/// Lines either way that [`reanchor`] looks for a moved line.
pub const RADIUS: u32 = 50;
/// The list that mirrors review notes.
pub const NOTES: &str = "notes";
/// The list of task attention: decisions, failures, errors and completions.
pub const ATTENTION: &str = "attention";

const DOMAIN: &[u8] = b"smithers:working-set:evidence:v1\0";

/// How urgent an item is. The default attention order is the declaration order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// A pending decision that only a person can make.
    Decision,
    /// A failed task.
    Failure,
    Error,
    Warning,
    Note,
    Info,
    /// Finished work.
    Completion,
}

impl Severity {
    /// Reads a severity name or a common synonym in any case, such as `FAIL`, `warn` or `ok`.
    pub fn parse(text: &str) -> Option<Self> {
        const NAMES: &[(&str, Severity)] = &[
            ("decision", Severity::Decision),
            ("approval", Severity::Decision),
            ("failure", Severity::Failure),
            ("failed", Severity::Failure),
            ("fail", Severity::Failure),
            ("error", Severity::Error),
            ("err", Severity::Error),
            ("fatal", Severity::Error),
            ("warning", Severity::Warning),
            ("warn", Severity::Warning),
            ("note", Severity::Note),
            ("info", Severity::Info),
            ("completion", Severity::Completion),
            ("done", Severity::Completion),
            ("ok", Severity::Completion),
            ("pass", Severity::Completion),
            ("passed", Severity::Completion),
        ];
        let text = text.trim();
        NAMES
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(text))
            .map(|&(_, severity)| severity)
    }

    /// The word in counters and badges.
    pub fn label(self) -> &'static str {
        match self {
            Self::Decision => "Approval",
            Self::Failure => "Failure",
            Self::Error => "Error",
            Self::Warning => "Warning",
            Self::Note => "Note",
            Self::Info => "Info",
            Self::Completion => "Done",
        }
    }
}

/// Where an item came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// A terminal capture.
    Capture,
    /// A review note.
    Note,
    /// What a task asks of a person.
    Attention,
    /// Compare with task.
    Compare,
    /// A Surface state pointer that approved flows patch.
    State,
}

impl Source {
    pub fn name(self) -> &'static str {
        match self {
            Self::Capture => "capture",
            Self::Note => "note",
            Self::Attention => "attention",
            Self::Compare => "compare",
            Self::State => "state",
        }
    }

    /// The severity of a finding that names none.
    pub fn severity(self) -> Severity {
        match self {
            Self::Capture => Severity::Error,
            Self::Note => Severity::Note,
            Self::Compare => Severity::Warning,
            Self::Attention | Self::State => Severity::Info,
        }
    }

    /// Its generation numbers whole snapshots rather than single entries. Attention's is the
    /// task revision, so [`Board::sync`] and [`Board::sync_with`] refuse a whole snapshot from an
    /// earlier revision even without a [`Sweep::generation`].
    pub fn numbers_snapshots(self) -> bool {
        matches!(self, Self::Attention)
    }
}

/// When an unread item counts as read. Set per list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Dismiss {
    /// Once its list is shown.
    View,
    /// Once a person goes to it.
    #[default]
    Click,
    /// Once a person types in the task.
    Type,
    /// Only when a person marks it read or acknowledges it.
    Manual,
}

/// What a person did with an item.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    #[default]
    Unread,
    Read,
    /// Seen and handled. It stays listed, dimmed, until its evidence changes.
    Acked,
    /// Hidden until its evidence changes.
    Dismissed,
}

/// Where an item points.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "at", rename_all = "lowercase")]
pub enum Location {
    /// The task itself, such as a pending decision.
    Task,
    /// One-based `start..=end` lines of a normalized repo-relative path. Line zero is the whole
    /// file. Column zero is unknown.
    Path {
        path: String,
        start: u32,
        end: u32,
        #[serde(default)]
        column: u32,
    },
    /// A row of a Surface part.
    Part { part: String, row: u32 },
}

impl Location {
    /// Lines of a path, normalized by [`normalize_path`]. An end before the start is the start.
    pub fn lines(path: &str, start: u32, end: u32) -> Option<Self> {
        let path = normalize_path(path)?;
        let end = if start == 0 { 0 } else { end.max(start) };
        Some(Self::Path {
            path,
            start,
            end,
            column: 0,
        })
    }

    pub fn part(part: &str, row: u32) -> Option<Self> {
        is_id(part).then(|| Self::Part {
            part: part.to_owned(),
            row,
        })
    }

    /// Adds a column to a path location with a line. Anything else stays as it is.
    #[must_use]
    pub fn with_column(self, column: u32) -> Self {
        match self {
            Self::Path {
                path, start, end, ..
            } if start != 0 => Self::Path {
                path,
                start,
                end,
                column,
            },
            other => other,
        }
    }

    pub fn path(&self) -> Option<&str> {
        match self {
            Self::Path { path, .. } => Some(path),
            Self::Task | Self::Part { .. } => None,
        }
    }

    /// `src/a.rs:12`, `src/a.rs:12:5`, `src/a.rs:12–14`, `board #3`, or empty for the task.
    pub fn label(&self) -> String {
        match self {
            Self::Task => String::new(),
            Self::Path { path, start: 0, .. } => path.clone(),
            Self::Path {
                path,
                start,
                end,
                column,
            } if start == end => {
                if *column == 0 {
                    format!("{path}:{start}")
                } else {
                    format!("{path}:{start}:{column}")
                }
            }
            Self::Path {
                path, start, end, ..
            } => format!("{path}:{start}–{end}"),
            Self::Part { part, row } => format!("{part} #{row}"),
        }
    }

    fn valid(&self) -> bool {
        match self {
            Self::Task => true,
            Self::Path {
                path,
                start,
                end,
                column,
            } => {
                normalize_path(path).as_deref() == Some(path.as_str())
                    && if *start == 0 {
                        *end == 0 && *column == 0
                    } else {
                        end >= start
                    }
            }
            Self::Part { part, .. } => is_id(part),
        }
    }

    /// Moves a line range to start at `line`, keeping its length.
    fn moved(&mut self, line: u32) {
        if let Self::Path { start, end, .. } = self
            && *start != 0
            && line != 0
        {
            *end = line.saturating_add(end.saturating_sub(*start));
            *start = line;
        }
    }
}

/// What a source reports. [`Board::publish`] and [`Board::sync`] turn it into an [`Item`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Finding {
    /// Stable within its list across publishes, such as a test name or `path:line:col`.
    pub key: String,
    pub task: String,
    pub source: Source,
    pub severity: Severity,
    pub location: Location,
    pub title: String,
    /// See [`snippet_of`].
    pub snippet: String,
    /// Lowercase sha256 hex of the evidence. The same key and digest is the same finding.
    pub digest: String,
    /// Rises when a source supersedes its earlier report, such as the task revision.
    pub generation: u64,
}

impl Finding {
    /// A finding at the task with the source's default severity. Its evidence is its title until
    /// [`Finding::with_evidence`] says otherwise. `None` for an unusable task id or key.
    pub fn new(task: &str, source: Source, key: &str, title: &str) -> Option<Self> {
        if !is_id(task) || !is_key(key) {
            return None;
        }
        let title = plain(title.trim(), MAX_TITLE_BYTES);
        Some(Self {
            digest: evidence_digest(&[source.name(), key, &title]),
            key: key.to_owned(),
            task: task.to_owned(),
            source,
            severity: source.severity(),
            location: Location::Task,
            title,
            snippet: String::new(),
            generation: 0,
        })
    }

    #[must_use]
    pub fn with_severity(mut self, severity: Severity) -> Self {
        self.severity = severity;
        self
    }

    #[must_use]
    pub fn with_location(mut self, location: Location) -> Self {
        self.location = location;
        self
    }

    /// The source line at the location, kept in the form of [`snippet_of`].
    #[must_use]
    pub fn with_snippet(mut self, line: &str) -> Self {
        self.snippet = snippet_of(line);
        self
    }

    /// Sets the digest from the parts that make this finding what it is.
    #[must_use]
    pub fn with_evidence(mut self, parts: &[&str]) -> Self {
        self.digest = evidence_digest(parts);
        self
    }

    #[must_use]
    pub fn with_generation(mut self, generation: u64) -> Self {
        self.generation = generation;
        self
    }

    /// A row of named fields, as a capture template or a JSONL field map yields it.
    ///
    /// Known names are `key`, `name`, `path` or `file`, `line`, `end` or `endLine`, `col` or
    /// `column`, `message` or `msg`, `severity` or `level`, `part`, `row` and `snippet`. The key is
    /// `key`, else `name`, else the location, else the message. Every field is evidence. A path
    /// inside `root` becomes relative to it, and any other absolute or climbing path refuses the
    /// row. Only the first [`MAX_FIELDS`] fields are read.
    pub fn from_fields(
        task: &str,
        source: Source,
        root: &str,
        fields: &[(&str, &str)],
    ) -> Option<Self> {
        let fields = &fields[..fields.len().min(MAX_FIELDS)];
        let get = |names: &[&'static str]| field(fields, names);
        let number =
            |names: &[&'static str]| get(names).and_then(|value| value.parse::<u32>().ok());
        let line = number(&["line"]).unwrap_or(0);
        let location = if let Some(path) = get(&["path", "file"]) {
            let path = relative_path(path, root)?;
            let end = number(&["end", "endLine"]).unwrap_or(line);
            let column = number(&["col", "column"]).unwrap_or(0);
            Location::lines(&path, line, end)?.with_column(column)
        } else if let Some(part) = get(&["part"]) {
            Location::part(part, number(&["row"]).unwrap_or(0))?
        } else {
            Location::Task
        };
        let label = location.label();
        let message = get(&["message", "msg"]);
        let name = get(&["name"]);
        let key = match get(&["key"]).or(name) {
            Some(key) => key_of(key),
            None if !label.is_empty() => key_of(&label),
            None => key_of(&format!("message:{}", message?)),
        };
        let title = message.or(name).unwrap_or(label.as_str());
        let severity = get(&["severity", "level"])
            .and_then(Severity::parse)
            .unwrap_or(source.severity());
        let mut sorted: Vec<&(&str, &str)> = fields.iter().collect();
        sorted.sort_unstable();
        let evidence: Vec<&str> = sorted
            .iter()
            .flat_map(|(name, value)| [*name, *value])
            .collect();
        let mut finding = Self::new(task, source, &key, title)?
            .with_severity(severity)
            .with_location(location)
            .with_evidence(&evidence);
        if let Some(line) = get(&["snippet"]) {
            finding = finding.with_snippet(line);
        }
        Some(finding)
    }

    /// One object from Surface state: `{key, title, severity, path, line, endLine, column, part,
    /// row, snippet, evidence, generation}`. `key` and `title` are required strings, and an
    /// unknown severity refuses the entry. `evidence` can be any JSON value and defaults to the
    /// whole object. Past [`MAX_EVIDENCE_BYTES`] the entry is refused.
    pub fn from_value(task: &str, source: Source, value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let text = |name: &str| object.get(name).and_then(Value::as_str);
        let number = |name: &str| {
            object
                .get(name)
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
        };
        let location = match (text("path"), text("part")) {
            (Some(path), _) => {
                let line = number("line").unwrap_or(0);
                Location::lines(path, line, number("endLine").unwrap_or(line))?
                    .with_column(number("column").unwrap_or(0))
            }
            (None, Some(part)) => Location::part(part, number("row").unwrap_or(0))?,
            (None, None) => Location::Task,
        };
        let severity = match text("severity") {
            Some(name) => Severity::parse(name)?,
            None => source.severity(),
        };
        let generation = object
            .get("generation")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let mut finding = Self::new(task, source, text("key")?, text("title")?)?
            .with_severity(severity)
            .with_location(location)
            .with_generation(generation);
        finding.digest = json_digest(object.get("evidence").unwrap_or(value))?;
        if let Some(line) = text("snippet") {
            finding = finding.with_snippet(line);
        }
        Some(finding)
    }
}

/// The first nonempty trimmed value of a field with one of `names`. An empty alias such as a
/// blank `path` does not hide a later `file`.
fn field<'a>(fields: &[(&'a str, &'a str)], names: &[&'a str]) -> Option<&'a str> {
    fields
        .iter()
        .filter(|(name, _)| names.contains(name))
        .map(|(_, value)| value.trim())
        .find(|value| !value.is_empty())
}

/// Findings read from Surface state.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Harvest {
    pub findings: Vec<Finding>,
    /// Entries that were not objects of the documented shape.
    pub rejected: usize,
    /// Entries past [`MAX_ITEMS`] that were not read.
    pub skipped: usize,
}

/// Reads the array at a JSON pointer of Surface state, such as a list's bound `/findings`.
/// `None` when nothing is there or it is not an array.
pub fn harvest(task: &str, source: Source, state: &Value, pointer: &str) -> Option<Harvest> {
    let entries = state.pointer(pointer)?.as_array()?;
    let mut harvest = Harvest {
        skipped: entries.len().saturating_sub(MAX_ITEMS),
        ..Harvest::default()
    };
    for entry in entries.iter().take(MAX_ITEMS) {
        match Finding::from_value(task, source, entry) {
            Some(finding) => harvest.findings.push(finding),
            None => harvest.rejected += 1,
        }
    }
    Some(harvest)
}

/// What a task asks of a person, for the [`ATTENTION`] list: a pending decision, a failed task,
/// failed proofs and finished work. Sync the result on every task update, so that a decision that
/// is no longer pending resolves. The generation is the task revision, so a late report from an
/// earlier revision is stale and a superseded decision is dropped.
pub fn attention(task: &Task) -> Vec<Finding> {
    let head = &task.text[..task.text.floor_char_boundary(1_024)];
    let title = head
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Task");
    let revision = task.revision.to_string();
    let candidate = task.candidate.as_ref().map_or("", |c| c.digest.as_str());
    let mut found = Vec::new();
    let mut add = |key: &str, severity: Severity, title: &str, evidence: &[&str]| {
        if let Some(finding) = Finding::new(&task.id, Source::Attention, key, title) {
            found.push(
                finding
                    .with_severity(severity)
                    .with_evidence(evidence)
                    .with_generation(task.revision),
            );
        }
    };
    if let Some(decision) = task
        .decision
        .as_ref()
        .filter(|_| task.phase == Phase::Deciding)
    {
        let evidence: &[&str] = &["decision", &decision.id, &decision.subject];
        add("decision", Severity::Decision, title, evidence);
    }
    if matches!(task.phase, Phase::Failed | Phase::Unknown) {
        let phase = if task.phase == Phase::Failed {
            "failed"
        } else {
            "unknown"
        };
        let problem = task.problem.as_deref().unwrap_or("");
        let evidence: &[&str] = &["failure", phase, problem, &revision];
        add("failure", Severity::Failure, title, evidence);
    }
    for proof in task
        .proofs
        .iter()
        .filter(|proof| proof.verdict == Some(Verdict::Failed))
    {
        let failures = proof.failures.to_string();
        let log = proof.log.as_deref().unwrap_or("");
        let evidence: &[&str] = &["proof", &proof.id, log, &failures, candidate];
        let key = format!("proof:{}", proof.id);
        add(
            &key,
            Severity::Error,
            &format!("{} failed", proof.id),
            evidence,
        );
    }
    if task.phase == Phase::Review {
        let evidence: &[&str] = &["completion", &revision, candidate];
        add("completion", Severity::Completion, title, evidence);
    }
    found
}

/// One thing that needs attention. All but [`Item::snippet`], [`Item::live`] and [`Item::stale`]
/// is durable.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub key: String,
    pub task: String,
    pub source: Source,
    pub severity: Severity,
    pub location: Location,
    pub title: String,
    /// The line at the location in the form of [`snippet_of`]. File text, so never stored.
    #[serde(skip)]
    pub snippet: String,
    /// Lowercase sha256 hex of the evidence.
    pub digest: String,
    pub state: State,
    /// Its source no longer reports it. The same evidence brings it back with its earlier state,
    /// while it is among the [`MAX_RESOLVED`] most recently touched resolved items of its list.
    #[serde(default)]
    pub resolved: bool,
    /// Publishes of the same evidence, at least one.
    pub count: u32,
    /// The evidence changed after it was first seen. Ack, dismiss and resolve clear it.
    #[serde(default)]
    pub changed: bool,
    /// Left out of badges and traversal until this host time in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<u64>,
    /// Nonzero after a defer. Deferred items follow all others, earliest deferral first.
    #[serde(default)]
    pub deferred: u64,
    /// The generation its source gave the evidence it holds, such as the task revision, or zero
    /// for unnumbered evidence. Evidence ordered below this is stale, whichever snapshot carries
    /// it. Unnumbered evidence in a numbered snapshot is ordered as that snapshot. Once it
    /// replaces numbered evidence this is zero again, so the next numbered evidence is checked
    /// only against `swept`, the snapshot that reported it.
    #[serde(default)]
    pub generation: u64,
    /// The generation of the newest numbered snapshot that reported or resolved it, or zero. A
    /// report older than this is stale. It stays apart from `generation`, so a newer snapshot
    /// brings back an item that an earlier one resolved without making older evidence look new.
    #[serde(default)]
    pub swept: u64,
    /// The board clock at the first publish. It orders items of equal rank.
    pub seq: u64,
    /// The board clock at the last publish or action. The least recently touched is evicted first.
    pub touched: u64,
    /// Published since the board was loaded. A restored item waits for its source. Never stored.
    #[serde(skip)]
    pub live: bool,
    /// Go did not find its line near where it was. Never stored.
    #[serde(skip)]
    pub stale: bool,
}

impl Item {
    fn new(finding: Finding, now: u64) -> Self {
        Self {
            key: finding.key,
            task: finding.task,
            source: finding.source,
            severity: finding.severity,
            location: finding.location,
            title: finding.title,
            snippet: finding.snippet,
            digest: finding.digest,
            state: State::Unread,
            resolved: false,
            count: 1,
            changed: false,
            snoozed_until: None,
            deferred: 0,
            generation: finding.generation,
            swept: 0,
            seq: now,
            touched: now,
            live: true,
            stale: false,
        }
    }

    /// Takes what a source says now. The person's state is the caller's to change.
    fn refresh(&mut self, finding: Finding, now: u64) {
        self.source = finding.source;
        self.severity = finding.severity;
        self.location = finding.location;
        self.title = finding.title;
        self.snippet = finding.snippet;
        self.digest = finding.digest;
        self.generation = finding.generation;
        self.touched = now;
        self.live = true;
        self.stale = false;
    }

    /// Checks a restored item and cleans its title again.
    fn repair(&mut self, task: &str) -> bool {
        self.title = plain(&self.title, MAX_TITLE_BYTES);
        self.count = self.count.max(1);
        self.task == task && is_key(&self.key) && is_digest(&self.digest) && self.location.valid()
    }

    pub fn is_snoozed(&self, now: u64) -> bool {
        self.snoozed_until.is_some_and(|until| now < until)
    }

    /// Neither resolved, acknowledged nor dismissed.
    pub fn is_open(&self) -> bool {
        !self.resolved && matches!(self.state, State::Unread | State::Read)
    }

    /// Drawn in its list. Acknowledged items stay, dimmed.
    pub fn is_shown(&self) -> bool {
        !self.resolved && self.state != State::Dismissed
    }

    /// Counts toward a badge, unless its list keeps its severity silent.
    pub fn is_unread(&self, now: u64) -> bool {
        self.is_open() && self.state == State::Unread && !self.is_snoozed(now)
    }

    /// Visited by traversal.
    pub fn is_pending(&self, now: u64) -> bool {
        self.is_open() && !self.is_snoozed(now)
    }

    /// `Approval · Deploy`, for badges and counters.
    pub fn reason(&self) -> String {
        if self.title.is_empty() {
            self.severity.label().to_owned()
        } else {
            format!("{} · {}", self.severity.label(), self.title)
        }
    }
}

/// What [`Board::publish`] did with a finding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// First seen. It is unread.
    New,
    /// The same key and evidence. Its state stays, and a publish adds one to its count.
    Repeated,
    /// The same evidence after its source had resolved it. Its earlier state returns.
    Returned,
    /// Different evidence. It reopens as unread and changed.
    Changed,
    /// Evidence ordered below the item's, or a report older than the snapshot that last reported
    /// or resolved it. Unnumbered evidence in a snapshot is ordered as the snapshot. Nothing
    /// changed.
    Stale,
    /// No such task or list, or a source that the list does not take.
    Refused,
}

/// Outcomes of one [`Board::sync`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Tally {
    pub new: usize,
    pub repeated: usize,
    pub returned: usize,
    pub changed: usize,
    pub stale: usize,
    pub refused: usize,
    /// Items of the source that the refresh no longer reports.
    pub resolved: usize,
}

/// How [`Board::sync_with`] reads one full refresh. The default is what [`Board::sync`] does. It
/// resolves every missing item of the source, and a source that numbers snapshots gives the
/// snapshot its findings' newest generation.
#[derive(Clone, Copy, Default)]
pub struct Sweep<'a> {
    /// The snapshot's generation, such as the task revision. A snapshot older than the newest one
    /// the list took from the source is refused whole, even an empty one, and an item it resolves
    /// cannot come back through an older report. The list keeps it across restarts. An item that
    /// an earlier snapshot resolved comes back when a later one reports it again, because each
    /// item keeps the snapshot apart from its evidence's own generation. Evidence numbered older
    /// than what an item holds stays stale in any snapshot. Unnumbered evidence takes the
    /// snapshot's generation, so it replaces numbered evidence no newer than the snapshot and
    /// stays stale against newer evidence, just as the snapshot cannot resolve an item holding
    /// evidence newer than itself. `None` takes the
    /// findings' newest generation for a source that
    /// [numbers snapshots](Source::numbers_snapshots), and an empty snapshot then has none.
    pub generation: Option<u64>,
    /// The refresh stopped at a limit, so a missing item may lie past it. Nothing resolves.
    pub partial: bool,
    /// Resolves only the missing keys this accepts, such as a capture's `owns` when two captures
    /// share a list. `None` resolves every missing key of the source.
    pub owns: Option<&'a dyn Fn(&str) -> bool>,
}

impl Tally {
    fn record(&mut self, outcome: Outcome) {
        let slot = match outcome {
            Outcome::New => &mut self.new,
            Outcome::Repeated => &mut self.repeated,
            Outcome::Returned => &mut self.returned,
            Outcome::Changed => &mut self.changed,
            Outcome::Stale => &mut self.stale,
            Outcome::Refused => &mut self.refused,
        };
        *slot += 1;
    }
}

/// One `lists[]` entry of a Surface, or a built-in list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSpec {
    pub id: String,
    pub title: String,
    /// The sources it takes. Empty takes all.
    #[serde(default)]
    pub sources: Vec<Source>,
    #[serde(default)]
    pub dismiss: Dismiss,
    /// Attention order. Severities left out follow in their default order.
    #[serde(default)]
    pub severity_order: Vec<Severity>,
    /// Severities that never raise a badge or the unread jump. They stay listed and traversable.
    #[serde(default)]
    pub silent: Vec<Severity>,
}

impl ListSpec {
    pub fn new(id: &str, title: &str) -> Option<Self> {
        let spec = Self {
            id: id.to_owned(),
            title: title.trim().to_owned(),
            sources: Vec::new(),
            dismiss: Dismiss::default(),
            severity_order: Vec::new(),
            silent: Vec::new(),
        };
        spec.problem().is_none().then_some(spec)
    }

    /// Review notes. Only a person reads them.
    pub fn notes() -> Self {
        Self {
            id: NOTES.to_owned(),
            title: "Notes".to_owned(),
            sources: vec![Source::Note],
            dismiss: Dismiss::Manual,
            severity_order: Vec::new(),
            silent: Vec::new(),
        }
    }

    /// Task attention, read once a person goes to it.
    pub fn attention() -> Self {
        Self {
            id: ATTENTION.to_owned(),
            title: "Needs you".to_owned(),
            sources: vec![Source::Attention],
            dismiss: Dismiss::Click,
            severity_order: Vec::new(),
            silent: Vec::new(),
        }
    }

    /// Reads one `lists[]` entry. The error is a sentence for the Surface's error tile.
    pub fn parse(value: &Value) -> Result<Self, String> {
        let spec = Self::deserialize(value).map_err(|_| {
            "A list needs an id, a title and known sources, severities and dismissal.".to_owned()
        })?;
        match spec.problem() {
            Some(problem) => Err(problem.to_owned()),
            None => Ok(spec),
        }
    }

    /// Why the spec cannot be used, if it cannot.
    pub fn problem(&self) -> Option<&'static str> {
        fn distinct<T: Ord>(values: &[T]) -> bool {
            values.iter().collect::<BTreeSet<_>>().len() == values.len()
        }
        if !is_id(&self.id) {
            Some("A list id uses letters, digits and ._:- and starts with a letter or digit.")
        } else if self.title.is_empty() || self.title.len() > 80 || self.title.chars().any(hidden) {
            Some("A list title has 1 to 80 bytes of visible text.")
        } else if !distinct(&self.sources)
            || !distinct(&self.severity_order)
            || !distinct(&self.silent)
        {
            Some("A list names a source or a severity twice.")
        } else {
            None
        }
    }

    /// Lower is more urgent.
    pub fn rank(&self, severity: Severity) -> usize {
        let order = &self.severity_order;
        order
            .iter()
            .position(|s| *s == severity)
            .unwrap_or(order.len() + severity as usize)
    }

    pub fn accepts(&self, source: Source) -> bool {
        self.sources.is_empty() || self.sources.contains(&source)
    }

    pub fn is_silent(&self, severity: Severity) -> bool {
        self.silent.contains(&severity)
    }
}

/// A list of one task. Durable.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub spec: ListSpec,
    /// Items by key.
    pub items: BTreeMap<String, Item>,
    /// The key of the item a person last went to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub touched: u64,
    /// The newest snapshot generation taken from each source, as [`Sweep::generation`] gives it.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub generations: BTreeMap<Source, u64>,
}

type Rank = (u64, usize, u64);

impl List {
    pub fn new(spec: ListSpec) -> Self {
        Self {
            spec,
            items: BTreeMap::new(),
            cursor: None,
            touched: 0,
            generations: BTreeMap::new(),
        }
    }

    /// The newest snapshot generation the list took from `source`, or zero.
    pub fn generation(&self, source: Source) -> u64 {
        self.generations.get(&source).copied().unwrap_or(0)
    }

    /// Shown items in attention order.
    pub fn rows(&self) -> Vec<&Item> {
        let mut rows: Vec<&Item> = self.items.values().filter(|i| i.is_shown()).collect();
        // Stable, so items of equal rank keep key order.
        rows.sort_by_key(|item| self.order(item));
        rows
    }

    /// Unread items that may raise a badge.
    pub fn unread(&self, now: u64) -> usize {
        let counts = |item: &&Item| item.is_unread(now) && !self.spec.is_silent(item.severity);
        self.items.values().filter(counts).count()
    }

    fn order(&self, item: &Item) -> Rank {
        (item.deferred, self.spec.rank(item.severity), item.seq)
    }

    /// `protect` holds keys that a refresh is about to report, so making room never evicts one of
    /// them while an item the refresh left out can go instead. `snapshot` is the generation of
    /// the numbered snapshot that reports `finding`, if one does.
    fn upsert(
        &mut self,
        finding: Finding,
        now: u64,
        occurrence: bool,
        protect: &BTreeSet<String>,
        snapshot: Option<u64>,
    ) -> Outcome {
        if !self.spec.accepts(finding.source) {
            return Outcome::Refused;
        }
        self.touched = now;
        let Some(item) = self.items.get_mut(&finding.key) else {
            self.evict(MAX_ITEMS - 1, protect);
            let mut item = Item::new(finding, now);
            item.swept = snapshot.unwrap_or(0);
            self.items.insert(item.key.clone(), item);
            return Outcome::New;
        };
        // Evidence is ordered by its own generation. Unnumbered evidence has none, and a snapshot
        // holds nothing newer than itself, so it takes the generation of the snapshot that
        // carries it. Evidence ordered below what the item holds is stale even in a newer
        // snapshot, just as a snapshot older than that evidence cannot resolve the item. A
        // report older than the snapshot that last reported or resolved the item is stale too.
        let at = snapshot.unwrap_or(finding.generation);
        let order = if finding.generation > 0 {
            finding.generation
        } else {
            at
        };
        if order < item.generation || at < item.swept {
            return Outcome::Stale;
        }
        let outcome = if finding.digest != item.digest {
            item.state = State::Unread;
            item.changed = true;
            item.count = 1;
            item.snoozed_until = None;
            item.deferred = 0;
            Outcome::Changed
        } else if item.resolved {
            item.count = item.count.saturating_add(1);
            Outcome::Returned
        } else {
            if occurrence {
                item.count = item.count.saturating_add(1);
            }
            Outcome::Repeated
        };
        item.resolved = false;
        if let Some(snapshot) = snapshot {
            item.swept = item.swept.max(snapshot);
        }
        item.refresh(finding, now);
        outcome
    }

    /// Keeps at most `keep` items. Items outside `protect` go before those in it, closed ones
    /// before open ones, then the least recently touched.
    fn evict(&mut self, keep: usize, protect: &BTreeSet<String>) {
        if self.items.len() <= keep {
            return;
        }
        let mut ranked: Vec<(bool, bool, u64, String)> = self
            .items
            .values()
            .map(|item| {
                let kept = protect.contains(&item.key);
                (kept, item.is_open(), item.touched, item.key.clone())
            })
            .collect();
        ranked.sort_unstable();
        let extra = self.items.len() - keep;
        for (_, _, _, key) in ranked.into_iter().take(extra) {
            self.items.remove(&key);
        }
        self.drop_lost_cursor();
    }

    /// Keeps at most [`MAX_RESOLVED`] resolved items other than notes, dropping the least
    /// recently touched, so churning keys such as `path:line` cannot grow the stored file.
    fn trim_resolved(&mut self) {
        let trimmable = |item: &&Item| item.resolved && item.source != Source::Note;
        let extra = self
            .items
            .values()
            .filter(trimmable)
            .count()
            .saturating_sub(MAX_RESOLVED);
        if extra == 0 {
            return;
        }
        let mut ranked: Vec<(u64, String)> = self
            .items
            .values()
            .filter(trimmable)
            .map(|item| (item.touched, item.key.clone()))
            .collect();
        ranked.sort_unstable();
        for (_, key) in ranked.into_iter().take(extra) {
            self.items.remove(&key);
        }
        self.drop_lost_cursor();
    }

    fn drop_lost_cursor(&mut self) {
        if self
            .cursor
            .as_ref()
            .is_some_and(|key| !self.items.contains_key(key))
        {
            self.cursor = None;
        }
    }

    fn restore(task: &str, id: &str, value: &Value) -> Option<Self> {
        let spec = ListSpec::deserialize(value.get("spec")?)
            .ok()
            .filter(|spec| spec.id == id && spec.problem().is_none())?;
        let mut list = Self::new(spec);
        list.touched = value.get("touched").and_then(Value::as_u64).unwrap_or(0);
        for (key, item) in value
            .get("items")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            let Ok(mut item) = Item::deserialize(item) else {
                continue;
            };
            if item.key == *key && item.repair(task) {
                list.items.insert(key.clone(), item);
            }
        }
        let stored = value.get("generations").and_then(Value::as_object);
        for (name, generation) in stored.into_iter().flatten() {
            let source = serde_json::from_value::<Source>(Value::String(name.clone()));
            if let (Ok(source), Some(generation)) = (source, generation.as_u64()) {
                list.generations.insert(source, generation);
            }
        }
        list.evict(MAX_ITEMS, &BTreeSet::new());
        list.trim_resolved();
        list.cursor = value
            .get("cursor")
            .and_then(Value::as_str)
            .filter(|key| list.items.contains_key(*key))
            .map(str::to_owned);
        Some(list)
    }
}

/// The lists, history and notes of one task. Durable.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLists {
    pub lists: BTreeMap<String, List>,
    /// List ids, least recently used first, at most [`HISTORY`].
    pub history: Vec<String>,
    /// The place in `history` that ⌥⌘[ and ⌥⌘] move.
    pub at: usize,
    pub notes: Vec<Note>,
    pub touched: u64,
}

impl TaskLists {
    fn ensure(&mut self, spec: ListSpec, now: u64) {
        if let Some(list) = self.lists.get_mut(&spec.id) {
            list.spec = spec;
            list.touched = now;
            return;
        }
        self.evict_lists(MAX_LISTS - 1);
        let mut list = List::new(spec);
        list.touched = now;
        self.lists.insert(list.spec.id.clone(), list);
    }

    /// Keeps at most `keep` lists. The notes list goes last.
    fn evict_lists(&mut self, keep: usize) {
        if self.lists.len() <= keep {
            return;
        }
        let mut ranked: Vec<(bool, u64, String)> = self
            .lists
            .values()
            .map(|list| (list.spec.id == NOTES, list.touched, list.spec.id.clone()))
            .collect();
        ranked.sort_unstable();
        let extra = self.lists.len() - keep;
        for (_, _, id) in ranked.into_iter().take(extra) {
            self.forget(&id);
        }
    }

    fn forget(&mut self, id: &str) {
        self.lists.remove(id);
        if let Some(at) = self.history.iter().position(|used| used == id) {
            self.history.remove(at);
            if self.at > at || self.at >= self.history.len() {
                self.at = self.at.saturating_sub(1);
            }
        }
    }

    /// Makes a list the newest in the history.
    fn remember(&mut self, id: &str) {
        self.history.retain(|used| used != id);
        self.history.push(id.to_owned());
        let extra = self.history.len().saturating_sub(HISTORY);
        self.history.drain(..extra);
        self.at = self.history.len().saturating_sub(1);
    }

    fn current(&self) -> Option<&List> {
        self.lists.get(self.history.get(self.at)?)
    }

    fn has_open_notes(&self) -> bool {
        self.notes.iter().any(|note| !note.sent)
    }

    fn drop_note(&mut self, at: usize) {
        let note = self.notes.remove(at);
        if let Some(list) = self.lists.get_mut(NOTES) {
            list.items.remove(&note.key);
            if list.cursor.as_deref() == Some(note.key.as_str()) {
                list.cursor = None;
            }
        }
    }

    fn newest(&self) -> u64 {
        let lists = self.lists.values().flat_map(|list| {
            let items = list.items.values();
            items
                .map(|item| item.seq.max(item.touched).max(item.deferred))
                .chain([list.touched])
        });
        let notes = self.notes.iter().map(|note| note.seq);
        lists.chain(notes).fold(self.touched, u64::max)
    }

    fn restore(task: &str, value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let number = |name: &str| object.get(name).and_then(Value::as_u64);
        let mut desk = Self {
            touched: number("touched").unwrap_or(0),
            ..Self::default()
        };
        for (id, list) in object
            .get("lists")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            if let Some(list) = List::restore(task, id, list) {
                desk.lists.insert(id.clone(), list);
            }
        }
        desk.evict_lists(MAX_LISTS);

        let mut keys = BTreeSet::new();
        let stored = object.get("notes").and_then(Value::as_array);
        let mut notes: Vec<Note> = stored
            .into_iter()
            .flatten()
            .filter_map(|note| Note::deserialize(note).ok())
            .filter_map(Note::repair)
            .filter(|note| keys.insert(note.key.clone()))
            .collect();
        // Sent notes go first, then the oldest open ones.
        notes.sort_by_key(|note| (!note.sent, note.seq));
        let extra = notes.len().saturating_sub(MAX_NOTES);
        notes.drain(..extra);
        notes.sort_by_key(|note| note.seq);
        desk.notes = notes;
        desk.mirror_notes(task);

        let mut used = BTreeSet::new();
        let stored = object.get("history").and_then(Value::as_array);
        let mut history: Vec<String> = stored
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .rev()
            .filter_map(Value::as_str)
            .filter(|id| desk.lists.contains_key(*id) && used.insert(*id))
            .take(HISTORY)
            .map(str::to_owned)
            .collect();
        history.reverse();
        let at = number("at").and_then(|at| usize::try_from(at).ok());
        desk.at = at.unwrap_or(0).min(history.len().saturating_sub(1));
        desk.history = history;
        Some(desk)
    }

    /// Makes the notes list hold exactly one item per note, resolved exactly when its note was
    /// sent, so a damaged file cannot leave a sent note open or an open one hidden.
    fn mirror_notes(&mut self, task: &str) {
        let sent: BTreeMap<&str, bool> = self
            .notes
            .iter()
            .map(|note| (note.key.as_str(), note.sent))
            .collect();
        if let Some(list) = self.lists.get_mut(NOTES) {
            list.items
                .retain(|key, item| item.source == Source::Note && sent.contains_key(key.as_str()));
            for item in list.items.values_mut() {
                item.resolved = sent
                    .get(item.key.as_str())
                    .copied()
                    .unwrap_or(item.resolved);
            }
            list.drop_lost_cursor();
        }
        if self.notes.is_empty() {
            return;
        }
        if !self.lists.contains_key(NOTES) {
            self.ensure(ListSpec::notes(), self.touched);
        }
        let Some(list) = self.lists.get_mut(NOTES) else {
            return;
        };
        for note in &self.notes {
            if list.items.contains_key(&note.key) {
                continue;
            }
            if let Some(finding) = note.finding(task) {
                list.upsert(finding, note.seq, false, &BTreeSet::new(), None);
                if let Some(item) = list.items.get_mut(&note.key) {
                    item.resolved = note.sent;
                }
            }
        }
    }
}

/// One item on the board.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct Stop {
    pub task: String,
    pub list: String,
    pub key: String,
}

impl Stop {
    pub fn new(task: &str, list: &str, key: &str) -> Self {
        Self {
            task: task.to_owned(),
            list: list.to_owned(),
            key: key.to_owned(),
        }
    }
}

/// Which items F2 and ⇧F2 traverse.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// Every task.
    #[default]
    All,
    /// Every task, only the most urgent rank present.
    Highest,
    /// One task.
    Task(String),
}

/// Where a traversal step landed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub stop: Stop,
    /// One-based place in the traversal.
    pub at: usize,
    pub total: usize,
    pub severity: Severity,
    pub title: String,
}

impl Step {
    /// `2/7 · Approval · Deploy`
    pub fn counter(&self) -> String {
        let (at, total, label) = (self.at, self.total, self.severity.label());
        if self.title.is_empty() {
            format!("{at}/{total} · {label}")
        } else {
            format!("{at}/{total} · {label} · {}", self.title)
        }
    }
}

/// A task's sidebar badge.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Badge {
    pub unread: usize,
    /// The most urgent unread item.
    pub top: Option<Stop>,
    /// Its [`Item::reason`], or empty.
    pub reason: String,
}

/// Something a person did that may read items under a list's [`Dismiss`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Observation<'a> {
    /// The list with this id was drawn.
    Viewed(&'a str),
    /// The person typed in the task's composer.
    Typed,
}

/// Where Go found an item's line, from [`reanchor`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Anchor {
    /// At this one-based line, which may be where it was.
    At(u32),
    /// Not within [`RADIUS`] lines. Show it as stale and do not jump.
    Stale,
    /// Nothing to check: no line or no snippet. Jump to the recorded line.
    Unchecked,
}

/// Where an item's line is now, given the file's current lines from the approved reader. The
/// snippet is looked for at the recorded line, then nearest first up to [`RADIUS`] lines either
/// way, above before below.
pub fn reanchor(item: &Item, lines: &[&str]) -> Anchor {
    let Location::Path { start, .. } = item.location else {
        return Anchor::Unchecked;
    };
    if start == 0 || item.snippet.is_empty() {
        return Anchor::Unchecked;
    }
    let matches = |line: u32| {
        line != 0
            && usize::try_from(line - 1)
                .ok()
                .and_then(|at| lines.get(at))
                .is_some_and(|text| snippet_of(text) == item.snippet)
    };
    for distance in 0..=RADIUS {
        let above = start.saturating_sub(distance);
        if above + distance == start && matches(above) {
            return Anchor::At(above);
        }
        let below = start.saturating_add(distance);
        if distance != 0 && matches(below) {
            return Anchor::At(below);
        }
    }
    Anchor::Stale
}

/// Attention order: deferred items last, then rank, then first publish, then identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Order<'a> {
    deferred: u64,
    rank: usize,
    seq: u64,
    task: &'a str,
    list: &'a str,
    key: &'a str,
}

impl<'a> Order<'a> {
    fn of(task: &'a str, list: &'a List, item: &'a Item) -> Self {
        Self {
            deferred: item.deferred,
            rank: list.spec.rank(item.severity),
            seq: item.seq,
            task,
            list: &list.spec.id,
            key: &item.key,
        }
    }

    fn stop(&self) -> Stop {
        Stop::new(self.task, self.list, self.key)
    }
}

/// A list's row position, for stepping within it.
fn place<'a>(list: &List, item: &'a Item) -> (Rank, &'a str) {
    (list.order(item), &item.key)
}

/// Every task's lists. Serialize it with [`Board::to_value`] and read it back with
/// [`Board::restore`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Board {
    pub tasks: BTreeMap<String, TaskLists>,
    /// A logical clock for publish order and eviction. It never goes back.
    pub clock: u64,
}

impl Board {
    /// Reads what [`Board::to_value`] wrote. Malformed tasks, lists, items and notes are dropped,
    /// titles and note bodies are cleaned again and every bound holds, so a damaged file loses
    /// only what is damaged.
    pub fn restore(value: &Value) -> Self {
        let mut board = Self::default();
        for (id, desk) in value
            .get("tasks")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            if !is_id(id) {
                continue;
            }
            if let Some(desk) = TaskLists::restore(id, desk) {
                board.tasks.insert(id.clone(), desk);
            }
        }
        board.evict_tasks(MAX_TASKS);
        let newest = board.tasks.values().map(TaskLists::newest).max();
        let clock = value.get("clock").and_then(Value::as_u64);
        board.clock = clock.unwrap_or(0).max(newest.unwrap_or(0));
        board
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or_default()
    }

    fn tick(&mut self) -> u64 {
        tick(&mut self.clock)
    }

    /// Keeps at most `keep` tasks of a stored file that holds too many, which only a damaged or
    /// forged file does. Tasks with open notes go last, then by last touch.
    fn evict_tasks(&mut self, keep: usize) {
        if self.tasks.len() <= keep {
            return;
        }
        let mut ranked: Vec<(bool, u64, String)> = self
            .tasks
            .iter()
            .map(|(id, desk)| (desk.has_open_notes(), desk.touched, id.clone()))
            .collect();
        ranked.sort_unstable();
        let extra = self.tasks.len() - keep;
        for (_, _, id) in ranked.into_iter().take(extra) {
            self.tasks.remove(&id);
        }
    }

    /// Makes room for one more task. Only a task without open notes can go, the least recently
    /// touched first. `false` when too few can, and then nothing goes.
    fn admit(&mut self) -> bool {
        let extra = (self.tasks.len() + 1).saturating_sub(MAX_TASKS);
        if extra == 0 {
            return true;
        }
        let mut ranked: Vec<(u64, String)> = self
            .tasks
            .iter()
            .filter(|(_, desk)| !desk.has_open_notes())
            .map(|(id, desk)| (desk.touched, id.clone()))
            .collect();
        if ranked.len() < extra {
            return false;
        }
        ranked.sort_unstable();
        for (_, id) in ranked.into_iter().take(extra) {
            self.tasks.remove(&id);
        }
        true
    }

    /// The task's lists, admitting the task if it is new. `None` for an unusable id, or for a
    /// new task while every task on a full board holds open notes.
    fn desk(&mut self, task: &str, now: u64) -> Option<&mut TaskLists> {
        if !is_id(task) {
            return None;
        }
        if !self.tasks.contains_key(task) && !self.admit() {
            return None;
        }
        let desk = self.tasks.entry(task.to_owned()).or_default();
        desk.touched = now;
        Some(desk)
    }

    /// Adds or updates a list of a task, such as a Surface's `lists[]` entry or a saved capture.
    /// Refuses an unusable spec or task id, and a new task that [`MAX_TASKS`] has no room for.
    /// Past [`MAX_LISTS`] the least recently touched list goes.
    pub fn ensure(&mut self, task: &str, spec: ListSpec) -> bool {
        if spec.problem().is_some() {
            return false;
        }
        let now = self.tick();
        let Some(desk) = self.desk(task, now) else {
            return false;
        };
        desk.ensure(spec, now);
        true
    }

    pub fn remove_list(&mut self, task: &str, list: &str) -> bool {
        let Some(desk) = self.tasks.get_mut(task) else {
            return false;
        };
        let found = desk.lists.contains_key(list);
        desk.forget(list);
        found
    }

    /// Keeps only the tasks that `keep` names, for when tasks leave the projection.
    pub fn retain_tasks(&mut self, keep: impl Fn(&str) -> bool) {
        self.tasks.retain(|id, _| keep(id.as_str()));
    }

    pub fn list(&self, task: &str, list: &str) -> Option<&List> {
        self.tasks.get(task)?.lists.get(list)
    }

    fn list_mut(&mut self, task: &str, list: &str) -> Option<&mut List> {
        self.tasks.get_mut(task)?.lists.get_mut(list)
    }

    pub fn item(&self, stop: &Stop) -> Option<&Item> {
        self.list(&stop.task, &stop.list)?.items.get(&stop.key)
    }

    /// Publishes one occurrence into the finding's task. See [`Outcome`] for dedupe by key and
    /// digest. A generation older than the newest snapshot the list took from the source is
    /// stale.
    pub fn publish(&mut self, list: &str, finding: Finding) -> Outcome {
        let now = self.tick();
        let Some(desk) = self.tasks.get_mut(&finding.task) else {
            return Outcome::Refused;
        };
        desk.touched = now;
        let Some(list) = desk.lists.get_mut(list) else {
            return Outcome::Refused;
        };
        if !list.spec.accepts(finding.source) {
            return Outcome::Refused;
        }
        if finding.generation < list.generation(finding.source) {
            return Outcome::Stale;
        }
        list.upsert(finding, now, true, &BTreeSet::new(), None)
    }

    /// A full refresh from one source, such as a capture refresh or a task update. Publishes
    /// `findings` without counting repeats, then resolves the source's items that are missing.
    /// Findings of another task or source and those past [`MAX_ITEMS`] are refused. It is
    /// [`Board::sync_with`] with the default [`Sweep`].
    ///
    /// A source that [numbers snapshots](Source::numbers_snapshots) gives the findings' newest
    /// generation as the snapshot's, so a late report from an earlier task revision changes
    /// nothing. An empty snapshot carries no generation here and resolves every item of the
    /// source. Give it one with [`Board::sync_with`].
    pub fn sync(
        &mut self,
        task: &str,
        list: &str,
        source: Source,
        findings: Vec<Finding>,
    ) -> Tally {
        self.sync_with(task, list, source, findings, &Sweep::default())
    }

    /// [`Board::sync`] as `sweep` says. Without a [`Sweep::generation`], a source that numbers
    /// snapshots gives its findings' newest generation here too, so neither entry point lets a
    /// late snapshot through. A refresh never evicts an item it reports to make room for
    /// another, so a full list keeps what a person did with each reported item.
    pub fn sync_with(
        &mut self,
        task: &str,
        list: &str,
        source: Source,
        findings: Vec<Finding>,
        sweep: &Sweep<'_>,
    ) -> Tally {
        let mut tally = Tally::default();
        let Some(kept) = self.list(task, list).map(|l| l.generation(source)) else {
            tally.refused = findings.len();
            return tally;
        };
        tally.refused = findings.len().saturating_sub(MAX_ITEMS);
        let mut accepted = Vec::new();
        for finding in findings.into_iter().take(MAX_ITEMS) {
            if finding.task == task && finding.source == source {
                accepted.push(finding);
            } else {
                tally.refused += 1;
            }
        }
        let generation = match sweep.generation {
            Some(generation) => Some(generation),
            None if source.numbers_snapshots() => accepted.iter().map(|f| f.generation).max(),
            None => None,
        };
        if generation.is_some_and(|generation| generation < kept) {
            tally.stale = accepted.len();
            return tally;
        }
        let reported: BTreeSet<String> = accepted.iter().map(|f| f.key.clone()).collect();
        let now = tick(&mut self.clock);
        let Some(desk) = self.tasks.get_mut(task) else {
            return tally;
        };
        desk.touched = now;
        let Some(entry) = desk.lists.get_mut(list) else {
            return tally;
        };
        if let Some(generation) = generation {
            entry.generations.insert(source, generation);
        }
        // Missing items resolve first, so making room for a new one takes them before anything
        // the refresh reports.
        if !sweep.partial {
            for item in entry.items.values_mut() {
                let gone = item.source == source
                    && !item.resolved
                    && !reported.contains(&item.key)
                    && sweep.owns.is_none_or(|owns| owns(item.key.as_str()))
                    && generation.is_none_or(|g| item.generation <= g);
                if gone {
                    item.resolved = true;
                    item.changed = false;
                    item.touched = now;
                    // The stamp stays apart from the evidence's own generation, so this
                    // snapshot's successors can bring the item back and older reports cannot.
                    if let Some(generation) = generation {
                        item.swept = item.swept.max(generation);
                    }
                    tally.resolved += 1;
                }
            }
        }
        for finding in accepted {
            let now = tick(&mut self.clock);
            tally.record(entry.upsert(finding, now, false, &reported, generation));
        }
        entry.trim_resolved();
        tally
    }

    fn act(&mut self, stop: &Stop, change: impl FnOnce(&mut Item, u64)) -> bool {
        let now = self.tick();
        let Some(item) = self
            .list_mut(&stop.task, &stop.list)
            .and_then(|list| list.items.get_mut(&stop.key))
        else {
            return false;
        };
        change(item, now);
        item.touched = now;
        true
    }

    /// Acknowledges an item. It stays listed until its evidence changes.
    pub fn ack(&mut self, stop: &Stop) -> bool {
        self.act(stop, |item, _| {
            item.state = State::Acked;
            item.changed = false;
        })
    }

    /// Hides an item until its evidence changes.
    pub fn dismiss(&mut self, stop: &Stop) -> bool {
        self.act(stop, |item, _| {
            item.state = State::Dismissed;
            item.changed = false;
        })
    }

    pub fn mark_read(&mut self, stop: &Stop) -> bool {
        self.act(stop, |item, _| {
            if item.state == State::Unread {
                item.state = State::Read;
            }
        })
    }

    /// Undoes read, ack, dismiss or defer, so the item is unread in its attention place again.
    pub fn reopen(&mut self, stop: &Stop) -> bool {
        self.act(stop, |item, _| {
            item.state = State::Unread;
            item.deferred = 0;
        })
    }

    /// Marks an item resolved. Its source can bring it back by reporting it again.
    pub fn resolve(&mut self, stop: &Stop) -> bool {
        let done = self.act(stop, |item, _| {
            item.resolved = true;
            item.changed = false;
        });
        if done && let Some(list) = self.list_mut(&stop.task, &stop.list) {
            list.trim_resolved();
        }
        done
    }

    /// Leaves an item out of badges and traversal until host time `until` in milliseconds.
    pub fn snooze(&mut self, stop: &Stop, until: u64) -> bool {
        self.act(stop, |item, _| item.snoozed_until = Some(until))
    }

    pub fn wake(&mut self, stop: &Stop) -> bool {
        self.act(stop, |item, _| item.snoozed_until = None)
    }

    /// ⌥⌘U: moves an item behind all others until its evidence changes or it is reopened.
    pub fn defer(&mut self, stop: &Stop) -> bool {
        self.act(stop, |item, now| item.deferred = now)
    }

    /// Reads unread items of a task under each list's [`Dismiss`]. Returns how many it read.
    pub fn observe(&mut self, task: &str, seen: Observation<'_>, now: u64) -> usize {
        let Some(desk) = self.tasks.get_mut(task) else {
            return 0;
        };
        let mut read = 0;
        for list in desk.lists.values_mut() {
            let applies = match seen {
                Observation::Viewed(id) => list.spec.id == id && list.spec.dismiss == Dismiss::View,
                Observation::Typed => list.spec.dismiss == Dismiss::Type,
            };
            if !applies {
                continue;
            }
            for item in list.items.values_mut().filter(|item| item.is_unread(now)) {
                item.state = State::Read;
                read += 1;
            }
        }
        read
    }

    /// Go: makes the item its list's cursor and the list the newest in the task's history, and
    /// reads it unless the list's dismissal is by typing or manual. Returns the item, whose
    /// location the caller reveals, checks with [`reanchor`] and pushes onto the jumplist. It
    /// never sends or decides anything.
    pub fn go(&mut self, stop: &Stop) -> Option<&Item> {
        let now = self.tick();
        let desk = self.tasks.get_mut(&stop.task)?;
        let list = desk.lists.get_mut(&stop.list)?;
        let dismiss = list.spec.dismiss;
        let item = list.items.get_mut(&stop.key)?;
        if matches!(dismiss, Dismiss::View | Dismiss::Click) && item.state == State::Unread {
            item.state = State::Read;
        }
        item.touched = now;
        list.cursor = Some(stop.key.clone());
        list.touched = now;
        desk.touched = now;
        desk.remember(&stop.list);
        desk.lists.get(&stop.list)?.items.get(&stop.key)
    }

    /// Records what [`reanchor`] found: a moved line moves the item's range there, and a missing
    /// one marks it stale.
    pub fn relocate(&mut self, stop: &Stop, anchor: Anchor) -> bool {
        self.act(stop, |item, _| match anchor {
            Anchor::At(line) => {
                item.location.moved(line);
                item.stale = false;
            }
            Anchor::Stale => item.stale = true,
            Anchor::Unchecked => {}
        })
    }

    /// The list at the task's place in its history.
    pub fn current(&self, task: &str) -> Option<&List> {
        self.tasks.get(task)?.current()
    }

    /// ⌥⌘[: the task's previous list, with its own cursor. `None` at the oldest.
    pub fn older(&mut self, task: &str) -> Option<&List> {
        let desk = self.tasks.get_mut(task)?;
        desk.at = desk.at.checked_sub(1)?;
        desk.current()
    }

    /// ⌥⌘]: the task's next list, with its own cursor. `None` at the newest.
    pub fn newer(&mut self, task: &str) -> Option<&List> {
        let desk = self.tasks.get_mut(task)?;
        let at = desk.at + 1;
        if at >= desk.history.len() {
            return None;
        }
        desk.at = at;
        desk.current()
    }

    /// The shown item after or before a list's cursor in attention order, without wrapping. Pass
    /// it to [`Board::go`].
    pub fn neighbor(&self, task: &str, list: &str, forward: bool) -> Option<Stop> {
        let list = self.list(task, list)?;
        let rows = list.rows();
        let here = list
            .cursor
            .as_ref()
            .and_then(|key| list.items.get(key))
            .map(|item| place(list, item));
        let next = match here {
            None if forward => rows.first().copied(),
            None => rows.last().copied(),
            Some(here) if forward => rows.iter().copied().find(|i| place(list, i) > here),
            Some(here) => rows.iter().rev().copied().find(|i| place(list, i) < here),
        }?;
        Some(Stop::new(task, &list.spec.id, &next.key))
    }

    fn ordered(&self, only: Option<&str>, keep: impl Fn(&List, &Item) -> bool) -> Vec<Order<'_>> {
        let mut queue = Vec::new();
        for (task, desk) in &self.tasks {
            if only.is_some_and(|only| only != task.as_str()) {
                continue;
            }
            for list in desk.lists.values() {
                for item in list.items.values().filter(|item| keep(list, item)) {
                    queue.push(Order::of(task, list, item));
                }
            }
        }
        queue.sort_unstable();
        queue
    }

    fn order_of(&self, stop: &Stop) -> Option<Order<'_>> {
        let (task, desk) = self.tasks.get_key_value(&stop.task)?;
        let list = desk.lists.get(&stop.list)?;
        Some(Order::of(task, list, list.items.get(&stop.key)?))
    }

    /// F2 and ⇧F2: the next or previous open, unsnoozed item in scope after `from`, wrapping
    /// around. An item resolved since keeps its place, so stepping from it skips nothing else.
    pub fn step(
        &self,
        scope: &Scope,
        from: Option<&Stop>,
        forward: bool,
        now: u64,
    ) -> Option<Step> {
        let only = match scope {
            Scope::Task(id) => Some(id.as_str()),
            Scope::All | Scope::Highest => None,
        };
        let mut queue = self.ordered(only, |_, item| item.is_pending(now));
        if *scope == Scope::Highest {
            let top = queue.iter().map(|order| order.rank).min()?;
            queue.retain(|order| order.rank == top);
        }
        let last = queue.len().checked_sub(1)?;
        let index = match from.and_then(|stop| self.order_of(stop)) {
            None if forward => 0,
            None => last,
            Some(here) if forward => {
                let after = queue.partition_point(|order| *order <= here);
                if after > last { 0 } else { after }
            }
            Some(here) => queue
                .partition_point(|order| *order < here)
                .checked_sub(1)
                .unwrap_or(last),
        };
        let order = queue.get(index)?;
        let stop = order.stop();
        let item = self.item(&stop)?;
        Some(Step {
            at: index + 1,
            total: queue.len(),
            severity: item.severity,
            title: item.title.clone(),
            stop,
        })
    }

    /// ⇧⌘U: the first unread, unsnoozed item that its list does not keep silent, after `after`
    /// in attention order across all tasks, wrapping around. Reading it is [`Board::go`]'s job.
    pub fn next_unread(&self, after: Option<&Stop>, now: u64) -> Option<Stop> {
        let queue = self.ordered(None, |list, item| {
            item.is_unread(now) && !list.spec.is_silent(item.severity)
        });
        let here = after.and_then(|stop| self.order_of(stop));
        let next = here
            .and_then(|here| queue.iter().find(|order| **order > here))
            .or(queue.first())?;
        Some(next.stop())
    }

    /// A task's unread count and most urgent reason, for the sidebar.
    pub fn badge(&self, task: &str, now: u64) -> Badge {
        let queue = self.ordered(Some(task), |list, item| {
            item.is_unread(now) && !list.spec.is_silent(item.severity)
        });
        let Some(top) = queue.first().map(Order::stop) else {
            return Badge::default();
        };
        Badge {
            unread: queue.len(),
            reason: self.item(&top).map(Item::reason).unwrap_or_default(),
            top: Some(top),
        }
    }

    pub fn notes(&self, task: &str) -> &[Note] {
        self.tasks
            .get(task)
            .map_or(&[][..], |desk| desk.notes.as_slice())
    }

    /// `c` on a review hunk: adds an open note and mirrors it in the task's [`NOTES`] list.
    /// Returns its key. Review state is not touched. `None` for a new task that [`MAX_TASKS`]
    /// has no room for.
    pub fn add_note(&mut self, new: &NewNote) -> Option<String> {
        let Location::Path {
            path, start, end, ..
        } = Location::lines(&new.path, new.start, new.end)?
        else {
            return None;
        };
        if !is_id(&new.task) || !(new.patch.is_empty() || is_digest(&new.patch)) {
            return None;
        }
        let seq = self.tick();
        let (from, to, order) = (start.to_string(), end.to_string(), seq.to_string());
        let digest = evidence_digest(&["note", &new.task, &path, &from, &to, &order]);
        let note = Note {
            key: format!("n-{}", &digest[..12]),
            path,
            start,
            end,
            patch: new.patch.clone(),
            body: clean(new.body.trim(), MAX_NOTE_BYTES, true),
            quote: quote_lines(&new.quote),
            sent: false,
            seq,
            rev: 0,
        };
        let finding = note.finding(&new.task)?;
        let desk = self.desk(&new.task, seq)?;
        if desk.notes.iter().any(|old| old.key == note.key) {
            return None;
        }
        if desk.notes.len() >= MAX_NOTES {
            let sent = desk.notes.iter().position(|old| old.sent)?;
            desk.drop_note(sent);
        }
        if !desk.lists.contains_key(NOTES) {
            desk.ensure(ListSpec::notes(), seq);
        }
        let key = note.key.clone();
        desk.notes.push(note);
        if let Some(list) = desk.lists.get_mut(NOTES) {
            list.upsert(finding, seq, true, &BTreeSet::new(), None);
        }
        Some(key)
    }

    /// Replaces the body of an open note. A sent note stays as it was sent. A changed body
    /// raises the note's revision, so a block gathered before the edit no longer names it.
    pub fn edit_note(&mut self, task: &str, key: &str, body: &str) -> bool {
        let now = self.tick();
        let Some(desk) = self.tasks.get_mut(task) else {
            return false;
        };
        let Some(note) = desk.notes.iter_mut().find(|n| n.key == key && !n.sent) else {
            return false;
        };
        let body = clean(body.trim(), MAX_NOTE_BYTES, true);
        if body != note.body {
            note.body = body;
            note.rev = note.rev.saturating_add(1);
        }
        let Some(finding) = note.finding(task) else {
            return false;
        };
        if let Some(item) = desk
            .lists
            .get_mut(NOTES)
            .and_then(|list| list.items.get_mut(key))
        {
            item.refresh(finding, now);
        }
        true
    }

    pub fn remove_note(&mut self, task: &str, key: &str) -> bool {
        let Some(desk) = self.tasks.get_mut(task) else {
            return false;
        };
        let Some(at) = desk.notes.iter().position(|note| note.key == key) else {
            return false;
        };
        desk.drop_note(at);
        true
    }

    /// ⌘⇧↩: the task's open notes as one quoted block for the Tray, each `path:range` once, in
    /// path order. Each note appears by its [`Note::marker`]. Notes that would pass
    /// [`MAX_GATHER_BYTES`] wait for the next gather, even within one range, whose place and
    /// quote then head that gather's block again. Nothing changes until [`Board::notes_sent`].
    pub fn gather_notes(&self, task: &str) -> Option<Gathered> {
        let desk = self.tasks.get(task)?;
        let mut open: Vec<&Note> = desk.notes.iter().filter(|note| !note.sent).collect();
        open.sort_by(|a, b| {
            (&a.path, a.start, a.end, a.seq).cmp(&(&b.path, b.start, b.end, b.seq))
        });
        let mut gathered = Gathered {
            text: "Review notes".to_owned(),
            ..Gathered::default()
        };
        let same = |a: &&Note, b: &&Note| (&a.path, a.start, a.end) == (&b.path, b.start, b.end);
        for group in open.chunk_by(same) {
            let Some(first) = group.first() else {
                continue;
            };
            let label = first.label();
            let quote = group
                .iter()
                .find(|note| !note.quote.is_empty())
                .map_or(&[][..], |note| note.quote.as_slice());
            let quoted: usize = quote.iter().map(|line| 3 + line.len()).sum();
            // The block is "\n\n", a "[marker] " per note, the label, the quote, then the bodies.
            let mut size = 2 + label.len() + quoted;
            let mut batch: Vec<(&Note, String)> = Vec::new();
            for &note in group {
                let marker = note.marker();
                let body = if note.body.is_empty() {
                    0
                } else {
                    1 + note.body.len()
                };
                let cost = marker.len() + 3 + body;
                if gathered.text.len() + size + cost >= MAX_GATHER_BYTES {
                    gathered.omitted += 1;
                    continue;
                }
                size += cost;
                batch.push((note, marker));
            }
            if batch.is_empty() {
                continue;
            }
            let mut block = String::with_capacity(size);
            block.push_str("\n\n");
            for (_, marker) in &batch {
                block.push('[');
                block.push_str(marker);
                block.push_str("] ");
            }
            block.push_str(&label);
            for line in quote {
                block.push_str("\n> ");
                block.push_str(line);
            }
            for (note, _) in batch.iter().filter(|(note, _)| !note.body.is_empty()) {
                block.push('\n');
                block.push_str(&note.body);
            }
            debug_assert_eq!(block.len(), size);
            gathered.text.push_str(&block);
            gathered
                .keys
                .extend(batch.iter().map(|(note, _)| note.key.clone()));
        }
        if gathered.keys.is_empty() {
            return None;
        }
        gathered.text.push('\n');
        Some(gathered)
    }

    /// After a real send: marks sent each open note of the task whose current `[marker]` and
    /// body the sent text holds, and resolves its list item. Pass exactly what was sent,
    /// including Tray attachments. A cleared or unsent draft never reaches this, so its notes
    /// stay open. A block gathered before an edit names an older marker, so it marks nothing.
    pub fn notes_sent(&mut self, task: &str, sent: &str) -> usize {
        let now = self.tick();
        let Some(desk) = self.tasks.get_mut(task) else {
            return 0;
        };
        let mut done = Vec::new();
        for note in desk.notes.iter_mut().filter(|note| !note.sent) {
            let named = sent.contains(&format!("[{}]", note.marker()));
            if named && (note.body.is_empty() || sent.contains(note.body.as_str())) {
                note.sent = true;
                done.push(note.key.clone());
            }
        }
        if let Some(list) = desk.lists.get_mut(NOTES) {
            for key in &done {
                if let Some(item) = list.items.get_mut(key) {
                    item.resolved = true;
                    item.changed = false;
                    item.touched = now;
                }
            }
        }
        done.len()
    }
}

/// What the review page knows when a person adds a note.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NewNote {
    pub task: String,
    pub path: String,
    /// One-based new-side lines, or zero for the whole file.
    pub start: u32,
    pub end: u32,
    /// The verified patch digest, or empty.
    pub patch: String,
    pub body: String,
    /// The hunk lines as shown. Kept only in memory.
    pub quote: String,
}

/// A review note. Its body is durable. Its quote is file text and never stored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    /// `n-` and 12 hex digits. It is also the note's citation id in a draft.
    pub key: String,
    pub path: String,
    pub start: u32,
    pub end: u32,
    #[serde(default)]
    pub patch: String,
    pub body: String,
    #[serde(skip)]
    pub quote: Vec<String>,
    /// Set only once a real send contained the note.
    pub sent: bool,
    pub seq: u64,
    /// Rises with each change of the body, so a block gathered before an edit never marks the
    /// edited note sent.
    #[serde(default)]
    pub rev: u32,
}

impl Note {
    /// How a gathered block names the note: its key, and after an edit its revision too, such
    /// as `n-0123456789ab.2`. [`Board::notes_sent`] looks for it in brackets.
    pub fn marker(&self) -> String {
        if self.rev == 0 {
            self.key.clone()
        } else {
            format!("{}.{}", self.key, self.rev)
        }
    }

    pub fn location(&self) -> Location {
        Location::Path {
            path: self.path.clone(),
            start: self.start,
            end: self.end,
            column: 0,
        }
    }

    /// `path:start–end`
    pub fn label(&self) -> String {
        self.location().label()
    }

    /// The note as an Aside citation.
    pub fn citation(&self) -> Citation {
        Citation {
            id: self.key.clone(),
            label: self.label(),
            quote: self.quote.clone(),
        }
    }

    fn finding(&self, task: &str) -> Option<Finding> {
        let title = self
            .body
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("Review note");
        let mut finding = Finding::new(task, Source::Note, &self.key, title)?
            .with_severity(Severity::Note)
            .with_location(self.location())
            .with_evidence(&["note", &self.key]);
        if let Some(line) = self.new_side() {
            finding = finding.with_snippet(line);
        }
        Some(finding)
    }

    /// The first quoted line that exists on the new side, which is where the note's lines
    /// point, without its diff prefix. Removed lines, hunk headers and `\ No newline` markers
    /// are skipped, so a deletion alone gives nothing and Go jumps without checking.
    fn new_side(&self) -> Option<&str> {
        let line = self
            .quote
            .iter()
            .find(|line| !line.starts_with(['-', '\\']) && !line.starts_with("@@"))?;
        Some(line.strip_prefix(['+', ' ']).unwrap_or(line))
    }

    fn repair(mut self) -> Option<Self> {
        self.body = clean(&self.body, MAX_NOTE_BYTES, true);
        let key = self.key.strip_prefix("n-").unwrap_or_default();
        let lines = (self.start == 0 && self.end == 0) || (1..=self.end).contains(&self.start);
        let valid = key.len() == 12
            && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            && normalize_path(&self.path).as_deref() == Some(self.path.as_str())
            && lines
            && (self.patch.is_empty() || is_digest(&self.patch));
        valid.then_some(self)
    }
}

/// Open notes gathered into one block.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Gathered {
    /// The quoted block for the Tray or the draft.
    pub text: String,
    /// The notes it holds.
    pub keys: Vec<String>,
    /// Open notes left out at [`MAX_GATHER_BYTES`]. They stay open.
    pub omitted: usize,
}

/// A quoted source for a draft, such as a transcript entry, an item or a note.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Citation {
    /// `c-` and 10 hex digits, or a note's key.
    pub id: String,
    pub label: String,
    pub quote: Vec<String>,
}

impl Citation {
    /// `origin` names what is quoted within the task, such as a transcript entry id. The same task
    /// and origin always give the same id. Label and quote are untrusted and cleaned.
    pub fn new(task: &str, origin: &str, label: &str, quote: &str) -> Self {
        Self {
            id: format!("c-{}", &evidence_digest(&["cite", task, origin])[..10]),
            label: plain(label.trim(), MAX_TITLE_BYTES),
            quote: quote_lines(quote),
        }
    }

    /// An item as a citation: its reason and place, quoting its snippet. Its id comes from the
    /// task and key only. Prefer [`Citation::of_stop`], which tells apart two lists of a task
    /// that hold the same key.
    pub fn of_item(item: &Item) -> Self {
        let origin = format!("item:{}", item.key);
        Self::new(&item.task, &origin, &Self::item_label(item), &item.snippet)
    }

    /// The item at `stop` as a citation. Its id comes from the whole stop, so the same key in two
    /// lists gives two citations while the same stop twice gives one.
    pub fn of_stop(stop: &Stop, item: &Item) -> Self {
        let digest = evidence_digest(&["cite-stop", &stop.task, &stop.list, &stop.key]);
        Self {
            id: format!("c-{}", &digest[..10]),
            label: plain(Self::item_label(item).trim(), MAX_TITLE_BYTES),
            quote: quote_lines(&item.snippet),
        }
    }

    fn item_label(item: &Item) -> String {
        let place = item.location.label();
        if place.is_empty() {
            item.reason()
        } else {
            format!("{} · {place}", item.reason())
        }
    }

    fn render(&self, out: &mut String) {
        out.push('[');
        out.push_str(&self.id);
        out.push(']');
        if !self.label.is_empty() {
            out.push(' ');
            out.push_str(&self.label);
        }
        for line in &self.quote {
            out.push_str("\n> ");
            out.push_str(line);
        }
    }
}

/// Citations as one quoted block, each id once and in order, at most [`MAX_CITATIONS`].
pub fn quote_block(citations: &[Citation]) -> String {
    let mut seen = BTreeSet::new();
    let mut out = String::new();
    let first = citations.iter().filter(|c| seen.insert(c.id.as_str()));
    for citation in first.take(MAX_CITATIONS) {
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        citation.render(&mut out);
    }
    out
}

/// Aside: the text of a new local draft for a side question about selected entries. The quotes
/// come first and the question after them, so the caret goes at the end. Writing it touches
/// neither the running task nor its draft, and nothing is created until the person sends it.
pub fn aside_draft(citations: &[Citation], question: &str) -> String {
    let mut text = quote_block(citations);
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str(question.trim());
    text
}

/// A task, list or part id: ASCII letters, digits and `._:-`, starting with a letter or digit.
pub fn is_id(text: &str) -> bool {
    text.len() <= MAX_ID_BYTES
        && text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// An item key: 1 to [`MAX_KEY_BYTES`] bytes without controls or invisible characters.
pub fn is_key(text: &str) -> bool {
    !text.is_empty() && text.len() <= MAX_KEY_BYTES && !text.chars().any(hidden)
}

/// `text` when it is a usable key, else `h:` and a digest of it, so any natural key fits.
pub fn key_of(text: &str) -> String {
    if is_key(text) {
        text.to_owned()
    } else {
        format!("h:{}", &evidence_digest(&["key", text])[..32])
    }
}

/// Advances a logical clock that never goes back.
fn tick(clock: &mut u64) -> u64 {
    *clock = clock.saturating_add(1);
    *clock
}

fn is_digest(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 15)]));
    }
    out
}

/// Lowercase sha256 hex over length-prefixed parts, so `["ab", "c"]` and `["a", "bc"]` differ.
pub fn evidence_digest(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    hash.update(DOMAIN);
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    hex(&hash.finalize())
}

/// Hashes JSON as it is written and stops past a byte budget, without building the string.
struct Budget {
    hash: Sha256,
    left: usize,
}

impl std::io::Write for Budget {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.left = self
            .left
            .checked_sub(bytes.len())
            .ok_or_else(|| std::io::Error::other("evidence is too large"))?;
        self.hash.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The digest of a JSON value's compact form, or `None` past [`MAX_EVIDENCE_BYTES`].
pub fn json_digest(value: &Value) -> Option<String> {
    let mut budget = Budget {
        hash: Sha256::new(),
        left: MAX_EVIDENCE_BYTES,
    };
    budget.hash.update(DOMAIN);
    budget.hash.update(b"json\0");
    serde_json::to_writer(&mut budget, value).ok()?;
    Some(hex(&budget.hash.finalize()))
}

/// Characters that are controls, invisible or reorder the text around them.
fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{ad}'
                | '\u{61c}'
                | '\u{180e}'
                | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}'
                | '\u{2060}'..='\u{206f}'
                | '\u{feff}'
        )
}

/// Untrusted text within `max` bytes. Hidden characters are shown escaped and a Studio source
/// directive loses its bracket, so a quote can never add a source to a draft. With `lines`,
/// line breaks and tabs stay and `\r\n` becomes `\n`. Without, they become spaces.
fn clean(text: &str, max: usize, lines: bool) -> String {
    let mut out = String::new();
    for (at, c) in text.char_indices() {
        let before = out.len();
        match c {
            '\n' | '\t' if lines => out.push(c),
            '\r' if lines && text[at + 1..].starts_with('\n') => continue,
            '\t' | '\n' | '\r' => out.push(' '),
            '[' if text[at + 1..].starts_with("Source") => out.push('［'),
            c if hidden(c) => out.extend(c.escape_unicode()),
            c => out.push(c),
        }
        if out.len() > max {
            out.truncate(before);
            break;
        }
    }
    out
}

/// Untrusted text as one visible line within `max` bytes. Line breaks and tabs become spaces,
/// hidden characters are shown escaped and a Studio source directive loses its bracket.
pub fn plain(text: &str, max: usize) -> String {
    clean(text, max, false)
}

/// Untrusted text as at most [`MAX_QUOTE_LINES`] visible lines within [`MAX_QUOTE_BYTES`].
pub fn quote_lines(text: &str) -> Vec<String> {
    let mut left = MAX_QUOTE_BYTES;
    let mut lines = Vec::new();
    for line in text.split('\n').take(MAX_QUOTE_LINES) {
        if left == 0 {
            break;
        }
        let line = plain(line.strip_suffix('\r').unwrap_or(line), left.min(512));
        left -= line.len();
        lines.push(line);
    }
    while lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    lines
}

/// The form of a source line that items keep and [`reanchor`] compares: trimmed and plain.
pub fn snippet_of(line: &str) -> String {
    plain(line.trim(), MAX_SNIPPET_BYTES)
}

/// A repo-relative path in the form the approved reader takes: `/`-separated, without empty, `.`
/// or `..` parts, and without characters that [`studio_model::is_path`] refuses. `..` may not
/// climb above the root. An absolute path gives `None`.
pub fn normalize_path(path: &str) -> Option<String> {
    if path.is_empty() || path.len() > 4 * studio_model::MAX_PATH_BYTES || path.starts_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    let path = parts.join("/");
    is_path(&path).then_some(path)
}

/// `path` relative to `root` when it lies inside it, else [`normalize_path`] of `path`. Tools
/// often print absolute paths into the checkout.
pub fn relative_path(path: &str, root: &str) -> Option<String> {
    let root = root.trim_end_matches('/');
    match path
        .strip_prefix(root)
        .and_then(|rest| rest.strip_prefix('/'))
    {
        Some(inside) if !root.is_empty() => normalize_path(inside),
        _ => normalize_path(path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const T: &str = "t1";

    fn board(specs: &[ListSpec]) -> Board {
        let mut board = Board::default();
        for spec in specs {
            assert!(board.ensure(T, spec.clone()));
        }
        board
    }

    fn stop(list: &str, key: &str) -> Stop {
        Stop::new(T, list, key)
    }

    fn capture(key: &str, evidence: &str) -> Finding {
        Finding::new(T, Source::Capture, key, key)
            .unwrap()
            .with_severity(Severity::Failure)
            .with_evidence(&[evidence])
    }

    fn restart(board: &Board) -> Board {
        let text = serde_json::to_string(&board.to_value()).unwrap();
        Board::restore(&serde_json::from_str(&text).unwrap())
    }

    /// The documented task row of `protocol/TASKS.md`.
    fn task() -> Task {
        let doc = include_str!("../../../../protocol/TASKS.md");
        let row = doc
            .split_once("```row\n")
            .and_then(|(_, rest)| rest.lines().next())
            .unwrap();
        serde_json::from_str(row).unwrap()
    }

    #[test]
    fn codex_republish_counts_once_ack_survives_restart_and_new_evidence_reopens_once() {
        let mut b = board(&[ListSpec::new("ci", "CI").unwrap()]);
        for _ in 0..3 {
            b.publish("ci", capture("test_login", "assert 1 == 2"));
        }
        let list = b.list(T, "ci").unwrap();
        assert_eq!((list.items.len(), list.unread(0)), (1, 1));
        assert_eq!(list.items["test_login"].count, 3);

        assert!(b.ack(&stop("ci", "test_login")));
        let mut b = restart(&b);
        assert!(!b.list(T, "ci").unwrap().items["test_login"].live);
        let again = b.publish("ci", capture("test_login", "assert 1 == 2"));
        assert_eq!(again, Outcome::Repeated);
        assert_eq!(b.list(T, "ci").unwrap().unread(0), 0);

        let changed = b.publish("ci", capture("test_login", "assert 1 == 3"));
        assert_eq!(changed, Outcome::Changed);
        let list = b.list(T, "ci").unwrap();
        let reopened = list.items.values().filter(|i| i.changed && i.is_unread(0));
        assert_eq!((reopened.count(), list.unread(0)), (1, 1));
        assert_eq!(list.items["test_login"].count, 1);
    }

    #[test]
    fn dedupe_is_idempotent_over_a_pseudorandom_stream() {
        let mut b = board(&[ListSpec::new("p", "P").unwrap()]);
        let mut seed = 0x2545_f491_u64;
        let mut last: BTreeMap<String, (String, u32)> = BTreeMap::new();
        for _ in 0..600 {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let key = format!("k{}", (seed >> 33) % 17);
            let evidence = format!("e{}", (seed >> 50) % 3);
            let outcome = b.publish("p", capture(&key, &evidence));
            let entry = last.entry(key).or_default();
            if entry.0 == evidence {
                entry.1 += 1;
                assert_eq!(outcome, Outcome::Repeated);
            } else {
                assert!(matches!(outcome, Outcome::New | Outcome::Changed));
                *entry = (evidence, 1);
            }
        }
        let list = b.list(T, "p").unwrap();
        assert_eq!(list.items.len(), last.len());
        for (key, (evidence, count)) in &last {
            let item = &list.items[key];
            assert_eq!(item.digest, evidence_digest(&[evidence]));
            assert_eq!(item.count, *count);
        }

        let batch: Vec<Finding> = last.iter().map(|(k, (e, _))| capture(k, e)).collect();
        let snapshot = |b: &Board| {
            let items = b.list(T, "p").unwrap().items.values();
            items
                .map(|i| (i.state, i.count, i.resolved, i.digest.clone()))
                .collect::<Vec<_>>()
        };
        let before = snapshot(&b);
        let first = b.sync(T, "p", Source::Capture, batch.clone());
        let second = b.sync(T, "p", Source::Capture, batch);
        assert_eq!((first.repeated, second.repeated), (last.len(), last.len()));
        assert_eq!(second.new + second.changed + second.resolved, 0);
        assert_eq!(snapshot(&b), before);
    }

    #[test]
    fn cmux_silent_completion_raises_no_badge_and_the_unread_jump_follows_priority() {
        let mut spec = ListSpec::attention();
        spec.silent = vec![Severity::Completion];
        let mut b = board(&[spec]);
        let report = |key: &str, severity| {
            Finding::new(T, Source::Attention, key, "Deploy")
                .unwrap()
                .with_severity(severity)
        };
        let all = vec![
            report("completion", Severity::Completion),
            report("failure", Severity::Failure),
            report("decision", Severity::Decision),
        ];
        assert_eq!(b.sync(T, ATTENTION, Source::Attention, all.clone()).new, 3);
        let badge = b.badge(T, 0);
        assert_eq!(
            (badge.unread, badge.reason.as_str()),
            (2, "Approval · Deploy")
        );

        let first = b.next_unread(None, 0).unwrap();
        assert_eq!(first.key, "decision");
        assert!(b.go(&first).is_some());
        assert_eq!(b.next_unread(Some(&first), 0).unwrap().key, "failure");
        assert_eq!(b.item(&first).unwrap().digest, all[2].digest);

        // ⌥⌘U defers the approval behind the failure, and a snooze hides the failure for a while.
        assert!(b.reopen(&first) && b.defer(&first));
        assert_eq!(b.next_unread(None, 0).unwrap().key, "failure");
        assert!(b.snooze(&stop(ATTENTION, "failure"), 100));
        assert_eq!(b.next_unread(None, 50).unwrap().key, "decision");
        let mut b = restart(&b);
        assert_eq!(b.next_unread(None, 100).unwrap().key, "failure");

        // Reopening undoes the defer, so the approval leads the jump, F2 and the badge again.
        assert!(b.reopen(&first));
        let leads = |b: &Board| {
            let item = b.item(&first).unwrap();
            assert_eq!(item.deferred, 0);
            assert_eq!(b.next_unread(None, 100).unwrap().key, "decision");
            assert_eq!(b.step(&Scope::All, None, true, 100).unwrap().stop, first);
            assert!(b.badge(T, 100).reason.starts_with("Approval"));
        };
        leads(&b);
        let mut b = restart(&b);
        leads(&b);

        // Resolving the approval removes it.
        let tally = b.sync(T, ATTENTION, Source::Attention, all[..2].to_vec());
        assert_eq!(tally.resolved, 1);
        let rows = b.list(T, ATTENTION).unwrap().rows();
        assert!(rows.iter().all(|item| item.key != "decision"));
        assert_eq!(b.badge(T, 100).unread, 1);
    }

    #[test]
    fn task_attention_ranks_decisions_failures_and_errors_and_drops_superseded_decisions() {
        let mut task = task();
        let mut b = board(&[ListSpec::attention()]);
        let found = attention(&task);
        let keys: Vec<&str> = found.iter().map(|f| f.key.as_str()).collect();
        assert_eq!(keys, ["decision"]);
        assert_eq!(found[0].title, "Make project slugs unique");
        b.sync(T, ATTENTION, Source::Attention, found.clone());

        task.revision = 2;
        task.decision.as_mut().unwrap().id = "d2".into();
        let newer = b.sync(T, ATTENTION, Source::Attention, attention(&task));
        assert_eq!(newer.changed, 1);
        assert_eq!(b.publish(ATTENTION, found[0].clone()), Outcome::Stale);

        task.phase = Phase::Failed;
        task.proofs[0].verdict = Some(Verdict::Failed);
        let failed: Vec<(String, Severity)> = attention(&task)
            .into_iter()
            .map(|f| (f.key, f.severity))
            .collect();
        let expected = [
            ("failure".to_owned(), Severity::Failure),
            ("proof:unit".to_owned(), Severity::Error),
        ];
        assert_eq!(failed, expected);
        let tally = b.sync(T, ATTENTION, Source::Attention, attention(&task));
        assert_eq!((tally.new, tally.resolved), (2, 1));

        task.phase = Phase::Review;
        task.proofs[0].verdict = Some(Verdict::Passed);
        let done: Vec<String> = attention(&task).into_iter().map(|f| f.key).collect();
        assert_eq!(done, ["completion"]);
    }

    #[test]
    fn intellij_traversal_visits_each_open_item_once_in_priority_order_and_skips_resolved() {
        let mut b = board(&[
            ListSpec::attention(),
            ListSpec::new("captures", "Captures").unwrap(),
        ]);
        b.publish("captures", capture("build", "error[E0308]"));
        let decision = Finding::new(T, Source::Attention, "decision", "Deploy").unwrap();
        b.publish(ATTENTION, decision.with_severity(Severity::Decision));
        let note = NewNote {
            task: T.into(),
            path: "src/lib.rs".into(),
            start: 3,
            end: 4,
            body: "Rename this".into(),
            ..NewNote::default()
        };
        let note = b.add_note(&note).unwrap();

        let mut visited = Vec::new();
        let mut at: Option<Stop> = None;
        for _ in 0..3 {
            let step = b.step(&Scope::All, at.as_ref(), true, 0).unwrap();
            visited.push(step.stop.key.clone());
            at = Some(step.stop);
        }
        assert_eq!(visited, ["decision", "build", note.as_str()]);
        let wrapped = b.step(&Scope::All, at.as_ref(), true, 0).unwrap();
        assert_eq!(wrapped.counter(), "1/3 · Approval · Deploy");

        assert!(b.resolve(&stop("captures", "build")));
        let back = b.step(&Scope::All, at.as_ref(), false, 0).unwrap();
        assert_eq!(
            (back.stop.key.as_str(), back.at, back.total),
            ("decision", 1, 2)
        );
        assert_eq!(b.step(&Scope::Highest, None, true, 0).unwrap().total, 1);
        assert!(b.step(&Scope::Task("t2".into()), None, true, 0).is_none());
        assert_eq!(
            b.step(&Scope::Task(T.into()), None, false, 0)
                .unwrap()
                .stop
                .key,
            note
        );
    }

    #[test]
    fn neovim_list_history_restores_each_lists_own_cursor_and_keeps_ten() {
        let mut b = Board::default();
        for id in ["a", "b"] {
            assert!(b.ensure(T, ListSpec::new(id, id).unwrap()));
            for n in 1..=3 {
                let key = format!("{id}{n}");
                b.publish(id, Finding::new(T, Source::Capture, &key, "x").unwrap());
            }
        }
        assert!(b.go(&stop("a", "a3")).is_some());
        assert!(b.go(&stop("b", "b2")).is_some());
        let older = b.older(T).unwrap();
        assert_eq!(
            (older.spec.id.as_str(), older.cursor.as_deref()),
            ("a", Some("a3"))
        );
        assert!(b.older(T).is_none());
        assert_eq!(b.newer(T).unwrap().cursor.as_deref(), Some("b2"));
        assert!(b.newer(T).is_none());
        assert_eq!(b.neighbor(T, "b", true).unwrap().key, "b3");
        assert_eq!(b.neighbor(T, "b", false).unwrap().key, "b1");
        assert_eq!(restart(&b).current(T).unwrap().spec.id, "b");

        for n in 0..10 {
            let id = format!("l{n}");
            assert!(b.ensure(T, ListSpec::new(&id, "L").unwrap()));
            b.publish(&id, Finding::new(T, Source::Capture, "k", "x").unwrap());
            assert!(b.go(&stop(&id, "k")).is_some());
        }
        let desk = &b.tasks[T];
        assert_eq!(desk.history.len(), HISTORY);
        assert_eq!((desk.history[0].as_str(), desk.at), ("l0", HISTORY - 1));
        assert_eq!(desk.lists.len(), MAX_LISTS);
    }

    #[test]
    fn neovim_go_reanchors_a_moved_line_and_marks_a_deleted_one_stale() {
        let mut b = board(&[ListSpec::new("c", "C").unwrap()]);
        let place = Location::lines("src/a.rs", 3, 3).unwrap();
        let finding = Finding::new(T, Source::Capture, "k", "boom")
            .unwrap()
            .with_location(place)
            .with_snippet("    let x = parse(input);");
        b.publish("c", finding);
        let here = stop("c", "k");
        let item = b.go(&here).unwrap().clone();

        let moved = [
            "fn a() {",
            "// one",
            "// two",
            "",
            "\tlet x = parse(input);",
            "}",
        ];
        assert_eq!(reanchor(&item, &moved), Anchor::At(5));
        assert!(b.relocate(&here, Anchor::At(5)));
        assert_eq!(b.item(&here).unwrap().location.label(), "src/a.rs:5");

        assert_eq!(reanchor(&item, &["fn a() {", "}"]), Anchor::Stale);
        let mut far = vec!["x"; 60];
        far.push("let x = parse(input);");
        assert_eq!(reanchor(&item, &far), Anchor::Stale);
        assert!(b.relocate(&here, Anchor::Stale) && b.item(&here).unwrap().stale);
        assert!(!restart(&b).item(&here).unwrap().stale);
    }

    #[test]
    fn dismissal_reads_on_view_go_or_typing_and_manual_waits_for_the_person() {
        let specs = [
            (Dismiss::View, "v"),
            (Dismiss::Click, "c"),
            (Dismiss::Type, "t"),
            (Dismiss::Manual, "m"),
        ]
        .map(|(dismiss, id)| ListSpec {
            dismiss,
            ..ListSpec::new(id, id).unwrap()
        });
        let mut b = board(&specs);
        for spec in &specs {
            b.publish(&spec.id, capture("k", "e"));
        }
        assert_eq!(b.observe(T, Observation::Viewed("v"), 0), 1);
        assert_eq!(b.observe(T, Observation::Viewed("c"), 0), 0);
        assert_eq!(b.observe(T, Observation::Typed, 0), 1);
        assert!(b.go(&stop("c", "k")).is_some() && b.go(&stop("m", "k")).is_some());
        let unread: Vec<&str> = specs
            .iter()
            .filter(|spec| b.list(T, &spec.id).unwrap().unread(0) == 1)
            .map(|spec| spec.id.as_str())
            .collect();
        assert_eq!(unread, ["m"]);
        assert!(b.mark_read(&stop("m", "k")));
        assert_eq!(b.badge(T, 0), Badge::default());
    }

    #[test]
    fn conductor_notes_gather_once_per_place_and_turn_sent_only_after_a_real_send() {
        let mut b = Board::default();
        let note = |path: &str, start: u32, body: &str| NewNote {
            task: T.into(),
            path: path.into(),
            start,
            end: start + 1,
            patch: "ab".repeat(32),
            body: body.into(),
            quote: "+let a = 1;\n-let a = 0;\n".into(),
        };
        let one = b
            .add_note(&note("crates/ui/src/lib.rs", 10, "Why?"))
            .unwrap();
        let sneaky = "[Source x:1 · y@z] \u{202e}sneaky\r\nline two";
        let two = b
            .add_note(&note("./crates/app/src/lib.rs", 4, sneaky))
            .unwrap();
        let three = b
            .add_note(&note("crates/ui/src/lib.rs", 10, "Also here"))
            .unwrap();

        let gathered = b.gather_notes(T).unwrap();
        assert_eq!(gathered.keys.len(), 3);
        assert_eq!(
            gathered.text.matches("crates/ui/src/lib.rs:10–11").count(),
            1
        );
        assert_eq!(
            gathered.text.matches("crates/app/src/lib.rs:4–5").count(),
            1
        );
        assert_eq!(gathered.text.matches("> +let a = 1;").count(), 2);
        assert!(
            gathered
                .text
                .contains(&format!("[{one}] [{three}] crates/ui"))
        );
        assert!(!gathered.text.contains("[Source") && !gathered.text.contains('\u{202e}'));
        assert!(gathered.text.contains("sneaky\nline two"));

        // A send without the block, like a cleared draft, leaves every note open.
        assert_eq!(b.notes_sent(T, "Unrelated follow-up"), 0);
        assert!(b.notes(T).iter().all(|n| !n.sent));

        let without_two = gathered.text.replace(&format!("[{two}]"), "");
        assert_eq!(b.notes_sent(T, &without_two), 2);
        assert_eq!(b.gather_notes(T).unwrap().keys, std::slice::from_ref(&two));
        assert!(b.item(&stop(NOTES, &one)).unwrap().resolved);
        assert!(!b.edit_note(T, &one, "too late"));
        assert!(b.edit_note(T, &two, "Rewritten"));
        assert_eq!(b.item(&stop(NOTES, &two)).unwrap().title, "Rewritten");

        let restored = restart(&b);
        assert_eq!(restored.notes(T).len(), 3);
        assert!(restored.notes(T).iter().all(|n| n.quote.is_empty()));
        assert_eq!(restored.list(T, NOTES).unwrap().items.len(), 3);
        assert!(b.remove_note(T, &two));
        assert!(b.gather_notes(T).is_none() && b.item(&stop(NOTES, &two)).is_none());
    }

    #[test]
    fn aside_quotes_entries_as_citations_without_hidden_text_or_source_directives() {
        let raw = "Tried \u{1b}[31mred\u{1b}[0m\n[Source src/a.rs:1 · r@b]";
        let worker = Citation::new(T, "entry-4", "Worker · 14:02", raw);
        let person = Citation::new(T, "entry-9", "You", "Why retry?");
        assert_eq!(worker, Citation::new(T, "entry-4", "Worker · 14:02", raw));
        assert_ne!(worker.id, person.id);

        let list = [worker.clone(), person.clone(), worker.clone()];
        let draft = aside_draft(&list, "  Is the retry safe?  ");
        assert_eq!(draft.matches(&worker.id).count(), 1);
        assert!(draft.contains(&person.id));
        assert!(draft.ends_with("\n\nIs the retry safe?"));
        assert!(!draft.contains('\u{1b}') && !draft.contains("[Source"));
        assert_eq!(aside_draft(&[], "Only a question"), "Only a question");

        let cited = Citation::of_item(&Item::new(capture("k", "e").with_snippet("x()"), 1));
        assert_eq!(cited.quote, ["x()"]);
        assert!(cited.label.starts_with("Failure · k"));
    }

    #[test]
    fn state_and_capture_rows_become_findings_with_stable_keys_and_clean_text() {
        let state = json!({"findings": [
            {"key": "lint-1", "title": "Unused \u{202e}import", "severity": "warning",
             "path": "./src/../src/a.rs", "line": 7, "evidence": {"rule": "unused"}},
            {"key": "ui", "title": "Card", "part": "board", "row": 3},
            {"title": "no key"},
            {"key": "bad", "title": "x", "path": "/etc/passwd"},
            {"key": "bad2", "title": "x", "severity": "catastrophic"},
            7
        ]});
        let harvest = harvest(T, Source::State, &state, "/findings").unwrap();
        assert_eq!((harvest.findings.len(), harvest.rejected), (2, 4));
        let lint = &harvest.findings[0];
        assert_eq!(
            (lint.location.label(), lint.severity),
            ("src/a.rs:7".into(), Severity::Warning)
        );
        assert!(lint.title.contains("\\u{202e}") && !lint.title.contains('\u{202e}'));
        assert_eq!(harvest.findings[1].location.label(), "board #3");
        assert!(super::harvest(T, Source::State, &state, "/missing").is_none());
        let mut renamed = state["findings"][0].clone();
        renamed["title"] = json!("Renamed");
        let renamed = Finding::from_value(T, Source::State, &renamed).unwrap();
        assert_eq!(renamed.digest, lint.digest);

        let fields = [
            ("path", "/repo/src/b.rs"),
            ("line", "12"),
            ("col", "5"),
            ("message", "expected `u32`"),
        ];
        let row = Finding::from_fields(T, Source::Capture, "/repo/", &fields).unwrap();
        assert_eq!(
            (row.key.as_str(), row.severity),
            ("src/b.rs:12:5", Severity::Error)
        );
        let named = [
            ("name", "auth::login"),
            ("message", "FAIL"),
            ("level", "warn"),
        ];
        let named = Finding::from_fields(T, Source::Capture, "", &named).unwrap();
        assert_eq!(
            (named.key.as_str(), named.title.as_str()),
            ("auth::login", "FAIL")
        );
        assert_eq!(named.severity, Severity::Warning);
        let outside = [("path", "../outside.rs")];
        assert!(Finding::from_fields(T, Source::Capture, "", &outside).is_none());
        assert!(Finding::from_fields(T, Source::Capture, "", &[]).is_none());
        assert_eq!(key_of(&"k".repeat(MAX_KEY_BYTES + 1)).len(), 34);
        assert_eq!(normalize_path("a//./b/../c"), Some("a/c".into()));
        assert_eq!(relative_path("/elsewhere/x.rs", "/repo"), None);
    }

    #[test]
    fn a_full_list_evicts_closed_items_before_the_oldest_open_one() {
        let mut b = board(&[ListSpec::new("big", "Big").unwrap()]);
        for n in 0..MAX_ITEMS {
            b.publish("big", capture(&format!("k{n}"), "e"));
        }
        assert!(b.ack(&stop("big", "k999")));
        assert_eq!(b.publish("big", capture("new1", "e")), Outcome::New);
        let items = &b.list(T, "big").unwrap().items;
        assert_eq!(items.len(), MAX_ITEMS);
        assert!(!items.contains_key("k999") && items.contains_key("k0"));
        b.publish("big", capture("new2", "e"));
        assert!(!b.list(T, "big").unwrap().items.contains_key("k0"));
    }

    #[test]
    fn restore_drops_malformed_entries_and_holds_every_bound() {
        let mut b = board(&[ListSpec::new("c", "C").unwrap()]);
        b.publish("c", capture("ok", "1"));
        let mut value = b.to_value();
        let mut forged = value["tasks"][T]["lists"]["c"]["items"]["ok"].clone();
        forged["key"] = json!("other");
        value["tasks"][T]["lists"]["c"]["items"]["evil"] = forged;
        value["tasks"][T]["lists"]["c"]["items"]["bad"] = json!({"key": "bad", "state": "??"});
        value["tasks"][T]["lists"]["x"] = json!({"spec": {"id": "y", "title": "Y"}});
        value["tasks"][T]["history"] = json!(["c", "missing", "c"]);
        value["tasks"][T]["at"] = json!(99);
        value["tasks"][T]["notes"] = json!([{"key": "n-zz", "path": "a", "start": 0,
            "end": 0, "body": "b", "sent": false, "seq": 1}]);
        value["tasks"]["../x"] = json!({});
        value["clock"] = json!(0);

        let restored = Board::restore(&value);
        assert_eq!(restored.tasks.len(), 1);
        let desk = &restored.tasks[T];
        assert_eq!(desk.lists.keys().collect::<Vec<_>>(), ["c"]);
        assert_eq!(desk.lists["c"].items.keys().collect::<Vec<_>>(), ["ok"]);
        assert_eq!(
            (desk.history.as_slice(), desk.at),
            (&["c".to_owned()][..], 0)
        );
        assert!(desk.notes.is_empty());
        assert_eq!(restored.clock, b.clock);
        assert_eq!(Board::restore(&json!("garbage")), Board::default());
    }

    fn attention_at(key: &str, severity: Severity, generation: u64) -> Finding {
        Finding::new(T, Source::Attention, key, "Deploy")
            .unwrap()
            .with_severity(severity)
            .with_evidence(&[key])
            .with_generation(generation)
    }

    fn shown(b: &Board, list: &str) -> Vec<String> {
        let rows = b.list(T, list).unwrap().rows();
        rows.iter().map(|item| item.key.clone()).collect()
    }

    #[test]
    fn late_attention_snapshots_change_nothing_even_when_empty_or_after_restart() {
        let mut b = board(&[ListSpec::attention()]);
        let sync =
            |b: &mut Board, found: Vec<Finding>| b.sync(T, ATTENTION, Source::Attention, found);
        sync(
            &mut b,
            vec![attention_at("decision", Severity::Decision, 1)],
        );
        let rev2 = vec![
            attention_at("failure", Severity::Failure, 2),
            attention_at("proof:unit", Severity::Error, 2),
        ];
        assert_eq!(sync(&mut b, rev2.clone()).resolved, 1);

        // A revision 1 report that arrives late neither reopens the decision nor resolves the
        // failure and the proof, whether it comes as a snapshot or as one publish.
        let late = sync(
            &mut b,
            vec![attention_at("decision", Severity::Decision, 1)],
        );
        assert_eq!(
            late,
            Tally {
                stale: 1,
                ..Tally::default()
            }
        );
        assert_eq!(shown(&b, ATTENTION), ["failure", "proof:unit"]);
        let decision = attention_at("decision", Severity::Decision, 1);
        assert_eq!(b.publish(ATTENTION, decision), Outcome::Stale);

        // An empty snapshot says its revision through sync_with, and a late one is refused too.
        let at = |generation| Sweep {
            generation: Some(generation),
            ..Sweep::default()
        };
        let empty = b.sync_with(T, ATTENTION, Source::Attention, Vec::new(), &at(1));
        assert_eq!(empty, Tally::default());
        assert_eq!(shown(&b, ATTENTION), ["failure", "proof:unit"]);

        let mut b = restart(&b);
        assert_eq!(
            b.list(T, ATTENTION).unwrap().generation(Source::Attention),
            2
        );
        let late = vec![attention_at("failure", Severity::Failure, 1)];
        assert_eq!(
            sync(&mut b, late).stale,
            1,
            "the revision survives a restart"
        );

        // A current empty snapshot resolves everything, and revision 2 cannot bring it back.
        let done = b.sync_with(T, ATTENTION, Source::Attention, Vec::new(), &at(3));
        assert_eq!(done.resolved, 2);
        assert!(shown(&b, ATTENTION).is_empty());
        assert_eq!(b.publish(ATTENTION, rev2[0].clone()), Outcome::Stale);
        assert_eq!(b.badge(T, 0), Badge::default());
    }

    #[test]
    fn a_late_failure_snapshot_cannot_hide_a_newer_approval() {
        let mut b = board(&[ListSpec::attention()]);
        let newer = vec![attention_at("decision", Severity::Decision, 2)];
        assert_eq!(b.sync(T, ATTENTION, Source::Attention, newer).new, 1);
        let older = vec![attention_at("failure", Severity::Failure, 1)];
        let tally = b.sync(T, ATTENTION, Source::Attention, older);
        assert_eq!((tally.stale, tally.new, tally.resolved), (1, 0, 0));
        assert_eq!(shown(&b, ATTENTION), ["decision"]);
        assert_eq!(b.badge(T, 0).reason, "Approval · Deploy");
    }

    #[test]
    fn a_sweep_can_leave_other_owners_and_a_partial_refresh_unresolved() {
        let mut b = board(&[ListSpec::new("c", "C").unwrap()]);
        let batch = vec![capture("one/a", "e"), capture("two/b", "e")];
        b.sync(T, "c", Source::Capture, batch);
        let owns = |key: &str| key.starts_with("one/");
        let only_one = Sweep {
            owns: Some(&owns),
            ..Sweep::default()
        };
        let tally = b.sync_with(T, "c", Source::Capture, Vec::new(), &only_one);
        assert_eq!(tally.resolved, 1);
        assert_eq!(shown(&b, "c"), ["two/b"], "another capture's row stays");
        let partial = Sweep {
            partial: true,
            ..Sweep::default()
        };
        assert_eq!(
            b.sync_with(T, "c", Source::Capture, Vec::new(), &partial)
                .resolved,
            0
        );
        assert_eq!(shown(&b, "c"), ["two/b"], "a capped scan resolves nothing");
    }

    #[test]
    fn a_full_refresh_keeps_the_state_of_every_item_it_reports_in_any_order() {
        for new_first in [true, false] {
            let mut b = board(&[ListSpec::new("big", "Big").unwrap()]);
            let all = (0..MAX_ITEMS)
                .map(|n| capture(&format!("k{n}"), "e"))
                .collect();
            assert_eq!(b.sync(T, "big", Source::Capture, all).new, MAX_ITEMS);
            assert!(b.ack(&stop("big", "k0")));
            assert!(b.snooze(&stop("big", "k1"), 500));
            assert_eq!(b.publish("big", capture("k2", "e")), Outcome::Repeated);

            let mut next: Vec<Finding> = (0..MAX_ITEMS - 1)
                .map(|n| capture(&format!("k{n}"), "e"))
                .collect();
            if new_first {
                next.insert(0, capture("new", "e"));
            } else {
                next.push(capture("new", "e"));
            }
            let tally = b.sync(T, "big", Source::Capture, next);
            assert_eq!(
                (tally.new, tally.repeated, tally.resolved),
                (1, MAX_ITEMS - 1, 1)
            );
            let items = &b.list(T, "big").unwrap().items;
            assert_eq!(items.len(), MAX_ITEMS);
            assert!(
                !items.contains_key("k999"),
                "the row the refresh left out makes room"
            );
            assert!(items.contains_key("new"));
            assert_eq!(items["k0"].state, State::Acked, "new_first: {new_first}");
            assert_eq!(items["k1"].snoozed_until, Some(500));
            assert_eq!(items["k2"].count, 2);
        }
    }

    #[test]
    fn churning_keys_keep_only_the_newest_resolved_items() {
        let mut b = board(&[ListSpec::new("c", "C").unwrap()]);
        for round in 0..3 {
            let batch = (0..150)
                .map(|n| capture(&format!("r{round}:{n}"), "e"))
                .collect();
            b.sync(T, "c", Source::Capture, batch);
        }
        let list = b.list(T, "c").unwrap();
        let resolved = list.items.values().filter(|item| item.resolved).count();
        assert_eq!(
            (list.items.len(), resolved),
            (150 + MAX_RESOLVED, MAX_RESOLVED)
        );
        assert!(
            (0..150).all(|n| list.items[&format!("r1:{n}")].resolved),
            "the newest stay"
        );

        let mut b = board(&[ListSpec::new("c", "C").unwrap()]);
        for n in 0..MAX_RESOLVED + 50 {
            let key = format!("p{n}");
            b.publish("c", capture(&key, "e"));
            assert!(b.resolve(&stop("c", &key)));
        }
        let resolved = |b: &Board| b.list(T, "c").unwrap().items.len();
        assert_eq!(resolved(&b), MAX_RESOLVED);
        assert!(
            b.item(&stop("c", &format!("p{}", MAX_RESOLVED + 49)))
                .is_some()
        );
        assert!(b.item(&stop("c", "p0")).is_none(), "the oldest goes first");
        assert_eq!(resolved(&restart(&b)), MAX_RESOLVED);
    }

    #[test]
    fn a_draft_gathered_before_an_edit_never_marks_the_edited_note_sent() {
        let mut b = Board::default();
        let note = NewNote {
            task: T.into(),
            path: "src/a.rs".into(),
            start: 3,
            end: 3,
            body: "First".into(),
            ..NewNote::default()
        };
        let key = b.add_note(&note).unwrap();
        let stale = b.gather_notes(T).unwrap().text;
        assert!(stale.contains(&format!("[{key}] src/a.rs:3")), "{stale}");
        assert!(b.edit_note(T, &key, "Second thoughts"));
        assert_eq!(b.notes(T)[0].marker(), format!("{key}.1"));
        assert_eq!(
            b.notes_sent(T, &stale),
            0,
            "the stale block holds revision 0"
        );

        let unrelated = [
            format!("see {key}.1 and Second thoughts"),
            format!("[{key}.10] Second thoughts"),
            format!("[{key}.1] something else"),
        ];
        for text in &unrelated {
            assert_eq!(b.notes_sent(T, text), 0, "{text}");
        }

        // Saving the same words keeps the revision, so the current block still counts.
        assert!(b.edit_note(T, &key, "  Second thoughts \n"));
        assert_eq!(b.notes(T)[0].rev, 1);
        let current = b.gather_notes(T).unwrap();
        assert!(current.text.contains(&format!("[{key}.1] src/a.rs:3")));
        assert_eq!(b.notes_sent(T, &current.text), 1);
        assert!(b.notes(T)[0].sent && b.item(&stop(NOTES, &key)).unwrap().resolved);
        assert_eq!(restart(&b).notes(T)[0].rev, 1);
    }

    #[test]
    fn notes_on_one_range_past_the_gather_limit_drain_over_successive_sends() {
        let mut b = Board::default();
        let mut keys = BTreeSet::new();
        for n in 0..4 {
            let note = NewNote {
                task: T.into(),
                path: "src/a.rs".into(),
                start: 7,
                end: 9,
                quote: "+let a = 1;".into(),
                body: format!("{n}{}", "x".repeat(MAX_NOTE_BYTES - 1)),
                ..NewNote::default()
            };
            keys.insert(b.add_note(&note).unwrap());
        }
        let mut drained = BTreeSet::new();
        let mut gathers = 0;
        while let Some(gathered) = b.gather_notes(T) {
            gathers += 1;
            assert!(gathers <= 4, "every gather drains at least one note");
            assert!(gathered.text.len() <= MAX_GATHER_BYTES);
            assert_eq!(gathered.text.matches("src/a.rs:7–9").count(), 1);
            assert_eq!(
                gathered.text.matches("> +let a = 1;").count(),
                1,
                "the quote heads each block"
            );
            assert_eq!(
                gathered.keys.len() + gathered.omitted,
                keys.len() - drained.len()
            );
            assert_eq!(b.notes_sent(T, &gathered.text), gathered.keys.len());
            drained.extend(gathered.keys);
        }
        assert_eq!((gathers, drained), (2, keys));
    }

    #[test]
    fn notes_on_replacement_and_deletion_hunks_anchor_to_the_new_side() {
        let mut b = Board::default();
        let mut add = |start: u32, quote: &str| {
            let note = NewNote {
                task: T.into(),
                path: "src/a.rs".into(),
                start,
                end: start,
                quote: quote.into(),
                body: "Why?".into(),
                ..NewNote::default()
            };
            b.add_note(&note).unwrap()
        };
        let replaced = add(10, "@@ -10 +10 @@\n-let a = 0;\n+let a = 1;\n");
        let deleted = add(12, "-deleted();\n\\ No newline at end of file\n");
        let context = add(14, " keep();\n-gone();\n");
        let mut file = vec!["// filler"; 20];
        file[9] = "let a = 1;";
        file[11] = "let a = 0;";
        file[13] = "\tkeep();";
        let item = |key: &str| b.item(&stop(NOTES, key)).unwrap().clone();
        assert_eq!(reanchor(&item(&replaced), &file), Anchor::At(10));
        assert_eq!(reanchor(&item(&deleted), &file), Anchor::Unchecked);
        assert_eq!(reanchor(&item(&context), &file), Anchor::At(14));
        file.insert(0, "// moved");
        assert_eq!(reanchor(&item(&replaced), &file), Anchor::At(11));
    }

    #[test]
    fn the_same_key_in_two_lists_cites_twice_and_one_stop_cites_once() {
        let mut b = board(&[
            ListSpec::new("a", "A").unwrap(),
            ListSpec::new("b", "B").unwrap(),
        ]);
        b.publish("a", capture("k", "e"));
        b.publish("b", capture("k", "e"));
        let cite = |list: &str| {
            let at = stop(list, "k");
            Citation::of_stop(&at, b.item(&at).unwrap())
        };
        let (one, two) = (cite("a"), cite("b"));
        assert_ne!(one.id, two.id);
        assert_eq!(
            one,
            cite("a"),
            "the same stop always gives the same citation"
        );
        assert_eq!((one.id.len(), one.label.as_str()), (12, "Failure · k"));
        let block = quote_block(&[one.clone(), two.clone(), one.clone()]);
        assert_eq!(
            (
                block.matches(&one.id).count(),
                block.matches(&two.id).count()
            ),
            (1, 1)
        );
    }

    #[test]
    fn an_empty_alias_does_not_hide_a_later_field() {
        let fields = [
            ("path", " "),
            ("file", "src/c.rs"),
            ("line", "2"),
            ("message", ""),
        ];
        let row = Finding::from_fields(T, Source::Capture, "", &fields).unwrap();
        assert_eq!(
            (row.key.as_str(), row.title.as_str()),
            ("src/c.rs:2", "src/c.rs:2")
        );
    }

    #[test]
    fn a_damaged_notes_list_is_rebuilt_from_the_notes() {
        let mut b = Board::default();
        let note = |start| NewNote {
            task: T.into(),
            path: "src/a.rs".into(),
            start,
            end: start,
            body: "b".into(),
            ..NewNote::default()
        };
        let kept = b.add_note(&note(1)).unwrap();
        let lost = b.add_note(&note(2)).unwrap();
        assert!(b.go(&stop(NOTES, &lost)).is_some());
        let mut value = b.to_value();
        let notes = value["tasks"][T]["notes"].as_array_mut().unwrap();
        notes.retain(|n| n["key"] != lost.as_str());
        value["tasks"][T]["lists"][NOTES]["items"][kept.as_str()]["resolved"] = json!(true);

        let restored = Board::restore(&value);
        let list = restored.list(T, NOTES).unwrap();
        assert_eq!(list.items.keys().collect::<Vec<_>>(), [&kept]);
        assert!(!list.items[&kept].resolved, "an open note shows again");
        assert_eq!(list.cursor, None, "the cursor left with its item");
    }

    #[test]
    fn a_late_snapshot_without_a_sweep_generation_is_refused_through_either_entry_point() {
        let newer = || vec![attention_at("decision", Severity::Decision, 2)];
        let older = || vec![attention_at("failure", Severity::Failure, 1)];
        let plain = Sweep::default();
        for case in [(true, false), (true, true), (false, false), (false, true)] {
            let (through_sync, restarted) = case;
            let mut b = board(&[ListSpec::attention()]);
            let first = if through_sync {
                b.sync(T, ATTENTION, Source::Attention, newer())
            } else {
                b.sync_with(T, ATTENTION, Source::Attention, newer(), &plain)
            };
            assert_eq!(first.new, 1, "{case:?}");
            if restarted {
                b = restart(&b);
            }
            let kept = |b: &Board| b.list(T, ATTENTION).unwrap().generation(Source::Attention);
            assert_eq!(
                kept(&b),
                2,
                "either entry point keeps the revision: {case:?}"
            );

            // A revision 1 failure arriving late resolves nothing and adds nothing.
            let late = [
                b.sync_with(T, ATTENTION, Source::Attention, older(), &plain),
                b.sync(T, ATTENTION, Source::Attention, older()),
            ];
            for tally in late {
                assert_eq!(
                    tally,
                    Tally {
                        stale: 1,
                        ..Tally::default()
                    },
                    "{case:?}"
                );
            }
            assert_eq!(shown(&b, ATTENTION), ["decision"], "{case:?}");
            assert_eq!(b.badge(T, 0).reason, "Approval · Deploy");

            // A current snapshot through sync_with alone still takes its revision.
            let current = vec![attention_at("failure", Severity::Failure, 3)];
            let tally = b.sync_with(T, ATTENTION, Source::Attention, current, &plain);
            assert_eq!((tally.new, tally.resolved), (1, 1), "{case:?}");
            assert_eq!(kept(&restart(&b)), 3);
        }
    }

    #[test]
    fn a_full_board_refuses_a_new_task_rather_than_lose_an_unsent_note() {
        let note = |task: &str| NewNote {
            task: task.into(),
            path: "src/a.rs".into(),
            start: 1,
            end: 1,
            body: format!("Keep {task}"),
            ..NewNote::default()
        };
        let tasks: Vec<String> = (0..MAX_TASKS).map(|n| format!("task{n}")).collect();
        let mut b = Board::default();
        for task in &tasks {
            assert!(b.add_note(&note(task.as_str())).is_some());
        }
        let open = |b: &Board| {
            let open_in = |task: &String| b.notes(task).iter().filter(|n| !n.sent).count();
            tasks.iter().map(open_in).sum::<usize>()
        };
        assert_eq!((b.tasks.len(), open(&b)), (MAX_TASKS, MAX_TASKS));

        // Every task holds an open note, so a new task is refused and nothing goes.
        assert!(!b.ensure("late", ListSpec::attention()));
        assert!(b.add_note(&note("late")).is_none());
        assert!(!b.tasks.contains_key("late"));
        assert_eq!((b.tasks.len(), open(&b)), (MAX_TASKS, MAX_TASKS));
        let mut b = restart(&b);
        let kept = (b.tasks.len(), open(&b));
        assert_eq!(kept, (MAX_TASKS, MAX_TASKS), "the notes survive a restart");
        assert!(!b.ensure("late", ListSpec::attention()));
        assert_eq!(open(&b), MAX_TASKS);

        // Once a task's notes are sent, it can make room, and only it goes.
        let gathered = b.gather_notes("task5").unwrap();
        assert_eq!(b.notes_sent("task5", &gathered.text), 1);
        assert!(b.ensure("late", ListSpec::attention()));
        assert_eq!(b.tasks.len(), MAX_TASKS);
        assert!(b.tasks.contains_key("late") && !b.tasks.contains_key("task5"));
        assert_eq!(open(&b), MAX_TASKS - 1);

        // The task it let in holds no note, so it makes room in turn, and then nothing can.
        assert!(b.add_note(&note("later")).is_some());
        assert!(!b.tasks.contains_key("late"));
        assert!(!b.ensure("last", ListSpec::attention()));
        assert_eq!((b.tasks.len(), b.notes("later").len()), (MAX_TASKS, 1));
        assert_eq!(open(&b), MAX_TASKS - 1);
    }

    #[test]
    fn numbered_snapshots_bring_back_a_resolved_unnumbered_finding_and_refuse_late_ones() {
        fn sweep(b: &mut Board, found: Vec<Finding>, generation: u64) -> Tally {
            let at = Sweep {
                generation: Some(generation),
                ..Sweep::default()
            };
            b.sync_with(T, "flow", Source::State, found, &at)
        }
        let entry = |key: &str| {
            let value = json!({"key": key, "title": key});
            Finding::from_value(T, Source::State, &value).unwrap()
        };
        assert_eq!(
            entry("lint").generation,
            0,
            "an entry without a generation is unnumbered"
        );
        let lint = stop("flow", "lint");
        let mut b = board(&[ListSpec::new("flow", "Flow").unwrap()]);

        assert_eq!(sweep(&mut b, vec![entry("lint")], 1).new, 1);
        assert!(b.ack(&lint));
        assert_eq!(sweep(&mut b, Vec::new(), 2).resolved, 1, "it disappears");
        assert!(shown(&b, "flow").is_empty());

        let mut b = restart(&b);
        assert_eq!(b.list(T, "flow").unwrap().generation(Source::State), 2);
        let back = sweep(&mut b, vec![entry("lint")], 3);
        assert_eq!((back.returned, back.stale), (1, 0), "it reappears");
        assert_eq!(shown(&b, "flow"), ["lint"]);
        assert_eq!(
            b.item(&lint).unwrap().state,
            State::Acked,
            "with its earlier state"
        );

        // Genuinely late snapshots change nothing, before and after a restart.
        for restarted in [false, true] {
            if restarted {
                b = restart(&b);
            }
            assert_eq!(sweep(&mut b, Vec::new(), 2), Tally::default());
            assert_eq!(sweep(&mut b, vec![entry("late")], 1).stale, 1);
            assert_eq!(shown(&b, "flow"), ["lint"], "restarted: {restarted}");
        }

        // A numbered entry older than the snapshot that reports it comes back as well.
        assert_eq!(sweep(&mut b, Vec::new(), 4).resolved, 1);
        let mut b = restart(&b);
        let numbered = json!({"key": "lint", "title": "lint", "generation": 1});
        let numbered = Finding::from_value(T, Source::State, &numbered).unwrap();
        assert_eq!(sweep(&mut b, vec![numbered], 5).changed, 1);
        assert_eq!(shown(&b, "flow"), ["lint"]);
        let item = b.item(&lint).unwrap();
        assert_eq!(
            (item.generation, item.swept),
            (1, 5),
            "the snapshot stays apart from the evidence"
        );
        let item = restart(&b).item(&lint).unwrap().clone();
        assert_eq!(
            (item.generation, item.swept),
            (1, 5),
            "both survive a restart"
        );
    }

    #[test]
    fn a_newer_sweep_carrying_explicitly_older_evidence_cannot_overwrite_an_acknowledged_finding() {
        const U: &str = "t2";
        fn sweep(b: &mut Board, task: &str, found: Vec<Finding>, generation: u64) -> Tally {
            let at = Sweep {
                generation: Some(generation),
                ..Sweep::default()
            };
            b.sync_with(task, "flow", Source::State, found, &at)
        }
        let entry = |task: &str, generation: u64, evidence: &str| {
            let value = json!({"key": "lint", "title": "lint", "generation": generation,
                "evidence": evidence});
            Finding::from_value(task, Source::State, &value).unwrap()
        };
        let kept = |b: &Board, task: &str| b.list(task, "flow").unwrap().generation(Source::State);
        let lint = stop("flow", "lint");
        let mut b = board(&[ListSpec::new("flow", "Flow").unwrap()]);
        assert!(b.ensure(U, ListSpec::new("flow", "Flow").unwrap()));

        assert_eq!(sweep(&mut b, T, vec![entry(T, 10, "A")], 10).new, 1);
        let a = b.item(&lint).unwrap().digest.clone();
        assert!(b.ack(&lint));

        // Each sweep is newer than the last, yet the evidence it carries is numbered 9, so the
        // acknowledged evidence A stays, before and after a restart.
        for (restarted, at) in [(false, 11), (true, 12)] {
            if restarted {
                b = restart(&b);
            }
            let tally = sweep(&mut b, T, vec![entry(T, 9, "B")], at);
            assert_eq!(
                tally,
                Tally {
                    stale: 1,
                    ..Tally::default()
                },
                "restarted: {restarted}"
            );
            let item = b.item(&lint).unwrap();
            assert_eq!(
                (item.digest.as_str(), item.state),
                (a.as_str(), State::Acked)
            );
            assert_eq!(
                (item.generation, item.resolved, item.changed),
                (10, false, false)
            );
            assert_eq!(kept(&b, T), at, "the sweep itself is current");
            assert_eq!(shown(&b, "flow"), ["lint"]);
        }

        // The same evidence still repeats, and newer evidence still reopens it.
        assert_eq!(sweep(&mut b, T, vec![entry(T, 10, "A")], 13).repeated, 1);
        assert_eq!(b.item(&lint).unwrap().state, State::Acked);
        assert_eq!(sweep(&mut b, T, vec![entry(T, 11, "C")], 14).changed, 1);
        let item = b.item(&lint).unwrap();
        let seen = (item.state, item.changed, item.generation, item.swept);
        assert_eq!(seen, (State::Unread, true, 11, 14));

        // Once resolved, older evidence cannot bring it back, while a later sweep of the evidence
        // it holds does, after a restart too.
        assert_eq!(sweep(&mut b, T, Vec::new(), 15).resolved, 1);
        assert_eq!(sweep(&mut b, T, vec![entry(T, 10, "D")], 16).stale, 1);
        assert!(shown(&b, "flow").is_empty());
        let mut b = restart(&b);
        assert_eq!(sweep(&mut b, T, vec![entry(T, 11, "C")], 17).returned, 1);
        assert_eq!(shown(&b, "flow"), ["lint"]);
        let item = b.item(&lint).unwrap();
        assert_eq!((item.generation, item.swept), (11, 17));

        // Watermarks belong to one task's list. The other task takes sweeps this one refuses.
        assert_eq!(sweep(&mut b, U, vec![entry(U, 1, "B")], 1).new, 1);
        let mut b = restart(&b);
        assert_eq!((kept(&b, T), kept(&b, U)), (17, 1));
        assert_eq!(
            sweep(&mut b, T, Vec::new(), 2),
            Tally::default(),
            "late for this task"
        );
        assert_eq!(
            sweep(&mut b, U, Vec::new(), 2).resolved,
            1,
            "current for the other"
        );
        assert_eq!(shown(&b, "flow"), ["lint"]);
        assert!(b.item(&Stop::new(U, "flow", "lint")).unwrap().resolved);
    }

    #[test]
    fn unnumbered_evidence_in_a_newer_sweep_replaces_numbered_evidence_across_v1_restores() {
        fn sweep(b: &mut Board, found: Vec<Finding>, generation: u64) -> Tally {
            let at = Sweep {
                generation: Some(generation),
                ..Sweep::default()
            };
            b.sync_with(T, "flow", Source::State, found, &at)
        }
        let entry = |generation: Option<u64>, evidence: &str| {
            let mut value = json!({"key": "lint", "title": "lint", "evidence": evidence});
            if let Some(generation) = generation {
                value["generation"] = json!(generation);
            }
            Finding::from_value(T, Source::State, &value).unwrap()
        };
        let held = |b: &Board| {
            let item = b.item(&stop("flow", "lint")).unwrap();
            (item.state, item.resolved, item.generation, item.swept)
        };
        let lint = stop("flow", "lint");
        let mut b = board(&[ListSpec::new("flow", "Flow").unwrap()]);

        // Numbered evidence 3 in sweep 5, acknowledged. The stored board keeps both numbers.
        assert_eq!(sweep(&mut b, vec![entry(Some(3), "A")], 5).new, 1);
        assert!(b.ack(&lint));
        let value = b.to_value();
        let stored = &value["tasks"][T]["lists"]["flow"]["items"]["lint"];
        let numbers = (stored["generation"].as_u64(), stored["swept"].as_u64());
        assert_eq!(numbers, (Some(3), Some(5)));

        // A newer sweep that no longer numbers the entry replaces its evidence after a restart.
        let mut b = restart(&b);
        assert_eq!(sweep(&mut b, vec![entry(None, "B")], 6).changed, 1);
        assert_eq!(held(&b), (State::Unread, false, 0, 6));
        let b_digest = b.item(&lint).unwrap().digest.clone();
        assert!(b.ack(&lint));

        // Resolved unnumbered evidence comes back in a later sweep with its state.
        assert_eq!(sweep(&mut b, Vec::new(), 7).resolved, 1);
        let mut b = restart(&b);
        assert_eq!(held(&b), (State::Acked, true, 0, 7));
        assert_eq!(sweep(&mut b, vec![entry(None, "B")], 8).returned, 1);
        assert_eq!(held(&b), (State::Acked, false, 0, 8));
        assert_eq!(b.item(&lint).unwrap().digest, b_digest);
        assert_eq!(
            sweep(&mut b, vec![entry(None, "late")], 7).stale,
            1,
            "late sweeps still lose"
        );

        // Numbered evidence takes over again, and evidence numbered below it stays stale.
        assert_eq!(sweep(&mut b, vec![entry(Some(2), "C")], 9).changed, 1);
        let c_digest = b.item(&lint).unwrap().digest.clone();
        let mut b = restart(&b);
        assert_eq!(sweep(&mut b, vec![entry(Some(1), "D")], 10).stale, 1);
        assert_eq!(held(&b), (State::Unread, false, 2, 9));
        assert_eq!(b.item(&lint).unwrap().digest, c_digest);

        // A publish carries no snapshot, so unnumbered evidence stays below the list's watermark.
        assert_eq!(b.publish("flow", entry(None, "E")), Outcome::Stale);
        assert_eq!(b.item(&lint).unwrap().digest, c_digest);
    }

    #[test]
    fn unnumbered_evidence_in_a_snapshot_older_than_the_held_evidence_stays_stale() {
        fn sweep(b: &mut Board, found: Vec<Finding>, generation: u64) -> Tally {
            let at = Sweep {
                generation: Some(generation),
                ..Sweep::default()
            };
            b.sync_with(T, "flow", Source::State, found, &at)
        }
        let entry = |generation: Option<u64>, evidence: &str| {
            let mut value = json!({"key": "lint", "title": "lint", "evidence": evidence});
            if let Some(generation) = generation {
                value["generation"] = json!(generation);
            }
            Finding::from_value(T, Source::State, &value).unwrap()
        };
        let held = |b: &Board| {
            let item = b.item(&stop("flow", "lint")).unwrap();
            (
                item.digest.clone(),
                item.state,
                item.resolved,
                item.generation,
                item.swept,
            )
        };
        let lint = stop("flow", "lint");
        let stale = Tally {
            stale: 1,
            ..Tally::default()
        };
        let mut b = board(&[ListSpec::new("flow", "Flow").unwrap()]);

        // A publish holds evidence numbered 5 before the list has taken any snapshot.
        assert_eq!(b.publish("flow", entry(Some(5), "A")), Outcome::New);
        assert!(b.ack(&lint));
        let a = held(&b);
        assert_eq!((a.1, a.2, a.3, a.4), (State::Acked, false, 5, 0));

        // Snapshots older than that evidence cannot replace it, even with the same evidence, and
        // cannot resolve it, before and after a restart.
        for (restarted, at) in [(false, 1), (true, 2)] {
            if restarted {
                b = restart(&b);
            }
            let other = sweep(&mut b, vec![entry(None, "B")], at);
            assert_eq!(other, stale, "restarted: {restarted}");
            let same = sweep(&mut b, vec![entry(None, "A")], at);
            assert_eq!(same, stale, "restarted: {restarted}");
            assert_eq!(held(&b), a, "restarted: {restarted}");
        }
        assert_eq!(
            sweep(&mut b, Vec::new(), 3),
            Tally::default(),
            "an older empty snapshot"
        );
        assert_eq!(held(&b), a);

        // The item keeps its order, so numbered evidence below it passes the list's watermark
        // and is still stale.
        assert_eq!(b.list(T, "flow").unwrap().generation(Source::State), 3);
        assert_eq!(b.publish("flow", entry(Some(3), "C")), Outcome::Stale);
        assert_eq!(held(&b), a);

        // A snapshot as new as the evidence could resolve it, so its unnumbered evidence is
        // current and reopens the item.
        assert_eq!(sweep(&mut b, vec![entry(None, "B")], 5).changed, 1);
        let item = b.item(&lint).unwrap();
        let seen = (item.state, item.changed, item.generation, item.swept);
        assert_eq!(seen, (State::Unread, true, 0, 5));

        // A publish raises the evidence past that snapshot. A later snapshot still older than the
        // evidence neither replaces nor resolves it after a restart. One as new as the evidence
        // resolves it, and a newer one brings the same evidence back unnumbered.
        assert_eq!(b.publish("flow", entry(Some(8), "D")), Outcome::Changed);
        let d = held(&b);
        assert_eq!((d.3, d.4), (8, 5));
        let mut b = restart(&b);
        assert_eq!(sweep(&mut b, vec![entry(None, "E")], 6), stale);
        assert_eq!(sweep(&mut b, Vec::new(), 7), Tally::default());
        assert_eq!(held(&b), d);
        assert_eq!(sweep(&mut b, Vec::new(), 8).resolved, 1);
        assert_eq!(sweep(&mut b, vec![entry(None, "D")], 9).returned, 1);
        let item = b.item(&lint).unwrap();
        let seen = (
            item.digest.as_str(),
            item.resolved,
            item.generation,
            item.swept,
        );
        assert_eq!(seen, (d.0.as_str(), false, 0, 9));

        // A snapshot delivered again is as new as itself, so its last report holds, numbered or
        // not, as with two reports of evidence numbered alike.
        assert_eq!(sweep(&mut b, vec![entry(Some(9), "F")], 9).changed, 1);
        assert_eq!(sweep(&mut b, vec![entry(None, "G")], 9).changed, 1);
        let item = b.item(&lint).unwrap();
        assert_eq!((item.generation, item.swept), (0, 9));
    }
}
