//! One state per execution. The SDK adapters project only public text and
//! correlation fields. No raw packets, session identity or tool data live here.
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::hash::{DefaultHasher, Hash, Hasher};

mod claude;
mod dsh;
#[cfg(test)]
mod tests;

const MAX_MESSAGES: usize = 8192;
const MAX_TEXT: usize = 2 * 1024 * 1024;

#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    Dsh(dsh::Messages),
    Claude(claude::Messages),
    Invalid,
    Closed,
}

impl State {
    pub fn call(&mut self, op: &str, arg: Value) -> Result<Value> {
        if op == "cancel" {
            *self = Self::Closed;
            return Ok(Value::Null);
        }
        if op == "verify" || op == "claude.finish" {
            let complete = match &*self {
                Self::Invalid => false,
                Self::Idle | Self::Closed => true,
                Self::Dsh(messages) => op == "verify" && messages.complete(),
                Self::Claude(messages) => op == "claude.finish" && messages.complete(&arg),
            };
            *self = if complete {
                Self::Closed
            } else {
                Self::Invalid
            };
            return Ok(Value::Bool(complete));
        }
        if matches!(self, Self::Idle) {
            *self = match op.split_once('.') {
                Some(("dsh", _)) => Self::Dsh(Default::default()),
                Some(("claude", _)) => Self::Claude(Default::default()),
                _ => Self::Invalid,
            };
        }
        // Callback errors may be swallowed by a vendor SDK. A conflicting
        // observation must still prevent a successful turn verification.
        match self {
            Self::Dsh(messages) => messages.call(op, &arg),
            Self::Claude(messages) => messages.call(op, &arg),
            Self::Closed => Ok(Value::Null),
            _ => bail!("invalid settlement"),
        }
        .inspect_err(|_| *self = Self::Invalid)
    }
}

fn id(value: &Value) -> Result<&str> {
    let Some(s) = value.as_str() else {
        bail!("missing message identity")
    };
    ensure!(
        !s.trim().is_empty() && s.encode_utf16().count() <= 512,
        "invalid message identity"
    );
    Ok(s)
}

fn text(arg: &Value) -> Result<&str> {
    let Some(s) = arg["text"].as_str() else {
        bail!("missing message text")
    };
    ensure!(s.len() <= MAX_TEXT, "message too large");
    Ok(s)
}

// Detect conflicting replays without retaining a completed transcript.
fn signature(value: impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

fn event(kind: &str, message_id: &str, text: &str) -> Value {
    json!([kind, { "messageId": message_id, "role": "assistant", "text": text }])
}
