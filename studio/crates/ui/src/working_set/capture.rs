//! Terminal captures turn terminal text into rows that a list can publish.
//!
//! A capture is declared data, in a Surface's `captures[]` or as a personal capture. It maps each
//! line of a terminal selection, or of the last lines of scrollback, to named fields. The mapping
//! is either a template such as `{path}:{line:int}:{col:int}: {message}` or a set of JSON pointers
//! over JSON Lines. [`Capture::scan`] is the one function behind both the preview and a manual
//! refresh, so the same text always gives the same rows with the same keys.
//!
//! Nothing here runs anything. [`Capture::insert`] builds one line of POSIX-quoted argv for the
//! terminal's paste. The line has no newline and never holds a control character.
//!
//! All input is untrusted and bounded. A scan reads at most the last [`MAX_LINES`] lines within
//! the last [`MAX_INPUT`] bytes, skips lines longer than [`MAX_LINE`], and keeps the newest
//! [`MAX_ROWS`] distinct rows. Scrollback ends with the latest run, so a key seen twice keeps its
//! latest line. Matching is one left-to-right pass per line with no regular expressions and no
//! backtracking. Keys and digests cover whole values, and a row keeps each value within
//! [`MAX_VALUE`] bytes.
//!
//! A [`Capture`] is the durable declaration and round-trips through [`Capture::parse`] and
//! [`Capture::to_json`]. A [`Scan`] is ephemeral. A list keeps what it needs from a [`Row`],
//! normally the key, digest, display and location, and never [`Row::line`].
//!
//! One entry of `captures[]`:
//!
//! ```json
//! {
//!   "id": "failing-tests",
//!   "title": "Failing tests",
//!   "template": "FAIL {name}",
//!   "key": ["name"],
//!   "display": "{name}",
//!   "severity": "error",
//!   "rerun": ["cargo", "test", "{name}", "--", "--exact"]
//! }
//! ```
//!
//! A JSON Lines capture replaces `template` with
//! `"jsonl": {"fields": {"name": "/name"}, "when": {"/event": "failed"}}`.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// Lines a scan reads, counted back from the end of the input.
pub const MAX_LINES: usize = 20_000;
/// Distinct rows in one scan. Reading back from the newest line, the scan stops when it would
/// add one more, so the newest rows are the ones kept.
pub const MAX_ROWS: usize = 1_000;
/// Bytes a scan reads from the end of the input, before it counts lines.
pub const MAX_INPUT: usize = 4 * 1024 * 1024;
/// Longer lines are skipped and counted in [`Scan::skipped`].
pub const MAX_LINE: usize = 16 * 1024;
/// Placeholders in any template, and fields in a JSON Lines map.
pub const MAX_FIELDS: usize = 8;
/// Bytes of any template source.
pub const MAX_TEMPLATE: usize = 512;
/// Bytes a row keeps of one field value. The key and digest cover the whole value, and a value
/// cut here is listed in [`Row::cut`] so Insert never pastes part of it.
pub const MAX_VALUE: usize = 1024;
/// Bytes of a row's display text and of its preview line.
pub const MAX_DISPLAY: usize = 240;
/// Arguments in one insert.
pub const MAX_ARGS: usize = 32;
/// Bytes of the quoted line that an insert pastes.
pub const MAX_PASTE: usize = 4096;
/// Entries read from a manifest's `captures[]`.
pub const MAX_CAPTURES: usize = 32;

const MAX_NAME: usize = 32;
const MAX_ID: usize = 40;
const MAX_TITLE: usize = 80;
const MAX_POINTER: usize = 256;
const MAX_PROBLEMS: usize = 64;
const CAPTURE_KEYS: [&str; 8] = [
    "id", "title", "template", "jsonl", "key", "display", "severity", "rerun",
];

/// A problem in a capture declaration, at a JSON pointer into what was parsed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    pub pointer: String,
    pub message: String,
}

impl Problem {
    fn new(pointer: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            pointer: pointer.into(),
            message: message.into(),
        }
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.pointer.is_empty() {
            f.write_str(&self.message)
        } else {
            write!(f, "{}: {}", self.pointer, self.message)
        }
    }
}

/// How urgent a captured row is. The list layer maps this onto its own ordering.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Severity {
    #[default]
    Error,
    Warning,
    Info,
}

impl Severity {
    pub const ALL: [Self; 3] = [Self::Error, Self::Warning, Self::Info];

    pub fn name(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warning => "warning",
            Self::Info => "info",
        }
    }

    /// The exact declared name, as a manifest writes it.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.name() == name)
    }

    /// A word from tool output such as `WARN`, `note` or `FAILED`, in any case.
    pub fn from_word(word: &str) -> Option<Self> {
        const ERROR: &[&str] = &["error", "err", "fatal", "fail", "failed", "failure"];
        const WARNING: &[&str] = &["warning", "warn"];
        const INFO: &[&str] = &["info", "note", "help", "hint"];
        let is = |words: &[&str]| words.iter().any(|w| w.eq_ignore_ascii_case(word));
        if is(ERROR) {
            Some(Self::Error)
        } else if is(WARNING) {
            Some(Self::Warning)
        } else if is(INFO) {
            Some(Self::Info)
        } else {
            None
        }
    }
}

/// Whether a placeholder takes any text or only ASCII digits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Text,
    Int,
}

/// One named placeholder of a template.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Slot {
    pub name: String,
    pub kind: Kind,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Piece {
    Text(String),
    Slot(Slot),
}

/// A captured value. Int placeholders and whole JSON numbers give [`FieldValue::Int`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FieldValue {
    Text(String),
    Int(u64),
}

impl FieldValue {
    /// The value as a line or column number, when it is one.
    pub fn as_u32(&self) -> Option<u32> {
        match self {
            Self::Int(number) => u32::try_from(*number).ok(),
            Self::Text(text) if text.bytes().all(|b| b.is_ascii_digit()) => text.parse().ok(),
            Self::Text(_) => None,
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            Self::Text(text) => json!(text),
            Self::Int(number) => json!(number),
        }
    }

    /// Strings, numbers and booleans become values. Anything else does not match. Strings are
    /// cleaned and trimmed, and kept whole for the key and digest.
    fn from_json(value: &Value) -> Option<Self> {
        match value {
            Value::Number(n) => Some(
                n.as_u64()
                    .map_or_else(|| Self::Text(n.to_string()), Self::Int),
            ),
            Value::Bool(b) => Some(Self::Text(b.to_string())),
            Value::String(s) => {
                let cleaned = clean(s);
                let text = cleaned.trim();
                (!text.is_empty()).then(|| Self::Text(text.to_owned()))
            }
            _ => None,
        }
    }

    /// Cuts a text value to [`MAX_VALUE`] bytes. Answers whether anything was cut.
    fn bound(&mut self) -> bool {
        match self {
            Self::Text(text) if text.len() > MAX_VALUE => {
                let keep = bounded(text, MAX_VALUE).len();
                text.truncate(keep);
                true
            }
            Self::Text(_) | Self::Int(_) => false,
        }
    }
}

impl fmt::Display for FieldValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text(text) => f.write_str(text),
            Self::Int(number) => write!(f, "{number}"),
        }
    }
}

/// One named value of a row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Field {
    pub name: String,
    pub value: FieldValue,
}

fn find<'a>(fields: &'a [Field], name: &str) -> Option<&'a FieldValue> {
    fields.iter().find(|f| f.name == name).map(|f| &f.value)
}

/// Where a row points, from fields named `path`, `line` and `col`. The path is as printed. The
/// app normalizes it and keeps it inside the task's repository before anything opens it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Location {
    pub path: String,
    pub line: Option<u32>,
    /// Present only with a line.
    pub col: Option<u32>,
}

impl Location {
    fn from_fields(fields: &[Field]) -> Option<Self> {
        let path = find(fields, "path")?.to_string();
        let line = find(fields, "line").and_then(FieldValue::as_u32);
        let col = line.and(find(fields, "col").and_then(FieldValue::as_u32));
        Some(Self { path, line, col })
    }

