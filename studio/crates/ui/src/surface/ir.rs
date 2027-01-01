//! Reads a bundle: its manifest, views and flows. Every problem names a file and a JSON pointer.
//!
//! A bundle is data. Studio never runs a file from it. Code files are refused, and a flow is a
//! typed declaration of steps whose commands and paths are literal, so installing a bundle shows
//! everything that it can ever ask for.

use std::collections::{BTreeMap, BTreeSet};

use serde::de::{Deserialize, Deserializer, Error as _, MapAccess, SeqAccess, Visitor};
use serde_json::error::Category;
use serde_json::{Map, Value};

use super::expr;
use super::layout::{Anchor, Axis, Chrome, Layout, Layouts, Node, Part, Size, Tree, When};
use super::reduce::{self, Local};
use super::slots::{Chord, Command, Content, Entry, Replacement, SlotName};

pub const MAX_IR: usize = 256 * 1024;
pub const MAX_NODES: usize = 4_000;
pub const MAX_DEPTH: usize = 32;
pub const MAX_FILES: usize = 64;
pub const MAX_BUNDLE: usize = 1024 * 1024;
const MAX_STEPS: usize = 64;
const MAX_WHEN: usize = 8;

/// Relative path to bytes. Paths use `/` and never start with one.
pub type Files = BTreeMap<String, Vec<u8>>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    pub file: String,
    pub pointer: String,
    pub message: String,
}

