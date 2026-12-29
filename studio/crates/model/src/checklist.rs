//! Checklists that a repository commits as `*.flow.md` files. Both clients follow
//! `protocol/CHECKLIST.md` and pass the cases in `protocol/checklist-v1.json`.
//!
//! [`parse`] reads a whole file or refuses it. [`draft`] builds the plain text that a person can add
//! to a request. Nothing here runs, sends or approves anything, and nothing here changes a draft.

use std::fmt;
use std::ops::RangeInclusive;

use crate::is_path;

const SUFFIX: &str = ".flow.md";
const MAX_FILE_BYTES: usize = 16 * 1024;
const MAX_TITLE_BYTES: usize = 100;
const MAX_STEPS: usize = 32;
const MAX_STEP_BYTES: usize = 240;

/// Characters besides controls that show nothing or reorder the text around them. These are the
/// ones that Unicode lets a program ignore, line separators, annotations and the empty Braille cell.
const HIDDEN: [RangeInclusive<char>; 18] = [
    '\u{ad}'..='\u{ad}',
    '\u{34f}'..='\u{34f}',
    '\u{61c}'..='\u{61c}',
    '\u{115f}'..='\u{1160}',
    '\u{17b4}'..='\u{17b5}',
    '\u{180b}'..='\u{180f}',
    '\u{200b}'..='\u{200f}',
    '\u{2028}'..='\u{202e}',
    '\u{2060}'..='\u{206f}',
    '\u{2800}'..='\u{2800}',
    '\u{3164}'..='\u{3164}',
    '\u{fe00}'..='\u{fe0f}',
    '\u{feff}'..='\u{feff}',
    '\u{ffa0}'..='\u{ffa0}',
    '\u{fff0}'..='\u{fffc}',
    '\u{1bca0}'..='\u{1bca3}',
    '\u{1d173}'..='\u{1d17a}',
    '\u{e0000}'..='\u{e0fff}',
];

/// A checklist that was read completely. Show every text literally, and select nothing at first.
/// The debug output shows the number of steps and never their text.
#[derive(Clone, PartialEq, Eq)]
pub struct Checklist {
    pub title: String,
    /// 1 to 32 steps in the order of the file.
    pub steps: Vec<String>,
}

impl fmt::Debug for Checklist {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Checklist")
            .field("steps", &self.steps.len())
            .finish_non_exhaustive()
    }
}

/// Reads a committed file. `None` means that it is not a checklist, and no part of it is returned.
///
/// ```
/// use studio_model::checklist::{draft, parse};
///
/// let text = "# Improve checkout\n\n- [ ] Test cancel\n- [ ] Review the diff\n";
/// let list = parse("docs/checkout.flow.md", text).unwrap();
/// assert_eq!(draft(&list, &[true, false]).unwrap(), "Improve checkout\n- Test cancel");
/// assert_eq!(draft(&list, &[false, false]), None);
/// ```
#[must_use]
pub fn parse(path: &str, text: &str) -> Option<Checklist> {
    let stem = path.strip_suffix(SUFFIX)?;
    let named = !stem.is_empty() && !stem.ends_with('/');
    if !named || !is_path(path) || path.chars().any(is_hidden) || text.len() > MAX_FILE_BYTES {
        return None;
    }
    let mut title = None;
    let mut steps = Vec::new();
    for line in text.lines() {
        // This comes before any trimming, because Rust and JavaScript trim different controls.
        if line.chars().any(is_hidden) {
            return None;
        }
        if line.trim().is_empty() {
            continue;
        }
        if title.is_none() {
            title = Some(line.strip_prefix("# ")?.trim().to_owned());
        } else {
            steps.push(line.strip_prefix("- [ ] ")?.trim().to_owned());
        }
    }
    let list = Checklist {
        title: title?,
        steps,
    };
    is_valid(&list).then_some(list)
}

/// The title and the selected steps as plain text. This is both the preview and what gets added.
///
/// `None` means that nothing is selected, that `selected` belongs to another list, or that the list
/// breaks a rule of [`parse`].
#[must_use]
pub fn draft(list: &Checklist, selected: &[bool]) -> Option<String> {
    if selected.len() != list.steps.len() || !selected.contains(&true) || !is_valid(list) {
        return None;
    }
    let mut text = list.title.clone();
    for (step, &chosen) in list.steps.iter().zip(selected) {
        if chosen {
            text.push_str("\n- ");
            text.push_str(step);
        }
    }
    Some(text)
}