    /// `path`, `path:line` or `path:line:col`.
    pub fn label(&self) -> String {
        match (self.line, self.col) {
            (Some(line), Some(col)) => format!("{}:{line}:{col}", self.path),
            (Some(line), None) => format!("{}:{line}", self.path),
            _ => self.path.clone(),
        }
    }
}

/// A capture template of literal text and 1 to [`MAX_FIELDS`] `{name}` or `{name:int}`
/// placeholders. Write `{{` and `}}` for literal braces. Two placeholders need literal text
/// between them.
///
/// Matching is leftmost and shortest, in one pass:
/// - A leading literal is found anywhere in the line. Without one, the first field starts the line.
/// - A text field ends at the first following occurrence of the next literal, or at the end of the
///   line when it is last. Its value is trimmed and must not be empty.
/// - An int field takes 1 to 19 ASCII digits, and the next literal must follow at once.
/// - Text after a final literal or int field is ignored.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Template {
    source: String,
    lead: String,
    /// Each field with the literal that follows it. Only the last literal can be empty.
    steps: Vec<(Slot, String)>,
}

impl Template {
    pub fn parse(source: &str) -> Result<Self, String> {
        let mut lead = String::new();
        let mut steps: Vec<(Slot, String)> = Vec::new();
        for piece in pieces(source, true)? {
            match piece {
                Piece::Text(text) => match steps.last_mut() {
                    Some((_, then)) => *then = text,
                    None => lead = text,
                },
                Piece::Slot(slot) => {
                    if let Some((previous, _)) = steps.last().filter(|(_, then)| then.is_empty()) {
                        return Err(format!(
                            "Put literal text between {{{}}} and {{{}}}.",
                            previous.name, slot.name
                        ));
                    }
                    if steps.iter().any(|(s, _)| s.name == slot.name) {
                        return Err(format!("{{{}}} appears twice.", slot.name));
                    }
                    steps.push((slot, String::new()));
                }
            }
        }
        if steps.is_empty() {
            return Err("A capture template needs at least one {name}.".into());
        }
        Ok(Self {
            source: source.to_owned(),
            lead,
            steps,
        })
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    pub fn slots(&self) -> impl Iterator<Item = &Slot> {
        self.steps.iter().map(|(slot, _)| slot)
    }

    /// The fields of one cleaned line, in template order, or `None` when it does not match. Text
    /// values are whole. A scan cuts them to [`MAX_VALUE`] after taking the key and digest.
    pub fn capture(&self, line: &str) -> Option<Vec<Field>> {
        let mut at = 0;
        if !self.lead.is_empty() {
            at = line.find(self.lead.as_str())? + self.lead.len();
        }
        let mut fields = Vec::with_capacity(self.steps.len());
        for (slot, then) in &self.steps {
            let rest = line.get(at..)?;
            let (value, used) = match slot.kind {
                Kind::Int => {
                    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
                    if !(1..=19).contains(&digits) || !rest[digits..].starts_with(then.as_str()) {
                        return None;
                    }
                    (FieldValue::Int(rest[..digits].parse().ok()?), digits)
                }
                Kind::Text => {
                    let end = if then.is_empty() {
                        rest.len()
                    } else {
                        rest.find(then.as_str())?
                    };
                    let text = rest[..end].trim();
                    if text.is_empty() {
                        return None;
                    }
                    (FieldValue::Text(text.to_owned()), end)
                }
            };
            fields.push(Field {
                name: slot.name.clone(),
                value,
            });
            at += used + then.len();
        }
        Some(fields)
    }
}

/// A display or argument template over the fields of one capture. Placeholders are untyped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Format {
    source: String,
    pieces: Vec<Piece>,
}

impl Format {
    /// Every placeholder must name one of `names`.
    pub fn parse(source: &str, names: &[&str]) -> Result<Self, String> {
        let pieces = pieces(source, false)?;
        let unknown = pieces.iter().find_map(|piece| match piece {
            Piece::Slot(slot) if !names.contains(&slot.name.as_str()) => Some(&slot.name),
            _ => None,
        });
        if let Some(name) = unknown {
            return Err(format!("{{{name}}} is not a field of this capture."));
        }
        Ok(Self {
            source: source.to_owned(),
            pieces,
        })
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    /// The fields it names, in order.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.pieces.iter().filter_map(|piece| match piece {
            Piece::Slot(slot) => Some(slot.name.as_str()),
            Piece::Text(_) => None,
        })
    }

    /// `None` when a named field is missing from `fields`.
    pub fn render(&self, fields: &[Field]) -> Option<String> {
        let mut out = String::new();
        for piece in &self.pieces {
            match piece {
                Piece::Text(text) => out.push_str(text),
                Piece::Slot(slot) => out.push_str(&find(fields, &slot.name)?.to_string()),
            }
        }
        Some(out)
    }
}

