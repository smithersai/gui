//! The client's view of a Studio host, kept as plain typed rows.
//!
//! [`Model::apply`] takes decoded host frames in the order they arrive. The rows always match one
//! complete host cursor, so a broken update leaves the earlier rows readable and only changes the
//! [`Status`]. [`Model::command`] builds frames from what a person selected. The host still decides
//! every request, and nothing here predicts a result.
//!
//! ```
//! use studio_model::{Command, Model, Rejection, Status};
//! use studio_wire::{decode_host, encode_client};
//!
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! let mut model = Model::default();
//! for text in [
//!     r#"{"capabilities":[],"door":"person","epoch":"e1","proto":1,"t":"welcome"}"#,
//!     r#"{"cursor":"c1","epoch":"e1","part":0,"parts":1,"rows":[],"t":"snapshot"}"#,
//! ] {
//!     if let Some(ack) = model.apply(decode_host(text)?)? {
//!         assert_eq!(encode_client(&ack)?, r#"{"cursor":"c1","t":"ack"}"#);
//!     }
//! }
//! assert_eq!(model.status(), Status::Live);
//!
//! // A command that cannot be sent says why.
//! let start = Command::Start {
//!     repo: "orchard",
//!     base: "0123456789abcdef0123456789abcdef01234567",
//!     route: "opus",
//!     text: "Make project slugs unique",
//! };
//! assert_eq!(model.command("r1", start), Err(Rejection::RepoUnavailable));
//! # Ok(())
//! # }
//! ```

#![forbid(unsafe_code)]

mod apps;
pub mod checklist;
mod failure;
mod lookup;
mod problems;
mod rows;
pub mod spoken;
mod tray;

use std::collections::HashMap;
use std::fmt;

use serde_json::json;
use studio_wire::{
    Capability, CapabilityState, Change, ClientFrame, Door, HostFrame, JsonObject, Resume, Row,
    Subject,
};

pub use apps::{
    APPS_CAPABILITY, AppBlock, AppView, MAX_APP_BLOCKS, MAX_APP_TEXT_BYTES, MAX_APP_TITLE_BYTES,
    MAX_APPS,
};
pub use failure::failure_excerpt;
pub use lookup::{
    Found, HISTORY_CAPABILITY, Lookup, MAX_FILTER_BYTES, MAX_FOUND_PATHS, MAX_PATH_BYTES,
    MAX_SOURCE_BYTES, is_path,
};
pub use problems::Problem;
use rows::Record;
pub use rows::{
    Applied, Candidate, Decision, Evidence, Flow, Label, Layout, LayoutBlock, Phase, Plan,
    PlanRoute, Proof, ProofKind, Queued, Repo, Requirement, Role, Route, Run, RunStatus, Task,
    Verdict,
};
pub use tray::{
    MAX_TRAY_BYTES, MAX_TRAY_ENTRIES, MAX_TRAYS, MAX_TRAYS_BYTES, SentTray, TRAY_CAPABILITY,
    TrayContents, TrayEntry, TrayFacts, TrayRole, TrayRow, WaitingTray,
};

/// The branch named when a task starts. The host replaces it once the task has an identity.
pub const AUTO_BRANCH: &str = "smithers/auto";
/// The largest task scope in UTF-8 bytes.
pub const MAX_TEXT_BYTES: usize = 16 * 1024;
pub const FOLLOW_UP_CAPABILITY: &str = "task.followup";
/// Adding and removing are proven together. Older hosts may still refuse replacement.
pub const QUEUE_CAPABILITY: &str = "task.queue";
pub const LAYOUT_CAPABILITY: &str = "task.layout";
/// The host joins the previous instruction to the new message with these bytes.
pub const FOLLOW_UP_SEPARATOR: &str = "\n\nFollow-up:\n";
/// The most tasks held. Each task row is bounded as well, so this bounds memory.
pub const MAX_TASKS: usize = 16 * 1024;
/// The most repositories held, and the most routes.
pub const MAX_CATALOG: usize = 1024;

/// How far the rows can be trusted. They stay readable in every state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Status {
    /// There is no connection. Only a welcome changes this.
    #[default]
    Offline,
    /// The host answered and its complete state has not arrived yet.
    Syncing,
    /// The rows match the newest cursor received. Every command needs this state.
    Live,
    /// An update was lost or unreadable. Only a complete snapshot ends this.
    Stale(Fault),
}

/// Why an update was not installed. It holds no row content, so it is safe to log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    /// The host announced a new snapshot.
    Resync,
    /// The frame does not continue what is held.
    Gap,
    /// The frame belongs to another epoch than the welcome.
    Epoch,
    /// A row of this table does not have its documented shape.
    Row(&'static str),
    /// A table would outgrow what this client holds.
    Limit,
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Resync => f.write_str("the host announced a new snapshot"),
            Self::Gap => f.write_str("an update does not continue the current view"),
            Self::Epoch => f.write_str("an update belongs to another epoch"),
            Self::Row(table) => write!(f, "a {table} row could not be read"),
            Self::Limit => f.write_str("the host sent more rows than this client holds"),
        }
    }
}

