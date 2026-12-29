//! Spoken questions about the work on screen, and spoken requests for a view. Both clients follow
//! `protocol/SPOKEN.md` and pass the cases in `protocol/spoken-v1.json`.
//!
//! [`parse`] reads one complete final utterance. Nothing here listens, speaks, sends or changes
//! anything.

const MAX_CHARS: usize = 64;

/// What a person asked to hear or see. No intent changes work, a draft or a setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    /// Read the current state aloud.
    Status,
    /// Show what waits for the person.
    Attention,
    /// Say how much changed. The answer is counts only, never a path, source or a worker's words.
    Recap,
    Changes,
    Evidence,
    Files,
    /// Return to the previous view.
    Back,
}

/// Pass the whole text as it was heard. Do not trim it, split it or remove the name first. `None`
/// means that the text is ordinary dictation.
///
/// ```
/// use studio_model::spoken::{Intent, parse};
///
/// assert_eq!(parse("Smithers, what needs me?"), Some(Intent::Attention));
/// assert_eq!(parse("Smithers, what changed?"), Some(Intent::Recap));
/// assert_eq!(parse("Smithers, create a branch"), None);
/// assert_eq!(parse("Smithers, show changes and approve"), None);
/// ```
#[must_use]
pub fn parse(text: &str) -> Option<Intent> {
    let is_long = text.chars().nth(MAX_CHARS).is_some();
    if is_long || !text.chars().all(is_allowed) {
        return None;
    }
    let line = text.replace('\u{2019}', "'").to_ascii_lowercase();
    let words: Vec<&str> = line.split(' ').filter(|w| !w.is_empty()).collect();
    let line = words.join(" ");
    let said = line
        .strip_prefix("smithers, ")
        .or_else(|| line.strip_prefix("smithers "))?;
    match said.strip_suffix(['.', '?', '!']).unwrap_or(said) {
        "what's the status" | "what is the status" => Some(Intent::Status),
        "read status" | "read the status" => Some(Intent::Status),
        "what needs me" | "what needs my attention" => Some(Intent::Attention),
        "what's waiting for me" | "what is waiting for me" => Some(Intent::Attention),
        "what changed" | "what's changed" | "how much changed" => Some(Intent::Recap),
        "summarize the changes" | "summarize changes" => Some(Intent::Recap),
        "go back" => Some(Intent::Back),
        other => view(other),
    }
}

/// A verb, an optional article and the name of a view.
fn view(said: &str) -> Option<Intent> {
    let name = ["show me ", "show ", "open "]
        .into_iter()
        .find_map(|verb| said.strip_prefix(verb))?;
    match name.strip_prefix("the ").unwrap_or(name) {
        "changes" | "diff" => Some(Intent::Changes),
        "evidence" => Some(Intent::Evidence),
        "files" => Some(Intent::Files),
        _ => None,
    }
}

