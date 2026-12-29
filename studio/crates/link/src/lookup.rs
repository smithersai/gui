//! Checks the rows that answer a [`Lookup`]. An answer is used whole or not at all.

use sha2::{Digest, Sha256};
use studio_model::{Found, Lookup, MAX_FOUND_PATHS, MAX_SOURCE_BYTES, MAX_TEXT_BYTES, is_path};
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
    }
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
