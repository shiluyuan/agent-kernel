//! A single trusted app and identity domain. All front ends go through this
//! object. It owns the only running channels; subscribers only read the store.
use crate::{
    app::{AppBuilder, Invocation, ResolvedApp},
    capability,
    client::{Control, Lane},
    definition::AgentDefinition,
    kernel::NativeKernel,
    profile::Profile,
    runtime_service::{RuntimeHandle, RuntimeService, RuntimeWorker},
    store::{SqliteStore, digest},
    turn::Lease,
};
use agent_kernel::{config::Config, server::Limits};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
mod events;
mod lookup;
pub use events::{Page, Receipt};
pub mod deployment;
mod execute;

/// No user-supplied execution identity, credential, owner or permission.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Run {
    pub session_id: String,
    pub run_id: String,
    pub cursor: u64,
    pub created: bool,
}

#[derive(Clone)]
struct ActiveRun {
    lease: Lease,
    control: Control,
    updates: tokio::sync::watch::Sender<()>,
}

type Controls = Arc<Mutex<HashMap<String, ActiveRun>>>;
pub struct AgentApp {
    pub(crate) app: ResolvedApp,
    pub(crate) store: SqliteStore,
    pub(crate) owner: String,
    controls: Controls,
    limit: Duration,
    pub(crate) runtime: Arc<RuntimeService>,
    closing: CancellationToken,
    recovery: Option<tokio_util::task::AbortOnDropHandle<()>>,
}
impl AgentApp {
    /// Local echo only. A consuming Rust binary must point AGENT_KERNEL_HOST at
    /// its installed agent-kernel-host executable (which provides the bridge).
    pub async fn load(root: impl AsRef<Path>) -> Result<Self> {
        let definition = AgentDefinition::load(root)?;
        let (profile, config) = deployment::demo(&definition)?;
        let mut builder = AppBuilder::new(definition);
        builder.profile(profile)?;
        Self::configured(
            builder.build()?,
            config,
            SqliteStore::open(":memory:").await?,
            "quickstart",
            Limits::default(),
        )
        .await
    }

    pub async fn configured(
        app: ResolvedApp,
        config: Config,
        store: SqliteStore,
        owner: &str,
        limits: Limits,
    ) -> Result<Self> {
        limits.validate()?;
        crate::store::id(owner, false)?;
        let profile = app.profile(None)?;
        let owner = digest(&json!([
            profile.identity_domain,
            owner,
            app.definition().manifest().id
        ]))?;
        let limit = Duration::from_secs(config.timeout_seconds.clamp(1, 86400) + 15);
        let kernel = NativeKernel::open(store.clone(), limits.max_active).await?;
        let runtime =
            RuntimeService::from_kernel(kernel, limits.max_active.min(limits.max_workers))?;
        runtime
            .register_worker("default", RuntimeWorker::embedded(config, limits))
            .await;
        let mut host = Self {
            app,
            owner,
            store,
            limit,
            controls: Default::default(),
            runtime,
            closing: CancellationToken::new(),
            recovery: None,
        };
        host.preview().await?;
        // A restarted Host can come back *before* its old writer expires.
        // Reap only this owner's expired leases, never redispatch a turn.
        let owner = host.owner.clone();
        let store = host.store.clone();
        store.recover_scope(Some(&owner)).await?;
        host.recovery = Some(tokio_util::task::AbortOnDropHandle::new(tokio::spawn(
            async move {
                loop {
                    sleep(Duration::from_secs(5)).await;
                    if store.recover_scope(Some(&owner)).await.is_err() {
                        eprintln!("Agent Host could not check expired sessions");
                    }
                }
            },
        )));
        Ok(host)
    }
    pub fn definition(&self) -> &AgentDefinition {
        self.app.definition()
    }