impl std::error::Error for Fault {}

/// Why a command or lookup was not built. The display text can be shown to a person.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Rejection {
    /// The view is not [`Status::Live`].
    NotLive,
    /// The connection is delegated, and only a person may confirm or look anything up.
    PersonOnly,
    /// The task is not listed.
    TaskMissing,
    /// The revision, base, candidate or decision subject is no longer the selected one. A lookup
    /// also gets this for a revision that the task does not have.
    Changed,
    /// The selected decision is not open.
    DecisionClosed,
    /// The host's code from [`Task::blocked`].
    Blocked(String),
    /// The repository is unknown or not ready. [`Repo::reason`] may explain it.
    RepoUnavailable,
    /// The route is unknown or not ready. [`Route::reason`] may explain it.
    RouteUnavailable,
    /// Only build and interface routes can carry out a task.
    RouteRole,
    /// The scope is blank.
    TextMissing,
    /// The scope exceeds [`MAX_TEXT_BYTES`].
    TextTooLong,
    FollowUpUnavailable,
    FollowUpClosed,
    FollowUpSource,
    QueueUnavailable,
    QueueClosed,
    QueuePending,
    /// The filter exceeds [`MAX_FILTER_BYTES`].
    FilterTooLong,
    /// The path does not pass [`is_path`].
    PathInvalid,
    /// The host does not list [`HISTORY_CAPABILITY`] as proven.
    HistoryUnavailable,
    /// The host does not list [`APPS_CAPABILITY`] as proven.
    AppsUnavailable,
    LayoutUnavailable,
    InvalidLayout,
    /// The host does not list [`TRAY_CAPABILITY`] as proven.
    TrayUnavailable,
    /// The attachment is empty or damaged, or its command does not take one.
    TrayInvalid,
    /// The attachment exceeds [`MAX_TRAY_BYTES`].
    TrayTooLarge,
    /// The task holds [`MAX_TRAYS`] attachments or [`MAX_TRAYS_BYTES`] of them.
    TrayFull,
}

impl fmt::Display for Rejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotLive => "This view is not up to date, so nothing was sent.",
            Self::PersonOnly => "Only a person can do this.",
            Self::TaskMissing => "This task is no longer listed.",
            Self::Changed => "This changed after it was opened. Review it again.",
            Self::DecisionClosed => "This decision is no longer open.",
            Self::Blocked(code) => return write!(f, "The host does not allow this yet ({code})."),
            Self::RepoUnavailable => "This repository is not ready.",
            Self::RouteUnavailable => "This model route is not ready.",
            Self::RouteRole => "This model route cannot carry out a task.",
            Self::TextMissing => "Describe what should change.",
            Self::TextTooLong => "This request is longer than 16 KiB.",
            Self::FollowUpUnavailable => "This host does not support follow-ups.",
            Self::FollowUpClosed => "This task cannot accept a follow-up right now.",
            Self::FollowUpSource => "Edit the full request to change source references.",
            Self::QueueUnavailable => "This host does not support queued follow-ups.",
            Self::QueueClosed => "Work changed. Review the task before sending your follow-up.",
            Self::QueuePending => "Wait for the queued follow-up or remove it first.",
            Self::FilterTooLong => "This filter is too long. Use fewer letters.",
            Self::PathInvalid => "This is not a file in the repository.",
            Self::HistoryUnavailable => "This host does not keep earlier requests.",
            Self::AppsUnavailable => "This host has no installed views.",
            Self::LayoutUnavailable => "This host does not support personal task views.",
            Self::InvalidLayout => "Choose each section at most once.",
            Self::TrayUnavailable => "This host does not take the Tray beside your words.",
            Self::TrayInvalid => "The Tray cannot go with this request.",
            Self::TrayTooLarge => "The Tray is over 128 KiB. Use Fit or exclude files.",
            Self::TrayFull => {
                "This task already carries as much attached context as it can. Send without the Tray, or start new work."
            }
        })
    }
}

impl std::error::Error for Rejection {}

