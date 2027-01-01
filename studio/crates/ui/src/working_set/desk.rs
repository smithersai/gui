//! The page's Working Set: every durable part in one bounded JSON object, plus the pure glue that
//! the page drives.
//!
//! The port stores [`Desk::to_value`] as the `state` of `working-set.json` and hands it back on
//! the next start, where [`Desk::restore`] reads it. Stored state is untrusted, so each part is
//! decoded on its own and a damaged part costs only itself.
//!
//! Durable: item states and digests, list cursors and history, review notes, personal list
//! settings, the traversal scope and label alphabet, the views kept beside Lists and Tray, Tray
//! presets and the default budget, the edit set of each task's last send, repository rule
//! acknowledgements, personal captures, compare preferences and the layout overlay. Ephemeral:
//! Trays, file text, scans, plans and the optional rules turned on for one send.
//!
//! Nothing here sends. [`Desk::compose`] gives the exact text that the composer's existing Send
//! carries, and [`Desk::settle`] runs only after the host accepted that send.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use serde_json::{Map, Value, json};

use super::Spec;
use super::capture::{self, Capture, Scan};
use super::compare::{Comparison, Preferences};
use super::items::{
    self, Board, Dismiss, Finding, ListSpec, Location, Outcome, Scope, Severity, Source, Stop,
};
use super::overlay::Overlay;
use super::port::{self, Discovery, Kind as FileKind, Origin as FileOrigin, Storage};
use super::recipes::{Catalog, RecipeFile, Source as RecipeSource};
use super::rules::{self, Resolution, RuleAcks, RuleFile, RuleSet};
use super::tray::{self, Block, BlockKind, Manifest, Presets, Role, SentBoundary, Tray};

/// A task id, or `None` for the unsent new work.
pub type Key = Option<String>;

/// Personal captures kept at once.
pub const MAX_CAPTURES: usize = capture::MAX_CAPTURES;
/// Characters in a label alphabet.
pub const MAX_ALPHABET: usize = 32;
/// Lists with personal settings.
pub const MAX_SETTINGS: usize = 64;

/// The panel's secondary views by stored name. Lists and Tray are always in reach, so they are
/// not a choice.
pub const VIEWS: [&str; 5] = ["recipes", "capture", "compare", "aside", "layout"];

/// Task A's overlaps with the tasks it was compared with.
pub const COMPARE_LIST: &str = "compare";

/// The list that holds the rows of one capture.
pub fn capture_list(capture: &Capture) -> String {
    format!("capture:{}", capture.id)
}

/// A person's own choices for one list, over the Surface's or Studio's defaults.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ListSettings {
    pub dismiss: Option<Dismiss>,
    /// Severities that never raise a badge. `None` keeps the list's own.
    pub silent: Option<Vec<Severity>>,
}

impl ListSettings {
    fn to_value(&self) -> Value {
        json!({ "dismiss": self.dismiss, "silent": self.silent })
    }

    fn restore(value: &Value) -> Option<Self> {
        let dismiss = match value.get("dismiss") {
            None | Some(Value::Null) => None,
            Some(v) => Some(serde_json::from_value(v.clone()).ok()?),
        };
        let silent = match value.get("silent") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let mut list: Vec<Severity> = serde_json::from_value(v.clone()).ok()?;
                list.sort_unstable();
                list.dedup();
                Some(list)
            }
        };
        Some(Self { dismiss, silent })
    }
}

/// What a confirmed capture did to its list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Published {
    pub new: usize,
    pub repeated: usize,
    pub changed: usize,
    pub resolved: usize,
    pub refused: usize,
}

/// What one send took from a Tray, kept with that send until the host answers. The Tray stays
/// open while the send is in flight, so [`Desk::settle`] takes out only the entries that are
/// still exactly as they left. What the person gathers or changes meanwhile waits for the next
/// send, and a refused send takes nothing out at all.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Carried {
    pub manifest: Manifest,
    /// Every file when the send left, excluded ones too: its path, its role and the sha256 of
    /// the approved text it held, if any. A file read again or gathered back with other text is
    /// not the one that left.
    files: Vec<(String, Role, Option<String>)>,
    /// Every block except rules, which follow the files and are matched again.
    blocks: Vec<Block>,
    /// The optional rules that were on for this send.
    enabled: BTreeSet<String>,
}

/// Whether a Tray adds anything to a send: a sent file, or an included block that is not a rule.
/// Rules only ride with something else.
fn carries(tray: &Tray) -> bool {
    tray.files().iter().any(|f| f.role.is_sent())
        || tray
            .blocks()
            .iter()
            .any(|b| b.included && b.kind != BlockKind::Rule)
}

