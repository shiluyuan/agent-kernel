//! One bounded writer and one reader for all multiplexed v1 connections.
//! The reader never awaits a store, callback, or a response to another RPC.
use super::*;
use agent_kernel::{
    config::Config,
    server::{self, Limits},
};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{
        Mutex, OnceLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{OwnedSemaphorePermit, Semaphore, oneshot},
    task::JoinHandle,
};
use uuid::Uuid;

const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const FRAME_TIMEOUT: Duration = Duration::from_secs(15);
// A Worker can fill its entire 2,048-event unacknowledged window while
// the first durable commit is pending. Include room for terminal events,
// control replies and callbacks without ever blocking the shared reader.
// The independent 8 MiB lane and 32 MiB bus byte limits still apply.
const LANE_INBOX_FRAMES: usize = 4096;

struct Envelope {
    data: Vec<u8>,
    _permit: OwnedSemaphorePermit,
}
type Routes = Arc<Mutex<HashMap<String, Weak<Rpc>>>>;
struct Bus {
    sink: mpsc::Sender<Envelope>,
    permits: Arc<Semaphore>,
    ingress: Arc<Semaphore>,
    routes: Routes,
    stats: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    stopped: CancellationToken,
    retiring: CancellationToken,
}

impl Bus {
    fn send(&self, frame: Value) -> Result<()> {
        let mut data = serde_json::to_vec(&frame)?;
        ensure!(
            data.len() <= protocol::FRAME_LIMIT,
            "outbound frame too large"
        );
        data.push(b'\n');
        let permit = self
            .permits
            .clone()
            .try_acquire_many_owned(data.len() as u32)?;
        self.sink
            .try_send(Envelope {
                data,
                _permit: permit,
            })
            .map_err(|_| anyhow!("Worker output stalled"))
    }
}

pub struct WorkerConnection {
    bus: Arc<Bus>,
    worker: Mutex<Option<JoinHandle<Result<()>>>>,
    stats_supported: bool,
}
impl Drop for WorkerConnection {
    fn drop(&mut self) {
        self.bus.retiring.cancel();
        self.bus.stopped.cancel();
    }
}

impl WorkerConnection {
    /// In-process transport, using the identical Worker server and JSON contract.
    pub fn embedded(config: Config, limits: Limits) -> Self {
        let (client, worker) = tokio::io::duplex(256 * 1024);
        let (input, output) = tokio::io::split(worker);
        let (read, write) = tokio::io::split(client);
        let mut conn = Self::connect(read, write);
        conn.stats_supported = true;
        *conn.worker.get_mut().unwrap() = Some(tokio::spawn(server::serve_until(
            config,
            BufReader::new(input),
            output,
            std::future::pending(),
            limits,
        )));
        conn
    }

    /// Spawn the default shared Worker pool used by RuntimeManager.
    pub fn spawn(binary: &Path, config: &Path, env: &[(String, String)]) -> Result<Self> {
        Self::spawn_with_args(
            binary,
            config,
            env,
            ["serve", "--stdio", "--pool", "shared", "--capacity", "32"],
            false,
        )
    }