impl std::fmt::Display for Problem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.pointer.is_empty() {
            write!(f, "{}: {}", self.file, self.message)
        } else {
            write!(f, "{} {}: {}", self.file, self.pointer, self.message)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Grant {
    TaskRead,
    FilesRead,
    TerminalRun,
}

impl Grant {
    pub const ALL: [Grant; 3] = [Grant::TaskRead, Grant::FilesRead, Grant::TerminalRun];

    pub fn name(self) -> &'static str {
        match self {
            Self::TaskRead => "task.read",
            Self::FilesRead => "files.read",
            Self::TerminalRun => "terminal.run",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|g| g.name() == name)
    }

    /// What the person approves, in the words of the install sheet.
    pub fn describe(self) -> &'static str {
        match self {
            Self::TaskRead => "Read the open task’s title, phase, revision and branch",
            Self::FilesRead => "Read the listed files in this repository’s checkout",
            Self::TerminalRun => "Ask to run the listed commands. You approve each run",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Instance {
    Repo,
    Task,
    Global,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Studio {
    OpenFile {
        path: Value,
    },
    MentionFile {
        path: Value,
    },
    StashPrompt,
    ReviewChanges,
    OpenTerminal,
    FocusPart {
        target: String,
    },
    SwitchSurface {
        id: String,
    },
    SendToComposer {
        text: Value,
    },
    /// A Working Set verb. It only moves focus or edits drafts and the Tray.
    Working {
        verb: crate::working_set::Verb,
        name: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Local(Local),
    When {
        test: Value,
        then: Vec<Step>,
        otherwise: Vec<Step>,
    },
    Studio(Studio),
    Flow {
        name: String,
        input: Value,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Manifest {
    pub id: String,
    pub version: String,
    pub title: String,
    pub description: String,
    pub instance: Instance,
    pub schema_version: u32,
    pub schema: Value,
    pub initial: Value,
    pub migrate: Vec<Step>,
    pub grants: BTreeSet<Grant>,
    pub layouts: Layouts,
    pub slots: Vec<Entry>,
    pub replacements: Vec<Replacement>,
    pub commands: Vec<Command>,
    pub on_task: Vec<Step>,
    /// `lists[]`, `captures[]`, `sequences` and `summonable` leaves. See the Working Set section
    /// of `protocol/SURFACES.md`.
    pub working: crate::working_set::Spec,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Plain,
    Dim,
    Strong,
    Danger,
    Success,
    Gold,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextSize {
    Small,
    Body,
    Title,
    Heading,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Start,
    Center,
    End,
    Between,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Column {
    pub title: String,
    pub value: Value,
    pub width: Option<f32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CardAction {
    pub label: String,
    pub on: Vec<Step>,
    pub when: Option<Value>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Field {
    pub name: String,
    pub schema: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Text {
        text: Value,
        tone: Tone,
        size: TextSize,
        mono: bool,
    },
    Markdown {
        text: Value,
    },
    Icon {
        name: String,
        tone: Tone,
    },
    Stack {
        children: Vec<El>,
        gap: f32,
        align: Align,
    },
    Row {
        children: Vec<El>,
        gap: f32,
        wrap: bool,
        align: Align,
    },
    Grid {
        children: Vec<El>,
        columns: u16,
        gap: f32,
    },
    Scroll {
        children: Vec<El>,
        height: Option<f32>,
    },
    List {
        items: Value,
        item: Box<El>,
        empty: Option<String>,
        on: Vec<Step>,
        label: String,
    },
    Table {
        rows: Value,
        columns: Vec<Column>,
        height: f32,
        on: Vec<Step>,
        label: String,
    },
    Form {
        fields: Vec<Field>,
        required: Vec<String>,
        submit: String,
        on: Vec<Step>,
        reset: bool,
        label: String,
    },
    Input {
        bind: String,
        label: String,
        placeholder: String,
        on: Vec<Step>,
        debounce: Option<u32>,
    },
    Select {
        bind: String,
        label: String,
        options: Value,
        on: Vec<Step>,
    },
    Toggle {
        bind: String,
        label: String,
        on: Vec<Step>,
    },
    Slider {
        bind: String,
        label: String,
        min: f64,
        max: f64,
        step: f64,
        on: Vec<Step>,
    },
    Button {
        label: Value,
        icon: Option<String>,
        primary: bool,
        danger: bool,
        value: Option<Value>,
        on: Vec<Step>,
        enabled: Option<Value>,
    },
    Gauge {
        value: Value,
        max: Value,
        label: Value,
    },
    Sparkline {
        values: Value,
        label: Value,
    },
    Progress {
        value: Value,
        max: Value,
        label: Value,
    },
    Board {
        lanes: Value,
        cards: String,
        title: Value,
        detail: Option<Value>,
        lane_title: Value,
        on_move: Vec<Step>,
        actions: Vec<CardAction>,
        label: String,
    },
    Cellgrid {
        cells: Value,
        columns: u16,
        size: f32,
        glyph: Value,
        color: Option<Value>,
        on_click: Vec<Step>,
        on_key: Vec<Step>,
        label: String,
    },
    Timer {
        every: u32,
        running: Value,
        on: Vec<Step>,
    },
    Embed {
        part: Part,
        props: Map<String, Value>,
    },
}

/// One element of a view. `key` is its pointer in the view file, so it is stable across reloads.
#[derive(Clone, Debug, PartialEq)]
pub struct El {
    pub key: String,
    pub when: Option<Value>,
    pub grow: bool,
    pub kind: Kind,
}

impl El {
    pub fn children(&self) -> &[El] {
        match &self.kind {
            Kind::Stack { children, .. }
            | Kind::Row { children, .. }
            | Kind::Grid { children, .. }
            | Kind::Scroll { children, .. } => children,
            Kind::List { item, .. } => std::slice::from_ref(item),
            _ => &[],
        }
    }

    pub fn walk<'a>(&'a self, visit: &mut dyn FnMut(&'a El)) {
        visit(self);
        for child in self.children() {
            child.walk(visit);
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pub id: String,
    pub title: String,
    pub root: El,
    pub slots: Vec<Entry>,
    pub commands: Vec<Command>,
    pub nodes: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub enum FlowKind {
    Terminal { command: Vec<String> },
    FilesRead { path: String },
    TaskRead,
}

impl FlowKind {
    pub fn grant(&self) -> Grant {
        match self {
            Self::Terminal { .. } => Grant::TerminalRun,
            Self::FilesRead { .. } => Grant::FilesRead,
            Self::TaskRead => Grant::TaskRead,
        }
    }

    /// The literal request, as the install sheet lists it.
    pub fn describe(&self) -> String {
        match self {
            Self::Terminal { command } => format!("Run “{}”", command_line(command)),
            Self::FilesRead { path } => format!("Read {path}"),
            Self::TaskRead => "Read the open task".into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct FlowStep {
    pub id: String,
    pub title: String,
    pub kind: FlowKind,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Flow {
    pub id: String,
    pub title: String,
    pub steps: Vec<FlowStep>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Bundle {
    pub manifest: Manifest,
    /// A view over a limit stays listed and draws an error tile with this sentence.
    pub views: BTreeMap<String, Result<View, String>>,
    pub flows: BTreeMap<String, Flow>,
    /// sha256 of the canonical file set, as hex.
    pub hash: String,
    pub files: usize,
    pub bytes: usize,
}

impl Bundle {
    pub fn id(&self) -> &str {
        &self.manifest.id
    }

    pub fn short_hash(&self) -> &str {
        &self.hash[..self.hash.len().min(12)]
    }

    /// Every request a person approves at install, one line each.
    pub fn disclosures(&self) -> Vec<String> {
        self.flows
            .values()
            .flat_map(|flow| {
                flow.steps
                    .iter()
                    .map(move |s| format!("{} · {}", flow.title, s.kind.describe()))
            })
            .collect()
    }
}

fn valid_id(id: &str, min: usize) -> bool {
    let bytes = id.as_bytes();
    (min..=40).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub fn valid_surface_id(id: &str) -> bool {
    valid_id(id, 2) && !id.starts_with("studio")
}

/// Text that a person reads: no controls, no line or direction marks, never only spaces. A byte
/// order mark draws nothing, so text of nothing else is as empty as spaces, here as in the runner.
pub fn plain_text(text: &str, max: usize) -> bool {
    let blank = |c: char| c.is_whitespace() || c == '\u{feff}';
    !text.chars().all(blank) && text.len() <= max && !text.chars().any(hidden)
}

/// Controls and the marks that reorder text or break a line. A person reads commands, paths and
/// titles literally, so none of them may hold one.
pub fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// What draws nothing or looks like an ordinary space: soft hyphens, fillers, joiners, selectors,
/// tags, a byte order mark and every space but U+0020. Only the arguments of a command refuse
/// these, because a person approves exactly those words. A title may need them, for example for an
/// emoji, and nothing runs by its title.
pub fn unseen(c: char) -> bool {
    matches!(
        c,
        '\u{a0}'
            | '\u{ad}'
            | '\u{34f}'
            | '\u{115f}'..='\u{1160}'
            | '\u{1680}'
            | '\u{17b4}'..='\u{17b5}'
            | '\u{180b}'..='\u{180f}'
            | '\u{2000}'..='\u{200d}'
            | '\u{202f}'
            | '\u{205f}'..='\u{206f}'
            | '\u{2800}'
            | '\u{3000}'
            | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}'
            | '\u{feff}'
            | '\u{ffa0}'
            | '\u{fff0}'..='\u{fffb}'
            | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0000}'..='\u{e0fff}'
    )
}

struct Cx<'a> {
    file: String,
    problems: &'a mut Vec<Problem>,
    flows: &'a BTreeSet<String>,
    views: &'a BTreeSet<String>,
    schema: &'a Value,
    nodes: usize,
    deepest: usize,
    /// Set while reading migrations, whose steps must stay local.
    local_only: bool,
    /// Only the compiled-in coding layout may use a `studio.` id.
    builtin: bool,
}

impl Cx<'_> {
    fn say(&mut self, at: &str, message: impl Into<String>) {
        if self.problems.len() < 64 {
            self.problems.push(Problem {
                file: self.file.clone(),
                pointer: at.to_owned(),
                message: message.into(),
            });
        }
    }

    fn object<'v>(
        &mut self,
        value: &'v Value,
        at: &str,
        allowed: &[&str],
    ) -> Option<&'v Map<String, Value>> {
        let Some(map) = value.as_object() else {
            self.say(at, "Expected an object.");
            return None;
        };
        for key in map.keys() {
            if !allowed.contains(&key.as_str()) {
                self.say(
                    &format!("{at}/{}", expr::escape(key)),
                    format!("{key} is not a field here."),
                );
            }
        }
        Some(map)
    }

    fn text(
        &mut self,
        map: &Map<String, Value>,
        key: &str,
        at: &str,
        max: usize,
    ) -> Option<String> {
        match map.get(key) {
            Some(Value::String(s)) if plain_text(s, max) => Some(s.clone()),
            Some(_) => {
                self.say(
                    &format!("{at}/{key}"),
                    format!("{key} must be plain text of 1 to {max} bytes."),
                );
                None
            }
            None => {
                self.say(at, format!("{key} is required."));
                None
            }
        }
    }

    fn optional_text(
        &mut self,
        map: &Map<String, Value>,
        key: &str,
        at: &str,
        max: usize,
    ) -> Option<String> {
        map.contains_key(key)
            .then(|| self.text(map, key, at, max))
            .flatten()
    }

    fn number(
        &mut self,
        map: &Map<String, Value>,
        key: &str,
        at: &str,
        range: (f64, f64),
    ) -> Option<f64> {
        let value = map.get(key)?;
        match value.as_f64() {
            Some(n) if (range.0..=range.1).contains(&n) => Some(n),
            _ => {
                self.say(
                    &format!("{at}/{key}"),
                    format!("{key} must be a number from {} to {}.", range.0, range.1),
                );
                None
            }
        }
    }

    fn flag(&mut self, map: &Map<String, Value>, key: &str, at: &str) -> bool {
        match map.get(key) {
            None => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => {
                self.say(
                    &format!("{at}/{key}"),
                    format!("{key} must be true or false."),
                );
                false
            }
        }
    }

    fn expr(
        &mut self,
        map: &Map<String, Value>,
        key: &str,
        at: &str,
        required: bool,
    ) -> Option<Value> {
        let Some(value) = map.get(key) else {
            if required {
                self.say(at, format!("{key} is required."));
            }
            return None;
        };
        if let Some((pointer, message)) = expr::check(value, &format!("{at}/{key}")) {
            self.say(&pointer, message);
        }
        Some(value.clone())
    }

    fn pointer(&mut self, map: &Map<String, Value>, key: &str, at: &str) -> Option<String> {
        match map.get(key) {
            Some(Value::String(s)) if s.starts_with('/') && s.len() <= 256 => Some(s.clone()),
            _ => {
                self.say(
                    &format!("{at}/{key}"),
                    format!("{key} must be a JSON pointer into the state."),
                );
                None
            }
        }
    }
}

fn steps(cx: &mut Cx<'_>, value: Option<&Value>, at: &str) -> Vec<Step> {
    let Some(value) = value else {
        return Vec::new();
    };
    let out = step_list(cx, value, at, 0);
    let flows: Vec<usize> = out
        .iter()
        .enumerate()
        .filter(|(_, s)| matches!(s, Step::Flow { .. }))
        .map(|(i, _)| i)
        .collect();
    if flows.len() > 1 || flows.first().is_some_and(|i| *i + 1 != out.len()) {
        cx.say(at, "A binding may run one flow, and only as its last step.");
    }
    out
}

fn step_list(cx: &mut Cx<'_>, value: &Value, at: &str, depth: usize) -> Vec<Step> {
    let Some(items) = value.as_array() else {
        cx.say(at, "Expected a list of steps.");
        return Vec::new();
    };
    if items.len() > MAX_STEPS {
        cx.say(at, "A binding has at most 64 steps.");
    }
    items
        .iter()
        .enumerate()
        .filter_map(|(i, item)| step(cx, item, &format!("{at}/{i}"), depth))
        .collect()
}

fn step(cx: &mut Cx<'_>, value: &Value, at: &str, depth: usize) -> Option<Step> {
    let kind = value
        .get("do")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let fields: &[&str] = match kind.as_str() {
        "local.set" | "local.merge" => &["do", "path", "value"],
        "local.push" => &["do", "path", "value", "limit"],
        "local.remove" => &["do", "path", "where"],
        "local.move" => &["do", "from", "index", "into", "at"],
        "local.toggle" => &["do", "path"],
        "local.inc" => &["do", "path", "by", "min", "max"],
        "local.when" => &["do", "if", "then", "else"],
        "studio.openFile" | "studio.mentionFile" => &["do", "path"],
        "studio.stashPrompt" | "studio.reviewChanges" | "studio.openTerminal" => &["do"],
        "studio.focusPart" => &["do", "target"],
        "studio.switchSurface" => &["do", "id"],
        "studio.sendToComposer" => &["do", "text"],
        k if crate::working_set::Verb::parse(k) == Some(crate::working_set::Verb::Recipe) => {
            &["do", "name"]
        }
        k if crate::working_set::Verb::parse(k).is_some() => &["do"],
        k if k.starts_with("flow.") => &["do", "input"],
        _ => {
            cx.say(
                &format!("{at}/do"),
                format!("“{}” is not an action of Surfaces version 1.", kind),
            );
            return None;
        }
    };
    let map = cx.object(value, at, fields)?;
    if cx.local_only && !kind.starts_with("local.") {
        cx.say(
            &format!("{at}/do"),
            "A migration can only use local.* steps.",
        );
        return None;
    }
    let e = |cx: &mut Cx<'_>, key: &str| cx.expr(map, key, at, true);
    let o = |cx: &mut Cx<'_>, key: &str| cx.expr(map, key, at, false);
    Some(match kind.as_str() {
        "local.set" => Step::Local(Local::Set {
            path: e(cx, "path")?,
            value: e(cx, "value")?,
        }),
        "local.merge" => Step::Local(Local::Merge {
            path: e(cx, "path")?,
            value: e(cx, "value")?,
        }),
        "local.push" => Step::Local(Local::Push {
            path: e(cx, "path")?,
            value: e(cx, "value")?,
            limit: cx
                .number(map, "limit", at, (1., 10_000.))
                .map(|n| n as usize),
        }),
        "local.remove" => Step::Local(Local::Remove {
            path: e(cx, "path")?,
            matching: o(cx, "where"),
        }),
        "local.move" => Step::Local(Local::Move {
            from: e(cx, "from")?,
            index: e(cx, "index")?,
            into: o(cx, "into"),
            at: o(cx, "at"),
        }),
        "local.toggle" => Step::Local(Local::Toggle {
            path: e(cx, "path")?,
        }),
        "local.inc" => Step::Local(Local::Inc {
            path: e(cx, "path")?,
            by: o(cx, "by"),
            min: o(cx, "min"),
            max: o(cx, "max"),
        }),
        "local.when" => {
            if depth >= MAX_WHEN {
                cx.say(at, "local.when is nested too deeply.");
                return None;
            }
            let test = e(cx, "if")?;
            let then = match map.get("then") {
                Some(v) => step_list(cx, v, &format!("{at}/then"), depth + 1),
                None => {
                    cx.say(at, "then is required.");
                    return None;
                }
            };
            let otherwise = map
                .get("else")
                .map(|v| step_list(cx, v, &format!("{at}/else"), depth + 1))
                .unwrap_or_default();
            if then
                .iter()
                .chain(&otherwise)
                .any(|s| matches!(s, Step::Flow { .. }))
            {
                cx.say(at, "A flow cannot run inside local.when.");
            }
            Step::When {
                test,
                then,
                otherwise,
            }
        }
        "studio.openFile" => Step::Studio(Studio::OpenFile {
            path: e(cx, "path")?,
        }),
        "studio.mentionFile" => Step::Studio(Studio::MentionFile {
            path: e(cx, "path")?,
        }),
        "studio.stashPrompt" => Step::Studio(Studio::StashPrompt),
        "studio.reviewChanges" => Step::Studio(Studio::ReviewChanges),
        "studio.openTerminal" => Step::Studio(Studio::OpenTerminal),
        "studio.focusPart" => {
            let target = cx.text(map, "target", at, 64)?;
            let known = target
                .strip_prefix("part:")
                .is_some_and(|p| Part::parse(p).is_some())
                || target
                    .strip_prefix("view:")
                    .is_some_and(|v| cx.views.contains(v));
            if !known {
                cx.say(
                    &format!("{at}/target"),
                    "target names no part and no view of this bundle.",
                );
                return None;
            }
            Step::Studio(Studio::FocusPart { target })
        }
        "studio.switchSurface" => Step::Studio(Studio::SwitchSurface {
            id: cx.text(map, "id", at, 40)?,
        }),
        "studio.sendToComposer" => Step::Studio(Studio::SendToComposer {
            text: e(cx, "text")?,
        }),
        k if crate::working_set::Verb::parse(k).is_some() => {
            let verb = crate::working_set::Verb::parse(k)?;
            let name = cx.optional_text(map, "name", at, 64);
            if name
                .as_deref()
                .is_some_and(|n| !crate::working_set::recipes::valid_name(n))
            {
                cx.say(
                    &format!("{at}/name"),
                    "name must be a recipe name of a-z, 0-9, '_' and '-'.",
                );
                return None;
            }
            Step::Studio(Studio::Working { verb, name })
        }
        _ => {
            let name = kind.trim_start_matches("flow.").to_owned();
            if !cx.flows.contains(&name) {
                cx.say(
                    &format!("{at}/do"),
                    format!("There is no flows/{name}.json."),
                );
                return None;
            }
            Step::Flow {
                name,
                input: o(cx, "input").unwrap_or_else(|| Value::Object(Map::new())),
            }
        }
    })
}

fn mounted(cx: &mut Cx<'_>, map: &Map<String, Value>, at: &str) -> Option<String> {
    let when = map.get("when")?;
    let inner = cx.object(when, &format!("{at}/when"), &["mounted"])?;
    match inner.get("mounted").and_then(Value::as_str) {
        Some(m)
            if m.strip_prefix("view:")
                .is_some_and(|v| cx.views.contains(v)) =>
        {
            Some(m.to_owned())
        }
        _ => {
            cx.say(
                &format!("{at}/when/mounted"),
                "mounted must name a view of this bundle as view:<id>.",
            );
            None
        }
    }
}

fn slot_list(
    cx: &mut Cx<'_>,
    value: Option<&Value>,
    at: &str,
    replacements: &mut Vec<Replacement>,
) -> Vec<Entry> {
    let Some(value) = value else {
        return Vec::new();
    };
    let Some(items) = value.as_array() else {
        cx.say(at, "Expected a list of slot entries.");
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut ids = BTreeSet::new();
    for (i, item) in items.iter().enumerate() {
        let at = format!("{at}/{i}");
        if item.get("replace").is_some() {
            let Some(map) = cx.object(item, &at, &["replace", "view", "fallback"]) else {
                continue;
            };
            let part = map
                .get("replace")
                .and_then(Value::as_str)
                .and_then(|r| r.strip_prefix("part:"))
                .and_then(Part::parse);
            let view = map
                .get("view")
                .and_then(Value::as_str)
                .filter(|v| cx.views.contains(*v));
            let fallback = map.get("fallback").and_then(Value::as_str) == Some("builtin");
            match (part, view, fallback) {
                (Some(part), Some(view), true) => replacements.push(Replacement {
                    part,
                    view: view.to_owned(),
                }),
                (None, ..) => cx.say(
                    &format!("{at}/replace"),
                    "replace must name a part as part:<name>.",
                ),
                (_, None, _) => cx.say(
                    &format!("{at}/view"),
                    "view must name a view of this bundle.",
                ),
                (.., false) => cx.say(
                    at.as_str(),
                    "A replacement needs \"fallback\": \"builtin\".",
                ),
            }
            continue;
        }
        let Some(map) = cx.object(
            item,
            &at,
            &["slot", "id", "order", "view", "label", "icon", "on", "when"],
        ) else {
            continue;
        };
        let Some(slot) = map
            .get("slot")
            .and_then(Value::as_str)
            .and_then(SlotName::parse)
        else {
            cx.say(
                &format!("{at}/slot"),
                "slot must be rail, header, composer, run, settings, palette or beside.",
            );
            continue;
        };
        let Some(id) = map
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_id(id, 1))
        else {
            cx.say(
                &format!("{at}/id"),
                "id must be 1 to 40 lowercase letters, digits or hyphens.",
            );
            continue;
        };
        if !ids.insert(id.to_owned()) {
            cx.say(&format!("{at}/id"), "Two slot entries have this id.");
        }
        let order = cx
            .number(map, "order", &at, (-100_000., 100_000.))
            .unwrap_or(1_000.) as i32;
        let content = if let Some(view) = map.get("view") {
            match view.as_str().filter(|v| cx.views.contains(*v)) {
                Some(view) => Content::View(view.to_owned()),
                None => {
                    cx.say(
                        &format!("{at}/view"),
                        "view must name a view of this bundle.",
                    );
                    continue;
                }
            }
        } else {
            let Some(label) = cx.text(map, "label", &at, 48) else {
                continue;
            };
            let icon = cx.optional_text(map, "icon", &at, 24);
            let on = steps(cx, map.get("on"), &format!("{at}/on"));
            Content::Button { label, icon, on }
        };
        out.push(Entry {
            slot,
            id: id.to_owned(),
            order,
            mounted: mounted(cx, map, &at),
            content,
        });
    }
    out
}

fn command_list(cx: &mut Cx<'_>, value: Option<&Value>, at: &str) -> Vec<Command> {
    let Some(value) = value else {
        return Vec::new();
    };
    let Some(items) = value.as_array() else {
        cx.say(at, "Expected a list of commands.");
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut ids = BTreeSet::new();
    for (i, item) in items.iter().enumerate() {
        let at = format!("{at}/{i}");
        let Some(map) = cx.object(item, &at, &["id", "title", "key", "on", "when"]) else {
            continue;
        };
        let Some(id) = map
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_id(id, 1))
        else {
            cx.say(
                &format!("{at}/id"),
                "id must be 1 to 40 lowercase letters, digits or hyphens.",
            );
            continue;
        };
        // The palette, a chord and a sequence run a command by its id, so it names one command.
        if !ids.insert(id.to_owned()) {
            cx.say(&format!("{at}/id"), "Two commands have this id.");
        }
        let Some(title) = cx.text(map, "title", &at, 64) else {
            continue;
        };
        let key = match map.get("key") {
            None => None,
            Some(Value::String(k)) => match Chord::parse(k) {
                Ok(chord) => Some(chord),
                Err(message) => {
                    cx.say(&format!("{at}/key"), message);
                    None
                }
            },
            Some(_) => {
                cx.say(
                    &format!("{at}/key"),
                    "key must be a chord such as cmd-shift-r.",
                );
                None
            }
        };
        let on = steps(cx, map.get("on"), &format!("{at}/on"));
        out.push(Command {
            id: id.to_owned(),
            title,
            key,
            mounted: mounted(cx, map, &at),
            on,
        });
    }
    out
}

fn size(cx: &mut Cx<'_>, value: &Value, at: &str) -> Option<Size> {
    if value.as_str() == Some("auto") {
        return Some(Size::Auto);
    }
    let map = value.as_object().filter(|m| m.len() == 1);
    let found = map
        .and_then(|m| m.iter().next())
        .and_then(|(k, v)| Some((k.as_str(), v.as_f64()?)));
    Some(match found {
        Some(("px", n)) if (0. ..=4096.).contains(&n) => Size::Px(n as f32),
        Some(("fr", n)) if n > 0. && n <= 100. => Size::Fr(n as f32),
        Some(("vh", n)) if (0. ..=100.).contains(&n) => Size::Vh(n as f32),
        Some(("vw", n)) if (0. ..=100.).contains(&n) => Size::Vw(n as f32),
        _ => {
            cx.say(
                at,
                "size must be \"auto\", {\"px\": n}, {\"fr\": n}, {\"vh\": n} or {\"vw\": n}.",
            );
            return None;
        }
    })
}

fn when(cx: &mut Cx<'_>, value: &Value, at: &str) -> When {
    let Some(map) = cx.object(
        value,
        at,
        &["minWidth", "maxWidth", "minHeight", "task", "route"],
    ) else {
        return When::default();
    };
    let route = map.get("route").and_then(Value::as_str).map(str::to_owned);
    if route.as_deref().is_some_and(|r| {
        ![
            "new", "thread", "files", "changes", "evidence", "activity", "personal", "apps",
            "output",
        ]
        .contains(&r)
    }) {
        cx.say(&format!("{at}/route"), "route is not a Studio route.");
    }
    When {
        min_width: cx
            .number(map, "minWidth", at, (0., 10_000.))
            .map(|n| n as f32),
        max_width: cx
            .number(map, "maxWidth", at, (0., 10_000.))
            .map(|n| n as f32),
        min_height: cx
            .number(map, "minHeight", at, (0., 10_000.))
            .map(|n| n as f32),
        task: map.get("task").and_then(Value::as_bool),
        route,
    }
}

fn axis(cx: &mut Cx<'_>, map: &Map<String, Value>, at: &str) -> Axis {
    match map.get("axis").and_then(Value::as_str) {
        Some("row") => Axis::Row,
        Some("column") | None => Axis::Column,
        Some(_) => {
            cx.say(&format!("{at}/axis"), "axis must be row or column.");
            Axis::Column
        }
    }
}

fn layout_node(cx: &mut Cx<'_>, value: &Value, at: &str, depth: usize) -> Option<Node> {
    const COMMON: &[&str] = &["kind", "title", "size", "min", "max", "when", "summonable"];
    if depth > 12 {
        cx.say(at, "The layout is nested too deeply.");
        return None;
    }
    let kind = value
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let extra: &[&str] = match kind.as_str() {
        "split" | "stack" => &["axis", "children"],
        "tabs" => &["children"],
        "overlay" => &["base", "layer", "anchor", "width", "height"],
        "part" => &["part", "props"],
        "view" => &["view"],
        "slot" => &["slot"],
        _ => {
            cx.say(
                &format!("{at}/kind"),
                "kind must be split, stack, tabs, overlay, part, view or slot.",
            );
            return None;
        }
    };
    let allowed: Vec<&str> = COMMON.iter().chain(extra).copied().collect();
    let map = cx.object(value, at, &allowed)?;
    let children = |cx: &mut Cx<'_>, max: usize| -> Vec<Node> {
        let Some(items) = map.get("children").and_then(Value::as_array) else {
            cx.say(at, "children is required.");
            return Vec::new();
        };
        if items.is_empty() || items.len() > max {
            cx.say(
                &format!("{at}/children"),
                format!("A container holds 1 to {max} children."),
            );
        }
        items
            .iter()
            .enumerate()
            .filter_map(|(i, c)| layout_node(cx, c, &format!("{at}/children/{i}"), depth + 1))
            .collect()
    };
    let tree = match kind.as_str() {
        "split" => Tree::Split {
            axis: axis(cx, map, at),
            children: children(cx, 12),
        },
        "stack" => Tree::Stack {
            axis: axis(cx, map, at),
            children: children(cx, 12),
        },
        "tabs" => {
            let children = children(cx, 8);
            if children.iter().any(|c| c.title.is_none()) {
                cx.say(&format!("{at}/children"), "Every tab needs a title.");
            }
            Tree::Tabs { children }
        }
        "overlay" => {
            let base = layout_node(
                cx,
                map.get("base").unwrap_or(&Value::Null),
                &format!("{at}/base"),
                depth + 1,
            )?;
            let layer = layout_node(
                cx,
                map.get("layer").unwrap_or(&Value::Null),
                &format!("{at}/layer"),
                depth + 1,
            )?;
            let anchor = map
                .get("anchor")
                .and_then(Value::as_str)
                .and_then(Anchor::parse);
            if anchor.is_none() {
                cx.say(
                    &format!("{at}/anchor"),
                    "anchor must be top-left, top-right, bottom-left, bottom-right or center.",
                );
            }
            Tree::Overlay {
                base: Box::new(base),
                layer: Box::new(layer),
                anchor: anchor.unwrap_or(Anchor::BottomRight),
                width: cx.number(map, "width", at, (120., 2000.)).unwrap_or(360.) as f32,
                height: cx.number(map, "height", at, (80., 2000.)).unwrap_or(280.) as f32,
            }
        }
        "part" => {
            let Some(part) = map
                .get("part")
                .and_then(Value::as_str)
                .and_then(Part::parse)
            else {
                cx.say(&format!("{at}/part"), "part must name a Studio part.");
                return None;
            };
            let props = props(cx, part, map.get("props"), &format!("{at}/props"));
            Tree::Part { part, props }
        }
        "view" => match map
            .get("view")
            .and_then(Value::as_str)
            .filter(|v| cx.views.contains(*v))
        {
            Some(view) => Tree::View {
                view: view.to_owned(),
            },
            None => {
                cx.say(&format!("{at}/view"), "view must name a file in views/.");
                return None;
            }
        },
        _ => match map
            .get("slot")
            .and_then(Value::as_str)
            .and_then(SlotName::parse)
        {
            Some(slot) if matches!(slot, SlotName::Beside | SlotName::Rail) => Tree::Slot { slot },
            _ => {
                cx.say(
                    &format!("{at}/slot"),
                    "Only the beside and rail slots can be placed in a layout.",
                );
                return None;
            }
        },
    };
    Some(Node {
        id: at.to_owned(),
        title: cx.optional_text(map, "title", at, 32),
        size: map
            .get("size")
            .and_then(|s| size(cx, s, &format!("{at}/size"))),
        min: cx.number(map, "min", at, (0., 4096.)).map(|n| n as f32),
        max: cx.number(map, "max", at, (0., 4096.)).map(|n| n as f32),
        when: map
            .get("when")
            .map(|w| when(cx, w, &format!("{at}/when")))
            .unwrap_or_default(),
        tree,
    })
}

/// Props are literal. Each part accepts only its own.
fn props(cx: &mut Cx<'_>, part: Part, value: Option<&Value>, at: &str) -> Map<String, Value> {
    let Some(value) = value else {
        return Map::new();
    };
    let allowed: &[&str] = match part {
        Part::Conversation => &["composer"],
        Part::Terminal => &["height"],
        Part::Editor => &["path"],
        _ => &[],
    };
    let Some(map) = cx.object(value, at, allowed) else {
        return Map::new();
    };
    if let Some(composer) = map.get("composer")
        && !matches!(composer.as_str(), Some("dock" | "none"))
    {
        cx.say(&format!("{at}/composer"), "composer must be dock or none.");
    }
    if let Some(path) = map.get("path")
        && !path.as_str().is_some_and(safe_path)
    {
        cx.say(
            &format!("{at}/path"),
            "path must be a relative path inside the repository.",
        );
    }
    map.clone()
}

/// A relative path without parent steps, controls or a leading slash. `/` is the only separator,
/// so a backslash, a drive such as `C:` or a share such as `\\host` never reads as a path on
/// Windows either.
pub fn safe_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    !path.is_empty()
        && path.len() <= 256
        && !path.starts_with('/')
        && !path.contains('\\')
        && !drive
        && !path.chars().any(hidden)
        && path
            .split('/')
            .all(|s| !s.is_empty() && s != ".." && s != ".")
}

fn layouts(cx: &mut Cx<'_>, value: Option<&Value>) -> Layouts {
    let Some(map) = value.and_then(|v| cx.object(v, "/layouts", &["compact", "regular", "wide"]))
    else {
        cx.say("", "layouts is required.");
        return Layouts::default();
    };
    let read = |cx: &mut Cx<'_>, key: &str| -> Option<Layout> {
        let value = map.get(key)?;
        let at = format!("/layouts/{key}");
        let inner = cx.object(value, &at, &["chrome", "root"])?;
        let mut chrome = Chrome::default();
        if let Some(c) = inner.get("chrome")
            && let Some(flags) =
                cx.object(c, &format!("{at}/chrome"), &["sidebar", "header", "rail"])
        {
            chrome.sidebar = flags
                .get("sidebar")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            chrome.header = flags.get("header").and_then(Value::as_bool).unwrap_or(true);
            chrome.rail = flags.get("rail").and_then(Value::as_bool).unwrap_or(true);
        }
        let root = layout_node(
            cx,
            inner.get("root").unwrap_or(&Value::Null),
            &format!("{at}/root"),
            0,
        )?;
        Some(Layout { chrome, root })
    };
    let out = Layouts {
        compact: read(cx, "compact"),
        regular: read(cx, "regular"),
        wide: read(cx, "wide"),
    };
    if out.compact.is_none() && out.regular.is_none() && out.wide.is_none() {
        cx.say("/layouts", "A Surface needs at least one layout.");
    }
    out
}

fn manifest(cx: &mut Cx<'_>, value: &Value) -> Option<Manifest> {
    let map = cx.object(
        value,
        "",
        &[
            "surface",
            "id",
            "version",
            "title",
            "description",
            "instance",
            "state",
            "migrate",
            "grants",
            "layouts",
            "slots",
            "commands",
            "onTask",
            "lists",
            "captures",
            "sequences",
        ],
    )?;
    if map.get("surface").and_then(Value::as_u64) != Some(1) {
        cx.say("/surface", "surface must be 1.");
    }
    let id = match map.get("id").and_then(Value::as_str) {
        Some(id) if valid_surface_id(id) || (cx.builtin && id == super::CODING) => id.to_owned(),
        _ => {
            cx.say("/id", "id must be 2 to 40 lowercase letters, digits or hyphens and cannot start with studio.");
            String::new()
        }
    };
    let version = cx.text(map, "version", "", 32).unwrap_or_default();
    let title = cx.text(map, "title", "", 64).unwrap_or_default();
    let description = cx
        .optional_text(map, "description", "", 384)
        .unwrap_or_default();
    let instance = match map.get("instance").and_then(Value::as_str) {
        None | Some("repo") => Instance::Repo,
        Some("task") => Instance::Task,
        Some("global") => Instance::Global,
        Some(_) => {
            cx.say("/instance", "instance must be repo, task or global.");
            Instance::Repo
        }
    };
    let (schema_version, schema, initial) = state(cx, map.get("state"))?;
    let grants = match map.get("grants") {
        None => BTreeSet::new(),
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .filter_map(|(i, g)| {
                let found = g.as_str().and_then(Grant::parse);
                if found.is_none() {
                    cx.say(&format!("/grants/{i}"), "Grants are task.read, files.read and terminal.run. There is no network or model grant.");
                }
                found
            })
            .collect(),
        Some(_) => {
            cx.say("/grants", "grants must be a list.");
            BTreeSet::new()
        }
    };
    cx.local_only = true;
    let migrate = steps(cx, map.get("migrate"), "/migrate");
    cx.local_only = false;
    let layouts = layouts(cx, map.get("layouts"));
    let mut replacements = Vec::new();
    let slots = slot_list(cx, map.get("slots"), "/slots", &mut replacements);
    let commands = command_list(cx, map.get("commands"), "/commands");
    let on_task = steps(cx, map.get("onTask"), "/onTask");
    if !on_task.is_empty() && !grants.contains(&Grant::TaskRead) {
        cx.say("/onTask", "onTask needs the task.read grant.");
    }
    let working = working_spec(cx, map, &commands);
    Some(Manifest {
        id,
        version,
        title,
        description,
        instance,
        schema_version,
        schema,
        initial,
        migrate,
        grants,
        layouts,
        slots,
        replacements,
        commands,
        on_task,
        working,
    })
}

/// The Working Set keys of a manifest. A key of the wrong type is a problem of the bundle. One
/// malformed entry only becomes a sentence in `problems`, which the Lists panel shows as an error
/// tile, so the rest of the Surface still works.
fn working_spec(
    cx: &mut Cx<'_>,
    map: &Map<String, Value>,
    commands: &[Command],
) -> crate::working_set::Spec {
    use crate::working_set::{capture, items, reach};
    let mut spec = crate::working_set::Spec::default();
    let list = |cx: &mut Cx<'_>, key: &str| -> Vec<Value> {
        match map.get(key) {
            None => Vec::new(),
            Some(Value::Array(items)) => items.clone(),
            Some(_) => {
                cx.say(&format!("/{key}"), format!("{key} must be a list."));
                Vec::new()
            }
        }
    };
    for (i, entry) in list(cx, "lists").iter().enumerate().take(items::MAX_LISTS) {
        let bind = entry.get("bind").and_then(Value::as_str).map(str::to_owned);
        let mut rest = entry.clone();
        if let Some(object) = rest.as_object_mut() {
            object.remove("bind");
        }
        if bind
            .as_deref()
            .is_some_and(|b| !b.starts_with('/') || b.len() > 256)
        {
            spec.problems.push(format!(
                "/lists/{i}/bind must be a JSON pointer into the state."
            ));
            continue;
        }
        match items::ListSpec::parse(&rest) {
            Ok(list) if spec.lists.iter().any(|(l, _)| l.id == list.id) => {
                spec.problems
                    .push(format!("/lists/{i}/id {} is already a list.", list.id));
            }
            Ok(list) if list.id == items::ATTENTION && bind.is_some() => {
                spec.problems.push(format!(
                    "/lists/{i}/bind: the attention list reads only task events."
                ));
            }
            Ok(list) => spec.lists.push((list, bind)),
            Err(why) => spec.problems.push(format!("/lists/{i}: {why}")),
        }
    }
    if let Some(value) = map.get("captures") {
        let (captures, problems) = capture::parse_captures(value);
        spec.captures = captures;
        spec.problems
            .extend(problems.iter().map(ToString::to_string));
    }
    for (i, entry) in list(cx, "sequences").iter().enumerate().take(64) {
        let keys = entry.get("keys").and_then(Value::as_str);
        let command = entry.get("command").and_then(Value::as_str);
        match (keys, command) {
            (Some(keys), Some(command)) if commands.iter().any(|c| c.id == command) => {
                match reach::parse_sequence(keys) {
                    Ok(_) => spec.sequences.push((keys.to_owned(), command.to_owned())),
                    Err(why) => spec.problems.push(format!("/sequences/{i}/keys: {why}")),
                }
            }
            (Some(_), Some(command)) => spec.problems.push(format!(
                "/sequences/{i}/command names no command {command}."
            )),
            _ => spec.problems.push(format!(
                "/sequences/{i} needs keys such as \"ctrl-x n\" and a command id."
            )),
        }
    }
    if let Some(Value::Object(layouts)) = map.get("layouts") {
        for (class, layout) in layouts {
            if let Some(root) = layout.get("root") {
                summonable(
                    cx,
                    root,
                    &format!("/layouts/{class}/root"),
                    0,
                    &mut spec.summonable,
                );
            }
        }
    }
    spec
}

/// Collects the ids of leaves marked `"summonable": true`. The id is the node's pointer, as
/// [`layout_node`] assigns it.
fn summonable(cx: &mut Cx<'_>, node: &Value, at: &str, depth: usize, out: &mut Vec<String>) {
    if depth > 12 {
        return;
    }
    let kind = node.get("kind").and_then(Value::as_str).unwrap_or_default();
    match node.get("summonable") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) if matches!(kind, "part" | "view" | "slot") => {
            out.push(at.to_owned())
        }
        Some(Value::Bool(true)) => cx.say(
            &format!("{at}/summonable"),
            "Only a part, view or slot can be summonable.",
        ),
        Some(_) => cx.say(
            &format!("{at}/summonable"),
            "summonable must be true or false.",
        ),
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for (i, child) in children.iter().enumerate() {
            summonable(cx, child, &format!("{at}/children/{i}"), depth + 1, out);
        }
    }
    for key in ["base", "layer"] {
        if let Some(child) = node.get(key) {
            summonable(cx, child, &format!("{at}/{key}"), depth + 1, out);
        }
    }
}

fn state(cx: &mut Cx<'_>, value: Option<&Value>) -> Option<(u32, Value, Value)> {
    let Some(value) = value else {
        cx.say("", "state is required.");
        return None;
    };
    let map = cx.object(value, "/state", &["schemaVersion", "schema", "initial"])?;
    let version = match map.get("schemaVersion").and_then(Value::as_u64) {
        Some(v) if (1..=1_000_000).contains(&v) => v as u32,
        _ => {
            cx.say(
                "/state/schemaVersion",
                "schemaVersion must be a whole number from 1.",
            );
            1
        }
    };
    let schema = map.get("schema").cloned().unwrap_or(Value::Null);
    if let Some((at, message)) = reduce::lint(&schema, "/state/schema", 0) {
        cx.say(&at, message);
        return None;
    }
    let initial = map.get("initial").cloned().unwrap_or(Value::Null);
    for mismatch in reduce::check(&schema, &initial) {
        cx.say(
            &format!("/state/initial{}", mismatch.pointer),
            mismatch.message,
        );
    }
    if reduce::size(&initial) > reduce::MAX_STATE {
        cx.say(
            "/state/initial",
            "The initial state is larger than 256 KiB.",
        );
    }
    Some((version, schema, initial))
}

fn tone(cx: &mut Cx<'_>, map: &Map<String, Value>, at: &str) -> Tone {
    match map.get("tone").and_then(Value::as_str) {
        None | Some("plain") => Tone::Plain,
        Some("dim") => Tone::Dim,
        Some("strong") => Tone::Strong,
        Some("danger") => Tone::Danger,
        Some("success") => Tone::Success,
        Some("gold") => Tone::Gold,
        Some(_) => {
            cx.say(
                &format!("{at}/tone"),
                "tone must be plain, dim, strong, danger, success or gold.",
            );
            Tone::Plain
        }
    }
}

fn align(cx: &mut Cx<'_>, map: &Map<String, Value>, at: &str) -> Align {
    match map.get("align").and_then(Value::as_str) {
        None | Some("start") => Align::Start,
        Some("center") => Align::Center,
        Some("end") => Align::End,
        Some("between") => Align::Between,
        Some(_) => {
            cx.say(
                &format!("{at}/align"),
                "align must be start, center, end or between.",
            );
            Align::Start
        }
    }
}

pub const ICONS: &[&str] = &[
    "search",
    "new",
    "sidebar",
    "terminal",
    "inbox",
    "chevron-left",
    "chevron-right",
    "chevron-down",
    "stop",
    "branch",
    "file",
    "folder",
    "layers",
    "device",
    "arrow-up",
    "check",
    "alert",
    "clock",
    "review",
];

fn element(cx: &mut Cx<'_>, value: &Value, at: &str, depth: usize) -> Option<El> {
    cx.nodes += 1;
    cx.deepest = cx.deepest.max(depth);
    if depth > MAX_DEPTH * 2 {
        return None;
    }
    const COMMON: &[&str] = &["type", "when", "grow"];
    let kind = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let extra: &[&str] = match kind.as_str() {
        "text" => &["text", "tone", "size", "mono"],
        "markdown" => &["text"],
        "icon" => &["name", "tone"],
        "stack" => &["children", "gap", "align"],
        "row" => &["children", "gap", "wrap", "align"],
        "grid" => &["children", "columns", "gap"],
        "scroll" => &["children", "height"],
        "list" => &["items", "item", "empty", "on", "label"],
        "table" => &["rows", "columns", "height", "on", "label"],
        "form" => &["schema", "fields", "submit", "on", "reset", "label"],
        "input" => &["bind", "label", "placeholder", "on", "debounce"],
        "select" => &["bind", "label", "options", "on"],
        "toggle" => &["bind", "label", "on"],
        "slider" => &["bind", "label", "min", "max", "step", "on"],
        "button" => &["label", "icon", "tone", "value", "on", "enabled"],
        "gauge" | "progress" => &["value", "max", "label"],
        "sparkline" => &["values", "label"],
        "board" => &[
            "lanes",
            "cards",
            "title",
            "detail",
            "laneTitle",
            "onMove",
            "actions",
            "label",
        ],
        "cellgrid" => &[
            "cells", "columns", "size", "glyph", "color", "onClick", "onKey", "label",
        ],
        "timer" => &["every", "running", "on"],
        "embed" => &["part", "props"],
        _ => {
            cx.say(
                &format!("{at}/type"),
                format!("“{kind}” is not an element of Surfaces version 1."),
            );
            return None;
        }
    };
    let allowed: Vec<&str> = COMMON.iter().chain(extra).copied().collect();
    let map = cx.object(value, at, &allowed)?;
    let children = |cx: &mut Cx<'_>| -> Vec<El> {
        match map.get("children") {
            Some(Value::Array(items)) => items
                .iter()
                .enumerate()
                .filter_map(|(i, c)| element(cx, c, &format!("{at}/children/{i}"), depth + 1))
                .collect(),
            _ => {
                cx.say(at, "children must be a list.");
                Vec::new()
            }
        }
    };
    let gap = |cx: &mut Cx<'_>| cx.number(map, "gap", at, (0., 48.)).unwrap_or(8.) as f32;
    let label = |cx: &mut Cx<'_>, fallback: &str| {
        cx.optional_text(map, "label", at, 64)
            .unwrap_or_else(|| fallback.to_owned())
    };
    let on = |cx: &mut Cx<'_>, key: &str| steps(cx, map.get(key), &format!("{at}/{key}"));
    let kind = match kind.as_str() {
        "text" => Kind::Text {
            text: cx.expr(map, "text", at, true)?,
            tone: tone(cx, map, at),
            size: match map.get("size").and_then(Value::as_str) {
                Some("small") => TextSize::Small,
                None | Some("body") => TextSize::Body,
                Some("title") => TextSize::Title,
                Some("heading") => TextSize::Heading,
                Some(_) => {
                    cx.say(
                        &format!("{at}/size"),
                        "size must be small, body, title or heading.",
                    );
                    TextSize::Body
                }
            },
            mono: cx.flag(map, "mono", at),
        },
        "markdown" => Kind::Markdown {
            text: cx.expr(map, "text", at, true)?,
        },
        "icon" => {
            let name = cx.text(map, "name", at, 24)?;
            if !ICONS.contains(&name.as_str()) {
                cx.say(&format!("{at}/name"), "name must be one of Studio’s icons.");
            }
            Kind::Icon {
                name,
                tone: tone(cx, map, at),
            }
        }
        "stack" => Kind::Stack {
            children: children(cx),
            gap: gap(cx),
            align: align(cx, map, at),
        },
        "row" => Kind::Row {
            children: children(cx),
            gap: gap(cx),
            wrap: cx.flag(map, "wrap", at),
            align: align(cx, map, at),
        },
        "grid" => Kind::Grid {
            children: children(cx),
            columns: cx.number(map, "columns", at, (1., 12.)).unwrap_or(2.) as u16,
            gap: gap(cx),
        },
        "scroll" => Kind::Scroll {
            children: children(cx),
            height: cx.number(map, "height", at, (40., 4096.)).map(|n| n as f32),
        },
        "list" => {
            let item = element(
                cx,
                map.get("item").unwrap_or(&Value::Null),
                &format!("{at}/item"),
                depth + 1,
            )?;
            repeated(cx, &item);
            Kind::List {
                items: cx.expr(map, "items", at, true)?,
                item: Box::new(item),
                empty: cx.optional_text(map, "empty", at, 128),
                on: on(cx, "on"),
                label: label(cx, "List"),
            }
        }
        "table" => {
            let mut columns = Vec::new();
            match map.get("columns").and_then(Value::as_array) {
                Some(items) if !items.is_empty() && items.len() <= 12 => {
                    for (i, c) in items.iter().enumerate() {
                        let at = format!("{at}/columns/{i}");
                        let Some(inner) = cx.object(c, &at, &["title", "value", "width"]) else {
                            continue;
                        };
                        let (Some(title), Some(value)) = (
                            cx.text(inner, "title", &at, 48),
                            cx.expr(inner, "value", &at, true),
                        ) else {
                            continue;
                        };
                        let width = cx
                            .number(inner, "width", &at, (24., 1200.))
                            .map(|n| n as f32);
                        columns.push(Column {
                            title,
                            value,
                            width,
                        });
                    }
                }
                _ => cx.say(&format!("{at}/columns"), "A table has 1 to 12 columns."),
            }
            Kind::Table {
                rows: cx.expr(map, "rows", at, true)?,
                columns,
                height: cx.number(map, "height", at, (80., 4096.)).unwrap_or(280.) as f32,
                on: on(cx, "on"),
                label: label(cx, "Table"),
            }
        }
        "form" => {
            let schema_at = map
                .get("schema")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let object = cx.schema.pointer(&schema_at).cloned();
            let properties = object
                .as_ref()
                .and_then(|o| o.get("properties"))
                .and_then(Value::as_object)
                .cloned();
            let Some(properties) = properties.filter(|_| schema_at.starts_with('/')) else {
                cx.say(
                    &format!("{at}/schema"),
                    "schema must point to an object schema inside state.schema.",
                );
                return None;
            };
            let mut fields = Vec::new();
            match map.get("fields").and_then(Value::as_array) {
                Some(items) if !items.is_empty() && items.len() <= 24 => {
                    for (i, f) in items.iter().enumerate() {
                        match f.as_str().and_then(|name| properties.get(name).map(|s| (name, s))) {
                            Some((_, s)) if form_field(s) && !form_bounds(s) => cx.say(
                                &format!("{at}/fields/{i}"),
                                "A number field's minimum must not be above its maximum, and an integer field needs a whole number between them.",
                            ),
                            Some((name, s)) if form_field(s) => fields.push(Field { name: name.to_owned(), schema: s.clone() }),
                            Some(_) => cx.say(&format!("{at}/fields/{i}"), "A form field is text, a choice, true or false, or a number."),
                            None => cx.say(&format!("{at}/fields/{i}"), "fields must name properties of the schema."),
                        }
                    }
                }
                _ => cx.say(
                    &format!("{at}/fields"),
                    "fields lists 1 to 24 property names in order.",
                ),
            }
            let required = object
                .as_ref()
                .and_then(|o| o.get("required"))
                .and_then(Value::as_array)
                .map(|names| {
                    names
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|name| fields.iter().any(|f| f.name == *name))
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            Kind::Form {
                fields,
                required,
                submit: cx
                    .optional_text(map, "submit", at, 32)
                    .unwrap_or_else(|| "Submit".into()),
                on: on(cx, "on"),
                reset: cx.flag(map, "reset", at),
                label: label(cx, "Form"),
            }
        }
        "input" => Kind::Input {
            bind: cx.pointer(map, "bind", at)?,
            label: cx.text(map, "label", at, 64)?,
            placeholder: cx
                .optional_text(map, "placeholder", at, 96)
                .unwrap_or_default(),
            on: on(cx, "on"),
            debounce: cx
                .number(map, "debounce", at, (100., 10_000.))
                .map(|n| n as u32),
        },
        "select" => Kind::Select {
            bind: cx.pointer(map, "bind", at)?,
            label: cx.text(map, "label", at, 64)?,
            options: cx.expr(map, "options", at, true)?,
            on: on(cx, "on"),
        },
        "toggle" => Kind::Toggle {
            bind: cx.pointer(map, "bind", at)?,
            label: cx.text(map, "label", at, 64)?,
            on: on(cx, "on"),
        },
        "slider" => {
            let min = cx.number(map, "min", at, (-1e9, 1e9)).unwrap_or(0.);
            let max = cx.number(map, "max", at, (-1e9, 1e9)).unwrap_or(100.);
            if max <= min {
                cx.say(&format!("{at}/max"), "max must be larger than min.");
            }
            Kind::Slider {
                bind: cx.pointer(map, "bind", at)?,
                label: cx.text(map, "label", at, 64)?,
                min,
                max,
                step: cx.number(map, "step", at, (1e-6, 1e9)).unwrap_or(1.),
                on: on(cx, "on"),
            }
        }
        "button" => {
            let icon = cx.optional_text(map, "icon", at, 24);
            if icon.as_deref().is_some_and(|i| !ICONS.contains(&i)) {
                cx.say(&format!("{at}/icon"), "icon must be one of Studio’s icons.");
            }
            let tone = map.get("tone").and_then(Value::as_str);
            if tone.is_some_and(|t| !matches!(t, "primary" | "plain" | "danger")) {
                cx.say(
                    &format!("{at}/tone"),
                    "A button tone is primary, plain or danger.",
                );
            }
            Kind::Button {
                label: cx.expr(map, "label", at, true)?,
                icon,
                primary: tone == Some("primary"),
                danger: tone == Some("danger"),
                value: cx.expr(map, "value", at, false),
                on: on(cx, "on"),
                enabled: cx.expr(map, "enabled", at, false),
            }
        }
        "gauge" => Kind::Gauge {
            value: cx.expr(map, "value", at, true)?,
            max: cx.expr(map, "max", at, false).unwrap_or(Value::from(100)),
            label: cx
                .expr(map, "label", at, false)
                .unwrap_or(Value::String(String::new())),
        },
        "progress" => Kind::Progress {
            value: cx.expr(map, "value", at, true)?,
            max: cx.expr(map, "max", at, false).unwrap_or(Value::from(100)),
            label: cx
                .expr(map, "label", at, false)
                .unwrap_or(Value::String(String::new())),
        },
        "sparkline" => Kind::Sparkline {
            values: cx.expr(map, "values", at, true)?,
            label: cx
                .expr(map, "label", at, false)
                .unwrap_or(Value::String(String::new())),
        },
        "board" => {
            let mut actions = Vec::new();
            if let Some(items) = map.get("actions") {
                match items.as_array() {
                    Some(items) if items.len() <= 6 => {
                        for (i, a) in items.iter().enumerate() {
                            let at = format!("{at}/actions/{i}");
                            let Some(inner) = cx.object(a, &at, &["label", "on", "when"]) else {
                                continue;
                            };
                            let Some(label) = cx.text(inner, "label", &at, 32) else {
                                continue;
                            };
                            let on = steps(cx, inner.get("on"), &format!("{at}/on"));
                            let when = cx.expr(inner, "when", &at, false);
                            actions.push(CardAction { label, on, when });
                        }
                    }
                    _ => cx.say(
                        &format!("{at}/actions"),
                        "A board has at most 6 card actions.",
                    ),
                }
            }
            Kind::Board {
                lanes: cx.expr(map, "lanes", at, true)?,
                cards: map
                    .get("cards")
                    .and_then(Value::as_str)
                    .unwrap_or("cards")
                    .to_owned(),
                title: cx
                    .expr(map, "title", at, false)
                    .unwrap_or_else(|| serde_json::json!({"$item": "/title"})),
                detail: cx.expr(map, "detail", at, false),
                lane_title: cx
                    .expr(map, "laneTitle", at, false)
                    .unwrap_or_else(|| serde_json::json!({"$item": "/title"})),
                on_move: on(cx, "onMove"),
                actions,
                label: label(cx, "Board"),
            }
        }
        "cellgrid" => Kind::Cellgrid {
            cells: cx.expr(map, "cells", at, true)?,
            columns: cx.number(map, "columns", at, (1., 64.)).unwrap_or(8.) as u16,
            size: cx.number(map, "size", at, (16., 96.)).unwrap_or(40.) as f32,
            glyph: cx
                .expr(map, "glyph", at, false)
                .unwrap_or_else(|| serde_json::json!({"$item": ""})),
            color: cx.expr(map, "color", at, false),
            on_click: on(cx, "onClick"),
            on_key: on(cx, "onKey"),
            label: label(cx, "Grid"),
        },
        "timer" => Kind::Timer {
            every: cx
                .number(map, "every", at, (250., 3_600_000.))
                .unwrap_or(1000.) as u32,
            running: cx
                .expr(map, "running", at, false)
                .unwrap_or(Value::Bool(true)),
            on: on(cx, "on"),
        },
        _ => {
            let Some(part) = map
                .get("part")
                .and_then(Value::as_str)
                .and_then(Part::parse)
            else {
                cx.say(&format!("{at}/part"), "part must name a Studio part.");
                return None;
            };
            Kind::Embed {
                part,
                props: props(cx, part, map.get("props"), &format!("{at}/props")),
            }
        }
    };
    Some(El {
        key: at.to_owned(),
        when: cx.expr(map, "when", at, false),
        grow: cx.flag(map, "grow", at),
        kind,
    })
}

/// Refuses what cannot repeat in a list's item. Studio keeps one keyboard cursor, focus, scroll
/// position, draft or tick for each place in a view, and finds a board or grid again by its place
/// when a person acts on it. Every copy of such an element in a list would share them, so only
/// the first copy could take the keyboard and a move could reach the wrong copy. Text, buttons,
/// choices, meters, embeds and lists that run no steps repeat freely. An embed of a replaced part
/// repeats its replacement, which [`repeated_replacements`] checks once every view is read.
fn repeated(cx: &mut Cx<'_>, el: &El) {
    let mut found = Vec::new();
    kept_by_place(el, &mut found);
    for (at, why) in found {
        cx.say(at, why);
    }
}

/// Each element of `el` that cannot repeat, with why. An inner list already checked its own item.
fn kept_by_place<'a>(el: &'a El, out: &mut Vec<(&'a str, &'static str)>) {
    let why = match &el.kind {
        Kind::List { on, .. } if !on.is_empty() => Some(
            "A list inside a list's item cannot run steps, because its copies would share one keyboard cursor. Put the steps on a button in its item, or on the outer list.",
        ),
        Kind::Table { .. } => Some(
            "A table cannot repeat in a list's item, because its copies would share one scroll position and keyboard cursor. Place it beside the list.",
        ),
        Kind::Board { .. } => Some(
            "A board cannot repeat in a list's item, because a card's move or action could not tell which copy it came from. Place it beside the list.",
        ),
        Kind::Cellgrid { .. } => Some(
            "A grid cannot repeat in a list's item, because its copies would share one keyboard cursor. Place it beside the list.",
        ),
        Kind::Form { .. } | Kind::Input { .. } => Some(
            "A form or input cannot repeat in a list's item, because its copies would share one draft. Place it beside the list, or use buttons or choices in the item.",
        ),
        Kind::Scroll { .. } => Some(
            "A scroll cannot repeat in a list's item, because its copies would share one scroll position. Place it around the list.",
        ),
        Kind::Timer { .. } => Some(
            "A timer cannot repeat in a list's item, because its copies would share one tick. Place it beside the list.",
        ),
        _ => None,
    };
    if let Some(why) = why {
        out.push((el.key.as_str(), why));
    }
    if !matches!(el.kind, Kind::List { .. }) {
        for child in el.children() {
            kept_by_place(child, out);
        }
    }
}

/// The parts that `el` embeds where a list repeats them, with each embed's place. `inside` says
/// `el` is already in a list's item.
fn repeated_embeds<'a>(el: &'a El, inside: bool, out: &mut Vec<(&'a str, Part)>) {
    if inside && let Kind::Embed { part, .. } = &el.kind {
        out.push((el.key.as_str(), *part));
    }
    let inside = inside || matches!(el.kind, Kind::List { .. });
    for child in el.children() {
        repeated_embeds(child, inside, out);
    }
}

/// What a view holds that cannot repeat, and the parts it embeds anywhere.
struct Repeats<'a> {
    kept: Option<(&'a str, &'static str)>,
    embeds: BTreeSet<Part>,
}

/// The view, place and reason of an element that cannot repeat.
type Kept<'a> = (&'a str, &'a str, &'static str);

/// The parts on the way to a view, which draw as themselves inside it. One bit for each part.
type OnWay = u16;

const _: () = assert!(Part::ALL.len() <= OnWay::BITS as usize);

fn bit(part: Part) -> OnWay {
    1 << part as u32
}

/// An embed in a list's item draws the view that replaces its part once for every item, so that
/// view is held to the rule of the item itself, and so is every replacement it embeds in turn.
/// While its replacement draws, a part is itself, so the walk ends at a part already on its way.
///
/// Each view is checked with exactly the parts on the way that its drawings can have. A view
/// leaf or a slot entry starts a drawing with none, and a part leaf starts its replacement with
/// that part. From there every embed is followed as the renderer follows it. Conditions and
/// closed tabs count as shown. A view that nothing draws is checked as if its part, or without
/// one the view itself, were placed in a layout. That never adds a drawing to another view.
///
/// A replacement meets each set of parts on its way at most once, so with seven parts the walk
/// has at most 448 steps past the placed views, however the replacements embed each other.
fn repeated_replacements(
    manifest: &Manifest,
    views: &BTreeMap<String, Result<View, String>>,
    problems: &mut Vec<Problem>,
) {
    let summaries: BTreeMap<&str, Repeats<'_>> = views
        .iter()
        .filter_map(|(id, found)| found.as_ref().ok().map(|view| (id.as_str(), view)))
        .map(|(id, view)| {
            let mut kept = Vec::new();
            kept_by_place(&view.root, &mut kept);
            let mut embeds = BTreeSet::new();
            view.root.walk(&mut |el| {
                if let Kind::Embed { part, .. } = &el.kind {
                    embeds.insert(*part);
                }
            });
            (
                id,
                Repeats {
                    kept: kept.first().copied(),
                    embeds,
                },
            )
        })
        .collect();
    // The view drawn for a part is its first replacement whose view can draw, as the slots
    // resolve it.
    let mut drawn: BTreeMap<Part, &str> = BTreeMap::new();
    for replacement in &manifest.replacements {
        if summaries.contains_key(replacement.view.as_str()) {
            drawn
                .entry(replacement.part)
                .or_insert(replacement.view.as_str());
        }
    }
    let mut next: Vec<(&str, OnWay)> = Vec::new();
    for layout in [
        &manifest.layouts.compact,
        &manifest.layouts.regular,
        &manifest.layouts.wide,
    ]
    .into_iter()
    .flatten()
    {
        layout.root.walk(&mut |node| match &node.tree {
            Tree::View { view } => next.push((view.as_str(), 0)),
            Tree::Part { part, .. } => next.extend(drawn.get(part).map(|view| (*view, bit(*part)))),
            _ => {}
        });
    }
    next.extend(placed_by(&manifest.slots));
    // Every view that can draw, with each set of parts that can be on the way to it.
    let mut reached: BTreeMap<&str, BTreeSet<OnWay>> = BTreeMap::new();
    while let Some((id, on_way)) = next.pop() {
        let (Some(Ok(view)), Some(summary)) = (views.get(id), summaries.get(id)) else {
            continue;
        };
        let ways = reached.entry(id).or_default();
        let first = ways.is_empty();
        if !ways.insert(on_way) {
            continue;
        }
        // A view's own slot entries exist while it is drawn, and each starts a drawing.
        if first {
            next.extend(placed_by(&view.slots));
        }
        for part in &summary.embeds {
            if on_way & bit(*part) == 0
                && let Some(inner) = drawn.get(part)
            {
                next.push((*inner, on_way | bit(*part)));
            }
        }
    }
    let mut known = BTreeMap::new();
    for (id, found) in views {
        let Ok(view) = found else { continue };
        let mut embeds = Vec::new();
        repeated_embeds(&view.root, false, &mut embeds);
        if embeds.is_empty() {
            continue;
        }
        let ways = reached.remove(id.as_str()).unwrap_or_else(|| {
            let replaced: BTreeSet<OnWay> = manifest
                .replacements
                .iter()
                .filter(|r| r.view == *id)
                .map(|r| bit(r.part))
                .collect();
            if replaced.is_empty() {
                BTreeSet::from([0])
            } else {
                replaced
            }
        });
        // A view can embed one part many times, and every place has the same answer.
        let mut answers: BTreeMap<Part, Option<Kept<'_>>> = BTreeMap::new();
        for (at, part) in embeds {
            // A bundle lists at most 64 problems, as every check of an element does.
            if problems.len() >= 64 {
                return;
            }
            let found = *answers.entry(part).or_insert_with(|| {
                ways.iter().find_map(|on_way| {
                    repeated_replacement(part, *on_way, &drawn, &summaries, &mut known)
                })
            });
            if let Some((inner, inner_at, why)) = found {
                problems.push(Problem {
                    file: format!("views/{id}.json"),
                    pointer: at.to_owned(),
                    message: format!(
                        "This embed repeats with its list's item, and views/{inner}.json draws for its part. Its element at {inner_at} cannot repeat. {why}"
                    ),
                });
            }
        }
    }
}

/// The views that slot entries place. Each starts a drawing with no part on its way.
fn placed_by(entries: &[Entry]) -> impl Iterator<Item = (&str, OnWay)> {
    entries.iter().filter_map(|entry| match &entry.content {
        Content::View(view) => Some((view.as_str(), 0)),
        Content::Button { .. } => None,
    })
}

/// The first element that cannot repeat in the view drawn for `part`, or in a replacement that
/// view embeds in turn, with that view's id and why. `known` keeps each answer, so no part is
/// walked twice with the same parts on its way.
fn repeated_replacement<'a>(
    part: Part,
    on_way: OnWay,
    drawn: &BTreeMap<Part, &'a str>,
    summaries: &BTreeMap<&'a str, Repeats<'a>>,
    known: &mut BTreeMap<(Part, OnWay), Option<Kept<'a>>>,
) -> Option<Kept<'a>> {
    if on_way & bit(part) != 0 {
        return None;
    }
    let view = *drawn.get(&part)?;
    let summary = summaries.get(view)?;
    if let Some((at, why)) = summary.kept {
        return Some((view, at, why));
    }
    if let Some(found) = known.get(&(part, on_way)) {
        return *found;
    }
    let found = summary.embeds.iter().find_map(|inner| {
        repeated_replacement(*inner, on_way | bit(part), drawn, summaries, known)
    });
    known.insert((part, on_way), found);
    found
}

fn form_field(schema: &Value) -> bool {
    matches!(
        schema.get("type").and_then(Value::as_str),
        Some("string" | "boolean" | "number" | "integer")
    )
}

/// A number field's bounds can hold a value: the minimum is not above the maximum, and an
/// integer field has a whole number between them. Fields of other types always pass.
fn form_bounds(schema: &Value) -> bool {
    let kind = schema.get("type").and_then(Value::as_str);
    if !matches!(kind, Some("number" | "integer")) {
        return true;
    }
    let (lo, hi) = (
        schema.get("minimum").and_then(Value::as_f64),
        schema.get("maximum").and_then(Value::as_f64),
    );
    match (lo, hi) {
        (Some(lo), Some(hi)) if kind == Some("integer") => lo.ceil() <= hi.floor(),
        (Some(lo), Some(hi)) => lo <= hi,
        _ => true,
    }
}

fn view(cx: &mut Cx<'_>, id: &str, value: &Value, bytes: usize) -> Option<Result<View, String>> {
    let map = cx.object(
        value,
        "",
        &["view", "id", "title", "root", "slots", "commands"],
    )?;
    if map.get("view").and_then(Value::as_u64) != Some(1) {
        cx.say("/view", "view must be 1.");
    }
    if map.get("id").and_then(Value::as_str) != Some(id) {
        cx.say("/id", "id must match the file name.");
    }
    let title = cx.text(map, "title", "", 64)?;
    cx.nodes = 0;
    cx.deepest = 0;
    let root = element(cx, map.get("root").unwrap_or(&Value::Null), "/root", 1);
    let mut replacements = Vec::new();
    let slots = slot_list(cx, map.get("slots"), "/slots", &mut replacements);
    if !replacements.is_empty() {
        cx.say("/slots", "Only the manifest can replace a part.");
    }
    let commands = command_list(cx, map.get("commands"), "/commands");
    let over = if bytes > MAX_IR {
        Some("This view is larger than 256 KiB.")
    } else if cx.nodes > MAX_NODES {
        Some("This view has more than 4,000 elements.")
    } else if cx.deepest > MAX_DEPTH {
        Some("This view is nested deeper than 32 levels.")
    } else {
        None
    };
    if let Some(over) = over {
        return Some(Err(over.to_owned()));
    }
    Some(Ok(View {
        id: id.to_owned(),
        title,
        root: root?,
        slots,
        commands,
        nodes: cx.nodes,
    }))
}

fn flow(cx: &mut Cx<'_>, id: &str, value: &Value) -> Option<Flow> {
    let map = cx.object(
        value,
        "",
        &[
            "flow", "id", "title", "input", "steps", "success", "failure",
        ],
    )?;
    if map.get("flow").and_then(Value::as_u64) != Some(1) {
        cx.say("/flow", "flow must be 1.");
    }
    if map.get("id").and_then(Value::as_str) != Some(id) {
        cx.say("/id", "id must match the file name.");
    }
    let title = cx.text(map, "title", "", 64)?;
    if let Some(input) = map.get("input")
        && let Some((at, message)) = reduce::lint(input, "/input", 0)
    {
        cx.say(&at, message);
    }
    let mut out = Vec::new();
    let Some(items) = map
        .get("steps")
        .and_then(Value::as_array)
        .filter(|s| !s.is_empty() && s.len() <= 8)
    else {
        cx.say("/steps", "A flow has 1 to 8 steps.");
        return None;
    };
    let mut ids = BTreeSet::new();
    for (i, s) in items.iter().enumerate() {
        let at = format!("/steps/{i}");
        let Some(inner) = cx.object(
            s,
            &at,
            &["id", "run", "title", "command", "path", "allowFailure"],
        ) else {
            continue;
        };
        let Some(step_id) = inner
            .get("id")
            .and_then(Value::as_str)
            .filter(|v| valid_id(v, 1))
        else {
            cx.say(
                &format!("{at}/id"),
                "id must be 1 to 40 lowercase letters, digits or hyphens.",
            );
            continue;
        };
        if !ids.insert(step_id.to_owned()) {
            cx.say(&format!("{at}/id"), "Two steps have this id.");
        }
        let Some(title) = cx.text(inner, "title", &at, 64) else {
            continue;
        };
        let kind = match inner.get("run").and_then(Value::as_str) {
            Some("terminal.run") => {
                let command: Option<Vec<String>> = inner
                    .get("command")
                    .and_then(Value::as_array)
                    .filter(|words| words.iter().all(Value::is_string))
                    .map(|words| {
                        words
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    });
                match command {
                    Some(words) if valid_command(&words) => FlowKind::Terminal { command: words },
                    _ => {
                        cx.say(&format!("{at}/command"), "command is a literal list of 1 to 16 words. The program is a plain name, and no argument holds a character that cannot be seen.");
                        continue;
                    }
                }
            }
            Some("files.read") => match inner.get("path").and_then(Value::as_str) {
                Some(path) if safe_path(path) => FlowKind::FilesRead {
                    path: path.to_owned(),
                },
                _ => {
                    cx.say(
                        &format!("{at}/path"),
                        "path is a literal relative path inside the repository.",
                    );
                    continue;
                }
            },
            Some("task.read") => FlowKind::TaskRead,
            _ => {
                cx.say(
                    &format!("{at}/run"),
                    "run must be terminal.run, files.read or task.read.",
                );
                continue;
            }
        };
        out.push(FlowStep {
            id: step_id.to_owned(),
            title,
            kind,
        });
    }
    // `success` is required and `failure` is optional. Either one, when present, is a list.
    for key in ["success", "failure"] {
        match map.get(key) {
            Some(Value::Array(ops)) if ops.len() <= 64 => {
                for (i, op) in ops.iter().enumerate() {
                    let kind = op.get("op").and_then(Value::as_str);
                    let names = |key: &str| op.get(key).is_some_and(Value::is_string);
                    if !matches!(
                        kind,
                        Some("add" | "remove" | "replace" | "move" | "copy" | "test")
                    ) || !names("path")
                    {
                        cx.say(
                            &format!("/{key}/{i}"),
                            "A patch operation needs op and path.",
                        );
                    } else if matches!(kind, Some("move" | "copy")) && !names("from") {
                        // The runner refuses such a flow whole, so it is a problem here first.
                        cx.say(&format!("/{key}/{i}"), "move and copy need from.");
                    }
                }
            }
            None if key == "failure" => {}
            _ => cx.say(
                &format!("/{key}"),
                format!("{key} must be a list of at most 64 patch operations."),
            ),
        }
    }
    Some(Flow {
        id: id.to_owned(),
        title,
        steps: out,
    })
}

/// The words of a command as one line that reads back to exactly those words. A word that is
/// empty or holds a space, a quote or another sign is quoted as a shell would read it, so
/// `git add 'a b'` and `git add a b` never look alike. Install, an update's diff and the question
/// before a run all show this line.
pub fn command_line(words: &[String]) -> String {
    words
        .iter()
        .map(|word| crate::working_set::capture::quote(word))
        .collect::<Vec<_>>()
        .join(" ")
}

/// A program name and literal arguments. Nothing is interpreted by a shell. Every character of an
/// argument can be seen, so two commands that look the same to a person are the same.
pub fn valid_command(words: &[String]) -> bool {
    let Some((program, args)) = words.split_first() else {
        return false;
    };
    // A leading dash would read as an option, not as a program. The terminal refuses it too.
    words.len() <= 16
        && !program.is_empty()
        && program.len() <= 64
        && !program.starts_with('-')
        && program
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
        && args
            .iter()
            .all(|a| a.len() <= 256 && !a.chars().any(|c| hidden(c) || unseen(c)))
}

/// A JSON value of a bundle. `Value` alone keeps the last of two members with one name and drops
/// the first without a word, so a file could show a reviewer one command and declare another. Here
/// such a file is an error, as it is in the runner.
struct Strict(Value);

impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictReader).map(Self)
    }
}

