//! Checks the rows that answer a [`Lookup`]. An answer is used whole or not at all.

use sha2::{Digest, Sha256};
use studio_model::{Found, Lookup, MAX_FOUND_PATHS, MAX_SOURCE_BYTES, is_path};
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
    }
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
