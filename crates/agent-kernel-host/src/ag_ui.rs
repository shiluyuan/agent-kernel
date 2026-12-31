//! AG-UI projection for the canonical Kernel event stream.
//!
//! The Kernel keeps one durable, harness-neutral event vocabulary. Product
//! hosts can use this module to expose the same stream to AG-UI clients
//! without reimplementing ordering, message assembly or terminal handling in
//! JavaScript. The projection is deliberately lossless for unknown events by
//! carrying them as `CUSTOM` frames.

use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Convert a complete canonical run stream to AG-UI frames.
///
/// Events must belong to one run and have strictly increasing durable
/// sequence numbers. A malformed or multi-run page is rejected instead of
/// producing a misleading UI stream. `run.status` is the only terminal source
/// and is projected exactly once.
pub fn project(events: &[Value]) -> Result<Vec<Value>> {
    let mut state = Projection::default();
    let mut out = Vec::new();
    for event in events {
        out.extend(state.event(event)?);
    }
    ensure!(state.started, "AG_UI_MISSING_RUN_START");
    ensure!(state.terminal, "AG_UI_MISSING_RUN_TERMINAL");
    Ok(out)
}

#[derive(Default)]
struct Projection {
    run_id: Option<String>,
    thread_id: Option<String>,
    last_sequence: Option<u64>,
    started: bool,
    terminal: bool,
    messages: HashMap<String, MessageState>,
    tools: HashSet<String>,
}

#[derive(Default)]
struct MessageState {
    started: bool,
    content: bool,
    ended: bool,
}

impl Projection {
    fn event(&mut self, event: &Value) -> Result<Vec<Value>> {
        let object = event
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("AG_UI_INVALID_EVENT"))?;
        let kind = object
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("AG_UI_INVALID_EVENT_TYPE"))?;
        let run_id = object
            .get("runId")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("AG_UI_MISSING_RUN_ID"))?;
        if let Some(previous) = &self.run_id {
            ensure!(previous == run_id, "AG_UI_MULTIPLE_RUNS");
        } else {
            self.run_id = Some(run_id.to_owned());
        }
        if let Some(sequence) = object.get("sequence").and_then(Value::as_u64) {
            if let Some(previous) = self.last_sequence {
                ensure!(sequence > previous, "AG_UI_NON_MONOTONIC_SEQUENCE");
            }
            self.last_sequence = Some(sequence);
        } else {
            bail!("AG_UI_MISSING_SEQUENCE");
        }
        ensure!(!self.terminal, "AG_UI_EVENT_AFTER_TERMINAL");
        let data = object.get("data").cloned().unwrap_or_else(|| json!({}));
        let mut frames = Vec::new();
        match kind {
            "run.started" => {
                ensure!(!self.started, "AG_UI_DUPLICATE_RUN_START");
                self.started = true;
                self.thread_id = data
                    .get("threadId")
                    .or_else(|| data.get("sessionId"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                frames.push(json!({
                    "type": "RUN_STARTED",
                    "runId": run_id,
                    "threadId": self.thread_id.clone().unwrap_or_else(|| run_id.to_owned()),
                }));
            }
            "message.started" => {
                ensure!(self.started, "AG_UI_MESSAGE_BEFORE_RUN");
                let id = message_id(&data)?;
                self.start_message(&mut frames, run_id, &id, &data);
            }
            "message.delta" => {
                ensure!(self.started, "AG_UI_MESSAGE_BEFORE_RUN");
                let id = message_id(&data)?;
                self.start_message(&mut frames, run_id, &id, &data);
                if let Some(text) = data.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    self.messages
                        .get_mut(&id)
                        .expect("message inserted")
                        .content = true;
                    frames.push(json!({
                        "type": "TEXT_MESSAGE_CONTENT",
                        "messageId": id,
                        "delta": text,
                    }));
                }
            }
            "message.completed" => {
                ensure!(self.started, "AG_UI_MESSAGE_BEFORE_RUN");
                let id = message_id(&data)?;
                self.start_message(&mut frames, run_id, &id, &data);
                let message = self.messages.get_mut(&id).expect("message inserted");
                if !message.content
                    && let Some(text) = data.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    message.content = true;
                    frames.push(json!({
                        "type": "TEXT_MESSAGE_CONTENT",
                        "messageId": id,
                        "delta": text,
                    }));
                }
                if !message.ended {
                    message.ended = true;
                    frames.push(json!({"type":"TEXT_MESSAGE_END", "messageId": id}));
                }
            }
            "tool.started" | "tool.input.ready" => {
                ensure!(self.started, "AG_UI_TOOL_BEFORE_RUN");
                let call_id = data
                    .get("callId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow::anyhow!("AG_UI_MISSING_TOOL_CALL_ID"))?;
                if self.tools.insert(call_id.to_owned()) {
                    frames.push(json!({
                        "type": "TOOL_CALL_START",
                        "toolCallId": call_id,
                        "toolCallName": data.get("name").and_then(Value::as_str).unwrap_or("tool"),
                    }));
                }
                if let Some(input) = data.get("input") {
                    frames.push(json!({
                        "type": "TOOL_CALL_ARGS",
                        "toolCallId": call_id,
                        "delta": serde_json::to_string(input)?,
                    }));
                }
            }
            "tool.completed" => {
                let call_id = data
                    .get("callId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow::anyhow!("AG_UI_MISSING_TOOL_CALL_ID"))?;
                ensure!(self.tools.remove(call_id), "AG_UI_UNKNOWN_TOOL_CALL");
                frames.push(json!({"type":"TOOL_CALL_END", "toolCallId": call_id}));
            }
            "run.status" => {
                ensure!(self.started, "AG_UI_STATUS_BEFORE_RUN");
                for (id, message) in &mut self.messages {
                    if !message.ended {
                        message.ended = true;
                        frames.push(json!({"type":"TEXT_MESSAGE_END", "messageId": id}));
                    }
                }
                ensure!(self.tools.is_empty(), "AG_UI_OPEN_TOOL_CALL");
                let status = data
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("failed");
                if matches!(status, "succeeded" | "completed") {
                    frames.push(json!({"type":"RUN_FINISHED", "runId":run_id}));
                } else {
                    frames.push(json!({
                        "type":"RUN_ERROR",
                        "runId":run_id,
                        "message": status,
                    }));
                }
                self.terminal = true;
            }
            _ => frames.push(json!({
                "type": "CUSTOM",
                "name": format!("kernel.{kind}"),
                "value": data,
            })),
        }
        Ok(frames)
    }

    fn start_message(&mut self, frames: &mut Vec<Value>, run_id: &str, id: &str, data: &Value) {
        let message = self.messages.entry(id.to_owned()).or_default();
        if !message.started {
            message.started = true;
            frames.push(json!({
                "type": "TEXT_MESSAGE_START",
                "messageId": id,
                "role": data.get("role").and_then(Value::as_str).unwrap_or("assistant"),
                "runId": run_id,
            }));
        }
    }
}

