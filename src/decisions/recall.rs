//! Stateless processing of authorized excerpts. The host retains identities,
//! locale-specific normalization and model callbacks.
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

macro_rules! re {
    ($pattern:literal) => {{
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new($pattern).expect("static recall pattern")
        });
        &*RE
    }};
}

mod concepts;
mod digest;
mod memory;
mod passage;
mod selection;
mod statements;

// A few bytes of source can expand into a span, normalization, index key
// and full change record. Bound cardinality separately from wire bytes.
const MAX_DOCUMENTS: usize = 16_384;
const MAX_STATEMENTS: usize = 32_768;

fn limit(max: usize, kind: &str) -> Value {
    json!({"limit": format!("Recall exceeds {max} {kind}")})
}

fn batch_limit(documents: usize, statements: usize) -> Option<Value> {
    if documents > MAX_DOCUMENTS {
        Some(limit(MAX_DOCUMENTS, "documents per batch"))
    } else if statements > MAX_STATEMENTS {
        Some(limit(MAX_STATEMENTS, "statements per batch"))
    } else {
        None
    }
}

fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

// Adjacent scalar pairs plus the UTF-16 distance to the next pair.
fn bigrams(word: &str) -> impl Iterator<Item = (&str, usize)> {
    word.char_indices()
        .zip(word.char_indices().skip(1))
        .map(|((i, c), (j, next))| (&word[i..j + next.len_utf8()], c.len_utf16()))
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    let text = || arg["text"].as_str().context("missing recall text");
    match op {
        "correction" => Ok(digest::correction(text()?).into()),
        "statements" => Ok(statements::spans(serde_json::from_value(arg)?)),
        "digest" | "changes" | "last" => digest::resolve(op, serde_json::from_value(arg)?),
        "select" => {
            let (rows, total, required, remaining) = serde_json::from_value(arg)?;
            Ok(selection::rank(rows, total, required, remaining))
        }
        "expand" => {
            let (text, reserved, remaining, request) = serde_json::from_value(arg)?;
            selection::expand(text, reserved, remaining, request)
        }
        "query" => Ok(json!(passage::query(serde_json::from_value(arg)?))),
        "measure" => passage::measure(serde_json::from_value(arg)?),
        "passage" => passage::cut(serde_json::from_value(arg)?),
        "terms" => Ok(memory::vector(serde_json::from_value(arg)?)),
        "score" => memory::score(serde_json::from_value(arg)?),
        "review" => Ok(memory::review(text()?).into()),
        "skip" => Ok(memory::skip(text()?).into()),
        "candidate" => Ok(memory::candidate(
            text()?,
            arg["normal"].as_str().context("missing normalized text")?,
            arg["correction"] == true,
        )
        .into()),
        _ => bail!("unknown recall operation"),
    }
}

#[cfg(test)]
mod tests;
