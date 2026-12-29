use super::{MAX_MESSAGES, MAX_TEXT, event, id, signature, text};
use anyhow::{Result, bail, ensure};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Default)]
struct Stream {
    id: String,
    visible: bool,
    // Assistant packets contain finalized blocks. Deltas are previews only.
    text: Option<String>,
}

enum End {
    // The SDK can emit the complete assistant message after message_stop.
    // A tool-only stream with no preview also ends here, without needing text.
    Stopped { visible: bool },
    Aborted,
    Settled(u64),
}

#[derive(Default)]
pub struct Messages {
    active: Option<Stream>,
    ended: BTreeMap<String, End>,
    packets: BTreeMap<String, u64>,
}

impl Messages {
    pub fn complete(&self, result: &Value) -> bool {
        // The worker owns the terminal reason. Preserve explicit failures
        // and token limits even if they interrupted a partially sent message.
        result["subtype"] != "success"
            || result["isError"] == true
            || matches!(
                result["stopReason"].as_str(),
                Some("length" | "max_tokens" | "model_context_window_exceeded")
            )
            || (self.active.is_none()
                && !self
                    .ended
                    .values()
                    .any(|end| matches!(end, End::Stopped { visible: true })))
    }

    pub fn call(&mut self, op: &str, arg: &Value) -> Result<Value> {
        let result = match op {
            "claude.start" => {
                let message = id(&arg["id"])?;
                ensure!(!self.ended.contains_key(message), "reopened Claude message");
                if let Some(stream) = &self.active {
                    ensure!(stream.id == message, "overlapping Claude messages");
                } else {
                    self.active = Some(Stream {
                        id: message.into(),
                        ..Default::default()
                    });
                }
                Value::Null
            }
            "claude.delta" => {
                let delta = text(arg)?;
                let Some(stream) = &mut self.active else {
                    bail!("orphan Claude delta")
                };
                if delta.is_empty() {
                    return Ok(Value::Null);
                }
                stream.visible = true;
                event("message.delta", &stream.id, delta)
            }
            "claude.text" => self.block(arg)?,
            "claude.stop" => {
                let Some(stream) = self.active.take() else {
                    return Ok(Value::Null);
                };
                if let Some(value) = stream.text {
                    return self.settle(&stream.id, &value);
                }
                self.ended.insert(
                    stream.id,
                    End::Stopped {
                        visible: stream.visible,
                    },
                );
                Value::Null
            }
            "claude.abort" => {
                let message = id(&arg["id"])?;
                if self
                    .active
                    .as_ref()
                    .is_some_and(|stream| stream.id == message)
                {
                    self.active = None;
                }
                if !matches!(self.ended.get(message), Some(End::Settled(_))) {
                    self.ended.insert(message.into(), End::Aborted);
                }
                Value::Null
            }
            "claude.retry" => {
                // A synthetic API error has no native message identity.
                if let Some(stream) = self.active.take() {
                    self.ended.insert(stream.id, End::Aborted);
                }
                Value::Null
            }
            _ => bail!("unknown Claude observation"),
        };
        ensure!(
            self.ended.len() <= MAX_MESSAGES,
            "too many assistant messages"
        );
        Ok(result)
    }

    fn block(&mut self, arg: &Value) -> Result<Value> {
        let message = id(&arg["id"])?;
        let value = text(arg)?;
        if !arg["uuid"].is_null() {
            // Identical consecutive text blocks are legal. Only a replay of
            // the same SDK packet may be skipped during assembly.
            let uuid = id(&arg["uuid"])?;
            let fingerprint = signature((message, value));
            if let Some(previous) = self.packets.get(uuid) {
                ensure!(*previous == fingerprint, "conflicting Claude packet");
                return Ok(Value::Null);
            }
            ensure!(
                self.packets.len() < MAX_MESSAGES,
                "too many assistant packets"
            );
            self.packets.insert(uuid.into(), fingerprint);
        }
        match self.ended.get(message) {
            Some(End::Stopped { .. }) => return self.settle(message, value),
            Some(End::Aborted) => return Ok(Value::Null),
            Some(End::Settled(old)) => {
                ensure!(*old == signature(value), "conflicting Claude message");
                return Ok(Value::Null);
            }
            None => {}
        }
        let Some(stream) = &mut self.active else {
            return self.settle(message, value);
        };
        ensure!(stream.id == message, "Claude message identity mismatch");
        let joined = stream.text.get_or_insert_default();
        ensure!(joined.len() + value.len() <= MAX_TEXT, "message too large");
        joined.push_str(value);
        Ok(Value::Null)
    }

    fn settle(&mut self, message: &str, value: &str) -> Result<Value> {
        ensure!(
            self.ended.len() < MAX_MESSAGES || self.ended.contains_key(message),
            "too many assistant messages"
        );
        self.ended
            .insert(message.into(), End::Settled(signature(value)));
        Ok(event("message.completed", message, value))
    }
}
