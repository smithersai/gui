//! Pure reducers, atomic JSON patches and the schema subset that state and forms use.
//!
//! A reducer reads its operands from the state as it was before the reducer, then changes one
//! place. A binding applies its reducers to a copy and commits only if all of them succeed and the
//! result still matches the schema, so a failed step never leaves half a change behind.

use serde_json::{Map, Value};

use super::expr::{
    Fault, Fuel, Outcome, Scope, as_number, equal, eval, fault, get, insert, number, pointer, put,
    replace, see, take, text, truthy,
};

/// Serialized state stays below this size.
pub const MAX_STATE: usize = 256 * 1024;

/// State nests at most this many lists and objects, so its saved file, one level deeper, always
/// reads back within the nesting that JSON parsers allow.
pub const MAX_NESTING: usize = 64;

/// True when the value nests more than `limit` lists and objects. It walks without recursion.
pub fn deeper_than(value: &Value, limit: usize) -> bool {
    let mut stack = vec![(value, 1usize)];
    while let Some((here, depth)) = stack.pop() {
        match here {
            Value::Array(items) => {
                if depth > limit {
                    return true;
                }
                stack.extend(items.iter().map(|item| (item, depth + 1)));
            }
            Value::Object(members) => {
                if depth > limit {
                    return true;
                }
                stack.extend(members.values().map(|member| (member, depth + 1)));
            }
            _ => {}
        }
    }
    false
}

#[derive(Clone, Debug, PartialEq)]
pub enum Local {
    Set {
        path: Value,
        value: Value,
    },
    Merge {
        path: Value,
        value: Value,
    },
    Push {
        path: Value,
        value: Value,
        limit: Option<usize>,
    },
    Remove {
        path: Value,
        matching: Option<Value>,
    },
    Move {
        from: Value,
        index: Value,
        into: Option<Value>,
        at: Option<Value>,
    },
    Toggle {
        path: Value,
    },
    Inc {
        path: Value,
        by: Option<Value>,
        min: Option<Value>,
        max: Option<Value>,
    },
}

impl Local {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Set { .. } => "local.set",
            Self::Merge { .. } => "local.merge",
            Self::Push { .. } => "local.push",
            Self::Remove { .. } => "local.remove",
            Self::Move { .. } => "local.move",
            Self::Toggle { .. } => "local.toggle",
            Self::Inc { .. } => "local.inc",
        }
    }
}

fn optional(expr: &Option<Value>, scope: Scope<'_>, fuel: &mut Fuel) -> Outcome<Option<f64>> {
    match expr {
        Some(e) => Ok(Some(as_number(&eval(e, scope, fuel)?)?)),
        None => Ok(None),
    }
}