/// Splits a template into literal text and placeholders. `typed` allows `{name:int}`.
fn pieces(source: &str, typed: bool) -> Result<Vec<Piece>, String> {
    if source.len() > MAX_TEMPLATE {
        return Err(format!("Keep templates within {MAX_TEMPLATE} bytes."));
    }
    if source.chars().any(hidden) {
        return Err("Templates cannot hold control characters or direction marks.".into());
    }
    let mut pieces = Vec::new();
    let mut text = String::new();
    let mut slots = 0;
    let mut rest = source;
    while !rest.is_empty() {
        let stop = rest.find(['{', '}']).unwrap_or(rest.len());
        text.push_str(&rest[..stop]);
        rest = &rest[stop..];
        if let Some(after) = rest.strip_prefix("{{") {
            text.push('{');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("}}") {
            text.push('}');
            rest = after;
        } else if let Some(after) = rest.strip_prefix('{') {
            let Some(end) = after.find('}') else {
                return Err("A { has no closing }. Write {{ for a literal {.".into());
            };
            slots += 1;
            if slots > MAX_FIELDS {
                return Err(format!("Use at most {MAX_FIELDS} placeholders."));
            }
            if !text.is_empty() {
                pieces.push(Piece::Text(std::mem::take(&mut text)));
            }
            pieces.push(Piece::Slot(slot(&after[..end], typed)?));
            rest = &after[end + 1..];
        } else if !rest.is_empty() {
            return Err("Write }} for a literal }.".into());
        }
    }
    if !text.is_empty() {
        pieces.push(Piece::Text(text));
    }
    Ok(pieces)
}

fn slot(inner: &str, typed: bool) -> Result<Slot, String> {
    let shown = bounded(inner, 40);
    let (name, kind) = match inner.split_once(':') {
        None => (inner, Kind::Text),
        Some((name, "int")) if typed => (name, Kind::Int),
        Some(_) if typed => {
            return Err(format!(
                "{{{shown}}} has an unknown type. Use {{name}} or {{name:int}}."
            ));
        }
        Some(_) => {
            return Err(format!(
                "{{{shown}}} cannot carry a type here. Use {{name}}."
            ));
        }
    };
    if !valid_name(name) {
        return Err(format!(
            "{{{shown}}} needs a name of 1 to {MAX_NAME} letters, digits or underscores, starting with a letter."
        ));
    }
    Ok(Slot {
        name: name.to_owned(),
        kind,
    })
}

/// Maps each JSON object line to fields through JSON pointers.
#[derive(Clone, Debug, PartialEq)]
pub struct Jsonl {
    /// Field name and pointer, sorted by name. Each pointer must reach a string, number or
    /// boolean, or the line does not match.
    pub fields: Vec<(String, String)>,
    /// Pointer and the exact scalar it must equal, sorted by pointer.
    pub when: Vec<(String, Value)>,
}

impl Jsonl {
    /// The fields of one line, sorted by name, or `None` when it does not match.
    pub fn capture(&self, line: &str) -> Option<Vec<Field>> {
        let line = line.trim();
        if !line.starts_with('{') {
            return None;
        }
        let doc: Value = serde_json::from_str(line).ok()?;
        if !self
            .when
            .iter()
            .all(|(pointer, want)| doc.pointer(pointer) == Some(want))
        {
            return None;
        }
        self.fields
            .iter()
            .map(|(name, pointer)| {
                Some(Field {
                    name: name.clone(),
                    value: FieldValue::from_json(doc.pointer(pointer)?)?,
                })
            })
            .collect()
    }

    pub fn to_json(&self) -> Value {
        let fields: Map<String, Value> = self
            .fields
            .iter()
            .map(|(name, pointer)| (name.clone(), json!(pointer)))
            .collect();
        let mut out = Map::new();
        out.insert("fields".into(), Value::Object(fields));
        if !self.when.is_empty() {
            let when = self
                .when
                .iter()
                .map(|(pointer, want)| (pointer.clone(), want.clone()));
            out.insert("when".into(), Value::Object(when.collect()));
        }
        Value::Object(out)
    }

    fn parse(value: &Value, problems: &mut Vec<Problem>) -> Option<Self> {
        let before = problems.len();
        let Some(map) = value.as_object() else {
            problems.push(Problem::new(
                "/jsonl",
                "jsonl must be an object with fields and an optional when.",
            ));
            return None;
        };
        for key in map
            .keys()
            .filter(|k| !matches!(k.as_str(), "fields" | "when"))
        {
            problems.push(Problem::new(
                format!("/jsonl/{}", escape(key)),
                "This is not a jsonl field.",
            ));
        }
        let mut fields = Vec::new();
        match map
            .get("fields")
            .and_then(Value::as_object)
            .filter(|f| (1..=MAX_FIELDS).contains(&f.len()))
        {
            None => problems.push(Problem::new(
                "/jsonl/fields",
                format!("fields must map 1 to {MAX_FIELDS} names to JSON pointers."),
            )),
            Some(named) => {
                for (name, pointer) in named {
                    match pointer.as_str() {
                        Some(pointer) if valid_name(name) && valid_pointer(pointer) => {
                            fields.push((name.clone(), pointer.to_owned()));
                        }
                        _ => problems.push(Problem::new(
                            format!("/jsonl/fields/{}", escape(name)),
                            "Map a field name such as message to a JSON pointer such as /message.",
                        )),
                    }
                }
            }
        }
        let mut when = Vec::new();
        match map.get("when") {
            None => {}
            Some(Value::Object(tests)) if tests.len() <= MAX_FIELDS => {
                for (pointer, want) in tests {
                    if valid_pointer(pointer) && !want.is_array() && !want.is_object() {
                        when.push((pointer.clone(), want.clone()));
                    } else {
                        problems.push(Problem::new(
                            format!("/jsonl/when/{}", escape(pointer)),
                            "Map a JSON pointer to the string, number, boolean or null it must equal.",
                        ));
                    }
                }
            }
            Some(_) => problems.push(Problem::new(
                "/jsonl/when",
                format!("when must map at most {MAX_FIELDS} JSON pointers to values."),
            )),
        }
        fields.sort();
        when.sort_by(|a, b| a.0.cmp(&b.0));
        (problems.len() == before).then_some(Self { fields, when })
    }
}

/// How a capture reads a line.
#[derive(Clone, Debug, PartialEq)]
pub enum Mapping {
    Template(Template),
    Jsonl(Jsonl),
}

impl Mapping {
    /// Field names, in template order or sorted for JSON Lines.
    pub fn names(&self) -> Vec<&str> {
        match self {
            Self::Template(template) => template.slots().map(|slot| slot.name.as_str()).collect(),
            Self::Jsonl(jsonl) => jsonl.fields.iter().map(|(name, _)| name.as_str()).collect(),
        }
    }

    /// The fields of one cleaned line, or `None` when it does not match.
    pub fn capture(&self, line: &str) -> Option<Vec<Field>> {
        match self {
            Self::Template(template) => template.capture(line),
            Self::Jsonl(jsonl) => jsonl.capture(line),
        }
    }
}

/// A declared capture. This is the durable part.
#[derive(Clone, Debug, PartialEq)]
pub struct Capture {
    /// 1 to 40 lowercase letters, digits or dashes, starting with a letter. Unique per manifest.
    pub id: String,
    pub title: String,
    pub mapping: Mapping,
    /// Fields whose values identify a row across refreshes. Empty means every field.
    pub key: Vec<String>,
    /// How a row reads in a list. Without one, rows show the location and the other values.
    pub display: Option<Format>,
    /// The severity of rows that have no recognizable `severity` field.
    pub severity: Severity,
    /// Argument templates for Insert. Without any, Insert pastes the first key field.
    pub rerun: Vec<Format>,
}

impl Capture {
    /// Reads one entry of `captures[]`. Problem pointers are relative to the entry.
    pub fn parse(value: &Value) -> Result<Self, Vec<Problem>> {
        let Some(map) = value.as_object() else {
            return Err(vec![Problem::new("", "A capture must be an object.")]);
        };
        let mut problems = Vec::new();
        for key in map.keys().filter(|k| !CAPTURE_KEYS.contains(&k.as_str())) {
            problems.push(Problem::new(
                format!("/{}", escape(key)),
                "This is not a capture field.",
            ));
        }
        let id = map
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_id(id));
        if id.is_none() {
            problems.push(Problem::new(
                "/id",
                format!("id must be 1 to {MAX_ID} lowercase letters, digits or dashes, starting with a letter."),
            ));
        }
        let title = match map.get("title") {
            None => id.map(str::to_owned),
            Some(Value::String(title)) if plain(title, MAX_TITLE) => Some(title.clone()),
            Some(_) => {
                problems.push(Problem::new(
                    "/title",
                    format!("title must be plain text of 1 to {MAX_TITLE} bytes."),
                ));
                None
            }
        };
        let mapping = match (map.get("template"), map.get("jsonl")) {
            (Some(template), None) => match template.as_str().map(Template::parse) {
                Some(Ok(template)) => Some(Mapping::Template(template)),
                Some(Err(message)) => {
                    problems.push(Problem::new("/template", message));
                    None
                }
                None => {
                    problems.push(Problem::new("/template", "template must be a string."));
                    None
                }
            },
            (None, Some(jsonl)) => Jsonl::parse(jsonl, &mut problems).map(Mapping::Jsonl),
            _ => {
                problems.push(Problem::new("", "Give exactly one of template or jsonl."));
                None
            }
        };
        let severity = match map.get("severity") {
            None => Some(Severity::Error),
            Some(value) => {
                let severity = value.as_str().and_then(Severity::parse);
                if severity.is_none() {
                    problems.push(Problem::new(
                        "/severity",
                        "severity must be error, warning or info.",
                    ));
                }
                severity
            }
        };
        let Some(mapping) = mapping else {
            return Err(capped(problems));
        };
        let names = mapping.names();
        let key = key_names(map.get("key"), &names, &mut problems);
        let display = map
            .get("display")
            .and_then(|display| format_at(display, "/display", &names, &mut problems));
        let rerun = match map.get("rerun") {
            None => Vec::new(),
            Some(Value::Array(args)) if (1..=MAX_ARGS).contains(&args.len()) => args
                .iter()
                .enumerate()
                .filter_map(|(index, arg)| {
                    format_at(arg, &format!("/rerun/{index}"), &names, &mut problems)
                })
                .collect(),
            Some(_) => {
                problems.push(Problem::new(
                    "/rerun",
                    format!("rerun must list 1 to {MAX_ARGS} argument templates."),
                ));
                Vec::new()
            }
        };
        match (id, title, severity) {
            (Some(id), Some(title), Some(severity)) if problems.is_empty() => Ok(Self {
                id: id.to_owned(),
                title,
                mapping,
                key,
                display,
                severity,
                rerun,
            }),
            _ => Err(capped(problems)),
        }
    }

    /// The canonical declaration. [`Capture::parse`] reads it back to an equal capture.
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("id".into(), json!(self.id));
        map.insert("title".into(), json!(self.title));
        match &self.mapping {
            Mapping::Template(template) => map.insert("template".into(), json!(template.source)),
            Mapping::Jsonl(jsonl) => map.insert("jsonl".into(), jsonl.to_json()),
        };
        if !self.key.is_empty() {
            map.insert("key".into(), json!(self.key));
        }
        if let Some(display) = &self.display {
            map.insert("display".into(), json!(display.source));
        }
        map.insert("severity".into(), json!(self.severity.name()));
        if !self.rerun.is_empty() {
            let rerun = self.rerun.iter().map(|arg| json!(arg.source)).collect();
            map.insert("rerun".into(), Value::Array(rerun));
        }
        Value::Object(map)
    }

    /// Reads a terminal selection or scrollback text. Preview and refresh both call this.
    ///
    /// Lines are read from the newest back. Lines that give the same key collapse into the
    /// newest one, so a row shows the latest run's fields and digest, and [`Row::count`] says how
    /// many lines gave it. Past [`MAX_ROWS`] the older rows are the ones left out. Rows come in
    /// window order of their newest line. The work is linear in the bounded window.
    pub fn scan(&self, text: &str) -> Scan {
        let (window, offset) = window(text);
        let mut scan = Scan {
            offset,
            ..Scan::default()
        };
        if window.is_empty() {
            return scan;
        }
        let last = window.bytes().filter(|&b| b == b'\n').count();
        let mut seen: BTreeMap<String, usize> = BTreeMap::new();
        for (back, raw) in window.rsplit('\n').enumerate() {
            let position = last - back;
            scan.lines += 1;
            if raw.len() > MAX_LINE {
                scan.skipped += 1;
                continue;
            }
            let line = clean(overwritten(raw));
            let Some(fields) = self.mapping.capture(&line) else {
                continue;
            };
            scan.matched += 1;
            let key = self.key_for(&fields);
            if let Some(row) = seen.get(&key).and_then(|&at| scan.rows.get_mut(at)) {
                row.count = row.count.saturating_add(1);
                continue;
            }
            if scan.rows.len() >= MAX_ROWS {
                scan.capped = true;
                break;
            }
            seen.insert(key.clone(), scan.rows.len());
            scan.rows.push(self.row(key, position, fields, &line));
        }
        scan.rows.reverse();
        scan
    }

    /// Compares a new scan with the keys a list already holds. Keys from other sources are
    /// ignored. A capped scan resolves nothing, since a missing row may lie past the cap.
    pub fn refresh<'a>(&self, scan: &Scan, previous: impl IntoIterator<Item = &'a str>) -> Refresh {
        let before: Vec<&'a str> = previous.into_iter().filter(|key| self.owns(key)).collect();
        let known: BTreeSet<&str> = before.iter().copied().collect();
        let current: BTreeSet<&str> = scan.rows.iter().map(|row| row.key.as_str()).collect();
        let mut refresh = Refresh::default();
        for row in &scan.rows {
            if known.contains(row.key.as_str()) {
                refresh.kept.push(row.key.clone());
            } else {
                refresh.added.push(row.key.clone());
            }
        }
        if !scan.capped {
            let mut done = BTreeSet::new();
            refresh.resolved = before
                .into_iter()
                .filter(|key| !current.contains(*key) && done.insert(*key))
                .map(str::to_owned)
                .collect();
        }
        refresh
    }

    /// Whether a list key came from this capture.
    pub fn owns(&self, key: &str) -> bool {
        key.strip_prefix("capture/")
            .and_then(|rest| rest.strip_prefix(self.id.as_str()))
            .is_some_and(|rest| rest.starts_with('/'))
    }

    /// The line that Insert pastes for a row. It never runs: the text has no newline, and the
    /// person presses Return themselves. A value the row keeps only in part is refused, so a
    /// pasted argument is always whole.
    pub fn insert(&self, row: &Row) -> Result<Insert, PasteError> {
        let cut = |name: &str| row.cut.iter().any(|c| c == name);
        let argv = if self.rerun.is_empty() {
            let name = self.primary().ok_or(PasteError::Empty)?;
            let value = row
                .field(name)
                .ok_or_else(|| PasteError::Missing(name.to_owned()))?;
            if cut(name) {
                return Err(PasteError::Truncated(name.to_owned()));
            }
            vec![value.to_string()]
        } else {
            if let Some(name) = self
                .rerun
                .iter()
                .flat_map(Format::names)
                .find(|&name| cut(name))
            {
                return Err(PasteError::Truncated(name.to_owned()));
            }
            self.rerun
                .iter()
                .map(|arg| {
                    arg.render(&row.fields)
                        .ok_or_else(|| PasteError::Missing(arg.source.clone()))
                })
                .collect::<Result<Vec<_>, _>>()?
        };
        let text = quote_argv(&argv)?;
        Ok(Insert { argv, text })
    }

    fn primary(&self) -> Option<&str> {
        self.key
            .first()
            .map(String::as_str)
            .or_else(|| self.mapping.names().first().copied())
    }

    /// `capture/<id>/<32 hex>`: sha256 over the id and the key fields, sorted by name.
    fn key_for(&self, fields: &[Field]) -> String {
        let mut hash = Sha256::new();
        frame(&mut hash, &self.id);
        for field in sorted(fields) {
            if self.key.is_empty() || self.key.contains(&field.name) {
                frame(&mut hash, &field.name);
                frame(&mut hash, &field.value.to_string());
            }
        }
        format!(
            "capture/{}/{}",
            self.id,
            hex(hash.finalize().iter().copied().take(16))
        )
    }

    /// `key` and the digest cover the whole values. The row keeps each within [`MAX_VALUE`].
    fn row(&self, key: String, position: usize, mut fields: Vec<Field>, line: &str) -> Row {
        let digest = digest(&fields);
        let cut: Vec<String> = fields
            .iter_mut()
            .filter_map(|field| field.value.bound().then(|| field.name.clone()))
            .collect();
        let location = Location::from_fields(&fields);
        let display = match &self.display {
            Some(format) => format.render(&fields).unwrap_or_default(),
            None => default_display(&fields, location.as_ref()),
        };
        let severity = find(&fields, "severity")
            .and_then(|word| Severity::from_word(&word.to_string()))
            .unwrap_or(self.severity);
        Row {
            key,
            digest,
            position,
            count: 1,
            display: ellipsis(&display, MAX_DISPLAY),
            severity,
            fields,
            location,
            line: ellipsis(line.trim(), MAX_DISPLAY),
            cut,
        }
    }
}