/// What a person or a delegated connection asks for.
///
/// Take `expect` from [`Task::binding`] when the draft or review opens, along with the base,
/// candidate and decision shown there. A later change then rejects the command instead of silently
/// redirecting it. Stop is the exception and accepts an old revision, so a race with a correction
/// cannot keep work alive.
pub enum Command<'a> {
    /// Starts a task on the base that was shown.
    Start {
        repo: &'a str,
        base: &'a str,
        route: &'a str,
        text: &'a str,
    },
    /// Replaces the complete scope.
    Revise {
        expect: Subject,
        route: &'a str,
        text: &'a str,
    },
    /// Adds only this message, on the same route and against the exact revision shown.
    FollowUp {
        expect: Subject,
        route: &'a str,
        text: &'a str,
    },
    /// Add one follow-up without interrupting the current work.
    Queue {
        expect: Subject,
        route: &'a str,
        text: &'a str,
    },
    /// Correct one waiting follow-up atomically, without restarting the active revision.
    ReplaceQueued {
        expect: Subject,
        ticket: &'a str,
        route: &'a str,
        text: &'a str,
    },
    /// Remove this exact follow-up. Multiple tickets can share a scope revision.
    Unqueue {
        expect: Subject,
        ticket: &'a str,
    },
    /// A person changes only the reading order for this task. Both versions
    /// come from the moment the person began editing.
    Layout {
        expect: Subject,
        version: u64,
        blocks: &'a str,
    },
    Stop {
        expect: Subject,
    },
    /// Repeats required checks and reviews that failed or have no verdict.
    Recheck {
        expect: Subject,
        candidate: &'a str,
    },
    /// Opens the decision to create the branch that the task row names.
    Propose {
        expect: Subject,
        candidate: &'a str,
    },
    Deny {
        expect: Subject,
        decision: &'a str,
    },
    /// Approves a decision. The caller must first confirm a fresh activation of the trusted
    /// control, and must pass the decision and subject captured when that control opened.
    Press {
        expect: Subject,
        decision: &'a str,
        subject: &'a str,
    },
    /// Sends context beside the words of a [`Start`](Self::Start), a
    /// [`FollowUp`](Self::FollowUp) or a [`Queue`](Self::Queue). Every rule of that command still
    /// applies to its words alone.
    WithTray {
        tray: &'a TrayContents,
        command: Box<Self>,
    },
}

/// Rows, connection facts and commands for one host.
#[derive(Default)]
pub struct Model {
    link: Option<Link>,
    status: Status,
    /// The position that `view` matches exactly. Both always change together.
    held: Option<Resume>,
    view: View,
    /// An incomplete snapshot. It is never present while the status is stale.
    staged: Option<Staged>,
}

/// What the current welcome said.
struct Link {
    epoch: String,
    door: Door,
    capabilities: Vec<Capability>,
}

struct Staged {
    at: Resume,
    parts: u64,
    next: u64,
    batch: Batch,
}

impl Model {
    /// Installs one host frame.
    ///
    /// `Ok(Some(frame))` is the acknowledgement of a completely installed cursor, ready to send.
    /// `Err` means that this connection can no longer be followed. The earlier rows stay, and the
    /// app should reconnect, since every connection starts with a complete snapshot. Each break is
    /// reported once.
    ///
    /// Replies to requests are left to the caller. Frames that arrive after
    /// [`disconnect`](Self::disconnect) are ignored until the next welcome.
    pub fn apply(&mut self, frame: HostFrame) -> Result<Option<ClientFrame>, Fault> {
        let installed = match frame {
            HostFrame::Welcome {
                epoch,
                door,
                capabilities,
                ..
            } => {
                self.link = Some(Link {
                    epoch,
                    door,
                    capabilities,
                });
                self.staged = None;
                self.status = Status::Syncing;
                return Ok(None);
            }
            _ if self.link.is_none() => return Ok(None),
            // Only a new snapshot ends a stale view. The rest of a broken sequence is skipped.
            HostFrame::Snapshot { part: 1.., .. } | HostFrame::Delta { .. }
                if matches!(self.status, Status::Stale(_)) =>
            {
                return Ok(None);
            }
            HostFrame::Snapshot {
                epoch,
                cursor,
                part,
                parts,
                rows,
            } => self.stage(Resume { epoch, cursor }, part, parts, rows),
            HostFrame::Delta {
                epoch,
                from,
                to,
                changes,
            } => {
                let from = Resume {
                    epoch,
                    cursor: from,
                };
                self.change(from, to, changes).map(|()| true)
            }
            HostFrame::Resync { .. } => {
                self.staged = None;
                self.status = Status::Stale(Fault::Resync);
                return Ok(None);
            }
            HostFrame::Accepted { .. }
            | HostFrame::Refused { .. }
            | HostFrame::Rows { .. }
            | HostFrame::BlobPart { .. } => return Ok(None),
        };
        match installed {
            Ok(true) => {
                self.status = Status::Live;
                Ok(self.held.as_ref().map(|held| ClientFrame::Ack {
                    cursor: held.cursor.clone(),
                }))
            }
            Ok(false) => Ok(None),
            Err(fault) => {
                self.staged = None;
                self.status = Status::Stale(fault);
                Err(fault)
            }
        }
    }

    /// Call when the connection closes. The rows stay readable.
    pub fn disconnect(&mut self) {
        self.link = None;
        self.staged = None;
        self.status = Status::Offline;
    }

    pub fn status(&self) -> Status {
        self.status
    }

    /// Whether commands can be built. Anything else should look stale.
    pub fn is_live(&self) -> bool {
        self.status == Status::Live
    }

