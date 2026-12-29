//! The adapter measures one *authorized* source at a time. Never materialize
//! all user and file contents as a single JSON batch or retain prior documents.
use crate::policy::task::{Candidate, plan};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub(super) struct Row {
    index: usize,
    kind: usize,
    priority: f64,
    matches: usize,
    cue: bool,
    overhead: u64,
    size: u64,
    minimum: u64,
    anchor: usize,
}

/// Within each group the shortest expansions are applied first. Age includes
/// authorized rows in *both* groups, before sorting and excluding low scores.
pub(super) fn rank(rows: Vec<Row>, total: usize, required: bool, mut remaining: u64) -> Value {
    if required {
        remaining = remaining.saturating_sub(1)
    }
    let mut candidates = Vec::with_capacity(rows.len());
    for row in &rows {
        if row.index >= total {
            return json!({"error":"Invalid context source position"});
        }
        candidates.push(Candidate {
            kind: row.kind,
            priority: row.priority,
            matches: row.matches,
            cue: row.cue,
            age: total - 1 - row.index,
            overhead: row.overhead,
            size: row.size,
            minimum: row.minimum,
        });
    }
    let Some((remaining, selected)) = plan(&candidates, required, remaining) else {
        return json!({"error":"Required context exceeds maxChars"});
    };
    let mut requests = Vec::with_capacity(selected.len());
    let mut left = selected.len();
    for (position, reserved) in selected {
        let row = &rows[position];
        requests.push((
            row.index,
            reserved,
            (reserved < row.size).then_some((row.anchor, row.size, left)),
        ));
        left -= 1;
    }
    json!({"remaining":remaining, "requests":requests})
}

/// Use the exact grapheme-cut cost before dividing the next unspent share.
pub(super) fn expand(
    text: String,
    reserved: u64,
    remaining: u64,
    (anchor, size, count): (usize, u64, u64),
) -> Result<Value> {
    let budget = reserved.saturating_add(remaining / count.max(1));
    if size <= budget {
        return Ok(json!({"remaining":remaining.saturating_add(reserved).saturating_sub(size)}));
    }
    let passage = super::passage::cut(super::passage::Window {
        text,
        anchor,
        budget,
    })?;
    Ok(
        json!({"text":passage["text"],"remaining":remaining.saturating_add(reserved).saturating_sub(passage["cost"].as_u64().unwrap())}),
    )
}
