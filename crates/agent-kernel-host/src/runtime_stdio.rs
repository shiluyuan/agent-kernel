//! Small local protocol for Rust-owned runtime admission.
//!
//! This process deliberately exposes only lifecycle decisions. Worker launch
//! configuration, credentials and SDK callbacks stay in the trusted caller.
//! A caller can therefore move its pool accounting to Rust without moving its
//! product-specific HOME or event handlers into the Host protocol.

use crate::client::LaneSender;
use crate::runtime_service::{RuntimeHandle, RuntimeService};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{Mutex, mpsc},
    task::JoinSet,
};
use uuid::Uuid;

// Keep the supervisor envelope at the same limit as the Worker wire. A
// `run.start` can legitimately carry a large context plan, and lowering the
// limit at the Host boundary would make the Rust-owned path less capable than
// the legacy direct Worker path.
const FRAME_LIMIT: usize = agent_kernel::protocol::FRAME_LIMIT;

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerWorkerLimits {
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
}

impl ServerWorkerLimits {
    fn resolve(self) -> Result<agent_kernel::server::Limits> {
        let defaults = agent_kernel::server::Limits::default();
        let limits = agent_kernel::server::Limits {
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
        };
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
enum Request {
    Open {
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
    Close,
}

type Handles = Arc<Mutex<HashMap<String, RuntimeHandle>>>;

struct Channel {
    sender: LaneSender,
    handle: RuntimeHandle,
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
    let service = RuntimeService::open_with_idle(
        store,
        max_sessions,
        max_active,
        Duration::from_millis(idle_ms),
    )
    .await?;
    let handles: Handles = Arc::new(Mutex::new(HashMap::new()));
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
        let handles = handles.clone();
        let channels = channels.clone();
        let out = out.clone();
        tasks.spawn(async move {
            let response = match dispatch(&service, &handles, &channels, &out, request).await {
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
        .map(|(_, handle)| handle)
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

async fn dispatch(
    service: &Arc<RuntimeService>,
    handles: &Handles,
    channels: &Channels,
    out: &mpsc::Sender<Vec<u8>>,
    request: Request,
) -> Result<Value> {
    match request {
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
            let actor = digest_json(&[actor.as_str()]);
            Ok(json!({"scope": scope, "actor": actor}))
        }
        Request::Open {
            scope,
            actor,
            profile,
        } => {
            let handle = service.open_runtime(&scope, &actor, &profile).await?;
            let handle_id = Uuid::new_v4().to_string();
            handles.lock().await.insert(handle_id.clone(), handle);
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
            let limits = if mode == "server" {
                Some(limits.unwrap_or_default().resolve()?)
            } else {
                ensure!(limits.is_none(), "server limits require server worker mode");
                None
            };
            let launch = limits.as_ref().map(|value| {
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
                })
            });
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
            let handle = handles
                .lock()
                .await
                .remove(&handle_id)
                .context("RUNTIME_UNKNOWN_LEASE")?;
            match service.open_channel(&handle).await {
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
                            handle,
                            bound: false,
                        },
                    );
                    tokio::spawn(async move {
                        while let Some(frame) = lane.next_frame().await {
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
                    handles.lock().await.insert(handle_id, handle);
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
            let handle = handles.get(&handle_id).context("RUNTIME_UNKNOWN_LEASE")?;
            service.ready_runtime(handle).await?;
            Ok(json!({"ready":true}))
        }
        Request::Release { handle_id } => {
            let handle = handles
                .lock()
                .await
                .remove(&handle_id)
                .context("RUNTIME_UNKNOWN_LEASE")?;
            service.release_runtime(&handle).await?;
            Ok(json!({"released":true}))
        }
        Request::Stats => Ok(service
            .worker_stats()
            .await?
            .unwrap_or_else(|| service.stats())),
        Request::Drain => {
            service.drain_workers().await?;
            Ok(json!({"draining":true}))
        }
        Request::Close => {
            let handles = handles
                .lock()
                .await
                .drain()
                .map(|(_, handle)| handle)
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
                "limits":{"maxWorkers":2,"maxPending":3,"sessionOnly":true}
            }
        }))?;
        match server {
            Request::RegisterWorker { mode, limits, .. } => {
                assert_eq!(mode.as_deref(), Some("server"));
                let limits = limits.expect("server limits").resolve()?;
                assert_eq!(limits.max_workers, 2);
                assert_eq!(limits.max_pending, 3);
                assert!(limits.session_only);
            }
            _ => unreachable!(),
        }
        let frame: Request = serde_json::from_value(json!({
            "method":"channelFrame",
            "params":{"channelId":"channel-1","frame":{"jsonrpc":"2.0"}}
        }))?;
        assert!(matches!(frame, Request::ChannelFrame { .. }));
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
}
