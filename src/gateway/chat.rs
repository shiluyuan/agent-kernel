//! Adapt Responses requests and Chat Completions deltas on a single worker route.
//! The route supplies approved declarations, a capped output budget and its own
//! reasoning effort. The worker cannot add arbitrary provider request fields.

use super::opaque_id;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};

mod events;
mod stream;
#[cfg(test)]
mod tests;
mod tools;

pub use stream::ChatStream;

struct KnownCall {
    original: String,
    reasoning: Option<Arc<str>>,
}

/// History belongs to one loopback route. Drop it when the route closes, even
/// if a worker process stays warm. Only completed responses advance history.
#[derive(Default)]
pub struct Chat {
    owner: Arc<()>,
    previous: Option<(String, Vec<Value>)>,
    calls: BTreeMap<String, KnownCall>,
}

fn text(content: &Value) -> Result<String> {
    if let Some(s) = content.as_str() {
        return Ok(s.into());
    }
    let parts = content.as_array().context("invalid Responses content")?;
    let mut result = String::new();
    for (i, part) in parts.iter().enumerate() {
        ensure!(
            matches!(
                part["type"].as_str(),
                Some("input_text" | "output_text" | "text")
            ),
            "unsupported Responses content"
        );
        if i > 0 {
            result.push('\n');
        }
        result.push_str(part["text"].as_str().context("invalid Responses text")?);
    }
    Ok(result)
}

fn modern_model(model: &str) -> bool {
    let model = model.to_ascii_lowercase();
    let model = model.strip_prefix("openai/").unwrap_or(&model);
    matches!(
        model.as_bytes(),
        [b'g', b'p', b't', b'-', b'5'..=b'9', ..] | [b'o', b'1'..=b'9', ..]
    )
}

impl Chat {
    /// Create a provider payload and an independent stream for this exchange.
    /// Pass this same history to [ChatStream::end] to commit a valid result.
    pub fn prepare(
        &self,
        body: &Value,
        tools: &[Value],
        instructions: &str,
        official_openai: bool,
        effort: Option<&str>,
    ) -> Result<(Value, ChatStream)> {
        let model = body["model"].as_str().context("missing model")?;
        let mut messages = match &body["previous_response_id"] {
            Value::Null => vec![],
            Value::String(id) if id.is_empty() => vec![],
            id => self
                .previous
                .as_ref()
                .filter(|(prev, _)| Some(prev.as_str()) == id.as_str())
                .context("unknown previous response")?
                .1
                .clone(),
        };
        match &body["input"] {
            Value::String(input) => messages.push(json!({"role":"user","content":input})),
            Value::Array(items) => {
                for item in items {
                    self.append(&mut messages, item)?;
                }
            }
            _ => bail!("invalid Responses input"),
        }

        // Instructions apply to this request only. A later incremental turn
        // may supply different instructions or reuse the host default.
        let system = match &body["instructions"] {
            value if value.is_null() || value == "" => {
                if messages.iter().any(|m| m["role"] == "system") || instructions.is_empty() {
                    None
                } else {
                    Some(instructions.to_owned())
                }
            }
            value => Some(text(value)?),
        };
        let mut wire = Vec::with_capacity(messages.len() + 1);
        if let Some(system) = system {
            wire.push(json!({"role":"system","content":system}));
        }
        wire.extend(messages.iter().cloned());
        let mut payload = json!({
            "model": model, "stream": true, "stream_options": {"include_usage":true}
        });
        payload["messages"] = Value::Array(wire);
        if let Some(limit) = body.get("max_output_tokens") {
            let key = if official_openai || modern_model(model) {
                "max_completion_tokens"
            } else {
                "max_tokens"
            };
            payload[key] = limit.clone();
        }
        if let Some(effort) = effort {
            super::effort::validate_effort(effort)?;
            payload["reasoning_effort"] = effort.into();
        }
        let approved = tools::declare(&mut payload, body, tools)?;
        Ok((
            payload,
            ChatStream::new(self.owner.clone(), messages, approved),
        ))
    }

    fn append(&self, messages: &mut Vec<Value>, item: &Value) -> Result<()> {
        match item["type"].as_str() {
            Some("reasoning" | "configuration_update") => {}
            Some("function_call" | "custom_tool_call") => {
                let id = item["call_id"].as_str().context("invalid tool history")?;
                let name = item["name"].as_str().context("invalid tool history")?;
                let args = if item["type"] == "function_call" {
                    item["arguments"]
                        .as_str()
                        .context("invalid historical arguments")?
                        .into()
                } else {
                    let input = item["input"].as_str().context("invalid historical input")?;
                    json!({"input":input}).to_string()
                };
                if !messages.last().is_some_and(|m| m["role"] == "assistant") {
                    messages.push(json!({"role":"assistant","content":null}));
                }
                let row = messages.last_mut().context("missing assistant message")?;
                if row["tool_calls"].is_null() {
                    row["tool_calls"] = json!([]);
                }
                let known = self.calls.get(id);
                let original = known.map_or(id, |c| c.original.as_str());
                row["tool_calls"]
                    .as_array_mut()
                    .context("invalid tool history")?
                    .push(json!({
                        "id":original, "type":"function", "function":{"name":name,"arguments":args}
                    }));
                if row["reasoning_content"].is_null()
                    && let Some(reasoning) = known.and_then(|c| c.reasoning.as_deref())
                {
                    row["reasoning_content"] = reasoning.into();
                }
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                let id = item["call_id"].as_str().context("invalid tool output")?;
                let original = self.calls.get(id).map_or(id, |c| c.original.as_str());
                messages.push(json!({
                    "role":"tool", "tool_call_id":original, "content":text(&item["output"])?
                }));
            }
            _ => {
                let role = match item["role"].as_str() {
                    Some("developer") => "system",
                    Some(role @ ("user" | "assistant" | "system")) => role,
                    _ => bail!("unsupported Responses item"),
                };
                messages.push(json!({"role":role,"content":text(&item["content"])?}));
            }
        }
        Ok(())
    }
}