struct StrictReader;

impl<'de> Visitor<'de> for StrictReader {
    type Value = Value;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_f64<E>(self, value: f64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Value, A::Error> {
        let mut list = Vec::new();
        while let Some(Strict(item)) = items.next_element()? {
            list.push(item);
        }
        Ok(Value::Array(list))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut members: A) -> Result<Value, A::Error> {
        let mut map = Map::new();
        while let Some(name) = members.next_key::<String>()? {
            let Strict(value) = members.next_value()?;
            if map.insert(name, value).is_some() {
                return Err(A::Error::custom("two members have one name"));
            }
        }
        Ok(Value::Object(map))
    }
}

fn json(cx: &mut Cx<'_>, bytes: &[u8]) -> Option<Value> {
    match serde_json::from_slice::<Strict>(bytes) {
        Ok(Strict(value)) => Some(value),
        Err(error) => {
            // The reader takes every kind of value, so a name that comes twice is its only error.
            let problem = match error.classify() {
                Category::Data => "An object in this file names one member twice",
                _ => "This file is not JSON",
            };
            let (line, column) = (error.line(), error.column());
            cx.say("", format!("{problem} (line {line}, column {column})."));
            None
        }
    }
}

fn file_name(path: &str, folder: &str) -> Option<String> {
    let name = path
        .strip_prefix(folder)?
        .strip_prefix('/')?
        .strip_suffix(".json")?;
    valid_id(name, 1).then(|| name.to_owned())
}

/// Reads a whole bundle. `hash` is the digest that the caller computed over the same files.
pub fn parse(files: &Files, hash: &str) -> Result<Bundle, Vec<Problem>> {
    parse_with(files, hash, false)
}

/// Reads the compiled-in coding layout, the only bundle with a `studio.` id.
pub(super) fn parse_builtin(files: &Files, hash: &str) -> Result<Bundle, Vec<Problem>> {
    parse_with(files, hash, true)
}

fn parse_with(files: &Files, hash: &str, builtin: bool) -> Result<Bundle, Vec<Problem>> {
    let mut problems = Vec::new();
    let bytes: usize = files.values().map(Vec::len).sum();
    let top = |message: &str| Problem {
        file: "bundle".into(),
        pointer: String::new(),
        message: message.into(),
    };
    if files.len() > MAX_FILES {
        problems.push(top("A bundle has at most 64 files."));
    }
    if bytes > MAX_BUNDLE {
        problems.push(top("A bundle is at most 1 MiB."));
    }
    let mut view_ids = BTreeSet::new();
    let mut flow_ids = BTreeSet::new();
    for path in files.keys() {
        if let Some(id) = file_name(path, "views") {
            view_ids.insert(id);
        } else if let Some(id) = file_name(path, "flows") {
            flow_ids.insert(id);
        } else if path != "surface.json" && path != "README.md" {
            let code = [
                ".ts", ".js", ".mjs", ".cjs", ".tsx", ".jsx", ".wasm", ".sh", ".py",
            ]
            .iter()
            .any(|ext| path.ends_with(ext));
            problems.push(Problem {
                file: path.clone(),
                pointer: String::new(),
                message: if code {
                    "Studio never runs code from a bundle. Declare the flow in flows/<id>.json instead.".into()
                } else {
                    "Only surface.json, README.md, views/<id>.json and flows/<id>.json belong in a bundle.".into()
                },
            });
        }
    }
    let Some(manifest_bytes) = files.get("surface.json") else {
        problems.push(top("surface.json is missing."));
        return Err(problems);
    };
    let empty = Value::Null;
    let mut flows = BTreeMap::new();
    for id in &flow_ids {
        let path = format!("flows/{id}.json");
        let mut cx = Cx {
            file: path.clone(),
            problems: &mut problems,
            flows: &flow_ids,
            views: &view_ids,
            schema: &empty,
            nodes: 0,
            deepest: 0,
            local_only: false,
            builtin,
        };
        if let Some(value) = json(&mut cx, &files[&path])
            && let Some(found) = flow(&mut cx, id, &value)
        {
            flows.insert(id.clone(), found);
        }
    }
    let manifest = {
        let mut cx = Cx {
            file: "surface.json".into(),
            problems: &mut problems,
            flows: &flow_ids,
            views: &view_ids,
            schema: &empty,
            nodes: 0,
            deepest: 0,
            local_only: false,
            builtin,
        };
        json(&mut cx, manifest_bytes).and_then(|value| manifest(&mut cx, &value))
    };
    let Some(manifest) = manifest else {
        return Err(problems);
    };
    let mut views = BTreeMap::new();
    for id in &view_ids {
        let path = format!("views/{id}.json");
        let bytes = &files[&path];
        let mut cx = Cx {
            file: path.clone(),
            problems: &mut problems,
            flows: &flow_ids,
            views: &view_ids,
            schema: &manifest.schema,
            nodes: 0,
            deepest: 0,
            local_only: false,
            builtin,
        };
        if let Some(value) = json(&mut cx, bytes)
            && let Some(found) = view(&mut cx, id, &value, bytes.len())
        {
            views.insert(id.clone(), found);
        }
    }
    repeated_replacements(&manifest, &views, &mut problems);
    let granted = &manifest.grants;
    for (id, found) in &flows {
        for (i, s) in found.steps.iter().enumerate() {
            if !granted.contains(&s.kind.grant()) {
                problems.push(Problem {
                    file: format!("flows/{id}.json"),
                    pointer: format!("/steps/{i}"),
                    message: format!(
                        "This step needs the {} grant in surface.json.",
                        s.kind.grant().name()
                    ),
                });
            }
        }
    }
    if problems.is_empty() {
        Ok(Bundle {
            manifest,
            views,
            flows,
            hash: hash.to_owned(),
            files: files.len(),
            bytes,
        })
    } else {
        Err(problems)
    }
}
