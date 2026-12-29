//! Ordered, bounded process spans. No summary text or tool payload is
//! copied to the public snapshot.
use super::{elapsed, monotonic, status, summary::Summaries, valid_id};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Span {
    id: String,
    kind: &'static str,
    status: &'static str,
    started_at_ms: Option<f64>,
    ended_at_ms: Option<f64>,
    duration_ms: Option<f64>,
}

#[derive(Default)]
pub(super) struct Recorder {
    pub limit: usize,
    accepted: bool,
    ended: bool,
    start: Option<f64>,
    end: Option<f64>,
    last: Option<f64>,
    truncated: bool,
    rows: BTreeMap<(&'static str, String), usize>,
    // Completed empty summaries retract their slot without shifting the rest.
    spans: Vec<Option<Span>>,
    summaries: Summaries,
}

impl Recorder {
    pub fn observe(&mut self, event: &Value) {
        let at = monotonic(&mut self.last, event["at"].as_f64());
        if event["run"] != true {
            return;
        }
        let ty = event["type"].as_str().unwrap_or_default();
        if ty == "run.input_accepted" && !self.accepted {
            self.accepted = true;
            self.start = at;
        }
        if matches!(ty, "run.native_ended" | "run.closed") {
            if !self.ended {
                self.end = at;
                self.ended = true;
            }
            for row in self.spans.iter_mut().flatten() {
                if row.status == "running" {
                    row.status = "interrupted";
                }
            }
            self.summaries.clear();
            return;
        }
        if self.ended {
            return;
        }

        let (kind, id, complete, retract) = if matches!(ty, "tool.started" | "tool.completed") {
            (
                "tool",
                valid_id(&event["callId"]),
                ty == "tool.completed",
                false,
            )
        } else {
            let Some(part) = self.summaries.update(event) else {
                return;
            };
            let complete = part["complete"] == true;
            (
                "reasoning",
                valid_id(&event["messageId"]),
                complete,
                complete && part["text"] == "",
            )
        };
        let Some(id) = id else {
            return;
        };
        let key = (kind, id.to_owned());
        if retract {
            if let Some(index) = self.rows.remove(&key) {
                self.spans[index] = None;
            }
            return;
        }
        let index = if let Some(index) = self.rows.get(&key) {
            *index
        } else {
            if self.rows.len() >= self.limit {
                self.truncated = true;
                return;
            }
            let index = self.spans.len();
            self.rows.insert(key, index);
            self.spans.push(Some(Span {
                id: id.into(),
                kind,
                status: "running",
                started_at_ms: if complete { None } else { at },
                ended_at_ms: None,
                duration_ms: None,
            }));
            index
        };
        if complete
            && let Some(row) = self.spans[index].as_mut()
            && row.status == "running"
        {
            row.status = if kind == "tool" {
                status(&event["status"])
            } else {
                "complete"
            };
            row.ended_at_ms = at;
            row.duration_ms = elapsed(row.started_at_ms, at);
        }
    }

    pub fn snapshot(&self) -> Value {
        let spans: Vec<_> = self.spans.iter().flatten().collect();
        json!({"truncated":self.truncated,"durationMs":elapsed(self.start,self.end),"spans":spans})
    }
}
