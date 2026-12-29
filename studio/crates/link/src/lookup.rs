//! Checks the rows that answer a [`Lookup`]. An answer is used whole or not at all.

use std::collections::BTreeSet;

use sha2::{Digest, Sha256};
use studio_model::{
    AppBlock, AppView, Found, Lookup, MAX_APP_BLOCKS, MAX_APP_TEXT_BYTES, MAX_APP_TITLE_BYTES,
    MAX_APPS, MAX_FOUND_PATHS, MAX_SOURCE_BYTES, MAX_TEXT_BYTES, is_path,
};
use studio_wire::{Json, JsonObject, Row};

use crate::hex;

/// Reads the answer to `asked`. `None` means that it breaks the contract in some way.
pub(crate) fn read(asked: &Lookup, rows: Vec<Row>, next: Option<&str>) -> Option<Found> {
    match asked {
        Lookup::Files { .. } => {
            if rows.len() > MAX_FOUND_PATHS || next.is_some_and(|next| next != "more") {
                return None;
            }
            let paths = rows.into_iter().map(|mut row| {
                let path = path(&mut row, "file")?;
                row.row.is_empty().then_some(path)
            });
            Some(Found::Files {
                paths: paths.collect::<Option<_>>()?,
                more: next.is_some(),
            })
        }
        Lookup::Text { path: wanted, .. } => {
            let [mut row] = <[Row; 1]>::try_from(rows).ok()?;
            let path = path(&mut row, "source")?;
            let text = text(&mut row.row, "text")?;
            let whole = next.is_none() && row.row.is_empty() && path == *wanted;
            let fits = text.len() <= MAX_SOURCE_BYTES && !text.contains('\0');
            (whole && fits).then_some(Found::Text { path, text })
        }
        Lookup::Request { task, revision } => {
            if next.is_some() {
                return None;
            }
            let text = if rows.is_empty() {
                None
            } else {
                let [row] = <[Row; 1]>::try_from(rows).ok()?;
                Some(request(row, task, *revision)?)
            };
            Some(Found::Request {
                task: task.clone(),
                revision: *revision,
                text,
            })
        }
        Lookup::Apps => {
            let [mut row] = <[Row; 1]>::try_from(rows).ok()?;
            let named = row.table == "views" && row.id == "local" && row.rev == 1;
            let views = list(&mut row.row, "views", MAX_APPS)?;
            let views: Vec<AppView> = views.into_iter().map(app).collect::<Option<_>>()?;
            let ids: BTreeSet<&str> = views.iter().map(|view| view.id.as_str()).collect();
            let whole = next.is_none() && row.row.is_empty() && ids.len() == views.len();
            (named && whole).then_some(Found::Apps { views })
        }
    }
}

/// Reads one installed view, which has no other fields than these.
fn app(view: Json) -> Option<AppView> {
    let Json::Object(mut fields) = view else {
        return None;
    };
    let id = text(&mut fields, "id")?;
    let title = text(&mut fields, "title")?;
    let blocks = list(&mut fields, "blocks", MAX_APP_BLOCKS)?;
    let blocks = blocks.into_iter().map(block).collect::<Option<_>>()?;
    let valid = fields.is_empty() && is_app_id(&id) && is_shown(&title, MAX_APP_TITLE_BYTES);
    valid.then_some(AppView { id, title, blocks })
}

/// Reads one block. Only a text has a field besides its kind.
fn block(block: Json) -> Option<AppBlock> {
    let Json::Object(mut fields) = block else {
        return None;
    };
    let read = match text(&mut fields, "kind")?.as_str() {
        "text" => {
            let text = text(&mut fields, "text")?;
            is_shown(&text, MAX_APP_TEXT_BYTES).then_some(AppBlock::Text { text })?
        }
        "request" => AppBlock::Request,
        "branch" => AppBlock::Branch,
        "runs" => AppBlock::Runs,
        "proofs" => AppBlock::Proofs,
        "changes" => AppBlock::Changes,
        "activity" => AppBlock::Activity,
        "evidence" => AppBlock::Evidence,
        _ => return None,
    };
    fields.is_empty().then_some(read)
}

/// Whether this matches `^[a-z][a-z0-9-]{1,39}/[a-z][a-z0-9-]{0,39}$`.
fn is_app_id(id: &str) -> bool {
    let is_name = |name: &str, shortest: usize| {
        (shortest..=40).contains(&name.len())
            && name.starts_with(|c: char| c.is_ascii_lowercase())
            && name
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    };
    id.split_once('/')
        .is_some_and(|(owner, name)| is_name(owner, 2) && is_name(name, 1))
}

/// Whether the text fits, holds more than spaces, and has no control or direction characters.
fn is_shown(text: &str, limit: usize) -> bool {
    let is_unsafe = |c: char| {
        c.is_control()
            || matches!(c, '\u{61c}' | '\u{200e}'..='\u{200f}')
            || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    text.len() <= limit && text.chars().any(|c| c != ' ') && !text.chars().any(is_unsafe)
}

/// Takes the text out of the row of one request, which names its task and its revision twice.
fn request(mut row: Row, task: &str, revision: u64) -> Option<String> {
    let named = row.table == "request" && row.id == task && row.rev == revision;
    let stated = row.row.remove("revision")?.as_u64() == Some(revision);
    let text = text(&mut row.row, "text")?;
    // The host trims as JavaScript does, which removes a byte order mark and keeps U+0085.
    let is_blank = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    let fits = text.len() <= MAX_TEXT_BYTES && !text.chars().all(is_blank);
    (named && stated && fits && row.row.is_empty()).then_some(text)
}

/// Takes the path out of a row, which must be named after it.
fn path(row: &mut Row, table: &str) -> Option<String> {
    let path = text(&mut row.row, "path").filter(|path| is_path(path))?;
    let named = row.id == hex(Sha256::digest(path.as_bytes()).iter());
    (named && row.table == table && row.rev == 1).then_some(path)
}

fn text(fields: &mut JsonObject, name: &str) -> Option<String> {
    match fields.remove(name) {
        Some(Json::String(text)) => Some(text),
        _ => None,
    }
}

/// Takes a list that holds at least one item and at most `limit`.
fn list(fields: &mut JsonObject, name: &str, limit: usize) -> Option<Vec<Json>> {
    match fields.remove(name) {
        Some(Json::Array(items)) if (1..=limit).contains(&items.len()) => Some(items),
        _ => None,
    }
}