/// Reads a manifest's `captures[]`. Good entries are kept even when others have problems, so the
/// rest of the Surface still works. Problem pointers start with `/captures`.
pub fn parse_captures(value: &Value) -> (Vec<Capture>, Vec<Problem>) {
    let Some(list) = value.as_array() else {
        return (
            Vec::new(),
            vec![Problem::new("/captures", "captures must be a list.")],
        );
    };
    let mut captures: Vec<Capture> = Vec::new();
    let mut problems = Vec::new();
    if list.len() > MAX_CAPTURES {
        problems.push(Problem::new(
            "/captures",
            format!("Keep captures to {MAX_CAPTURES} entries."),
        ));
    }
    for (index, entry) in list.iter().take(MAX_CAPTURES).enumerate() {
        let at = format!("/captures/{index}");
        match Capture::parse(entry) {
            Ok(capture) if captures.iter().any(|c| c.id == capture.id) => {
                problems.push(Problem::new(
                    format!("{at}/id"),
                    "Another capture already uses this id.",
                ));
            }
            Ok(capture) => captures.push(capture),
            Err(found) => problems.extend(
                found
                    .into_iter()
                    .map(|p| Problem::new(format!("{at}{}", p.pointer), p.message)),
            ),
        }
    }
    (captures, capped(problems))
}