fn is_valid(Checklist { title, steps }: &Checklist) -> bool {
    // A Markdown page leaves out the number signs that end a title.
    let last = title.rsplit(' ').next().unwrap_or_default();
    is_text(title, MAX_TITLE_BYTES)
        && !is_number_signs(last)
        && (1..=MAX_STEPS).contains(&steps.len())
        && steps.iter().all(|step| is_text(step, MAX_STEP_BYTES))
}

/// Whether this is one line that a person sees completely in the file, the preview and the request.
fn is_text(text: &str, limit: usize) -> bool {
    !text.is_empty()
        && text.len() <= limit
        && text.trim() == text
        && !text.chars().any(is_hidden)
        && !has_marker(text)
        && !has_markup(text)
        && !has_reference(text)
}

fn is_hidden(c: char) -> bool {
    c.is_control() || HIDDEN.iter().any(|range| range.contains(&c))
}

fn is_number_signs(word: &str) -> bool {
    !word.is_empty() && word.bytes().all(|byte| byte == b'#')
}

/// Whether another list, quote, title or task marker follows the first one.
fn has_marker(text: &str) -> bool {
    let first = text.split(' ').next().unwrap_or_default();
    let boxes = ["[ ]", "[x]", "[X]"];
    matches!(first, "-" | "*" | "+" | ">")
        || is_number_signs(first)
        || boxes.into_iter().any(|mark| text.starts_with(mark))
}

/// Whether the text holds a link or a tag. A Markdown page would hide a part of either.
fn has_markup(text: &str) -> bool {
    let opens = |c: char| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?');
    let is_tag = |tail: &str| tail.starts_with(opens);
    text.contains("](") || text.split('<').skip(1).any(is_tag)
}

