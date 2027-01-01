//! Per-execution DSH projection. Only public, bounded fields cross the adapter
//! boundary. Never copy a whole SDK notification into an event or error.
use crate::{bridge::limit, session::Session};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

const MAX_TRACKED: usize = 2048;
type Event = (&'static str, Value);

#[derive(Default)]
pub(crate) struct Projection {
    // A missing label marks a completed activity. Keep the tombstone so a
    // replayed start cannot reopen it. Child values mark terminal observations.
    activities: HashMap<String, Option<String>>,
    // DSH emits a bare step/end in finally, even on failure. Wait for
    // evidence from the same turn before assigning a terminal status.
    pending: BTreeMap<String, Vec<String>>,
    children: HashMap<String, bool>,
    state: Option<&'static str>,
}

fn bounded(value: &Value, limit: usize) -> bool {
    value
        .as_str()
        .is_some_and(|v| crate::bridge::bounded(v, limit))
}

impl Projection {
    pub(crate) fn observe(&mut self, session: &str, frame: &Value) -> Result<Vec<Event>> {
        ensure!(
            frame["sessionId"] == session,
            "DSH session identity mismatch"
        );
        let data = &frame["data"];
        ensure!(
            frame.as_object().is_some_and(|o| o.len() == 4)
                && bounded(&frame["type"], 64)
                && data
                    .as_object()
                    .is_some_and(|o| o.iter().all(|(k, v)| match k.as_str() {
                        "turn" | "step" | "title" | "childId" => bounded(v, 512),
                        "reason" | "outcome" | "status" => bounded(v, 64),
                        _ => false,
                    })),
            "invalid DSH notice"
        );
        let status = data["status"].as_str();
        let full = self.activities.len() + self.children.len() >= MAX_TRACKED;
        let event = match frame["type"].as_str().unwrap() {
            "session.status" => {
                let state = match status {
                    Some("running") => "running",
                    Some("idle") => "idle",
                    Some("requires_action") => "requires_action",
                    _ => "unknown",
                };
                if self.state.replace(state) == Some(state) {
                    return Ok(Vec::new());
                }
                (
                    "session.state_observed",
                    json!({"nativeSessionId":session, "state":state}),
                )
            }
            kind @ ("subagent.started" | "subagent.finished") => {
                let Some(id) = data["childId"].as_str() else {
                    return Ok(Vec::new());
                };
                let ended = kind == "subagent.finished";
                match self.children.get(id) {
                    Some(true) => return Ok(Vec::new()),
                    Some(false) if !ended => return Ok(Vec::new()),
                    None if full => return Ok(Vec::new()),
                    _ => {}
                }
                self.children.insert(id.to_owned(), ended);
                let (phase, status) = if ended {
                    (
                        "ended",
                        match status {
                            None => "closed",
                            Some("ok") => "succeeded",
                            Some("error") => "failed",
                            Some(
                                s @ ("pending" | "running" | "succeeded" | "failed" | "interrupted"
                                | "closed"),
                            ) => s,
                            _ => "unknown",
                        },
                    )
                } else {
                    ("started", "running")
                };
                (
                    "delegation.observed",
                    json!({"nativeChildId":id, "phase":phase, "status":status}),
                )
            }
            kind @ ("turn/start" | "turn/end" | "step/start" | "step/end") => {
                let mut events = Vec::new();
                let event = self.activity(kind, data, full, &mut events);
                events.extend(event);
                return Ok(events);
            }
            _ => return Ok(Vec::new()),
        };
        Ok(vec![event])
    }

    fn activity(
        &mut self,
        event: &str,
        data: &Value,
        full: bool,
        events: &mut Vec<Event>,
    ) -> Option<Event> {
        let step = event.starts_with("step/");
        let kind = if step { "step" } else { "plan" };
        // Preserve numeric IDs and make opaque IDs such as "x:y" unambiguous.
        let component = |s: &str| s.replace('%', "%25").replace(':', "%3A");
        let turn = data["turn"].as_str();
        let key = if step {
            let part = component(data["step"].as_str()?);
            match turn {
                Some(t) => format!("{}:{part}", component(t)),
                None => part,
            }
        } else {
            turn?.to_owned()
        };
        let id = format!("dsh-{kind}-{key}");
        if id.encode_utf16().count() > 512 {
            return None;
        }
        // An empty key denotes SDK aliases without a turn ID. All IDs
        // supplied by the bridge were validated as nonempty above.
        let group = turn.unwrap_or_default();
        if event.ends_with("/start") {
            if full || self.activities.contains_key(&id) {
                return None;
            }
            if step {
                // Starting a different step proves the loop advanced. A
                // duplicate start must not finalize the previous step.
                if let Some(turn) = turn {
                    let plan = format!("dsh-plan-{turn}");
                    if self.activities.get(&plan).is_some_and(Option::is_none)
                        || self
                            .pending
                            .get(turn)
                            .is_some_and(|ids| ids.contains(&plan))
                    {
                        return None;
                    }
                }
                self.resolve(group, "succeeded", events);
            }
            let title = data["title"]
                .as_str()
                .map_or_else(|| format!("{kind} {key}"), str::to_owned);
            let mut item = json!({"activityId":id, "revision":1, "kind":kind, "title":title, "status":"running"});
            if step {
                item["steps"] = json!([{"id":id,"label":title,"status":"running"}]);
            }
            self.activities.insert(id, Some(title));
            return Some(("activity.snapshot", item));
        }
        let reason = ["status", "reason", "outcome"]
            .iter()
            .find_map(|key| data[*key].as_str());
        let Some(reason) = reason else {
            self.activities.get(&id)?.as_ref()?;
            let waiting = self.pending.entry(group.to_owned()).or_default();
            if !waiting.contains(&id) {
                waiting.push(id);
            }
            return None;
        };
        let status = match reason {
            "completed" | "success" | "succeeded" => "succeeded",
            "cancelled" | "canceled" | "aborted" => "cancelled",
            "blocked" | "failed" | "error" => "failed",
            _ => "interrupted",
        };
        if !step {
            self.resolve(group, status, events);
        }
        self.close(&id, status)
    }

    fn resolve(&mut self, group: &str, status: &str, events: &mut Vec<Event>) {
        if let Some(waiting) = self.pending.remove(group) {
            events.extend(waiting.into_iter().filter_map(|id| self.close(&id, status)));
        }
    }

    pub(crate) fn finish(&mut self, status: &str) -> Vec<Event> {
        std::mem::take(&mut self.pending)
            .into_values()
            .flatten()
            .filter_map(|id| self.close(&id, status))
            .collect()
    }

    fn close(&mut self, id: &str, status: &str) -> Option<Event> {
        let title = self.activities.get_mut(id)?.take()?;
        let step = id.starts_with("dsh-step-");
        let mut changes = json!({"status":status});
        if step {
            let nested = if status == "interrupted" {
                "cancelled"
            } else {
                status
            };
            changes["steps"] = json!([{"id":id, "label":title, "status":nested}]);
        }
        Some((
            "activity.delta",
            json!({"activityId":id, "baseRevision":1, "revision":2, "changes":changes}),
        ))
    }
}

pub(super) async fn finish(s: &Session, result: &Value) -> Result<&'static str> {
    let reason = &result["dshFinishReason"];
    ensure!(
        result.as_object().is_some_and(|o| o.len() == 1) && bounded(reason, 64),
        "invalid DSH finish"
    );
    Ok(match reason.as_str().context("missing DSH finish")? {
        "completed" => "succeeded",
        "aborted" => "cancelled",
        "max-tokens" | "max_tokens" | "length" => limit(s, "answer.incomplete.length").await?,
        _ => "failed",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice(kind: &str, data: Value) -> Value {
        json!({"op":"dsh.notice","type":kind,"sessionId":"s","data":data})
    }

    #[test]
    fn native_reasons_and_duplicate_replays() -> Result<()> {
        for (reason, expected) in [
            ("completed", "succeeded"),
            ("error", "failed"),
            ("aborted", "cancelled"),
            ("blocked", "failed"),
            ("max-tokens", "interrupted"),
            ("new-vendor-status", "interrupted"),
        ] {
            let mut p = Projection::default();
            let start = notice("turn/start", json!({"turn":"7"}));
            let end = notice("turn/end", json!({"turn":"7","reason":reason}));
            assert!(p.observe("s", &end)?.is_empty());
            assert_eq!(
                p.observe("s", &start)?.pop().unwrap().0,
                "activity.snapshot"
            );
            assert!(p.observe("s", &start)?.is_empty());
            let (kind, data) = p.observe("s", &end)?.pop().unwrap();
            assert_eq!(kind, "activity.delta");
            assert_eq!(data["changes"]["status"], expected);
            assert!(p.observe("s", &start)?.is_empty());
            assert!(p.observe("s", &end)?.is_empty());
        }
        Ok(())
    }

    #[test]
    fn pending_steps_wait_for_their_own_turn_and_settle_once() -> Result<()> {
        let mut p = Projection::default();
        for turn in ["a", "b"] {
            let item = json!({"turn":turn,"step":"1"});
            p.observe("s", &notice("turn/start", json!({"turn":turn})))?;
            p.observe("s", &notice("step/start", item.clone()))?;
            assert!(
                p.observe("s", &notice("step/end", item.clone()))?
                    .is_empty()
            );
            assert!(p.observe("s", &notice("step/start", item))?.is_empty());
        }
        let failed = p.observe(
            "s",
            &notice("turn/end", json!({"turn":"a","reason":"error"})),
        )?;
        assert_eq!(failed.len(), 2);
        assert_eq!(failed[0].1["activityId"], "dsh-step-a:1");
        assert_eq!(failed[0].1["changes"]["status"], "failed");
        assert_eq!(failed[1].1["activityId"], "dsh-plan-a");
        assert!(
            p.observe("s", &notice("turn/end", json!({"turn":"b"})))?
                .is_empty()
        );
        for turn in ["a", "b"] {
            assert!(
                p.observe("s", &notice("step/start", json!({"turn":turn,"step":"2"})))?
                    .is_empty()
            );
        }
        let remaining = p.finish("cancelled");
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining[0].1["activityId"], "dsh-step-b:1");
        assert_eq!(remaining[1].1["activityId"], "dsh-plan-b");
        assert!(
            remaining
                .iter()
                .all(|(_, d)| d["changes"]["status"] == "cancelled")
        );
        assert!(p.finish("succeeded").is_empty());
        Ok(())
    }

    #[test]
    fn bounded_tracks_retain_existing_ends_and_reject_private_fields() -> Result<()> {
        let mut p = Projection::default();
        let start = notice("step/start", json!({"turn":"x:y","step":"z"}));
        let other = notice("step/start", json!({"turn":"x","step":"y:z"}));
        let a = p.observe("s", &start)?.pop().unwrap().1;
        let b = p.observe("s", &other)?.pop().unwrap().1;
        assert_ne!(a["activityId"], b["activityId"]);
        assert!(
            p.observe("s", &notice("turn/start", json!({"payload":"private"})))
                .is_err()
        );
        assert!(p.observe("s", &notice("ignored", json!({})))?.is_empty());
        for n in 2..MAX_TRACKED {
            p.children.insert(n.to_string(), false);
        }
        assert!(
            p.observe("s", &notice("subagent.started", json!({"childId":"extra"})))?
                .is_empty()
        );
        let end = notice(
            "step/end",
            json!({"turn":"x:y","step":"z","status":"failed","reason":"completed"}),
        );
        assert_eq!(
            p.observe("s", &end)?.pop().unwrap().1["changes"]["status"],
            "failed"
        );
        assert_eq!(p.activities.len() + p.children.len(), MAX_TRACKED);
        Ok(())
    }
}
