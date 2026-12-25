use crate::session::Session;
use anyhow::{Context, Result};
use serde_json::{Value, json};

pub(super) fn message_phase(v: &Value) -> Option<&'static str> {
    match v["phase"].as_str()? {
        // v1 hosts may treat unphased text as final. Keep partial answers
        // visible without promoting them to the deliverable.
        "partial_answer" | "commentary" => Some("commentary"),
        "final_answer" => Some("final_answer"),
        _ => None,
    }
}
pub(super) async fn item(s: &Session, v: &Value, ended: bool, phase: Option<&str>) -> Result<()> {
    let id = &v["id"];
    let typ = v["type"].as_str().unwrap_or("");
    if ended && let Some(call) = id.as_str() {
        if typ == "fileChange" && s.enabled("file-diffs") {
            for (i, change) in v["changes"].as_array().into_iter().flatten().enumerate() {
                if let Some(diff) = change["diff"].as_str() {
                    crate::workspace::patch(s, call, i, change["path"].as_str(), diff).await?;
                }
            }
        }
        if typ == "commandExecution"
            && s.enabled("terminal-output")
            && let Some(output) = v["aggregatedOutput"].as_str()
        {
            crate::workspace::terminal(s, call, output, "snapshot").await?;
        }
    }
    if typ == "agentMessage" && ended {
        let mut body = json!({"messageId":id,"role":"assistant","text":v["text"]});
        if let Some(phase) = phase {
            body["phase"] = json!(phase);
        }
        s.emit("message.completed", body).await?;
    } else if typ == "subAgentActivity" && ended {
        // Each activity is itself an item. Emit once per completed item,
        // using the child thread identity, never the transient item ID.
        let Some(child) = v["agentThreadId"].as_str() else {
            return Ok(());
        };
        let (phase, status) = match v["kind"].as_str() {
            Some("started") => ("started", "running"),
            Some("interacted") => ("updated", "running"),
            Some("interrupted") => ("ended", "interrupted"),
            Some("completed") => ("ended", "succeeded"),
            _ => return Ok(()),
        };
        s.emit(
            "delegation.observed",
            json!({"nativeChildId":child,"phase":phase,"status":status}),
        )
        .await?;
    } else if typ == "collabAgentToolCall" {
        for (child, state) in v["agentsStates"].as_object().into_iter().flatten() {
            let (phase, status) = match state["status"].as_str() {
                Some("pendingInit") => ("started", "pending"),
                Some("running") => ("updated", "running"),
                Some("completed") => ("ended", "succeeded"),
                Some("errored") => ("ended", "failed"),
                Some("interrupted") => ("ended", "interrupted"),
                Some("shutdown") => ("ended", "closed"),
                _ => ("updated", "unknown"),
            };
            s.emit(
                "delegation.observed",
                json!({"nativeChildId":child,"phase":phase,"status":status}),
            )
            .await?;
        }
    } else if typ == "reasoning" && ended {
        let item = id.as_str().context("missing reasoning item ID")?;
        for (index, text) in v["summary"].as_array().into_iter().flatten().enumerate() {
            if let Some(text) = text.as_str() {
                s.emit("reasoning.completed",json!({"messageId":format!("{item}:{index}"),"text":text,"visibility":"public-summary"})).await?;
            }
        }
    } else if [
        "commandExecution",
        "mcpToolCall",
        "dynamicToolCall",
        "fileChange",
        "webSearch",
        "imageGeneration",
    ]
    .contains(&typ)
    {
        let name = v["tool"].as_str().unwrap_or(typ);
        if ended {
            let status = match v["status"].as_str() {
                Some("completed") => "succeeded",
                Some("failed") => "failed",
                Some("declined") => "denied",
                None if typ == "webSearch" && v["results"].is_array() => "succeeded",
                _ => "unknown",
            };
            let search_summary;
            let output = if typ == "webSearch" {
                search_summary = v["results"]
                    .as_array()
                    .map(|results| json!({"resultCount": results.len()}));
                search_summary.as_ref()
            } else {
                v.get("result")
                    .or(v.get("aggregatedOutput"))
                    .or(v.get("contentItems"))
                    .or(v.get("changes"))
            };
            s.emit(
                "tool.completed",
                json!({"callId":id,"name":name,"status":status,"output":output}),
            )
            .await?;
        } else {
            let input = if typ == "webSearch" {
                v.get("query")
            } else {
                v.get("arguments").or(v.get("command")).or(v.get("changes"))
            };
            let data = json!({"callId":id,"name":name,"input":input});
            if input.is_some() {
                s.emit("tool.input.ready", data.clone()).await?;
            }
            s.emit("tool.started", data).await?;
        }
    }
    Ok(())
}