    pub async fn preview(&self) -> Result<Value> {
        let definition = self.definition();
        let mut reports = BTreeMap::new();
        let roles: Vec<_> = std::iter::once(None)
            .chain(
                definition
                    .manifest()
                    .delegation
                    .iter()
                    .flat_map(|d| d.children.iter().map(|c| Some(c.id.as_str()))),
            )
            .collect();
        for role in roles {
            let lease = Lease::new(&self.owner, "preview", "preview");
            let preview_scope = format!("preview:{}", uuid());
            let (handle, lane) = self.open_lane(&preview_scope, "preview", "default").await?;
            let result = prepare(&self.app, &lane, &lease, role, "preview", None).await;
            self.runtime.release_runtime(&handle).await?;
            let (_, preview) = result?;
            reports.insert(role.unwrap_or("primary"), preview);
        }
        Ok(
            json!({"definition":definition.plan(),"revision":self.app.revision(),"profiles":reports}),
        )
    }
    pub async fn quickstart(&self, input: &str) -> Result<Receipt> {
        let run = self.start(&uuid(), &uuid(), input).await?;
        self.result(&run).await
    }
    pub async fn start(&self, session: &str, request: &str, input: &str) -> Result<Run> {
        ensure!(!self.closing.is_cancelled(), "DRAINING");
        self.check_session(session).await?;
        crate::store::id(request, false)?;
        ensure!(
            !input.trim().is_empty() && input.len() <= 65536,
            "INVALID_INPUT"
        );
        self.app.check(None)?;
        let lease = Lease::new(&self.owner, session, &uuid());
        let intent = json!({"input":input,"revision":self.app.revision()});
        let report = self.app.report(None)?;
        let continuation = report
            .items
            .iter()
            .any(|i| i.feature == "native-resume" && i.selected_route == capability::Route::Native);
        let mut pending = PendingLease::new(&self.store, &lease);
        let claim = self
            .store
            .begin_with(
                &lease,
                request,
                &intent,
                60_000,
                continuation.then(|| self.app.revision()),
            )
            .await?;
        let run = Run {
            session_id: session.into(),
            run_id: claim.lease.run_id.clone(),
            cursor: claim.cursor,
            created: claim.created,
        };
        if !claim.created {
            pending.disarm();
            return Ok(run);
        }
        let dispatch = async {
            let (handle, lane) = self.open_lane(&lease.run_id, session, "default").await?;
            let mut handle = Some(handle);
            let result = async {
                let prompt = self
                    .app
                    .submit_claimed(&digest(&json!([lease.owner_id, session, request]))?, input)
                    .await?;
                let (spec, _) = prepare(
                    &self.app,
                    &lane,
                    &lease,
                    None,
                    &prompt,
                    claim.native_session_id.as_deref(),
                )
                .await?;
                self.store.heartbeat(&lease).await?;
                self.app.check(None)?;
                let operation = execute::Execution::new(self);
                let control = lane.control(&lease);
                let (updates, _) = tokio::sync::watch::channel(());
                // Serialize the final admission with the shutdown snapshot.
                let mut active = self.controls.lock().unwrap();
                ensure!(!self.closing.is_cancelled(), "DRAINING");
                active.insert(
                    lease.run_id.clone(),
                    ActiveRun {
                        lease: lease.clone(),
                        control,
                        updates: updates.clone(),
                    },
                );
                drop(active);
                let task_lease = lease.clone();
                let controls = self.controls.clone();
                let operation_handle = handle.take().expect("runtime handle available");
                tokio::spawn(async move {
                    let _retire = Retire(task_lease.run_id.clone(), controls);
                    let result = operation
                        .run(lane, operation_handle, &task_lease, spec, &updates)
                        .await;
                    if result.is_err() {
                        let _ = operation.store.finish(&task_lease, "interrupted").await;
                    }
                });
                Ok::<_, anyhow::Error>(())
            }
            .await;
            if result.is_err()
                && let Some(handle) = handle.take()
            {
                let _ = self.runtime.release_runtime(&handle).await;
            }
            result
        };
        let result = tokio::select! {
            biased;
            _ = self.closing.cancelled() => Err(anyhow::anyhow!("DRAINING")),
            result = dispatch => result,
        };
        if let Err(error) = result {
            let status = if self.closing.is_cancelled() {
                "cancelled"
            } else {
                "failed"
            };
            self.store.reject_before_dispatch(&lease, status).await?;
            pending.disarm();
            return Err(error);
        }
        pending.disarm();
        Ok(run)
    }
    pub async fn control(&self, run: &Run, command: &str, action: Value) -> Result<Value> {
        crate::store::id(command, true)?;
        let ActiveRun { lease, control, .. } = self
            .controls
            .lock()
            .unwrap()
            .get(&run.run_id)
            .cloned()
            .context("NOT_ACTIVE")?;
        ensure!(lease.session_id == run.session_id, "DENIED");
        if action == json!({"type":"cancel"}) {
            return control.cancel(command).await;
        }
        self.app.check(None)?;
        ensure!(
            action.as_object().is_some_and(|a| a.len() == 3),
            "INVALID_ACTION"
        );
        let request = action["requestId"].as_str().context("INVALID_ACTION")?;
        let (method, field) = match action["type"].as_str() {
            Some("approval") => ("approval.resolve", "optionId"),
            Some("answer") => ("interaction.answer", "answers"),
            _ => bail!("UNSUPPORTED_ACTION"),
        };
        let answer = &action[field];
        ensure!(
            if field == "optionId" {
                answer.is_string()
            } else {
                answer.is_object()
            },
            "INVALID_ACTION"
        );
        if !self
            .store
            .claim_decision(&lease, request, command, answer, true)
            .await?
        {
            return Ok(json!({"duplicate":true}));
        }
        self.app.check(None)?;
        control
            .send(
                method,
                json!({"requestId":request,"clientRequestId":command,(field):answer}),
            )
            .await
    }
    pub async fn close(self) -> Result<()> {
        self.shutdown().await
    }

