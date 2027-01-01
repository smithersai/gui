//! JSON pointers and the bounded expressions of a Surface.
//!
//! An expression is plain JSON. An object with exactly one key that starts with `$` is an operator.
//! Every other value stands for itself, and arrays and objects are evaluated member by member.
//! Evaluation is deterministic and spends fuel, so a large or looping bundle ends with a visible
//! error instead of a stalled window. Nothing here reads a clock, a file or the network.

use std::borrow::Cow;
use std::fmt;

use serde_json::{Map, Number, Value};

/// Fuel for one binding, one drawing of a view or one flow input.
pub const FUEL: u32 = 50_000;
const MAX_RANGE: usize = 4_096;
/// The longest text that `$concat` or `$join` builds.
const MAX_TEXT: usize = 64 * 1024;

/// A display-safe sentence about a bundle. It never holds private state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fault(pub String);

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

pub type Outcome<T> = Result<T, Fault>;

pub fn fault<T>(message: impl Into<String>) -> Outcome<T> {
    Err(Fault(message.into()))
}

pub struct Fuel(u32);

impl Default for Fuel {
    fn default() -> Self {
        Self(FUEL)
    }
}

impl Fuel {
    pub fn spend(&mut self, cost: usize) -> Outcome<()> {
        let cost = u32::try_from(cost).unwrap_or(u32::MAX);
        match self.0.checked_sub(cost) {
            Some(left) => {
                self.0 = left;
                Ok(())
            }
            None => {
                self.0 = 0;
                fault("This surface ran out of fuel. Simplify the expression or the data.")
            }
        }
    }
}

/// What an expression can read. Only the native page fills the context.
#[derive(Clone, Copy)]
pub struct Scope<'a> {
    pub state: &'a Value,
    pub event: &'a Value,
    pub context: &'a Value,
    pub item: Option<&'a Value>,
    pub index: Option<usize>,
    it: Option<&'a Value>,
    at: Option<usize>,
}

impl<'a> Scope<'a> {
    pub fn new(state: &'a Value, event: &'a Value, context: &'a Value) -> Self {
        Self {
            state,
            event,
            context,
            item: None,
            index: None,
            it: None,
            at: None,
        }
    }

    pub fn with_item<'b>(self, item: &'b Value, index: usize) -> Scope<'b>
    where
        'a: 'b,
    {
        Scope {
            item: Some(item),
            index: Some(index),
            ..self
        }
    }

    /// Inside a board, `$it` is the lane of the card that `$item` names.
    pub fn with_it<'b>(self, it: &'b Value, at: usize) -> Scope<'b>
    where
        'a: 'b,
    {
        Scope {
            it: Some(it),
            at: Some(at),
            ..self
        }
    }
}

/// RFC 6901 segments. The empty pointer names the whole document.
pub fn segments(pointer: &str) -> Outcome<Vec<String>> {
    if pointer.is_empty() {
        return Ok(Vec::new());
    }
    let Some(rest) = pointer.strip_prefix('/') else {
        return fault(format!("“{}” is not a JSON pointer.", short(pointer)));
    };
    Ok(rest
        .split('/')
        .map(|s| s.replace("~1", "/").replace("~0", "~"))
        .collect())
}

pub fn escape(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}

fn short(text: &str) -> String {
    let mut out: String = text.chars().take(48).collect();
    if out.len() < text.len() {
        out.push('…');
    }
    out
}

/// An array index, or the end of the array when `open` allows it.
fn index_of(segment: &str, len: usize, open: bool) -> Option<usize> {
    if open && segment == "-" {
        return Some(len);
    }
    if segment.is_empty()
        || (segment.len() > 1 && segment.starts_with('0'))
        || !segment.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let index: usize = segment.parse().ok()?;
    (index < len || (open && index == len)).then_some(index)
}

fn missing(segments: &[String]) -> Fault {
    let pointer: String = segments.iter().map(|s| format!("/{}", escape(s))).collect();
    Fault(format!("Nothing is at {}.", short(&pointer)))
}

pub fn get<'v>(root: &'v Value, pointer: &str) -> Option<&'v Value> {
    root.pointer(pointer)
}