    /// Spawn the complete Rust server scheduler for a fixed trusted route.
    /// The outer multiplex protocol is identical to `serve --pool`, while the
    /// server command additionally owns engine groups, queueing and admission
    /// limits. Keeping this launch in Rust keeps the Node facade free of a
    /// duplicate process scheduler.
    pub fn spawn_server(
        binary: &Path,
        config: &Path,
        env: &[(String, String)],
        limits: Limits,
    ) -> Result<Self> {
        limits.validate()?;
        let idle_workers = limits.max_idle_workers;
        let mut owned = vec![
            "server".to_owned(),
            "--stdio".to_owned(),
            "--max-workers".to_owned(),
            limits.max_workers.to_string(),
            "--max-active".to_owned(),
            limits.max_active.to_string(),
            "--max-pending".to_owned(),
            limits.max_pending.to_string(),
            "--capacity".to_owned(),
            limits.max_per_runtime.to_string(),
            "--max-uses".to_owned(),
            limits.max_uses.to_string(),
            "--idle-ms".to_owned(),
            limits.idle_ms.to_string(),
            "--wait-ms".to_owned(),
            limits.wait_ms.to_string(),
            "--idle-rss-mib".to_owned(),
            limits.idle_rss_mib.to_string(),
        ];
        if let Some(value) = idle_workers {
            owned.extend(["--max-idle-workers".to_owned(), value.to_string()]);
        }
        if limits.session_only {
            owned.push("--session-only".to_owned());
        }
        for (backend, flag) in [
            ("codex", "--mode-codex"),
            ("claude", "--mode-claude"),
            ("dsh", "--mode-dsh"),
        ] {
            if let Some(mode) = limits.mode_for(backend) {
                owned.push(flag.to_owned());
                owned.push(mode.name().to_owned());
            }
        }
        Self::spawn_with_args(binary, config, env, owned.iter().map(String::as_str), true)
    }

