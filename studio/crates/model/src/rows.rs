//! The rows a host publishes. `protocol/TASKS.md` defines the task row.
//!
//! A row is accepted only in its exact documented shape. Serializing it gives the same JSON back.

use std::collections::HashSet;
use std::fmt;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use studio_wire::{JsonObject, MAX_ID_LENGTH, MAX_NAME_LENGTH, Subject};

use crate::{FOLLOW_UP_SEPARATOR, MAX_CATALOG, MAX_TASKS, MAX_TEXT_BYTES};

const MAX_NOTE_BYTES: usize = 2048;
const MAX_BRANCH_LENGTH: usize = 200;
const MAX_REQUIREMENTS: usize = 8;
const MAX_RUNS: usize = 32;

/// A row of a table that this client knows.
pub(crate) trait Record: DeserializeOwned {
    const TABLE: &'static str;
    const LIMIT: usize;

    fn id(&self) -> &str;

    /// Checks what the types cannot. The envelope already proved the form of the identity.
    fn valid(&self, rev: u64) -> bool;
}

/// Reads a row that must agree with its envelope.
pub(crate) fn read<T: Record>(id: &str, rev: u64, row: JsonObject) -> Option<T> {
    // The parser's message can quote the row, so it is dropped.
    let row: T = serde_json::from_value(Value::Object(row)).ok()?;
    (row.id() == id && row.valid(rev)).then_some(row)
}

/// One task as the host published it. The debug output leaves out what people and workers wrote.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Task {
    pub id: String,
    /// Accepted steps. This is the wire revision and not the scope revision.
    pub rev: u64,
    /// Host time of the last step in milliseconds.
    pub at: u64,
    /// The scope revision that commands are written against.
    pub revision: u64,
    /// The newest scope revision that a worker acknowledged, or zero.
    pub updated: u64,
    /// The complete current scope. Show it as literal text.
    pub text: String,
    /// A separate human instruction, never part of the current worker's scope.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "queued"
    )]
    pub queued: Option<Queued>,
    pub plan: Plan,
    /// The short name of the local branch that approval would create.
    pub branch: String,
    /// The sealed candidate that this revision started from.
    #[serde(deserialize_with = "present")]
    pub seed: Option<String>,
    pub stop_requested: bool,
    /// The latest failure code.
    #[serde(deserialize_with = "present")]
    pub problem: Option<String>,
    /// The latest progress note. Show it as literal text.
    #[serde(deserialize_with = "present")]
    pub note: Option<String>,
    /// Runs that have not ended, including withdrawn ones.
    pub runs: Vec<Run>,
    #[serde(deserialize_with = "present")]
    pub candidate: Option<Candidate>,
    /// One entry per requirement once a candidate exists.
    pub proofs: Vec<Proof>,
    #[serde(deserialize_with = "present")]
    pub decision: Option<Decision>,
    #[serde(deserialize_with = "present")]
    pub applied: Option<Applied>,
    pub phase: Phase,
    pub evidence: Evidence,
    /// The refusal code that prevents creating the branch now. New codes can appear.
    #[serde(deserialize_with = "present")]
    pub blocked: Option<String>,
    /// Whether a worker acknowledged the current revision.
    pub workers_updated: bool,
}

/// A ticket names one instruction even if a replacement has identical text.
/// Like a draft, the text must stay out of debug output.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Queued {
    pub id: String,
    pub text: String,
    pub held: bool,
}

// Missing is the legacy shape. An explicit null is a malformed row.
fn queued<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Queued>, D::Error> {
    Queued::deserialize(deserializer).map(Some)
}

impl Task {
    /// The task and revision to bind a draft or review to.
    pub fn binding(&self) -> Subject {
        Subject {
            task: self.id.clone(),
            revision: self.revision,
        }
    }
}

impl fmt::Debug for Task {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Task")
            .field("id", &self.id)
            .field("rev", &self.rev)
            .field("revision", &self.revision)
            .field("phase", &self.phase)
            .finish_non_exhaustive()
    }
}

impl Record for Task {
    const TABLE: &'static str = "task";
    const LIMIT: usize = MAX_TASKS;

    fn id(&self) -> &str {
        &self.id
    }

