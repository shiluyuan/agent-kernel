//! Small local protocol for Rust-owned runtime admission.
//!
//! This process deliberately exposes only lifecycle decisions. Worker launch
//! configuration, credentials and SDK callbacks stay in the trusted caller.
//! A caller can therefore move its pool accounting to Rust without moving its
//! product-specific HOME or event handlers into the Host protocol.

use crate::client::LaneSender;
use crate::run_registry::{
    ContextSnapshotCreate, ContextSnapshotFork, ContextSnapshotMerge, ContextSnapshotReconcile,
    LaneBind, LaneClose, LaneEventAck, LaneEventAppend, LaneEventNext, RunCreate, RunJoin, RunList,
    RunFinish, RunHeartbeat, RunRegistry, RunState, RunTransition, WorkspaceLeaseAcquire,
    WorkspaceLeaseRelease,
};
use crate::runtime_service::{RuntimeHandle, RuntimeService};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{Mutex, mpsc},
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// Keep the supervisor envelope at the same limit as the Worker wire. A
// `run.start` can legitimately carry a large context plan, and lowering the
// limit at the Host boundary would make the Rust-owned path less capable than
// the direct Worker path.
const FRAME_LIMIT: usize = agent_kernel::protocol::FRAME_LIMIT;

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerWorkerLimits {
    max_per_owner: Option<usize>,
    max_workers: Option<usize>,
    max_idle_workers: Option<usize>,
    max_active: Option<usize>,
    max_pending: Option<usize>,
    max_per_runtime: Option<usize>,
    max_uses: Option<usize>,
    idle_ms: Option<u64>,
    wait_ms: Option<u64>,
    #[serde(rename = "idleRssMiB", alias = "idleRssMib")]
    idle_rss_mib: Option<u64>,
    session_only: Option<bool>,
    #[serde(default)]
    modes: HashMap<String, String>,
}

impl ServerWorkerLimits {
    fn resolve(self) -> Result<agent_kernel::server::Limits> {
        let modes = self.modes;
        let defaults = agent_kernel::server::Limits::default();
        let mut limits = agent_kernel::server::Limits {
            max_workers: self.max_workers.unwrap_or(defaults.max_workers),
            max_idle_workers: self.max_idle_workers.or(defaults.max_idle_workers),
            max_active: self.max_active.unwrap_or(defaults.max_active),
            max_pending: self.max_pending.unwrap_or(defaults.max_pending),
            max_per_runtime: self.max_per_runtime.unwrap_or(defaults.max_per_runtime),
            max_uses: self.max_uses.unwrap_or(defaults.max_uses),
            idle_ms: self.idle_ms.unwrap_or(defaults.idle_ms),
            wait_ms: self.wait_ms.unwrap_or(defaults.wait_ms),
            idle_rss_mib: self.idle_rss_mib.unwrap_or(defaults.idle_rss_mib),
            session_only: self.session_only.unwrap_or(defaults.session_only),
            mode_overrides: defaults.mode_overrides,
        };
        for (backend, mode) in modes {
            limits.set_mode_override(&backend, &mode)?;
        }
        limits.validate()?;
        Ok(limits)
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "method",
    content = "params",
    deny_unknown_fields
)]
#[allow(clippy::large_enum_variant)]
enum Request {
    #[serde(rename = "context.snapshot.create")]
    ContextSnapshotCreate {
        #[serde(flatten)]
        input: ContextSnapshotCreate,
    },
    #[serde(rename = "context.snapshot.fork")]
    ContextSnapshotFork {
        #[serde(flatten)]
        input: ContextSnapshotFork,
    },
    #[serde(rename = "context.snapshot.merge")]
    ContextSnapshotMerge {
        #[serde(flatten)]
        input: ContextSnapshotMerge,
    },
    #[serde(rename = "context.snapshot.reconcile")]
    ContextSnapshotReconcile {
        #[serde(flatten)]
        input: ContextSnapshotReconcile,
    },
    #[serde(rename = "workspace.lease.acquire")]
    WorkspaceLeaseAcquire {
        #[serde(flatten)]
        input: WorkspaceLeaseAcquire,
    },
    #[serde(rename = "workspace.lease.release")]
    WorkspaceLeaseRelease {
        #[serde(flatten)]
        input: WorkspaceLeaseRelease,
    },
    #[serde(rename = "run.create")]
    RunCreate {
        #[serde(flatten)]
        input: RunCreate,
    },
    #[serde(rename = "run.spawn")]
    RunSpawn {
        #[serde(flatten)]
        input: RunCreate,
    },
    #[serde(rename = "run.admit")]
    RunAdmit {
        #[serde(flatten)]
        input: RunTransition,
    },
    #[serde(rename = "run.start")]
    RunStart {
        #[serde(flatten)]
        input: RunTransition,
    },
    #[serde(rename = "run.heartbeat")]
    RunHeartbeat {
        #[serde(flatten)]
        input: RunHeartbeat,
    },
    #[serde(rename = "run.finish")]
    RunFinish {
        #[serde(flatten)]
        input: RunFinish,
    },
    #[serde(rename = "run.recover")]
    RunRecover {
        #[serde(flatten)]
        input: RunTransition,
    },
    #[serde(rename = "run.cancel")]
    RunCancel {
        #[serde(flatten)]
        input: RunTransition,
    },
    #[serde(rename = "run.pause")]
    RunPause {
        #[serde(flatten)]
        input: RunTransition,
    },
    #[serde(rename = "run.resume")]
    RunResume {
        #[serde(flatten)]
        input: RunTransition,
    },
    #[serde(rename = "run.close")]
    RunClose {
        #[serde(flatten)]
        input: RunTransition,
    },
    #[serde(rename = "run.get")]
    RunGet {
        #[serde(rename = "runId")]
        run_id: String,
    },
    #[serde(rename = "run.list")]
    RunList {
        #[serde(flatten)]
        filter: RunList,
    },
    #[serde(rename = "run.join")]
    RunJoin {
        #[serde(flatten)]
        input: RunJoin,
    },
    #[serde(rename = "run.bind_lane")]
    RunBindLane {
        #[serde(flatten)]
        input: LaneBind,
    },
    #[serde(rename = "run.event.append")]
    RunEventAppend {
        #[serde(flatten)]
        input: LaneEventAppend,
    },
    #[serde(rename = "run.event.next")]
    RunEventNext {
        #[serde(flatten)]
        input: LaneEventNext,
    },
    #[serde(rename = "run.event.ack")]
    RunEventAck {
        #[serde(flatten)]
        input: LaneEventAck,
    },
    #[serde(rename = "run.lane.close")]
    RunLaneClose {
        #[serde(flatten)]
        input: LaneClose,
    },
    Open {
        #[serde(rename = "admissionId", default)]
        admission_id: Option<String>,
        #[serde(default)]
        owner: Option<String>,
        #[serde(default)]
        route: Option<Value>,
        scope: String,
        actor: String,
        profile: String,
    },
    Partition {
        owner: String,
        actor: String,
        session: String,
        generation: String,
        profile: String,
    },
    RegisterWorker {
        #[serde(default)]
        profile: Option<String>,
        binary: String,
        config: String,
        #[serde(default)]
        env: HashMap<String, String>,
        #[serde(default)]
        mode: Option<String>,
        #[serde(default)]
        limits: Option<ServerWorkerLimits>,
    },
    RemoveWorker {
        profile: String,
        #[serde(default)]
        drain_ms: Option<u64>,
    },
    ChannelOpen {
        #[serde(rename = "handleId")]
        handle_id: String,
    },
    ChannelFrame {
        #[serde(rename = "channelId")]
        channel_id: String,
        frame: Value,
    },
    ChannelClose {
        #[serde(rename = "channelId")]
        channel_id: String,
    },
    Ready {
        #[serde(rename = "handleId")]
        handle_id: String,
    },
    Release {
        #[serde(rename = "handleId")]
        handle_id: String,
    },
    Stats,
    Drain,
    CancelOpen {
        #[serde(rename = "admissionId")]
        admission_id: String,
    },
    Close,
}

