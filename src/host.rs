use crate::{
    config::{Config, Input},
    process,
    session::Session,
    wire,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufRead, AsyncWrite, AsyncWriteExt},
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
    mut output: W,
    stopping: impl std::future::Future<Output = ()>,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    tokio::pin!(stopping);
    let (writer, mut rx) = mpsc::channel::<Value>(256);
    let mut write_task = tokio::spawn(async move {
        while let Some(v) = rx.recv().await {
            let mut b = serde_json::to_vec(&v)?;
            b.push(b'\n');
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                output.write_all(&b).await?;
                output.flush().await
            })
            .await
            .context("host output stalled")??;
        }
        Ok::<_, anyhow::Error>(())
    });
    let mut host = Host {
        config,
        writer: writer.clone(),
        session: None,
        started: None,
        initialized: false,
        job: None,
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
    config: Config,
    writer: mpsc::Sender<Value>,
    session: Option<Session>,
    started: Option<Value>,
    initialized: bool,
    job: Option<JoinHandle<()>>,
}
async fn handle(h: &mut Host, f: &Value) -> Result<bool> {
    let id = &f["id"];
    if f["jsonrpc"] != "2.0" || !f.is_object() || id.as_str().is_none() {
        h.writer
            .send(wire::error(
                &Value::Null,
                -32600,
                "invalid_request",
                "expected JSON-RPC with string id",
            ))
            .await?;
        return Ok(false);
    }
    if f.get("method").is_none() {
        if let Some(s) = &h.session {
            let value = if f.get("error").is_some() {
                json!({"status":"unknown","error":"host callback failed"})
            } else {
                f["result"].clone()
            };
            if !id.as_str().unwrap().starts_with("k:")
                || s.tool_response(id.as_str().unwrap(), value).await.is_err()
            {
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
        "extensions.apply",
        "run.start",
        "events.ack",
        "events.replay",
        "run.cancel",
        "run.steer",
        "approval.resolve",
        "interaction.answer",
        "kernel.shutdown",
    ];
    let result = if !known.contains(&method) {
        wire::error(id, -32601, "method_not_found", "unknown host method")
    } else if !id.as_str().unwrap().starts_with("h:")
        || !wire::params(method, &f["params"])
        || f.as_object().is_none_or(|o| o.len() != 4)
    {
        wire::error(id, -32602, "invalid_params", "invalid command parameters")
    } else {
        match h.command(method, &f["params"]).await {
            Ok(v) => wire::ok(id, v),
            Err(e) => {
                let message = e.to_string();
                let kind = match message.as_str() {
                    "revision_conflict" | "registry_busy" | "extension_disabled"
                    | "version_mismatch" | "identity_conflict" | "stale_execution"
                    | "stale_turn" | "turn_closed" | "request_expired" | "replay_unavailable" => {
                        message.as_str()
                    }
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
        if m == "kernel.initialize" {
            ensure!(
                p["versions"].as_array().unwrap().contains(&json!(1)),
                "version_mismatch"
            );
            ensure!(
                p["requiredFeatures"].as_array().unwrap().iter().all(|x| {
                    matches!(
                        x.as_str(),
                        Some("durable-ack" | "extension-registry" | "prompt-templates")
                    )
                }),
                "unsupported required feature"
            );
            self.initialized = true;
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
                json!({"version":1,"kernelVersion":env!("CARGO_PKG_VERSION"),"features":["durable-ack","extension-registry","prompt-templates"],"backends":configured}),
            );
        }
        ensure!(self.initialized, "handshake required");
        if m == "kernel.catalog" {
            return self.config.catalog(
                p["policyRef"].as_str().unwrap(),
                p["workspaceRef"].as_str().unwrap(),
            );
        }
        if m == "extensions.list" {
            return self.config.extension_list(p);
        }
        if m == "extensions.get" {
            let (pr, w) = (
                p["policyRef"].as_str().unwrap(),
                p["workspaceRef"].as_str().unwrap(),
            );
            let policy = self.config.extension_policy(pr, w)?;
            let scope =
                crate::extension_store::read(policy.extension_registry.as_ref().unwrap(), pr, w)?;
            let e = scope
                .entries
                .get(p["id"].as_str().unwrap())
                .context("unknown extension")?;
            return Ok(
                json!({"revision":scope.revision,"enabled":e.enabled,"definition":e.definition}),
            );
        }
        if m == "extensions.apply" {
            let (pr, w) = (
                p["policyRef"].as_str().unwrap(),
                p["workspaceRef"].as_str().unwrap(),
            );
            let policy = self.config.extension_policy(pr, w)?;
            let rev = crate::extension_store::apply(
                policy,
                pr,
                w,
                p["expectedRevision"].as_u64().unwrap(),
                serde_json::from_value(p["change"].clone())?,
            )?;
            return Ok(json!({"revision":rev}));
        }
        if m == "kernel.shutdown" {
            return Ok(json!({"accepted":true}));
        }
        if m == "run.start" {
            if let Some(prev) = &self.started {
                ensure!(prev == p, "identity_conflict");
                return Ok(json!({"accepted":true}));
            }
            let spec: Input = serde_json::from_value(p.clone())?;
            let s = Session::new(self.config.prepare(spec)?, self.writer.clone());
            self.job = Some(tokio::spawn(process::run(s.clone())));
            self.started = Some(p.clone());
            self.session = Some(s);
            return Ok(json!({"accepted":true}));
        }
        let s = self.session.as_ref().context("no active execution")?;
        ensure!(s.matches(p), "stale_execution");
        match m {
            "events.ack" => Ok(
                json!({"through":s.ack(p["through"].as_str().unwrap().parse()?).await?.to_string()}),
            ),
            "events.replay" => Ok(
                json!({"through":s.replay(p["after"].as_str().unwrap().parse()?).await?.to_string()}),
            ),
            "approval.resolve" | "interaction.answer" => {
                s.resolve(m, p).await?;
                Ok(json!({"accepted":true}))
            }
            "run.steer" => {
                ensure!(s.enabled("steer"), "unsupported steer capability");
                s.steering().lock().await.submit(
                    p["expectedTurnId"].as_str().unwrap(),
                    p["clientRequestId"].as_str().unwrap(),
                    p["input"].as_str().unwrap(),
                    s.cancelling(),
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