    /// Mirrors the host's checks of stored fields. Phase and evidence stay the host's to derive.
    fn valid(&self, rev: u64) -> bool {
        let proven = self.proofs.iter().map(|proof| proof.id.as_str());
        let required: &[Requirement] = match self.candidate {
            Some(_) => &self.plan.requirements,
            None => &[],
        };
        self.rev == rev
            && self.revision > 0
            && self.updated <= self.revision
            && self.workers_updated == (self.updated == self.revision)
            && (1..=MAX_TEXT_BYTES).contains(&self.text.len())
            && self.queued.as_ref().is_none_or(|next| {
                is_id(&next.id)
                    && !matches!(next.id.as_str(), "constructor" | "prototype")
                    // The host uses JavaScript trim, which preserves NEXT LINE.
                    && next.text.chars().any(|c| c == '\u{85}' || (!c.is_whitespace() && c != '\u{feff}'))
                    && self.text.len() + FOLLOW_UP_SEPARATOR.len() + next.text.len() <= MAX_TEXT_BYTES
            })
            && self.plan.valid()
            && is_branch(&self.branch)
            && optional(&self.seed, is_digest)
            && optional(&self.problem, is_code)
            && optional(&self.blocked, is_code)
            && optional(&self.note, |note| note.len() <= MAX_NOTE_BYTES)
            && self.runs.len() <= MAX_RUNS
            && self.runs.iter().all(|run| run.valid(self.revision))
            && distinct(self.runs.iter().map(|run| run.id.as_str()))
            && self.candidate.as_ref().is_none_or(Candidate::valid)
            && self.proofs.iter().all(Proof::valid)
            && proven.eq(required.iter().map(Requirement::id))
            && self.decision.as_ref().is_none_or(Decision::valid)
            && (self.decision.is_none() || self.candidate.is_some() && self.blocked.is_none())
            && self.applied.as_ref().is_none_or(Applied::valid)
    }
}

/// Where a task stands, as decided by the host.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Starting,
    Working,
    Checking,
    Review,
    Deciding,
    Applying,
    Applied,
    Stopping,
    Stopped,
    Failed,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub repo: String,
    /// The exact commit that the work starts from.
    pub base: String,
    pub route: PlanRoute,
    pub requirements: Vec<Requirement>,
}

impl Plan {
    fn valid(&self) -> bool {
        is_id(&self.repo)
            && is_oid(&self.base)
            && self.route.valid()
            && self.requirements.len() <= MAX_REQUIREMENTS
            && self.requirements.iter().all(Requirement::valid)
            && distinct(self.requirements.iter().map(Requirement::id))
    }
}

/// The route a plan resolved to. It says what was requested and not which model served it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanRoute {
    pub id: String,
    pub provider: String,
}

impl PlanRoute {
    fn valid(&self) -> bool {
        is_id(&self.id) && is_id(&self.provider)
    }
}

/// Proof that a person's settings require. `spec` is the digest of the approved definition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Requirement {
    Check {
        id: String,
        spec: String,
    },
    Review {
        id: String,
        spec: String,
        route: PlanRoute,
    },
}

impl Requirement {
    pub fn id(&self) -> &str {
        match self {
            Self::Check { id, .. } | Self::Review { id, .. } => id,
        }
    }