/// Applies one reducer in place. On an error the caller discards the copy it gave.
pub fn apply(
    op: &Local,
    state: &mut Value,
    event: &Value,
    context: &Value,
    fuel: &mut Fuel,
) -> Outcome<()> {
    fuel.spend(1)?;
    match op {
        Local::Set { path, value } => {
            let (at, value) = {
                let scope = Scope::new(state, event, context);
                (pointer(path, scope, fuel)?, eval(value, scope, fuel)?)
            };
            put(state, &at, value)
        }
        Local::Merge { path, value } => {
            let (at, value) = {
                let scope = Scope::new(state, event, context);
                (pointer(path, scope, fuel)?, eval(value, scope, fuel)?)
            };
            let Value::Object(extra) = value else {
                return fault("local.merge needs an object.");
            };
            match state.pointer_mut(&at) {
                Some(Value::Object(members)) => {
                    members.extend(extra);
                    Ok(())
                }
                Some(_) => fault("local.merge can only change an object."),
                None => put(state, &at, Value::Object(extra)),
            }
        }
        Local::Push { path, value, limit } => {
            let (at, value) = {
                let scope = Scope::new(state, event, context);
                (pointer(path, scope, fuel)?, eval(value, scope, fuel)?)
            };
            let append = |items: &mut Vec<Value>, value| {
                items.push(value);
                if let Some(limit) = limit
                    && items.len() > *limit
                {
                    let extra = items.len() - limit;
                    items.drain(..extra);
                }
            };
            match state.pointer_mut(&at) {
                Some(Value::Array(items)) => {
                    append(items, value);
                    Ok(())
                }
                Some(_) => fault("local.push can only change a list."),
                None => {
                    let mut items = Vec::new();
                    append(&mut items, value);
                    put(state, &at, Value::Array(items))
                }
            }
        }
        Local::Remove { path, matching } => {
            let at = pointer(path, Scope::new(state, event, context), fuel)?;
            let Some(test) = matching else {
                return take(state, &at).map(|_| ());
            };
            // Every test reads the state as it was, then the matching items leave in one pass.
            let Some(Value::Array(items)) = get(state, &at) else {
                return fault("local.remove with “where” needs a list.");
            };
            let mut matches = Vec::with_capacity(items.len());
            for (i, item) in items.iter().enumerate() {
                let scope = Scope::new(state, event, context).with_item(item, i);
                matches.push(truthy(&*see(test, scope, fuel)?));
            }
            if let Some(Value::Array(items)) = state.pointer_mut(&at) {
                let mut matches = matches.into_iter();
                items.retain(|_| !matches.next().unwrap_or(false));
            }
            Ok(())
        }
        Local::Move {
            from,
            index,
            into,
            at,
        } => {
            let (source, position, target, slot) = {
                let scope = Scope::new(state, event, context);
                let source = pointer(from, scope, fuel)?;
                let position = as_number(&eval(index, scope, fuel)?)?;
                let target = match into {
                    Some(into) => pointer(into, scope, fuel)?,
                    None => source.clone(),
                };
                (source, position, target, optional(at, scope, fuel)?)
            };
            if position < 0. || position.fract() != 0. {
                return fault("local.move needs a whole index.");
            }
            if !matches!(get(state, &target), Some(Value::Array(_))) {
                return fault("local.move needs a list to move into.");
            }
            let moved = take(state, &format!("{source}/{}", position as u64))?;
            let Some(Value::Array(items)) = get(state, &target) else {
                return fault("local.move needs a list to move into.");
            };
            let len = items.len();
            let slot = slot.map_or(len, |s| (s.max(0.) as usize).min(len));
            insert(state, &format!("{target}/{slot}"), moved)
        }
        Local::Toggle { path } => {
            let at = pointer(path, Scope::new(state, event, context), fuel)?;
            let now = match get(state, &at) {
                None | Some(Value::Null) => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => return fault("local.toggle can only change true or false."),
            };
            put(state, &at, Value::Bool(!now))
        }
        Local::Inc { path, by, min, max } => {
            let (at, by, min, max) = {
                let scope = Scope::new(state, event, context);
                (
                    pointer(path, scope, fuel)?,
                    optional(by, scope, fuel)?.unwrap_or(1.),
                    optional(min, scope, fuel)?,
                    optional(max, scope, fuel)?,
                )
            };
            let now = as_number(get(state, &at).unwrap_or(&Value::Null))?;
            let mut next = now + by;
            if let Some(min) = min {
                next = next.max(min);
            }
            if let Some(max) = max {
                next = next.min(max);
            }
            put(state, &at, number(next)?)
        }
    }
}

/// RFC 6902 with add, remove, replace, move, copy and test. All or nothing.
///
/// The result never grows past [`MAX_STATE`], checked after every operation that adds, so a
/// few copies of the state into itself stop at once instead of doubling it many times.
pub fn patch(state: &Value, ops: &[Value]) -> Outcome<Value> {
    patch_owned(state.clone(), ops)
}