/// One result of a scan, ready for a list to publish.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    /// Stable across refreshes while the key fields keep their values.
    pub key: String,
    /// sha256 over every whole field, as hex. A changed message under the same key reads as
    /// changed, even past [`MAX_VALUE`].
    pub digest: String,
    /// 0-based line in the scan window where this key last appeared.
    pub position: usize,
    /// How many lines in the window gave this key.
    pub count: u32,
    pub display: String,
    pub severity: Severity,
    /// In template order, or sorted by name for JSON Lines.
    pub fields: Vec<Field>,
    pub location: Option<Location>,
    /// The cleaned source line, for the preview only. Lists do not store it.
    pub line: String,
    /// Fields whose values passed [`MAX_VALUE`] and were cut, in field order. Insert refuses
    /// to paste them.
    pub cut: Vec<String>,
}

impl Row {
    pub fn field(&self, name: &str) -> Option<&FieldValue> {
        find(&self.fields, name)
    }

    /// The row for a Surface state pointer or a list publish, without the source line.
    pub fn to_json(&self) -> Value {
        let fields: Map<String, Value> = self
            .fields
            .iter()
            .map(|f| (f.name.clone(), f.value.to_json()))
            .collect();
        let mut row = json!({
            "key": self.key,
            "digest": self.digest,
            "position": self.position,
            "count": self.count,
            "display": self.display,
            "severity": self.severity.name(),
            "fields": fields,
        });
        if let (Some(location), Some(map)) = (&self.location, row.as_object_mut()) {
            let location =
                json!({"path": location.path, "line": location.line, "col": location.col});
            map.insert("location".into(), location);
        }
        if !self.cut.is_empty()
            && let Some(map) = row.as_object_mut()
        {
            map.insert("cut".into(), json!(self.cut));
        }
        row
    }
}

/// The ephemeral result of one scan.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scan {
    pub rows: Vec<Row>,
    /// Lines read from the window.
    pub lines: usize,
    /// Lines that matched, counting repeats.
    pub matched: usize,
    /// Lines longer than [`MAX_LINE`].
    pub skipped: usize,
    /// Byte offset in the input where the window starts.
    pub offset: usize,
    /// The scan stopped at [`MAX_ROWS`].
    pub capped: bool,
}

impl Scan {
    /// The input was longer than the window, so earlier lines were not read.
    pub fn truncated(&self) -> bool {
        self.offset > 0
    }
}

/// How a refresh changes a list, as keys in a stable order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Refresh {
    /// New keys, in row order.
    pub added: Vec<String>,
    /// Keys the list already had, in row order.
    pub kept: Vec<String>,
    /// Keys the list had that this scan no longer shows, in their previous order.
    pub resolved: Vec<String>,
}

/// One line for the terminal's input line. Give `text` to the session's paste, which brackets it
/// when the shell asks for bracketed paste. Never add a newline or a carriage return.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Insert {
    pub argv: Vec<String>,
    pub text: String,
}

/// Why a row cannot be pasted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PasteError {
    Empty,
    /// The row has no value for a field the paste names.
    Missing(String),
    /// The argument at this index holds a control character or a direction mark.
    Control {
        arg: usize,
    },
    /// More than [`MAX_ARGS`] arguments or [`MAX_PASTE`] bytes.
    TooLong,
    /// The row keeps only part of this field's value, so pasting it would change the command.
    Truncated(String),
}

impl fmt::Display for PasteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("There is nothing to insert."),
            Self::Missing(name) => write!(f, "This row has no value for {name}."),
            Self::Control { arg } => write!(
                f,
                "Argument {} holds a control character, so Studio will not paste it.",
                arg + 1
            ),
            Self::TooLong => f.write_str("The command is too long to paste."),
            Self::Truncated(name) => write!(
                f,
                "The {name} value is too long to keep whole, so Studio will not paste part of it."
            ),
        }
    }
}

impl std::error::Error for PasteError {}

/// Quotes argv for a POSIX shell as one line. Refuses control characters, including newlines,
/// carriage returns, tabs, escape and C1, and direction marks.
pub fn quote_argv<S: AsRef<str>>(argv: &[S]) -> Result<String, PasteError> {
    if argv.is_empty() {
        return Err(PasteError::Empty);
    }
    if argv.len() > MAX_ARGS {
        return Err(PasteError::TooLong);
    }
    let mut out = String::new();
    for (index, arg) in argv.iter().enumerate() {
        let arg = arg.as_ref();
        if arg.len() > MAX_PASTE {
            return Err(PasteError::TooLong);
        }
        if arg.chars().any(hidden) {
            return Err(PasteError::Control { arg: index });
        }
        if index > 0 {
            out.push(' ');
        }
        out.push_str(&quote(arg));
        if out.len() > MAX_PASTE {
            return Err(PasteError::TooLong);
        }
    }
    Ok(out)
}

/// Quotes one argument. Plain words stay bare and everything else is single-quoted, so `$`,
/// globs, `~` and `NAME=value` stay literal.
pub fn quote(arg: &str) -> String {
    let bare = !arg.is_empty()
        && arg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-./:@+,".contains(&b));
    if bare {
        arg.to_owned()
    } else {
        format!("'{}'", arg.replace('\'', r"'\''"))
    }
}

/// Removes ANSI escape sequences, other control characters and direction marks. Tabs and line
/// breaks become spaces. Text that needs no change is borrowed.
pub fn clean(text: &str) -> Cow<'_, str> {
    if !text.chars().any(hidden) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\t' | '\n' | '\r' => out.push(' '),
            '\u{1b}' => match chars.next() {
                // CSI runs to a final character from @ to ~.
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC, such as a hyperlink, runs to BEL or to ESC \.
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' {
                            chars.next();
                            break;
                        }
                    }
                }
                // A character set designation carries one more character.
                Some('(' | ')' | '*' | '+') => {
                    chars.next();
                }
                _ => {}
            },
            c if hidden(c) => {}
            c => out.push(c),
        }
    }
    Cow::Owned(out)
}

/// What a terminal shows for a line with carriage returns: the text after the last one. Every
/// trailing return goes first, so `\r\r\n` from a tool under `ONLCR` keeps its text.
fn overwritten(line: &str) -> &str {
    let line = line.trim_end_matches('\r');
    line.rsplit('\r').next().unwrap_or(line)
}

fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// The last whole lines of `text`, within [`MAX_INPUT`] bytes and [`MAX_LINES`] lines, and the
/// byte offset where they start. A trailing newline does not start another line.
fn window(text: &str) -> (&str, usize) {
    let mut start = text.len().saturating_sub(MAX_INPUT);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    if start > 0 && !text[..start].ends_with('\n') {
        start = text[start..]
            .find('\n')
            .map_or(text.len(), |at| start + at + 1);
    }
    let body = &text[start..];
    let body = body.strip_suffix('\n').unwrap_or(body);
    match body.rmatch_indices('\n').nth(MAX_LINES - 1) {
        Some((at, _)) => (&body[at + 1..], start + at + 1),
        None => (body, start),
    }
}

fn default_display(fields: &[Field], location: Option<&Location>) -> String {
    let used: &[&str] = match location {
        None => &[],
        Some(Location { line: None, .. }) => &["path"],
        Some(Location { col: None, .. }) => &["path", "line"],
        Some(_) => &["path", "line", "col"],
    };
    let mut parts: Vec<String> = location.map(Location::label).into_iter().collect();
    parts.extend(
        fields
            .iter()
            .filter(|f| !used.contains(&f.name.as_str()))
            .map(|f| f.value.to_string()),
    );
    parts.join(" · ")
}

fn sorted(fields: &[Field]) -> Vec<&Field> {
    let mut fields: Vec<&Field> = fields.iter().collect();
    fields.sort_by(|a, b| a.name.cmp(&b.name));
    fields
}

