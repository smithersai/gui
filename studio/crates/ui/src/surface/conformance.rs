//! The cases that Studio and its host runner must read alike. `protocol/surfaces-v1.json` holds
//! them, and `host/test/surfaces-conformance.test.ts` runs the same file against the runner.
//!
//! Studio decides what installs, and the runner decides again before anything runs. A file that
//! only Studio accepts would install a flow that never starts. A file that only the runner
//! accepts would mean that the two read different flows from the same bytes.

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::ir::{self, Flow, FlowKind, Problem};
use super::runtime::execution_id;
use super::{Files, canonical_hash, reduce};

const CASES: &str = include_str!("../../../../protocol/surfaces-v1.json");

/// An otherwise valid bundle with every grant, so only its flow can be a problem.
const MANIFEST: &str = r#"{
  "surface": 1, "id": "cases", "version": "1.0.0", "title": "Cases",
  "grants": ["task.read", "files.read", "terminal.run"],
  "state": { "schemaVersion": 1, "schema": { "type": "object" }, "initial": {} },
  "layouts": { "compact": { "root": { "kind": "view", "view": "main" } } }
}"#;
const VIEW: &str =
    r#"{ "view": 1, "id": "main", "title": "Main", "root": { "type": "text", "text": "x" } }"#;
const FLOW: &str = "flows/checks.json";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cases {
    version: u32,
    characters: Characters,
    plain: Plain,
    paths: Split<Text>,
    commands: Split<Command>,
    bundles: Vec<Hashed>,
    executions: Vec<Execution>,
    flows: Flows,
    schemas: Vec<Schema>,
}