    /// The installed position, for the next hello. `None` means that nothing was ever loaded.
    pub fn resume(&self) -> Option<&Resume> {
        self.held.as_ref()
    }

    pub fn door(&self) -> Option<Door> {
        self.link.as_ref().map(|link| link.door)
    }

    /// What the connected host reports. Anything it does not list is absent.
    pub fn capability(&self, id: &str) -> CapabilityState {
        self.link
            .as_ref()
            .and_then(|link| link.capabilities.iter().find(|found| found.id == id))
            .map_or(CapabilityState::Absent, |found| found.state)
    }

    /// All tasks. A task keeps its place through updates and snapshots, and new ones go last.
    pub fn tasks(&self) -> &[Task] {
        &self.view.tasks.rows
    }

    pub fn task(&self, id: &str) -> Option<&Task> {
        self.view.tasks.get(id)
    }

    pub fn supports_layout(&self) -> bool {
        self.is_live()
            && self.door() == Some(Door::Person)
            && self.capability(LAYOUT_CAPABILITY) == CapabilityState::Proven
    }

    pub fn layout(&self, task: &str) -> Option<&Layout> {
        self.view.layouts.get(task)
    }

    /// Whether the host takes context beside the words. Without this a client puts it into them.
    pub fn supports_tray(&self) -> bool {
        self.door() == Some(Door::Person)
            && self.capability(TRAY_CAPABILITY) == CapabilityState::Proven
    }

    /// The context that the models of this task read beside its request. `None` means that there
    /// is none, or that an older host put it into the request itself.
    pub fn trays(&self, task: &str) -> Option<&TrayRow> {
        self.view.trays.get(task)
    }

    pub fn repos(&self) -> &[Repo] {
        &self.view.repos.rows
    }

    pub fn repo(&self, id: &str) -> Option<&Repo> {
        self.view.repos.get(id)
    }

    pub fn routes(&self) -> &[Route] {
        &self.view.routes.rows
    }

    pub fn route(&self, id: &str) -> Option<&Route> {
        self.view.routes.get(id)
    }

    /// Keep the message editor open while a ticket exists. Drafting never sends anything.
    pub fn can_draft_follow_up(&self, task: &Task) -> bool {
        Self::open_for_message(task)
            && (self.supports_follow_up()
                || self.allows_queue(task)
                || (task.queued.is_some() && self.supports_queue()))
    }

    pub fn supports_follow_up(&self) -> bool {
        self.door() == Some(Door::Person)
            && self.capability(FOLLOW_UP_CAPABILITY) == CapabilityState::Proven
    }

    fn open_for_message(task: &Task) -> bool {
        !task.stop_requested
            && task.decision.is_none()
            && !task.runs.iter().any(|run| run.flow == Flow::Apply)
            && !matches!(
                (&task.candidate, &task.applied),
                (Some(candidate), Some(applied)) if candidate.digest == applied.candidate
            )
            && matches!(
                task.phase,
                Phase::Starting | Phase::Working | Phase::Checking | Phase::Review | Phase::Failed
            )
    }

    pub fn allows_follow_up(&self, task: &Task) -> bool {
        task.queued.is_none() && self.supports_follow_up() && Self::open_for_message(task)
    }

    pub fn supports_queue(&self) -> bool {
        self.door() == Some(Door::Person)
            && self.capability(QUEUE_CAPABILITY) == CapabilityState::Proven
    }

    /// Only an active attempt, check or review can receive a deferred instruction.
    /// The host still verifies the plan and source references in its transaction.
    pub fn allows_queue(&self, task: &Task) -> bool {
        task.queued.is_none() && self.queue_open(task)
    }

    pub fn allows_replace_queued(&self, task: &Task) -> bool {
        task.queued.as_ref().is_some_and(|next| !next.held) && self.queue_open(task)
    }

    fn queue_open(&self, task: &Task) -> bool {
        self.supports_queue()
            && Self::open_for_message(task)
            && task.problem.is_none()
            && matches!(task.phase, Phase::Starting | Phase::Working | Phase::Checking)
            // An earlier attempt can still be stopping while its replacement works.
            // An unknown outcome on either attempt blocks the whole task.
            && !task.runs.iter().any(|run| run.status == RunStatus::Unknown)
            && task
                .runs
                .iter()
                .any(|run| !run.withdrawn && run.revision == task.revision)
            && !matches!(task.evidence.label, Label::Failed | Label::Consistent)
            && task.evidence.consistent == 0
            && task.proofs.iter().all(|proof| {
                matches!(proof.verdict, None | Some(Verdict::Passed))
            })
    }

    /// Validate an edit without building a frame on each keystroke. A different ticket
    /// in the same revision is a different message, even if the wording is identical.
    pub fn check_replacement(
        &self,
        expect: &Subject,
        ticket: &str,
        route: &str,
        text: &str,
    ) -> Result<(), Rejection> {
        if !self.is_live() {
            return Err(Rejection::NotLive);
        }
        self.check_queue_capability()?;
        let task = self.bound(expect)?;
        if task
            .queued
            .as_ref()
            .is_none_or(|q| q.id != ticket || q.held)
        {
            return Err(Rejection::Changed);
        }
        if !self.queue_open(task) {
            return Err(Rejection::QueueClosed);
        }
        self.check_message(task, route, text)
    }

