#[path = "acp_tools.rs"]
mod tools;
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
    tools: tools::Tools,
    plan: crate::plan::Plan,
    usage_revision: u64,
}
impl Projection {
    pub fn new() -> Self {
        Self {
            positions: HashMap::new(),
            messages: Vec::new(),
            segment: 0,
            tools: tools::Tools::default(),
            plan: crate::plan::Plan::new("agent-plan"),
            usage_revision: 0,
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
    pub fn seal_input(&mut self, id: String) {
        self.tools.seal(id);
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
                if self.tools.update(s, u).await? {
                    self.segment += 1;
                }
            }
            Some("usage_update") => {
                if let (Some(used), Some(limit)) = (u["used"].as_u64(), u["size"].as_u64()) {
                    self.usage_revision += 1;
                    s.emit("usage.observed", json!({
                        "observationId":"acp-context", "revision":self.usage_revision,
                        "scope":"session", "mode":"snapshot",
                        "counts":{"contextUsed":used.to_string(),"contextLimit":limit.to_string()}
                    })).await?;
                }
                // V1 has no monetary field. Preserve the native cumulative
                // amount for the host, separate from token observations.
                if let (Some(amount), Some(unit)) =
                    (u["cost"]["amount"].as_f64(), u["cost"]["currency"].as_str())
                    && (1..=16).contains(&unit.len())
                    && unit.bytes().all(|b| b.is_ascii_alphabetic())
                {
                    s.emit(
                        "diagnostic",
                        json!({
                            "code":"acp_session_cost", "severity":"info",
                            "message":format!("ACP cumulative session cost: {amount} {unit}")
                        }),
                    )
                    .await?;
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
                s.emit("run.options", crate::acp_options::settings(u))
                    .await?;
            }
            Some("plan") => {
                self.plan
                    .update(s, &u["entries"], "content", "in_progress")
                    .await?;
            }
            _ => {}
        }
        Ok(())
    }
    pub async fn finish(self, s: &Session, outcome: &str) -> Result<()> {
        self.plan.finish(s, outcome).await?;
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