struct HandleEntry {
    runtime: RuntimeHandle,
    route: Option<Value>,
}
type Handles = Arc<Mutex<HashMap<String, HandleEntry>>>;
type Opens = Arc<Mutex<HashMap<String, CancellationToken>>>;
type CancelledOpens = Arc<Mutex<HashSet<String>>>;

struct Channel {
    sender: LaneSender,
    handle: RuntimeHandle,
    route: Option<Value>,
    bound: bool,
}
type Channels = Arc<Mutex<HashMap<String, Channel>>>;

/// Remove a channel exactly once and release its Rust runtime lease.
///
/// Worker EOF, an explicit `channelClose`, and supervisor shutdown can all
/// race.  Keeping the removal in one helper makes the lease release
/// idempotent and prevents a dead channel from pinning an admission slot.
async fn release_channel(
    service: &Arc<RuntimeService>,
    channels: &Channels,
    channel_id: &str,
) -> Result<bool> {
    let Some(channel) = channels.lock().await.remove(channel_id) else {
        return Ok(false);
    };
    channel.sender.close();
    service.release_runtime(&channel.handle).await?;
    Ok(true)
}

/// Serve the local runtime-pool protocol on stdin/stdout.
pub async fn serve(args: &[String]) -> Result<()> {
    let (db, max_sessions, max_active, idle_ms) = parse_args(args)?;
    let store = crate::store::SqliteStore::open(db).await?;
    let registry = RunRegistry::open(store.clone()).await?;
    let service = RuntimeService::open_with_idle(
        store,
        max_sessions,
        max_active,
        Duration::from_millis(idle_ms),
    )
    .await?;
    let handles: Handles = Arc::new(Mutex::new(HashMap::new()));
    let opens: Opens = Arc::new(Mutex::new(HashMap::new()));
    let cancelled_opens: CancelledOpens = Arc::new(Mutex::new(HashSet::new()));
    let channels: Channels = Arc::new(Mutex::new(HashMap::new()));
    let mut input = BufReader::new(tokio::io::stdin());
    let (out, mut output) = mpsc::channel::<Vec<u8>>(64);
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(frame) = output.recv().await {
            stdout.write_all(&frame).await?;
            stdout.flush().await?;
        }
        Ok::<_, anyhow::Error>(())
    });
    let mut tasks = JoinSet::new();
    loop {
        let mut line = String::new();
        let size = input.read_line(&mut line).await?;
        if size == 0 {
            break;
        }
        ensure!(size <= FRAME_LIMIT, "FRAME_LIMIT");
        let frame: Value = serde_json::from_str(line.trim_end()).context("INVALID_FRAME")?;
        let id = frame["id"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 128)
            .context("INVALID_ID")?
            .to_owned();
        // The correlation id belongs to the transport envelope. Remove it
        // before deserializing the strict protocol payload so unknown fields
        // cannot accidentally bypass the request schema.
        let mut payload = frame;
        payload
            .as_object_mut()
            .expect("validated JSON object")
            .remove("id");
        let request: Request = serde_json::from_value(payload).context("INVALID_REQUEST")?;
        let service = service.clone();
        let registry = registry.clone();
        let handles = handles.clone();
        let opens = opens.clone();
        let cancelled_opens = cancelled_opens.clone();
        let channels = channels.clone();
        let out = out.clone();
        tasks.spawn(async move {
            let response = match dispatch(
                &service,
                &registry,
                &handles,
                &channels,
                &opens,
                &cancelled_opens,
                &out,
                request,
            )
            .await
            {
                Ok(result) => json!({"id":id,"result":result}),
                Err(error) => json!({"id":id,"error":{"code":error_code(&error)}}),
            };
            let mut bytes = serde_json::to_vec(&response)?;
            ensure!(bytes.len() <= FRAME_LIMIT, "FRAME_LIMIT");
            bytes.push(b'\n');
            out.send(bytes).await.context("OUTPUT_CLOSED")?;
            Ok::<_, anyhow::Error>(())
        });
    }
    while tasks.join_next().await.transpose()?.is_some() {}
    // A broken parent can close stdin without releasing its handles. Treat EOF
    // as an ownership loss so the Host does not remain alive waiting forever
    // on capacity slots that no caller can release anymore.
    let leaked = handles
        .lock()
        .await
        .drain()
        .map(|(_, entry)| entry.runtime)
        .collect::<Vec<_>>();
    for handle in leaked {
        service.release_runtime(&handle).await?;
    }
    let leaked = channels
        .lock()
        .await
        .drain()
        .map(|(_, channel)| channel)
        .collect::<Vec<_>>();
    for channel in leaked {
        channel.sender.close();
        service.release_runtime(&channel.handle).await?;
    }
    drop(out);
    writer.await??;
    service.close().await
}