/// Every durable part of the Working Set, plus the ephemeral Trays of this window.
#[derive(Clone, Debug, Default)]
pub struct Desk {
    pub board: Board,
    trays: BTreeMap<Key, Tray>,
    pub presets: Presets,
    /// The budget that a new Tray starts with.
    pub budget: Option<usize>,
    sent: BTreeMap<String, SentBoundary>,
    pub acks: RuleAcks,
    pub overlay: Overlay,
    pub prefer: Preferences,
    /// The person's own captures, beside the Surface's.
    pub captures: Vec<Capture>,
    pub scope: Scope,
    /// Label characters. Empty uses [`super::reach::ALPHABET`].
    pub alphabet: String,
    /// The [`VIEWS`] that the person keeps beside Lists and Tray. The others stay under More.
    views: BTreeSet<String>,
    settings: BTreeMap<String, ListSettings>,
    /// Optional rules turned on for the next send of each Tray. Ephemeral.
    enabled: BTreeMap<Key, BTreeSet<String>>,
    dirty: bool,
}

impl Desk {
    /// Reads what [`Desk::to_value`] wrote. Each part is checked on its own.
    pub fn restore(state: &Value) -> Self {
        let get = |name: &str| state.get(name).unwrap_or(&Value::Null);
        let mut desk = Self {
            board: Board::restore(get("board")),
            presets: Presets::decode(get("presets")),
            budget: get("budget")
                .as_u64()
                .and_then(|b| usize::try_from(b).ok())
                .filter(|b| (1..=tray::MAX_BUDGET).contains(b)),
            acks: RuleAcks::from_json(get("rules")),
            overlay: Overlay::from_value(get("overlay").clone()),
            prefer: Preferences::restore(get("compare")),
            scope: serde_json::from_value(get("scope").clone()).unwrap_or_default(),
            alphabet: get("alphabet")
                .as_str()
                .filter(|a| a.len() <= MAX_ALPHABET && a.chars().all(|c| c.is_ascii_graphic()))
                .unwrap_or_default()
                .to_owned(),
            views: get("views")
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|view| VIEWS.contains(view))
                .map(str::to_owned)
                .collect(),
            ..Self::default()
        };
        if let Scope::Task(id) = &desk.scope
            && !items::is_id(id)
        {
            desk.scope = Scope::All;
        }
        for (task, boundary) in get("sent").as_object().into_iter().flatten() {
            if items::is_id(task)
                && desk.sent.len() < items::MAX_TASKS
                && let Some(boundary) = SentBoundary::decode(boundary)
            {
                desk.sent.insert(task.clone(), boundary);
            }
        }
        for entry in get("captures").as_array().into_iter().flatten() {
            if desk.captures.len() >= MAX_CAPTURES {
                break;
            }
            if let Ok(capture) = Capture::parse(entry)
                && desk.captures.iter().all(|c| c.id != capture.id)
            {
                desk.captures.push(capture);
            }
        }
        for (list, settings) in get("lists").as_object().into_iter().flatten() {
            if items::is_id(list)
                && desk.settings.len() < MAX_SETTINGS
                && let Some(settings) = ListSettings::restore(settings)
            {
                desk.settings.insert(list.clone(), settings);
            }
        }
        desk
    }

    /// The document to store. It stays within [`port::MAX_STATE_BYTES`]: past it, the tasks that
    /// were touched least recently leave first.
    pub fn to_value(&mut self) -> Value {
        self.sent
            .retain(|task, _| self.board.tasks.contains_key(task));
        loop {
            let value = self.document();
            let size = serde_json::to_vec(&value).map_or(usize::MAX, |bytes| bytes.len());
            if size <= port::MAX_STATE_BYTES || self.board.tasks.len() <= 1 {
                return value;
            }
            let mut touched: Vec<(u64, String)> = self
                .board
                .tasks
                .iter()
                .map(|(id, desk)| (desk.touched, id.clone()))
                .collect();
            touched.sort_unstable();
            let drop = touched.len().div_ceil(2);
            for (_, id) in touched.into_iter().take(drop) {
                self.board.tasks.remove(&id);
                self.sent.remove(&id);
            }
        }
    }

    fn document(&self) -> Value {
        let mut out = Map::new();
        out.insert("board".into(), self.board.to_value());
        out.insert("presets".into(), self.presets.encode());
        if let Some(budget) = self.budget {
            out.insert("budget".into(), json!(budget));
        }
        let sent: Map<String, Value> = self
            .sent
            .iter()
            .filter_map(|(task, b)| Some((task.clone(), serde_json::to_value(b).ok()?)))
            .collect();
        out.insert("sent".into(), Value::Object(sent));
        out.insert(
            "rules".into(),
            serde_json::to_value(&self.acks).unwrap_or_default(),
        );
        out.insert("overlay".into(), self.overlay.to_value());
        out.insert("compare".into(), self.prefer.to_value());
        out.insert(
            "captures".into(),
            Value::Array(self.captures.iter().map(Capture::to_json).collect()),
        );
        out.insert(
            "scope".into(),
            serde_json::to_value(&self.scope).unwrap_or_default(),
        );
        if !self.alphabet.is_empty() {
            out.insert("alphabet".into(), json!(self.alphabet));
        }
        if !self.views.is_empty() {
            out.insert("views".into(), json!(self.views));
        }
        let lists: Map<String, Value> = self
            .settings
            .iter()
            .map(|(id, s)| (id.clone(), s.to_value()))
            .collect();
        out.insert("lists".into(), Value::Object(lists));
        Value::Object(out)
    }

    /// Something durable changed since the last save.
    pub fn touch(&mut self) {
        self.dirty = true;
    }

    /// Whether something changed since the page last asked. It resets, so each change is handed
    /// to [`Saving::due`] once, which keeps it unsaved until the port accepts a save.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    /// Whether the person keeps this secondary view beside Lists and Tray.
    pub fn keeps_view(&self, view: &str) -> bool {
        self.views.contains(view)
    }

    /// Keeps a secondary view beside Lists and Tray, or puts it back under More. A name that is
    /// not one of [`VIEWS`] changes nothing.
    pub fn keep_view(&mut self, view: &str, keep: bool) {
        let changed = if keep {
            VIEWS.contains(&view) && self.views.insert(view.to_owned())
        } else {
            self.views.remove(view)
        };
        self.dirty |= changed;
    }

    // Lists.

    /// A list's spec with the person's own settings on top.
    pub fn spec_for(&self, mut spec: ListSpec) -> ListSpec {
        if let Some(settings) = self.settings.get(&spec.id) {
            if let Some(dismiss) = settings.dismiss {
                spec.dismiss = dismiss;
            }
            if let Some(silent) = &settings.silent {
                spec.silent.clone_from(silent);
            }
        }
        spec
    }

    pub fn settings(&self, list: &str) -> ListSettings {
        self.settings.get(list).cloned().unwrap_or_default()
    }

    /// Keeps a person's choice for a list in every task, and applies it at once.
    pub fn set_settings(&mut self, list: &str, settings: ListSettings) {
        if !items::is_id(list) {
            return;
        }
        if settings == ListSettings::default() {
            self.settings.remove(list);
        } else if self.settings.len() < MAX_SETTINGS || self.settings.contains_key(list) {
            self.settings.insert(list.to_owned(), settings);
        }
        let tasks: Vec<String> = self.board.tasks.keys().cloned().collect();
        for task in tasks {
            if let Some(spec) = self.board.list(&task, list).map(|l| l.spec.clone()) {
                let spec = self.spec_for(spec);
                self.board.ensure(&task, spec);
            }
        }
        self.dirty = true;
    }

    /// Adds a list to a task unless it already has this exact spec.
    fn ensure(&mut self, task: &str, spec: ListSpec) -> bool {
        let spec = self.spec_for(spec);
        if self
            .board
            .list(task, &spec.id)
            .is_some_and(|l| l.spec == spec)
        {
            return false;
        }
        let made = self.board.ensure(task, spec);
        self.dirty |= made;
        made
    }

    /// Syncs a task's attention from its projection: a pending decision, a failure, failed
    /// proofs and finished work. The attention spec of the active Surface, if it declares one,
    /// replaces Studio's. A quiet task gets no list. Answers whether anything changed.
    ///
    /// The snapshot's generation is the task revision even when it finds nothing, so an empty
    /// snapshot from an earlier revision that arrives late cannot resolve a newer decision.
    pub fn sync_attention(&mut self, task: &studio_model::Task, surface: &Spec) -> bool {
        let findings = items::attention(task);
        if findings.is_empty() && self.board.list(&task.id, items::ATTENTION).is_none() {
            return false;
        }
        let spec = surface
            .lists
            .iter()
            .find(|(l, _)| l.id == items::ATTENTION)
            .map(|(l, _)| ListSpec {
                sources: vec![Source::Attention],
                ..l.clone()
            })
            .unwrap_or_else(ListSpec::attention);
        let made = self.ensure(&task.id, spec);
        let sweep = items::Sweep {
            generation: Some(task.revision),
            ..items::Sweep::default()
        };
        let tally = self.board.sync_with(
            &task.id,
            items::ATTENTION,
            Source::Attention,
            findings,
            &sweep,
        );
        let changed =
            made || tally.new + tally.changed + tally.returned + tally.resolved + tally.stale > 0;
        self.dirty |= changed;
        changed
    }

    /// Forgets tasks that left a live projection.
    pub fn retain_tasks(&mut self, keep: impl Fn(&str) -> bool) {
        let before = self.board.tasks.len();
        self.board.retain_tasks(&keep);
        self.sent.retain(|task, _| keep(task));
        self.trays.retain(|key, _| key.as_deref().is_none_or(&keep));
        self.dirty |= self.board.tasks.len() != before;
    }

    /// Adds the Surface's lists to a task.
    pub fn ensure_lists(&mut self, task: &str, surface: &Spec) {
        for (spec, _) in &surface.lists {
            if spec.id != items::ATTENTION {
                self.ensure(task, spec.clone());
            }
        }
    }

    /// Reads a list's bound state pointer, which approved flows patch, and syncs the list to it.
    /// `None` when the pointer holds no array.
    pub fn harvest(
        &mut self,
        task: &str,
        list: &str,
        state: &Value,
        pointer: &str,
    ) -> Option<items::Tally> {
        let found = items::harvest(task, Source::State, state, pointer)?;
        let tally = self.board.sync(task, list, Source::State, found.findings);
        self.dirty |= tally != items::Tally::default();
        Some(tally)
    }

    /// Syncs task A's overlaps list to one comparison. Only this comparison's rows resolve, so
    /// the overlaps found against another task stay open. A row stored before keys named their
    /// other task has no owner, so it resolves here once. Neither change set nor review changes.
    pub fn sync_compare(&mut self, comparison: &Comparison) -> items::Tally {
        let Some(spec) = ListSpec::new(COMPARE_LIST, "Overlaps").map(|s| ListSpec {
            sources: vec![Source::Compare],
            ..s
        }) else {
            return items::Tally::default();
        };
        self.ensure(&comparison.a, spec);
        let owns = |key: &str| comparison.owns(key) || !key.starts_with("compare/");
        let sweep = items::Sweep {
            owns: Some(&owns),
            ..items::Sweep::default()
        };
        let findings = comparison.findings();
        let tally = self.board.sync_with(
            &comparison.a,
            COMPARE_LIST,
            Source::Compare,
            findings,
            &sweep,
        );
        self.dirty = true;
        tally
    }

    /// Publishes a scan that the person confirmed into the capture's list. An identical row
    /// counts up and keeps its state, a changed row reopens, and rows the scan no longer shows
    /// resolve unless the scan stopped at its limit. `root` turns absolute paths inside the
    /// repository into relative ones. Nothing runs.
    pub fn publish_scan(
        &mut self,
        task: &str,
        capture: &Capture,
        scan: &Scan,
        root: &str,
    ) -> Published {
        let list = capture_list(capture);
        let mut published = Published::default();
        let Some(spec) = ListSpec::new(&list, &capture.title).map(|s| ListSpec {
            sources: vec![Source::Capture],
            ..s
        }) else {
            published.refused = scan.rows.len();
            return published;
        };
        self.ensure(task, spec);
        for row in &scan.rows {
            let Some(finding) = finding_of(task, row, root) else {
                published.refused += 1;
                continue;
            };
            match self.board.publish(&list, finding) {
                Outcome::New => published.new += 1,
                Outcome::Repeated | Outcome::Returned => published.repeated += 1,
                Outcome::Changed => published.changed += 1,
                Outcome::Stale | Outcome::Refused => published.refused += 1,
            }
        }
        let open: Vec<String> = self
            .board
            .list(task, &list)
            .map(|l| {
                l.items
                    .values()
                    .filter(|i| !i.resolved)
                    .map(|i| i.key.clone())
                    .collect()
            })
            .unwrap_or_default();
        let refresh = capture.refresh(scan, open.iter().map(String::as_str));
        for key in refresh.resolved {
            if self.board.resolve(&Stop::new(task, &list, &key)) {
                published.resolved += 1;
            }
        }
        self.dirty = true;
        published
    }

    /// Saves a personal capture, replacing one with the same id.
    pub fn save_capture(&mut self, capture: Capture) -> Result<(), String> {
        let full = self.captures.len() >= MAX_CAPTURES;
        match self.captures.iter_mut().find(|c| c.id == capture.id) {
            Some(slot) => *slot = capture,
            None if full => {
                return Err(format!("Keep personal captures to {MAX_CAPTURES}."));
            }
            None => self.captures.push(capture),
        }
        self.dirty = true;
        Ok(())
    }

    // Tray.

    pub fn tray(&self, key: &Key) -> Option<&Tray> {
        self.trays.get(key)
    }

    /// The Tray of a task or of new work, made on first use with the default budget and the
    /// task's last sent edit set.
    pub fn tray_mut(&mut self, key: &Key) -> &mut Tray {
        let last = key.as_ref().and_then(|task| self.sent.get(task)).cloned();
        let budget = self.budget;
        self.trays.entry(key.clone()).or_insert_with(|| {
            let mut tray = Tray::new();
            tray.set_last_sent(last);
            let _ = tray.set_budget(budget);
            tray
        })
    }

    /// The edit set of the task's last accepted send.
    pub fn sent(&self, task: &str) -> Option<&SentBoundary> {
        self.sent.get(task)
    }

    /// Whether a changed path lies outside the edit set that the last send declared. Review
    /// shows a badge for it and changes nothing else.
    pub fn outside(&self, task: &str, path: &str) -> bool {
        self.sent.get(task).is_some_and(|b| b.outside(path))
    }

    pub fn enabled(&self, key: &Key) -> BTreeSet<String> {
        self.enabled.get(key).cloned().unwrap_or_default()
    }

    /// Turns an optional rule on or off for the next send of this Tray.
    pub fn toggle_rule(&mut self, key: &Key, rule: &str) -> bool {
        let set = self.enabled.entry(key.clone()).or_default();
        if !set.remove(rule) {
            set.insert(rule.to_owned());
        }
        set.contains(rule)
    }

    /// Whether this Tray adds anything to the next send. A Tray of excluded files and rules adds
    /// nothing, so the person's words go exactly as typed.
    pub fn carries(&self, key: &Key) -> bool {
        self.trays.get(key).is_some_and(carries)
    }

    /// Matches the rules against the Tray's sent files and puts the ones that apply in the Tray,
    /// each once. Repository rules wait for the person to acknowledge the rule set's hash. A
    /// Tray that carries nothing else gets no rules, so a send without one stays exactly as it
    /// was, and so does a send whose files are all excluded.
    ///
    /// Such a Tray offers no optional rule either. Turning one on there would change nothing
    /// that the person can see, and it would join the first send that carries something. The
    /// review of repository rules stays reachable, because trusting them changes no send.
    pub fn apply_rules(&mut self, key: &Key, repo: Option<&str>, set: &RuleSet) -> Resolution {
        let paths: Vec<String> = self
            .trays
            .get(key)
            .map(|t| {
                t.files()
                    .iter()
                    .filter(|f| f.role.is_sent())
                    .map(|f| f.path.clone())
                    .collect()
            })
            .unwrap_or_default();
        let carries = self.carries(key);
        let refs: Vec<&str> = paths.iter().map(String::as_str).collect();
        let ack = repo.and_then(|r| self.acks.get(r));
        let mut resolution = rules::resolve(set, ack, &refs, &self.enabled(key));
        // Nothing would carry them, so the chip does not claim that any rule applies, and no
        // optional rule is offered to be turned on unseen.
        if !carries {
            resolution.applied.clear();
            resolution.offered.clear();
        }
        let blocks: Vec<(String, String, String)> = resolution
            .applied
            .iter()
            .map(|a| {
                (
                    a.key.clone(),
                    format!("{} rule {}", a.origin.label(), a.id),
                    a.text.clone(),
                )
            })
            .collect();
        if let Some(tray) = self.trays.get_mut(key) {
            let _ = tray.set_blocks(
                BlockKind::Rule,
                blocks
                    .iter()
                    .map(|(id, label, text)| (id.as_str(), label.as_str(), text.as_str())),
            );
        }
        resolution
    }

    /// Trusts the repository rules whose hash the person reviewed. A rule edited during review
    /// changes the hash, so nothing is trusted.
    pub fn acknowledge(&mut self, repo: &str, set: &RuleSet, reviewed: &str) -> bool {
        let done = self.acks.acknowledge(repo, set, reviewed);
        self.dirty |= done;
        done
    }

    /// What the Tray adds to the next send, or `None` when it adds nothing. A host that takes it
    /// beside the words never looks for a source reference in it, so a quoted one may stay.
    pub fn manifest(&self, key: &Key) -> Result<Option<Manifest>, String> {
        let Some(tray) = self.trays.get(key).filter(|t| carries(t)) else {
            return Ok(None);
        };
        let manifest = tray.manifest().map_err(|blocked| blocked.to_string())?;
        Ok((!manifest.is_empty()).then_some(manifest))
    }

    /// The text that Send carries for this draft when the host takes only text: the person's
    /// words, then the Tray's manifest when the Tray carries anything. An empty Tray, or one
    /// whose files are all excluded, returns the words untouched, so rules never ride alone. The
    /// error is a sentence for the disabled Send.
    pub fn compose(&self, key: &Key, message: &str) -> Result<(String, Option<Manifest>), String> {
        let Some(manifest) = self.manifest(key)? else {
            return Ok((message.to_owned(), None));
        };
        // The host reads source references from the request. Only the person writes them.
        if manifest.text.contains("[Source ") {
            return Err("A Tray attachment contains a source reference. Exclude it or send it as signatures.".into());
        }
        Ok((manifest.compose(message), Some(manifest)))
    }

    /// What a send with this manifest takes from the Tray, for [`Desk::settle`] once the host
    /// accepts it. Take it when the send leaves, from the Tray that [`Desk::compose`] read.
    pub fn carry(&self, key: &Key, manifest: Manifest) -> Carried {
        let tray = self.trays.get(key);
        Carried {
            manifest,
            files: tray
                .map(|t| {
                    t.files()
                        .iter()
                        .map(|f| (f.path.clone(), f.role, f.digest().map(str::to_owned)))
                        .collect()
                })
                .unwrap_or_default(),
            blocks: tray
                .map(|t| {
                    t.blocks()
                        .iter()
                        .filter(|b| b.kind != BlockKind::Rule)
                        .cloned()
                        .collect()
                })
                .unwrap_or_default(),
            enabled: self.enabled(key),
        }
    }

    /// Settles a send that the host accepted: the notes it carried count as sent, its edit set
    /// becomes the task's boundary and what it took leaves the Tray, which keeps its budget.
    /// Answers how many notes were marked sent. A refused, lost or cleared send never reaches
    /// this.
    ///
    /// Only entries still exactly as they left are taken out: a file with the same role and the
    /// same approved text, and a block with the same text. What changed while the send was in
    /// flight stays for the next send: a file gathered, a role changed, a file read again or
    /// removed and gathered back with other text, and a note gathered again with other words.
    /// A send that carried no file keeps the task's earlier boundary, and new work never keeps
    /// one, because its next send starts another task.
    pub fn settle(&mut self, key: &Key, task: &str, carried: &Carried, sent: &str) -> usize {
        let notes = self.board.notes_sent(task, sent);
        let boundary = SentBoundary::from_manifest(&carried.manifest);
        if items::is_id(task) && !boundary.files.is_empty() {
            if !self.board.tasks.contains_key(task) {
                self.board.ensure(task, ListSpec::attention());
            }
            self.sent.insert(task.to_owned(), boundary);
        }
        let last = self.sent.get(task).cloned();
        if let Some(tray) = self.trays.get_mut(key) {
            for (path, role, digest) in &carried.files {
                if tray
                    .file(path)
                    .is_some_and(|f| f.role == *role && f.digest() == digest.as_deref())
                {
                    tray.remove(path);
                }
            }
            for block in &carried.blocks {
                if tray.blocks().contains(block) {
                    tray.remove_block(block.kind, &block.id);
                }
            }
            if tray.files().is_empty() && tray.blocks().iter().all(|b| b.kind == BlockKind::Rule) {
                tray.clear();
            }
            if key.is_some() {
                tray.set_last_sent(last.clone());
            }
        }
        // New work became this task. Its own Tray, if one is open, shows the new boundary.
        if key.is_none()
            && let Some(tray) = self.trays.get_mut(&Some(task.to_owned()))
        {
            tray.set_last_sent(last);
        }
        if let Some(on) = self.enabled.get_mut(key) {
            on.retain(|rule| !carried.enabled.contains(rule));
            if on.is_empty() {
                self.enabled.remove(key);
            }
        }
        self.dirty = true;
        notes
    }

    /// Gathers the task's open review notes into the Tray as one quoted block. Nothing is
    /// marked sent until a real send carries it.
    pub fn gather_notes(&mut self, key: &Key, task: &str) -> Result<usize, String> {
        let gathered = self
            .board
            .gather_notes(task)
            .ok_or("There are no open review notes.")?;
        let count = gathered.keys.len();
        self.tray_mut(key)
            .gather(BlockKind::Note, "notes", "Review notes", &gathered.text)
            .map_err(|e| e.to_string())?;
        Ok(count)
    }

    /// Gathers items into the Tray in the given order, each as a quoted citation. The block id
    /// comes from the whole stop, so the same key in two lists of a task gives two blocks and
    /// the same stop twice gives one.
    pub fn gather_items(&mut self, key: &Key, stops: &[Stop]) -> usize {
        let mut gathered = 0;
        for stop in stops {
            let Some(item) = self.board.item(stop) else {
                continue;
            };
            let citation = items::Citation::of_stop(stop, item);
            let text = items::quote_block(std::slice::from_ref(&citation));
            let label = items::plain(&item.reason(), tray::MAX_LABEL_BYTES);
            if self
                .tray_mut(key)
                .gather(BlockKind::Item, &citation.id, &label, &text)
                .is_ok()
            {
                gathered += 1;
            }
        }
        gathered
    }
}

