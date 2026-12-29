//! One level of supervised delegation. Only the trusted parent can spawn
//! children. The job adapter owns Worker start, ACKs and terminal receipt;
//! a child context does not inherit its parent's history, working directory,
//! policy, credentials or other tool handles.
mod registry;

use crate::{
    app::ResolvedApp,
    definition::Limits,
    store::{SqliteStore, digest, id},
    turn::Lease,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{Mutex, Notify},
    task::JoinHandle,
    time::{Instant, timeout},
};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Handle {
    pub child_id: String,
    pub run_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Summary {
    pub text: String,
    pub evidence: Vec<String>,
    pub tokens: u64,
}

impl Summary {
    fn bounded(&self) -> bool {
        !self.text.trim().is_empty()
            && self.text.len() <= 8192
            && self.tokens <= u32::MAX as u64
            && self.evidence.len() <= 32
            && self.evidence.iter().all(|item| {
                !item.is_empty()
                    && item.len() <= 256
                    && item
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
            })
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildStatus {
    pub handle: Handle,
    pub role: String,
    pub status: String,
    pub summary: Option<Summary>,
}

impl ChildStatus {
    pub fn pending(&self) -> bool {
        matches!(self.status.as_str(), "pending" | "running" | "cancelling")
    }
}

struct Shared {
    app: ResolvedApp,
    store: SqliteStore,
    key: String,
    parent: Lease,
    limits: Limits,
    slots: usize,
    changed: Notify,
}

pub struct ChildContext {
    shared: Arc<Shared>,
    lease: Lease,
    role: String,
    input: String,
    stop: CancellationToken,
    tokens: u64,
}

impl ChildContext {
    pub fn lease(&self) -> &Lease {
        &self.lease
    }
    pub fn role(&self) -> &str {
        &self.role
    }
    pub fn input(&self) -> &str {
        &self.input
    }
    pub fn tokens(&self) -> u64 {
        self.tokens
    }
    pub fn cancel_token(&self) -> CancellationToken {
        self.stop.clone()
    }
    pub async fn cancelled(&self) {
        self.stop.cancelled().await
    }
    /// For embedded, read-only jobs. A Worker job can instead persist an
    /// invocation under its own lease with ResolvedApp::invoke_durable.
    pub async fn invoke(&self, request: &str, name: &str, args: Value) -> Result<Value> {
        id(request, true)?;
        let handle = Handle {
            child_id: self.lease.session_id.clone(),
            run_id: self.lease.run_id.clone(),
        };
        ensure!(
            !self.stop.is_cancelled() && self.shared.can_continue(handle).await?,
            "PARENT_CLOSED"
        );
        let key = digest(&json!([self.lease.run_id, request]))?;
        tokio::select! {
            biased;
            _=self.stop.cancelled()=>anyhow::bail!("CANCELLED"),
            result=self.shared.app.invoke(&key,Some(&self.role),name,args)=>result,
        }
    }
}

type Running = BTreeMap<String, (CancellationToken, JoinHandle<Result<()>>)>;

pub struct Delegation {
    shared: Arc<Shared>,
    stop: CancellationToken,
    jobs: Mutex<Running>,
}

impl Delegation {
    /// slots counts capacity reserved for children, excluding the parent.
    /// Admission budgets cannot guarantee hard limits at the provider.
    pub async fn new(
        app: ResolvedApp,
        store: SqliteStore,
        parent: Lease,
        available_child_slots: usize,
    ) -> Result<Self> {
        app.check(None)?;
        let config = app
            .definition()
            .manifest()
            .delegation
            .as_ref()
            .context("DELEGATION_DISABLED")?;
        ensure!(
            config.mode == "managed" && config.limits.budget_mode == "admission",
            "unsupported_capability"
        );
        let limits = config.limits.clone();
        let slots = available_child_slots.min(limits.max_parallel as usize);
        let shared = Arc::new(Shared {
            app,
            store,
            key: parent.key()?,
            parent,
            limits,
            slots,
            changed: Notify::new(),
        });
        shared.initialize().await?;
        Ok(Self {
            shared,
            stop: CancellationToken::new(),
            jobs: Mutex::default(),
        })
    }

    pub async fn spawn<F, Fut>(
        &self,
        request_id: &str,
        role: &str,
        input: &str,
        tokens: u64,
        job: F,
    ) -> Result<Handle>
    where
        F: FnOnce(ChildContext) -> Fut + Send + 'static,
        Fut: Future<Output = Result<Summary>> + Send + 'static,
    {
        id(request_id, false)?;
        ensure!(
            !input.trim().is_empty() && input.len() <= 65536,
            "INVALID_INPUT"
        );
        let s = &self.shared;
        s.app.check(None)?;
        s.app.check(Some(role))?;
        let intent = digest(&json!([s.app.revision(), role, input, tokens]))?;
        let lease = Lease::new(
            &s.parent.owner_id,
            &Uuid::new_v4().to_string(),
            &Uuid::new_v4().to_string(),
        );
        let mut jobs = self.jobs.lock().await;
        ensure!(!self.stop.is_cancelled(), "PARENT_CLOSED");
        let (handle, created) = s
            .reserve(
                request_id.into(),
                role.into(),
                intent,
                tokens,
                lease.clone(),
            )
            .await?;
        if created {
            let stop = self.stop.child_token();
            let ctx = ChildContext {
                shared: s.clone(),
                lease,
                role: role.into(),
                input: input.into(),
                stop: stop.clone(),
                tokens,
            };
            let task = tokio::spawn(supervise(s.clone(), handle.clone(), ctx, job));
            jobs.insert(handle.child_id.clone(), (stop, task));
        }
        Ok(handle)
    }

    /// Timeout returns pending statuses. It never sends cancellation.
    pub async fn wait(
        &self,
        handles: &[Handle],
        any: bool,
        limit: Duration,
    ) -> Result<Vec<ChildStatus>> {
        ensure!(
            !handles.is_empty() && handles.len() <= 32 && limit <= Duration::from_secs(3600),
            "INVALID_INPUT"
        );
        ensure!(
            handles
                .iter()
                .map(|h| &h.child_id)
                .collect::<BTreeSet<_>>()
                .len()
                == handles.len(),
            "INVALID_INPUT"
        );
        let deadline = Instant::now() + limit;
        loop {
            self.shared.app.check(None)?;
            let changed = self.shared.changed.notified();
            let items = self.shared.statuses(handles.to_vec()).await?;
            for item in &items {
                self.shared.app.check(Some(&item.role))?;
            }
            let done = if any {
                items.iter().any(|i| !i.pending())
            } else {
                items.iter().all(|i| !i.pending())
            };
            if done || Instant::now() >= deadline {
                return Ok(items);
            }
            let _ = timeout(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(100)),
                changed,
            )
            .await;
        }
    }

    pub async fn cancel(&self, handle: &Handle) -> Result<bool> {
        let accepted = self.shared.request_cancel(Some(handle.clone())).await?;
        if accepted && let Some((token, _)) = self.jobs.lock().await.get(&handle.child_id) {
            token.cancel();
        }
        Ok(accepted)
    }

    pub async fn close(&self) -> Result<()> {
        self.stop.cancel();
        let mut jobs = self.jobs.lock().await;
        let outcome = self.shared.request_cancel(None).await;
        let mut failure = None;
        for (_, (_, task)) in std::mem::take(&mut *jobs) {
            if let Err(err) = task.await.context("CHILD_JOIN_FAILED").and_then(|v| v) {
                failure = Some(err);
            }
        }
        if let Some(err) = failure {
            return Err(err);
        }
        outcome.map(|_| ())
    }
}

impl Drop for Delegation {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

async fn supervise<F, Fut>(s: Arc<Shared>, handle: Handle, ctx: ChildContext, job: F) -> Result<()>
where
    F: FnOnce(ChildContext) -> Fut + Send + 'static,
    Fut: Future<Output = Result<Summary>> + Send + 'static,
{
    let stop = ctx.stop.clone();
    let role = ctx.role.clone();
    if !s.start(handle.clone()).await.unwrap_or(false)
        || stop.is_cancelled()
        || s.app.check(Some(&role)).is_err()
    {
        s.complete(handle, "cancelled", None).await?;
        s.changed.notify_waiters();
        return Ok(());
    }
    let mut task = AbortOnDropHandle::new(tokio::spawn(async move { job(ctx).await }));
    let deadline = tokio::time::sleep(Duration::from_millis(s.limits.timeout_ms));
    tokio::pin!(deadline);
    let (state, summary) = loop {
        tokio::select! {
            biased;
            _=stop.cancelled()=>{
                // Cooperative cancellation lets the driver request retirement
                // and commit any final receipt. Never free ambiguous capacity.
                let retired=timeout(Duration::from_secs(5),&mut task).await;
                break (if matches!(retired,Ok(Ok(_))) {"cancelled"} else {"unconfirmed"},None);
            }
            _=&mut deadline=>stop.cancel(),
            result=&mut task=>{
                break match result {
                    Ok(Ok(summary)) if summary.bounded() && s.app.check(Some(&role)).is_ok()=>("succeeded",Some(summary)),
                    Ok(_)=>("failed",None),
                    Err(_)=>("unconfirmed",None),
                };
            }
            _=tokio::time::sleep(Duration::from_millis(100))=>{
                if s.app.check(Some(&role)).is_err() || !s.can_continue(handle.clone()).await.unwrap_or(false) {stop.cancel();}
            }
        }
    };
    drop(task);
    s.complete(handle, state, summary).await?;
    s.changed.notify_waiters();
    Ok(())
}

/// Called by the store in the transaction closing any lease (including an
/// expired lease after restart). Fence pending work without redispatching it.
/// In-flight jobs are not assumed to have retired, or to be free of effects.
pub(crate) fn retire_parent(db: &rusqlite::Connection, key: &str) -> Result<()> {
    let initialized:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ak_rust_v1_children')",[],|r|r.get(0))?;
    if initialized
        && db.execute(
            "UPDATE ak_rust_v1_parents SET closed=1 WHERE parent_key=?",
            [key],
        )? == 1
    {
        db.execute("UPDATE ak_rust_v1_children SET state=CASE state WHEN 'pending' THEN 'cancelled' ELSE 'unconfirmed' END,charged=reservation
            WHERE parent_key=? AND state IN ('pending','running','cancelling')",[key])?;
    }
    Ok(())
}