    fn valid(&self) -> bool {
        match self {
            Self::Check { id, spec } => is_id(id) && is_digest(spec),
            Self::Review { id, spec, route } => is_id(id) && is_digest(spec) && route.valid(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Flow {
    Attempt,
    Check,
    Review,
    Apply,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Requested,
    Acknowledged,
    /// The host cannot tell whether the run is still active.
    Unknown,
}

/// Work that has not ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    pub id: String,
    pub flow: Flow,
    /// The scope revision it works on, which can be older than the task's.
    pub revision: u64,
    #[serde(deserialize_with = "present")]
    pub candidate: Option<String>,
    /// The requirement or decision it serves. Only an attempt has none.
    #[serde(rename = "ref", deserialize_with = "present")]
    pub reference: Option<String>,
    pub status: RunStatus,
    /// Its result will not be used, although the host has not confirmed its end.
    pub withdrawn: bool,
    pub at: u64,
}

impl Run {
    fn valid(&self, newest: u64) -> bool {
        let attempt = self.flow == Flow::Attempt;
        is_id(&self.id)
            && (1..=newest).contains(&self.revision)
            && self.candidate.is_none() == attempt
            && self.reference.is_none() == attempt
            && optional(&self.candidate, is_digest)
            && optional(&self.reference, is_id)
    }
}

/// A sealed change. `diff` and `files` are digests of blobs to read and verify.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Candidate {
    pub digest: String,
    pub tree: String,
    pub diff: String,
    pub files: String,
}

impl Candidate {
    fn valid(&self) -> bool {
        is_digest(&self.digest)
            && is_oid(&self.tree)
            && is_digest(&self.diff)
            && is_digest(&self.files)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProofKind {
    Check,
    Review,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Passed,
    /// The check passed with changed definitions or without every changed file.
    Consistent,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proof {
    pub id: String,
    pub kind: ProofKind,
    /// A review by another provider than the worker's.
    pub independent: bool,
    #[serde(deserialize_with = "present")]
    pub verdict: Option<Verdict>,
    /// The digest of the log blob.
    #[serde(deserialize_with = "present")]
    pub log: Option<String>,
    /// Failed verdicts for this candidate, kept after a later pass.
    pub failures: u64,
}

impl Proof {
    fn valid(&self) -> bool {
        is_id(&self.id) && optional(&self.log, is_digest)
    }
}

/// The open decision to create a branch. `subject` is the digest of exactly what gets approved.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    pub id: String,
    pub subject: String,
    pub by: String,
    pub at: u64,
}

impl Decision {
    fn valid(&self) -> bool {
        is_id(&self.id) && is_digest(&self.subject) && is_id(&self.by)
    }
}

/// The branch and commit that the host proved to exist.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Applied {
    pub revision: u64,
    pub candidate: String,
    pub branch: String,
    pub commit: String,
    pub decision: String,
}

impl Applied {
    fn valid(&self) -> bool {
        self.revision > 0
            && is_digest(&self.candidate)
            && is_branch(&self.branch)
            && is_oid(&self.commit)
            && is_id(&self.decision)
    }
}

/// Covers required checks alone. It never vouches for the whole task.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Label {
    Unchecked,
    Failed,
    Consistent,
    Verified,
}

/// Counts for the current candidate. Show them separately.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Evidence {
    pub label: Label,
    /// Required checks.
    pub checks: u64,
    pub passed: u64,
    /// Checks that passed after the change touched their definition.
    pub consistent: u64,
    /// Passing reviews.
    pub reviews: u64,
    pub independent: u64,
    pub failures: u64,
}

/// A repository on the host. The debug output shows only its identity and readiness.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Repo {
    pub id: String,
    pub name: String,
    /// The exact commit that new work would start from.
    pub base: String,
    /// The current short branch name, or `None` when detached.
    #[serde(deserialize_with = "present")]
    pub branch: Option<String>,
    /// Uncommitted items that new work leaves out.
    pub excluded: u64,
    /// The `where` label, such as This Mac.
    #[serde(rename = "where")]
    pub location: String,
    pub ready: bool,
    #[serde(deserialize_with = "present")]
    pub reason: Option<String>,
}

impl fmt::Debug for Repo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Repo")
            .field("id", &self.id)
            .field("ready", &self.ready)
            .finish_non_exhaustive()
    }
}

impl Record for Repo {
    const TABLE: &'static str = "repo";
    const LIMIT: usize = MAX_CATALOG;

    fn id(&self) -> &str {
        &self.id
    }

    fn valid(&self, _rev: u64) -> bool {
        is_oid(&self.base)
            && optional(&self.branch, |branch| !branch.is_empty())
            && !self.name.is_empty()
            && !self.location.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Lead,
    Build,
    Ui,
    Review,
}

/// A model that a person consented to for one role. These are catalog facts and do not prove which
/// model served a run. The debug output leaves out the account and payer.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Route {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub model: String,
    pub effort: String,
    /// A friendly alias.
    pub account: String,
    pub payer: String,
    pub destination: String,
    pub role: Role,
    pub ready: bool,
    #[serde(deserialize_with = "present")]
    pub reason: Option<String>,
}

impl Route {
    /// The same work would go to the same account and payer. Only the status may differ, because it
    /// changes under a choice that a person already made.
    pub fn is_choice(&self, other: &Self) -> bool {
        let chosen = |route: &Self| Self {
            ready: true,
            reason: None,
            ..route.clone()
        };
        chosen(self) == chosen(other)
    }
}

