//! One trusted, immutable configuration per server. The host authenticates the
//! caller and owns durable receipts. Rust schedules *resolved* launches, never
//! client-supplied pool keys, paths or credential values.
mod memory;
mod scheduler;

use crate::{
    config::{Config, Launch},
    host::pooled,
    runtime::{self, Pool},
};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::time::Duration;
use tokio::{
    io::{AsyncBufRead, AsyncWrite},
    sync::{mpsc, oneshot, watch},
    time::Instant,
};

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_workers: usize,
    /// Cap retained idle engines independently of burst concurrency. None uses max_workers.
    pub max_idle_workers: Option<usize>,
    pub max_active: usize,
    pub max_pending: usize,
    pub max_per_runtime: usize,
    pub max_uses: usize,
    pub idle_ms: u64,
    pub wait_ms: u64,
    /// Zero disables the optional, soft resident-memory budget for idle engines.
    pub idle_rss_mib: u64,
    /// Disable cross-session sharing even for Codex and DSH.
    pub session_only: bool,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_workers: 8,
            max_idle_workers: None,
            max_active: 8,
            max_pending: 64,
            max_per_runtime: 4,
            max_uses: 256,
            idle_ms: 60_000,
            wait_ms: 15_000,
            idle_rss_mib: 0,
            session_only: false,
        }
    }
}

impl Limits {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=256).contains(&self.max_workers)
                && self.max_idle_workers.is_none_or(|n| n <= self.max_workers)
                && (1..=1024).contains(&self.max_active)
                && self.max_pending <= 4096
                && (1..=32).contains(&self.max_per_runtime)
                && (1..=4096).contains(&self.max_uses)
                && (1..=86_400_000).contains(&self.idle_ms)
                && (1..=3_600_000).contains(&self.wait_ms)
                && self.idle_rss_mib <= 1_048_576,
            "invalid server limits"
        );
        Ok(())
    }
}

pub async fn serve_until<R, W>(
    config: Config,
    input: R,
    output: W,
    stopping: impl std::future::Future<Output = ()>,
    limits: Limits,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    limits.validate()?;
    let capacity = limits.max_active + limits.max_pending + 8;
    let (tx, rx) = mpsc::channel(capacity);
    let retired = watch::channel(false).0;
    let scheduler = tokio::spawn(scheduler::run(limits, rx, retired.clone()));
    let manager = Manager {
        tx,
        limits,
        retired,
    };
    let result = pooled::multiplex(
        config,
        input,
        output,
        stopping,
        Target::Server(manager),
        capacity,
    )
    .await;
    // All logical channels (including callback/replay tasks) have now drained.
    // Do not report a clean exit until every remaining engine group has exited.
    scheduler.await.context("runtime scheduler stopped")??;
    result
}

#[derive(Clone)]
pub(crate) enum Target {
    Fixed(Pool),
    Server(Manager),
}

impl Target {
    pub(crate) fn retiring(&self) -> watch::Receiver<bool> {
        match self {
            Self::Fixed(p) => p.retired.subscribe(),
            Self::Server(m) => m.retired.subscribe(),
        }
    }
}

#[derive(Clone)]
pub(crate) struct Manager {
    tx: mpsc::Sender<Request>,
    limits: Limits,
    retired: watch::Sender<bool>,
}

struct Request {
    session: String,
    key: Option<Value>,
    width: usize,
    shared: bool,
    deadline: Instant,
    reply: oneshot::Sender<Result<Permit>>,
}

impl Manager {
    pub(crate) async fn acquire(&self, c: &Launch) -> Result<Permit> {
        let shared =
            !self.limits.session_only && matches!(c.spec.backend.as_str(), "dsh" | "codex");
        // Only stable profiles can own warm engines. The existing profile check
        // explicitly excludes per-execution relays and steering credentials.
        let key = if c.policy.extension_registry.is_none() && runtime::can_pool(c) {
            Some(runtime::profile(c, shared)?)
        } else {
            None
        };
        let (reply, result) = oneshot::channel();
        let request = Request {
            session: c.spec.session_id.clone(),
            width: if shared && key.is_some() {
                self.limits.max_per_runtime
            } else {
                1
            },
            shared,
            key,
            deadline: Instant::now() + Duration::from_millis(self.limits.wait_ms),
            reply,
        };
        self.tx
            .try_send(request)
            .map_err(|_| anyhow::anyhow!("backpressure"))?;
        result.await.context("server stopped")?
    }
}

struct Release {
    id: u64,
    session: String,
    clean: bool,
}

// Every permit is returned once, including cancellation between grant and
// receipt. At most max_active releases can be outstanding.
pub(crate) struct Permit {
    pub(crate) pool: Option<Pool>,
    release: Option<Release>,
    tx: mpsc::UnboundedSender<Release>,
}

impl Permit {
    pub(crate) fn finish(mut self, clean: bool) {
        if let Some(release) = &mut self.release {
            release.clean = clean;
        }
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            let _ = self.tx.send(release);
        }
    }
}
