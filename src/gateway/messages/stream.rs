use super::{MAX_INTEGER, Messages, STREAM, Step, blocks::Blocks};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeSet, mem, sync::Arc};

#[derive(PartialEq)]
enum Phase {
    AwaitStart,
    Content,
    AwaitStop,
    Complete,
    Failed,
    Finished,
}

/// An individual step of a Messages exchange. Its only public output during
/// streaming is validated text and the corresponding lifecycle events.
pub struct MessageStream {
    owner: Option<Arc<()>>,
    requested_model: String,
    committed: BTreeSet<String>,
    phase: Phase,
    model: Option<String>,
    blocks: Blocks,
    reason: String,
    input_usage: Value,
    output_usage: Value,
}

impl MessageStream {
    /// Parse standalone events without retaining history across steps.
    pub fn new(names: Vec<String>, thinking: bool) -> Self {
        Self::for_request(
            None,
            "",
            names.into_iter().collect(),
            BTreeSet::new(),
            thinking,
        )
    }

    pub(super) fn for_request(
        owner: Option<Arc<()>>,
        model: &str,
        names: BTreeSet<String>,
        committed: BTreeSet<String>,
        thinking: bool,
    ) -> Self {
        Self {
            owner,
            requested_model: model.into(),
            committed,
            phase: Phase::AwaitStart,
            model: None,
            blocks: Blocks::new(names, thinking),
            reason: String::new(),
            input_usage: Value::Null,
            output_usage: Value::Null,
        }
    }

    pub fn started(&self) -> bool {
        self.model.is_some()
    }

    pub fn done(&self) -> bool {
        matches!(self.phase, Phase::Complete | Phase::Finished)
    }

    pub fn complete(&self) -> bool {
        self.done()
    }

    pub fn truncated(&self) -> bool {
        matches!(self.reason.as_str(), "length" | "max_tokens")
    }

    /// Accept one decoded SSE event. A failed stream cannot resume or dispatch
    /// a call, but its reported model and any billable usage remain readable.
    pub fn feed(&mut self, event: Value) -> Result<Vec<Value>> {
        let result = self.parse(&event);
        if result.is_err() {
            self.phase = Phase::Failed;
        }
        result
    }

    fn parse(&mut self, event: &Value) -> Result<Vec<Value>> {
        let mut frames = Vec::new();
        let kind = event["type"].as_str().context(STREAM)?;
        match (&self.phase, kind) {
            (Phase::Failed | Phase::Finished, _) => bail!(STREAM),
            (_, "ping") => (),
            (Phase::AwaitStart, "message_start") => {
                frames.push(self.start(&event["message"])?);
                self.phase = Phase::Content;
            }
            (Phase::Content, "content_block_start") => self.blocks.start(event, &mut frames)?,
            (Phase::Content, "content_block_delta") => self.blocks.delta(event, &mut frames)?,
            (Phase::Content, "content_block_stop") => self.blocks.stop(event, &mut frames)?,
            (Phase::Content, "message_delta") => {
                frames.push(self.end(event)?);
                self.phase = Phase::AwaitStop;
            }
            (Phase::AwaitStop, "message_stop") => {
                self.phase = Phase::Complete;
                frames.push(json!({"type":"message_stop"}));
            }
            _ => bail!(STREAM),
        }
        Ok(frames)
    }

    fn start(&mut self, message: &Value) -> Result<Value> {
        let model = message["model"].as_str().context(STREAM)?;
        let id = message["id"].as_str().context(STREAM)?;
        ensure!(
            !model.is_empty()
                && message["role"] == "assistant"
                && message["content"].as_array().is_some_and(|c| c.is_empty()),
            STREAM
        );
        self.model = Some(model.into());
        self.input_usage = counters(&message["usage"])?;
        let mut public = json!({
            "type":"message", "id":id, "model":model, "role":"assistant", "content":[],
            "stop_reason":null, "stop_sequence":null
        });
        if !self.input_usage.is_null() {
            public["usage"] = self.input_usage.clone();
        }
        Ok(json!({"type":"message_start","message":public}))
    }

    fn end(&mut self, event: &Value) -> Result<Value> {
        ensure!(!self.blocks.open(), STREAM);
        let reason = event["delta"]["stop_reason"].as_str().context(STREAM)?;
        self.reason = reason.into();
        self.output_usage = counters(&event["usage"])?;
        if self.blocks.tool.is_some() {
            ensure!(reason == "tool_use", STREAM);
        } else {
            ensure!(
                self.blocks.has_text() && matches!(reason, "end_turn" | "stop_sequence"),
                STREAM
            );
        }
        let mut frame = json!({
            "type":"message_delta", "delta":{"stop_reason":reason,"stop_sequence":null}
        });
        if !self.output_usage.is_null() {
            frame["usage"] = self.output_usage.clone();
        }
        Ok(frame)
    }

    /// Gateway billing information, independent of tool arguments and text.
    pub fn receipt(&self) -> Value {
        let mut result = json!({});
        if let Some(model) = &self.model {
            result["reportedModel"] = json!(model);
        }
        if let (Some(input), Some(output)) = (
            self.input_usage.get("input_tokens"),
            self.output_usage.get("output_tokens"),
        ) {
            let mut usage = json!({"inputTokens":input,"outputTokens":output});
            if let Some(read) = self.input_usage.get("cache_read_input_tokens") {
                usage["cacheReadTokens"] = read.clone();
            }
            if let Some(write) = self.input_usage.get("cache_creation_input_tokens") {
                usage["cacheWriteTokens"] = write.clone();
            }
            result["usage"] = usage;
        }
        result
    }

    /// Only a complete step can publish a tool call. The host may discard it
    /// (e.g. on an interrupt). Only calls present in the next request count
    /// as committed for the purposes of duplicate call detection.
    pub fn finish(&mut self, history: &mut Messages) -> Result<Value> {
        ensure!(self.phase == Phase::Complete, STREAM);
        if let Some(owner) = &self.owner {
            ensure!(
                Arc::ptr_eq(owner, &history.owner),
                "Mismatched Messages history"
            );
        }
        self.phase = Phase::Failed;
        let mut calls = Vec::new();
        if let Some(tool) = &self.blocks.tool {
            ensure!(
                !self.committed.contains(&tool.id),
                "Repeated Messages tool id"
            );
            let call = tool.call()?;
            if self.owner.is_some() {
                let mut block = call.clone();
                block["type"] = json!("tool_use");
                let step = Step {
                    model: self.requested_model.clone(),
                    call: block,
                    private: mem::take(&mut self.blocks.private),
                };
                history.steps.retain(|id, _| self.committed.contains(id));
                history.steps.insert(tool.id.clone(), step);
            }
            calls.push(call);
        }
        self.phase = Phase::Finished;
        let mut result = json!({
            "model":self.model, "calls":calls, "text":self.blocks.text, "stopReason":self.reason
        });
        if let Some(usage) = self.receipt().get("usage") {
            result["usage"] = usage.clone();
        }
        Ok(result)
    }
}

// Never echo arbitrary provider metadata in a worker event or usage receipt.
fn counters(raw: &Value) -> Result<Value> {
    if raw.is_null() {
        return Ok(Value::Null);
    }
    ensure!(raw.is_object(), STREAM);
    let mut usage = json!({});
    for key in [
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    ] {
        if let Some(value) = raw.get(key).filter(|value| !value.is_null()) {
            ensure!(value.as_u64().is_some_and(|n| n <= MAX_INTEGER), STREAM);
            usage[key] = value.clone();
        }
    }
    Ok(usage)
}