fn resolve_mut<'v>(root: &'v mut Value, path: &[String]) -> Outcome<&'v mut Value> {
    let mut at = root;
    for (depth, segment) in path.iter().enumerate() {
        at = match at {
            Value::Object(map) => match map.get_mut(segment.as_str()) {
                Some(next) => next,
                None => return Err(missing(&path[..=depth])),
            },
            Value::Array(list) => {
                let len = list.len();
                match index_of(segment, len, false) {
                    Some(index) => &mut list[index],
                    None => return Err(missing(&path[..=depth])),
                }
            }
            _ => return Err(missing(&path[..=depth])),
        };
    }
    Ok(at)
}

/// Sets a member or replaces an element. `-` or the length appends to an array.
pub fn put(root: &mut Value, pointer: &str, value: Value) -> Outcome<()> {
    let path = segments(pointer)?;
    let Some((last, parents)) = path.split_last() else {
        *root = value;
        return Ok(());
    };
    match resolve_mut(root, parents)? {
        Value::Object(map) => {
            map.insert(last.clone(), value);
            Ok(())
        }
        Value::Array(list) => {
            let index = index_of(last, list.len(), true).ok_or_else(|| missing(&path))?;
            if index == list.len() {
                list.push(value);
            } else {
                list[index] = value;
            }
            Ok(())
        }
        _ => Err(missing(&path)),
    }
}

/// RFC 6902 `add`: inserts into an array and sets a member of an object.
pub fn insert(root: &mut Value, pointer: &str, value: Value) -> Outcome<()> {
    let path = segments(pointer)?;
    let Some((last, parents)) = path.split_last() else {
        *root = value;
        return Ok(());
    };
    match resolve_mut(root, parents)? {
        Value::Object(map) => {
            map.insert(last.clone(), value);
            Ok(())
        }
        Value::Array(list) => {
            let index = index_of(last, list.len(), true).ok_or_else(|| missing(&path))?;
            list.insert(index, value);
            Ok(())
        }
        _ => Err(missing(&path)),
    }
}

/// Replaces only what exists.
pub fn replace(root: &mut Value, pointer: &str, value: Value) -> Outcome<()> {
    let path = segments(pointer)?;
    *resolve_mut(root, &path)? = value;
    Ok(())
}

pub fn take(root: &mut Value, pointer: &str) -> Outcome<Value> {
    let path = segments(pointer)?;
    let Some((last, parents)) = path.split_last() else {
        return fault("The whole state cannot be removed.");
    };
    match resolve_mut(root, parents)? {
        Value::Object(map) => map.remove(last.as_str()).ok_or_else(|| missing(&path)),
        Value::Array(list) => {
            let index = index_of(last, list.len(), false).ok_or_else(|| missing(&path))?;
            Ok(list.remove(index))
        }
        _ => Err(missing(&path)),
    }
}

pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Numbers compare by value, so 1 and 1.0 are the same.
pub fn equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| equal(a, b))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(key, a)| y.get(key).is_some_and(|b| equal(a, b)))
        }
        _ => a == b,
    }
}

/// The words that a text element draws for a value.
pub fn text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0. && f.abs() < 9.0e15 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        Value::Array(items) => items.iter().map(text).collect::<Vec<_>>().join(", "),
        Value::Object(_) => value.to_string(),
    }
}

pub fn number(value: f64) -> Outcome<Value> {
    if !value.is_finite() {
        return fault("A calculation has no finite result.");
    }
    if value.fract() == 0. && value.abs() < 9.0e15 {
        return Ok(Value::from(value as i64));
    }
    Number::from_f64(value)
        .map(Value::Number)
        .ok_or_else(|| Fault("A calculation has no finite result.".into()))
}

pub fn as_number(value: &Value) -> Outcome<f64> {
    match value {
        Value::Number(n) => n
            .as_f64()
            .ok_or_else(|| Fault("A number is out of range.".into())),
        Value::Null => Ok(0.),
        _ => fault(format!("{} is not a number.", short(&text(value)))),
    }
}

/// A pointer from a string or from a list of segments.
pub fn pointer(expr: &Value, scope: Scope<'_>, fuel: &mut Fuel) -> Outcome<String> {
    let found = see(expr, scope, fuel)?;
    match &*found {
        Value::String(s) if s.is_empty() || s.starts_with('/') => Ok(s.clone()),
        Value::Array(parts) => Ok(parts
            .iter()
            .map(|p| format!("/{}", escape(&shown(p))))
            .collect()),
        other => fault(format!("{} is not a JSON pointer.", short(&text(other)))),
    }
}

