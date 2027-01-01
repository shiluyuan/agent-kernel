//! One projection per execution and epoch. Never infer a new call from a title
//! change or reopen a terminal call when an agent repeats a notification.
use crate::{session::Session, wire::FRAME_LIMIT};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, hash::BuildHasher};

#[derive(Default)]
pub(super) struct Tools {
    calls: HashMap<String, Call>,
    buffered: usize,
}

#[derive(Default)]
struct Call {
    program: Option<String>,
    title: Option<String>,
    published_name: Option<String>,
    sealed: bool,
    input: Option<u64>,
    last_observation: Option<u64>,
    seen: bool,
    started: bool,
    raw: Option<u64>,
    content: Option<u64>,
    output: Vec<u8>,
    terminal: Option<&'static str>,
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|v| !v.trim().is_empty())
}

async fn diagnostic(s: &Session, id: &str, code: &str, explanation: &str) -> Result<()> {
    s.emit(
        "diagnostic",
        json!({
            "code":code, "severity":"warning", "message":format!("ACP tool {id:?}: {explanation}")
        }),
    )
    .await?;
    Ok(())
}

impl Tools {
    pub(super) fn seal(&mut self, id: String) {
        self.calls.entry(id).or_default().sealed = true;
    }

    pub(super) async fn update(&mut self, s: &Session, u: &Value) -> Result<bool> {
        let id = text(&u["toolCallId"]).context("missing ACP tool id")?;
        ensure!(id.chars().count() <= 512, "ACP tool ID exceeds limit");
        // Fingerprints only detect repeated data and conflicting results.
        // No authorization or call identity depends on these values.
        let fingerprint = |value: &Value| self.calls.hasher().hash_one(value);
        let input = u.get("rawInput").filter(|v| !v.is_null()).map(fingerprint);
        let raw = u.get("rawOutput").filter(|v| !v.is_null()).map(fingerprint);
        let content = u.get("content").filter(|v| v.is_array()).map(fingerprint);
        let call = self.calls.entry(id.to_owned()).or_default();
        if let Some(program) = text(&u["name"]) {
            if call.program.as_deref().is_some_and(|p| p != program) {
                diagnostic(
                    s,
                    id,
                    "acp_tool_identity_conflict",
                    "ignored a conflicting tool name",
                )
                .await?;
                return Ok(false);
            }
            ensure!(
                program.chars().count() <= 512,
                "ACP tool name exceeds limit"
            );
            call.program.get_or_insert_with(|| program.to_owned());
        }
        let status = u["status"].as_str();
        let terminal = match status {
            Some("completed") => Some("succeeded"),
            Some("failed") => Some("failed"),
            _ => None,
        };
        if call.terminal.is_some() {
            if (status.is_some() && terminal != call.terminal)
                || (raw.is_some() && raw != call.raw)
                || (content.is_some() && content != call.content)
            {
                diagnostic(
                    s,
                    id,
                    "acp_tool_terminal_conflict",
                    "ignored a conflicting result or status",
                )
                .await?;
            }
            return Ok(false);
        }

        let title = text(&u["title"]).map(|v| v.chars().take(512).collect::<String>());
        let changed = title.is_some() && title != call.title;
        if changed {
            call.title = title;
        }
        let starting = status == Some("in_progress") && !call.started;
        let ready = input.is_some() && !call.sealed;
        let first = !call.seen;
        call.seen = true;
        if call.published_name.is_none() && (ready || starting || terminal.is_some()) {
            let name = call
                .program
                .as_deref()
                .or(call.title.as_deref())
                .unwrap_or("tool");
            call.published_name = Some(name.to_owned());
        }
        let name = &call.published_name;
        if ready {
            call.input = input;
            call.sealed = true;
            s.emit(
                "tool.input.ready",
                json!({"callId":id, "name":name, "input":u["rawInput"]}),
            )
            .await?;
        } else if input.is_some() && input != call.input && input != call.last_observation {
            call.last_observation = input;
            diagnostic(
                s,
                id,
                "acp_late_tool_input",
                "observed late input without changing the execution parameters",
            )
            .await?;
        }
        if starting {
            call.started = true;
            call.sealed = true;
            s.emit("tool.started", json!({"callId":id, "name":name}))
                .await?;
        }
        if call.started
            && (starting || changed)
            && let Some(title) = &call.title
            && (!starting || Some(title) != name.as_ref())
        {
            s.emit("tool.progress", json!({"callId":id,"message":title}))
                .await?;
        }

        // ACP updates replace whole collections. Explicit null and omission
        // preserve the previous field. A raw result takes priority over rich
        // text. Diff and terminal blocks have their own policy-gated events.
        let content_changed = content.is_some() && content != call.content;
        if content_changed {
            call.content = content;
            if s.enabled("file-diffs") {
                for (index, part) in u["content"].as_array().into_iter().flatten().enumerate() {
                    if part["type"] == "diff"
                        && let Some(after) = part["newText"].as_str()
                    {
                        crate::workspace::replacement(
                            s,
                            id,
                            index,
                            part["path"].as_str(),
                            part["oldText"].as_str(),
                            after,
                        )
                        .await?;
                    }
                }
            }
        }
        if raw.is_some() && raw != call.raw {
            call.raw = raw;
            self.buffered -= call.output.len();
            call.output = serde_json::to_vec(&u["rawOutput"])?;
            self.buffered += call.output.len();
        } else if call.raw.is_none() && content_changed {
            let blocks = u["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|part| part["type"] == "content")
                .collect::<Vec<_>>();
            self.buffered -= call.output.len();
            call.output = serde_json::to_vec(&blocks)?;
            self.buffered += call.output.len();
        }
        if let Some(result) = terminal {
            call.terminal = terminal;
            self.buffered -= call.output.len();
            let bytes = std::mem::take(&mut call.output);
            let output: Value = if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&bytes)?
            };
            s.emit(
                "tool.completed",
                json!({"callId":id,"name":name,"status":result,"output":output}),
            )
            .await?;
            call.title = None;
            call.published_name = None;
        }
        ensure!(
            self.buffered <= 4 * FRAME_LIMIT,
            "ACP pending tool outputs exceed 8 MiB"
        );
        Ok(first)
    }
}