#[allow(clippy::too_many_arguments)]
async fn dispatch(
    service: &Arc<RuntimeService>,
    registry: &RunRegistry,
    handles: &Handles,
    channels: &Channels,
    opens: &Opens,
    cancelled_opens: &CancelledOpens,
    out: &mpsc::Sender<Vec<u8>>,
    request: Request,
) -> Result<Value> {
    match request {
        Request::ContextSnapshotCreate { input } => {
            Ok(json!({"snapshot": registry.create_snapshot(input).await?}))
        }
        Request::ContextSnapshotFork { input } => {
            Ok(json!({"snapshot": registry.fork_snapshot(input).await?}))
        }
        Request::ContextSnapshotMerge { input } => {
            Ok(json!({"snapshot": registry.merge_snapshot(input).await?}))
        }
        Request::ContextSnapshotReconcile { input } => {
            Ok(json!({"snapshot": registry.reconcile_snapshot(input).await?}))
        }
        Request::WorkspaceLeaseAcquire { input } => {
            Ok(json!({"lease": registry.acquire_workspace_lease(input).await?}))
        }
        Request::WorkspaceLeaseRelease { input } => {
            Ok(json!({"lease": registry.release_workspace_lease(input).await?}))
        }
        Request::RunCreate { input } => {
            let (run, created) = registry.create(input).await?;
            Ok(json!({"run":run,"created":created}))
        }
        Request::RunSpawn { input } => {
            let (run, created) = registry.spawn(input).await?;
            Ok(json!({"run":run,"created":created}))
        }
        Request::RunAdmit { input } => {
            ensure!(
                input.runtime_revision.is_some(),
                "RUNTIME_REVISION_REQUIRED"
            );
            Ok(json!({"run": registry.admit(input).await?}))
        }
        Request::RunStart { input } => {
            ensure!(
                input.runtime_revision.is_some(),
                "RUNTIME_REVISION_REQUIRED"
            );
            Ok(json!({"run": registry.start(input).await?}))
        }
        Request::RunHeartbeat { input } => {
            Ok(json!({"run": registry.heartbeat(input).await?}))
        }
        Request::RunFinish { input } => {
            Ok(json!({"run": registry.finish(input).await?}))
        }
        Request::RunRecover { input } => {
            ensure!(
                input.runtime_revision.is_some(),
                "RUNTIME_REVISION_REQUIRED"
            );
            Ok(json!({"run": registry.recover(input).await?}))
        }
        Request::RunCancel { input } => {
            ensure!(
                input.runtime_revision.is_some(),
                "RUNTIME_REVISION_REQUIRED"
            );
            Ok(json!({"run": registry.transition(input, RunState::Cancelled).await?}))
        }
        Request::RunPause { input } => {
            ensure!(
                input.runtime_revision.is_some(),
                "RUNTIME_REVISION_REQUIRED"
            );
            Ok(json!({"run": registry.transition(input, RunState::Paused).await?}))
        }
        Request::RunResume { input } => {
            ensure!(
                input.runtime_revision.is_some(),
                "RUNTIME_REVISION_REQUIRED"
            );
            Ok(json!({"run": registry.transition(input, RunState::Active).await?}))
        }
        Request::RunClose { input } => {
            ensure!(
                input.runtime_revision.is_some(),
                "RUNTIME_REVISION_REQUIRED"
            );
            Ok(json!({"run": registry.transition(input, RunState::Closed).await?}))
        }
        Request::RunGet { run_id } => Ok(json!({"run": registry.get(&run_id).await?})),
        Request::RunList { filter } => Ok(json!({"runs": registry.list(filter).await?})),
        Request::RunJoin { input } => Ok(json!({"join": registry.join(input).await?})),
        Request::RunBindLane { input } => Ok(json!({"run": registry.bind_lane(input).await?})),
        Request::RunEventAppend { input } => {
            Ok(json!({"event": registry.append_event(input).await?}))
        }
        Request::RunEventNext { input } => Ok(json!({"events": registry.next_event(input).await?})),
        Request::RunEventAck { input } => Ok(json!({"event": registry.ack_event(input).await?})),
        Request::RunLaneClose { input } => Ok(json!({"run": registry.close_lane(input).await?})),
        Request::Partition {
            owner,
            actor,
            session,
            generation,
            profile,
        } => {
            ensure!(
                !owner.is_empty()
                    && owner.len() <= 512
                    && !actor.is_empty()
                    && actor.len() <= 512
                    && !session.is_empty()
                    && session.len() <= 512
                    && !generation.is_empty()
                    && generation.len() <= 128,
                "invalid partition identity"
            );
            ensure!(
                !profile.is_empty() && profile.len() <= 256,
                "invalid worker profile"
            );
            service.touch_worker(&profile).await;
            let scope = digest_json(&[
                owner.as_str(),
                session.as_str(),
                generation.as_str(),
                profile.as_str(),
            ]);
            let owner_digest = digest_json(&[owner.as_str()]);
            let actor = digest_json(&[actor.as_str()]);
            Ok(json!({"scope": scope, "actor": actor, "owner": owner_digest}))
        }
        Request::Open {
            admission_id,
            owner,
            route,
            scope,
            actor,
            profile,
        } => {
            let cancel = CancellationToken::new();
            if let Some(id) = admission_id.as_deref() {
                ensure!(!id.is_empty() && id.len() <= 128, "invalid admission id");
                if cancelled_opens.lock().await.remove(id) {
                    anyhow::bail!("RUNTIME_CANCELLED");
                }
                opens.lock().await.insert(id.to_owned(), cancel.clone());
            }
            let result = service
                .open_runtime_for_owner_cancelled(
                    owner.as_deref().unwrap_or("default"),
                    &scope,
                    &actor,
                    &profile,
                    cancel,
                )
                .await;
            if let Some(id) = admission_id.as_deref() {
                opens.lock().await.remove(id);
            }
            let handle = result?;
            let handle_id = Uuid::new_v4().to_string();
            handles.lock().await.insert(
                handle_id.clone(),
                HandleEntry {
                    runtime: handle,
                    route,
                },
            );
            Ok(json!({"handleId":handle_id,"ready":false,"profile":profile}))
        }
        Request::RegisterWorker {
            profile,
            binary,
            config,
            env,
            mode,
            limits,
        } => {
            let mode = mode.unwrap_or_else(|| "pool".to_owned());
            ensure!(
                matches!(mode.as_str(), "pool" | "server"),
                "invalid worker mode"
            );
            let raw_limits = limits.clone();
            let limits = if mode == "server" {
                if let Some(limit) = raw_limits.as_ref().and_then(|value| value.max_per_owner) {
                    service.set_max_per_owner(limit)?;
                }
                Some(limits.unwrap_or_default().resolve()?)
            } else {
                if let Some(value) = &limits {
                    if let Some(limit) = value.max_per_owner {
                        service.set_max_per_owner(limit)?;
                    }
                    ensure!(
                        value.max_workers.is_none()
                            && value.max_idle_workers.is_none()
                            && value.max_active.is_none()
                            && value.max_pending.is_none()
                            && value.max_per_runtime.is_none()
                            && value.max_uses.is_none()
                            && value.idle_ms.is_none()
                            && value.wait_ms.is_none()
                            && value.idle_rss_mib.is_none()
                            && value.session_only.is_none(),
                        "pool mode accepts only maxPerOwner"
                    );
                }
                None
            };
            let launch = if mode == "server" {
                limits.as_ref().map(|value| {
                    json!({
                        "maxWorkers": value.max_workers,
                        "maxIdleWorkers": value.max_idle_workers,
                        "maxActive": value.max_active,
                        "maxPending": value.max_pending,
                        "maxPerRuntime": value.max_per_runtime,
                        "maxUses": value.max_uses,
                        "idleMs": value.idle_ms,
                        "waitMs": value.wait_ms,
                        "idleRssMiB": value.idle_rss_mib,
                        "sessionOnly": value.session_only,
                        "maxPerOwner": raw_limits.as_ref().and_then(|raw| raw.max_per_owner),
                        "modes": value.mode_overrides_json(),
                    })
                })
            } else {
                raw_limits.as_ref().map(|value| {
                    json!({
                        "maxPerOwner": value.max_per_owner,
                    })
                })
            };
            let launch = json!({"mode":mode,"limits":launch});
            let computed = worker_profile_with_launch(&binary, &config, &env, &launch)?;
            if let Some(expected) = profile {
                ensure!(expected == computed, "worker profile mismatch");
            }
            let env = env.into_iter().collect::<Vec<_>>();
            if let Some(limits) = limits {
                service
                    .spawn_server_worker(
                        &computed,
                        Path::new(&binary),
                        Path::new(&config),
                        &env,
                        limits,
                    )
                    .await?;
            } else {
                service
                    .spawn_worker(&computed, Path::new(&binary), Path::new(&config), &env)
                    .await?;
            }
            Ok(json!({"registered":true,"profile":computed}))
        }
        Request::RemoveWorker { profile, drain_ms } => {
            let limit = Duration::from_millis(drain_ms.unwrap_or(20_000).clamp(1, 120_000));
            service.remove_worker(&profile, limit).await?;
            Ok(json!({"removed":true,"profile":profile}))
        }
        Request::ChannelOpen { handle_id } => {
            let entry = handles
                .lock()
                .await
                .remove(&handle_id)
                .context("RUNTIME_UNKNOWN_LEASE")?;
            match service.open_channel(&entry.runtime).await {
                Ok(mut lane) => {
                    let sender = lane.sender();
                    let channel_id = Uuid::new_v4().to_string();
                    let output = out.clone();
                    let channel = channel_id.clone();
                    let service_for_close = service.clone();
                    let channels_for_close = channels.clone();
                    // Publish the channel before polling the Worker. A fast
                    // Worker can close immediately after `open`, and the
                    // output task must still find the entry to release its
                    // lease exactly once.
                    channels.lock().await.insert(
                        channel_id.clone(),
                        Channel {
                            sender,
                            handle: entry.runtime,
                            route: entry.route,
                            bound: false,
                        },
                    );
                    tokio::spawn(async move {
                        while let Some(frame) = lane.next_frame().await {
                            service_for_close.record_queue_event(&frame);
                            let mut bytes =
                                match serde_json::to_vec(&json!({"channel":channel,"frame":frame}))
                                {
                                    Ok(bytes) => bytes,
                                    Err(_) => break,
                                };
                            bytes.push(b'\n');
                            if output.send(bytes).await.is_err() {
                                break;
                            }
                        }
                        // The Worker may close a lane without receiving the
                        // caller's `channelClose` (crash, restart, or a
                        // normal terminal close). Release the lease here so
                        // pending admission cannot remain blocked forever.
                        let _ = release_channel(&service_for_close, &channels_for_close, &channel)
                            .await;
                        if let Ok(mut bytes) =
                            serde_json::to_vec(&json!({"channel":channel,"closed":true}))
                        {
                            bytes.push(b'\n');
                            let _ = output.send(bytes).await;
                        }
                    });
                    Ok(json!({"channelId":channel_id,"hostInitialized":true}))
                }
                Err(error) => {
                    handles.lock().await.insert(handle_id, entry);
                    Err(error)
                }
            }
        }
        Request::ChannelFrame { channel_id, frame } => {
            let mut channels = channels.lock().await;
            let channel = channels
                .get_mut(&channel_id)
                .context("RUNTIME_UNKNOWN_CHANNEL")?;
            if frame["method"] == "run.start" && !channel.bound {
                ensure!(
                    route_matches(channel.route.as_ref(), frame.get("params")),
                    "RUNTIME_SCOPE_MISMATCH"
                );
                channel.sender.bind_spec(&frame["params"])?;
                channel.bound = true;
            }
            channel.sender.send(frame)?;
            Ok(json!({"sent":true}))
        }
        Request::ChannelClose { channel_id } => {
            // Closing is deliberately idempotent.  A Worker EOF can release
            // the channel just before the caller sends its final close.
            release_channel(service, channels, &channel_id).await?;
            Ok(json!({"closed":true}))
        }
        Request::Ready { handle_id } => {
            let handles = handles.lock().await;
            let entry = handles.get(&handle_id).context("RUNTIME_UNKNOWN_LEASE")?;
            service.ready_runtime(&entry.runtime).await?;
            Ok(json!({"ready":true}))
        }
        Request::Release { handle_id } => {
            let entry = handles
                .lock()
                .await
                .remove(&handle_id)
                .context("RUNTIME_UNKNOWN_LEASE")?;
            service.release_runtime(&entry.runtime).await?;
            Ok(json!({"released":true}))
        }
        Request::Stats => {
            // Worker statistics describe engine reuse and retirement, while
            // RuntimeService owns the Host admission slots and queue. Merge
            // both views here so clients never infer queue state from the
            // backend process alone.
            let host = service.stats();
            let Some(mut worker) = service.worker_stats().await? else {
                return Ok(host);
            };
            if let (Some(host), Some(worker)) = (host.as_object(), worker.as_object_mut()) {
                for (source, target) in [
                    ("capacity", "hostCapacity"),
                    ("activeSlots", "hostActiveSlots"),
                    ("pendingSlots", "hostPendingSlots"),
                    ("closed", "hostClosed"),
                ] {
                    if let Some(value) = host.get(source) {
                        worker.insert(target.to_owned(), value.clone());
                    }
                }
                // A pool Worker has no inner scheduler and therefore cannot
                // report queue counters itself. In that mode the Host's
                // transport observer is authoritative. Keep an inner server
                // scheduler's richer counters when they are present.
                if !worker.get("queue").is_some_and(Value::is_object)
                    && let Some(queue) = host.get("queue")
                {
                    worker.insert("queue".into(), queue.clone());
                }
            }
            Ok(worker)
        }
        Request::Drain => {
            service.drain_workers().await?;
            Ok(json!({"draining":true}))
        }
        Request::CancelOpen { admission_id } => {
            ensure!(
                !admission_id.is_empty() && admission_id.len() <= 128,
                "invalid admission id"
            );
            let token = opens.lock().await.get(&admission_id).cloned();
            let cancelled = if let Some(token) = token {
                token.cancel();
                true
            } else {
                let mut cancelled = cancelled_opens.lock().await;
                if cancelled.len() >= 4096 {
                    cancelled.clear();
                }
                cancelled.insert(admission_id.clone());
                true
            };
            Ok(json!({"cancelled":cancelled}))
        }
        Request::Close => {
            let handles = handles
                .lock()
                .await
                .drain()
                .map(|(_, entry)| entry.runtime)
                .collect::<Vec<_>>();
            for handle in handles {
                service.release_runtime(&handle).await?;
            }
            let channels = channels
                .lock()
                .await
                .drain()
                .map(|(_, channel)| channel)
                .collect::<Vec<_>>();
            for channel in channels {
                channel.sender.close();
                service.release_runtime(&channel.handle).await?;
            }
            service.close().await?;
            Ok(json!({"closed":true}))
        }
    }
}

