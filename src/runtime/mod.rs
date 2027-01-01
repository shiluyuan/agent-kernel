//! A worker owns one immutable trust partition. Each execution retains its own
//! journal, ACK window, prompts, callbacks, cancellation and native RPC inbox.
// Protocol implementations are owned by Harness adapters. Runtime keeps only
// the generic pool, lane and inbox machinery. Adapter-specific pooled servers
// live under `harness` and are reached through the executable registry.
pub(crate) mod inbox;

use crate::{
    config::Launch,
    native::Native,
    policy::pool::route::{self, Mode},
    process::Managed,
    session::Session,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
    time::timeout,
};

pub(crate) enum Command {
    Open {
        channel: String,
        sink: mpsc::Sender<Result<Value>>,
    },
    Write {
        channel: String,
        frame: Value,
    },
    Release {
        channel: String,
        cancel: bool,
        done: oneshot::Sender<bool>,
    },
}

#[derive(Clone)]
pub(crate) struct Pool {
    state: Arc<Mutex<State>>,
    exit: Arc<tokio::sync::Mutex<Option<Exit>>>,
    pub retired: watch::Sender<bool>,
    capacity: usize,
    shared: bool,
}
#[derive(Default)]
struct State {
    driver: Option<Driver>,
    active: HashSet<String>,
    owners: HashMap<String, String>,
    admitted: usize,
}

enum Exit {
    Pending(JoinHandle<bool>),
    Confirmed(bool),
}

struct Driver {
    key: Value,
    identity: Value,
    tx: mpsc::Sender<Command>,
    stop: oneshot::Sender<()>,
    task: JoinHandle<bool>,
}

pub(crate) struct Lane {
    pool: Pool,
    tx: mpsc::Sender<Command>,
    session: String,
    channel: String,
}
pub(crate) struct Lease {
    pub identity: Value,
    lane: Arc<Lane>,
}

// Config, program environment and account are fixed at worker creation. Check
// resolved policy inputs again here: an extension can change after admission.
/// Resolve a trusted requested mode against the actual launch facts. Dynamic
/// relays and steering grants are narrowed to ephemeral execution, while an
/// unsupported widening is rejected.
pub(crate) fn resolve_mode(c: &Launch, requested: Mode) -> Option<Mode> {
    let supported = match crate::harness::session_strategy(&c.spec.backend).ok() {
        Some("shared") => Mode::Shared,
        Some("session") => Mode::Session,
        _ => Mode::Ephemeral,
    };
    let steering = crate::harness::has_steering_grant(c);
    route::resolve(
        supported,
        requested,
        c.relay.is_some(),
        crate::harness::steering_requires_ephemeral(&c.spec.backend).unwrap_or(false),
        steering,
    )
}

fn supports(c: &Launch, requested: Mode) -> bool {
    resolve_mode(c, requested) == Some(requested)
}

pub(crate) fn profile(c: &Launch, shared: bool) -> Result<Value> {
    let s = &c.spec;
    ensure!(
        supports(c, if shared { Mode::Shared } else { Mode::Session }),
        "unsupported pooled backend or per-execution credentials"
    );
    let tools = s
        .tools
        .iter()
        .map(|t| (&t.name, &t.transport))
        .collect::<Vec<_>>();
    Ok(json!({
        "session": (!shared).then_some(&s.session_id),
        "contextBinding":c.context_binding,
        "backend":s.backend, "harnessId":s.backend,
        "transportId":crate::harness::transport_id(&s.backend)?,
        "workspace":s.workspace_ref, "dir":c.dir, "policy":s.policy_ref,
        "credential":s.credential_ref, "agent":s.agent_ref, "bot":s.bot_ref, "model":s.model,
        "modelRef":s.model_ref, "providerRef":s.provider_ref,
        "providerId":c.model.as_ref().and_then(|model| model.provider.as_deref()),
        "modelRoute":c.model, "reasoningEffort":s.reasoning_effort, "mode":s.mode_id, "system":s.system_prompt, "features":c.features,
        "tools":tools, "skills":c.skills, "extensions":s.extensions, "revision":c.registry_revision
    }))
}