/// Tries of its own to write the Working Set again after the disk refused it. Saving then waits
/// for the person's Retry or the next change.
pub const SAVE_RETRIES: u32 = 4;
/// The wait before the first of those tries. Each next try waits twice as long, so all of them
/// take 30 seconds.
pub const SAVE_RETRY_MS: u64 = 2_000;

/// Whether the Working Set's changes reached the disk. It lives beside [`Desk`] so that a failed
/// save never loses a change: only a save that the port accepted clears one, and a save that
/// the disk then refused is handed over again.
///
/// Changes are counted, not flagged. A change is unsaved while the newest one is ahead of the
/// newest that an accepted save carried, so no other event can clear it: not storage that
/// becomes writable, not an older write that lands and not a try that is due at the same time.
///
/// The page hands the whole state to the port when a change waits, when a try of its own is due
/// or when the person asks. It never does while storage must stay as it is, so a file from a
/// newer Studio, or a damaged one that could not be set aside, is never written over. A change
/// made then waits, and the first look at writable storage hands it over. A refusal at once
/// waits for the next change or Retry, so a lasting refusal is not asked again on every update.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Saving {
    /// How many changes this window made.
    edited: u64,
    /// The newest change that a save the port accepted carried.
    accepted: u64,
    /// The port's number for the last save this window handed over.
    asked: u64,
    /// The newest save known to have reached the disk.
    landed: u64,
    /// Why the port refused the last save at once.
    refused: Option<String>,
    /// Tries of its own since a save last reached the disk.
    retries: u32,
    /// Counts how often the tries started over. See [`Saving::round`].
    round: u64,
    /// A try of its own, or the person's Retry, is due and was not handed over yet.
    again: bool,
}

