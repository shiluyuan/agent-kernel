//! One fresh Pi RPC session per bridge invocation. Session events carry no
//! command ID. Only the prompt response can provide acceptance evidence.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

#[derive(Default)]
pub struct Turn {
    running: bool,
    ended: bool,
    settled: bool,
    retry: bool,
    failed: bool,
    valid_answer: bool,
    message: Option<String>,
    seq: u64,
}

pub enum Action {
    Ignore,
    Event(Value),
    Settle(&'static str),
}

fn event(kind: &str, data: Value) -> Action {
    Action::Event(json!({"op":"event","type":kind,"data":data}))
}

impl Turn {
    pub fn observe(&mut self, v: &Value) -> Result<Action> {
        ensure!(!self.settled, "late event");
        let kind = v["type"].as_str().context("missing event type")?;
        match kind {
            "agent_start" => {
                ensure!(!self.running, "overlapping agent runs");
                self.running = true;
                self.ended = false;
                self.retry = false;
                self.failed = false;
                self.valid_answer = false;
            }
            "agent_end" => {
                ensure!(self.running, "unpaired agent end");
                self.running = false;
                self.ended = true;
                self.retry = v["willRetry"].as_bool().context("missing retry signal")?;
                self.message = None;
            }
            "agent_settled" => {
                let aborted = v["aborted"]
                    .as_bool()
                    .context("missing cancellation signal")?;
                self.settled = true;
                return Ok(Action::Settle(if aborted {
                    "cancelled"
                } else if !self.ended || self.retry || self.running {
                    "interrupted"
                } else if self.failed || !self.valid_answer {
                    "failed"
                } else {
                    "succeeded"
                }));
            }
            "auto_retry_start" => self.retry = true,
            "auto_retry_end" if v["success"] == false => {
                self.retry = false;
                self.failed = true;
            }
            "extension_error" | "extension_ui_request" | "response" => {
                bail!("unexpected RPC record")
            }
            "message_start" if v["message"]["role"] == "assistant" => {
                ensure!(
                    self.running && self.message.is_none(),
                    "unpaired assistant message"
                );
                self.seq += 1;
                ensure!(self.seq <= 4096, "too many messages");
                self.message = Some(format!("pi-assistant-{}", self.seq));
                self.valid_answer = false;
            }
            "message_update" => {
                let e = &v["assistantMessageEvent"];
                if e["type"] == "text_delta" {
                    let mid = self.message.as_ref().context("orphan assistant delta")?;
                    let text = e["delta"].as_str().context("missing delta")?;
                    return Ok(event(
                        "message.delta",
                        json!({"messageId":mid,"role":"assistant","text":text}),
                    ));
                }
                // Do not forward thought, provider details, or raw tool arguments.
            }
            "message_end" if v["message"]["role"] == "assistant" => {
                let mid = self.message.take().context("orphan assistant message")?;
                let m = &v["message"];
                let mut text = String::new();
                for block in m["content"]
                    .as_array()
                    .context("missing assistant content")?
                {
                    if block["type"] == "text" {
                        text.push_str(block["text"].as_str().context("missing text")?);
                    }
                }
                self.failed = m["stopReason"] != "stop";
                self.valid_answer = m["stopReason"] == "stop" && !text.trim().is_empty();
                if !text.is_empty() {
                    return Ok(event(
                        "message.completed",
                        json!({"messageId":mid,"role":"assistant","text":text}),
                    ));
                }
            }
            // No tools were negotiated. Even a paired, successful tool
            // result violates this text-only deployment's authority.
            "tool_execution_start" | "tool_execution_update" | "tool_execution_end" => {
                bail!("unexpected tool activity")
            }
            _ => {}
        }
        Ok(Action::Ignore)
    }
}
