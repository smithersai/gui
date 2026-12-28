//! Studio wire protocol, version 1.
//!
//! The rules live in `protocol/PROTOCOL.md` and the fixtures in `protocol/vectors.json`. Every
//! decoder checks the canonical spelling, and every encoder applies the receiver's checks, so a bad
//! frame fails where it was built.
//!
//! ```
//! use studio_wire::{ClientFrame, PacketKind, PacketReader, decode_client, encode_client, packet};
//!
//! # fn main() -> Result<(), studio_wire::WireError> {
//! let frame = ClientFrame::Ack { cursor: "c1".into() };
//! let text = encode_client(&frame)?;
//! assert_eq!(text, r#"{"cursor":"c1","t":"ack"}"#);
//!
//! // A WebSocket sends the text itself. A Unix socket sends it as a packet.
//! let bytes = packet(PacketKind::Json, &text)?;
//! let mut reader = PacketReader::default();
//! for chunk in bytes.chunks(7) {
//!     let mut input = chunk;
//!     while let Some(received) = reader.read(&mut input)? {
//!         assert_eq!(decode_client(&received.body)?, frame);
//!     }
//! }
//! reader.end()
//! # }
//! ```

#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::fmt::{self, Write as _};
use std::ops::RangeInclusive;

use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::{Serialize, Serializer};
use serde_json::{Map, Value};

pub const PROTO: u64 = 1;
pub const MAX_BODY_BYTES: usize = 256 * 1024;
pub const MAX_DEPTH: usize = 32;
pub const MAX_ITEMS: usize = 4_096;
pub const MAX_VALUES: usize = 32_768;
pub const MAX_DIGITS: usize = 16;
/// The largest integer that JavaScript holds exactly.
pub const MAX_INTEGER: u64 = (1 << 53) - 1;
pub const MAX_KEY_BYTES: usize = 128;
pub const MAX_ID_LENGTH: usize = 128;
pub const MAX_NAME_LENGTH: usize = 64;
pub const MAX_OPAQUE_LENGTH: usize = 512;
pub const MIN_TOKEN_LENGTH: usize = 16;
pub const MAX_DETAIL_BYTES: usize = 1_024;
pub const MAX_CAPABILITIES: usize = 64;
pub const MAX_PARTS: u64 = 4_096;
pub const MAX_READ_LIMIT: u64 = 500;
pub const MAX_BLOB_BYTES: usize = 128 * 1024;
/// The largest `offset`, which leaves room for one chunk.
pub const MAX_OFFSET: u64 = MAX_INTEGER - MAX_BLOB_BYTES as u64;
pub const HEADER_BYTES: usize = 5;
/// Only a refusal of the hello frame may carry this request identity.
pub const HELLO_REQUEST: &str = "hello";
/// Audio packets stay refused until the host lists this capability as proven.
pub const AUDIO_CAPABILITY: &str = "audio.pcm16";

const RESERVED: [&str; 3] = ["__proto__", "constructor", "prototype"];
const COUNT: RangeInclusive<u64> = 0..=MAX_INTEGER;
const JSON_KIND: u8 = 1;
const AUDIO_KIND: u8 = 2;

/// Open JSON inside a frame. It is bounded and canonical, and its receiver must still validate it.
pub type Json = Value;
pub type JsonObject = Map<String, Value>;

type Result<T, E = WireError> = std::result::Result<T, E>;

/// Why input was malformed. TypeScript also has `text` for unpaired surrogates, which a Rust string
/// cannot hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    Size,
    Depth,
    Items,
    Number,
    Utf8,
    Syntax,
    Key,
    Canonical,
    Tag,
    Version,
    Field,
    Kind,
    Truncated,
    Closed,
}

impl ErrorCode {
    /// The spelling shared with TypeScript and the vectors.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Size => "size",
            Self::Depth => "depth",
            Self::Items => "items",
            Self::Number => "number",
            Self::Utf8 => "utf8",
            Self::Syntax => "syntax",
            Self::Key => "key",
            Self::Canonical => "canonical",
            Self::Tag => "tag",
            Self::Version => "version",
            Self::Field => "field",
            Self::Kind => "kind",
            Self::Truncated => "truncated",
            Self::Closed => "closed",
        }
    }
}