    /// Builds the frame for a command, or says why the current rows rule it out.
    ///
    /// Reuse `req` only to repeat identical content. `studio_wire::encode_client` checks its
    /// spelling. The debug output of the frame contains the person's text, so do not log it.
    pub fn command(
        &self,
        req: impl Into<String>,
        command: Command<'_>,
    ) -> Result<ClientFrame, Rejection> {
        if !self.is_live() {
            return Err(Rejection::NotLive);
        }
        let (tag, payload, expect) = match command {
            Command::Start {
                repo,
                base,
                route,
                text,
            } => {
                self.check_base(repo, base)?;
                self.check_scope(route, text)?;
                let payload = json!({
                    "text": text, "repo": repo, "base": base, "route": route, "branch": AUTO_BRANCH
                });
                ("task.start", payload, None)
            }
            Command::Revise {
                expect,
                route,
                text,
            } => {
                self.unqueued(&expect)?;
                self.check_scope(route, text)?;
                let payload = json!({ "text": text, "route": route });
                ("task.revise", payload, Some(expect))
            }
            Command::FollowUp {
                expect,
                route,
                text,
            } => {
                let task = self.unqueued(&expect)?;
                if self.door() != Some(Door::Person) {
                    return Err(Rejection::PersonOnly);
                }
                if self.capability(FOLLOW_UP_CAPABILITY) != CapabilityState::Proven {
                    return Err(Rejection::FollowUpUnavailable);
                }
                if !self.allows_follow_up(task) {
                    return Err(Rejection::FollowUpClosed);
                }
                self.check_message(task, route, text)?;
                let payload = json!({ "text": text, "route": route });
                (FOLLOW_UP_CAPABILITY, payload, Some(expect))
            }
            Command::Queue {
                expect,
                route,
                text,
            } => {
                self.check_queue_capability()?;
                let task = self.unqueued(&expect)?;
                if !self.allows_queue(task) {
                    return Err(Rejection::QueueClosed);
                }
                self.check_message(task, route, text)?;
                let payload = json!({ "text": text, "route": route });
                (QUEUE_CAPABILITY, payload, Some(expect))
            }
            Command::ReplaceQueued {
                expect,
                ticket,
                route,
                text,
            } => {
                self.check_replacement(&expect, ticket, route, text)?;
                let payload = json!({ "text": text, "ticket": ticket, "route": route });
                ("task.replace_queued", payload, Some(expect))
            }
            Command::Unqueue { expect, ticket } => {
                self.check_queue_capability()?;
                let task = self.bound(&expect)?;
                if task.queued.as_ref().is_none_or(|next| next.id != ticket) {
                    return Err(Rejection::Changed);
                }
                ("task.unqueue", json!({ "ticket": ticket }), Some(expect))
            }
            Command::Layout {
                expect,
                version,
                blocks,
            } => {
                if self.door() != Some(Door::Person) {
                    return Err(Rejection::PersonOnly);
                }
                if !self.supports_layout() {
                    return Err(Rejection::LayoutUnavailable);
                }
                self.bound(&expect)?;
                if self.layout(&expect.task).map_or(0, |row| row.rev) != version {
                    return Err(Rejection::Changed);
                }
                LayoutBlock::parse(blocks).ok_or(Rejection::InvalidLayout)?;
                (
                    LAYOUT_CAPABILITY,
                    json!({ "version": version, "blocks": blocks }),
                    Some(expect),
                )
            }
            Command::Stop { expect } => {
                self.task(&expect.task).ok_or(Rejection::TaskMissing)?;
                ("task.stop", json!({}), Some(expect))
            }
            Command::Recheck { expect, candidate } => {
                self.sealed(&expect, candidate)?;
                let payload = json!({ "candidate": candidate });
                ("task.recheck", payload, Some(expect))
            }
            Command::Propose { expect, candidate } => {
                let task = self.sealed(&expect, candidate)?;
                if let Some(code) = &task.blocked {
                    return Err(Rejection::Blocked(code.clone()));
                }
                let payload = json!({ "candidate": candidate, "branch": task.branch });
                ("task.propose", payload, Some(expect))
            }
            Command::Deny { expect, decision } => {
                self.open(&expect, decision)?;
                let payload = json!({ "decision": decision });
                ("task.deny", payload, Some(expect))
            }
            Command::Press {
                expect,
                decision,
                subject,
            } => {
                if self.door() != Some(Door::Person) {
                    return Err(Rejection::PersonOnly);
                }
                if self.open(&expect, decision)?.subject != subject {
                    return Err(Rejection::Changed);
                }
                return Ok(ClientFrame::Press {
                    req: req.into(),
                    decision: decision.into(),
                    subject: subject.into(),
                });
            }
            Command::WithTray { tray, command } => {
                return self.with_tray(req.into(), tray, *command);
            }
        };
        Ok(ClientFrame::Submit {
            req: req.into(),
            tag: tag.into(),
            payload,
            expect,
        })
    }