/// What the person is told while a change is not on the disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SaveStatus {
    /// The disk refused the last write. Studio tries again on its own.
    Retrying(String),
    /// Saving stopped. Retry asks again.
    Failed(String),
    /// Saving is off until Studio opens again, so changes stay in this window.
    Off(String),
}

impl SaveStatus {
    /// One sentence for the panel.
    pub fn sentence(&self) -> String {
        match self {
            Self::Retrying(why) => format!("{why} Studio tries again shortly."),
            Self::Failed(why) => {
                format!("{why} Your changes stay in this window until a save works.")
            }
            Self::Off(why) => format!("{why} Your changes stay in this window."),
        }
    }

    /// Whether asking again can help. Storage that must stay as it is stays so until a restart.
    pub fn retryable(&self) -> bool {
        !matches!(self, Self::Off(_))
    }
}

impl Saving {
    /// Whether to hand the desk's state to the port now. `changed` is [`Desk::take_dirty`]. A
    /// change stays unsaved until [`Saving::answered`] hears that the port accepted it, and it
    /// lifts an earlier refusal once, because the new state may be taken.
    ///
    /// One save carries the whole state, so a change and a due try together are one save. Both
    /// wait while storage is not writable, and the first call once it is hands them over.
    pub fn due(&mut self, changed: bool, storage: &Storage) -> bool {
        if changed {
            self.edited = self.edited.saturating_add(1);
            self.refused = None;
        }
        let waiting = self.again || self.edited > self.accepted;
        let go = waiting && self.refused.is_none() && storage.writable();
        if go {
            self.again = false;
        }
        go
    }

