//! Compact index shared by changes and output logs. A row borrows the original verified text.
//! Only a row being painted needs colors, an accessible name or a string allocation.

const STRIDE: usize = 128;
// GPUI also measures the widest row on each layout. Keep even a generated single-line file
// cheap to measure. Continuations remain selectable as the same physical diff line.
const ROW_BYTES: usize = 768;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    File,
    Heading,
    Hunk,
    Added,
    Removed,
    Same,
    Marker,
}

impl Kind {
    fn read(line: &str, before: Self) -> Self {
        if line.starts_with("diff --git ") {
            Self::File
        } else if line.starts_with("@@") {
            Self::Hunk
        } else if matches!(before, Self::File | Self::Heading) {
            Self::Heading
        } else {
            match line.as_bytes().first() {
                Some(b'+') => Self::Added,
                Some(b'-') => Self::Removed,
                Some(b'\\') => Self::Marker,
                _ => Self::Same,
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Numbers {
    pub old: u32,
    pub new: u32,
}

impl Numbers {
    fn hunk(header: &str) -> Option<Self> {
        fn number(field: &str) -> Option<u32> {
            field.split(',').next()?.parse().ok()
        }
        let mut fields = header.strip_prefix("@@ -")?.split(' ');
        let old = number(fields.next()?)?;
        let new = number(fields.next()?.strip_prefix('+')?)?;
        (fields.next()? == "@@").then_some(Self { old, new })
    }

    fn advance(&mut self, kind: Kind) {
        let next = |n: u32| if n == 0 { 0 } else { n.saturating_add(1) };
        if matches!(kind, Kind::Removed | Kind::Same) {
            self.old = next(self.old);
        }
        if matches!(kind, Kind::Added | Kind::Same) {
            self.new = next(self.new);
        }
    }
}

pub(super) struct File {
    pub path: String,
    pub first: usize,
    pub code: usize,
    pub added: u32,
    pub removed: u32,
    pub widest: usize,
    width: usize,
}

fn path(header: &str) -> Option<&str> {
    // GitWorkspaces uses --no-renames and a/ b/ prefixes, even for mode-only changes.
    // A path can itself contain " b/". Check the two equal halves, including Git quotes.
    let both = header.strip_prefix("diff --git ").unwrap_or(header);
    let mid = both.len() / 2;
    if let Some(a) = both.get(..mid)
        && let Some(b) = both.get(mid..).and_then(|s| s.strip_prefix(' '))
    {
        fn trim(value: &str) -> &str {
            value
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(value)
        }
        if let Some(left) = trim(a).strip_prefix("a/")
            && trim(b).strip_prefix("b/") == Some(left)
        {
            return Some(left);
        }
    }
    None
}

/// Only counts can cross from the verified reader into speech. Bound the same
/// complete index as the web reader, never a partial file list or wrapped rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Totals {
    pub files: usize,
    pub added: u32,
    pub removed: u32,
}

impl Totals {
    fn of(files: &[File]) -> Option<Self> {
        if files.len() > 8192 || files.first()?.first != 0 {
            return None;
        }
        let (mut added, mut removed) = (0u32, 0u32);
        for file in files {
            added = added.checked_add(file.added)?;
            removed = removed.checked_add(file.removed)?;
        }
        (added.checked_add(removed)? <= 8 * 1024 * 1024).then_some(Self {
            files: files.len(),
            added,
            removed,
        })
    }
}

pub(super) struct Diff {
    pub digest: String,
    text: String,
    pub starts: Vec<u32>,
    pub kinds: Vec<Kind>,
    pub widest: usize,
    pub files: Vec<File>,
    pub totals: Option<Totals>,
    pub hunks: Vec<u32>,
    // (visual row, physical line) only for long lines. Both coordinates are zero-based.
    wraps: Vec<(u32, u32)>,
    // A source position every STRIDE rows and after each hunk. Avoid two extra u32s per row.
    anchors: Vec<(u32, Numbers)>,
}

impl Diff {
    pub fn new(digest: String, text: String) -> Self {
        Self::index(digest, text, false)
    }

    pub fn output(digest: String, text: String) -> Self {
        Self::index(digest, text, true)
    }

    /// The host permits a reference to line one of an empty source file. Keep the
    /// original zero bytes. A final newline in a nonempty file never adds another row.
    pub fn source(text: String) -> Self {
        let mut source = Self::output(String::new(), text);
        if source.starts.is_empty() {
            source.starts.push(0);
            source.kinds.push(Kind::Same);
        }
        source
    }

    fn index(digest: String, text: String, plain: bool) -> Self {
        let mut starts = Vec::new();
        let mut kinds = Vec::new();
        let mut files: Vec<File> = Vec::new();
        let mut recognized = !plain;
        let mut hunks = Vec::new();
        let mut wraps = Vec::new();
        let mut anchors = Vec::new();
        let mut kind = Kind::Same;
        let mut numbers = Numbers::default();
        let (mut offset, mut width, mut widest) = (0, 0, 0);
        for (logical, record) in text.split_inclusive('\n').enumerate() {
            let line = record.strip_suffix('\n').unwrap_or(record);
            let at = starts.len();
            if !plain {
                kind = Kind::read(line, kind);
                if kind == Kind::File {
                    numbers = Numbers::default();
                    let header = &line[..line.floor_char_boundary(16384)];
                    let name = path(header);
                    recognized &= header.len() == line.len() && name.is_some_and(|s| !s.is_empty());
                    // An unfamiliar header stays legible as-is, without claiming counts.
                    files.push(File {
                        path: name
                            .unwrap_or_else(|| header.strip_prefix("diff --git ").unwrap_or(header))
                            .to_owned(),
                        first: at,
                        code: at,
                        added: 0,
                        removed: 0,
                        widest: at,
                        width: 0,
                    });
                } else if kind == Kind::Hunk {
                    numbers = Numbers::hunk(line).unwrap_or_default();
                    hunks.push(at as u32);
                    // Keep mode changes and other metadata visible even in the source view.
                    if let Some(file) = files.last_mut()
                        && file.code == file.first
                        && at == file.first + 4
                        && line_at(&text, &starts, file.first + 1, offset).starts_with("index ")
                        && line_at(&text, &starts, file.first + 2, offset).starts_with("--- ")
                        && line_at(&text, &starts, file.first + 3, offset).starts_with("+++ ")
                    {
                        file.code = at;
                        file.width = 0;
                        file.widest = at;
                    }
                } else if let Some(file) = files.last_mut() {
                    match kind {
                        Kind::Added => file.added += 1,
                        Kind::Removed => file.removed += 1,
                        _ => {}
                    }
                }
            }

            let mut from = 0;
            loop {
                let row = starts.len();
                if from != 0 {
                    wraps.push((row as u32, logical as u32));
                }
                if !plain && (row.is_multiple_of(STRIDE) || matches!(kind, Kind::File | Kind::Hunk))
                {
                    anchors.push((row as u32, numbers));
                }
                starts.push((offset + from) as u32);
                kinds.push(kind);
                let end = line.floor_char_boundary(from + ROW_BYTES);
                let chars = line[from..end].chars().count();
                if let Some(file) = files.last_mut()
                    && chars > file.width
                {
                    file.width = chars;
                    file.widest = row;
                }
                if chars > width {
                    width = chars;
                    widest = row;
                }
                if end == line.len() {
                    break;
                }
                from = end;
            }
            numbers.advance(kind);
            offset += record.len();
        }
        Self {
            digest,
            text,
            starts,
            kinds,
            widest,
            totals: if recognized { Totals::of(&files) } else { None },
            files,
            hunks,
            wraps,
            anchors,
        }
    }

    pub fn len(&self) -> usize {
        self.starts.len()
    }

    /// The whole file as it came, without the visual wraps.
    pub fn text(&self) -> &str {
        &self.text
    }

    /// Search the original file so a match may cross a visual wrap. Return one stop
    /// per matching row, including a match that starts at its first byte.
    pub fn matching_rows(&self, query: &str) -> Vec<usize> {
        if query.is_empty() {
            return Vec::new();
        }
        let mut rows = Vec::new();
        for (byte, _) in self.text.match_indices(query) {
            let row = self
                .starts
                .partition_point(|start| *start as usize <= byte)
                .saturating_sub(1);
            if rows.last() != Some(&row) {
                rows.push(row);
            }
        }
        rows
    }

    pub fn piece(&self, row: usize) -> Option<&str> {
        self.starts.get(row)?;
        Some(line_at(&self.text, &self.starts, row, self.text.len()))
    }

    pub fn row_of(&self, logical: usize) -> Option<usize> {
        let before = self
            .wraps
            .partition_point(|&(_, line)| (line as usize) < logical);
        logical.checked_add(before).filter(|&row| row < self.len())
    }

    pub fn line(&self, logical: usize) -> Option<&str> {
        self.piece(self.row_of(logical)?)
    }

    pub fn logical(&self, row: usize) -> (usize, bool) {
        let before = self.wraps.partition_point(|&(r, _)| (r as usize) <= row);
        (
            row - before,
            before != 0 && self.wraps[before - 1].0 as usize == row,
        )
    }

    pub fn numbers(&self, row: usize) -> Numbers {
        let n = self.anchors.partition_point(|&(r, _)| (r as usize) <= row);
        if n == 0 || row >= self.len() {
            return Numbers::default();
        }
        let (start, mut numbers) = self.anchors[n - 1];
        for i in start as usize..row {
            if !self.logical(i + 1).1 {
                numbers.advance(self.kinds[i]);
            }
        }
        let kind = self.kinds[row];
        if !matches!(kind, Kind::Removed | Kind::Same) {
            numbers.old = 0;
        }
        if !matches!(kind, Kind::Added | Kind::Same) {
            numbers.new = 0;
        }
        numbers
    }

    pub fn range(&self, file: usize, exact: bool) -> std::ops::Range<usize> {
        let Some(entry) = self.files.get(file).filter(|_| !exact) else {
            return 0..self.len();
        };
        entry.code..self.files.get(file + 1).map_or(self.len(), |f| f.first)
    }
}

fn line_at<'a>(text: &'a str, starts: &[u32], i: usize, end: usize) -> &'a str {
    let end = starts.get(i + 1).map_or(end, |o| *o as usize);
    text[starts[i] as usize..end].trim_end_matches('\n')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totals_exclude_raw_headers_continuations_and_partial_or_excessive_counts() {
        let patch = |text: &str| Diff::new(String::new(), text.to_owned());
        for raw in [
            "",
            "+not a patch",
            "diff --git a/one b/two\n",
            "preamble\ndiff --git a/x b/x\n",
            "diff --git a/x b/x\ndiff --git unknown\n",
        ] {
            assert!(patch(raw).totals.is_none());
        }
        let mut d = patch(&format!(
            "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+{}\n",
            "🧭".repeat(2048)
        ));
        assert_eq!(
            d.totals,
            Some(Totals {
                files: 1,
                added: 1,
                removed: 1
            })
        );
        d.files[0].added = 8 * 1024 * 1024;
        assert!(Totals::of(&d.files).is_none());
        d.files[0].removed = u32::MAX;
        assert!(Totals::of(&d.files).is_none());
    }

    #[test]
    fn sources_keep_offsets_through_hunks_markers_and_header_like_sql() {
        let text = "diff --git a/dir b/q.sql b/dir b/q.sql\nindex 1..2\n--- a/dir b/q.sql\n+++ b/dir b/q.sql\n@@ -5,2 +11,2 @@\n--- sql\n\\ No newline at end of file\n+++ sql\n same\n@@ -40 +47 @@ fn\n-x\n+y\n";
        let d = Diff::new("a".into(), text.into());
        assert_eq!(d.files[0].path, "dir b/q.sql");
        assert_eq!((d.files[0].added, d.files[0].removed), (2, 2));
        assert_eq!(d.range(0, false), 4..12);
        assert_eq!(d.range(0, true), 0..12);
        assert_eq!(d.numbers(5), Numbers { old: 5, new: 0 });
        assert_eq!(d.numbers(7), Numbers { old: 0, new: 11 });
        assert_eq!(d.numbers(8), Numbers { old: 6, new: 12 });
        assert_eq!(d.numbers(10).old, 40);
        assert_eq!(d.numbers(11).new, 47);
    }

    #[test]
    fn never_skip_mode_or_empty_file_changes() {
        let text = "diff --git a/q b/q\nold mode 100644\nnew mode 100755\ndiff --git a/r b/r\nnew file mode 100644\nindex a..b\n";
        let d = Diff::new("a".into(), text.into());
        assert_eq!(d.range(0, false), 0..3);
        assert_eq!(d.range(1, false), 3..6);
        assert_eq!(d.range(400, false), 0..6);
        assert_eq!(d.numbers(1), Numbers::default());
    }

    #[test]
    fn generated_unicode_lines_have_bounded_rows_and_exact_citations() {
        let long = "+🦀".repeat(40_000);
        let text = format!("@@ -0,0 +3,2 @@\n{long}\n+last\n");
        let d = Diff::new("d".into(), text.clone());
        assert!(d.len() > STRIDE);
        for i in 1..d.len() - 1 {
            assert!(d.piece(i).unwrap().len() <= ROW_BYTES);
            assert_eq!(d.logical(i), (1, i > 1));
            assert_eq!(d.numbers(i).new, 3);
        }
        assert_eq!(d.numbers(d.len() - 1).new, 4);
        assert_eq!(d.line(2), Some("+last"));
        assert_eq!(d.line(usize::MAX), None);
        assert_eq!(
            (0..d.len())
                .map(|i| d.piece(i).unwrap())
                .collect::<String>(),
            text.replace('\n', "")
        );
    }

    #[test]
    fn output_does_not_interpret_patch_commands() {
        let d = Diff::output(
            "d".into(),
            "diff --git a/x b/x\n@@ -1 +5 @@\n+test\n".into(),
        );
        assert!(d.hunks.is_empty() && d.files.is_empty() && d.anchors.is_empty());
        assert!(d.kinds.iter().all(|k| *k == Kind::Same));
    }

    #[test]
    fn hundred_thousand_line_seek_finds_the_source_without_per_line_strings() {
        let text = format!("@@ -1 +1 @@\n{}", " x\n".repeat(100_000));
        let d = Diff::new("d".into(), text);
        assert_eq!(
            d.numbers(100_000),
            Numbers {
                old: 100_000,
                new: 100_000
            }
        );
        assert!(d.anchors.len() <= 2 + 100_000 / STRIDE);
        assert!(d.wraps.is_empty());
    }
}