/// The value of an expression, as a copy to keep. Use [`see`] to only look at it.
pub fn eval(expr: &Value, scope: Scope<'_>, fuel: &mut Fuel) -> Outcome<Value> {
    see(expr, scope, fuel).map(Cow::into_owned)
}

/// The value of an expression, borrowed from the state, the event, the context or the expression
/// itself wherever it stands there as it is. A view reads the same lists and texts many times in
/// one drawing, so a read costs its fuel but no copy. Pass the result on as `&*see(..)?`, because
/// `?` inside a plain `&` does not coerce to `&Value`.
pub fn see<'a>(expr: &'a Value, scope: Scope<'a>, fuel: &mut Fuel) -> Outcome<Cow<'a, Value>> {
    fuel.spend(1)?;
    match expr {
        Value::Array(items) => items
            .iter()
            .map(|e| eval(e, scope, fuel))
            .collect::<Outcome<Vec<_>>>()
            .map(|items| Cow::Owned(Value::Array(items))),
        Value::Object(map) => {
            if map.len() == 1
                && let Some((op, arg)) = map.iter().next()
                && op.starts_with('$')
            {
                return operator(op, arg, scope, fuel);
            }
            let mut out = Map::new();
            for (key, value) in map {
                // A key is copied for every evaluation, so it pays like text does.
                fuel.spend(key.len() / 64)?;
                out.insert(key.clone(), eval(value, scope, fuel)?);
            }
            Ok(Cow::Owned(Value::Object(out)))
        }
        Value::String(s) => {
            fuel.spend(s.len() / 64)?;
            Ok(Cow::Borrowed(expr))
        }
        other => Ok(Cow::Borrowed(other)),
    }
}

/// [`text`] without a copy when the value is text already.
pub fn shown(value: &Value) -> Cow<'_, str> {
    match value {
        Value::String(s) => Cow::Borrowed(s),
        other => Cow::Owned(text(other)),
    }
}

/// What copying a value costs: one per node and one per 64 bytes of text. Reads and literals pay
/// it even when they only borrow, so a bundle has the same budget wherever its values come from
/// and no expression can repeat a read into more than a few megabytes.
pub fn weight(value: &Value) -> usize {
    match value {
        Value::Array(_) | Value::Object(_) => {}
        Value::String(s) => return 1 + s.len() / 64,
        _ => return 1,
    }
    let mut total = 0usize;
    let mut stack = vec![value];
    while let Some(here) = stack.pop() {
        total = total.saturating_add(1);
        match here {
            Value::String(s) => total = total.saturating_add(s.len() / 64),
            Value::Array(items) => stack.extend(items),
            Value::Object(map) => {
                for (key, member) in map {
                    total = total.saturating_add(key.len() / 64);
                    stack.push(member);
                }
            }
            _ => {}
        }
        if total > FUEL as usize {
            break;
        }
    }
    total
}

fn read<'a>(
    root: Option<&'a Value>,
    name: &str,
    arg: &'a Value,
    scope: Scope<'a>,
    fuel: &mut Fuel,
) -> Outcome<Cow<'a, Value>> {
    let Some(root) = root else {
        return fault(format!("{name} is not available here."));
    };
    let at = match arg {
        Value::String(s) => Cow::Borrowed(s.as_str()),
        other => Cow::Owned(pointer(other, scope, fuel)?),
    };
    if !at.is_empty() && !at.starts_with('/') {
        return fault(format!("{name} needs a JSON pointer."));
    }
    let found = root.pointer(&at);
    fuel.spend(found.map_or(0, weight))?;
    Ok(found.map_or(Cow::Owned(Value::Null), Cow::Borrowed))
}

fn list(arg: &Value) -> Outcome<&Vec<Value>> {
    arg.as_array()
        .ok_or_else(|| Fault("An operator needs a list of operands.".into()))
}

type Pair<'a> = (Cow<'a, Value>, Cow<'a, Value>);

fn pair<'a>(arg: &'a Value, scope: Scope<'a>, fuel: &mut Fuel) -> Outcome<Pair<'a>> {
    match list(arg)?.as_slice() {
        [a, b] => Ok((see(a, scope, fuel)?, see(b, scope, fuel)?)),
        _ => fault("An operator needs exactly two operands."),
    }
}

