//! Deliberately narrow edits, shared between the preview and final pass.
//! Never treat a standalone "no" or "sorry" as a command to delete a word.
fn bare(token: &str) -> &str {
    token.trim_matches(|c: char| matches!(c, ',' | '.' | '!' | '?' | '—' | '–'))
}

fn alternatives(old: &str, new: &str) -> bool {
    const SETS: &[&[&str]] = &[
        &[
            "monday",
            "tuesday",
            "wednesday",
            "thursday",
            "friday",
            "saturday",
            "sunday",
            "today",
            "tomorrow",
            "yesterday",
        ],
        &[
            "january",
            "february",
            "march",
            "april",
            "may",
            "june",
            "july",
            "august",
            "september",
            "october",
            "november",
            "december",
        ],
        &[
            "red", "orange", "yellow", "green", "blue", "purple", "pink", "black", "white",
            "brown", "grey", "gray",
        ],
        &[
            "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
            "eleven", "twelve",
        ],
    ];
    old != new
        && SETS
            .iter()
            .any(|group| group.contains(&old) && group.contains(&new))
}

fn repair(out: &[&str], rest: &[&str]) -> Option<(usize, usize)> {
    let old = *out.last()?;
    if !old.ends_with([',', '—', '–', '.']) {
        return None;
    }
    let word = |n| {
        rest.get(n)
            .map(|v: &&str| bare(v).to_ascii_lowercase())
            .unwrap_or_default()
    };
    let cue = word(0);
    let skip = match cue.as_str() {
        "actually" if word(1) == "make" && word(2) == "that" => 3,
        "i" if word(1) == "mean" => 2,
        "no" if word(1) == "wait" => 2,
        "no" if rest[0].ends_with(',') => 1,
        "sorry" | "actually" if !old.ends_with('.') => 1,
        _ => return None,
    };
    // "There were three. No one came." is two sentences, not a repair.
    // Across a full stop, require a specific cue and a matching category.
    let from = bare(old).to_ascii_lowercase();
    if alternatives(&from, &word(skip)) {
        return Some((1, skip));
    }
    // Repeated frames like "to Alice, sorry, to Bob" or "I live in …".
    for n in (1..=3).rev() {
        if out.len() <= n || rest.len() <= skip + n {
            continue;
        }
        let frame = &out[out.len() - n - 1..out.len() - 1];
        if !frame
            .iter()
            .zip(&rest[skip..])
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
        {
            continue;
        }
        let preposition = frame[n - 1].to_ascii_lowercase();
        let replacement = rest[skip + n];
        let name = |s: &str| {
            bare(s).starts_with(char::is_uppercase) && bare(s).chars().all(char::is_alphabetic)
        };
        let named = !old.ends_with('.')
            && matches!(preposition.as_str(), "to" | "for" | "in" | "from" | "with")
            && name(old)
            && name(replacement)
            && matches!(cue.as_str(), "sorry" | "i" | "no");
        if named || alternatives(&from, &word(skip + n)) {
            return Some((1, skip + n));
        }
    }
    None
}