/// The same as [`patch`] on a copy that the caller already has.
///
/// Measuring the whole state after each operation would cost the state's size up to 64 times. So
/// `bound` follows from above how long the state can be: every added value counts in full with
/// its key, and nothing that leaves is subtracted. Only a bound past the limit measures again, so
/// the answer and the operation it names stay exact.
pub fn patch_owned(state: Value, ops: &[Value]) -> Outcome<Value> {
    let Some(mut bound) = measured(&state, MAX_STATE) else {
        return fault("The state is larger than 256 KiB.");
    };
    // A key grows to at most six bytes for each of its own, with two quotes, a colon and a comma.
    let place = |path: &str| path.len().saturating_mul(6).saturating_add(4);
    let cost = |value: &Value| measured(value, MAX_STATE).unwrap_or(usize::MAX);
    let mut next = state;
    for (i, op) in ops.iter().enumerate() {
        let Some(map) = op.as_object() else {
            return fault(format!("Patch operation {i} is not an object."));
        };
        let kind = map.get("op").and_then(Value::as_str).unwrap_or_default();
        let Some(path) = map.get("path").and_then(Value::as_str) else {
            return fault(format!("Patch operation {i} has no path."));
        };
        let value = || {
            map.get("value")
                .cloned()
                .ok_or_else(|| Fault(format!("Patch operation {i} has no value.")))
        };
        let from = || {
            map.get("from")
                .and_then(Value::as_str)
                .ok_or_else(|| Fault(format!("Patch operation {i} has no source.")))
        };
        let mut added = 0;
        match kind {
            "add" => {
                let value = value()?;
                added = cost(&value);
                insert(&mut next, path, value)?;
            }
            "replace" => {
                let value = value()?;
                added = cost(&value);
                replace(&mut next, path, value)?;
            }
            "remove" => {
                take(&mut next, path)?;
            }
            "test" => {
                let expected = value()?;
                if !get(&next, path).is_some_and(|found| equal(found, &expected)) {
                    return fault("The state changed while the flow ran.");
                }
            }
            "move" => {
                let moved = take(&mut next, from()?)?;
                insert(&mut next, path, moved)?;
            }
            "copy" => {
                let copied = get(&next, from()?)
                    .cloned()
                    .ok_or_else(|| Fault(format!("Patch operation {i} copies nothing.")))?;
                added = cost(&copied);
                insert(&mut next, path, copied)?;
            }
            _ => return fault(format!("Patch operation {i} is not supported.")),
        }
        // A move can land on a longer key, so it counts towards the bound and is not refused.
        bound = bound.saturating_add(added).saturating_add(place(path));
        if matches!(kind, "add" | "replace" | "copy") && bound > MAX_STATE {
            bound = match measured(&next, MAX_STATE) {
                Some(exact) => exact,
                None => {
                    return fault(format!(
                        "Patch operation {i} would grow the state beyond 256 KiB."
                    ));
                }
            };
        }
    }
    Ok(next)
}

pub fn size(state: &Value) -> usize {
    serde_json::to_vec(state).map_or(usize::MAX, |bytes| bytes.len())
}

/// True when the serialized value is longer than `limit`.
pub fn larger_than(value: &Value, limit: usize) -> bool {
    measured(value, limit).is_none()
}

/// The serialized length, or nothing when it is longer than `limit`. Writing stops at the limit,
/// so a huge value costs no more than the limit to measure.
fn measured(value: &Value, limit: usize) -> Option<usize> {
    struct Count {
        written: usize,
        limit: usize,
    }
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.written = self.written.saturating_add(bytes.len());
            if self.written > self.limit {
                return Err(std::io::Error::other("over the limit"));
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count { written: 0, limit };
    serde_json::to_writer(&mut count, value)
        .is_ok()
        .then_some(count.written)
}

/// One schema mismatch: a pointer into the value and a sentence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mismatch {
    pub pointer: String,
    pub message: String,
}

const MAX_MISMATCHES: usize = 32;