    /// The frame of the inner command with the attachment in a field of its own. The words are
    /// checked exactly as without one.
    fn with_tray(
        &self,
        req: String,
        tray: &TrayContents,
        command: Command<'_>,
    ) -> Result<ClientFrame, Rejection> {
        let task = match &command {
            Command::Start { .. } => None,
            Command::FollowUp { expect, .. } | Command::Queue { expect, .. } => {
                Some(expect.task.clone())
            }
            _ => return Err(Rejection::TrayInvalid),
        };
        let mut frame = self.command(req, command)?;
        if self.door() != Some(Door::Person) {
            return Err(Rejection::PersonOnly);
        }
        if !self.supports_tray() {
            return Err(Rejection::TrayUnavailable);
        }
        let bytes = tray.check()?;
        let held = task.and_then(|id| self.trays(&id));
        if held.is_some_and(|row| !row.has_room(bytes)) {
            return Err(Rejection::TrayFull);
        }
        if let ClientFrame::Submit { payload, .. } = &mut frame
            && let Some(fields) = payload.as_object_mut()
        {
            fields.insert("tray".into(), tray.json());
            return Ok(frame);
        }
        Err(Rejection::TrayInvalid)
    }

    /// Builds the frame for a lookup, or says why the current rows rule it out.
    ///
    /// A host that cannot answer refuses it with `unknown_tag`. One that can lists `repo.read` as
    /// proven, which [`capability`](Self::capability) reports. Earlier requests need
    /// [`HISTORY_CAPABILITY`] instead and installed views need [`APPS_CAPABILITY`]. A host without
    /// them is not asked at all.
    pub fn lookup(&self, req: String, query: &Lookup) -> Result<ClientFrame, Rejection> {
        if !self.is_live() {
            return Err(Rejection::NotLive);
        }
        if self.door() != Some(Door::Person) {
            return Err(Rejection::PersonOnly);
        }
        self.check_lookup(query)?;
        let (name, args, limit) = match query {
            Lookup::Files { repo, base, filter } => {
                if filter.len() > MAX_FILTER_BYTES {
                    return Err(Rejection::FilterTooLong);
                }
                let args = json!({ "repo": repo, "base": base, "filter": filter });
                ("repo.files", args, MAX_FOUND_PATHS as u64)
            }
            Lookup::Text { repo, base, path } => {
                if !is_path(path) {
                    return Err(Rejection::PathInvalid);
                }
                let args = json!({ "repo": repo, "base": base, "path": path });
                ("repo.text", args, 1)
            }
            Lookup::Request { task, revision } => {
                if self.capability(HISTORY_CAPABILITY) != CapabilityState::Proven {
                    return Err(Rejection::HistoryUnavailable);
                }
                let args = json!({ "task": task, "revision": revision });
                ("task.request", args, 1)
            }
            Lookup::Apps => ("studio.views", json!({}), 1),
        };
        Ok(ClientFrame::Read {
            req,
            query: name.into(),
            args,
            limit,
        })
    }

    /// Whether the repository is still ready at the commit that a lookup names, or the task is
    /// still listed with the revision. Ask again before using an answer, because the rows can
    /// change while the host reads. A newer revision does not outdate an earlier request, which
    /// never changes.
    ///
    /// For [`Lookup::Apps`] this checks everything that a question needs, which is a live view, a
    /// person and a host with installed views. Show the way to them only while it passes.
    pub fn check_lookup(&self, query: &Lookup) -> Result<(), Rejection> {
        match query {
            Lookup::Files { repo, base, .. } | Lookup::Text { repo, base, .. } => {
                self.check_base(repo, base)
            }
            Lookup::Request { task, revision } => {
                let newest = self.task(task).ok_or(Rejection::TaskMissing)?.revision;
                if !(1..=newest).contains(revision) {
                    return Err(Rejection::Changed);
                }
                Ok(())
            }
            Lookup::Apps if !self.is_live() => Err(Rejection::NotLive),
            Lookup::Apps if self.door() != Some(Door::Person) => Err(Rejection::PersonOnly),
            Lookup::Apps => match self.capability(APPS_CAPABILITY) {
                CapabilityState::Proven => Ok(()),
                _ => Err(Rejection::AppsUnavailable),
            },
        }
    }

    fn check_base(&self, repo: &str, base: &str) -> Result<(), Rejection> {
        let found = self.repo(repo).filter(|found| found.ready);
        if found.ok_or(Rejection::RepoUnavailable)?.base != base {
            return Err(Rejection::Changed);
        }
        Ok(())
    }