/// Inclusive ranges of code points.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Characters {
    hidden: Vec<(u32, u32)>,
    blank: Vec<(u32, u32)>,
    unseen: Vec<(u32, u32)>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plain {
    max: usize,
    accepted: Vec<Text>,
    refused: Vec<Text>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Split<T> {
    accepted: Vec<T>,
    refused: Vec<T>,
}

/// What stands for each `@` of a case: `open` and `close` as often as `times`, around `inner`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Repeat {
    open: String,
    #[serde(default)]
    inner: String,
    #[serde(default)]
    close: String,
    times: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Text {
    text: String,
    repeat: Option<Repeat>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    words: Value,
    repeat: Option<Repeat>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Bytes {
    Text(String),
    Hex { hex: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Hashed {
    why: String,
    files: Vec<(String, Bytes)>,
    preimage: Vec<Bytes>,
    sha256: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Execution {
    instance: String,
    base: u64,
    seq: u64,
    preimage: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Flows {
    base: BTreeMap<String, Value>,
    accepted: Vec<FlowCase>,
    refused: Vec<FlowCase>,
}

/// One flow file: `base` with some members changed, or a whole `text`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FlowCase {
    why: String,
    #[serde(default)]
    members: BTreeMap<String, Value>,
    /// Members as the file spells them, for what a JSON value cannot hold.
    #[serde(default)]
    raw: BTreeMap<String, String>,
    #[serde(default)]
    without: Vec<String>,
    text: Option<String>,
    repeat: Option<Repeat>,
    /// One byte in place of each `@`.
    byte: Option<u8>,
    reads: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Schema {
    why: String,
    schema: Value,
    #[serde(default)]
    refused: bool,
    #[serde(default)]
    fits: Vec<Value>,
    #[serde(default)]
    misfits: Vec<Value>,
}

impl Bytes {
    fn read(&self) -> Vec<u8> {
        match self {
            Self::Text(text) => text.as_bytes().to_vec(),
            Self::Hex { hex } => (0..hex.len())
                .step_by(2)
                .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                .collect(),
        }
    }
}

impl Text {
    fn read(&self) -> String {
        filled(&self.text, self.repeat.as_ref())
    }
}

impl Command {
    fn read(&self) -> Value {
        let text = filled(&self.words.to_string(), self.repeat.as_ref());
        serde_json::from_str(&text).unwrap()
    }
}

impl FlowCase {
    fn source(&self, base: &BTreeMap<String, Value>) -> Vec<u8> {
        let text = self.text.clone().unwrap_or_else(|| {
            let mut members: BTreeMap<&str, String> = BTreeMap::new();
            for (name, value) in base.iter().chain(&self.members) {
                members.insert(name, value.to_string());
            }
            for (name, text) in &self.raw {
                members.insert(name, text.clone());
            }
            for name in &self.without {
                members.remove(name.as_str());
            }
            let listed: Vec<String> = members
                .iter()
                .map(|(name, text)| format!("{}: {text}", json!(name)))
                .collect();
            format!("{{{}}}", listed.join(", "))
        });
        let text = filled(&text, self.repeat.as_ref());
        match self.byte {
            None => text.into_bytes(),
            Some(byte) => text
                .bytes()
                .map(|b| if b == b'@' { byte } else { b })
                .collect(),
        }
    }
}

fn filled(text: &str, repeat: Option<&Repeat>) -> String {
    let Some(r) = repeat else {
        return text.to_owned();
    };
    assert!(text.contains('@'), "nothing to repeat in {text}");
    let (open, close) = (r.open.repeat(r.times), r.close.repeat(r.times));
    text.replace('@', &format!("{open}{}{close}", r.inner))
}

fn cases() -> Cases {
    let cases: Cases = serde_json::from_str(CASES).unwrap();
    assert_eq!(cases.version, 1);
    cases
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Reads `source` as the one flow of a bundle, through the reader that Preview and Install use.
fn read(source: &[u8]) -> Result<Flow, Vec<Problem>> {
    let files: Files = [
        ("surface.json", MANIFEST.as_bytes()),
        ("views/main.json", VIEW.as_bytes()),
        (FLOW, source),
    ]
    .into_iter()
    .map(|(name, bytes)| (name.to_owned(), bytes.to_vec()))
    .collect();
    ir::parse(&files, "h").map(|bundle| bundle.flows["checks"].clone())
}

/// Whether a flow with one step, or with one title, reads. Any problem must be in the flow.
fn reads(title: &str, step: Value) -> bool {
    let flow = json!({ "flow": 1, "id": "checks", "title": title, "steps": [step], "success": [] });
    match read(flow.to_string().as_bytes()) {
        Ok(_) => true,
        Err(problems) => {
            assert!(problems.iter().all(|p| p.file == FLOW), "{problems:?}");
            false
        }
    }
}

/// What a person is shown of a flow, in the form of `reads` in the cases.
fn described(flow: &Flow) -> Value {
    let steps: Vec<Value> = flow
        .steps
        .iter()
        .map(|step| {
            let mut shown =
                json!({ "id": step.id, "run": step.kind.grant().name(), "title": step.title });
            match &step.kind {
                FlowKind::Terminal { command } => shown["command"] = json!(command),
                FlowKind::FilesRead { path } => shown["path"] = json!(path),
                FlowKind::TaskRead => {}
            }
            shown
        })
        .collect();
    json!({ "title": flow.title, "steps": steps })
}

/// The words of a command as the flow reader takes them: a list of nothing but text.
fn runs(words: &Value) -> bool {
    let list = words.as_array().and_then(|words| {
        words
            .iter()
            .map(|word| word.as_str().map(str::to_owned))
            .collect::<Option<Vec<String>>>()
    });
    list.is_some_and(|list| ir::valid_command(&list))
}

fn within(ranges: &[(u32, u32)], code: u32) -> bool {
    ranges
        .iter()
        .any(|(from, to)| (*from..=*to).contains(&code))
}

#[test]
fn shared_titles_paths_and_commands_read_alike_alone_and_in_a_flow() {
    let cases = cases();
    let task = || json!({ "id": "a", "run": "task.read", "title": "Read" });
    for (expected, texts) in [(true, &cases.plain.accepted), (false, &cases.plain.refused)] {
        for text in texts.iter().map(Text::read) {
            assert_eq!(ir::plain_text(&text, cases.plain.max), expected, "{text:?}");
            assert_eq!(reads(&text, task()), expected, "a flow titled {text:?}");
        }
    }
    for (expected, paths) in [(true, &cases.paths.accepted), (false, &cases.paths.refused)] {
        for path in paths.iter().map(Text::read) {
            let step = json!({ "id": "a", "run": "files.read", "title": "Read", "path": path });
            assert_eq!(ir::safe_path(&path), expected, "{path:?}");
            assert_eq!(reads("Read", step), expected, "a flow that reads {path:?}");
        }
    }
    for (expected, commands) in [
        (true, &cases.commands.accepted),
        (false, &cases.commands.refused),
    ] {
        for words in commands.iter().map(Command::read) {
            let step =
                json!({ "id": "a", "run": "terminal.run", "title": "Run", "command": words });
            assert_eq!(runs(&words), expected, "{words}");
            assert_eq!(reads("Run", step), expected, "a flow that runs {words}");
        }
    }
}

/// Every character of the first plane, a sample of the others, and both sides of every end of a
/// range, in each kind of text.
#[test]
fn shared_characters_are_hidden_blank_or_unseen_alike() {
    let Characters {
        hidden,
        blank,
        unseen,
    } = cases().characters;
    let edges = [&hidden, &blank, &unseen]
        .into_iter()
        .flatten()
        .flat_map(|(from, to)| [from.saturating_sub(1), *from, *to, to + 1]);
    let codes: BTreeSet<u32> = (0..=0x10_ffff)
        .filter(|code| *code <= 0xffff || code % 257 == 0)
        .chain(edges)
        .collect();
    for code in codes {
        let Some(c) = char::from_u32(code) else {
            continue;
        };
        let seen = !within(&hidden, code);
        let text = format!("a{c}b");
        assert_eq!(ir::hidden(c), !seen, "U+{code:04X}");
        assert_eq!(ir::unseen(c), within(&unseen, code), "U+{code:04X} unseen");
        assert_eq!(ir::plain_text(&text, 64), seen, "U+{code:04X} in a title");
        assert_eq!(
            ir::plain_text(&c.to_string(), 64),
            seen && !within(&blank, code),
            "U+{code:04X} alone"
        );
        assert_eq!(
            ir::valid_command(&["bun".to_owned(), text]),
            seen && !within(&unseen, code),
            "U+{code:04X} in an argument"
        );
        assert_eq!(
            ir::safe_path(&format!("docs/a{c}b")),
            seen && c != '\\',
            "U+{code:04X} in a path"
        );
    }
}

#[test]
fn shared_bundles_and_executions_hash_exactly_what_the_cases_spell_out() {
    let cases = cases();
    for case in &cases.bundles {
        let files: Files = case
            .files
            .iter()
            .map(|(name, bytes)| (name.clone(), bytes.read()))
            .collect();
        let preimage: Vec<u8> = case.preimage.iter().flat_map(Bytes::read).collect();
        let hash = canonical_hash(&files);
        assert_eq!(hash, sha256(&preimage), "{}", case.why);
        if let Some(known) = &case.sha256 {
            assert_eq!(hash, *known, "{}", case.why);
        }
    }
    for case in &cases.executions {
        assert_eq!(
            execution_id(&case.instance, case.base, case.seq),
            sha256(case.preimage.as_bytes()),
            "{:?}",
            case.preimage
        );
    }
}

#[test]
fn shared_flows_are_accepted_and_refused_alike() {
    let flows = cases().flows;
    for case in &flows.accepted {
        let flow =
            read(&case.source(&flows.base)).unwrap_or_else(|p| panic!("{}: {p:?}", case.why));
        if let Some(expected) = &case.reads {
            assert_eq!(described(&flow), *expected, "{}", case.why);
        }
    }
    for case in &flows.refused {
        match read(&case.source(&flows.base)) {
            Ok(_) => panic!("accepted {}", case.why),
            Err(problems) => assert!(
                problems.iter().all(|p| p.file == FLOW),
                "{}: {problems:?}",
                case.why
            ),
        }
    }
}

#[test]
fn shared_schemas_fit_the_same_values() {
    let cases = cases();
    for case in &cases.schemas {
        let declared = FlowCase {
            why: case.why.clone(),
            members: BTreeMap::from([("input".to_owned(), case.schema.clone())]),
            raw: BTreeMap::new(),
            without: Vec::new(),
            text: None,
            repeat: None,
            byte: None,
            reads: None,
        };
        let read = read(&declared.source(&cases.flows.base));
        assert_eq!(read.is_err(), case.refused, "{}: {read:?}", case.why);
        for value in &case.fits {
            let found = reduce::check(&case.schema, value);
            assert!(found.is_empty(), "{}: {value} {found:?}", case.why);
        }
        for value in &case.misfits {
            let fits = reduce::check(&case.schema, value).is_empty();
            assert!(!fits, "{}: {value} fits", case.why);
        }
    }
}
