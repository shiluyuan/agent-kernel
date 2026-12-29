//! One v1 rendering plan for native hosts and SDKs. The adapter encodes
//! historical tool values locally. Wasm receives lengths and role tags only.
use anyhow::{Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const MAX_SEGMENTS: usize = 4096;
pub const SEGMENT_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy)]
enum Field {
    Id,
    Text(usize),
    Json,
}
type Part = (&'static str, &'static str, Field, bool);
use Field::*;

const KINDS: &[(&str, &[Part])] = &[
    (
        "message",
        &[
            ("content", "", Text(SEGMENT_BYTES), false),
            ("agentId", "", Id, true),
        ],
    ),
    (
        "prompt-injection",
        &[("content", "[用户即时补充]\n", Text(SEGMENT_BYTES), false)],
    ),
    (
        "tool-call",
        &[
            ("name", "[工具调用]\n名称: ", Id, false),
            ("callId", "\n调用 ID: ", Id, false),
            ("input", "\n参数:\n", Json, false),
        ],
    ),
    (
        "tool-result",
        &[
            ("callId", "[工具结果]\n调用 ID: ", Id, false),
            ("status", "\n状态: ", Id, false),
            ("output", "\n结果:\n", Json, false),
        ],
    ),
    (
        "approval",
        &[
            ("requestId", "[审批记录]\n请求 ID: ", Id, false),
            ("status", "\n状态: ", Id, false),
            ("summary", "\n说明: ", Text(4096), true),
        ],
    ),
    (
        "file-diff",
        &[
            ("path", "[文件变更]\n路径: ", Id, false),
            ("status", "\n状态: ", Id, true),
            ("summary", "\n摘要: ", Text(4096), true),
            ("diff", "\n差异:\n", Text(SEGMENT_BYTES), true),
        ],
    ),
    (
        "artifact",
        &[
            ("ref", "[产物引用]\n引用: ", Id, false),
            ("label", "\n名称: ", Text(4096), true),
            ("mediaType", "\n类型: ", Text(256), true),
        ],
    ),
];

fn template(kind: &str) -> Result<&'static [Part]> {
    KINDS
        .iter()
        .find(|(k, _)| *k == kind)
        .map(|(_, p)| *p)
        .ok_or_else(|| anyhow::anyhow!("unsupported transcript segment kind"))
}

pub struct Message {
    pub role: String,
    pub content: String,
    pub agent_id: Option<String>,
}

#[derive(Serialize)]
struct Layout<'a> {
    role: &'a str,
    parts: Vec<(&'static str, &'static str)>,
    agent: bool,
}

fn plan<'a>(kind: &str, role: Option<&'a str>, facts: &Value) -> Result<Layout<'a>> {
    let role = match kind {
        "prompt-injection" => "user",
        "message" => match role {
            Some(role @ ("user" | "assistant")) => role,
            _ => bail!("message.role must be user or assistant"),
        },
        _ => "assistant",
    };
    let mut pieces = vec![];
    let mut agent = false;
    for &(key, prefix, field, optional) in template(kind)? {
        if optional && facts.get(key).is_none() {
            continue;
        }
        let max = match field {
            Id => 256,
            Text(n) => n,
            Json => SEGMENT_BYTES,
        };
        let v = &facts[key];
        ensure!(
            v.as_u64().is_some_and(|n| n <= max as u64),
            "{kind}.{key} must be a string of at most {max} characters"
        );
        if matches!(field, Id) {
            ensure!(v != 0, "{kind}.{key} must not be empty")
        }
        if key == "agentId" {
            agent = true;
        } else {
            pieces.push((prefix, key));
        }
    }
    Ok(Layout {
        role,
        parts: pieces,
        agent,
    })
}

/// The native Host supplies its existing canonical encoder. SDKs keep their
/// historical JSON.stringify insertion order, including nested tool results.
pub fn render(segment: &Value, encode: fn(&Value) -> Result<String>) -> Result<Message> {
    let kind = segment["kind"].as_str().unwrap_or_default();
    let mut facts = json!({});
    let mut values = BTreeMap::new();
    for &(key, _, field, optional) in template(kind)? {
        if optional && segment.get(key).is_none() {
            continue;
        }
        let value = &segment[key];
        let text = match field {
            Json if key == "input" && value.is_null() => "{}".into(),
            Json => encode(value)?,
            _ => value
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("INVALID_TRANSCRIPT text field"))?
                .to_owned(),
        };
        let size = match field {
            Json => text.len(),
            Id if text.trim().is_empty() => 0,
            _ => text.encode_utf16().count(),
        };
        facts[key] = size.into();
        values.insert(key, text);
    }
    let layout = plan(kind, segment["role"].as_str(), &facts)?;
    let mut content = String::new();
    for (prefix, key) in layout.parts {
        content.push_str(prefix);
        content.push_str(&values[key]);
    }
    Ok(Message {
        role: layout.role.into(),
        content,
        agent_id: values.remove("agentId"),
    })
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    match op {
        "schema" => Ok(Value::Object(
            KINDS
                .iter()
                .map(|(kind, parts)| {
                    (
                        (*kind).into(),
                        Value::Object(
                            parts
                                .iter()
                                .map(|(key, _, field, _)| {
                                    (
                                        (*key).into(),
                                        match field {
                                            Json => "json",
                                            Id => "id",
                                            _ => "text",
                                        }
                                        .into(),
                                    )
                                })
                                .collect(),
                        ),
                    )
                })
                .collect(),
        )),
        "plan" => {
            let Some(rows) = arg.as_array().filter(|rows| rows.len() <= MAX_SEGMENTS) else {
                bail!("invalid transcript")
            };
            let mut plans = Vec::with_capacity(rows.len());
            for r in rows {
                match plan(
                    r["kind"].as_str().unwrap_or_default(),
                    r["role"].as_str(),
                    &r["facts"],
                ) {
                    Ok(layout) => plans.push(layout),
                    Err(e) => return Ok(json!({"error":e.to_string()})),
                }
            }
            Ok(serde_json::to_value(plans)?)
        }
        _ => bail!("invalid transcript operation"),
    }
}