fn message_id(data: &Value) -> Result<String> {
    data.get("messageId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| anyhow::anyhow!("AG_UI_MISSING_MESSAGE_ID"))
}

#[cfg(test)]
mod tests {
    use super::project;
    use serde_json::json;

    fn stream() -> Vec<serde_json::Value> {
        vec![
            json!({"sequence":1,"runId":"r1","type":"run.started","data":{"sessionId":"s1"}}),
            json!({"sequence":2,"runId":"r1","type":"message.delta","data":{"messageId":"m1","role":"assistant","text":"hel"}}),
            json!({"sequence":3,"runId":"r1","type":"message.delta","data":{"messageId":"m1","role":"assistant","text":"lo"}}),
            json!({"sequence":4,"runId":"r1","type":"message.completed","data":{"messageId":"m1","role":"assistant","text":"hello"}}),
            json!({"sequence":5,"runId":"r1","type":"run.status","data":{"status":"succeeded"}}),
        ]
    }

    #[test]
    fn projects_stream_without_duplicate_terminal_or_completed_text() {
        let frames = project(&stream()).unwrap();
        let types: Vec<_> = frames.iter().map(|v| v["type"].as_str().unwrap()).collect();
        assert_eq!(
            types,
            [
                "RUN_STARTED",
                "TEXT_MESSAGE_START",
                "TEXT_MESSAGE_CONTENT",
                "TEXT_MESSAGE_CONTENT",
                "TEXT_MESSAGE_END",
                "RUN_FINISHED"
            ]
        );
        assert_eq!(frames[2]["delta"], "hel");
        assert_eq!(frames[3]["delta"], "lo");
    }

    #[test]
    fn projects_tool_and_unknown_events_as_ordered_frames() {
        let events = vec![
            json!({"sequence":1,"runId":"r1","type":"run.started","data":{}}),
            json!({"sequence":2,"runId":"r1","type":"tool.started","data":{"callId":"c1","name":"lookup","input":{"word":"orchid"}}}),
            json!({"sequence":3,"runId":"r1","type":"tool.completed","data":{"callId":"c1","status":"succeeded"}}),
            json!({"sequence":4,"runId":"r1","type":"diagnostic","data":{"code":"ok"}}),
            json!({"sequence":5,"runId":"r1","type":"run.status","data":{"status":"succeeded"}}),
        ];
        let frames = project(&events).unwrap();
        assert_eq!(frames[1]["type"], "TOOL_CALL_START");
        assert_eq!(frames[2]["type"], "TOOL_CALL_ARGS");
        assert_eq!(frames[3]["type"], "TOOL_CALL_END");
        assert_eq!(frames[4]["type"], "CUSTOM");
        assert_eq!(frames[5]["type"], "RUN_FINISHED");
    }

    #[test]
    fn rejects_cross_run_non_monotonic_and_post_terminal_streams() {
        let mut events = stream();
        events[2]["sequence"] = json!(2);
        assert!(project(&events).is_err());
        let mut events = stream();
        events[3]["runId"] = json!("r2");
        assert!(project(&events).is_err());
        let mut events = stream();
        events.push(json!({"sequence":6,"runId":"r1","type":"diagnostic","data":{}}));
        assert!(project(&events).is_err());
    }
}