    fn bound(&self, expect: &Subject) -> Result<&Task, Rejection> {
        let task = self.task(&expect.task).ok_or(Rejection::TaskMissing)?;
        if task.revision != expect.revision {
            return Err(Rejection::Changed);
        }
        Ok(task)
    }

    fn unqueued(&self, expect: &Subject) -> Result<&Task, Rejection> {
        let task = self.bound(expect)?;
        if task.queued.is_some() {
            return Err(Rejection::QueuePending);
        }
        Ok(task)
    }

    fn sealed(&self, expect: &Subject, candidate: &str) -> Result<&Task, Rejection> {
        let task = self.unqueued(expect)?;
        match &task.candidate {
            Some(sealed) if sealed.digest == candidate => Ok(task),
            _ => Err(Rejection::Changed),
        }
    }

    fn open(&self, expect: &Subject, decision: &str) -> Result<&Decision, Rejection> {
        let open = self.bound(expect)?.decision.as_ref();
        open.filter(|open| open.id == decision)
            .ok_or(Rejection::DecisionClosed)
    }

    fn check_queue_capability(&self) -> Result<(), Rejection> {
        if self.door() != Some(Door::Person) {
            return Err(Rejection::PersonOnly);
        }
        if !self.supports_queue() {
            return Err(Rejection::QueueUnavailable);
        }
        Ok(())
    }

    fn check_message(&self, task: &Task, route: &str, text: &str) -> Result<(), Rejection> {
        self.check_scope(route, text)?;
        if task.plan.route.id != route
            || self
                .route(route)
                .is_none_or(|r| r.provider != task.plan.route.provider)
        {
            return Err(Rejection::Changed);
        }
        if text.contains("[Source ") {
            return Err(Rejection::FollowUpSource);
        }
        if task.text.len() + FOLLOW_UP_SEPARATOR.len() + text.len() > MAX_TEXT_BYTES {
            return Err(Rejection::TextTooLong);
        }
        Ok(())
    }

    fn check_scope(&self, route: &str, text: &str) -> Result<(), Rejection> {
        let route = self.route(route).filter(|route| route.ready);
        let role = route.ok_or(Rejection::RouteUnavailable)?.role;
        if !matches!(role, Role::Build | Role::Ui) {
            return Err(Rejection::RouteRole);
        }
        if text.len() > MAX_TEXT_BYTES {
            return Err(Rejection::TextTooLong);
        }
        // The host trims as JavaScript does, which also removes a byte order mark.
        if text.chars().all(|c| c.is_whitespace() || c == '\u{feff}') {
            return Err(Rejection::TextMissing);
        }
        Ok(())
    }

    fn check_epoch(&self, epoch: &str) -> Result<(), Fault> {
        match &self.link {
            Some(link) if link.epoch == epoch => Ok(()),
            _ => Err(Fault::Epoch),
        }
    }

    /// Builds a snapshot aside. Returns true once its last part has replaced the view.
    fn stage(&mut self, at: Resume, part: u64, parts: u64, rows: Vec<Row>) -> Result<bool, Fault> {
        self.check_epoch(&at.epoch)?;
        self.status = Status::Syncing;
        let partial = self.staged.take();
        let mut staged = if part == 0 {
            Staged {
                at,
                parts,
                next: 0,
                batch: Batch::default(),
            }
        } else {
            partial
                .filter(|held| held.at == at && held.parts == parts && held.next == part)
                .ok_or(Fault::Gap)?
        };
        for row in rows {
            staged
                .batch
                .push(&row.table, row.id, row.rev, Some(row.row))?;
        }
        staged.next += 1;
        if staged.next < parts {
            self.staged = Some(staged);
            return Ok(false);
        }
        let Staged { at, batch, .. } = staged;
        self.view = View {
            tasks: self.view.tasks.replaced(batch.tasks)?,
            layouts: self.view.layouts.replaced(batch.layouts)?,
            trays: self.view.trays.replaced(batch.trays)?,
            repos: self.view.repos.replaced(batch.repos)?,
            routes: self.view.routes.replaced(batch.routes)?,
        };
        self.held = Some(at);
        Ok(true)
    }

    /// Applies all of a delta or none of it.
    fn change(&mut self, from: Resume, to: String, changes: Vec<Change>) -> Result<(), Fault> {
        self.check_epoch(&from.epoch)?;
        if self.staged.is_some() || self.held.as_ref() != Some(&from) {
            return Err(Fault::Gap);
        }
        let mut batch = Batch::default();
        for change in changes {
            batch.push(&change.table, change.id, change.rev, change.row)?;
        }
        self.view.tasks.check_room(&batch.tasks)?;
        self.view.layouts.check_room(&batch.layouts)?;
        self.view.trays.check_room(&batch.trays)?;
        self.view.repos.check_room(&batch.repos)?;
        self.view.routes.check_room(&batch.routes)?;
        // Nothing below can fail, so the tables and the cursor move together.
        self.view.tasks.edit(batch.tasks);
        self.view.layouts.edit(batch.layouts);
        self.view.trays.edit(batch.trays);
        self.view.repos.edit(batch.repos);
        self.view.routes.edit(batch.routes);
        self.held = Some(Resume {
            epoch: from.epoch,
            cursor: to,
        });
        Ok(())
    }
}

