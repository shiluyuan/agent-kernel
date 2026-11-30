use crate::{native::Native, process::Pipes, session::Session};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::task::JoinSet;
pub async fn run(s: &Session, p: Pipes) -> Result<&'static str> {
    let mut rpc = Native::new(p);
    let c = s.launch();
    let spec = &c.spec;
    rpc.write(json!({"op":"prepare","version":1,"backend":spec.backend,"cwd":c.dir,"model":spec.model,"nativeSessionId":spec.native_session_id,"systemPrompt":spec.system_prompt,"mcpServers":c.mcp()?,"tools":spec.tools.iter().filter_map(|t|c.policy.tools[&t.name].mcp_server.as_ref().map(|server|json!({"server":server,"name":t.name}))).collect::<Vec<_>>(),"capabilities":c.features})).await?;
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
    s.barrier("runtime.session_bound", json!({"nativeSessionId":id}))
        .await?;
    rpc.write(json!({"op":"run","input":spec.input})).await?;
    let mut accepted = false;
    let mut pending = JoinSet::new();
    loop {
        let f: Value = tokio::select! {
            Some(r)=pending.join_next(),if !pending.is_empty()=>{rpc.write(r?).await?;continue;},v=rpc.recv()=>v?,
        };
        match f["op"].as_str() {
            Some("accepted") if !accepted => {
                s.emit("run.input_accepted", json!({})).await?;
                accepted = true;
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
                            | "delegation.observed"
                            | "usage.observed"
                            | "diagnostic"
                    ),
                    "unsupported SDK event"
                );
                s.emit(k, f["data"].clone()).await?;
            }
            Some("ask") => {
                let kind = f["kind"]
                    .as_str()
                    .context("missing request kind")?
                    .to_owned();
                ensure!(
                    matches!(kind.as_str(), "approval" | "interaction") && pending.len() < 64,
                    "invalid bridge request"
                );
                let ctx = s.clone();
                pending.spawn(async move {
                    let id = f["data"]["requestId"].clone();
                    match ctx.ask(&kind, f["data"].clone()).await {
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
                return match f["outcome"].as_str() {
                    Some("succeeded") if accepted => Ok("succeeded"),
                    Some("failed") => Ok("failed"),
                    Some("interrupted") => Ok("interrupted"),
                    Some("cancelled") => Ok("cancelled"),
                    _ => bail!("invalid bridge outcome"),
                };
            }
            Some("error") => bail!(
                "SDK error: {}",
                f["message"]
                    .as_str()
                    .unwrap_or("native execution failed")
                    .chars()
                    .take(180)
                    .collect::<String>()
            ),
            _ => bail!("unexpected SDK packet"),
        }
    }
}