    /// Records the port's answer to a save. `sequence` is [`Storage::sequence`] after it.
    pub fn answered(&mut self, result: &Result<(), String>, sequence: u64) {
        match result {
            Ok(()) => {
                self.accepted = self.edited;
                self.asked = sequence;
            }
            Err(why) => self.refused = Some(why.clone()),
        }
    }

    /// Whether something still has to be handed over, or the port refused it when it was.
    fn unsaved(&self) -> bool {
        self.edited > self.accepted || self.again || self.refused.is_some()
    }

    /// Changes whenever the tries start over: a save reached the disk, or the person asked. A
    /// wait begun in an earlier round is for a failure that is over, so it must not delay the
    /// next one.
    pub fn round(&self) -> u64 {
        self.round
    }

    /// Whether a save this window handed over has not reached the disk while the port says why.
    /// A try made after a failure looks the same until it lands, and trying once more is safe,
    /// because the port writes only the newest waiting state.
    pub fn lost(&self, storage: &Storage) -> bool {
        storage.error.is_some() && storage.saved < self.asked
    }

    /// Reads the port's storage after news. A save that reached the disk starts the tries over,
    /// even when a newer one failed before this look. It clears no change that was never handed
    /// over. Answers how long to wait before a try of its own, or `None` when none is needed or
    /// the tries are spent.
    pub fn check(&mut self, storage: &Storage) -> Option<Duration> {
        if storage.saved > self.landed {
            self.landed = storage.saved;
            self.retries = 0;
            self.round = self.round.saturating_add(1);
        }
        if storage.saved >= self.asked && self.edited == self.accepted {
            // The newest change is on the disk, so a try or a refusal about it is over.
            self.again = false;
            self.refused = None;
        }
        if !self.lost(storage) {
            return None;
        }
        let wait = SAVE_RETRY_MS.checked_shl(self.retries).unwrap_or(u64::MAX);
        (self.retries < SAVE_RETRIES && storage.writable()).then_some(Duration::from_millis(wait))
    }

