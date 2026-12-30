use super::*;
use crate::delegation::{ChildContext, Delegation, Handle, Summary};
use std::{collections::BTreeSet, future::Future};

#[derive(Clone)]
pub(super) struct Execution {
    app: ResolvedApp,
    pub store: SqliteStore,
    runtime: Arc<RuntimeService>,
    limit: Duration,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delegate {
    role: String,
    input: String,
    tokens: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Wait {
    handles: Vec<Handle>,
}

#[derive(Default)]
struct ChildOutput {
    text: String,
    refs: BTreeSet<String>,
    succeeded: bool,
}

impl Execution {
    pub fn new(host: &AgentApp) -> Self {
        Self {
            app: host.app.clone(),
            store: host.store.clone(),
            limit: host.limit,
            runtime: host.runtime.clone(),
        }
    }

    pub async fn run(
        &self,
        lane: Lane,
        handle: RuntimeHandle,
        lease: &Lease,
        spec: Value,
        updates: &tokio::sync::watch::Sender<()>,
    ) -> Result<Value> {
        let pool = if self.app.definition().manifest().delegation.is_some() {
            match Delegation::new(
                self.app.clone(),
                self.store.clone(),
                lease.clone(),
                self.runtime.available_slots(),
            )
            .await
            {
                Ok(pool) => Some(Arc::new(pool)),
                Err(error) => {
                    let _ = self.runtime.release_runtime(&handle).await;
                    return Err(error);
                }
            }
        } else {
            None
        };
        let task = lane.run(
            lease,
            spec,
            self.limit,
            |fact| async move {
                let receipt = self.store.commit(lease, &fact).await?;
                // Coalesce wakeups, never data. The subscriber replays its
                // own cursor from SQLite, and cannot hold up Worker ACKs.
                if !receipt.events.is_empty() {
                    updates.send_replace(());
                }
                Ok(receipt.through)
            },
            |params| {
                let (host, lease, pool) = (self.clone(), lease.clone(), pool.clone());
                async move { Ok(reply(host.invoke(&lease, pool, params).await)) }
            },
        );
        let result = self.maintain(lease, None, task).await;
        let pool_result = if let Some(pool) = pool {
            pool.close().await
        } else {
            Ok(())
        };
        let release_result = self.runtime.release_runtime(&handle).await;
        pool_result?;
        release_result?;
        result
    }

    async fn maintain(
        &self,
        lease: &Lease,
        role: Option<&str>,
        task: impl Future<Output = Result<Value>>,
    ) -> Result<Value> {
        self.app.check(role)?;
        tokio::pin!(task);
        loop {
            tokio::select! {
                result = &mut task => return result,
                _ = sleep(Duration::from_secs(15)) => {
                    self.app.check(role)?;
                    self.store.heartbeat(lease).await?;
                }
            }
        }
    }

    async fn invoke(
        &self,
        lease: &Lease,
        pool: Option<Arc<Delegation>>,
        params: Value,
    ) -> Result<Value> {
        let call = invocation(&params, None)?;
        self.app.check(None)?;
        match (pool, call.name) {
            (Some(pool), "delegate") => {
                let args: Delegate = serde_json::from_value(call.arguments)?;
                let host = self.clone();
                let handle = pool
                    .spawn(
                        call.request_id,
                        &args.role,
                        &args.input,
                        args.tokens,
                        move |context| async move { host.child(context).await },
                    )
                    .await?;
                Ok(json!(handle))
            }
            (Some(pool), "wait") => {
                let args: Wait = serde_json::from_value(call.arguments)?;
                Ok(json!(
                    pool.wait(&args.handles, false, Duration::from_secs(20))
                        .await?
                ))
            }
            _ => {
                self.app
                    .invoke_durable(&self.store, lease, call, None)
                    .await
            }
        }
    }

    // A fresh, restricted Worker lane per child. Only committed assistant
    // text and references attested by successful tools leave this scope.
    async fn child(&self, ctx: ChildContext) -> Result<Summary> {
        let lease = ctx.lease();
        let role = ctx.role();
        let handle = tokio::select! {
            _ = ctx.cancelled() => anyhow::bail!("CANCELLED"),
            handle = self.runtime.open_runtime(&lease.run_id, &lease.session_id, "default") => handle?,
        };
        if let Err(error) = self.runtime.ready_runtime(&handle).await {
            let _ = self.runtime.release_runtime(&handle).await;
            return Err(error);
        }
        let result = async {
            let lane = match self.runtime.open_channel(&handle).await {
                Ok(lane) => lane,
                Err(error) => {
                    let _ = self.runtime.release_runtime(&handle).await;
                    return Err(error);
                }
            };
            let (spec, _) = prepare(&self.app, &lane, lease, Some(role), ctx.input(), None).await?;
            ensure!(!ctx.cancel_token().is_cancelled(), "CANCELLED");
            let intent = json!([role, ctx.input(), self.app.revision()]);
            let mut guard = PendingLease::new(&self.store, lease);
            let claim = self.store.begin(lease, &lease.run_id, &intent).await?;
            ensure!(claim.created, "CONFLICT");
            let output = Arc::new(Mutex::new(ChildOutput::default()));
            let control = lane.control(lease);
            let task = lane.run(
                lease,
                spec,
                self.limit,
                |fact| {
                    let output = output.clone();
                    async move {
                        let commit = self.store.commit(lease, &fact).await?;
                        let mut result = output.lock().unwrap();
                        for event in commit.events {
                            if event["type"] == "message.completed" {
                                let text =
                                    event["data"]["text"].as_str().context("INVALID_TEXT")?;
                                result.text = if text.len() <= 8192 {
                                    text.into()
                                } else {
                                    String::new()
                                };
                            }
                            if event["type"] == "run.status" {
                                result.succeeded = event["data"]["status"] == "succeeded";
                            }
                        }
                        Ok(commit.through)
                    }
                },
                |params| {
                    let (host, lease, role, output, stop) = (
                        self.clone(),
                        lease.clone(),
                        role.to_owned(),
                        output.clone(),
                        ctx.cancel_token(),
                    );
                    async move {
                        ensure!(!stop.is_cancelled(), "CANCELLED");
                        let call = invocation(&params, Some(&role))?;
                        let value = host
                            .app
                            .invoke_durable(&host.store, &lease, call, None)
                            .await;
                        if let Ok(v) = &value
                            && let Some(reference) = v["ref"].as_str()
                        {
                            let mut result = output.lock().unwrap();
                            if result.refs.len() < 32 && reference.len() <= 256 {
                                result.refs.insert(reference.into());
                            }
                        }
                        Ok(reply(value))
                    }
                },
            );
            guard.dispatched = true;
            let work = self.maintain(lease, Some(role), task);
            tokio::pin!(work);
            let end = tokio::select! {
                result = &mut work => result,
                _ = ctx.cancelled() => {
                    let command = uuid();
                    let (_,result) = tokio::join!(control.cancel(&command), &mut work);
                    result
                }
            }?;
            guard.disarm();
            let result = output.lock().unwrap();
            ensure!(
                end["data"]["cleanup"] == "confirmed"
                    && result.succeeded
                    && !ctx.cancel_token().is_cancelled(),
                "CHILD_FAILED"
            );
            Ok::<Summary, anyhow::Error>(Summary {
                text: result.text.clone(),
                evidence: result.refs.iter().cloned().collect(),
                // Without trustworthy metering, charge the entire reservation.
                tokens: ctx.tokens(),
            })
        }
        .await;
        let release = self.runtime.release_runtime(&handle).await;
        release?;
        result
    }
}

fn invocation<'a>(params: &'a Value, role: Option<&'a str>) -> Result<Invocation<'a>> {
    Ok(Invocation {
        request_id: params["operationId"].as_str().context("operationId")?,
        role,
        name: params["tool"].as_str().context("tool")?,
        arguments: params["input"].clone(),
    })
}

fn reply(result: Result<Value>) -> Value {
    match result {
        Ok(output) => json!({"status":"succeeded","output":output}),
        Err(e) if e.to_string().starts_with("EFFECT_UNKNOWN") => {
            json!({"status":"unknown","error":"Effect unconfirmed"})
        }
        Err(_) => json!({"status":"denied","error":"Tool unavailable"}),
    }
}