#[derive(Default)]
struct View {
    tasks: Table<Task>,
    layouts: Table<Layout>,
    trays: Table<TrayRow>,
    repos: Table<Repo>,
    routes: Table<Route>,
}

/// A validated change. `None` removes the row.
struct Edit<T> {
    id: String,
    row: Option<T>,
}

/// Validated changes that are not visible yet.
#[derive(Default)]
struct Batch {
    tasks: Vec<Edit<Task>>,
    layouts: Vec<Edit<Layout>>,
    trays: Vec<Edit<TrayRow>>,
    repos: Vec<Edit<Repo>>,
    routes: Vec<Edit<Route>>,
}

impl Batch {
    fn push(
        &mut self,
        table: &str,
        id: String,
        rev: u64,
        row: Option<JsonObject>,
    ) -> Result<(), Fault> {
        match table {
            Task::TABLE => read_into(&mut self.tasks, id, rev, row),
            Layout::TABLE if row.is_none() => Err(Fault::Row(Layout::TABLE)),
            Layout::TABLE => read_into(&mut self.layouts, id, rev, row),
            // What a model reads must never leave the view silently.
            TrayRow::TABLE if row.is_none() => Err(Fault::Row(TrayRow::TABLE)),
            TrayRow::TABLE => read_into(&mut self.trays, id, rev, row),
            Repo::TABLE => read_into(&mut self.repos, id, rev, row),
            Route::TABLE => read_into(&mut self.routes, id, rev, row),
            // The protocol lets a host publish tables that this client does not know.
            _ => Ok(()),
        }
    }
}

fn read_into<T: Record>(
    edits: &mut Vec<Edit<T>>,
    id: String,
    rev: u64,
    row: Option<JsonObject>,
) -> Result<(), Fault> {
    if edits.len() >= T::LIMIT {
        return Err(Fault::Limit);
    }
    let row = row
        .map(|row| rows::read(&id, rev, row).ok_or(Fault::Row(T::TABLE)))
        .transpose()?;
    edits.push(Edit { id, row });
    Ok(())
}

/// Rows in a stable order with their places by identity.
struct Table<T> {
    rows: Vec<T>,
    index: HashMap<String, usize>,
}

impl<T> Default for Table<T> {
    fn default() -> Self {
        Self {
            rows: Vec::new(),
            index: HashMap::new(),
        }
    }
}

impl<T: Record> Table<T> {
    fn get(&self, id: &str) -> Option<&T> {
        self.rows.get(*self.index.get(id)?)
    }

    /// The table after a complete snapshot. Rows that were already listed keep their order.
    fn replaced(&self, edits: Vec<Edit<T>>) -> Result<Self, Fault> {
        let mut rows: Vec<T> = edits.into_iter().filter_map(|edit| edit.row).collect();
        let place = |row: &T| self.index.get(row.id()).copied().unwrap_or(usize::MAX);
        rows.sort_by_cached_key(place);
        let mut index = HashMap::with_capacity(rows.len());
        for (at, row) in rows.iter().enumerate() {
            index.insert(row.id().to_owned(), at);
        }
        // Two parts named the same row, so neither version can be trusted.
        if index.len() < rows.len() {
            return Err(Fault::Row(T::TABLE));
        }
        Ok(Self { rows, index })
    }

    fn check_room(&self, edits: &[Edit<T>]) -> Result<(), Fault> {
        let (mut added, mut removed) = (0, 0);
        for edit in edits {
            match (self.index.contains_key(&edit.id), &edit.row) {
                (false, Some(_)) => added += 1,
                (true, None) => removed += 1,
                _ => {}
            }
        }
        if self.rows.len() + added > T::LIMIT + removed {
            return Err(Fault::Limit);
        }
        Ok(())
    }

    /// Touches only the named rows, unless a removal has to close the space it leaves.
    fn edit(&mut self, edits: Vec<Edit<T>>) {
        let mut first_removed = usize::MAX;
        for Edit { id, row } in edits {
            match (self.index.get(&id).copied(), row) {
                (Some(at), Some(row)) => self.rows[at] = row,
                (Some(at), None) => {
                    self.index.remove(&id);
                    first_removed = first_removed.min(at);
                }
                (None, Some(row)) => {
                    self.index.insert(id, self.rows.len());
                    self.rows.push(row);
                }
                (None, None) => {}
            }
        }
        if first_removed == usize::MAX {
            return;
        }
        self.rows.retain(|row| self.index.contains_key(row.id()));
        for (at, row) in self.rows.iter().enumerate().skip(first_removed) {
            if let Some(place) = self.index.get_mut(row.id()) {
                *place = at;
            }
        }
    }
}