    /// A try of its own is due now, because a save was lost. A newer save accepted since may be
    /// lost too, so the whole state goes again.
    pub fn retried(&mut self) {
        self.retries = self.retries.saturating_add(1);
        self.again = true;
    }

    /// The person asked to save again: a refusal is asked once more and the tries start over.
    pub fn retry(&mut self) {
        self.refused = None;
        self.retries = 0;
        self.round = self.round.saturating_add(1);
        self.again = true;
    }

    /// What to tell the person. `None` while every change is saved or on its way, and in a
    /// client without private storage, which keeps the Working Set only in memory by design.
    pub fn status(&self, storage: &Storage) -> Option<SaveStatus> {
        let lost = self.lost(storage);
        if !storage.available || !(self.unsaved() || lost) {
            return None;
        }
        if !storage.writable() {
            let why = storage
                .error
                .clone()
                .unwrap_or_else(|| "Saving is off until Studio opens again.".into());
            return Some(SaveStatus::Off(why));
        }
        if let Some(why) = &self.refused {
            return Some(SaveStatus::Failed(why.clone()));
        }
        let why = storage.error.clone().filter(|_| lost)?;
        Some(if self.retries < SAVE_RETRIES {
            SaveStatus::Retrying(why)
        } else {
            SaveStatus::Failed(why)
        })
    }
}

