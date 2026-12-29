use super::{
    statements::{cue, space, split},
    units,
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use unicode_segmentation::UnicodeSegmentation;

// The host provides a small dictionary only for words whose NFKC case
// folding changes the original. Do not marshal an array per word over Wasm.
#[derive(Deserialize, Default)]
pub(super) struct Input {
    text: String,
    #[serde(default)]
    folded: HashMap<String, String>,
}

fn visit(input: &Input, mut receive: impl FnMut(&str, usize) -> bool) {
    let runs = re!(
        r"[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]+|[[\pL\pN]--[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]]+"
    );
    let asian = re!(r"^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]");
    let mut offset = 0;
    let mut previous = 0;
    for run in runs.find_iter(&input.text) {
        offset += units(&input.text[previous..run.start()]);
        previous = run.start();
        let word = run.as_str();
        if asian.is_match(word) {
            let mut pairs = super::bigrams(word).peekable();
            if pairs.peek().is_none() && !receive(word, offset) {
                return;
            }
            let mut at = offset;
            for (pair, step) in pairs {
                if !receive(pair, at) {
                    return;
                }
                at += step;
            }
        } else if !receive(input.folded.get(word).map_or(word, String::as_str), offset) {
            return;
        }
    }
}

pub(super) fn query(input: Input) -> Vec<String> {
    const STOP: &str = "the a of an is do to at as for and with it in on by this that from please continue 好的 继续 按照 之前 我们 这个 那个 请你";
    let mut terms = Vec::new();
    visit(&input, |term, _| {
        if !STOP.split(' ').any(|s| s == term) && !terms.iter().any(|s| s == term) {
            terms.push(term.to_owned());
        }
        terms.len() < 96
    });
    terms
}

fn cost(text: &str) -> u64 {
    text.chars()
        .map(|c| match c {
            '"' | '\\' | '\u{8}' | '\t' | '\n' | '\u{c}' | '\r' => 2,
            '\0'..='\u{1f}' => 6,
            _ => c.len_utf16() as u64,
        })
        .sum()
}

#[derive(Deserialize)]
pub(super) struct Source {
    body: Input,
    terms: Vec<String>,
    #[serde(default)]
    label: Input,
    user: bool,
    whole: bool,
}

pub(super) fn measure(source: Source) -> Result<Value> {
    let text = &source.body.text;
    let terms = source.terms.into_iter().collect::<HashSet<_>>();
    let mut matched = HashSet::new();
    let mut anchor = None;
    if !terms.is_empty() {
        for (runs, body) in [(&source.body, true), (&source.label, false)] {
            visit(runs, |term, offset| {
                if let Some(found) = terms.get(term) {
                    matched.insert(found);
                    if body {
                        anchor.get_or_insert(offset);
                    }
                }
                matched.len() < terms.len()
            });
        }
    }
    let fallback = if source.user {
        split(text)
            .filter_map(|s| cue(s.text).map(|(_, i)| s.start + units(&s.text[..i])))
            .last()
    } else {
        None
    };
    let anchor = anchor
        .or(fallback)
        .unwrap_or_else(|| units(&text[..text.len() - text.trim_start_matches(space).len()]));
    let size = cost(text);
    let mut minimum = size;
    let mut hit = 0;
    if !source.whole {
        let mut cursor = 0;
        let (index, g) = text
            .grapheme_indices(true)
            .find(|(_, segment)| {
                cursor += units(segment);
                cursor > anchor
            })
            .context("missing excerpt anchor")?;
        hit = index;
        minimum = cost(g) + u64::from(index > 0) + u64::from(index + g.len() < text.len());
    }
    Ok(
        json!({"size":size,"minimum":minimum,"anchor":hit,"matches":matched.len(),"cue":fallback.is_some()}),
    )
}

#[derive(Deserialize)]
pub(super) struct Window {
    pub(super) text: String,
    pub(super) budget: u64,
    pub(super) anchor: usize,
}

// Scan from the front to avoid quadratic backward grapheme searches in
// regional-indicator runs. Refund one ellipsis when the edge is reached.
fn extend_left(text: &str, start: &mut usize, budget: u64) -> u64 {
    if *start == 0 {
        return 0;
    }
    let prefix = &text[..*start];
    let mut length = cost(prefix);
    if length - 1 <= budget {
        *start = 0;
        return length - 1;
    }
    for (i, g) in prefix.grapheme_indices(true) {
        if length <= budget {
            *start = i;
            return length;
        }
        length -= cost(g);
    }
    0
}

pub(super) fn cut(input: Window) -> Result<Value> {
    let Window {
        text,
        budget,
        anchor,
    } = input;
    let mut segments = text.grapheme_indices(true);
    let (mut start, hit) = segments
        .find(|(i, _)| *i == anchor)
        .context("invalid excerpt anchor")?;
    let mut end = start + hit.len();
    let minimum = cost(hit) + u64::from(start > 0) + u64::from(end < text.len());
    ensure!(budget >= minimum, "invalid excerpt budget");
    let mut left = budget - minimum;
    left -= extend_left(&text, &mut start, left / 3);
    for (i, g) in segments {
        let extra = cost(g) - u64::from(i + g.len() == text.len());
        if extra > left {
            break;
        }
        left -= extra;
        end += g.len();
    }
    left -= extend_left(&text, &mut start, left);
    let mut excerpt = String::new();
    if start > 0 {
        excerpt.push('…');
    }
    excerpt.push_str(&text[start..end]);
    if end < text.len() {
        excerpt.push('…');
    }
    Ok(json!({"text":excerpt,"cost":budget-left}))
}
