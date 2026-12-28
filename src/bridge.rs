mod claude;
mod dsh;
mod tools;

use crate::{native::Native, session::Session};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::task::JoinSet;

const LIMIT_MESSAGE: &str = "The answer stopped at an execution limit.";

fn bounded(s: &str, n: usize) -> bool {
    s.len() <= n * 3 && !s.trim().is_empty() && s.encode_utf16().count() <= n
}

async fn limit(s: &Session, code: &'static str) -> Result<&'static str> {
    s.emit(
        "diagnostic",
        json!({"code":code,"severity":"warning","message":LIMIT_MESSAGE}),
    )
    .await?;
    Ok("interrupted")
}

// Only an explicit final limit signal can override a successful SDK exit.
// Preserve the reason code, but never forward provider text in this signal.
fn incomplete_answer(kind: &str, data: &mut Value) -> bool {
    if kind != "diagnostic"
        || !matches!(
            data["code"].as_str(),
            Some(
                "answer.incomplete.length"
                    | "answer.incomplete.context"
                    | "answer.incomplete.budget"
                    | "answer.incomplete.turns"
            )
        )
    {
        return false;
    }
    if data["message"].is_string() {
        data["message"] = json!(LIMIT_MESSAGE);
    }
    true
}

pub async fn run(s: &Session, mut rpc: Native) -> Result<&'static str> {
    let c = s.launch();
    let spec = &c.spec;
    let mut callbacks = Vec::new();
    let mut mcp_tools = Vec::new();
    for tool in &spec.tools {
        let def = &c.policy.tools[&tool.name];
        let mut descriptor = json!({
            "name": tool.name,
            "description": def.description,
            "inputSchema": def.input_schema,
        });
        if tool.transport == "callback" {
            callbacks.push(descriptor);
        } else if let Some(server) = &def.mcp_server {
            descriptor["server"] = json!(server);
            mcp_tools.push(descriptor);
        }
    }
    let mut prepare = json!({
        "op": "prepare", "version": 1,
        "backend": spec.backend, "agentRef": spec.agent_ref, "cwd": c.dir,
        "model": spec.model, "modelRef": spec.model_ref,
        "providerRef": spec.provider_ref, "modelGateway": c.model,
        "reasoningEffort": spec.reasoning_effort,
        "nativeSessionId": spec.native_session_id, "systemPrompt": spec.system_prompt,
        "mcpServers": c.mcp()?, "tools": mcp_tools, "callbackTools": callbacks,
        "capabilities": c.features,
    });
    if spec.backend == "dsh" {
        prepare["dshProjection"] = json!(1);
        prepare["toolProjection"] = json!(1);
    } else if spec.backend == "claude" {
        prepare["claudeProjection"] = json!(1);
    }
    rpc.write(prepare).await?;
    let f = rpc.recv().await?;
    ensure!(
        f["op"] == "ready" && f["version"] == 1,
        "SDK bridge initialization failed: {}",
        f["message"].as_str().unwrap_or("invalid handshake")
    );
    let id = f["sessionId"].as_str().context("missing SDK session ID")?;
    ensure!(
        spec.native_session_id.as_deref().is_none_or(|v| v == id),
        "SDK resume identity mismatch"
    );
    rpc.bind(id)?;
    s.barrier("runtime.session_bound", json!({"nativeSessionId":id}))
        .await?;
    let mut injections = s.prompt_injection().lock().await.open();
    rpc.write(json!({
        "op":"run",
        "input":spec.input,
        "attachments":spec.attachments.iter().map(|a|a.block()).collect::<Vec<_>>()
    }))
    .await?;
    let mut accepted = false;
    let mut incomplete = false;
    let mut projection = dsh::Projection::default();
    let mut activity = claude::NativeActivity::default();
    let mut tools = tools::Tools::default();
    let sdk = matches!(spec.backend.as_str(), "claude" | "dsh");
    let mut pending = JoinSet::new();
    loop {
        let mut f: Value = tokio::select! {
            Some(reply) = pending.join_next(), if !pending.is_empty() => {
                rpc.write(reply?).await?;
                continue;
            },
            packet = rpc.recv() => packet?,
            Some(item)=injections.recv()=>{
                if !s.prompt_injection().lock().await.mark_sent(&item.id) { continue; }
                rpc.write(json!({"op":"inject","clientRequestId":item.id,"input":item.text})).await?;
                continue;
            },
        };
        if spec.backend == "bridge-v1"
            && matches!(f["op"].as_str(), Some("event" | "ask" | "expire"))
        {
            ensure!(
                accepted,
                "custom bridge reported execution before accepting input"
            );
        }
        match f["op"].as_str() {
            Some("injection") => {
                let id = f["clientRequestId"]
                    .as_str()
                    .context("missing injection request ID")?;
                match f["state"].as_str() {
                    Some("accepted") | Some("applied") => {
                        if let Some(receipt) =
                            s.prompt_injection().lock().await.resolve(id, "accepted")
                        {
                            s.emit("prompt.injection", receipt).await?;
                        }
                    }
                    Some("rejected") => {
                        if let Some(receipt) =
                            s.prompt_injection().lock().await.resolve(id, "rejected")
                        {
                            s.emit("prompt.injection", receipt).await?;
                        }
                    }
                    Some("deferred") => {}
                    _ => bail!("invalid injection receipt"),
                }
            }
            Some("accepted") if !accepted => {
                s.emit("run.input_accepted", json!({})).await?;
                accepted = true;
            }
            Some("dsh.notice") if spec.backend == "dsh" => {
                for (kind, data) in projection.observe(id, &f)? {
                    s.emit(kind, data).await?;
                }
            }
            Some("claude.notice") if spec.backend == "claude" => {
                activity.observe(s, &mut tools, id, f).await?;
            }
            Some("tool.result") if sdk => {
                if let Some(data) = tools.result(id, f)? {
                    s.emit("tool.completed", data).await?;
                }
            }
            Some("event") => {
                let k = f["type"].as_str().context("missing SDK event type")?;
                ensure!(
                    matches!(
                        k,
                        "message.delta"
                            | "message.completed"
                            | "tool.input.ready"
                            | "tool.started"
                            | "tool.completed"
                            | "activity.snapshot"
                            | "activity.delta"
                            | "session.state_observed"
                            | "delegation.observed"
                            | "usage.observed"
                            | "tool.progress"
                            | "reasoning.delta"
                            | "reasoning.completed"
                            | "diff.updated"
                            | "terminal.output"
                            | "diagnostic"
                    ),
                    "unsupported SDK event"
                );
                ensure!(
                    (k != "diff.updated" || s.enabled("file-diffs"))
                        && (k != "terminal.output" || s.enabled("terminal-output")),
                    "workspace output not permitted"
                );
                let mut data = f["data"].clone();
                ensure!(
                    k != "session.state_observed" || data["nativeSessionId"] == id,
                    "SDK session state identity mismatch"
                );
                if sdk && k.starts_with("tool.") && !tools.observe(k, &mut data)? {
                    continue;
                }
                incomplete |= incomplete_answer(k, &mut data);
                s.emit(k, data).await?;
            }
            Some("ask") => {
                let kind = f["kind"]
                    .as_str()
                    .context("missing request kind")?
                    .to_owned();
                ensure!(
                    matches!(kind.as_str(), "approval" | "interaction" | "tool")
                        && pending.len() < 64,
                    "invalid bridge request"
                );
                let ctx = s.clone();
                pending.spawn(async move {
                    let id = f["data"]["requestId"].clone();
                    let data = &f["data"];
                    let result = if kind == "tool" {
                        match (data["callId"].as_str(), data["tool"].as_str()) {
                            (Some(call), Some(tool)) if !call.is_empty() && call.len() <= 512 => {
                                ctx.invoke(call, tool, data["input"].clone()).await
                            }
                            _ => Err(anyhow::anyhow!("invalid tool call")),
                        }
                    } else {
                        ctx.ask(&kind, data.clone()).await
                    };
                    match result {
                        Ok(data) => json!({"op":"reply","id":id,"data":data}),
                        Err(_) => json!({"op":"reply","id":id,"error":"denied"}),
                    }
                });
            }
            Some("expire") => {
                s.expire_one(
                    f["kind"].as_str().context("request kind")?,
                    f["id"].as_str().context("request ID")?,
                )
                .await?;
            }
            Some("end") => {
                // Legacy bridges and bridge-v1 send canonical string outcomes.
                let outcome = if spec.backend == "dsh" && f["outcome"].is_object() {
                    Some(dsh::finish(s, &f["outcome"]).await?)
                } else if spec.backend == "claude" && f["outcome"].is_object() {
                    Some(claude::finish(s, f["outcome"].take()).await?)
                } else {
                    f["outcome"].as_str()
                };
                let outcome = match outcome {
                    Some("succeeded") if accepted && incomplete => "interrupted",
                    Some("succeeded") if accepted => "succeeded",
                    Some("failed") => "failed",
                    Some("interrupted") => "interrupted",
                    Some("cancelled") => "cancelled",
                    _ => bail!("invalid bridge outcome"),
                };
                for (kind, data) in projection.finish(outcome) {
                    s.emit(kind, data).await?;
                }
                return Ok(outcome);
            }
            Some("error") => {
                for (kind, data) in projection.finish("failed") {
                    s.emit(kind, data).await?;
                }
                bail!(
                    "SDK error: {}",
                    f["message"]
                        .as_str()
                        .unwrap_or("native execution failed")
                        .chars()
                        .take(180)
                        .collect::<String>()
                )
            }
            _ => bail!("unexpected SDK packet"),
        }
    }
}