fn numbers(arg: &Value, scope: Scope<'_>, fuel: &mut Fuel) -> Outcome<Vec<f64>> {
    if let Value::Array(items) = arg {
        let values = items
            .iter()
            .map(|e| see(e, scope, fuel))
            .collect::<Outcome<Vec<_>>>()?;
        return values.iter().map(|value| as_number(value)).collect();
    }
    let found = see(arg, scope, fuel)?;
    match &*found {
        Value::Array(items) => items.iter().map(as_number).collect(),
        single => Ok(vec![as_number(single)?]),
    }
}

struct Over<'a> {
    items: Cow<'a, [Value]>,
    options: &'a Map<String, Value>,
}

fn over<'a>(arg: &'a Value, scope: Scope<'a>, fuel: &mut Fuel) -> Outcome<Over<'a>> {
    let Some(options) = arg.as_object() else {
        return fault("A list operator needs an object with “in”.");
    };
    let source = options
        .get("in")
        .ok_or_else(|| Fault("A list operator needs “in”.".into()))?;
    let items = match see(source, scope, fuel)? {
        Cow::Borrowed(Value::Array(items)) => Cow::Borrowed(items.as_slice()),
        Cow::Owned(Value::Array(items)) => Cow::Owned(items),
        found if found.is_null() => Cow::Owned(Vec::new()),
        _ => return fault("“in” must be a list."),
    };
    fuel.spend(items.len())?;
    Ok(Over { items, options })
}

fn operator<'a>(
    op: &str,
    arg: &'a Value,
    scope: Scope<'a>,
    fuel: &mut Fuel,
) -> Outcome<Cow<'a, Value>> {
    match op {
        "$lit" => {
            fuel.spend(weight(arg))?;
            Ok(Cow::Borrowed(arg))
        }
        "$state" => read(Some(scope.state), op, arg, scope, fuel),
        "$event" => read(Some(scope.event), op, arg, scope, fuel),
        "$context" => read(Some(scope.context), op, arg, scope, fuel),
        "$item" => read(scope.item, op, arg, scope, fuel),
        "$it" => read(scope.it, op, arg, scope, fuel),
        "$if" => match list(arg)?.as_slice() {
            [test, then, otherwise] => {
                if truthy(&*see(test, scope, fuel)?) {
                    see(then, scope, fuel)
                } else {
                    see(otherwise, scope, fuel)
                }
            }
            _ => fault("$if needs a test, a result and an alternative."),
        },
        "$get" => {
            let (container, key) = pair(arg, scope, fuel)?;
            Ok(match container {
                Cow::Borrowed(container) => {
                    member(container, &key).map_or(Cow::Owned(Value::Null), Cow::Borrowed)
                }
                Cow::Owned(container) => {
                    Cow::Owned(member(&container, &key).cloned().unwrap_or(Value::Null))
                }
            })
        }
        "$default" => {
            let (value, fallback) = pair(arg, scope, fuel)?;
            Ok(if value.is_null() { fallback } else { value })
        }
        "$find" => {
            let Over { items, options } = over(arg, scope, fuel)?;
            let test = test_of(op, options)?;
            let mut found = None;
            for (at, item) in items.iter().enumerate() {
                if truthy(&*see(test, scope.with_it(item, at), fuel)?) {
                    found = Some(at);
                    break;
                }
            }
            Ok(match (found, items) {
                (None, _) => Cow::Owned(Value::Null),
                (Some(at), Cow::Borrowed(items)) => Cow::Borrowed(&items[at]),
                (Some(at), Cow::Owned(mut items)) => Cow::Owned(items.swap_remove(at)),
            })
        }
        _ => compute(op, arg, scope, fuel).map(Cow::Owned),
    }
}

/// The `where` of a list operator.
fn test_of<'a>(op: &str, options: &'a Map<String, Value>) -> Outcome<&'a Value> {
    options
        .get("where")
        .ok_or_else(|| Fault(format!("{op} needs “where”.")))
}