pub fn polish(input: &str, language: &str) -> String {
    let input = input.trim();
    let words: Vec<_> = input.split_whitespace().collect();
    if words.len() < 2
        || input.contains([
            '\n', '\t', '@', '/', '\\', '_', '"', '\u{201c}', '\u{201d}', '\u{0060}', '=', '{', '}',
        ])
        || words
            .iter()
            .any(|w| w.starts_with('-') || w.contains("://"))
        || !input
            .chars()
            .last()
            .is_some_and(|c| c.is_alphanumeric() || ".?!".contains(c))
    {
        return input.into();
    }
    let english = language
        .split(['-', '_'])
        .next()
        .is_some_and(|l| l.eq_ignore_ascii_case("en"))
        || (language == "auto"
            && words.iter().any(|w| {
                matches!(
                    bare(w).to_ascii_lowercase().as_str(),
                    "the"
                        | "and"
                        | "please"
                        | "i"
                        | "you"
                        | "we"
                        | "let's"
                        | "to"
                        | "this"
                        | "for"
                        | "what"
                        | "can"
                        | "is"
                        | "that"
                        | "my"
                        | "it"
                        | "does"
                        | "it's"
                )
            }));
    if !english {
        return input.into();
    }
    let mut out: Vec<&str> = Vec::with_capacity(words.len());
    let mut i = 0;
    while i < words.len() {
        let word = words[i];
        if matches!(
            bare(word).to_ascii_lowercase().as_str(),
            "um" | "uh" | "erm"
        ) && !out.last().is_some_and(|w| {
            matches!(
                bare(w).to_ascii_lowercase().as_str(),
                "say" | "word" | "type" | "spell" | "write" | "called" | "literally"
            )
        }) && (i == 0 || word.ends_with(',') || !word.ends_with(['.', '?', '!']))
        {
            if let Some(prev) = out.last_mut() {
                *prev = prev.trim_end_matches(',');
            }
            i += 1;
            continue;
        }
        if let Some((remove, skip)) = repair(&out, &words[i..]) {
            out.truncate(out.len() - remove);
            i += skip;
            continue;
        }
        out.push(word);
        i += 1;
    }
    if out.is_empty() {
        return input.into();
    }
    let mut text = out.join(" ");
    let start = bare(out[0]).to_ascii_lowercase();
    if let Some(first) = text.get_mut(..1) {
        if !out[0].chars().skip(1).any(char::is_uppercase) {
            first.make_ascii_uppercase();
        }
    }
    if out.len() > 1 && !text.ends_with(['.', '?', '!']) {
        let question = matches!(
            start.as_str(),
            "what" | "where" | "when" | "why" | "who" | "how" | "which"
        ) || (matches!(
            start.as_str(),
            "can"
                | "would"
                | "could"
                | "will"
                | "should"
                | "do"
                | "does"
                | "did"
                | "are"
                | "is"
                | "have"
                | "has"
        ) && matches!(
            bare(out[1]).to_ascii_lowercase().as_str(),
            "i" | "you" | "we" | "she" | "they" | "there" | "it" | "he" | "this" | "that"
        ));
        text.push(if question { '?' } else { '.' });
    }
    text
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_hesitations_without_rewriting_intent() {
        for (input, expected) in [
            (
                "Um, we need to check the microphone",
                "We need to check the microphone.",
            ),
            (
                "I was, um, going to send you the notes, uh, after lunch.",
                "I was going to send you the notes after lunch.",
            ),
            ("can you uh check this", "Can you check this?"),
            (
                "Send the report to Alice, sorry, to Bob before lunch.",
                "Send the report to Bob before lunch.",
            ),
            (
                "Book it for Tuesday, no, Wednesday morning.",
                "Book it for Wednesday morning.",
            ),
            ("Let's meet at three, no, at four.", "Let's meet at four."),
            ("Make it blue, I mean green.", "Make it green."),
            (
                "Move it to Friday. Actually, make that Monday.",
                "Move it to Monday.",
            ),
            (
                "Book it for Tuesday. No, Wednesday morning.",
                "Book it for Wednesday morning.",
            ),
            ("Meet at three. No, at four.", "Meet at four."),
            (
                "Send the deck Tuesday, no wait, Thursday morning.",
                "Send the deck Thursday morning.",
            ),
            (
                "Hi Sam, can we meet at two, actually, four tomorrow?",
                "Hi Sam, can we meet at four tomorrow?",
            ),
            (
                "Pick up, um, six bagels on the way home.",
                "Pick up six bagels on the way home.",
            ),
            (
                "Move it to Friday, actually, make that Monday.",
                "Move it to Monday.",
            ),
            (
                "I live in Delhi, sorry, I live in Mumbai.",
                "I live in Mumbai.",
            ),
        ] {
            assert_eq!(polish(input, "en"), expected, "{input}");
        }
    }

    #[test]
    fn protects_ordinary_no_literal_speech_and_non_english() {
        for input in [
            "I am sorry that we missed it.",
            "We have no time.",
            "There were three. No one came.",
            "Meet Thursday, no Friday meeting.",
            "Talk to Alice. Sorry, to Bob it was clear.",
            "No, I do not want that.",
            "I really, really like that.",
            "I like blue, not green.",
            "Use 3.5, no, 3.6.",
            "Don't ship. Scratch that.",
            "Say um twice.",
            "hello@example.com",
            "git checkout -b quill",
            "No.",
            "Quill",
            "Um",
            "I have no, sorry, no excuses.",
            "Meet at three, no,",
            "First line\nSecond line",
            "Call 911, no, 112.",
        ] {
            assert_eq!(polish(input, "en"), input, "{input}");
        }
        assert_eq!(polish("um dia no campo", "pt"), "um dia no campo");
        assert_eq!(polish("um dia no campo", "auto"), "um dia no campo");
        assert_eq!(polish("uh", "en"), "uh");
        assert_eq!(polish("", "en"), "");
    }
}
