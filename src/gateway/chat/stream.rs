use super::{
    Chat, KnownCall,
    events::Events,
    tools::{self, Approved, Calls},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::sync::Arc;

const INVALID: &str = "invalid Chat Completions stream";

fn count(value: &Value) -> Option<u64> {
    value.as_u64().filter(|&n| n < (1 << 53))
}

// A missing usage breakdown differs from an explicit zero cached-token count.
fn usage(raw: &Value) -> Option<Value> {
    let input = count(&raw["prompt_tokens"])?;
    let output = count(&raw["completion_tokens"])?;
    let total = if raw["total_tokens"].is_null() {
        count(&Value::from(input + output))?
    } else {
        count(&raw["total_tokens"])?
    };
    let mut tokens = json!({"input_tokens":input, "output_tokens":output, "total_tokens":total});
    let mut cached = &raw["prompt_tokens_details"]["cached_tokens"];
    if cached.is_null() {
        cached = &raw["prompt_cache_hit_tokens"];
    }
    if !cached.is_null() {
        let cached = count(cached).filter(|&n| n <= input)?;
        tokens["input_tokens_details"] = json!({"cached_tokens":cached});
    }
    Some(tokens)
}

enum Finish {
    Stop,
    Tools,
    Incomplete(&'static str),
}

/// The Chat Completions decoder emits text immediately and holds all tool
/// arguments until the entire batch validates at the end of the stream.
pub struct ChatStream {
    owner: Arc<()>,
    messages: Vec<Value>,
    approved: Approved,
    events: Events,
    calls: Calls,
    text: String,
    reasoning: String,
    receipt: Value,
    finish: Option<Finish>,
    closed: bool,
}

impl ChatStream {
    pub(super) fn new(owner: Arc<()>, messages: Vec<Value>, approved: Approved) -> Self {
        Self {
            owner,
            messages,
            approved,
            events: Events::new(),
            calls: Calls::new(),
            text: String::new(),
            reasoning: String::new(),
            receipt: json!({}),
            finish: None,
            closed: false,
        }
    }

    /// Provider-reported model and Responses-shaped usage, even if the
    /// stream later fails. Never includes private reasoning or diagnostics.
    pub fn receipt(&self) -> Value {
        self.receipt.clone()
    }

    /// Feed one decoded data event. A malformed event closes the exchange so
    /// subsequent deltas cannot turn partially validated arguments into calls.
    pub fn feed(&mut self, chunk: Value) -> Result<Vec<Value>> {
        ensure!(!self.closed, INVALID);
        self.closed = true;
        if self.receipt["model"].is_null()
            && let Some(model) = chunk["model"].as_str().filter(|s| !s.is_empty())
        {
            self.receipt["model"] = model.into();
        }
        let billed = !chunk["usage"].is_null();
        if billed {
            if let Some(tokens) = usage(&chunk["usage"]) {
                self.receipt["usage"] = tokens;
            } else if let Some(fields) = self.receipt.as_object_mut() {
                fields.remove("usage");
            }
        }
        if !chunk["error"].is_null() || chunk["type"] == "error" {
            return Ok(vec![json!({"type":"error","response":self.receipt})]);
        }
        let choices = &chunk["choices"];
        if billed && (choices.is_null() || choices.as_array().is_some_and(Vec::is_empty)) {
            self.closed = false;
            return Ok(vec![]);
        }
        let [choice] = choices.as_array().context(INVALID)?.as_slice() else {
            bail!(INVALID);
        };
        ensure!(
            self.finish.is_none()
                && choice.is_object()
                && (choice["index"].is_null() || choice["index"] == 0),
            INVALID
        );
        let delta = &choice["delta"];
        ensure!(delta.is_null() || delta.is_object(), INVALID);
        ensure!(
            delta["role"].is_null() || delta["role"] == "assistant",
            INVALID
        );
        let mut out = vec![];
        self.events.start(&mut out, &self.receipt);
        if !self.approved.is_empty()
            && let Some(reasoning) = delta["reasoning_content"].as_str()
        {
            self.reasoning.push_str(reasoning);
        }
        if !delta["content"].is_null() {
            let text = delta["content"].as_str().context(INVALID)?;
            if !text.is_empty() {
                self.events.delta(&mut out, self.text.is_empty(), text);
                self.text.push_str(text);
            }
        }
        if !delta["tool_calls"].is_null() {
            for part in delta["tool_calls"].as_array().context(INVALID)? {
                tools::collect(&mut self.calls, part)?;
            }
        }
        if !choice["finish_reason"].is_null() {
            self.finish = Some(match choice["finish_reason"].as_str() {
                Some("stop") => Finish::Stop,
                Some("tool_calls") => Finish::Tools,
                Some("length") => Finish::Incomplete("max_output_tokens"),
                Some("content_filter") => Finish::Incomplete("content_filter"),
                _ => bail!(INVALID),
            });
        }
        self.closed = false;
        Ok(out)
    }

    /// Set marker only for a chat-mode `[DONE]` marker. EOF alone cannot
    /// complete a stream without an explicit finish reason.
    pub fn end(&mut self, marker: bool, history: &mut Chat) -> Result<Vec<Value>> {
        ensure!(
            !self.closed && Arc::ptr_eq(&self.owner, &history.owner),
            INVALID
        );
        self.closed = true;
        let finish = self.finish.take().or(marker.then_some(Finish::Stop));
        let incomplete = match finish {
            Some(Finish::Incomplete(reason)) => Some(reason),
            Some(Finish::Tools) if !self.calls.is_empty() => None,
            Some(Finish::Stop) if !self.text.is_empty() && self.calls.is_empty() => None,
            _ => bail!(INVALID),
        };
        let items = if incomplete.is_some() {
            vec![]
        } else {
            let batch = tools::validate(&self.calls, &self.approved)?;
            self.remember(history, batch.worker_ids);
            batch.items
        };
        Ok(self
            .events
            .finish(self.receipt(), &self.text, items, incomplete))
    }

    fn remember(&mut self, history: &mut Chat, worker_ids: Vec<String>) {
        let mut row = json!({"role":"assistant","content":null});
        if !self.text.is_empty() {
            row["content"] = self.text.clone().into();
        }
        if !worker_ids.is_empty() {
            let reasoning = if self.reasoning.is_empty() {
                None
            } else {
                row["reasoning_content"] = self.reasoning.clone().into();
                Some(Arc::<str>::from(std::mem::take(&mut self.reasoning)))
            };
            let mut calls = Vec::with_capacity(worker_ids.len());
            for (call, worker_id) in self.calls.values().zip(worker_ids) {
                calls.push(call.history());
                history.calls.insert(
                    worker_id,
                    KnownCall {
                        original: call.id.clone(),
                        reasoning: reasoning.clone(),
                    },
                );
            }
            row["tool_calls"] = Value::Array(calls);
        }
        self.messages.push(row);
        history.previous = Some((self.events.id.clone(), std::mem::take(&mut self.messages)));
    }
}