/// The operators whose result is always a new value.
fn compute(op: &str, arg: &Value, scope: Scope<'_>, fuel: &mut Fuel) -> Outcome<Value> {
    match op {
        "$index" => scope
            .index
            .map(|i| Value::from(i as u64))
            .ok_or_else(|| Fault("$index is only available inside a list.".into())),
        "$at" => scope
            .at
            .map(|i| Value::from(i as u64))
            .ok_or_else(|| Fault("$at is only available inside a list operator.".into())),
        "$not" => Ok(Value::Bool(!truthy(&*see(arg, scope, fuel)?))),
        "$and" => {
            for e in list(arg)? {
                if !truthy(&*see(e, scope, fuel)?) {
                    return Ok(Value::Bool(false));
                }
            }
            Ok(Value::Bool(true))
        }
        "$or" => {
            for e in list(arg)? {
                if truthy(&*see(e, scope, fuel)?) {
                    return Ok(Value::Bool(true));
                }
            }
            Ok(Value::Bool(false))
        }
        "$eq" | "$ne" => {
            let (a, b) = pair(arg, scope, fuel)?;
            Ok(Value::Bool(equal(&a, &b) == (op == "$eq")))
        }
        "$lt" | "$le" | "$gt" | "$ge" => {
            let (a, b) = pair(arg, scope, fuel)?;
            let (a, b) = (as_number(&a)?, as_number(&b)?);
            Ok(Value::Bool(match op {
                "$lt" => a < b,
                "$le" => a <= b,
                "$gt" => a > b,
                _ => a >= b,
            }))
        }
        "$add" => number(numbers(arg, scope, fuel)?.iter().sum()),
        "$mul" => number(numbers(arg, scope, fuel)?.iter().product()),
        "$min" | "$max" => {
            let all = numbers(arg, scope, fuel)?;
            let pick = if op == "$min" { f64::min } else { f64::max };
            match all.into_iter().reduce(pick) {
                Some(found) => number(found),
                None => Ok(Value::Null),
            }
        }
        "$sub" | "$div" | "$mod" => {
            let (a, b) = pair(arg, scope, fuel)?;
            let (a, b) = (as_number(&a)?, as_number(&b)?);
            if op != "$sub" && b == 0. {
                return fault("A surface divided by zero.");
            }
            number(match op {
                "$sub" => a - b,
                "$div" => a / b,
                _ => a.rem_euclid(b),
            })
        }
        "$floor" => number(as_number(&*see(arg, scope, fuel)?)?.floor()),
        "$len" => Ok(Value::from(match &*see(arg, scope, fuel)? {
            Value::Array(items) => items.len(),
            Value::Object(map) => map.len(),
            Value::String(s) => s.chars().count(),
            Value::Null => 0,
            _ => return fault("$len needs a list, an object or text."),
        } as u64)),
        "$concat" => {
            let mut out = String::new();
            for e in list(arg)? {
                let value = see(e, scope, fuel)?;
                let piece = shown(&value);
                if out.len().saturating_add(piece.len()) > MAX_TEXT {
                    return fault("Joined text is longer than 64 KiB.");
                }
                out.push_str(&piece);
            }
            fuel.spend(out.len() / 64)?;
            Ok(Value::String(out))
        }
        "$join" => {
            let Over { items, options } = over(arg, scope, fuel)?;
            let sep = match options.get("sep") {
                Some(sep) => text(&eval(sep, scope, fuel)?),
                None => ", ".into(),
            };
            // The separator repeats once per item, so the size is checked before each copy and the
            // result pays for every byte, however few bytes the expression itself has.
            let mut out = String::new();
            for (at, item) in items.iter().enumerate() {
                let piece = shown(item);
                let gap = if at == 0 { 0 } else { sep.len() };
                if out.len().saturating_add(gap).saturating_add(piece.len()) > MAX_TEXT {
                    return fault("Joined text is longer than 64 KiB.");
                }
                if at > 0 {
                    out.push_str(&sep);
                }
                out.push_str(&piece);
            }
            fuel.spend(out.len() / 64)?;
            Ok(Value::String(out))
        }
        "$has" => {
            let (container, key) = pair(arg, scope, fuel)?;
            Ok(Value::Bool(member(&container, &key).is_some()))
        }
        "$path" => {
            let mut out = String::new();
            for e in list(arg)? {
                out.push('/');
                out.push_str(&escape(&shown(&*see(e, scope, fuel)?)));
            }
            Ok(Value::String(out))
        }
        "$range" => {
            let count = as_number(&*see(arg, scope, fuel)?)?;
            if !(0. ..=MAX_RANGE as f64).contains(&count) {
                return fault("$range allows 0 to 4096 items.");
            }
            fuel.spend(count as usize)?;
            Ok(Value::Array((0..count as u64).map(Value::from).collect()))
        }
        "$slice" => {
            let Over { items, options } = over(arg, scope, fuel)?;
            let bound = |key: &str, fallback: usize, fuel: &mut Fuel| -> Outcome<usize> {
                match options.get(key) {
                    Some(e) => Ok(as_number(&eval(e, scope, fuel)?)?.max(0.) as usize),
                    None => Ok(fallback),
                }
            };
            let len = items.len();
            let from = bound("from", 0, fuel)?.min(len);
            let to = bound("to", len, fuel)?.clamp(from, len);
            Ok(Value::Array(items[from..to].to_vec()))
        }
        "$count" | "$any" | "$all" | "$filter" | "$indexOf" => {
            let Over { items, options } = over(arg, scope, fuel)?;
            let test = test_of(op, options)?;
            let mut count = 0u64;
            let mut kept = Vec::new();
            for (at, item) in items.iter().enumerate() {
                let hit = truthy(&*see(test, scope.with_it(item, at), fuel)?);
                if !hit {
                    if op == "$all" {
                        return Ok(Value::Bool(false));
                    }
                    continue;
                }
                match op {
                    "$any" => return Ok(Value::Bool(true)),
                    "$indexOf" => return Ok(Value::from(at as u64)),
                    "$filter" => kept.push(item.clone()),
                    _ => count += 1,
                }
            }
            Ok(match op {
                "$count" => Value::from(count),
                "$any" => Value::Bool(false),
                "$all" => Value::Bool(true),
                "$filter" => Value::Array(kept),
                _ => Value::from(-1),
            })
        }
        "$map" => {
            let Over { items, options } = over(arg, scope, fuel)?;
            let to = options
                .get("to")
                .ok_or_else(|| Fault("$map needs “to”.".into()))?;
            let mut out = Vec::with_capacity(items.len());
            for (at, item) in items.iter().enumerate() {
                out.push(eval(to, scope.with_it(item, at), fuel)?);
            }
            Ok(Value::Array(out))
        }
        "$sum" => {
            let Over { items, options } = over(arg, scope, fuel)?;
            let mut total = 0.;
            for (at, item) in items.iter().enumerate() {
                total += match options.get("of") {
                    Some(of) => as_number(&*see(of, scope.with_it(item, at), fuel)?)?,
                    None => as_number(item)?,
                };
            }
            number(total)
        }
        _ => fault(format!("{op} is not an operator of Surfaces version 1.")),
    }
}