/// Malformed input. The path is a known field name and never input text, so this is safe to log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WireError {
    pub code: ErrorCode,
    /// Empty when the error belongs to the whole frame.
    pub path: &'static str,
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code.as_str())?;
        if self.path.is_empty() {
            return Ok(());
        }
        write!(f, " at {}", self.path)
    }
}

impl std::error::Error for WireError {}

const fn fail(code: ErrorCode) -> WireError {
    WireError { code, path: "" }
}

const fn field(path: &'static str) -> WireError {
    WireError {
        code: ErrorCode::Field,
        path,
    }
}

/// The protocol number. It has one value, so a frame with another version cannot be built.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Proto;

impl Serialize for Proto {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u64(PROTO)
    }
}

/// The connection credential. Its debug output is redacted.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct Token(pub String);

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token(redacted)")
    }
}

/// Where a returning client left off.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Resume {
    pub epoch: String,
    pub cursor: String,
}

/// The task revision that a command was written against.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Subject {
    pub task: String,
    pub revision: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Row {
    pub table: String,
    pub id: String,
    pub rev: u64,
    pub row: JsonObject,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Change {
    pub table: String,
    pub id: String,
    pub rev: u64,
    /// `None` is a tombstone.
    pub row: Option<JsonObject>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CapabilityState {
    Absent,
    Detected,
    Configured,
    Proven,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Capability {
    pub id: String,
    pub state: CapabilityState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Door {
    Person,
    Frame,
}

/// A frame sent by a client. Use [`encode_client`], since plain serde output skips the checks.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum ClientFrame {
    Hello {
        proto: Proto,
        build: String,
        client: String,
        token: Token,
        #[serde(skip_serializing_if = "Option::is_none")]
        resume: Option<Resume>,
    },
    Submit {
        req: String,
        tag: String,
        payload: Json,
        #[serde(skip_serializing_if = "Option::is_none")]
        expect: Option<Subject>,
    },
    Press {
        req: String,
        decision: String,
        subject: String,
    },
    Read {
        req: String,
        query: String,
        args: Json,
        limit: u64,
    },
    Blob {
        req: String,
        digest: String,
        offset: u64,
        length: u64,
    },
    Ack {
        cursor: String,
    },
}

/// A frame sent by the host. Use [`encode_host`], since plain serde output skips the checks.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum HostFrame {
    Welcome {
        proto: Proto,
        epoch: String,
        door: Door,
        capabilities: Vec<Capability>,
    },
    Snapshot {
        epoch: String,
        cursor: String,
        part: u64,
        parts: u64,
        rows: Vec<Row>,
    },
    Delta {
        epoch: String,
        from: String,
        to: String,
        changes: Vec<Change>,
    },
    Accepted {
        req: String,
        run: String,
        seq: u64,
    },
    Refused {
        req: String,
        code: String,
        detail: String,
    },
    Rows {
        req: String,
        rows: Vec<Row>,
        #[serde(skip_serializing_if = "Option::is_none")]
        next: Option<String>,
    },
    BlobPart {
        req: String,
        offset: u64,
        /// Decoded bytes. The wire carries them as base64.
        #[serde(serialize_with = "as_base64")]
        bytes: Vec<u8>,
        last: bool,
    },
    Resync {
        reason: String,
    },
}

/// Decodes a WebSocket text message or a native JSON body.
pub fn decode_client(body: impl AsRef<[u8]>) -> Result<ClientFrame, WireError> {
    client_frame(parse(body.as_ref())?)
}

/// Decodes a WebSocket text message or a native JSON body.
pub fn decode_host(body: impl AsRef<[u8]>) -> Result<HostFrame, WireError> {
    host_frame(parse(body.as_ref())?)
}

/// Encodes a frame in its canonical spelling after applying the receiver's checks.
pub fn encode_client(frame: &ClientFrame) -> Result<String, WireError> {
    encode(frame, client_frame)
}

/// Encodes a frame in its canonical spelling after applying the receiver's checks.
pub fn encode_host(frame: &HostFrame) -> Result<String, WireError> {
    encode(frame, host_frame)
}

fn encode<T: Serialize>(frame: &T, read: fn(Value) -> Result<T>) -> Result<String> {
    let value = serde_json::to_value(frame).map_err(|_| field(""))?;
    let text = canonical(&value)?;
    body_length(text.len())?;
    read(value)?;
    Ok(text)
}

/// The single spelling of a JSON value. Request and subject digests hash these bytes.
pub fn canonical(value: &Json) -> Result<String, WireError> {
    let mut out = String::new();
    let mut left = MAX_VALUES;
    spell(value, 0, &mut left, &mut out)?;
    Ok(out)
}

fn spell(value: &Value, depth: usize, left: &mut usize, out: &mut String) -> Result<()> {
    *left = left.checked_sub(1).ok_or(fail(ErrorCode::Items))?;
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::String(text) => quote(text, out),
        Value::Number(number) => {
            let integer = number
                .as_i64()
                .filter(|integer| integer.unsigned_abs() <= MAX_INTEGER)
                .ok_or(fail(ErrorCode::Number))?;
            // Writing to a String cannot fail.
            let _ = write!(out, "{integer}");
        }
        Value::Array(items) => {
            check_container(depth, items.len())?;
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                spell(item, depth + 1, left, out)?;
            }
            out.push(']');
        }
        Value::Object(members) => {
            check_container(depth, members.len())?;
            // The `preserve_order` feature of serde_json would otherwise leak insertion order.
            let mut sorted: Vec<_> = members.iter().collect();
            sorted.sort_unstable_by_key(|(key, _)| *key);
            out.push('{');
            for (index, (key, item)) in sorted.into_iter().enumerate() {
                if key.is_empty() || key.len() > MAX_KEY_BYTES || RESERVED.contains(&key.as_str()) {
                    return Err(fail(ErrorCode::Key));
                }
                if index > 0 {
                    out.push(',');
                }
                quote(key, out);
                out.push(':');
                spell(item, depth + 1, left, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

fn check_container(depth: usize, length: usize) -> Result<()> {
    if depth >= MAX_DEPTH {
        return Err(fail(ErrorCode::Depth));
    }
    if length > MAX_ITEMS {
        return Err(fail(ErrorCode::Items));
    }
    Ok(())
}

fn quote(text: &str, out: &mut String) {
    out.push('"');
    let mut copied = 0;
    for (at, byte) in text.bytes().enumerate() {
        if byte >= 0x20 && byte != b'"' && byte != b'\\' {
            continue;
        }
        out.push_str(&text[copied..at]);
        copied = at + 1;
        match byte {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0x08 => out.push_str("\\b"),
            b'\t' => out.push_str("\\t"),
            b'\n' => out.push_str("\\n"),
            0x0c => out.push_str("\\f"),
            b'\r' => out.push_str("\\r"),
            _ => {
                let _ = write!(out, "\\u{byte:04x}");
            }
        }
    }
    out.push_str(&text[copied..]);
    out.push('"');
}

fn body_length(length: usize) -> Result<u32> {
    match u32::try_from(length) {
        Ok(header) if header > 0 && length <= MAX_BODY_BYTES => Ok(header),
        _ => Err(fail(ErrorCode::Size)),
    }
}

fn parse(body: &[u8]) -> Result<Value> {
    body_length(body.len())?;
    scan(body)?;
    let text = std::str::from_utf8(body).map_err(|_| fail(ErrorCode::Utf8))?;
    // The parser's message can describe input, so it is dropped.
    let Parsed(value) = serde_json::from_str(text).map_err(|_| fail(ErrorCode::Syntax))?;
    if canonical(&value)? != text {
        return Err(fail(ErrorCode::Canonical));
    }
    Ok(value)
}

/// Bounds nesting, counts and number spelling in one pass before the parser allocates anything.
fn scan(body: &[u8]) -> Result<()> {
    let mut items = [0_usize; MAX_DEPTH];
    let mut depth = 0;
    let mut values = 1;
    let mut digits = 0;
    let mut quoted = false;
    let mut cursor = 0;
    while let Some(&byte) = body.get(cursor) {
        let at = cursor;
        cursor += 1;
        if quoted {
            if byte == b'"' {
                quoted = false;
            } else if byte == b'\\' {
                cursor += 1;
                // Canonical text only escapes control characters, which all start with \u00.
                let unicode = body.get(at + 1) == Some(&b'u');
                if unicode && body.get(at + 2..at + 4) != Some(b"00".as_slice()) {
                    return Err(fail(ErrorCode::Canonical));
                }
            }
            continue;
        }
        if byte.is_ascii_digit() {
            digits += 1;
            let negative_zero = byte == b'0' && at > 0 && body[at - 1] == b'-';
            if digits > MAX_DIGITS || negative_zero {
                return Err(fail(ErrorCode::Number));
            }
            continue;
        }
        let exponent = digits > 0 && matches!(byte, b'e' | b'E');
        if exponent || matches!(byte, b'.' | b'+') {
            return Err(fail(ErrorCode::Number));
        }
        digits = 0;
        match byte {
            b'"' => quoted = true,
            b'[' | b'{' => {
                if depth == MAX_DEPTH {
                    return Err(fail(ErrorCode::Depth));
                }
                items[depth] = 1;
                depth += 1;
                if !matches!(body.get(at + 1), Some(b']' | b'}')) {
                    values += 1;
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            b',' => {
                // A stray comma at the root counts as a container, as it does in TypeScript.
                if depth == 0 {
                    items[0] = 0;
                    depth = 1;
                }
                items[depth - 1] += 1;
                if items[depth - 1] > MAX_ITEMS {
                    return Err(fail(ErrorCode::Items));
                }
                values += 1;
            }
            _ => {}
        }
        if values > MAX_VALUES {
            return Err(fail(ErrorCode::Items));
        }
    }
    Ok(())
}

/// A JSON value whose keys are all plain data. The deserializer of `Value` gives a private key
/// special meaning once any dependency enables the `raw_value` feature.
struct Parsed(Value);

impl<'de> Deserialize<'de> for Parsed {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(ValueVisitor).map(Parsed)
    }
}

struct ValueVisitor;

// There is no float case because the scan has already refused every fraction and exponent.
impl<'de> Visitor<'de> for ValueVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, flag: bool) -> Result<Value, E> {
        Ok(Value::Bool(flag))
    }

    fn visit_i64<E>(self, integer: i64) -> Result<Value, E> {
        Ok(Value::from(integer))
    }

    fn visit_u64<E>(self, integer: u64) -> Result<Value, E> {
        Ok(Value::from(integer))
    }

    fn visit_str<E>(self, text: &str) -> Result<Value, E> {
        Ok(Value::from(text))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(Parsed(item)) = access.next_element()? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
        let mut members = Map::new();
        while let Some((key, Parsed(item))) = access.next_entry::<String, Parsed>()? {
            members.insert(key, item);
        }
        Ok(Value::Object(members))
    }
}

/// Reads an object. Every member that `read` leaves behind is unknown and refused.
fn members<T>(
    value: Value,
    path: &'static str,
    read: impl FnOnce(&mut JsonObject) -> Result<T>,
) -> Result<T> {
    let Value::Object(mut found) = value else {
        return Err(field(path));
    };
    let result = read(&mut found)?;
    if !found.is_empty() {
        return Err(field(path));
    }
    Ok(result)
}

/// Removes the member named by the last segment of `path`.
fn take(f: &mut JsonObject, path: &'static str) -> Option<Value> {
    f.remove(path.rsplit_once('.').map_or(path, |(_, key)| key))
}

fn present(f: &mut JsonObject, path: &'static str) -> Result<Value> {
    take(f, path).ok_or(field(path))
}

fn text(f: &mut JsonObject, path: &'static str, valid: impl Fn(&str) -> bool) -> Result<String> {
    match take(f, path) {
        Some(Value::String(text)) if valid(&text) => Ok(text),
        _ => Err(field(path)),
    }
}

fn is_id(text: &str) -> bool {
    text.len() <= MAX_ID_LENGTH
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
        && !RESERVED.contains(&text)
}

fn is_name(text: &str) -> bool {
    let is_word = |word: &str| {
        !word.is_empty()
            && word
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    text.len() <= MAX_NAME_LENGTH
        && text.starts_with(|first: char| first.is_ascii_lowercase())
        && text.split(['.', '_', '-']).all(is_word)
        && !RESERVED.contains(&text)
}

fn is_opaque(text: &str) -> bool {
    (1..=MAX_OPAQUE_LENGTH).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~+/=:-".contains(&byte))
        && !RESERVED.contains(&text)
}

fn is_digest(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn id(f: &mut JsonObject, path: &'static str) -> Result<String> {
    text(f, path, is_id)
}

fn name(f: &mut JsonObject, path: &'static str) -> Result<String> {
    text(f, path, is_name)
}

fn opaque(f: &mut JsonObject, path: &'static str) -> Result<String> {
    text(f, path, is_opaque)
}

fn request(f: &mut JsonObject) -> Result<String> {
    text(f, "req", |req| is_id(req) && req != HELLO_REQUEST)
}

fn integer(f: &mut JsonObject, path: &'static str, range: RangeInclusive<u64>) -> Result<u64> {
    take(f, path)
        .as_ref()
        .and_then(Value::as_u64)
        .filter(|integer| range.contains(integer))
        .ok_or(field(path))
}

fn list<T>(
    f: &mut JsonObject,
    path: &'static str,
    limit: usize,
    read: impl Fn(Value) -> Result<T>,
) -> Result<Vec<T>> {
    match take(f, path) {
        Some(Value::Array(items)) if items.len() <= limit => items.into_iter().map(read).collect(),
        _ => Err(field(path)),
    }
}

fn distinct<T: Ord>(mut keys: impl Iterator<Item = T>) -> bool {
    let mut seen = BTreeSet::new();
    keys.all(|key| seen.insert(key))
}

fn tag(f: &mut JsonObject) -> Result<String> {
    match take(f, "t") {
        Some(Value::String(tag)) => Ok(tag),
        _ => Err(unknown_tag()),
    }
}

const fn unknown_tag() -> WireError {
    WireError {
        code: ErrorCode::Tag,
        path: "t",
    }
}

/// Must run before any other field, so a newer peer reports its version whatever else it sends.
fn version(f: &mut JsonObject) -> Result<Proto> {
    match integer(f, "proto", 1..=MAX_INTEGER)? {
        PROTO => Ok(Proto),
        _ => Err(WireError {
            code: ErrorCode::Version,
            path: "proto",
        }),
    }
}

fn changes(f: &mut JsonObject, paths: [&'static str; 5]) -> Result<Vec<Change>> {
    let [path, table, row_id, rev, row] = paths;
    let found = list(f, path, MAX_ITEMS, |item| {
        members(item, path, |f| {
            Ok(Change {
                table: name(f, table)?,
                id: id(f, row_id)?,
                rev: integer(f, rev, COUNT)?,
                row: match take(f, row) {
                    Some(Value::Null) => None,
                    Some(Value::Object(object)) => Some(object),
                    _ => return Err(field(row)),
                },
            })
        })
    })?;
    if !distinct(found.iter().map(|change| (&change.table, &change.id))) {
        return Err(field(path));
    }
    Ok(found)
}

fn rows(f: &mut JsonObject) -> Result<Vec<Row>> {
    let paths = ["rows", "rows.table", "rows.id", "rows.rev", "rows.row"];
    changes(f, paths)?
        .into_iter()
        .map(|change| {
            Ok(Row {
                table: change.table,
                id: change.id,
                rev: change.rev,
                row: change.row.ok_or(field("rows.row"))?,
            })
        })
        .collect()
}

fn capabilities(f: &mut JsonObject) -> Result<Vec<Capability>> {
    let path = "capabilities";
    let found = list(f, path, MAX_CAPABILITIES, |item| {
        members(item, path, |f| {
            Ok(Capability {
                id: name(f, "capabilities.id")?,
                state: match take(f, "capabilities.state")
                    .as_ref()
                    .and_then(Value::as_str)
                {
                    Some("absent") => CapabilityState::Absent,
                    Some("detected") => CapabilityState::Detected,
                    Some("configured") => CapabilityState::Configured,
                    Some("proven") => CapabilityState::Proven,
                    _ => return Err(field("capabilities.state")),
                },
            })
        })
    })?;
    if !distinct(found.iter().map(|capability| &capability.id)) {
        return Err(field(path));
    }
    Ok(found)
}

fn client_frame(value: Value) -> Result<ClientFrame> {
    members(value, "", |f| {
        Ok(match tag(f)?.as_str() {
            "hello" => ClientFrame::Hello {
                proto: version(f)?,
                build: opaque(f, "build")?,
                client: id(f, "client")?,
                token: Token(text(f, "token", |token| {
                    is_opaque(token) && token.len() >= MIN_TOKEN_LENGTH
                })?),
                resume: take(f, "resume")
                    .map(|resume| {
                        members(resume, "resume", |f| {
                            Ok(Resume {
                                epoch: id(f, "resume.epoch")?,
                                cursor: opaque(f, "resume.cursor")?,
                            })
                        })
                    })
                    .transpose()?,
            },
            "submit" => ClientFrame::Submit {
                req: request(f)?,
                tag: name(f, "tag")?,
                payload: present(f, "payload")?,
                expect: take(f, "expect")
                    .map(|expect| {
                        members(expect, "expect", |f| {
                            Ok(Subject {
                                task: id(f, "expect.task")?,
                                revision: integer(f, "expect.revision", COUNT)?,
                            })
                        })
                    })
                    .transpose()?,
            },
            "press" => ClientFrame::Press {
                req: request(f)?,
                decision: id(f, "decision")?,
                subject: text(f, "subject", is_digest)?,
            },
            "read" => ClientFrame::Read {
                req: request(f)?,
                query: name(f, "query")?,
                args: present(f, "args")?,
                limit: integer(f, "limit", 1..=MAX_READ_LIMIT)?,
            },
            "blob" => ClientFrame::Blob {
                req: request(f)?,
                digest: text(f, "digest", is_digest)?,
                offset: integer(f, "offset", 0..=MAX_OFFSET)?,
                length: integer(f, "length", 1..=MAX_BLOB_BYTES as u64)?,
            },
            "ack" => ClientFrame::Ack {
                cursor: opaque(f, "cursor")?,
            },
            _ => return Err(unknown_tag()),
        })
    })
}

fn host_frame(value: Value) -> Result<HostFrame> {
    members(value, "", |f| {
        Ok(match tag(f)?.as_str() {
            "welcome" => HostFrame::Welcome {
                proto: version(f)?,
                epoch: id(f, "epoch")?,
                door: match take(f, "door").as_ref().and_then(Value::as_str) {
                    Some("person") => Door::Person,
                    Some("frame") => Door::Frame,
                    _ => return Err(field("door")),
                },
                capabilities: capabilities(f)?,
            },
            "snapshot" => {
                let parts = integer(f, "parts", 1..=MAX_PARTS)?;
                HostFrame::Snapshot {
                    epoch: id(f, "epoch")?,
                    cursor: opaque(f, "cursor")?,
                    part: integer(f, "part", 0..=parts - 1)?,
                    parts,
                    rows: rows(f)?,
                }
            }
            "delta" => {
                let from = opaque(f, "from")?;
                HostFrame::Delta {
                    to: text(f, "to", |to| is_opaque(to) && to != from)?,
                    from,
                    epoch: id(f, "epoch")?,
                    changes: changes(
                        f,
                        [
                            "changes",
                            "changes.table",
                            "changes.id",
                            "changes.rev",
                            "changes.row",
                        ],
                    )?,
                }
            }
            "accepted" => HostFrame::Accepted {
                req: request(f)?,
                run: id(f, "run")?,
                seq: integer(f, "seq", COUNT)?,
            },
            "refused" => HostFrame::Refused {
                req: id(f, "req")?,
                code: name(f, "code")?,
                detail: text(f, "detail", |detail| detail.len() <= MAX_DETAIL_BYTES)?,
            },
            "rows" => HostFrame::Rows {
                req: request(f)?,
                rows: rows(f)?,
                next: if f.contains_key("next") {
                    Some(opaque(f, "next")?)
                } else {
                    None
                },
            },
            "blobPart" => {
                let Some(Value::Bool(last)) = take(f, "last") else {
                    return Err(field("last"));
                };
                HostFrame::BlobPart {
                    req: request(f)?,
                    offset: integer(f, "offset", 0..=MAX_OFFSET)?,
                    bytes: take(f, "bytes")
                        .as_ref()
                        .and_then(Value::as_str)
                        .and_then(from_base64)
                        .filter(|bytes| last || !bytes.is_empty())
                        .ok_or(field("bytes"))?,
                    last,
                }
            }
            "resync" => HostFrame::Resync {
                reason: name(f, "reason")?,
            },
            _ => return Err(unknown_tag()),
        })
    })
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn as_base64<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let mut group = [0; 4];
        group[1..=chunk.len()].copy_from_slice(chunk);
        let bits = u32::from_be_bytes(group);
        for place in 0..4 {
            out.push(if place <= chunk.len() {
                char::from(ALPHABET[(bits >> (18 - 6 * place)) as usize & 63])
            } else {
                '='
            });
        }
    }
    serializer.serialize_str(&out)
}

/// Accepts only the one spelling of each byte string, within the size of one chunk.
fn from_base64(text: &str) -> Option<Vec<u8>> {
    let padded = text.as_bytes();
    if !padded.len().is_multiple_of(4) || padded.len() > MAX_BLOB_BYTES.div_ceil(3) * 4 {
        return None;
    }
    let digits = padded
        .strip_suffix(b"==")
        .or_else(|| padded.strip_suffix(b"="))
        .unwrap_or(padded);
    let mut out = Vec::with_capacity(padded.len() / 4 * 3);
    for group in digits.chunks(4) {
        let mut bits = 0;
        for &digit in group {
            bits = bits << 6 | sextet(digit)?;
        }
        let unused = match group.len() {
            4 => 0,
            3 => 2,
            2 => 4,
            _ => return None,
        };
        if bits & ((1 << unused) - 1) != 0 {
            return None;
        }
        let aligned = (bits >> unused) << (8 * (5 - group.len()));
        out.extend_from_slice(&aligned.to_be_bytes()[..group.len() - 1]);
    }
    (out.len() <= MAX_BLOB_BYTES).then_some(out)
}

fn sextet(digit: u8) -> Option<u32> {
    Some(u32::from(match digit {
        b'A'..=b'Z' => digit - b'A',
        b'a'..=b'z' => digit - b'a' + 26,
        b'0'..=b'9' => digit - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => return None,
    }))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PacketKind {
    Json,
    Audio,
}

/// One native message. Its debug output shows the length and never the bytes.
#[derive(Clone, PartialEq, Eq)]
pub struct Packet {
    pub kind: PacketKind,
    pub body: Vec<u8>,
}

impl fmt::Debug for Packet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Packet")
            .field("kind", &self.kind)
            .field("length", &self.body.len())
            .finish()
    }
}

/// Adds native framing. The WebSocket binding sends the body alone.
pub fn packet(kind: PacketKind, body: impl AsRef<[u8]>) -> Result<Vec<u8>, WireError> {
    let body = body.as_ref();
    let length = body_length(body.len())?;
    let mut out = Vec::with_capacity(HEADER_BYTES + body.len());
    out.extend_from_slice(&length.to_be_bytes());
    out.push(match kind {
        PacketKind::Json => JSON_KIND,
        PacketKind::Audio => AUDIO_KIND,
    });
    out.extend_from_slice(body);
    Ok(out)
}

/// Reassembles packets from arbitrary chunks. It holds at most one body and closes on any failure.
#[derive(Default)]
pub struct PacketReader {
    audio: bool,
    closed: bool,
    /// The kind and length of the body being read, or `None` while reading a header.
    open: Option<(PacketKind, usize)>,
    held: Vec<u8>,
}

impl PacketReader {
    /// Call once the audio capability is negotiated. It also applies to the rest of a chunk that is
    /// partly read.
    pub fn allow_audio(&mut self) {
        self.audio = true;
    }

    /// Consumes `input` up to the end of the next packet. `None` means that all of it was used and
    /// more is needed. Call again with the same `input` until then.
    pub fn read(&mut self, input: &mut &[u8]) -> Result<Option<Packet>, WireError> {
        if self.closed {
            return Err(fail(ErrorCode::Closed));
        }
        while !input.is_empty() {
            let wanted = self.open.map_or(HEADER_BYTES, |(_, length)| length);
            let (taken, rest) = input.split_at(input.len().min(wanted - self.held.len()));
            self.held.extend_from_slice(taken);
            *input = rest;
            if self.held.len() < wanted {
                break;
            }
            if let Some((kind, _)) = self.open.take() {
                let body = std::mem::take(&mut self.held);
                return Ok(Some(Packet { kind, body }));
            }
            let header = self.header();
            self.held.clear();
            self.closed = header.is_err();
            let (kind, length) = header?;
            self.held.reserve_exact(length);
            self.open = Some((kind, length));
        }
        Ok(None)
    }

    /// Call when the peer closes. A partial packet is an error.
    pub fn end(&mut self) -> Result<(), WireError> {
        self.closed = true;
        if self.open.is_some() || !self.held.is_empty() {
            return Err(fail(ErrorCode::Truncated));
        }
        Ok(())
    }

    fn header(&self) -> Result<(PacketKind, usize)> {
        let (kind, length) = match *self.held.as_slice() {
            [a, b, c, d, JSON_KIND] => (PacketKind::Json, [a, b, c, d]),
            [a, b, c, d, AUDIO_KIND] if self.audio => (PacketKind::Audio, [a, b, c, d]),
            _ => return Err(fail(ErrorCode::Kind)),
        };
        let length = u32::from_be_bytes(length) as usize;
        body_length(length)?;
        Ok((kind, length))
    }
}
