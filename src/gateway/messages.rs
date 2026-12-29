//! Anthropic Messages. A history belongs to one turn at a single provider.
//! The host supplies tool declarations and executes calls. Signed content
//! stays here so only the upstream continuation can see it.

mod blocks;
mod stream;
#[cfg(test)]
mod tests;

use super::effort::{supported, validate_effort};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub use stream::MessageStream;

const REQUEST: &str = "Invalid Messages request";
const STREAM: &str = "Invalid Messages stream";
const MAX_INTEGER: u64 = (1 << 53) - 1;

#[derive(Default)]
pub struct Messages {
    owner: Arc<()>,
    steps: BTreeMap<String, Step>,
}

struct Step {
    model: String,
    call: Value,
    private: Vec<Value>,
}

impl Messages {
    /// Build a provider request from the host's selected model, capped token
    /// limit, system prompt and conversation. Never forward worker options.
    pub fn prepare(
        &self,
        body: &Value,
        tools: &[Value],
        mode: Option<&str>,
        effort: Option<&str>,
    ) -> Result<(Value, MessageStream)> {
        let model = body["model"].as_str().context(REQUEST)?;
        let limit = body["max_tokens"].as_u64().context(REQUEST)?;
        ensure!(
            !model.trim().is_empty()
                && body["stream"] == true
                && (1..=MAX_INTEGER).contains(&limit),
            REQUEST
        );
        let mut names = BTreeSet::new();
        for tool in tools {
            let name = tool["name"].as_str().context(REQUEST)?;
            ensure!(!name.is_empty() && names.insert(name.to_owned()), REQUEST);
        }
        let mut committed = BTreeSet::new();
        let rows = body["messages"].as_array().context(REQUEST)?;
        let messages = self.history(rows, model, &mut committed)?;
        let mut request = thinking(mode, effort, limit)?;
        let replay = matches!(
            request["thinking"]["type"].as_str(),
            Some("adaptive" | "enabled")
        );
        request["model"] = json!(model);
        request["stream"] = json!(true);
        request["max_tokens"] = json!(limit);
        request["messages"] = Value::Array(messages);
        if let Some(system) = body.get("system") {
            request["system"] = text_content(system)?;
        }
        if !tools.is_empty() {
            request["tools"] = Value::Array(tools.to_vec());
        }
        let stream =
            MessageStream::for_request(Some(self.owner.clone()), model, names, committed, replay);
        Ok((request, stream))
    }

    fn history(
        &self,
        rows: &[Value],
        model: &str,
        committed: &mut BTreeSet<String>,
    ) -> Result<Vec<Value>> {
        let mut messages = Vec::with_capacity(rows.len());
        let mut rows = rows.iter().filter(|row| row["role"] != "system");
        while let Some(row) = rows.next() {
            let role = row["role"].as_str().context(REQUEST)?;
            ensure!(matches!(role, "user" | "assistant"), REQUEST);
            let content = &row["content"];
            if role == "assistant" && content[0]["type"] == "tool_use" {
                let id = content[0]["id"].as_str().context(REQUEST)?;
                let step = self.steps.get(id).context(REQUEST)?;
                ensure!(
                    step.model == model
                        && committed.insert(id.to_owned())
                        && content.as_array().is_some_and(|blocks| blocks.len() == 1)
                        && content[0] == step.call,
                    REQUEST
                );
                let result = rows.next().context(REQUEST)?;
                let blocks = result["content"].as_array().context(REQUEST)?;
                ensure!(
                    result["role"] == "user"
                        && blocks.len() == 1
                        && blocks[0]["type"] == "tool_result"
                        && blocks[0]["tool_use_id"] == id
                        && blocks[0]["content"].is_string(),
                    REQUEST
                );
                let mut assistant = step.private.clone();
                assistant.push(step.call.clone());
                messages.push(json!({"role":"assistant", "content": assistant}));
                messages.push(json!({"role":"user", "content":[{
                    "type":"tool_result", "tool_use_id":id, "content":blocks[0]["content"]
                }]}));
            } else {
                messages.push(json!({"role":role, "content":text_content(content)?}));
            }
        }
        ensure!(
            messages.last().is_some_and(|m| m["role"] == "user"),
            REQUEST
        );
        Ok(messages)
    }
}

/// Validate a fresh worker transcript before the host consumes pending prompts.
/// Only the gateway can supply tool and private blocks on later exchanges.
pub fn worker_messages(rows: &[Value]) -> Result<Vec<Value>> {
    let mut messages = Vec::with_capacity(rows.len());
    for row in rows.iter().filter(|r| r["role"] != "system") {
        let role = row["role"].as_str().context(REQUEST)?;
        ensure!(matches!(role, "user" | "assistant"), REQUEST);
        messages.push(json!({"role":role,"content":text_content(&row["content"])?}));
    }
    ensure!(
        messages.last().is_some_and(|m| m["role"] == "user"),
        REQUEST
    );
    Ok(messages)
}

fn text_content(content: &Value) -> Result<Value> {
    if content.is_string() {
        return Ok(content.clone());
    }
    let mut blocks = Vec::new();
    for block in content.as_array().context(REQUEST)? {
        ensure!(
            block["type"] == "text" && block["text"].is_string(),
            REQUEST
        );
        blocks.push(json!({"type":"text", "text":block["text"]}));
    }
    Ok(Value::Array(blocks))
}

/// Translate the optional route policy to Messages provider fields.
pub fn thinking(mode: Option<&str>, effort: Option<&str>, limit: u64) -> Result<Value> {
    let (Some(mode), Some(effort)) = (mode, effort) else {
        return Ok(json!({}));
    };
    validate_effort(effort)?;
    const INVALID: &str = "Invalid Messages thinking budget";
    ensure!(supported(Some(mode)).contains(&effort), INVALID);
    match (mode, effort) {
        (_, "none") => Ok(json!({"thinking":{"type":"disabled"}})),
        ("adaptive", _) => {
            Ok(json!({"thinking":{"type":"adaptive"},"output_config":{"effort":effort}}))
        }
        ("budget", _) if limit > 1024 => {
            let target = match effort {
                "low" => 1024,
                "medium" => 2048,
                "high" => 4096,
                _ => bail!(INVALID),
            };
            // Reserve 1024 output tokens when possible, with the required
            // minimum of 1024 thinking tokens strictly below max_tokens.
            let budget = (limit - 1024).clamp(1024, target);
            Ok(json!({"thinking":{"type":"enabled", "budget_tokens":budget}}))
        }
        _ => bail!(INVALID),
    }
}