/// Every character of a request. Line breaks, hidden characters and lookalike letters are not here.
fn is_allowed(c: char) -> bool {
    c.is_ascii_alphabetic() || matches!(c, ' ' | ',' | '.' | '?' | '!' | '\'' | '\u{2019}')
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::iter::repeat_n;
    use std::ops::Range;

    use serde::Deserialize;

    use super::*;

    const VECTORS: &str = include_str!("../../../protocol/spoken-v1.json");
    const ROUNDS: usize = 20_000;
    /// What damages a line, separated by bars. The first two pieces are empty.
    const PIECES: &str = "|| |,|.|?|'|\u{2019}|K|\u{212a}|the |me |not |\n|\t|\u{a0}|\u{200b}";

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Vectors {
        version: u32,
        limit: usize,
        phrases: BTreeMap<String, Vec<String>>,
        accepted: Vec<Case>,
        characters: Vec<Place>,
        rejected: BTreeMap<String, Vec<String>>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Case {
        text: String,
        intent: String,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Place {
        before: String,
        after: String,
        allowed: String,
    }

    fn vectors() -> Vectors {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn named(intent: &str) -> Intent {
        match intent {
            "status" => Intent::Status,
            "attention" => Intent::Attention,
            "recap" => Intent::Recap,
            "changes" => Intent::Changes,
            "evidence" => Intent::Evidence,
            "files" => Intent::Files,
            "back" => Intent::Back,
            other => panic!("unknown intent {other:?}"),
        }
    }

    fn listed(v: &Vectors) -> BTreeMap<&str, Intent> {
        let mut phrases = BTreeMap::new();
        for (intent, said) in &v.phrases {
            for phrase in said {
                let earlier = phrases.insert(phrase.as_str(), named(intent));
                assert_eq!(earlier, None, "{phrase:?} is listed twice");
            }
        }
        phrases
    }

    fn words_of<'a>(phrases: &BTreeMap<&'a str, Intent>) -> Vec<&'a str> {
        let mut words = Vec::new();
        for phrase in phrases.keys() {
            words.extend(phrase.split(' '));
        }
        words.sort_unstable();
        words.dedup();
        words
    }

    #[track_caller]
    fn check(text: &str, expected: Option<Intent>) {
        assert_eq!(parse(text), expected, "{text:?}");
    }

    /// The phrase with `word` in place of the words in `range`.
    fn edited(said: &[&str], range: Range<usize>, word: Option<&str>) -> String {
        let mut words = said[..range.start].to_vec();
        words.extend(word);
        words.extend_from_slice(&said[range.end..]);
        words.join(" ")
    }

    /// The meaning by another route. It compares whole words with the shared phrases.
    fn expected(text: &str, phrases: &BTreeMap<&str, Intent>) -> Option<Intent> {
        if text.chars().count() > MAX_CHARS {
            return None;
        }
        let text = text.replace('\u{2019}', "'").to_ascii_lowercase();
        let mut words = text.split(' ').filter(|w| !w.is_empty());
        if !matches!(words.next(), Some("smithers" | "smithers,")) {
            return None;
        }
        let said = words.collect::<Vec<_>>().join(" ");
        phrases.iter().find_map(|(phrase, intent)| {
            let mark = said.strip_prefix(*phrase)?;
            ["", ".", "?", "!"].contains(&mark).then_some(*intent)
        })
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

    #[test]
    fn shared_cases_have_the_listed_meaning() {
        let v = vectors();
        assert_eq!(v.version, 1);
        assert_eq!(v.limit, MAX_CHARS);
        assert_eq!(v.phrases.len(), 7);
        for case in &v.accepted {
            check(&case.text, Some(named(&case.intent)));
        }
        for (reason, lines) in &v.rejected {
            for line in lines {
                assert_eq!(parse(line), None, "{reason}: {line:?}");
            }
        }
    }

    #[test]
    fn every_phrase_is_a_request_in_every_listed_form() {
        let v = vectors();
        for (phrase, intent) in listed(&v) {
            for comma in ["", ","] {
                for mark in ["", ".", "?", "!"] {
                    for gap in [" ", "   "] {
                        for apostrophe in ["'", "\u{2019}"] {
                            let text = format!("Smithers{comma} {phrase}{mark}");
                            let text = text.replace(' ', gap).replace('\'', apostrophe);
                            check(&text, Some(intent));
                            check(&text.to_ascii_uppercase(), Some(intent));
                            check(&text.to_ascii_lowercase(), Some(intent));
                            for more in [",", " ?", "!!"] {
                                check(&format!("{text}{more}"), None);
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn no_other_line_of_up_to_four_of_these_words_is_a_request() {
        let v = vectors();
        let phrases = listed(&v);
        let words = words_of(&phrases);
        let mut lines = vec![String::new()];
        for _ in 0..4 {
            let mut longer = Vec::new();
            for line in &lines {
                for word in &words {
                    longer.push(format!("{line} {word}"));
                }
            }
            for line in &longer {
                let meaning = phrases.get(line.trim_start()).copied();
                check(&format!("Smithers,{line}"), meaning);
            }
            lines = longer;
        }
    }

    #[test]
    fn a_phrase_with_one_other_word_is_another_phrase_or_dictation() {
        let v = vectors();
        let phrases = listed(&v);
        let mut words = words_of(&phrases);
        words.extend(["not", "don't", "and", "please", "approve"]);
        words.extend(["my", "all", "stop", "branch", "Smithers,"]);
        for phrase in phrases.keys() {
            let said: Vec<&str> = phrase.split(' ').collect();
            for at in 0..=said.len() {
                let end = said.len().min(at + 1);
                let mut lines = vec![edited(&said, at..end, None)];
                for &word in &words {
                    lines.push(edited(&said, at..at, Some(word)));
                    lines.push(edited(&said, at..end, Some(word)));
                }
                for line in lines {
                    let meaning = phrases.get(line.as_str()).copied();
                    check(&format!("Smithers, {line}"), meaning);
                }
            }
        }
    }

    #[test]
    fn two_requests_in_one_line_are_dictation() {
        let v = vectors();
        let phrases = listed(&v);
        for first in phrases.keys() {
            for second in phrases.keys() {
                for join in [" ", " and ", ", ", ". ", "? ", "? Smithers, "] {
                    check(&format!("Smithers, {first}{join}{second}"), None);
                }
            }
        }
    }

    #[test]
    fn each_character_is_allowed_only_where_the_format_names_it() {
        let v = vectors();
        let wide = ('\u{10000}'..=char::MAX).step_by(101);
        for c in ('\0'..='\u{ffff}').chain(wide) {
            for place in &v.characters {
                let text = format!("{}{c}{}", place.before, place.after);
                let is_request = parse(&text).is_some();
                assert_eq!(is_request, place.allowed.contains(c), "{text:?}");
            }
        }
    }

    #[test]
    fn the_limit_counts_characters_and_holds_at_both_edges() {
        let v = vectors();
        for (phrase, intent) in listed(&v) {
            // A curly apostrophe has three bytes and counts once.
            let text = format!("Smithers, {}?", phrase.replace('\'', "\u{2019}"));
            let spaces = " ".repeat(v.limit - text.chars().count());
            let before = format!("{spaces}{text}");
            let inside = text.replacen(' ', &format!("{spaces} "), 1);
            let after = format!("{text}{spaces}");
            for full in [before, inside, after] {
                assert_eq!(full.chars().count(), v.limit);
                check(&full, Some(intent));
                check(&format!("{full} "), None);
            }
        }
        let long = format!("Smithers, go back{}", " ".repeat(1 << 20));
        assert_eq!(parse(&long), None);
    }

    #[test]
    fn a_damaged_line_keeps_an_exact_meaning_or_is_dictation() {
        let v = vectors();
        let phrases = listed(&v);
        let said: Vec<&str> = phrases.keys().copied().collect();
        let pieces: Vec<&str> = PIECES.split('|').collect();
        let mut next = random();
        let mut accepted = 0;
        for _ in 0..ROUNDS {
            let comma = ["", ","][next(2)];
            let phrase = said[next(said.len())];
            let mark = ["", ".", "?", "!"][next(4)];
            let mut line = Vec::new();
            for c in format!("Smithers{comma} {phrase}{mark}").chars() {
                line.push([c, c.to_ascii_uppercase()][next(2)]);
                if c == ' ' {
                    line.extend(repeat_n(c, next(3)));
                }
            }
            for _ in 0..next(4) {
                let at = next(line.len() + 1);
                let end = line.len().min(at + next(3));
                let piece = pieces[next(pieces.len())];
                drop(line.splice(at..end, piece.chars()));
            }
            let text: String = line.iter().collect();
            let meaning = expected(&text, &phrases);
            check(&text, meaning);
            accepted += usize::from(meaning.is_some());
        }
        // About a quarter of the lines are not damaged at all.
        let usual = ROUNDS / 5..ROUNDS * 3 / 5;
        assert!(usual.contains(&accepted), "{accepted}");
    }
}
