use super::opaque_id;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Kind {
    Function,
    Patch,
}

pub(super) type Approved = BTreeMap<String, Kind>;

/// The only supported freeform tool travels as a single JSON string property.
pub(super) fn declare(payload: &mut Value, body: &Value, tools: &[Value]) -> Result<Approved> {
    let mut approved = Approved::new();
    if tools.is_empty() {
        return Ok(approved);
    }
    let mut declarations = Vec::with_capacity(tools.len());
    for tool in tools {
        let name = tool["name"].as_str().context("invalid tool name")?;
        let mut function = json!({"name":name});
        let kind = match tool["type"].as_str() {
            Some("custom") if name == "apply_patch" => {
                let description = tool["description"].as_str().unwrap_or_default();
                function["description"] = format!(
                    "{description} Provide a complete *** Begin Patch ... *** End Patch document as input."
                ).into();
                function["parameters"] = json!({
                    "type":"object", "properties":{"input":{"type":"string"}},
                    "required":["input"], "additionalProperties":false
                });
                Kind::Patch
            }
            Some("function") => {
                for key in ["description", "parameters"] {
                    if let Some(value) = tool.get(key) {
                        function[key] = value.clone();
                    }
                }
                Kind::Function
            }
            _ => bail!("invalid tool declaration"),
        };
        ensure!(
            !name.is_empty() && approved.insert(name.into(), kind).is_none(),
            "invalid tool declaration"
        );
        declarations.push(json!({"type":"function","function":function}));
    }
    payload["tools"] = Value::Array(declarations);
    let choice = &body["tool_choice"];
    if !choice.is_null() {
        payload["tool_choice"] = if matches!(choice.as_str(), Some("none" | "auto" | "required")) {
            choice.clone()
        } else {
            ensure!(
                tools
                    .iter()
                    .any(|t| t["name"] == choice["name"] && t["type"] == choice["type"]),
                "unknown tool choice"
            );
            json!({"type":"function","function":{"name":choice["name"]}})
        };
    }
    if let Some(parallel) = body["parallel_tool_calls"].as_bool() {
        payload["parallel_tool_calls"] = parallel.into();
    }
    Ok(approved)
}

// Match the worker's UTF-16 limits while counting each delta only once.
#[derive(Default)]
struct Fragment {
    value: String,
    units: usize,
}

impl Fragment {
    fn append(&mut self, delta: &Value, limit: usize) -> Result<()> {
        if !delta.is_null() {
            let text = delta.as_str().context("invalid tool delta")?;
            self.units += text.encode_utf16().count();
            ensure!(self.units <= limit, "tool delta too large");
            self.value.push_str(text);
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Call {
    pub id: String,
    name: Fragment,
    args: Fragment,
}

pub(super) type Calls = BTreeMap<u64, Call>;

pub(super) fn collect(calls: &mut Calls, part: &Value) -> Result<()> {
    let index = if part["index"].is_null() {
        0
    } else {
        part["index"].as_u64().context("invalid tool index")?
    };
    ensure!(
        part.is_object() && index < 128 && (part["type"].is_null() || part["type"] == "function"),
        "invalid tool delta"
    );
    let call = calls.entry(index).or_default();
    if !part["id"].is_null() {
        let id = part["id"].as_str().context("invalid tool id")?;
        ensure!(
            id.len() <= 256 && (call.id.is_empty() || id == call.id),
            "invalid tool id"
        );
        id.clone_into(&mut call.id);
    }
    let function = &part["function"];
    ensure!(
        function.is_null() || function.is_object(),
        "invalid tool delta"
    );
    call.name.append(&function["name"], 256)?;
    call.args.append(&function["arguments"], 256 * 1024)
}

impl Call {
    pub fn history(&self) -> Value {
        json!({
            "id":self.id, "type":"function",
            "function":{"name":self.name.value,"arguments":self.args.value}
        })
    }

    fn item(&self, approved: &Approved) -> Result<(String, Value)> {
        let name = &self.name.value;
        let kind = approved.get(name).context("unknown tool")?;
        ensure!(
            !self.id.is_empty() && self.id.bytes().all(|b| b.is_ascii_graphic()),
            "invalid tool id"
        );
        let args = &self.args.value;
        let input: Value =
            serde_json::from_str(args).map_err(|_| anyhow::anyhow!("invalid tool arguments"))?;
        let object = input.as_object().context("invalid tool arguments")?;

        // DSH can rewrite punctuation such as ':' on replay. Use a worker-safe
        // ID on that side of the boundary, retaining the provider ID in Chat.
        let worker_id = if self.id.len() <= 64
            && !self.id.ends_with('_')
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            self.id.clone()
        } else {
            format!("call_{}", opaque_id())
        };
        let mut item = json!({"name":name,"call_id":worker_id,"status":"completed"});
        if *kind == Kind::Patch {
            ensure!(
                object.len() == 1 && input["input"].is_string(),
                "invalid patch arguments"
            );
            item["type"] = "custom_tool_call".into();
            item["id"] = format!("ctc_{}", opaque_id()).into();
            item["input"] = input["input"].clone();
        } else {
            item["type"] = "function_call".into();
            item["id"] = format!("fc_{}", opaque_id()).into();
            item["arguments"] = args.clone().into();
        }
        Ok((worker_id, item))
    }
}

pub(super) struct Batch {
    pub worker_ids: Vec<String>,
    pub items: Vec<Value>,
}

pub(super) fn validate(calls: &Calls, approved: &Approved) -> Result<Batch> {
    let mut ids = BTreeSet::new();
    let mut worker_ids = Vec::with_capacity(calls.len());
    let mut items = Vec::with_capacity(calls.len());
    for call in calls.values() {
        ensure!(ids.insert(&call.id), "duplicate tool id");
        let (worker_id, item) = call.item(approved)?;
        worker_ids.push(worker_id);
        items.push(item);
    }
    let mut workers = BTreeSet::new();
    ensure!(
        worker_ids.iter().all(|id| workers.insert(id)),
        "duplicate worker id"
    );
    Ok(Batch { worker_ids, items })
}
