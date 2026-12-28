pub(crate) mod pooled;
mod replay;
pub use pooled::serve_pool_until;
#[cfg(test)]
mod tests;

use crate::{
    config::{Config, Input},
    process,
    session::Session,
    wire,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::{
    io::{AsyncBufRead, AsyncWrite},
    sync::mpsc,
    task::JoinHandle,
};

pub async fn serve<R, W>(config: Config, input: R, output: W) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    serve_until(config, input, output, std::future::pending()).await
}
pub async fn serve_until<R, W>(
    config: Config,
    mut input: R,
    output: W,
    stopping: impl std::future::Future<Output = ()>,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    tokio::pin!(stopping);
    let (tx, rx) = mpsc::channel(256);
    let writer = wire::Output::new(tx, None);
    let mut write_task = tokio::spawn(wire::write_frames(output, rx, "host output stalled"));
    let mut host = Host {
        config: Arc::new(config),
        writer: writer.clone(),
        pool: None,
        session: None,
        started: None,
        initialized: false,
        tool_cancel: false,
        job: None,
        replay: None,
    };
    let mut write_ended = false;
    let result = loop {
        let next = tokio::select! {_=&mut stopping=>break Ok(()),v=wire::read_frame(&mut input)=>v,w=&mut write_task=>{write_ended=true;break w.context("writer task failed").and_then(|v|v);}};
        match next {
            Ok(Some(f)) => match handle(&mut host, &f).await {
                Ok(true) => break Ok(()),
                Ok(false) => {}
                Err(e) => break Err(e),
            },
            Ok(None) => break Ok(()),
            Err(e) => {
                let _ = writer
                    .send(wire::error(
                        &Value::Null,
                        -32700,
                        "parse_error",
                        "invalid or truncated frame",
                    ))
                    .await;
                break Err(e);
            }
        }
    };
    if let Some(s) = &host.session {
        s.cancel();
    }
    if let Some(job) = host.replay.take() {
        job.abort();
    }
    if let Some(job) = host.job.take() {
        job.await?;
    }
    drop(host);
    drop(writer);
    if !write_ended {
        write_task.await??;
    }
    result
}
struct Host {
    pool: Option<crate::server::Target>,
    config: Arc<Config>,
    writer: wire::Output,
    session: Option<Session>,
    started: Option<Value>,
    initialized: bool,
    tool_cancel: bool,
    job: Option<JoinHandle<()>>,
    replay: Option<JoinHandle<()>>,
}
async fn handle(h: &mut Host, f: &Value) -> Result<bool> {
    let id = &f["id"];
    let Some(request_id) = id.as_str().filter(|_| f["jsonrpc"] == "2.0") else {
        h.writer
            .send(wire::error(
                &Value::Null,
                -32600,
                "invalid_request",
                "expected JSON-RPC with string id",
            ))
            .await?;
        return Ok(false);
    };
    if f.get("method").is_none() {
        if let Some(s) = &h.session {
            let value = if f.get("error").is_some() {
                json!({"status":"unknown","error":"host callback failed"})
            } else {
                f["result"].clone()
            };
            if !request_id.starts_with("k:") || s.tool_response(request_id, value).await.is_err() {
                h.writer
                    .send(wire::error(
                        id,
                        -32600,
                        "invalid_response",
                        "unmatched or invalid callback result",
                    ))
                    .await?;
            }
        }
        return Ok(false);
    }
    let method = f["method"].as_str().unwrap_or("");
    let known = [
        "kernel.initialize",
        "kernel.catalog",
        "extensions.list",
        "extensions.get",
        "extensions.skill",
        "extensions.apply",
        "run.preview",
        "run.start",
        "events.ack",
        "events.replay",
        "run.cancel",
        "run.steer",
        "run.inject",
        "approval.resolve",
        "interaction.answer",
        "kernel.shutdown",
    ];
    let result = if !known.contains(&method) {
        wire::error(id, -32601, "method_not_found", "unknown host method")
    } else if !request_id.starts_with("h:")
        || !wire::params(method, &f["params"])
        || (method == "extensions.apply" && !f["params"]["expectedRevision"].is_u64())
        || (matches!(method, "run.preview" | "run.start")
            && f["params"]
                .get("extensionRevision")
                .is_some_and(|v| !v.is_u64()))
        || f.as_object().is_none_or(|o| o.len() != 4)
    {
        wire::error(id, -32602, "invalid_params", "invalid command parameters")
    } else {
        let response = if method == "events.replay" {
            match h.start_replay(id, &f["params"]).await {
                Ok(()) => return Ok(false),
                Err(e) => Err(e),
            }
        } else {
            h.command(method, &f["params"]).await
        };
        match response {
            Ok(v) => wire::ok(id, v),
            Err(e) => {
                let message = e.to_string();
                let kind = match message.as_str() {
                    "revision_conflict" | "registry_busy" | "backpressure"
                    | "extension_disabled" | "version_mismatch" | "identity_conflict"
                    | "stale_execution" | "stale_turn" | "turn_closed" | "request_expired"
                    | "replay_unavailable" => message.as_str(),
                    _ if message.contains("unsupported") => "unsupported_capability",
                    _ => "invalid_operation",
                };
                wire::error(id, -32001, kind, &message)
            }
        }
    };
    let stop = method == "kernel.shutdown" && result.get("result").is_some();
    h.writer.send(result).await?;
    Ok(stop)
}
impl Host {
    async fn command(&mut self, m: &str, p: &Value) -> Result<Value> {
        let field = |key: &str| p[key].as_str().context("missing string parameter");
        if m == "kernel.initialize" {
            ensure!(
                p["versions"]
                    .as_array()
                    .is_some_and(|versions| versions.contains(&json!(1))),
                "version_mismatch"
            );
            // Older hosts must never receive an unsolicited callback cancellation.
            let tool_cancel = p["optionalFeatures"]
                .as_array()
                .is_some_and(|items| items.iter().any(|f| f == "tool-cancel"));
            let mut features = vec![
                "durable-ack",
                "extension-registry",
                "prompt-templates",
                "run-preview",
            ];
            if tool_cancel {
                features.push("tool-cancel");
            }
            ensure!(
                p["requiredFeatures"]
                    .as_array()
                    .context("invalid feature list")?
                    .iter()
                    .all(|f| f.as_str().is_some_and(|name| features.contains(&name))),
                "unsupported required feature"
            );
            ensure!(
                !self.initialized || self.tool_cancel == tool_cancel,
                "identity_conflict"
            );
            self.initialized = true;
            self.tool_cancel = tool_cancel;
            let mut configured = self
                .config
                .backends
                .keys()
                .filter(|name| name.as_str() != "acp-v2" || cfg!(feature = "acp-v2"))
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>();
            if !self.config.bridge_agents.is_empty() {
                configured.insert("bridge-v1");
            }
            if !self.config.acp_agents.is_empty() {
                configured.insert("acp-v1");
                if cfg!(feature = "acp-v2") {
                    configured.insert("acp-v2");
                }
            }
            return Ok(
                json!({"version":1,"kernelVersion":env!("CARGO_PKG_VERSION"),"features":features,"backends":configured}),
            );
        }
        ensure!(self.initialized, "handshake required");
        if m == "kernel.catalog" {
            return self
                .config
                .catalog(field("policyRef")?, field("workspaceRef")?);
        }
        if m == "extensions.list" {
            return self.config.extension_list(p);
        }
        if m == "extensions.get" {
            let (pr, w) = (field("policyRef")?, field("workspaceRef")?);
            let policy = self.config.extension_policy(pr, w)?;
            let scope = crate::extension_store::read(
                policy
                    .extension_registry
                    .as_ref()
                    .context("missing extension registry")?,
                pr,
                w,
            )?;
            let e = scope
                .entries
                .get(field("id")?)
                .context("unknown extension")?;
            return Ok(
                json!({"revision":scope.revision,"enabled":e.enabled,"definition":e.definition}),
            );
        }
        if m == "extensions.skill" {
            return self.config.extension_skill(p);
        }
        if m == "extensions.apply" {
            let (pr, w) = (field("policyRef")?, field("workspaceRef")?);
            let policy = self.config.extension_policy(pr, w)?;
            let rev = crate::extension_store::apply(
                policy,
                pr,
                w,
                p["expectedRevision"]
                    .as_u64()
                    .context("invalid extension revision")?,
                serde_json::from_value(p["change"].clone())?,
            )?;
            return Ok(json!({"revision":rev}));
        }
        if m == "kernel.shutdown" {
            self.drain_replay().await;
            return Ok(json!({"accepted":true}));
        }
        if m == "run.preview" {
            let spec: Input = serde_json::from_value(p.clone()).context("invalid preview input")?;
            return Ok(self.config.preview(spec));
        }
        if m == "run.start" {
            if let Some(prev) = &self.started {
                ensure!(prev == p, "identity_conflict");
            } else {
                let spec: Input = serde_json::from_value(p.clone())?;
                let s = Session::with_tool_cancel(
                    self.config.prepare(spec)?,
                    self.writer.clone(),
                    self.tool_cancel,
                );
                self.job = Some(tokio::spawn(process::run_in(s.clone(), self.pool.clone())));
                self.started = Some(p.clone());
                self.session = Some(s);
            }
            let session = self.session.as_ref().context("missing started session")?;
            return Ok(session
                .launch()
                .with_context_report(json!({"accepted":true})));
        }
        let s = self.session.as_ref().context("no active execution")?;
        ensure!(s.matches(p), "stale_execution");
        match m {
            "events.ack" => {
                Ok(json!({"through":s.ack(field("through")?.parse()?).await?.to_string()}))
            }
            "approval.resolve" | "interaction.answer" => {
                s.resolve(m, p).await?;
                Ok(json!({"accepted":true}))
            }
            "run.steer" => {
                ensure!(s.enabled("steer"), "unsupported steer capability");
                s.steering().lock().await.submit(
                    field("expectedTurnId")?,
                    field("clientRequestId")?,
                    field("input")?,
                    s.cancelling(),
                )
            }
            "run.inject" => {
                ensure!(
                    s.enabled("prompt-injection"),
                    "unsupported prompt injection capability"
                );
                s.prompt_injection().lock().await.submit(
                    field("clientRequestId")?,
                    field("input")?,
                    s.closed() || s.cancelling(),
                )
            }
            "run.cancel" => {
                ensure!(
                    p["scope"] == "session"
                        || (p["scope"] == "turn" && s.launch().spec.backend != "acp-v2"),
                    "unsupported cancel scope"
                );
                let state = if s.closed() {
                    "already_closed"
                } else {
                    s.cancel();
                    "requested"
                };
                Ok(json!({"state":state}))
            }
            _ => bail!("unknown method"),
        }
    }
}