    pub(crate) fn begin_shutdown(&self) {
        let controls = {
            let active = self.controls.lock().unwrap();
            if self.closing.is_cancelled() {
                return;
            }
            self.closing.cancel();
            active.values().cloned().collect::<Vec<_>>()
        };
        for ActiveRun { control, .. } in controls {
            tokio::spawn(async move {
                let _ = control.cancel(&uuid()).await;
            });
        }
    }

    // A stalled HTTP response can retain an Arc after the listener closes.
    // Worker ownership and cleanup must not depend on the last reader leaving.
    pub(crate) async fn shutdown(&self) -> Result<()> {
        self.begin_shutdown();
        if let Some(recovery) = &self.recovery {
            recovery.abort();
        }
        let runs = timeout(Duration::from_secs(15), async {
            while !self.controls.lock().unwrap().is_empty() {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .context("cleanup not confirmed");
        let worker = self.runtime.close().await;
        runs?;
        worker
    }

    pub(crate) async fn open_lane(
        &self,
        scope: &str,
        actor: &str,
        profile: &str,
    ) -> Result<(RuntimeHandle, Lane)> {
        let handle = self.runtime.open_runtime(scope, actor, profile).await?;
        if let Err(error) = self.runtime.ready_runtime(&handle).await {
            let _ = self.runtime.release_runtime(&handle).await;
            return Err(error);
        }
        match self.runtime.open_channel(&handle).await {
            Ok(lane) => Ok((handle, lane)),
            Err(error) => {
                let _ = self.runtime.release_runtime(&handle).await;
                Err(error)
            }
        }
    }
}

struct Retire(String, Controls);
impl Drop for Retire {
    fn drop(&mut self) {
        self.1.lock().unwrap().remove(&self.0);
    }
}
fn uuid() -> String {
    Uuid::new_v4().to_string()
}

async fn prepare(
    app: &ResolvedApp,
    lane: &Lane,
    lease: &Lease,
    role: Option<&str>,
    input: &str,
    native: Option<&str>,
) -> Result<(Value, Value)> {
    let mut profile = app.profile(role)?;
    let def = app.definition();
    let spec = app.worker_spec(lease, role, input, native)?;
    let preview = lane.preview(spec.clone()).await?;
    ensure!(
        preview["valid"] == true,
        "PREVIEW_DENIED {}",
        preview["reason"].as_str().unwrap_or("invalid")
    );
    let enabled: Vec<String> = serde_json::from_value(preview["capabilities"].clone())?;
    profile.narrow(&enabled, &profile.probe_revision.clone())?;
    let implicit = app.requirements(role)?;
    let m = def.manifest();
    let actual = capability::preflight(
        &profile,
        def.app_digest(),
        &m.requires,
        &m.prefers,
        &implicit,
        None,
    )?;
    actual.ensure_ready()?;
    ensure!(
        native.is_none() || enabled.iter().any(|feature| feature == "native-resume"),
        "PROFILE_REVISION_CHANGED"
    );
    Ok((spec, json!({"capabilities":actual,"worker":preview})))
}

// The request may be dropped while a claim is queued on SQLite or while
// a prompt hook runs. Any cleanup is fenced by this attempt's unique lease.
struct PendingLease {
    state: Option<(SqliteStore, Lease)>,
    dispatched: bool,
}
impl PendingLease {
    fn new(store: &SqliteStore, lease: &Lease) -> Self {
        Self {
            state: Some((store.clone(), lease.clone())),
            dispatched: false,
        }
    }
    fn disarm(&mut self) {
        self.state = None;
    }
}
impl Drop for PendingLease {
    fn drop(&mut self) {
        if let Some((store, lease)) = self.state.take()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            let dispatched = self.dispatched;
            rt.spawn(async move {
                if dispatched {
                    let _ = store.finish(&lease, "interrupted").await;
                } else {
                    let _ = store.reject_before_dispatch(&lease, "cancelled").await;
                }
            });
        }
    }
}