fn kind_of(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.as_f64().is_some_and(|f| f.fract() == 0.) => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn fits_type(expected: &str, value: &Value) -> bool {
    let actual = kind_of(value);
    expected == actual || (expected == "number" && actual == "integer")
}

fn label(schema: &Value, fallback: &str) -> String {
    schema
        .get("title")
        .and_then(Value::as_str)
        .map_or_else(|| fallback.to_owned(), str::to_owned)
}

/// The way from the root to a value, one frame for each level on the stack. Every edit checks the
/// whole state, and nearly every value fits, so the text of a pointer is written only for a
/// mismatch.
enum Way<'a> {
    Root,
    Key(&'a Way<'a>, &'a str),
    Index(&'a Way<'a>, usize),
}

impl Way<'_> {
    fn pointer(&self) -> String {
        match self {
            Self::Root => String::new(),
            Self::Key(up, key) => format!("{}/{}", up.pointer(), super::expr::escape(key)),
            Self::Index(up, index) => format!("{}/{index}", up.pointer()),
        }
    }
}

/// Checks a value against the schema subset of SURFACES.md.
pub fn check(schema: &Value, value: &Value) -> Vec<Mismatch> {
    let mut out = Vec::new();
    visit(schema, value, &Way::Root, &mut out);
    out
}

fn visit(schema: &Value, value: &Value, at: &Way<'_>, out: &mut Vec<Mismatch>) {
    if out.len() >= MAX_MISMATCHES {
        return;
    }
    let mut say = |message: String| {
        out.push(Mismatch {
            pointer: at.pointer(),
            message,
        })
    };
    /// The title of a schema for a sentence, read only when there is one to write.
    struct Name<'a>(&'a Value, bool);
    impl std::fmt::Display for Name<'_> {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            let fallback = if self.1 { "The state" } else { "This value" };
            f.write_str(&label(self.0, fallback))
        }
    }
    let name = Name(schema, matches!(at, Way::Root));
    match schema.get("type") {
        Some(Value::String(expected)) if !fits_type(expected, value) => {
            return say(format!("{name} must be {}.", article(expected)));
        }
        Some(Value::Array(types))
            if !types
                .iter()
                .filter_map(Value::as_str)
                .any(|t| fits_type(t, value)) =>
        {
            return say(format!("{name} has the wrong type."));
        }
        _ => {}
    }
    if let Some(Value::Array(options)) = schema.get("enum")
        && !options.iter().any(|o| equal(o, value))
    {
        return say(format!("{name} must be one of the listed choices."));
    }
    // A bound counts by its value, so 2.0 holds as 2 does, and a fraction is never ignored.
    let bound = |key: &str| schema.get(key).and_then(Value::as_f64);
    match value {
        Value::String(s) => {
            let len = s.chars().count() as f64;
            if let Some(min) = bound("minLength")
                && len < min
            {
                say(if min == 1. {
                    format!("{name} is required.")
                } else {
                    format!("{name} needs at least {min} characters.")
                });
            }
            if let Some(max) = bound("maxLength")
                && len > max
            {
                say(format!("{name} allows at most {max} characters."));
            }
        }
        Value::Number(n) => {
            let n = n.as_f64().unwrap_or_default();
            if let Some(min) = schema.get("minimum").and_then(Value::as_f64)
                && n < min
            {
                say(format!(
                    "{name} must be at least {}.",
                    text(&Value::from(min))
                ));
            }
            if let Some(max) = schema.get("maximum").and_then(Value::as_f64)
                && n > max
            {
                say(format!(
                    "{name} must be at most {}.",
                    text(&Value::from(max))
                ));
            }
        }
        Value::Array(items) => {
            let len = items.len() as f64;
            if let Some(max) = bound("maxItems")
                && len > max
            {
                say(format!("{name} allows at most {max} items."));
            }
            if let Some(min) = bound("minItems")
                && len < min
            {
                say(format!("{name} needs at least {min} items."));
            }
            if let Some(each) = schema.get("items") {
                for (i, item) in items.iter().enumerate() {
                    visit(each, item, &Way::Index(at, i), out);
                }
            }
        }
        Value::Object(members) => {
            let properties = schema.get("properties").and_then(Value::as_object);
            if let Some(Value::Array(required)) = schema.get("required") {
                for key in required.iter().filter_map(Value::as_str) {
                    if !members.contains_key(key) {
                        let field = properties
                            .and_then(|p| p.get(key))
                            .map_or_else(|| key.to_owned(), |s| label(s, key));
                        out.push(Mismatch {
                            pointer: Way::Key(at, key).pointer(),
                            message: format!("{field} is required."),
                        });
                    }
                }
            }
            let closed = schema.get("additionalProperties") == Some(&Value::Bool(false));
            for (key, member) in members {
                let inner = Way::Key(at, key);
                match properties.and_then(|p| p.get(key)) {
                    Some(each) => visit(each, member, &inner, out),
                    None if closed => out.push(Mismatch {
                        pointer: inner.pointer(),
                        message: format!("{key} is not part of the schema."),
                    }),
                    None => {}
                }
            }
        }
        _ => {}
    }
}

