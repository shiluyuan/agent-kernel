//! One trusted, immutable configuration per server. The host authenticates the
//! caller and owns durable receipts. Rust schedules *resolved* launches, never
//! client-supplied pool keys, paths or credential values.
mod limits;
mod memory;
mod scheduler;

use crate::policy::pool::route::Mode;
use crate::{
    config::{Config, Launch},
    host::pooled,
    policy::pool::host::Stats,
    runtime::{self, Pool},
};
use anyhow::{Context, Result};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufRead, AsyncWrite},
    sync::{Notify, mpsc, oneshot, watch},
    time::Instant,
};

pub use limits::Limits;
pub(crate) use limits::limit_manifest;

/// Short-lived control channels can open even at full execution capacity.
pub(crate) const CHANNEL_RESERVE: usize = 8;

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
    let capacity = limits.max_active + limits.max_pending + CHANNEL_RESERVE;
    let (tx, rx) = mpsc::channel(capacity);
    let retired = watch::channel(false).0;
    let status = Status::default();
    let scheduler = tokio::spawn(scheduler::run(limits, rx, retired.clone(), status.clone()));
    let manager = Manager {
        tx,
        limits,
        retired,
        status,
        report_admission: false,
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
    status: Status,
    pub(crate) report_admission: bool,
}

#[derive(Clone, Default)]
struct Status {
    snapshot: Arc<std::sync::Mutex<Stats>>,
    cancelled: Arc<Notify>,
    drain: Arc<Notify>,
}

// A cancelled acquire drops the oneshot receiver. Wake the scheduler even if
// no other request, release or timeout would cause it to purge that waiter.
struct WakeOnDrop(Option<Arc<Notify>>);

impl Drop for WakeOnDrop {
    fn drop(&mut self) {
        if let Some(notify) = self.0.take() {
            notify.notify_one();
        }
    }
}

#[derive(Debug)]
pub(crate) struct AdmissionFailure {
    pub reason: &'static str,
    pub wait_ms: u64,
}

impl std::fmt::Display for AdmissionFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self.reason {
            "timeout" => "runtime admission timeout",
            "overflow" => "backpressure",
            _ => "server draining",
        })
    }
}

impl std::error::Error for AdmissionFailure {}

struct Request {
    session: String,
    key: Option<Value>,
    width: usize,
    shared: bool,
    deadline: Instant,
    reply: oneshot::Sender<Result<Permit>>,
}

impl Manager {
    pub(crate) fn request_drain(&self) {
        self.status.drain.notify_one();
    }

    pub(crate) fn stats(&self) -> Stats {
        *self.status.snapshot.lock().expect("runtime stats")
    }

    pub(crate) async fn acquire(&self, c: &Launch) -> Result<Permit> {
        let catalog_mode = crate::protocol::driver(&c.spec.backend)
            .map(|d| match d.session_strategy {
                "shared" => Mode::Shared,
                "session" => Mode::Session,
                _ => Mode::Ephemeral,
            })
            .unwrap_or(Mode::Ephemeral);
        let requested = self
            .limits
            .mode_for(&c.spec.backend)
            .unwrap_or(catalog_mode);
        // Dynamic credentials and steering grants can only narrow a trusted
        // mode to an ephemeral process. An explicit unsupported override was
        // rejected while the Host registered the worker profile.
        let effective = runtime::resolve_mode(c, requested).unwrap_or(Mode::Ephemeral);
        let shared = !self.limits.session_only && effective == Mode::Shared;
        // Only stable profiles can own warm engines. The existing profile check
        // explicitly excludes per-execution relays and steering credentials.
        let key = if c.policy.extension_registry.is_none() && effective != Mode::Ephemeral {
            Some(runtime::profile(c, shared)?)
        } else {
            None
        };
        let mut wake = WakeOnDrop(Some(self.status.cancelled.clone()));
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
            .map_err(|error| AdmissionFailure {
                reason: match error {
                    mpsc::error::TrySendError::Full(_) => "overflow",
                    mpsc::error::TrySendError::Closed(_) => "draining",
                },
                wait_ms: 0,
            })?;
        let permit = result.await.context("server stopped")?;
        wake.0 = None;
        permit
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