    fn spawn_with_args<'a, I>(
        binary: &Path,
        config: &Path,
        env: &[(String, String)],
        args: I,
        stats_supported: bool,
    ) -> Result<Self>
    where
        I: IntoIterator<Item = &'a str>,
    {
        ensure!(
            binary.is_absolute() && config.is_absolute(),
            "absolute Worker and config paths required"
        );
        let mut command = tokio::process::Command::new(binary);
        command
            .args(args)
            .args(["--config"])
            .arg(config)
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k, v)))
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = command.spawn()?;
        let mut conn = Self::connect(child.stdout.take().unwrap(), child.stdin.take().unwrap());
        conn.stats_supported = stats_supported;
        *conn.worker.get_mut().unwrap() = Some(tokio::spawn(async move {
            ensure!(child.wait().await?.success(), "Worker exited abnormally");
            Ok(())
        }));
        Ok(conn)
    }

    pub fn connect(
        read: impl AsyncRead + Unpin + Send + 'static,
        mut write: impl AsyncWrite + Unpin + Send + 'static,
    ) -> Self {
        // Keep a bounded burst buffer for concurrent server channels. The
        // caller still applies byte permits below, so this does not make
        // output unbounded while avoiding a false Worker failure when many
        // clients initialize or close at once.
        let (sink, mut rx) = mpsc::channel::<Envelope>(2048);
        let bus = Arc::new(Bus {
            sink,
            permits: Arc::new(Semaphore::new(16 << 20)),
            ingress: Arc::new(Semaphore::new(32 << 20)),
            routes: Default::default(),
            stats: Default::default(),
            stopped: CancellationToken::new(),
            retiring: CancellationToken::new(),
        });
        let stop = bus.stopped.clone();
        tokio::spawn(async move {
            let _guard = stop.clone().drop_guard();
            let send = async {
                while let Some(packet) = rx.recv().await {
                    timeout(FRAME_TIMEOUT, async {
                        write.write_all(&packet.data).await?;
                        write.flush().await
                    })
                    .await??;
                }
                Ok::<_, anyhow::Error>(())
            };
            tokio::select! { _=stop.cancelled()=>(), _=send=>() }
        });
        let reader = bus.clone();
        tokio::spawn(async move {
            let _guard = reader.stopped.clone().drop_guard();
            let mut read = BufReader::new(read);
            loop {
                // Quiet channels are valid during long model runs. Once a
                // frame begins, bound how long it can stall sibling lanes.
                let receive = async {
                    if read.fill_buf().await.ok()?.is_empty() {
                        return None;
                    }
                    timeout(FRAME_TIMEOUT, protocol::read_frame(&mut read))
                        .await
                        .ok()?
                        .ok()?
                };
                let packet = tokio::select! {
                    _=reader.stopped.cancelled()=>return,
                    packet=receive=>packet,
                };
                let Some(mut packet) = packet else { return };
                if packet["retire"] == true {
                    reader.retiring.cancel();
                }
                let Some(id) = packet["channel"].as_str() else {
                    if packet["retire"] == true {
                        continue;
                    }
                    return;
                };
                if let Some(stats) = packet.get("stats")
                    && !stats.is_boolean()
                    && let Some(tx) = reader.stats.lock().unwrap().remove(id)
                {
                    let _ = tx.send(stats.clone());
                    continue;
                }
                let route = reader
                    .routes
                    .lock()
                    .unwrap()
                    .get(id)
                    .and_then(Weak::upgrade);
                if let Some(rpc) = route
                    && (packet["closed"] == true || rpc.receive(packet["frame"].take()).is_err())
                {
                    rpc.fail();
                }
            }
        });
        Self {
            bus,
            worker: Mutex::new(None),
            stats_supported: false,
        }
    }

    pub async fn open(&self) -> Result<Lane> {
        ensure!(
            !self.bus.retiring.is_cancelled() && !self.bus.stopped.is_cancelled(),
            "Worker unavailable"
        );
        let (tx, rx) = mpsc::channel(LANE_INBOX_FRAMES);
        let rpc = Arc::new(Rpc {
            channel: Uuid::new_v4().to_string(),
            bus: self.bus.clone(),
            tx,
            wait: Default::default(),
            callbacks: Default::default(),
            tool_cancel: AtomicBool::new(false),
            binding: OnceLock::new(),
            queued: CancellationToken::new(),
            incoming: Arc::new(Semaphore::new(8 << 20)),
            failed: self.bus.stopped.child_token(),
        });
        {
            let mut routes = self.bus.routes.lock().unwrap();
            ensure!(routes.len() < 128, "channel limit");
            routes.insert(rpc.channel.clone(), Arc::downgrade(&rpc));
        }
        let lane = Lane { rpc, rx };
        let hello = lane.rpc.request(
            "kernel.initialize",
            json!({"versions":[1],"requiredFeatures":["durable-ack"],"optionalFeatures":["tool-cancel"]}),
        ).await?;
        ensure!(
            hello["features"]
                .as_array()
                .is_some_and(|v| v.contains(&json!("durable-ack"))),
            "Worker rejected durable ACK"
        );
        lane.rpc.tool_cancel.store(
            hello["features"]
                .as_array()
                .is_some_and(|v| v.iter().any(|f| f == "tool-cancel")),
            Ordering::Release,
        );
        Ok(lane)
    }

    pub async fn stats(&self) -> Result<Option<Value>> {
        if !self.stats_supported {
            return Ok(None);
        }
        let channel = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.bus.stats.lock().unwrap().insert(channel.clone(), tx);
        if let Err(error) = self.bus.send(json!({"channel":channel,"stats":true})) {
            self.bus.stats.lock().unwrap().remove(&channel);
            return Err(error);
        }
        let result = timeout(RPC_TIMEOUT, rx).await;
        if result.is_err() {
            self.bus.stats.lock().unwrap().remove(&channel);
        }
        Ok(Some(result.context("Worker stats timed out")??))
    }

    /// Stop the inner Rust scheduler from accepting new channels while live
    /// lanes continue until their owning clients close.
    pub fn request_drain(&self) -> Result<()> {
        self.bus
            .send(json!({"channel": Uuid::new_v4().to_string(), "drain": true}))
    }

    /// Stop admitting work. A live lane must finish or be cancelled by the caller.
    pub async fn drain(self, limit: Duration) -> Result<()> {
        self.shutdown(limit).await
    }

    pub(crate) async fn shutdown(&self, limit: Duration) -> Result<()> {
        self.bus.retiring.cancel();
        // Also close the transport on timeout when the caller still holds
        // shared references (e.g. a slow HTTP or SSE consumer).
        let _stop = self.bus.stopped.clone().drop_guard();
        timeout(limit, async {
            while !self.bus.routes.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if !self.bus.stopped.is_cancelled() {
                self.bus
                    .send(json!({"channel":Uuid::new_v4().to_string(),"drain":true}))?;
            }
            let worker = self.worker.lock().unwrap().take();
            if let Some(worker) = worker {
                worker.await??;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("Worker drain not confirmed")?
    }
}

type Budget = (OwnedSemaphorePermit, OwnedSemaphorePermit);
pub(super) struct Packet(pub Value, pub Budget);
pub(super) struct Rpc {
    channel: String,
    bus: Arc<Bus>,
    tx: mpsc::Sender<Packet>,
    wait: Mutex<HashMap<String, oneshot::Sender<Packet>>>,
    incoming: Arc<Semaphore>,
    binding: OnceLock<(Lease, bool)>,
    queued: CancellationToken,
    tool_cancel: AtomicBool,
    callbacks: Mutex<HashMap<String, (String, CancellationToken)>>,
    pub failed: CancellationToken,
}
impl Rpc {
    pub(super) fn bind(&self, lease: &Lease, session_cancel: bool) -> Result<()> {
        ensure!(
            self.binding.set((lease.clone(), session_cancel)).is_ok(),
            "channel already used"
        );
        Ok(())
    }

    /// A control handle can be published before the driver task is polled.
    /// Wait for enqueue, not for run.start's response: early facts may already
    /// need a decision and a slow peer must not delay legitimate cancellation.
    pub(super) async fn cancel_scope(&self, lease: &Lease) -> Result<&'static str> {
        tokio::select! {
            biased;
            _=self.failed.cancelled()=>bail!("Worker channel lost"),
            res=timeout(RPC_TIMEOUT,self.queued.cancelled())=>res.context("run was not started")?,
        }
        let (bound, session_cancel) = self.binding.get().context("missing lease")?;
        ensure!(bound == lease, "wrong lease");
        Ok(if *session_cancel { "session" } else { "turn" })
    }

    pub(super) fn callback(&self, id: &str) -> Result<CancellationToken> {
        self.callbacks
            .lock()
            .unwrap()
            .get(id)
            .map(|(_, token)| token.clone())
            .context("unknown callback")
    }

    pub(super) fn finish_callback(&self, id: &str, reply: Option<Value>) -> Result<()> {
        let (_, stop) = self
            .callbacks
            .lock()
            .unwrap()
            .remove(id)
            .context("unknown callback")?;
        if !stop.is_cancelled()
            && let Some(value) = reply
        {
            self.send(json!({"jsonrpc":"2.0","id":id,"result":value}))?;
        }
        Ok(())
    }

    fn packet(&self, frame: Value) -> Result<Packet> {
        let len = serde_json::to_vec(&frame)?.len() as u32;
        let lane = self.incoming.clone().try_acquire_many_owned(len)?;
        let global = self.bus.ingress.clone().try_acquire_many_owned(len)?;
        Ok(Packet(frame, (lane, global)))
    }

    fn receive(&self, frame: Value) -> Result<()> {
        ensure!(frame["jsonrpc"] == "2.0", "invalid Worker frame");
        if frame.get("method").is_none() {
            let id = frame["id"].as_str().context("missing id")?;
            if let Some(tx) = self.wait.lock().unwrap().remove(id) {
                let _ = tx.send(self.packet(frame)?);
            } else {
                // A supervisor proxy uses `LaneSender::send` for requests and
                // receives their replies through the lane stream. Preserve
                // unmatched response frames instead of dropping them. Normal
                // typed requests still take the `wait` branch above.
                self.tx
                    .try_send(self.packet(frame)?)
                    .map_err(|_| anyhow!("lane stalled"))?;
            }
            return Ok(());
        }
        // Handle cancellation at ingress, independent of a slow durable
        // commit or ACK. Never cancel a sibling's callback or publish a
        // late result after a matching cancellation was received.
        let (lease, _) = self.binding.get().context("unexpected pre-start frame")?;
        let p = &frame["params"];
        ensure!(
            p["executionId"] == lease.execution_id && p["epoch"] == lease.epoch,
            "wrong source"
        );
        match frame["method"].as_str() {
            Some("host.tool.invoke") => {
                ensure!(protocol::params("host.tool.invoke", p), "bad tool request");
                let id = frame["id"]
                    .as_str()
                    .filter(|id| id.starts_with("k:") && id.len() > 2 && id.len() <= 512)
                    .context("invalid callback id")?;
                let mut calls = self.callbacks.lock().unwrap();
                ensure!(
                    !calls.contains_key(id) && calls.len() < 64,
                    "invalid callback admission"
                );
                calls.insert(
                    id.into(),
                    (
                        p["callId"].as_str().unwrap().into(),
                        self.failed.child_token(),
                    ),
                );
            }
            Some("host.tool.cancelled") => {
                ensure!(
                    self.tool_cancel.load(Ordering::Acquire)
                        && frame.get("id").is_none()
                        && protocol::params("host.tool.cancelled", p),
                    "bad cancellation"
                );
                let request = p["requestId"].as_str().unwrap();
                if let Some((call, stop)) = self.callbacks.lock().unwrap().get(request) {
                    ensure!(p["callId"] == *call, "cancellation target mismatch");
                    stop.cancel();
                }
                return Ok(());
            }
            Some("runtime.event") => {
                ensure!(frame.get("id").is_none(), "runtime event has an id");
                if p["type"] == "run.closed" {
                    for (_, stop) in self.callbacks.lock().unwrap().values() {
                        stop.cancel();
                    }
                }
            }
            _ => bail!("unsupported Worker message"),
        }
        self.tx
            .try_send(self.packet(frame)?)
            .map_err(|_| anyhow!("lane stalled"))
    }
    pub fn fail(&self) {
        self.failed.cancel();
        if self
            .bus
            .routes
            .lock()
            .unwrap()
            .remove(&self.channel)
            .is_some()
            && self
                .bus
                .send(json!({"channel":self.channel,"close":true}))
                .is_err()
        {
            self.bus.stopped.cancel();
        }
    }
    pub fn send(&self, frame: Value) -> Result<()> {
        ensure!(!self.failed.is_cancelled(), "channel closed");
        let report_admission = frame["method"] == "kernel.initialize";
        self.bus.send(json!({
            "channel":self.channel,
            "frame":frame,
            "reportAdmission":report_admission,
        }))
    }
    pub async fn request(&self, method: &str, params: Value) -> Result<Value> {
        ensure!(
            protocol::params(method, &params),
            "invalid {method} parameters"
        );
        let id = format!("h:{}", Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        {
            let mut wait = self.wait.lock().unwrap();
            ensure!(wait.len() < 64, "too many pending requests");
            wait.insert(id.clone(), tx);
        }
        struct Remove<'a>(&'a Rpc, String);
        impl Drop for Remove<'_> {
            fn drop(&mut self) {
                self.0.wait.lock().unwrap().remove(&self.1);
            }
        }
        let _cleanup = Remove(self, id.clone());
        self.send(json!({"jsonrpc":"2.0","method":method,"id":id,"params":params}))?;
        if method == "run.start" {
            self.queued.cancel();
        }
        let Packet(mut reply, _budget) = tokio::select! {
            biased;
            res=timeout(RPC_TIMEOUT,rx)=>res.context("Worker request timed out")??,
            _=self.failed.cancelled()=>bail!("Worker connection lost"),
        };
        ensure!(
            reply.get("error").is_none() && protocol::result(method, &reply["result"]),
            "Worker rejected {method}"
        );
        Ok(reply["result"].take())
    }
}