impl fmt::Debug for Route {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Route")
            .field("id", &self.id)
            .field("role", &self.role)
            .field("ready", &self.ready)
            .finish_non_exhaustive()
    }
}

impl Record for Route {
    const TABLE: &'static str = "route";
    const LIMIT: usize = MAX_CATALOG;

    fn id(&self) -> &str {
        &self.id
    }

    fn valid(&self, _rev: u64) -> bool {
        let labels = [
            &self.name,
            &self.provider,
            &self.model,
            &self.effort,
            &self.account,
            &self.payer,
            &self.destination,
        ];
        labels.iter().all(|label| !label.is_empty())
    }
}

/// Reads a nullable field that must be present. Serde would otherwise accept its absence.
pub(crate) fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(deserializer)
}

fn optional(text: &Option<String>, valid: impl Fn(&str) -> bool) -> bool {
    text.as_deref().is_none_or(valid)
}

fn distinct<'a>(mut ids: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = HashSet::new();
    ids.all(|id| seen.insert(id))
}

pub(crate) fn is_id(text: &str) -> bool {
    text.len() <= MAX_ID_LENGTH
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

/// Codes are extensible, so only their size and alphabet are checked.
fn is_code(text: &str) -> bool {
    (1..=MAX_NAME_LENGTH).contains(&text.len())
        && text
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
}

fn is_hex(text: &str) -> bool {
    text.bytes()
        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_digest(text: &str) -> bool {
    text.len() == 64 && is_hex(text)
}

fn is_oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && is_hex(text)
}

fn is_branch(text: &str) -> bool {
    let valid = |part: &str| {
        part.starts_with(|first: char| first.is_ascii_alphanumeric() || first == '_')
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
            && !part.contains("..")
            && !part.ends_with('.')
            && !part.ends_with(".lock")
    };
    text.len() <= MAX_BRANCH_LENGTH && text.split('/').all(valid)
}

/// A task's personal reading order has its own revision. A missing row starts
/// at version zero. An empty string keeps Studio's built-in order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Layout {
    pub id: String,
    pub rev: u64,
    pub blocks: String,
    #[serde(deserialize_with = "present")]
    pub previous: Option<String>,
    #[serde(deserialize_with = "present")]
    pub suggestion: Option<String>,
}

impl Record for Layout {
    const TABLE: &'static str = "layouts";
    const LIMIT: usize = MAX_TASKS;

    fn id(&self) -> &str {
        &self.id
    }

    fn valid(&self, rev: u64) -> bool {
        let valid = |s: &str| LayoutBlock::parse(s).is_some();
        rev > 0
            && self.rev == rev
            && valid(&self.blocks)
            && optional(&self.previous, valid)
            && optional(&self.suggestion, |s| !s.is_empty() && valid(s))
    }
}

/// The closed vocabulary a person or a voice suggestion can arrange. Unlike
/// installed app blocks these never include text from an author.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LayoutBlock {
    Proofs,
    Changes,
    Evidence,
    Runs,
    Request,
    Branch,
    Activity,
}

impl LayoutBlock {
    pub const ALL: [Self; 7] = [
        Self::Proofs,
        Self::Changes,
        Self::Evidence,
        Self::Runs,
        Self::Request,
        Self::Branch,
        Self::Activity,
    ];

    pub fn token(self) -> &'static str {
        match self {
            Self::Proofs => "proofs",
            Self::Changes => "changes",
            Self::Evidence => "evidence",
            Self::Runs => "runs",
            Self::Request => "request",
            Self::Branch => "branch",
            Self::Activity => "activity",
        }
    }

    /// Parse an exact order, expanding the built-in default for display.
    pub fn parse(blocks: &str) -> Option<Vec<Self>> {
        if blocks.is_empty() {
            return Some(Self::ALL[..5].to_vec());
        }
        let mut order = Vec::with_capacity(Self::ALL.len());
        for token in blocks.split(',') {
            let block = Self::ALL.into_iter().find(|b| b.token() == token)?;
            if order.contains(&block) {
                return None;
            }
            order.push(block);
        }
        Some(order)
    }
}
