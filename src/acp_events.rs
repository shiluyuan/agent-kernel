use crate::session::Session;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::HashMap;
pub(crate) fn outcome(reason: &Value) -> &'static str {
    match reason.as_str().or_else(|| reason["stopReason"].as_str()) {
        Some("end_turn") => "succeeded",
        Some("cancelled") => "cancelled",
        Some("refusal") => "failed",
        _ => "interrupted",
    }
}
pub(crate) struct Projection {
    positions: HashMap<String, usize>,
    messages: Vec<(String, String)>,
    segment: u64,
    names: HashMap<String, String>,
    revision: u64,
}
impl Projection {
    pub fn new() -> Self {
        Self {
            positions: HashMap::new(),
            messages: Vec::new(),
            segment: 0,
            names: HashMap::new(),
            revision: 0,
        }
    }
    // ACP IDs are opaque. Complete messages in first-observed order, even
    // when IDs are interleaved or generated segment numbers reach two digits.
    fn message(&mut self, id: &str) -> &mut String {
        if let Some(i) = self.positions.get(id) {
            return &mut self.messages[*i].1;
        }
        let i = self.messages.len();
        self.positions.insert(id.to_owned(), i);
        self.messages.push((id.to_owned(), String::new()));
        &mut self.messages[i].1
    }
    pub async fn update(&mut self, s: &Session, u: &Value) -> Result<()> {
        match u["sessionUpdate"].as_str() {
            Some("agent_message_chunk") if u["content"]["type"] == "text" => {
                let text = u["content"]["text"].as_str().context("missing ACP text")?;
                let id = u["messageId"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("acp-message-{}", self.segment));
                let accumulated = self.message(&id);
                ensure!(
                    accumulated.len() + text.len() < crate::wire::FRAME_LIMIT / 2,
                    "ACP message exceeds limit"
                );
                accumulated.push_str(text);
                s.emit(
                    "message.delta",
                    json!({"messageId":id,"role":"assistant","text":text}),
                )
                .await?;
            }
            Some("agent_message") if u.get("content").is_some() => {
                let id = u["messageId"].as_str().context("missing ACP message ID")?;
                let text = u["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|v| v["type"] == "text")
                    .filter_map(|v| v["text"].as_str())
                    .collect::<String>();
                *self.message(id) = text;
            }
            Some("tool_call" | "tool_call_update") => {
                let id = u["toolCallId"].as_str().context("missing ACP tool id")?;
                if s.enabled("file-diffs") {
                    for (index, part) in u["content"].as_array().into_iter().flatten().enumerate() {
                        if part["type"] == "diff"
                            && let Some(after) = part["newText"].as_str()
                        {
                            crate::workspace::replacement(
                                s,
                                id,
                                index,
                                part["path"].as_str(),
                                part["oldText"].as_str(),
                                after,
                            )
                            .await?;
                        }
                    }
                }
                if let Some(title) = u["title"].as_str() {
                    self.names.insert(id.to_owned(), title.to_owned());
                }
                let name = self.names.get(id).map(String::as_str).unwrap_or("tool");
                if u.get("rawInput").is_some() {
                    s.emit(
                        "tool.input.ready",
                        json!({"callId":id,"name":name,"input":u["rawInput"]}),
                    )
                    .await?;
                }
                match u["status"].as_str() {
                    Some("in_progress") => {
                        s.emit("tool.started", json!({"callId":id,"name":name}))
                            .await?;
                    }
                    Some("completed" | "failed") => {
                        s.emit("tool.completed",json!({"callId":id,"name":name,"status":if u["status"]=="completed"{"succeeded"}else{"failed"},"output":u.get("rawOutput").or(u.get("content"))})).await?;
                    }
                    _ => {}
                }
                if u["sessionUpdate"] == "tool_call" {
                    self.segment += 1;
                }
            }
            Some("available_commands_update") if s.enabled("session-options") => {
                s.emit("run.options", crate::acp_options::commands(u))
                    .await?;
            }
            Some("current_mode_update") if s.enabled("session-options") => {
                if let Some(m) = u["currentModeId"].as_str() {
                    s.emit("run.options", json!({"currentModeId":m})).await?;
                }
            }
            Some("config_option_update") if s.enabled("session-options") => {
                let options = crate::acp_options::settings(u);
                if options.as_object().is_some_and(|m| !m.is_empty()) {
                    s.emit("run.options", options).await?;
                }
            }
            Some("plan") => {
                self.revision += 1;
                let steps=u["entries"].as_array().into_iter().flatten().enumerate().map(|(i,e)|json!({"id":format!("step-{i}"),"label":e["content"],"status":match e["status"].as_str(){Some("completed")=>"succeeded",Some("in_progress")=>"running",_=>"pending"}})).collect::<Vec<_>>();
                s.emit("activity.snapshot",json!({"activityId":"agent-plan","revision":self.revision,"kind":"plan","title":"Plan","status":"running","steps":steps})).await?;
            }
            _ => {}
        }
        Ok(())
    }
    pub async fn finish(self, s: &Session) -> Result<()> {
        for (id, text) in self.messages {
            s.emit(
                "message.completed",
                json!({"messageId":id,"text":text,"role":"assistant"}),
            )
            .await?;
        }
        Ok(())
    }
}