/// Whether the text holds the start or the end of a source reference. `host/src/context.ts` narrows
/// a request to its references, so only a person may add one.
fn has_reference(text: &str) -> bool {
    let is_digit = |byte: &u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    let is_commit = |tail: &str| tail.bytes().take(40).filter(is_digit).count() == 40;
    text.contains("[Source") || text.split('@').skip(1).any(is_commit)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    const VECTORS: &str = include_str!("../../../protocol/checklist-v1.json");
    const EXAMPLE: &str = include_str!("../../../examples/checkout.flow.md");
    const PATH: &str = "docs/release.flow.md";
    /// What damages a file, separated by bars. The first piece is empty.
    const PIECES: &str = "|a| |\n|\r|\t|#|-|[|]|x|(|<|@|# |- [ ] |[Source |\u{202e}|\u{200b}|🧵";

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Vectors {
        version: u32,
        limits: Limits,
        paths: Cases,
        texts: Cases,
        lines: Lines,
        hidden: Vec<[String; 2]>,
        files: Vec<File>,
        drafts: Vec<Draft>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Limits {
        path: usize,
        file: usize,
        title: usize,
        steps: usize,
        step: usize,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Cases {
        accepted: Vec<String>,
        rejected: Vec<String>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Lines {
        blank: Vec<String>,
        rejected: Vec<String>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct File {
        name: String,
        text: String,
        list: Option<Listed>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Draft {
        name: String,
        list: Listed,
        selected: Vec<bool>,
        text: Option<String>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Listed {
        title: String,
        steps: Vec<String>,
    }

    fn vectors() -> Vectors {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn made(Listed { title, steps }: Listed) -> Checklist {
        Checklist { title, steps }
    }

    fn file<T: AsRef<str>>(title: &str, steps: &[T]) -> String {
        let mut text = format!("# {title}\n");
        for step in steps {
            text.push_str("- [ ] ");
            text.push_str(step.as_ref());
            text.push('\n');
        }
        text
    }

    #[track_caller]
    fn read(text: &str) -> Checklist {
        parse(PATH, text).unwrap_or_else(|| panic!("refused {text:?}"))
    }

    #[track_caller]
    fn refuse(text: &str) {
        assert!(parse(PATH, text).is_none(), "accepted {text:?}");
    }

    fn letter(hex: &str) -> char {
        let value = u32::from_str_radix(hex, 16).unwrap();
        char::from_u32(value).unwrap()
    }

    /// Numbers that are the same in every run.
    fn random() -> impl FnMut(usize) -> usize {
        let mut state = 0x9e37_79b9_u32;
        move |limit| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as usize % limit
        }
    }

    fn pick<'a>(next: &mut impl FnMut(usize) -> usize, from: &'a [String]) -> &'a str {
        &from[next(from.len())]
    }

    #[test]
    fn shared_cases_have_the_listed_result() {
        let v = vectors();
        assert_eq!(v.version, 1);
        for path in &v.paths.accepted {
            assert!(parse(path, EXAMPLE).is_some(), "{path:?}");
        }
        for path in &v.paths.rejected {
            assert!(parse(path, EXAMPLE).is_none(), "{path:?}");
        }
        for case in v.files {
            let expected = case.list.map(made);
            assert!(parse(PATH, &case.text) == expected, "{}", case.name);
        }
        for case in v.drafts {
            let text = draft(&made(case.list), &case.selected);
            assert_eq!(text, case.text, "{}", case.name);
        }
    }

    #[test]
    fn the_example_becomes_plain_text() {
        let list = read(EXAMPLE);
        assert_eq!(format!("{list:?}"), "Checklist { steps: 4, .. }");
        let text = draft(&list, &[true, false, false, true]).unwrap();
        assert_eq!(text, "Improve checkout\n- Test cancel\n- Review the diff");
    }

    #[test]
    fn a_text_has_the_same_result_as_a_title_and_as_a_step() {
        let v = vectors();
        for text in &v.texts.accepted {
            let list = read(&file(text, &["Test", text.as_str()]));
            assert_eq!(list.title, text.trim());
            assert_eq!(list.steps, ["Test", text.trim()]);
        }
        for text in &v.texts.rejected {
            refuse(&file(text, &["Test"]));
            refuse(&file("Release", &["Test", text.as_str()]));
        }
    }

    #[test]
    fn a_stray_line_refuses_the_file_at_every_place() {
        let v = vectors();
        let good = ["# Release", "- [ ] Test", "- [ ] Tag it"];
        let expected = read(&good.join("\n"));
        for at in 0..=good.len() {
            for ending in ["\n", "\r\n"] {
                let with = |line: &str| {
                    let mut lines = good.to_vec();
                    lines.insert(at, line);
                    lines.join(ending)
                };
                for line in &v.lines.blank {
                    assert!(read(&with(line)) == expected, "{line:?} at {at}");
                }
                for line in &v.lines.rejected {
                    refuse(&with(line));
                }
            }
        }
    }

    #[test]
    fn every_character_is_kept_exactly_or_refuses_the_file() {
        let hidden = vectors().hidden;
        let ranges: Vec<_> = hidden
            .iter()
            .map(|[from, to]| letter(from)..=letter(to))
            .collect();
        let is_listed = |c: &char| ranges.iter().any(|range| range.contains(c));
        let (refused, kept): (Vec<_>, Vec<_>) = ('\0'..=char::MAX).partition(is_listed);

        // 59 characters of four bytes and two letters stay below the limit of a step.
        for part in kept.chunks(59 * 32) {
            let steps: Vec<String> = part
                .chunks(59)
                .map(|part| format!("a{}b", part.iter().collect::<String>()))
                .collect();
            assert_eq!(read(&file("Release", &steps)).steps, steps);
        }
        for c in refused {
            let text = format!("a{c}b");
            refuse(&file(&text, &["Test"]));
            refuse(&file("Release", &[text]));
        }
    }

    #[test]
    fn limits_count_utf8_bytes_and_hold_at_both_edges() {
        let limits = vectors().limits;
        let title = "é".repeat(limits.title / 2);
        assert_eq!(read(&file(&format!(" {title} "), &["Test"])).title, title);
        refuse(&file(&format!("{title}a"), &["Test"]));

        let step = "é".repeat(limits.step / 2);
        let list = read(&file("Release", &[format!(" {step} ")]));
        assert_eq!(list.steps, [step.as_str()]);
        refuse(&file("Release", &[format!("{step}a")]));

        read(&file("Release", &vec!["Test"; limits.steps]));
        refuse(&file("Release", &vec!["Test"; limits.steps + 1]));

        let small = file("Größe", &["Test"]);
        let full = small.clone() + &"\n".repeat(limits.file - small.len());
        assert!(read(&full) == read(&small));
        refuse(&(full + "\n"));
        refuse(&"\n".repeat(limits.file));
        refuse(&"- [ ] Test\n".repeat(1 << 16));

        let path = "é".repeat((limits.path - SUFFIX.len()) / 2) + SUFFIX;
        assert_eq!(path.len(), limits.path);
        assert!(parse(&path, EXAMPLE).is_some());
        assert!(parse(&format!("a{path}"), EXAMPLE).is_none());
    }

    #[test]
    fn a_built_file_is_accepted_exactly_when_every_part_is() {
        let v = vectors();
        let mut next = random();
        let mut accepted = 0;
        for round in 0..4_000 {
            let mut lines = Vec::new();
            let mut texts = Vec::new();
            let mut good = true;
            let most = if next(10) == 0 { 40 } else { 6 };
            let count = next(most);
            for place in 0..=count {
                if next(4) == 0 {
                    lines.push(pick(&mut next, &v.lines.blank).to_owned());
                }
                let mark = if place == 0 { "# " } else { "- [ ] " };
                let (line, fits) = match next(40) {
                    0 => (pick(&mut next, &v.lines.rejected).to_owned(), false),
                    1 => {
                        let text = pick(&mut next, &v.texts.rejected);
                        (format!("{mark}{text}"), false)
                    }
                    _ => {
                        let text = pick(&mut next, &v.texts.accepted);
                        texts.push(text.trim());
                        (format!("{mark}{text}"), true)
                    }
                };
                good &= fits;
                lines.push(line);
            }
            let ending = if next(2) == 0 { "\n" } else { "\r\n" };
            let text = lines.join(ending);

            let list = parse(PATH, &text);
            let expected = good && (1..=32).contains(&count);
            assert_eq!(list.is_some(), expected, "round {round}: {text:?}");
            let Some(list) = list else { continue };
            accepted += 1;
            assert_eq!(list.title, texts[0]);
            assert_eq!(list.steps, texts[1..]);

            let selected: Vec<bool> = list.steps.iter().map(|_| next(2) == 0).collect();
            let mut shown = vec![list.title.clone()];
            for (step, chosen) in list.steps.iter().zip(&selected) {
                if *chosen {
                    shown.push(format!("- {step}"));
                }
            }
            let expected = (shown.len() > 1).then(|| shown.join("\n"));
            assert_eq!(draft(&list, &selected), expected);
        }
        assert!((1_000..3_600).contains(&accepted), "{accepted}");
    }

    #[test]
    fn a_damaged_file_is_refused_or_read_completely() {
        let pieces: Vec<&str> = PIECES.split('|').collect();
        let mut next = random();
        let mut accepted = 0;
        for _ in 0..20_000 {
            let mut damaged: Vec<char> = EXAMPLE.chars().collect();
            for _ in 0..=next(4) {
                let at = next(damaged.len() + 1);
                let end = damaged.len().min(at + next(3));
                let piece = pieces[next(pieces.len())];
                drop(damaged.splice(at..end, piece.chars()));
            }
            let text: String = damaged.iter().collect();
            let Some(list) = parse(PATH, &text) else {
                continue;
            };
            accepted += 1;

            // Each visible line is one part of the list, so nothing was dropped or joined.
            let mut lines = text.lines().filter(|line| !line.trim().is_empty());
            let title = lines.next().and_then(|line| line.strip_prefix("# "));
            assert_eq!(title.map(str::trim), Some(list.title.as_str()));
            let steps: Vec<&str> = lines
                .map(|line| line.strip_prefix("- [ ] ").unwrap().trim())
                .collect();
            assert_eq!(list.steps, steps);
            assert!(read(&file(&list.title, &list.steps)) == list);
        }
        assert!(accepted > 1_000, "{accepted}");
    }
}