/// A capture row as a finding of the task's capture list.
pub fn finding_of(task: &str, row: &capture::Row, root: &str) -> Option<Finding> {
    let severity = match row.severity {
        capture::Severity::Error => Severity::Error,
        capture::Severity::Warning => Severity::Warning,
        capture::Severity::Info => Severity::Info,
    };
    let location = row
        .location
        .as_ref()
        .and_then(|at| {
            let path = items::relative_path(&at.path, root)?;
            let line = at.line.unwrap_or(0);
            Some(Location::lines(&path, line, line)?.with_column(at.col.unwrap_or(0)))
        })
        .unwrap_or(Location::Task);
    let title = if row.display.is_empty() {
        row.key.as_str()
    } else {
        row.display.as_str()
    };
    Some(
        Finding::new(task, Source::Capture, &row.key, title)?
            .with_severity(severity)
            .with_location(location)
            .with_evidence(&["capture", &row.digest]),
    )
}

/// The rules that discovery found, as the rules module reads them.
pub fn rule_set(discovery: &Discovery) -> RuleSet {
    let files: Vec<RuleFile> = discovery
        .of(FileKind::Rule)
        .filter_map(|found| {
            let (origin, path) = match &found.origin {
                FileOrigin::Personal => (
                    rules::Origin::Personal,
                    found
                        .path
                        .strip_prefix("rules/")
                        .unwrap_or(&found.path)
                        .to_owned(),
                ),
                FileOrigin::Repo => (rules::Origin::Repo, found.path.clone()),
                FileOrigin::Package(_) => return None,
            };
            Some(RuleFile {
                path,
                origin,
                contents: found.text.clone(),
            })
        })
        .collect();
    RuleSet::load(&files)
}

