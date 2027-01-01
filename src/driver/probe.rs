//! Explicit non-business handshake. A successful probe is evidence of
//! protocol compatibility only, not an account check or model certification.
use super::registry::Instance;
use crate::{
    catalog::executable,
    harness::ProbeKind,
    process::{Managed, Pipes},
};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::json;
use std::{
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{process::Command, sync::Semaphore, time::timeout};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Ready,
    MissingDependency,
    LoginRequired,
    Timeout,
    Unsupported,
    VersionChanged,
    Revoked,
    InvalidReply,
    CleanupUnconfirmed,
    Unavailable,
}

// Invalidate held profiles as soon as the executable moves or changes,
// even before check() performs its next full SHA-256 comparison.
#[derive(Clone, Eq, PartialEq)]
struct Stamp(u64, u64, u64, i64, i64);
fn stamp(instance: &Instance) -> Option<Stamp> {
    let meta = instance.executable().metadata().ok()?;
    Some(Stamp(
        meta.dev(),
        meta.ino(),
        meta.len(),
        meta.ctime(),
        meta.ctime_nsec(),
    ))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub status: Status,
    pub revision: String,
    pub positive: Vec<String>,
    pub negative: Vec<String>,
    #[serde(skip)]
    generation: Uuid,
    #[serde(skip)]
    expires: Instant,
    #[serde(skip)]
    stamp: Option<Stamp>,
}

impl Report {
    fn new(instance: &Instance, status: Status) -> Self {
        let ttl = if status == Status::Ready { 300 } else { 15 };
        Self {
            status,
            revision: Uuid::new_v4().to_string(),
            positive: vec![],
            negative: vec![],
            generation: instance.generation,
            expires: Instant::now() + Duration::from_secs(ttl),
            stamp: stamp(instance),
        }
    }

    pub fn current(&self, instance: &Instance) -> bool {
        instance.active()
            && instance.generation == self.generation
            && self.expires > Instant::now()
            && self.stamp == stamp(instance)
    }
}

/// SHA-256 implementation supplied by the trusted embedding Host. The Worker
/// keeps its existing dependency tree. Verify even before returning a hit.
pub type FileDigest = fn(&Path) -> std::io::Result<[u8; 32]>;

#[derive(Clone)]
pub struct Probes {
    slots: Arc<Semaphore>,
    deadline: Duration,
    digest: FileDigest,
}

impl Probes {
    pub fn new(limit: usize, deadline: Duration, digest: FileDigest) -> Result<Self> {
        ensure!(
            (1..=64).contains(&limit) && !deadline.is_zero() && deadline <= Duration::from_secs(60),
            "invalid probe limits"
        );
        Ok(Self {
            slots: Arc::new(Semaphore::new(limit)),
            deadline,
            digest,
        })
    }

    async fn verify(&self, instance: &Instance) -> Option<Status> {
        let path = instance.executable().to_owned();
        let digest = self.digest;
        let expected = instance.release().executable_sha256;
        if !instance.active() {
            return Some(Status::Revoked);
        }
        if !executable(&path) {
            return Some(Status::MissingDependency);
        }
        match tokio::task::spawn_blocking(move || digest(&path)).await {
            Ok(Ok(actual)) if expected == actual => None,
            Ok(Ok(_)) => Some(Status::VersionChanged),
            _ => Some(Status::Unavailable),
        }
    }

    /// A per-registration lock merges concurrent probes. A replacement or
    /// revoke invalidates outstanding callers as well as future cache hits.
    pub async fn check(&self, instance: &Arc<Instance>) -> Report {
        let controller = self.clone();
        let target = instance.clone();
        // Dropping one caller must not release the concurrency permit while
        // its process is still alive, nor interrupt process group cleanup.
        tokio::spawn(async move { controller.check_inner(&target).await })
            .await
            .unwrap_or_else(|_| Report::new(instance, Status::Unavailable))
    }

    async fn check_inner(&self, instance: &Arc<Instance>) -> Report {
        let mut cache = instance.slot.lock().await;
        let _permit = self
            .slots
            .acquire()
            .await
            .expect("probe semaphore is private");
        if let Some(status) = self.verify(instance).await {
            *cache = None;
            return Report::new(instance, status);
        }
        if let Some(hit) = cache.as_ref().filter(|r| r.current(instance)) {
            return hit.clone();
        }
        let report = inspect(instance.clone(), self.deadline).await;
        if let Some(status) = self.verify(instance).await {
            *cache = None;
            return Report::new(instance, status);
        }
        if !instance.active() {
            return Report::new(instance, Status::Revoked);
        }
        *cache = Some(report.clone());
        report
    }
}