fn member<'v>(container: &'v Value, key: &Value) -> Option<&'v Value> {
    match (container, key) {
        (Value::Object(map), key) => map.get(&*shown(key)),
        (Value::Array(items), Value::Number(n)) => {
            let i = n.as_f64()?;
            (i >= 0. && i.fract() == 0.).then(|| items.get(i as usize))?
        }
        _ => None,
    }
}

/// True when the operator names are known. Used by validation so a typo is reported at load.
pub fn known_operator(op: &str) -> bool {
    matches!(
        op,
        "$lit"
            | "$state"
            | "$event"
            | "$context"
            | "$item"
            | "$it"
            | "$index"
            | "$at"
            | "$not"
            | "$and"
            | "$or"
            | "$if"
            | "$eq"
            | "$ne"
            | "$lt"
            | "$le"
            | "$gt"
            | "$ge"
            | "$add"
            | "$mul"
            | "$min"
            | "$max"
            | "$sub"
            | "$div"
            | "$mod"
            | "$floor"
            | "$len"
            | "$concat"
            | "$join"
            | "$get"
            | "$has"
            | "$default"
            | "$path"
            | "$range"
            | "$slice"
            | "$count"
            | "$any"
            | "$all"
            | "$filter"
            | "$find"
            | "$indexOf"
            | "$map"
            | "$sum"
    )
}

/// Reports the first unknown operator inside an expression, with its pointer.
pub fn check(expr: &Value, at: &str) -> Option<(String, String)> {
    match expr {
        Value::Array(items) => items
            .iter()
            .enumerate()
            .find_map(|(i, e)| check(e, &format!("{at}/{i}"))),
        Value::Object(map) => {
            if map.len() == 1
                && let Some((op, arg)) = map.iter().next()
                && op.starts_with('$')
            {
                if !known_operator(op) {
                    return Some((
                        format!("{at}/{}", escape(op)),
                        format!("{op} is not an operator of Surfaces version 1."),
                    ));
                }
                if op == "$lit" {
                    return None;
                }
                return check(arg, &format!("{at}/{}", escape(op)));
            }
            map.iter()
                .find_map(|(k, v)| check(v, &format!("{at}/{}", escape(k))))
        }
        _ => None,
    }
}
