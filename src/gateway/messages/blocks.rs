use super::{MAX_INTEGER, STREAM};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const TOOL: &str = "Invalid Messages tool call";

enum Block {
    Text,
    Thinking { thinking: String, signature: String },
    Redacted,
    Tool,
}

pub(super) struct Tool {
    pub id: String,
    name: String,
    arguments: String,
    units: usize,
}

impl Tool {
    fn start(block: &Value, names: &BTreeSet<String>) -> Result<Self> {
        let id = block["id"].as_str().context(TOOL)?;
        let name = block["name"].as_str().context(TOOL)?;
        ensure!(
            names.contains(name)
                && (1..=200).contains(&id.len())
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                && block["input"].as_object().is_some_and(|obj| obj.is_empty()),
            TOOL
        );
        Ok(Self {
            id: id.into(),
            name: name.into(),
            arguments: String::new(),
            units: 0,
        })
    }

    fn append(&mut self, delta: &Value) -> Result<()> {
        ensure!(delta["type"] == "input_json_delta", TOOL);
        let part = delta["partial_json"].as_str().context(TOOL)?;
        // Preserve the original host's UTF-16 code unit cap across fragments.
        self.units += part.encode_utf16().count();
        ensure!(self.units <= 256 * 1024, TOOL);
        self.arguments.push_str(part);
        Ok(())
    }

    // Never parse a partial tool draft. A later length stop can still report
    // billable tokens even when the last argument fragment is incomplete.
    pub fn call(&self) -> Result<Value> {
        let mut input: Value = serde_json::from_str(&self.arguments).ok().context(TOOL)?;
        ensure!(input.is_object(), TOOL);
        normalize_integers(&mut input);
        Ok(json!({"id": self.id, "name": self.name, "input": input}))
    }
}

// The host reserializes calls before replay. JS turns e.g. 1.0 into 1, which
// serde_json otherwise sees as a change to the original signed tool step.
fn normalize_integers(value: &mut Value) {
    match value {
        Value::Object(map) => map.values_mut().for_each(normalize_integers),
        Value::Array(items) => items.iter_mut().for_each(normalize_integers),
        Value::Number(n) if n.is_f64() => {
            if let Some(f) = n.as_f64()
                && f.fract() == 0.0
                && f.abs() <= MAX_INTEGER as f64
            {
                *value = Value::from(f as i64);
            }
        }
        _ => {}
    }
}

#[derive(Default)]
pub(super) struct Blocks {
    active: Option<Block>,
    allowed: BTreeSet<String>,
    replay: bool,
    index: u64,
    visible: u64,
    pub tool: Option<Tool>,
    pub private: Vec<Value>,
    pub text: String,
}

impl Blocks {
    pub fn new(allowed: BTreeSet<String>, thinking: bool) -> Self {
        Self {
            replay: thinking && !allowed.is_empty(),
            allowed,
            ..Self::default()
        }
    }

    pub fn open(&self) -> bool {
        self.active.is_some()
    }

    pub fn has_text(&self) -> bool {
        self.visible != 0
    }

    pub fn start(&mut self, event: &Value, frames: &mut Vec<Value>) -> Result<()> {
        ensure!(
            self.active.is_none() && self.tool.is_none() && event["index"] == self.index,
            STREAM
        );
        let block = &event["content_block"];
        self.active = Some(match block["type"].as_str() {
            Some("text") => {
                let text = block["text"].as_str().context(STREAM)?;
                frames.push(json!({
                    "type":"content_block_start", "index":self.visible,
                    "content_block":{"type":"text", "text":""}
                }));
                // Some gateways put the first characters in the start block.
                // Worker SDKs only consume text deltas.
                if !text.is_empty() {
                    self.text_delta(text, frames);
                }
                Block::Text
            }
            Some("tool_use") => {
                self.tool = Some(Tool::start(block, &self.allowed)?);
                Block::Tool
            }
            Some("thinking") => {
                let field = |key: &str| -> Result<String> {
                    let value = &block[key];
                    if !self.replay || value.is_null() {
                        return Ok(String::new());
                    }
                    Ok(value.as_str().context(STREAM)?.into())
                };
                Block::Thinking {
                    thinking: field("thinking")?,
                    signature: field("signature")?,
                }
            }
            Some("redacted_thinking") => {
                if self.replay {
                    let data = block["data"].as_str().context(STREAM)?;
                    self.private
                        .push(json!({"type":"redacted_thinking","data":data}));
                }
                Block::Redacted
            }
            _ => bail!(STREAM),
        });
        Ok(())
    }

    pub fn delta(&mut self, event: &Value, frames: &mut Vec<Value>) -> Result<()> {
        ensure!(event["index"] == self.index, STREAM);
        let delta = &event["delta"];
        match self.active.as_mut().context(STREAM)? {
            Block::Tool => self.tool.as_mut().context(TOOL)?.append(delta)?,
            Block::Text => {
                ensure!(delta["type"] == "text_delta", STREAM);
                self.text_delta(delta["text"].as_str().context(STREAM)?, frames);
            }
            Block::Thinking {
                thinking,
                signature,
            } => {
                let (target, field) = match delta["type"].as_str() {
                    Some("thinking_delta") => (thinking, "thinking"),
                    Some("signature_delta") => (signature, "signature"),
                    _ => bail!(STREAM),
                };
                if self.replay {
                    target.push_str(delta[field].as_str().context(STREAM)?);
                }
            }
            Block::Redacted => bail!(STREAM),
        }
        Ok(())
    }

    pub fn stop(&mut self, event: &Value, frames: &mut Vec<Value>) -> Result<()> {
        ensure!(event["index"] == self.index, STREAM);
        match self.active.take().context(STREAM)? {
            Block::Text => {
                frames.push(json!({"type":"content_block_stop", "index":self.visible}));
                self.visible += 1;
            }
            Block::Thinking {
                thinking,
                signature,
            } if self.replay => {
                self.private
                    .push(json!({"type":"thinking", "thinking":thinking, "signature":signature}));
            }
            _ => {}
        }
        self.index += 1;
        Ok(())
    }

    fn text_delta(&mut self, text: &str, frames: &mut Vec<Value>) {
        self.text.push_str(text);
        frames.push(json!({
            "type":"content_block_delta", "index":self.visible,
            "delta":{"type":"text_delta","text":text}
        }));
    }
}