fn article(kind: &str) -> String {
    match kind {
        "integer" => "a whole number".into(),
        "array" => "a list".into(),
        "object" => "an object".into(),
        "boolean" => "true or false".into(),
        "null" => "empty".into(),
        other => format!("a {other}"),
    }
}

/// The value a new form field starts with.
pub fn default_of(schema: &Value) -> Value {
    if let Some(value) = schema.get("default") {
        return value.clone();
    }
    if let Some(Value::Array(options)) = schema.get("enum")
        && let Some(first) = options.first()
    {
        return first.clone();
    }
    match schema.get("type").and_then(Value::as_str) {
        Some("string") => Value::String(String::new()),
        Some("boolean") => Value::Bool(false),
        Some("number" | "integer") => schema
            .get("minimum")
            .cloned()
            .unwrap_or_else(|| Value::from(0)),
        Some("array") => Value::Array(Vec::new()),
        Some("object") => {
            let mut out = Map::new();
            if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
                for (key, each) in properties {
                    out.insert(key.clone(), default_of(each));
                }
            }
            Value::Object(out)
        }
        _ => Value::Null,
    }
}

/// Validates a schema of the subset. Returns the first problem with its pointer.
pub fn lint(schema: &Value, at: &str, depth: usize) -> Option<(String, String)> {
    const KEYS: &[&str] = &[
        "type",
        "title",
        "description",
        "default",
        "enum",
        "properties",
        "required",
        "additionalProperties",
        "items",
        "minItems",
        "maxItems",
        "minLength",
        "maxLength",
        "minimum",
        "maximum",
        "format",
    ];
    if depth > 16 {
        return Some((at.to_owned(), "The schema is nested too deeply.".into()));
    }
    let Some(map) = schema.as_object() else {
        return Some((at.to_owned(), "A schema must be an object.".into()));
    };
    if let Some(key) = map.keys().find(|k| !KEYS.contains(&k.as_str())) {
        return Some((
            format!("{at}/{}", super::expr::escape(key)),
            format!("{key} is not part of the schema subset."),
        ));
    }
    if let Some(Value::Array(required)) = map.get("required")
        && !required.iter().all(Value::is_string)
    {
        return Some((
            format!("{at}/required"),
            "required must list property names.".into(),
        ));
    }
    if let Some(Value::Object(properties)) = map.get("properties") {
        for (key, each) in properties {
            if let Some(problem) = lint(
                each,
                &format!("{at}/properties/{}", super::expr::escape(key)),
                depth + 1,
            ) {
                return Some(problem);
            }
        }
    }
    if let Some(each) = map.get("items") {
        return lint(each, &format!("{at}/items"), depth + 1);
    }
    None
}