/// Compare the immutable route selected during admission with the first turn
/// sent through the logical channel. Turn-local fields such as input, IDs,
/// history and attachments are intentionally excluded from this fence.
fn route_matches(expected: Option<&Value>, actual: Option<&Value>) -> bool {
    let Some(expected) = expected else {
        return true;
    };
    let Some(actual) = actual else { return false };
    const FIELDS: &[&str] = &[
        "backend",
        "sessionId",
        "policyRef",
        "workspaceRef",
        "requiredCapabilities",
        "agentRef",
        "botRef",
        "model",
        "modelRef",
        "providerRef",
        "reasoningEffort",
        "modeId",
        "systemPrompt",
        "credentialRef",
        "tools",
        "skills",
        "extensions",
        "extensionRevision",
    ];
    FIELDS.iter().all(|field| {
        expected
            .get(*field)
            .is_none_or(|value| actual.get(*field) == Some(value))
    })
}

fn digest_json(parts: &[&str]) -> String {
    let bytes = serde_json::to_vec(parts).expect("string arrays serialize");
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
fn worker_profile(binary: &str, config: &str, env: &HashMap<String, String>) -> Result<String> {
    worker_profile_with_launch(binary, config, env, &json!({"mode":"pool","limits":null}))
}

fn worker_profile_with_launch(
    binary: &str,
    config: &str,
    env: &HashMap<String, String>,
    launch: &Value,
) -> Result<String> {
    let config_digest =
        Sha256::digest(std::fs::read(config).context("RUNTIME_CONFIG_UNAVAILABLE")?);
    let mut environment = env.iter().collect::<Vec<_>>();
    environment.sort_by_key(|(left, _)| *left);
    let facts = json!([
        binary,
        config,
        config_digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>(),
        environment,
        launch,
    ]);
    let bytes = serde_json::to_vec(&facts).expect("worker facts serialize");
    let digest = Sha256::digest(bytes);
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn error_code(error: &anyhow::Error) -> String {
    error
        .to_string()
        .split([' ', ':'])
        .next()
        .unwrap_or("HOST_ERROR")
        .chars()
        .take(64)
        .collect()
}

fn parse_args(args: &[String]) -> Result<(PathBuf, usize, usize, u64)> {
    let mut db = PathBuf::from(":memory:");
    let mut max_sessions = 1024;
    let mut max_active = 32;
    let mut idle_ms = 300_000;
    let mut seen = std::collections::HashSet::new();
    let mut values = args.iter();
    while let Some(flag) = values.next() {
        ensure!(seen.insert(flag), "duplicate option");
        let value = values.next().context("missing option value")?;
        match flag.as_str() {
            "--db" => db = value.into(),
            "--max-sessions" => max_sessions = value.parse()?,
            "--max-active" => max_active = value.parse()?,
            "--idle-ms" => idle_ms = value.parse()?,
            _ => anyhow::bail!("unknown option"),
        }
    }
    ensure!((1..=65_536).contains(&max_sessions), "invalid max sessions");
    ensure!((1..=65_536).contains(&max_active), "invalid max active");
    ensure!(idle_ms <= 86_400_000, "invalid idle timeout");
    Ok((db, max_sessions, max_active, idle_ms))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_worker_registration_and_channel_requests() -> Result<()> {
        let run: Request = serde_json::from_value(json!({
            "method":"run.create",
            "params": {
                "runId":"run-1", "idempotencyKey":"idem-1", "tenantId":"tenant",
                "botId":"bot", "botRevision":"rev-1", "sessionId":"session",
                "taskId":"task", "harnessId":"codex", "runtimeRevision":"runtime-1"
            }
        }))?;
        assert!(matches!(run, Request::RunCreate { .. }));
        let snapshot: Request = serde_json::from_value(json!({
            "method":"context.snapshot.create",
            "params":{"snapshotId":"snap","runId":"run-1","runtimeRevision":"runtime-1","digest":"digest"}
        }))?;
        assert!(matches!(snapshot, Request::ContextSnapshotCreate { .. }));
        let lease: Request = serde_json::from_value(json!({
            "method":"workspace.lease.acquire",
            "params":{"leaseId":"lease","workspaceRef":"workspace","runId":"run-1","runtimeRevision":"runtime-1","mode":"writeExclusive","ttlMs":1000}
        }))?;
        assert!(matches!(lease, Request::WorkspaceLeaseAcquire { .. }));
        let spawn: Request = serde_json::from_value(json!({
            "method":"run.spawn",
            "params": {
                "runId":"run-child", "idempotencyKey":"idem-child", "tenantId":"tenant",
                "botId":"bot", "botRevision":"rev-1", "sessionId":"session",
                "taskId":"task-child", "parentRunId":"run-1", "harnessId":"dsh",
                "runtimeRevision":"runtime-1"
            }
        }))?;
        assert!(matches!(spawn, Request::RunSpawn { .. }));
        let transition: Request = serde_json::from_value(json!({
            "method":"run.start", "params":{"runId":"run-1", "runtimeRevision":"runtime-1"}
        }))?;
        assert!(matches!(transition, Request::RunStart { .. }));
        let heartbeat: Request = serde_json::from_value(json!({
            "method":"run.heartbeat", "params":{"runId":"run-1", "runtimeRevision":"runtime-1"}
        }))?;
        assert!(matches!(heartbeat, Request::RunHeartbeat { .. }));
        let finish: Request = serde_json::from_value(json!({
            "method":"run.finish", "params":{"runId":"run-1", "runtimeRevision":"runtime-1", "status":"succeeded"}
        }))?;
        assert!(matches!(finish, Request::RunFinish { .. }));
        let recover: Request = serde_json::from_value(json!({
            "method":"run.recover", "params":{"runId":"run-1", "runtimeRevision":"runtime-1"}
        }))?;
        assert!(matches!(recover, Request::RunRecover { .. }));
        let list: Request = serde_json::from_value(json!({
            "method":"run.list", "params":{"tenantId":"tenant", "limit":10}
        }))?;
        assert!(matches!(list, Request::RunList { .. }));
        let join: Request = serde_json::from_value(json!({
            "method":"run.join", "params":{"parentRunId":"run-1", "strategy":"all"}
        }))?;
        assert!(matches!(join, Request::RunJoin { .. }));
        let register: Request = serde_json::from_value(json!({
            "method":"registerWorker",
            "params": {
                "profile":"dsh-default",
                "binary":"/opt/kernel/bin/agent-kernel",
                "config":"/opt/kernel/dsh.json",
                "env":{"HOME":"/tmp/kernel"}
            }
        }))?;
        assert!(matches!(register, Request::RegisterWorker { .. }));
        let server: Request = serde_json::from_value(json!({
            "method":"registerWorker",
            "params": {
                "binary":"/opt/kernel/bin/agent-kernel",
                "config":"/opt/kernel/server.json",
                "mode":"server",
                "limits":{"maxWorkers":2,"maxPending":3,"sessionOnly":true,
                    "modes":{"codex":"session","dsh":"ephemeral"}}
            }
        }))?;
        match server {
            Request::RegisterWorker { mode, limits, .. } => {
                assert_eq!(mode.as_deref(), Some("server"));
                let limits = limits.expect("server limits").resolve()?;
                assert_eq!(limits.max_workers, 2);
                assert_eq!(limits.max_pending, 3);
                assert!(limits.session_only);
                assert_eq!(
                    limits.mode_for("codex"),
                    Some(agent_kernel::policy::pool::route::Mode::Session)
                );
                assert_eq!(
                    limits.mode_for("dsh"),
                    Some(agent_kernel::policy::pool::route::Mode::Ephemeral)
                );
            }
            _ => unreachable!(),
        }
        let frame: Request = serde_json::from_value(json!({
            "method":"channelFrame",
            "params":{"channelId":"channel-1","frame":{"jsonrpc":"2.0"}}
        }))?;
        assert!(matches!(frame, Request::ChannelFrame { .. }));
        let cancel: Request = serde_json::from_value(json!({
            "method": "cancelOpen",
            "params": {"admissionId": "open-1"}
        }))?;
        assert!(matches!(cancel, Request::CancelOpen { .. }));
        Ok(())
    }

    #[test]
    fn rejects_unknown_supervisor_fields() {
        let error = serde_json::from_value::<Request>(json!({
            "method":"channelOpen",
            "params":{"handleId":"h","unexpected":true}
        }))
        .expect_err("strict supervisor protocol");
        assert!(error.to_string().contains("unknown field"));
    }

    #[test]
    fn partition_digest_is_stable_and_separates_generation() {
        // The digest format is intentionally a hash of a JSON string array.
        // Keep one fixed vector here so a Node/Rust partition change cannot
        // silently strand existing sessions behind a different route key.
        assert_eq!(
            digest_json(&["owner", "session", "stable", "profile"]),
            "b7dcb4cee25a375ca7dbbde0f7f0b8f6e0dd9d85d74c3a3c13473ae8e1df747c"
        );
        assert_eq!(
            digest_json(&["actor"]),
            "06065e1c766a0faa2d4fdeea549c32489ac388ddbe89e5ed82393854349dd22f"
        );
        assert_ne!(
            digest_json(&["owner", "session", "stable", "profile"]),
            digest_json(&["owner", "session", "replacement", "profile"])
        );
        assert_ne!(digest_json(&["actor"]), digest_json(&["other-actor"]));
    }

    #[test]
    fn parses_partition_request_with_strict_fields() -> Result<()> {
        let request: Request = serde_json::from_value(json!({
            "method": "partition",
            "params": {
                "owner": "ark",
                "actor": "user-1",
                "session": "session-1",
                "generation": "stable",
                "profile": "profile"
            }
        }))?;
        assert!(matches!(request, Request::Partition { .. }));
        let error = serde_json::from_value::<Request>(json!({
            "method": "partition",
            "params": {
                "owner": "ark",
                "actor": "user-1",
                "session": "session-1",
                "generation": "stable",
                "profile": "profile",
                "extra": true
            }
        }))
        .expect_err("partition request remains strict");
        assert!(error.to_string().contains("unknown field"));
        Ok(())
    }

    #[test]
    fn worker_profile_is_order_independent_and_config_bound() -> Result<()> {
        let mut config = tempfile::NamedTempFile::new()?;
        config.write_all(b"worker-config-v1")?;
        let mut first = HashMap::new();
        first.insert("Z_KEY".to_owned(), "z".to_owned());
        first.insert("A_KEY".to_owned(), "a".to_owned());
        let mut second = HashMap::new();
        second.insert("A_KEY".to_owned(), "a".to_owned());
        second.insert("Z_KEY".to_owned(), "z".to_owned());
        let one = worker_profile("/worker", config.path().to_str().unwrap(), &first)?;
        let two = worker_profile("/worker", config.path().to_str().unwrap(), &second)?;
        assert_eq!(one, two);
        config.write_all(b"-changed")?;
        let changed = worker_profile("/worker", config.path().to_str().unwrap(), &first)?;
        assert_ne!(one, changed);
        let pool = worker_profile_with_launch(
            "/worker",
            config.path().to_str().unwrap(),
            &first,
            &json!({"mode":"pool","limits":null}),
        )?;
        let server = worker_profile_with_launch(
            "/worker",
            config.path().to_str().unwrap(),
            &first,
            &json!({"mode":"server","limits":{"maxWorkers":2}}),
        )?;
        assert_ne!(pool, server);
        let owner_limited = worker_profile_with_launch(
            "/worker",
            config.path().to_str().unwrap(),
            &first,
            &json!({"mode":"server","limits":{"maxWorkers":2,"maxPerOwner":1}}),
        )?;
        assert_ne!(server, owner_limited);
        Ok(())
    }

    #[test]
    fn parses_and_bounds_idle_worker_timeout() -> Result<()> {
        let args = vec![
            "--max-sessions".to_owned(),
            "4".to_owned(),
            "--max-active".to_owned(),
            "2".to_owned(),
            "--idle-ms".to_owned(),
            "1234".to_owned(),
        ];
        assert_eq!(parse_args(&args)?.3, 1234);
        let invalid = vec!["--idle-ms".to_owned(), "86400001".to_owned()];
        assert!(parse_args(&invalid).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn dispatches_rust_run_heartbeat_and_finish() -> Result<()> {
        let store = crate::store::SqliteStore::open(":memory:").await?;
        let registry = RunRegistry::open(store.clone()).await?;
        let service = RuntimeService::open(store, 4, 4).await?;
        let handles: Handles = Arc::new(Mutex::new(HashMap::new()));
        let channels: Channels = Arc::new(Mutex::new(HashMap::new()));
        let opens: Opens = Arc::new(Mutex::new(HashMap::new()));
        let cancelled: CancelledOpens = Arc::new(Mutex::new(HashSet::new()));
        let (out, mut output) = mpsc::channel(1);
        let input = RunCreate {
            run_id: "protocol-run".into(),
            idempotency_key: "protocol-request".into(),
            tenant_id: "tenant".into(),
            bot_id: "bot".into(),
            bot_revision: "bot-1".into(),
            session_id: "session".into(),
            task_id: "task".into(),
            lane_id: None,
            lane_kind: None,
            parent_run_id: None,
            root_run_id: None,
            context_snapshot_id: None,
            workspace_ref: None,
            policy_ref: None,
            harness_id: "codex".into(),
            model_ref: Some("model".into()),
            runtime_revision: "runtime-1".into(),
            attempt: 1,
            resource_budget: json!({}),
        };
        dispatch(
            &service,
            &registry,
            &handles,
            &channels,
            &opens,
            &cancelled,
            &out,
            Request::RunCreate { input },
        )
        .await?;
        dispatch(
            &service,
            &registry,
            &handles,
            &channels,
            &opens,
            &cancelled,
            &out,
            Request::RunAdmit {
                input: RunTransition {
                    run_id: "protocol-run".into(),
                    runtime_revision: Some("runtime-1".into()),
                    reason: None,
                },
            },
        )
        .await?;
        dispatch(
            &service,
            &registry,
            &handles,
            &channels,
            &opens,
            &cancelled,
            &out,
            Request::RunStart {
                input: RunTransition {
                    run_id: "protocol-run".into(),
                    runtime_revision: Some("runtime-1".into()),
                    reason: None,
                },
            },
        )
        .await?;
        let heartbeat = dispatch(
            &service,
            &registry,
            &handles,
            &channels,
            &opens,
            &cancelled,
            &out,
            Request::RunHeartbeat {
                input: RunHeartbeat {
                    run_id: "protocol-run".into(),
                    runtime_revision: "runtime-1".into(),
                },
            },
        )
        .await?;
        assert_eq!(heartbeat["run"]["state"], "active");
        let finish = dispatch(
            &service,
            &registry,
            &handles,
            &channels,
            &opens,
            &cancelled,
            &out,
            Request::RunFinish {
                input: RunFinish {
                    run_id: "protocol-run".into(),
                    runtime_revision: "runtime-1".into(),
                    status: "succeeded".into(),
                    reason: None,
                },
            },
        )
        .await?;
        assert_eq!(finish["run"]["state"], "completed");
        assert!(output.try_recv().is_err());
        service.close().await?;
        Ok(())
    }
}
