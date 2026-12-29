//! Shared workspace index reducer for live commits and historical rebuilds.
//! Private text, product event names, tool bodies and identity strings are
//! represented by batch-local slots. The host owns the SQL transaction.
use super::ledger;
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const SUMMARY: &[&str] = &[
    "run.started",
    "run.status",
    "message.completed",
    "message.delta",
    "message.snapshot",
];
const TOOLS: &[&str] = &["tool.started", "tool.completed"];

type Slot = usize;

#[derive(Deserialize, Default)]
pub struct Row {
    pub kind: String,
    pub text: Option<bool>, // None is non-text, Some(false) is the empty string.
    pub user: bool,
    pub assistant: bool,
    pub commentary: bool,
    pub message: Option<Slot>,
    pub request: Option<Slot>,
    pub tool: Option<Slot>,
    pub at: i64,
}

#[derive(Deserialize, Default)]
pub struct Batch {
    pub question: bool,
    pub message: Option<Slot>,
    pub version: bool,
    pub running: bool,
    pub pending: Vec<Slot>,
    pub calls: Vec<Slot>,
    pub retired: Option<Slot>,
    pub rows: Vec<Row>,
}

/// Indices refer to the input rows, except for pending and retired, which
/// index the old pending rows followed by the input rows.
#[derive(Default, Serialize, Debug, PartialEq)]
pub struct Changes {
    pub question: Option<usize>,
    pub answer: Vec<usize>,
    pub replace: bool,
    pub completed: bool,
    pub calls: Vec<Slot>,
    pub pending: Vec<usize>,
    pub retired: Option<usize>,
    pub details: Vec<usize>,
    pub attention: Option<usize>,
    pub activity: Option<i64>,
    pub changed: bool,
}

impl Batch {
    pub fn fold(self) -> Changes {
        let mut out = Changes {
            calls: self.calls,
            ..Default::default()
        };
        let mut seen = out.calls.iter().copied().collect::<BTreeSet<_>>();
        let mut offers = BTreeMap::new();
        let offset = self.pending.len();

        // Replacing an offer preserves insertion order. Resolving and then
        // reissuing the same ID moves it to the end, including across pages.
        for (index, id) in self.pending.into_iter().enumerate() {
            offers.entry(id).or_insert((index, index)).1 = index;
        }
        let mut question = self.question;
        let mut message = self.message;
        let mut version = self.version;
        for (i, row) in self.rows.into_iter().enumerate() {
            let kind = row.kind.as_str();
            let mut activity = false;
            if SUMMARY.contains(&kind) {
                if !kind.starts_with("message.") || row.commentary || row.text.is_none() {
                    continue;
                }
                let completed = kind == "message.completed";
                if row.user && completed && question {
                    out.question = Some(i);
                    question = row.text == Some(false);
                    activity = true;
                } else if row.assistant {
                    if kind != "message.delta" || message != row.message || version {
                        out.answer.clear();
                        out.replace = true;
                    }
                    message = row.message;
                    version = completed;
                    out.answer.push(i);
                    out.completed = completed;
                    activity = completed;
                }
            } else {
                out.details.push(i);
                if let Some(tool) = row.tool.filter(|_| TOOLS.contains(&kind)) {
                    if seen.insert(tool) {
                        out.calls.push(tool);
                    }
                } else if let Some(id) = row.request {
                    match ledger::offer(kind) {
                        Some(true) => {
                            let pos = offset + i;
                            offers.entry(id).or_insert((pos, pos)).1 = pos;
                            activity = true;
                        }
                        Some(false) => out.changed |= offers.remove(&id).is_some(),
                        None => {}
                    }
                }
            }
            if activity {
                out.changed = true;
                out.attention = Some(i);
                out.activity = Some(row.at.max(out.activity.unwrap_or(row.at)));
            }
        }
        if self.running {
            if let Some((_, pos)) = self.retired.and_then(|id| offers.remove(&id)) {
                out.retired = Some(pos);
                out.changed = true;
            }
            let mut ordered: Vec<_> = offers.into_values().collect();
            ordered.sort_unstable();
            out.pending = ordered.into_iter().map(|(_, index)| index).collect();
        }
        out
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    match op {
        "kinds" => Ok(json!(SUMMARY.iter().chain(TOOLS).collect::<Vec<_>>())),
        "fold" => Ok(serde_json::to_value(
            serde_json::from_value::<Batch>(arg)?.fold(),
        )?),
        _ => bail!("invalid workspace projection"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(kind: &str, id: usize, at: i64) -> Row {
        Row {
            kind: kind.into(),
            assistant: true,
            message: Some(id),
            text: Some(true),
            at,
            ..Default::default()
        }
    }

    #[test]
    fn a_completed_answer_is_never_a_prefix_for_more_deltas() {
        let out = Batch {
            message: Some(7),
            rows: vec![
                message("message.delta", 7, 100),
                message("message.completed", 7, 80),
                message("message.delta", 7, 90),
                Row {
                    commentary: true,
                    ..message("message.completed", 8, 200)
                },
                message("message.delta", 7, 95),
            ],
            ..Default::default()
        }
        .fold();
        assert!(out.replace);
        assert_eq!(out.answer, [2, 4]);
        assert!(!out.completed);
        assert_eq!((out.attention, out.activity), (Some(1), Some(80)));
        assert!(out.details.is_empty());
    }

    #[test]
    fn reissued_and_privately_resolved_offers_have_stable_public_positions() {
        let event = |kind: &str, request| Row {
            kind: kind.into(),
            request: Some(request),
            ..Default::default()
        };
        let out = Batch {
            running: true,
            pending: vec![4, 2, 9],
            retired: Some(2),
            calls: vec![3],
            rows: vec![
                event("approval.expired", 4),
                event("approval.requested", 4),
                event("interaction.requested", 2),
                Row {
                    kind: "tool.completed".into(),
                    tool: Some(3),
                    ..Default::default()
                },
            ],
            ..Default::default()
        }
        .fold();
        assert_eq!(out.retired, Some(5));
        assert_eq!(out.pending, [2, 4]);
        assert_eq!(out.calls, [3]);
        assert_eq!(out.details, [0, 1, 2, 3]);
        assert!(out.changed);
    }
}