/// sha256 over every field, sorted by name, as hex.
fn digest(fields: &[Field]) -> String {
    let mut hash = Sha256::new();
    for field in sorted(fields) {
        frame(&mut hash, &field.name);
        frame(&mut hash, &field.value.to_string());
    }
    hex(hash.finalize().iter().copied())
}

/// Length-prefixed, so no two different field lists hash the same bytes.
fn frame(hash: &mut Sha256, text: &str) {
    hash.update((text.len() as u64).to_le_bytes());
    hash.update(text.as_bytes());
}

fn hex(bytes: impl IntoIterator<Item = u8>) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::new();
    for byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 15)]));
    }
    out
}

/// The longest prefix of `text` within `max` bytes that ends on a character boundary.
fn bounded(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn ellipsis(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    format!("{}…", bounded(text, max.saturating_sub('…'.len_utf8())))
}

fn format_at(
    value: &Value,
    at: &str,
    names: &[&str],
    problems: &mut Vec<Problem>,
) -> Option<Format> {
    match value.as_str().map(|source| Format::parse(source, names)) {
        Some(Ok(format)) => Some(format),
        Some(Err(message)) => {
            problems.push(Problem::new(at, message));
            None
        }
        None => {
            problems.push(Problem::new(at, "Expected a template string."));
            None
        }
    }
}

fn key_names(value: Option<&Value>, names: &[&str], problems: &mut Vec<Problem>) -> Vec<String> {
    let Some(value) = value else {
        return Vec::new();
    };
    let Some(list) = value
        .as_array()
        .filter(|list| (1..=MAX_FIELDS).contains(&list.len()))
    else {
        problems.push(Problem::new(
            "/key",
            format!("key must list 1 to {MAX_FIELDS} field names."),
        ));
        return Vec::new();
    };
    let mut key: Vec<String> = Vec::new();
    for (index, entry) in list.iter().enumerate() {
        match entry.as_str() {
            Some(name) if names.contains(&name) && !key.iter().any(|k| k == name) => {
                key.push(name.to_owned());
            }
            _ => problems.push(Problem::new(
                format!("/key/{index}"),
                "Name each key field of this capture once.",
            )),
        }
    }
    key
}

fn capped(mut problems: Vec<Problem>) -> Vec<Problem> {
    problems.truncate(MAX_PROBLEMS);
    problems
}

fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() <= MAX_ID
        && bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() <= MAX_NAME
        && bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

fn valid_pointer(pointer: &str) -> bool {
    pointer.starts_with('/')
        && pointer.len() <= MAX_POINTER
        && !pointer.chars().any(hidden)
        && pointer
            .split('~')
            .skip(1)
            .all(|after| after.starts_with(['0', '1']))
}

fn plain(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.len() <= max && !text.chars().any(hidden)
}

/// One JSON pointer segment for a problem, without controls and within 64 bytes.
fn escape(segment: &str) -> String {
    bounded(segment, 64)
        .chars()
        .filter(|c| !hidden(*c))
        .collect::<String>()
        .replace('~', "~0")
        .replace('/', "~1")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn capture(value: Value) -> Capture {
        Capture::parse(&value).unwrap_or_else(|problems| panic!("{problems:?}"))
    }

    fn values(scan: &Scan, name: &str) -> Vec<String> {
        scan.rows
            .iter()
            .filter_map(|row| row.field(name))
            .map(ToString::to_string)
            .collect()
    }

    fn fails() -> Capture {
        capture(json!({"id": "fails", "title": "Failing tests", "template": "FAIL {name}"}))
    }

    #[test]
    fn file_line_template_fills_path_line_and_col() {
        let rustc = capture(json!({"id": "rustc", "template": "{path}:{line}:{col}: {message}"}));
        let text = "   Compiling studio v0.1.0\n\
                    src/lib.rs:10:5: expected u32, found i64\n\
                    warning: unused import\n\
                    crates/ui/src/a b.rs:3:14: missing comma\n";
        let scan = rustc.scan(text);
        assert_eq!((scan.lines, scan.matched, scan.rows.len()), (4, 2, 2));
        let first = &scan.rows[0];
        assert_eq!(first.position, 1);
        assert_eq!(
            first.location,
            Some(Location {
                path: "src/lib.rs".into(),
                line: Some(10),
                col: Some(5)
            })
        );
        assert_eq!(
            first.field("message"),
            Some(&FieldValue::Text("expected u32, found i64".into()))
        );
        assert_eq!(first.display, "src/lib.rs:10:5 · expected u32, found i64");
        let second = &scan.rows[1];
        assert_eq!(second.position, 3);
        assert_eq!(
            second.location.as_ref().map(Location::label).as_deref(),
            Some("crates/ui/src/a b.rs:3:14")
        );
        assert!(!scan.truncated() && !scan.capped);
    }

    #[test]
    fn int_placeholders_take_digits_and_ignore_the_rest_of_the_line() {
        let typed = capture(json!({"id": "typed", "template": "{path}:{line:int}"}));
        let scan = typed.scan("src/a.rs:12:9: unused\nsrc/b.rs:x:1: bad\n");
        assert_eq!(scan.rows.len(), 1);
        assert_eq!(scan.rows[0].field("line"), Some(&FieldValue::Int(12)));
        assert_eq!(scan.rows[0].display, "src/a.rs:12");

        let loose = capture(json!({"id": "loose", "template": "{path}:{line}:"}));
        let rows = loose.scan("src/b.rs:x:1: bad").rows;
        assert_eq!(
            rows[0].location,
            Some(Location {
                path: "src/b.rs".into(),
                line: None,
                col: None
            })
        );
        assert_eq!(rows[0].display, "src/b.rs · x");
    }

    #[test]
    fn fail_lines_become_rows_and_insert_pastes_only_the_quoted_name() {
        let fails = fails();
        let scan =
            fails.scan("ok tests::passes\nFAIL tests::retry_handling\nFAIL tests::it's flaky\n");
        assert_eq!(
            values(&scan, "name"),
            ["tests::retry_handling", "tests::it's flaky"]
        );
        assert_eq!(scan.rows[0].severity, Severity::Error);

        let bare = fails.insert(&scan.rows[0]).unwrap();
        assert_eq!(bare.text, "tests::retry_handling");
        let quoted = fails.insert(&scan.rows[1]).unwrap();
        assert_eq!(quoted.argv, ["tests::it's flaky"]);
        assert_eq!(quoted.text, r"'tests::it'\''s flaky'");
        assert!(!quoted.text.contains(['\n', '\r']));

        let again = fails.scan("FAIL tests::retry_handling\nok tests::it's flaky\n");
        let before = scan
            .rows
            .iter()
            .map(|row| row.key.as_str())
            .chain(["notes/elsewhere"]);
        let refresh = fails.refresh(&again, before);
        assert_eq!(refresh.kept, [scan.rows[0].key.clone()]);
        assert!(refresh.added.is_empty());
        assert_eq!(refresh.resolved, [scan.rows[1].key.clone()]);
    }

    #[test]
    fn jsonl_maps_pointers_filters_events_and_quotes_the_rerun() {
        let nextest = capture(json!({
            "id": "nextest",
            "jsonl": {
                "fields": {"name": "/name", "message": "/stdout"},
                "when": {"/type": "test", "/event": "failed"}
            },
            "key": ["name"],
            "display": "{name} failed",
            "rerun": ["cargo", "test", "{name}", "--", "--exact"]
        }));
        let text = [
            r#"{"type":"suite","event":"started","test_count":3}"#,
            r#"{"type":"test","event":"ok","name":"a::passes","stdout":""}"#,
            r#"{"type":"test","event":"failed","name":"a::fails","stdout":"an earlier run"}"#,
            "   Compiling not json",
            r#"{"type":"test","event":"failed","name":"a::also fails","stdout":"boom"}"#,
            r#"{"type":"test","event":"failed","stdout":"no name"}"#,
            r#"{"type":"test","event":"failed","name":"a::fails","stdout":"\u001b[31mleft\u001b[0m != right\n"}"#,
            r#"{"type":"test","event":"failed","name":"#,
        ]
        .join("\n");
        let scan = nextest.scan(&text);
        assert_eq!(values(&scan, "name"), ["a::also fails", "a::fails"]);
        assert_eq!(
            values(&scan, "message"),
            ["boom", "left != right"],
            "the newest run's message"
        );
        assert_eq!((scan.rows[1].position, scan.rows[1].count), (6, 2));
        assert_eq!(scan.rows[0].display, "a::also fails failed");
        assert_eq!(scan.rows[1].location, None);
        let insert = nextest.insert(&scan.rows[0]).unwrap();
        assert_eq!(insert.text, "cargo test 'a::also fails' -- --exact");
    }

    #[test]
    fn keys_follow_key_fields_not_positions_and_digests_follow_every_field() {
        let spec = |key: Value| {
            capture(json!({"id": "lint", "template": "{path}:{line}: {message}", "key": key}))
        };
        let lint = spec(json!(["path", "message"]));
        let before = lint.scan("src/a.rs:3: unused import\n");
        let after = lint.scan("src/b.rs:1: other\nsrc/a.rs:5: unused import\n");
        let (old, new) = (&before.rows[0], &after.rows[1]);
        assert_eq!(old.key, new.key);
        assert_ne!(old.digest, new.digest);
        assert_ne!(old.position, new.position);

        let reordered = spec(json!(["message", "path"]));
        assert_eq!(
            reordered.scan("src/a.rs:9: unused import").rows[0].key,
            old.key
        );
        assert!(old.key.starts_with("capture/lint/") && lint.owns(&old.key));
        assert!(!lint.owns("capture/lint-two/00") && !lint.owns("capture/lint"));

        let every = capture(json!({"id": "lint", "template": "{path}:{line}: {message}"}));
        assert_ne!(every.scan("src/a.rs:3: unused import").rows[0].key, old.key);
        assert_eq!(
            lint.scan("src/a.rs:3: unused import"),
            lint.scan("src/a.rs:3: unused import")
        );
    }

    #[test]
    fn terminal_escapes_and_carriage_returns_are_cleaned_before_matching() {
        let text = "\u{1b}[1;31mFAIL\u{1b}[0m colored\r\n\
                    progress 40%\rFAIL overwritten\n\
                    FAIL \u{1b}]8;;file:///x\u{7}linked\u{1b}]8;;\u{1b}\\ tail\u{202e}\n";
        let scan = fails().scan(text);
        assert_eq!(
            values(&scan, "name"),
            ["colored", "overwritten", "linked tail"]
        );
        assert_eq!(scan.rows[0].line, "FAIL colored");
        assert_eq!(clean("a\tb\u{0}c\u{9b}d"), "a bcd");
        assert!(matches!(clean("plain"), Cow::Borrowed("plain")));
    }

    #[test]
    fn scans_read_only_the_last_lines() {
        let text: String = (0..25_000).map(|i| format!("FAIL t{}\n", i % 3)).collect();
        let scan = fails().scan(&text);
        assert_eq!(scan.lines, MAX_LINES);
        assert!(scan.truncated() && !scan.capped);
        assert_eq!(scan.rows.iter().map(|row| row.count).sum::<u32>(), 20_000);
        assert_eq!(&text[scan.offset..scan.offset + 7], "FAIL t2");
        assert_eq!(
            values(&scan, "name"),
            ["t1", "t2", "t0"],
            "in the order of their newest line"
        );
        assert_eq!(scan.rows[2].position, MAX_LINES - 1);
    }

    #[test]
    fn scans_keep_the_newest_rows_at_the_limit_and_then_resolve_nothing() {
        let fails = fails();
        let text: String = (0..2_000).map(|i| format!("FAIL t{i}\n")).collect();
        let scan = fails.scan(&text);
        assert_eq!(scan.rows.len(), MAX_ROWS);
        assert!(scan.capped && !scan.truncated());
        let first = scan
            .rows
            .first()
            .map(|row| (row.position, row.display.as_str()));
        assert_eq!(
            first,
            Some((2_000 - MAX_ROWS, "t1000")),
            "the oldest rows are left out"
        );
        assert_eq!(scan.rows.last().map(|row| row.position), Some(1_999));
        let refresh = fails.refresh(&scan, ["capture/fails/gone"]);
        assert!(refresh.resolved.is_empty());
        assert_eq!(refresh.added.len(), MAX_ROWS);
    }

    #[test]
    fn a_repeated_key_keeps_its_newest_fields_and_digest() {
        let tests =
            capture(json!({"id": "tests", "template": "FAIL {name}: {message}", "key": ["name"]}));
        let older = tests.scan("FAIL a: expected 1\nFAIL b: boom\n");
        let text = "FAIL a: expected 1\nFAIL b: boom\nFAIL a: expected 2\n";
        let scan = tests.scan(text);
        assert_eq!(values(&scan, "name"), ["b", "a"]);
        let a = &scan.rows[1];
        assert_eq!(
            (a.count, a.position, a.line.as_str()),
            (2, 2, "FAIL a: expected 2")
        );
        assert_eq!(
            a.field("message"),
            Some(&FieldValue::Text("expected 2".into()))
        );
        assert_eq!(a.key, older.rows[0].key);
        assert_ne!(
            a.digest, older.rows[0].digest,
            "the latest run's evidence reopens the item"
        );
        assert_eq!(scan.rows[0].digest, older.rows[1].digest);
    }

    #[test]
    fn values_past_the_kept_length_still_tell_rows_apart_and_never_paste_in_part() {
        let head = "x".repeat(MAX_VALUE);
        let fails = fails();
        let scan = fails.scan(&format!("FAIL {head}A\nFAIL {head}B\nFAIL short\n"));
        assert_eq!(scan.rows.len(), 3, "the keys cover the whole names");
        let (a, b) = (&scan.rows[0], &scan.rows[1]);
        assert_ne!((&a.key, &a.digest), (&b.key, &b.digest));
        assert_eq!(
            a.field("name"),
            Some(&FieldValue::Text(head.clone())),
            "a row keeps the first bytes"
        );
        assert_eq!(a.cut, ["name"]);
        assert_eq!(fails.insert(a), Err(PasteError::Truncated("name".into())));
        assert!(
            fails
                .insert(a)
                .unwrap_err()
                .to_string()
                .contains("will not paste part")
        );
        assert_eq!(fails.insert(&scan.rows[2]).unwrap().text, "short");
        assert_eq!(a.to_json()["cut"], json!(["name"]));
        assert!(scan.rows[2].to_json().get("cut").is_none());

        let nextest = capture(json!({
            "id": "nextest",
            "jsonl": {"fields": {"name": "/name", "message": "/stdout"}},
            "key": ["name"],
            "rerun": ["cargo", "test", "{name}"]
        }));
        let line = |stdout: &str| format!(r#"{{"name":"t","stdout":"{head}{stdout}"}}"#);
        let first = nextest.scan(&line("one"));
        let second = nextest.scan(&line("two"));
        assert_eq!(first.rows[0].key, second.rows[0].key);
        assert_ne!(
            first.rows[0].digest, second.rows[0].digest,
            "the evidence differs past the kept bytes"
        );
        assert_eq!(first.rows[0].cut, ["message"]);
        assert_eq!(
            nextest.insert(&first.rows[0]).unwrap().text,
            "cargo test t",
            "only pasted fields must be whole"
        );
        let long_name = format!(r#"{{"name":"{head}z","stdout":"ok"}}"#);
        let named = nextest.scan(&long_name);
        assert_eq!(
            nextest.insert(&named.rows[0]),
            Err(PasteError::Truncated("name".into()))
        );
    }

    #[test]
    fn repeated_carriage_returns_before_a_newline_keep_the_line() {
        let scan = fails().scan("FAIL crlf\r\r\nprogress\rFAIL drawn\r\r\n");
        assert_eq!(values(&scan, "name"), ["crlf", "drawn"]);
    }

    #[test]
    fn huge_lines_and_huge_input_are_skipped_or_cut_at_whole_lines() {
        let fails = fails();
        let long = format!("FAIL {}\nFAIL short\n", "x".repeat(MAX_LINE));
        let scan = fails.scan(&long);
        assert_eq!(
            (scan.skipped, values(&scan, "name")),
            (1, vec!["short".to_owned()])
        );

        let huge = format!("FAIL head\n{}\nFAIL tail\n", "é".repeat(MAX_INPUT / 2));
        let scan = fails.scan(&huge);
        assert!(scan.truncated());
        assert_eq!(
            (scan.lines, values(&scan, "name")),
            (1, vec!["tail".to_owned()])
        );

        let endless = "a".repeat(MAX_INPUT + 10);
        assert_eq!(
            fails.scan(&endless),
            Scan {
                offset: endless.len(),
                ..Scan::default()
            }
        );
        assert_eq!(fails.scan(""), Scan::default());
    }

    #[test]
    fn adversarial_lines_are_rejected_in_one_pass() {
        let many = capture(json!({"id": "many", "template": "{a}:{b}:{c}:{d}:{e}:{f}:{g}:{h}!"}));
        let text = format!("{}\n", "a:".repeat(MAX_LINE / 2)).repeat(200);
        let scan = many.scan(&text);
        assert_eq!((scan.lines, scan.matched, scan.skipped), (200, 0, 0));
        let colons = format!("{}\n", ":".repeat(MAX_LINE)).repeat(200);
        assert_eq!(many.scan(&colons).matched, 0);
    }

    #[test]
    fn templates_reject_ambiguous_or_oversized_forms() {
        let long = format!("{{a}} {}", "x".repeat(MAX_TEMPLATE));
        let nine = "{a} {b} {c} {d} {e} {f} {g} {h} {i}";
        for bad in [
            "{a}{b}",
            "{a} {a}",
            "no fields",
            "{a:float}",
            "{1a}",
            "{a",
            "a} {b}",
            "bell\u{7} {a}",
            nine,
            long.as_str(),
        ] {
            assert!(Template::parse(bad).is_err(), "{bad:?}");
        }
        assert!(Format::parse("{name:int}", &["name"]).is_err());
        assert!(Format::parse("{other}", &["name"]).is_err());

        let braces = capture(json!({"id": "braces", "template": "{{{kind}}} {name}"}));
        let scan = braces.scan("{panic} tests::a");
        assert_eq!(
            (values(&scan, "kind"), values(&scan, "name")),
            (vec!["panic".to_owned()], vec!["tests::a".to_owned()])
        );
    }

    #[test]
    fn a_severity_field_overrides_the_declared_default() {
        let tool = capture(json!({
            "id": "tool",
            "template": "{path}:{line}: {severity}: {message}",
            "severity": "info"
        }));
        let rows = tool
            .scan("a.rs:1: WARNING: unused\na.rs:2: bogus: odd\nb.rs:3: error: broken")
            .rows;
        let found: Vec<Severity> = rows.iter().map(|row| row.severity).collect();
        assert_eq!(found, [Severity::Warning, Severity::Info, Severity::Error]);
    }

    #[test]
    fn pasted_argv_is_quoted_on_one_line_and_never_carries_controls() {
        assert_eq!(
            quote_argv(&[
                "echo",
                "",
                "a b",
                "it's",
                "$HOME",
                "FOO=bar",
                "~",
                "ok-1.2/x:y@z+w,v"
            ]),
            Ok(r"echo '' 'a b' 'it'\''s' '$HOME' 'FOO=bar' '~' ok-1.2/x:y@z+w,v".to_owned())
        );
        for bad in [
            "a\nb",
            "a\rb",
            "\u{1b}[201~",
            "tab\there",
            "c1\u{9b}",
            "rtl\u{202e}",
        ] {
            assert_eq!(
                quote_argv(&["echo", bad]),
                Err(PasteError::Control { arg: 1 }),
                "{bad:?}"
            );
        }
        assert_eq!(quote_argv::<&str>(&[]), Err(PasteError::Empty));
        assert_eq!(
            quote_argv(&["x".repeat(MAX_PASTE + 1)]),
            Err(PasteError::TooLong)
        );
        assert_eq!(quote_argv(&["a"; MAX_ARGS + 1]), Err(PasteError::TooLong));
        assert_eq!(
            quote_argv(&["'".repeat(MAX_PASTE / 2)]),
            Err(PasteError::TooLong)
        );
    }

    #[test]
    fn rows_publish_as_json_without_the_source_line() {
        let rustc =
            capture(json!({"id": "rustc", "template": "{path}:{line:int}:{col:int}: {message}"}));
        let row = rustc.scan("src/lib.rs:10:5: expected u32").rows.remove(0);
        let published = row.to_json();
        assert_eq!(
            published["fields"],
            json!({"path": "src/lib.rs", "line": 10, "col": 5, "message": "expected u32"})
        );
        assert_eq!(
            published["location"],
            json!({"path": "src/lib.rs", "line": 10, "col": 5})
        );
        assert_eq!(published["position"], json!(0));
        assert_eq!(published["key"].as_str(), Some(row.key.as_str()));
        assert!(published.get("line").is_none());
        assert_eq!(row.line, "src/lib.rs:10:5: expected u32");
    }

    #[test]
    fn declarations_round_trip_through_json() {
        for value in [
            json!({
                "id": "rustc",
                "title": "Compiler",
                "template": "{path}:{line:int}:{col:int}: {message}",
                "key": ["path", "message"],
                "severity": "warning"
            }),
            json!({
                "id": "nextest",
                "jsonl": {"fields": {"name": "/name"}, "when": {"/event": "failed"}},
                "display": "{name}",
                "rerun": ["cargo", "test", "{name}"]
            }),
        ] {
            let parsed = capture(value);
            assert_eq!(Capture::parse(&parsed.to_json()), Ok(parsed));
        }
    }

    #[test]
    fn manifest_captures_keep_good_entries_and_point_at_problems() {
        let (captures, problems) = parse_captures(&json!([
            {"id": "fails", "template": "FAIL {name}", "colour": "red"},
            {"id": "both", "template": "FAIL {name}", "jsonl": {"fields": {"name": "/name"}}},
            {"id": "ok", "template": "ok {name}"},
            {"id": "ok", "template": "ok {name}"},
            {"id": "bad-display", "template": "FAIL {name}", "display": "{path}", "rerun": ["go", "\u{1b}[201~"]},
            {"id": "bad-jsonl", "jsonl": {"fields": {"name": "name"}, "when": {"/e": [1]}}},
            {"id": "Upper", "template": "x {y}", "severity": "fatal"}
        ]));
        let ids: Vec<&str> = captures.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["ok"]);
        let pointers: Vec<&str> = problems.iter().map(|p| p.pointer.as_str()).collect();
        assert_eq!(
            pointers,
            [
                "/captures/0/colour",
                "/captures/1",
                "/captures/3/id",
                "/captures/4/display",
                "/captures/4/rerun/1",
                "/captures/5/jsonl/fields/name",
                "/captures/5/jsonl/when/~1e",
                "/captures/6/id",
                "/captures/6/severity",
            ]
        );

        assert_eq!(parse_captures(&json!({})).1[0].pointer, "/captures");
        let many = Value::Array(
            (0..=MAX_CAPTURES)
                .map(|i| json!({"id": format!("c{i}"), "template": "x {y}"}))
                .collect(),
        );
        let (kept, problems) = parse_captures(&many);
        assert_eq!((kept.len(), problems.len()), (MAX_CAPTURES, 1));
    }
}