struct Home(PathBuf);
impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn inspect(instance: Arc<Instance>, deadline: Duration) -> Report {
    let report = |status| Report::new(&instance, status);
    if !instance.active() {
        return report(Status::Revoked);
    }
    let path = std::env::temp_dir().join(format!("agent-kernel-probe-{}", Uuid::new_v4()));
    if std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&path)
        .is_err()
    {
        return report(Status::Unavailable);
    }
    let home = Home(path);
    let mut command = Command::new(instance.executable());
    command
        .args(&instance.program.args)
        .current_dir(&home.0)
        .env_clear()
        .env("HOME", &home.0)
        .env("TMPDIR", &home.0)
        .env("XDG_CONFIG_HOME", &home.0)
        .env("PATH", "/usr/bin:/bin");
    let Ok((mut child, mut pipes)) = Managed::spawn_command(command) else {
        return report(Status::MissingDependency);
    };
    let answer = timeout(deadline, exchange(&instance, &mut pipes, &home.0)).await;
    drop(pipes);
    if !child.stop().await {
        return report(Status::CleanupUnconfirmed);
    }
    match answer {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => report(Status::InvalidReply),
        Err(_) => report(Status::Timeout),
    }
}

async fn exchange(i: &Instance, pipes: &mut Pipes, home: &Path) -> Result<Report> {
    let b = i.binding();
    let kind = crate::harness::probe_kind(&b.backend)?;
    let hello = match kind {
        ProbeKind::AcpV1 => {
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}})
        }
        ProbeKind::AcpV2 => {
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":2,"info":{"name":"agent-kernel","version":env!("CARGO_PKG_VERSION")},"capabilities":{}}})
        }
        ProbeKind::Codex => {
            json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"agent-kernel","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}})
        }
        ProbeKind::Sdk => {
            json!({"op":"prepare","version":1,"backend":b.backend,"agentRef":b.agent_ref,"cwd":home,"mcpServers":{},"tools":[],"callbackTools":[],"capabilities":[]})
        }
    };
    pipes.write(hello).await?;
    let frame = pipes.read().await?;
    let status = |s| Report::new(i, s);
    let mut result = status(Status::Ready);
    if kind == ProbeKind::Sdk {
        if frame["op"] == "error" && frame["code"] == "AUTH_REQUIRED" {
            return Ok(status(Status::LoginRequired));
        }
        ensure!(
            frame["op"] == "ready"
                && frame["sessionId"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 512),
            "invalid bridge response"
        );
        if frame["version"] != 1 {
            return Ok(status(Status::Unsupported));
        }
        return Ok(result);
    }
    ensure!(
        frame["id"] == 1
            && frame.get("method").is_none()
            && (kind == ProbeKind::Codex || frame["jsonrpc"] == "2.0"),
        "invalid handshake id"
    );
    if let Some(err) = frame.get("error") {
        ensure!(
            frame.get("result").is_none(),
            "conflicting handshake result"
        );
        return Ok(status(match err["code"].as_i64() {
            Some(-32000) if matches!(kind, ProbeKind::AcpV1 | ProbeKind::AcpV2) => {
                Status::LoginRequired
            }
            Some(-32601 | -32022) => Status::Unsupported,
            _ => Status::InvalidReply,
        }));
    }
    let response = &frame["result"];
    ensure!(response.is_object(), "invalid handshake response");
    if kind == ProbeKind::Codex {
        ensure!(
            response["userAgent"].is_string(),
            "missing Codex user agent"
        );
        return Ok(result);
    }
    let info = &response[if kind == ProbeKind::AcpV2 {
        "info"
    } else {
        "agentInfo"
    }]["version"];
    if !info.is_null() && *info != i.release().engine_version {
        return Ok(status(Status::VersionChanged));
    }
    if kind == ProbeKind::AcpV2 {
        if response["protocolVersion"] != 2 || !response["capabilities"]["session"].is_object() {
            return Ok(status(Status::Unsupported));
        }
        return Ok(result);
    }
    if response["protocolVersion"] != 1 {
        return Ok(status(Status::Unsupported));
    }
    let caps = &response["agentCapabilities"];
    ensure!(caps.is_object(), "missing agent capabilities");
    for (feature, value) in [
        ("native-resume", &caps["loadSession"]),
        ("image-input", &caps["promptCapabilities"]["image"]),
    ] {
        ensure!(
            value.is_null() || value.is_boolean(),
            "invalid capability answer"
        );
        if i.declared().iter().any(|f| f == feature) {
            if value == true {
                result.positive.push(feature.into());
            } else {
                result.negative.push(feature.into());
            }
        }
    }
    Ok(result)
}
