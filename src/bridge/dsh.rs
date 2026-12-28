//! Per-execution DSH projection. Only public, bounded fields cross the adapter
//! boundary. Never copy a whole SDK notification into an event or error.
use crate::session::Session;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::HashMap;

const MAX_TRACKED: usize = 2048;
type Event = (&'static str, Value);

#[derive(Default)]
pub(super) struct Projection {
    // A missing label marks a completed activity. Keep the tombstone so a
    // replayed start cannot reopen it. Child values mark terminal observations.
    activities: HashMap<String, Option<String>>,
    children: HashMap<String, bool>,
    state: Option<&'static str>,
}

fn bounded(value: &Value, limit: usize) -> bool {
    value.as_str().is_some_and(|v| {
        v.len() <= limit * 3 && !v.trim().is_empty() && v.encode_utf16().count() <= limit
    })
}

impl Projection {
    pub(super) fn observe(&mut self, session: &str, frame: &Value) -> Result<Option<Event>> {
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
                    return Ok(None);
                }
                (
                    "session.state_observed",
                    json!({"nativeSessionId":session, "state":state}),
                )
            }
            kind @ ("subagent.started" | "subagent.finished") => {
                let Some(id) = data["childId"].as_str() else {
                    return Ok(None);
                };
                let ended = kind == "subagent.finished";
                match self.children.get(id) {
                    Some(true) => return Ok(None),
                    Some(false) if !ended => return Ok(None),
                    None if full => return Ok(None),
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
                return Ok(self.activity(kind, data, full));
            }
            _ => return Ok(None),
        };
        Ok(Some(event))
    }

    fn activity(&mut self, event: &str, data: &Value, full: bool) -> Option<Event> {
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
        if event.ends_with("/start") {
            if full || self.activities.contains_key(&id) {
                return None;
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
        let title = self.activities.get_mut(&id)?.take()?;
        let reason = ["status", "reason", "outcome"]
            .iter()
            .find_map(|key| data[*key].as_str());
        let status = match reason {
            None | Some("completed" | "success" | "succeeded") => "succeeded",
            Some("cancelled" | "canceled" | "aborted") => "cancelled",
            Some("blocked" | "failed" | "error") => "failed",
            _ => "interrupted",
        };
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
        "max_tokens" | "length" => {
            s.emit(
                "diagnostic",
                json!({
                    "code":"answer.incomplete.length", "severity":"warning",
                    "message":"The answer stopped at an execution limit."
                }),
            )
            .await?;
            "interrupted"
        }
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
            assert!(p.observe("s", &end)?.is_none());
            assert_eq!(p.observe("s", &start)?.unwrap().0, "activity.snapshot");
            assert!(p.observe("s", &start)?.is_none());
            let (kind, data) = p.observe("s", &end)?.unwrap();
            assert_eq!(kind, "activity.delta");
            assert_eq!(data["changes"]["status"], expected);
            assert!(p.observe("s", &start)?.is_none());
            assert!(p.observe("s", &end)?.is_none());
        }
        Ok(())
    }

    #[test]
    fn bounded_tracks_retain_existing_ends_and_reject_private_fields() -> Result<()> {
        let mut p = Projection::default();
        let start = notice("step/start", json!({"turn":"x:y","step":"z"}));
        let other = notice("step/start", json!({"turn":"x","step":"y:z"}));
        let a = p.observe("s", &start)?.unwrap().1;
        let b = p.observe("s", &other)?.unwrap().1;
        assert_ne!(a["activityId"], b["activityId"]);
        assert!(
            p.observe("s", &notice("turn/start", json!({"payload":"private"})))
                .is_err()
        );
        assert!(p.observe("s", &notice("ignored", json!({})))?.is_none());
        for n in 2..MAX_TRACKED {
            p.children.insert(n.to_string(), false);
        }
        assert!(
            p.observe("s", &notice("subagent.started", json!({"childId":"extra"})))?
                .is_none()
        );
        let end = notice(
            "step/end",
            json!({"turn":"x:y","step":"z","status":"failed","reason":"completed"}),
        );
        assert_eq!(
            p.observe("s", &end)?.unwrap().1["changes"]["status"],
            "failed"
        );
        assert_eq!(p.activities.len() + p.children.len(), MAX_TRACKED);
        Ok(())
    }
}
