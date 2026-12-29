//! Validate Responses events before they reach a worker.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const INVALID: &str = "invalid Responses stream";

/// Subtract cache hits exactly once. Unknown values stay absent.
pub fn tokens(response: &Value) -> Option<Value> {
    let usage = &response["usage"];
    let count = |x: &Value| x.as_u64().filter(|n| *n < 1 << 53);
    let input = count(&usage["input_tokens"])?;
    let output = count(&usage["output_tokens"])?;
    let cached = &usage["input_tokens_details"]["cached_tokens"];
    let mut result = json!({"inputTokens":input,"outputTokens":output});
    if !cached.is_null() {
        let cached = count(cached).filter(|n| *n <= input)?;
        result["cacheReadTokens"] = cached.into();
        result["inputTokens"] = (input - cached).into();
    }
    if let Some(total) = count(&usage["total_tokens"]) {
        result["totalTokens"] = total.into()
    }
    Some(result)
}

pub(super) fn receipt(response: &Value) -> Value {
    let mut result = json!({});
    if let Some(model) = response["model"].as_str() {
        result["reportedModel"] = model.into()
    }
    if let Some(usage) = tokens(response) {
        result["usage"] = usage
    }
    result
}

pub fn allowed(event: &Value, tools: &[Value]) -> bool {
    let items = &event["response"]["output"];
    if !(items.is_null() || items.is_array()) {
        return false;
    }
    items
        .as_array()
        .into_iter()
        .flatten()
        .chain(event.get("item").filter(|v| !v.is_null()))
        .all(|item| {
            let kind = match item["type"].as_str() {
                Some("message" | "reasoning") => return true,
                Some("function_call") => "function",
                Some("custom_tool_call") => "custom",
                _ => return false,
            };
            item["namespace"].is_null()
                && item["name"].is_string()
                && tools
                    .iter()
                    .any(|tool| tool["type"] == kind && tool["name"] == item["name"])
        })
}

#[derive(Default)]
pub(super) struct Responses {
    pub accepted: bool,
    pub completed: bool,
    pub ended: bool,
    pub truncated: bool,
    pub receipt: Value,
    calls: BTreeMap<String, bool>,
}
impl Responses {
    pub fn accept(&mut self, event: &Value, tools: &[Value], strict: bool) -> Result<()> {
        let kind = event["type"].as_str().context(INVALID)?;
        ensure!(
            kind.strip_prefix("response.")
                .is_some_and(|suffix| !suffix.is_empty()
                    && suffix
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || matches!(b, b'.' | b'_'))),
            INVALID
        );
        if strict {
            ensure!(allowed(event, tools), INVALID);
            if kind == "response.output_item.added"
                && matches!(
                    event["item"]["type"].as_str(),
                    Some("function_call" | "custom_tool_call")
                )
            {
                let id = event["item"]["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .context(INVALID)?;
                ensure!(
                    self.calls
                        .insert(id.to_owned(), event["item"]["type"] == "custom_tool_call")
                        .is_none(),
                    INVALID
                );
            }
            let custom = kind.starts_with("response.custom_tool_call_input.");
            if custom || kind.starts_with("response.function_call_arguments.") {
                ensure!(
                    self.calls.get(event["item_id"].as_str().context(INVALID)?) == Some(&custom),
                    INVALID
                );
            }
        }
        let response = &event["response"];
        self.accepted |= match kind {
            "response.output_text.delta" => event["delta"].as_str().is_some_and(|s| !s.is_empty()),
            "response.created"
            | "response.in_progress"
            | "response.completed"
            | "response.incomplete" => {
                response["id"].as_str().is_some_and(|s| !s.is_empty())
                    && response["status"] != "failed"
            }
            _ => false,
        };
        if matches!(kind, "response.completed" | "response.incomplete") {
            self.receipt = receipt(response);
            self.ended = true;
            self.truncated = (kind == "response.incomplete" || response["status"] == "incomplete")
                && response["incomplete_details"]["reason"] == "max_output_tokens";
            self.completed = response.is_object()
                && kind == "response.completed"
                && (response.get("status").is_none() || response["status"] == "completed");
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn optional_event_item_may_be_null_but_never_an_undeclared_call() {
    assert!(allowed(
        &json!({"item":null, "response":{"output":[]}}),
        &[]
    ));
    assert!(!allowed(
        &json!({"item":{"type":"function_call","name":"unknown"}}),
        &[]
    ));
}