/// Studio's own recipes. A personal, repository or package recipe of the same name wins.
pub const BUILT_IN_RECIPES: &[(&str, &str)] = &[
    (
        "review.recipe.json",
        r#"{"title":"Review a change","description":"Ask for a careful review of the open file, or the one under review.","params":[{"name":"file","type":"binding","binding":"activeFile","label":"File"},{"name":"focus","type":"enum","label":"Focus","options":["correctness","security","performance","readability"],"default":"correctness"}],"template":"Review {{file}} for {{focus}}. Point at lines and explain each risk. $ARGUMENTS"}"#,
    ),
    (
        "explain.recipe.json",
        r#"{"title":"Explain the selection","description":"Explain the words selected in the request, or the lines under review.","params":[{"name":"selection","type":"binding","binding":"selection","label":"Selection","required":true}],"template":"Explain what this does and how it can fail:\n\n{{selection}}"}"#,
    ),
    (
        "fix-item.recipe.json",
        r#"{"title":"Fix the current item","description":"Fix the item chosen in Lists, or the first one that needs you.","params":[{"name":"item","type":"binding","binding":"activeItem","label":"Item","required":true},{"name":"tests","type":"bool","label":"Add a test","default":true}],"template":"Fix this: {{item}}\nAdd a regression test: {{tests}}"}"#,
    ),
];

/// Every recipe that discovery found, with Studio's own.
pub fn catalog(discovery: &Discovery) -> Catalog {
    let mut files: Vec<RecipeFile> = discovery
        .of(FileKind::Recipe)
        .map(|found| {
            let (source, package, path) = match &found.origin {
                FileOrigin::Personal => (
                    RecipeSource::Personal,
                    None,
                    found
                        .path
                        .strip_prefix("recipes/")
                        .unwrap_or(&found.path)
                        .to_owned(),
                ),
                FileOrigin::Repo => (RecipeSource::Repo, None, found.path.clone()),
                FileOrigin::Package(folder) => (
                    RecipeSource::Package,
                    Some(folder.clone()),
                    found.path.clone(),
                ),
            };
            RecipeFile {
                path,
                source,
                contents: found.text.clone(),
                package,
            }
        })
        .collect();
    files.extend(BUILT_IN_RECIPES.iter().map(|(path, contents)| RecipeFile {
        path: (*path).to_owned(),
        source: RecipeSource::BuiltIn,
        contents: (*contents).to_owned(),
        package: None,
    }));
    Catalog::load(&files)
}

#[cfg(test)]
#[path = "desk_tests.rs"]
mod tests;