impl Pool {
    pub fn new(shared: bool, capacity: usize) -> Result<Self> {
        ensure!(
            (1..=32).contains(&capacity) && (shared || capacity == 1),
            "invalid runtime concurrency"
        );
        Ok(Self {
            state: Arc::default(),
            exit: Arc::default(),
            retired: watch::channel(false).0,
            capacity,
            shared,
        })
    }
    pub fn open(&self, s: &Session) -> Result<(Lease, Native)> {
        let c = s.launch();
        let key = profile(c, self.shared)?;
        let id = &c.spec.session_id;
        let mut state = self.state.lock().unwrap();
        ensure!(
            !*self.retired.borrow() && state.admitted < 4096,
            "runtime draining"
        );
        ensure!(
            state.active.len() < self.capacity && !state.active.contains(id),
            "backpressure"
        );
        if let Some(prev) = &c.spec.native_session_id {
            ensure!(
                state.owners.get(prev).is_none_or(|owner| owner == id),
                "identity_conflict"
            );
        }
        if state.driver.is_none() {
            let (mut child, pipes) = Managed::spawn(s, true)?;
            let identity = child.identity();
            let (tx, rx) = mpsc::channel(256);
            let (stop, stopping) = oneshot::channel();
            let retired = self.retired.clone();
            let backend = c.spec.backend.clone();
            let task = tokio::spawn(async move {
                let admission = retired.clone();
                let driver = async move {
                    let rpc = Native::new(pipes);
                    crate::harness::serve_pooled(&backend, rpc, rx, admission).await
                };
                tokio::select! {_ = stopping=>{}, _ = driver=>{}}
                retired.send_replace(true);
                child.drain().await
            });
            state.driver = Some(Driver {
                key: key.clone(),
                identity: identity.as_ref().cloned().unwrap_or(Value::Null),
                tx,
                stop,
                task,
            });
            if let Err(error) = identity {
                // Keep the handle for shutdown even if /proc was unavailable.
                self.retired.send_replace(true);
                return Err(error);
            }
        }
        let d = state.driver.as_ref().unwrap();
        ensure!(d.key == key, "runtime profile mismatch");
        let identity = d.identity.clone();
        let channel = uuid::Uuid::new_v4().to_string();
        let (sink, rx) = mpsc::channel(64);
        d.tx.try_send(Command::Open {
            channel: channel.clone(),
            sink,
        })
        .map_err(|_| anyhow::anyhow!("backpressure"))?;
        let lane = Arc::new(Lane {
            pool: self.clone(),
            channel,
            tx: d.tx.clone(),
            session: id.clone(),
        });
        state.active.insert(id.clone());
        state.admitted += 1;
        if state.admitted == 4096 {
            self.retired.send_replace(true);
        }
        Ok((
            Lease {
                identity,
                lane: lane.clone(),
            },
            Native::pooled(lane, rx),
        ))
    }
    pub(crate) fn leader_identity(&self) -> Option<(u32, u64)> {
        let state = self.state.lock().unwrap();
        let identity = &state.driver.as_ref()?.identity;
        let pid = identity["pid"].as_u64()?.try_into().ok()?;
        let start = identity["startIdentity"].as_str()?.parse().ok()?;
        Some((pid, start))
    }

    /// Stop admitting new lanes while allowing existing channels to drain.
    /// The physical engine is shut down by `shutdown` after the multiplex host
    /// has joined all channel tasks.
    pub(crate) fn request_drain(&self) {
        self.retired.send_replace(true);
    }

    pub async fn shutdown(&self) -> bool {
        self.retired.send_replace(true);
        // The last lease, scheduler and host can all request shutdown. Retain
        // the handle across cancellation and never upgrade a failed exit to
        // success merely because another caller already took the driver.
        let mut exit = self.exit.lock().await;
        let state = exit.get_or_insert_with(|| {
            if let Some(d) = self.state.lock().unwrap().driver.take() {
                let _ = d.stop.send(());
                Exit::Pending(d.task)
            } else {
                Exit::Confirmed(true)
            }
        });
        if let Exit::Pending(task) = state {
            *state = Exit::Confirmed(task.await.unwrap_or(false));
        }
        matches!(state, Exit::Confirmed(true))
    }
}

impl Lane {
    pub async fn write(&self, frame: Value) -> Result<()> {
        // Bound the request before it reaches the shared writer. Leave space
        // for the SDK UUID envelope or a rewritten RPC request id.
        ensure!(
            serde_json::to_vec(&frame)?.len() + 128 <= crate::wire::FRAME_LIMIT,
            "oversized engine request"
        );
        self.tx
            .send(Command::Write {
                channel: self.channel.clone(),
                frame,
            })
            .await
            .context("runtime stopped")
    }
    pub fn bind(&self, native: &str) -> Result<()> {
        let mut state = self.pool.state.lock().unwrap();
        let owner = state
            .owners
            .entry(native.to_owned())
            .or_insert_with(|| self.session.clone());
        ensure!(owner == &self.session, "identity_conflict");
        Ok(())
    }
}

impl Lease {
    pub async fn release(self, cancel: bool) -> bool {
        let lane = &self.lane;
        let (done, rx) = oneshot::channel();
        let released = timeout(Duration::from_secs(7), async {
            if lane
                .tx
                .send(Command::Release {
                    channel: lane.channel.clone(),
                    cancel,
                    done,
                })
                .await
                .is_err()
            {
                return false;
            }
            rx.await.unwrap_or(false)
        })
        .await
        .unwrap_or(false);
        if !released {
            lane.pool.retired.send_replace(true);
        }
        let empty = {
            let mut state = lane.pool.state.lock().unwrap();
            state.active.remove(&lane.session);
            state.active.is_empty()
        };
        if empty && *lane.pool.retired.borrow() {
            // Killing this process group is safe only after every sibling has drained.
            return lane.pool.shutdown().await;
        }
        released
    }
}

#[cfg(test)]
mod exit_tests {
    use super::*;

    #[tokio::test]
    async fn repeated_shutdown_keeps_unconfirmed_group_exit() {
        let pool = Pool::new(false, 1).unwrap();
        let (stop, stopping) = oneshot::channel();
        pool.state.lock().unwrap().driver = Some(Driver {
            key: Value::Null,
            identity: Value::Null,
            tx: mpsc::channel(1).0,
            stop,
            task: tokio::spawn(async move {
                stopping.await.unwrap();
                false
            }),
        });
        let (one, two) = tokio::join!(pool.shutdown(), pool.shutdown());
        assert!(!one && !two);
        assert!(!pool.shutdown().await);
    }
}
