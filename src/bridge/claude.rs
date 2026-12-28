//! Private, session-bound Claude observations. Never deserialize arbitrary SDK
//! objects, include provider errors in a diagnostic or expose child transcripts.
use super::{bounded, limit, tools::Tools};
use crate::session::Session;
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(
    tag = "type",
    content = "data",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Notice {
    ApiError {
        code: String,
    },
    TaskStarted {
        task_id: String,
        agent_id: Option<String>,
        background: Option<bool>,
    },
    TaskProgress {
        task_id: String,
        call_id: Option<String>,
        description: Option<String>,
        last_tool_name: Option<String>,
    },
    TaskNotification {
        task_id: String,
        status: Option<String>,
    },
    ToolProgress {
        call_id: String,
        description: Option<String>,
        tool_name: Option<String>,
        elapsed_seconds: Option<u64>,
    },
}

#[derive(Default)]
pub(super) struct NativeActivity {
    tasks: HashMap<String, Task>,
}

#[derive(Default)]
struct Task {
    started: bool,
    updated: bool,
    ended: bool,
    progress: Option<(String, String)>,
}

fn valid(value: &Option<String>, size: usize) -> bool {
    value.as_deref().is_none_or(|s| bounded(s, size))
}

impl NativeActivity {
    pub(super) async fn observe(
        &mut self,
        s: &Session,
        tools: &mut Tools,
        session: &str,
        mut frame: Value,
    ) -> Result<()> {
        ensure!(
            frame["sessionId"] == session,
            "Claude session identity mismatch"
        );
        let envelope = frame.as_object_mut().expect("checked session field");
        envelope.remove("op");
        envelope.remove("sessionId");
        let notice: Notice =
            serde_json::from_value(frame).map_err(|_| anyhow::anyhow!("invalid Claude notice"))?;
        let id = match &notice {
            Notice::ApiError { code } => {
                ensure!(
                    bounded(code, 64) && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
                    "invalid Claude API error"
                );
                // Only documented SDKAssistantMessageError codes are public.
                // Lowercase arbitrary text is still provider-controlled data.
                let code = match code.as_str() {
                    known @ ("authentication_failed"
                    | "oauth_org_not_allowed"
                    | "account_on_hold"
                    | "verification_required"
                    | "billing_error"
                    | "rate_limit"
                    | "overloaded"
                    | "invalid_request"
                    | "model_not_found"
                    | "server_error"
                    | "max_output_tokens"
                    | "cloud_credential_error") => known,
                    _ => "unknown",
                };
                s.emit(
                    "diagnostic",
                    json!({
                        "code":format!("claude.{code}"), "severity":"error",
                        "message":format!("Claude API request failed ({code})."),
                    }),
                )
                .await?;
                return Ok(());
            }
            Notice::TaskStarted {
                task_id, agent_id, ..
            } => {
                ensure!(valid(agent_id, 512), "invalid Claude agent ID");
                task_id
            }
            Notice::TaskNotification { task_id, status } => {
                ensure!(valid(status, 64), "invalid Claude task status");
                task_id
            }
            Notice::TaskProgress {
                task_id,
                call_id,
                description,
                last_tool_name,
            } => {
                ensure!(
                    valid(call_id, 512) && valid(description, 512) && valid(last_tool_name, 512),
                    "invalid Claude task progress"
                );
                task_id
            }
            Notice::ToolProgress {
                call_id,
                description,
                tool_name,
                elapsed_seconds,
            } => {
                ensure!(
                    bounded(call_id, 512)
                        && valid(description, 512)
                        && valid(tool_name, 512)
                        && elapsed_seconds.is_none_or(|n| n <= MAX_SAFE),
                    "invalid Claude tool progress"
                );
                let label = description
                    .as_deref()
                    .or(tool_name.as_deref())
                    .unwrap_or("工具执行中");
                let message =
                    elapsed_seconds.map_or_else(|| label.to_owned(), |n| format!("{label} · {n}s"));
                return progress(s, tools, call_id, &message).await;
            }
        };
        ensure!(bounded(id, 512), "invalid Claude task ID");
        if self.tasks.len() >= 2048 && !self.tasks.contains_key(id) {
            return Ok(());
        }
        let task = self.tasks.entry(id.clone()).or_default();
        if task.ended {
            return Ok(());
        }
        let mut data = json!({"nativeChildId":id, "status":"running"});
        match notice {
            Notice::TaskStarted {
                agent_id,
                background,
                ..
            } => {
                if task.started || task.updated {
                    return Ok(());
                }
                task.started = true;
                data["phase"] = json!("started");
                if let Some(agent) = agent_id {
                    data["agentId"] = Value::String(agent);
                }
                if background == Some(true) {
                    data["background"] = json!(true);
                }
            }
            Notice::TaskProgress {
                task_id,
                call_id,
                description,
                last_tool_name,
            } => {
                let update = description
                    .or(last_tool_name)
                    .map(|message| (call_id.unwrap_or(task_id), message));
                if task.updated && task.progress == update {
                    return Ok(());
                }
                if let Some((id, message)) = &update {
                    progress(s, tools, id, message).await?;
                }
                task.progress = update;
                task.updated = true;
                data["phase"] = json!("updated");
            }
            Notice::TaskNotification { status, .. } => {
                task.ended = true;
                task.progress = None;
                data["phase"] = json!("ended");
                data["status"] = json!(match status.as_deref() {
                    Some("completed") => "succeeded",
                    Some("failed") => "failed",
                    Some("stopped") => "interrupted",
                    _ => "unknown",
                });
            }
            Notice::ApiError { .. } | Notice::ToolProgress { .. } => unreachable!(),
        }
        s.emit("delegation.observed", data).await?;
        Ok(())
    }
}

async fn progress(s: &Session, tools: &mut Tools, id: &str, message: &str) -> Result<()> {
    let mut data = json!({"callId":id,"message":message});
    if tools.observe("tool.progress", &mut data)? {
        s.emit("tool.progress", data).await?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Finish {
    claude_subtype: String,
    is_error: bool,
    stop_reason: Option<String>,
    usage: Usage,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Usage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
}

pub(super) async fn finish(s: &Session, result: Value) -> Result<&'static str> {
    let f: Finish =
        serde_json::from_value(result).map_err(|_| anyhow::anyhow!("invalid Claude finish"))?;
    ensure!(
        bounded(&f.claude_subtype, 64) && valid(&f.stop_reason, 64),
        "invalid Claude result tag"
    );
    let mut counts = serde_json::Map::new();
    for (key, value) in [
        ("input", f.usage.input_tokens),
        ("output", f.usage.output_tokens),
        ("cacheRead", f.usage.cache_read_input_tokens),
        ("cacheWrite", f.usage.cache_creation_input_tokens),
    ] {
        if let Some(n) = value {
            ensure!(n <= MAX_SAFE, "invalid Claude usage");
            counts.insert(key.into(), Value::String(n.to_string()));
        }
    }
    if !counts.is_empty() {
        s.emit(
            "usage.observed",
            json!({
                "observationId":"claude-turn", "revision":1,
                "scope":"run", "mode":"snapshot", "counts":counts,
            }),
        )
        .await?;
    }
    // Only the final result is authoritative. A synthetic assistant error or
    // stop during a streaming retry must not close the turn.
    match (f.claude_subtype.as_str(), f.stop_reason.as_deref()) {
        ("error_max_budget_usd", _) => limit(s, "answer.incomplete.budget").await,
        ("error_max_turns", _) => limit(s, "answer.incomplete.turns").await,
        (_, Some("max_tokens" | "length")) => limit(s, "answer.incomplete.length").await,
        (_, Some("model_context_window_exceeded")) => limit(s, "answer.incomplete.context").await,
        ("success", _) if !f.is_error => Ok("succeeded"),
        _ => Ok("failed"),
    }
}
