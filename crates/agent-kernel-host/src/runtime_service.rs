//! Native runtime lifecycle service.
//!
//! This is the Rust ownership boundary for runtime admission.  It deliberately
//! keeps executable paths, credentials and provider callbacks outside the
//! generic manager.  A product adapter resolves those values, then uses this
//! service to reserve, activate and release a generation.  The older Node
//! runtime pool can therefore become a transport facade without retaining its
//! own admission state machine.

use crate::client::{Lane, WorkerConnection};
use crate::kernel::NativeKernel;
use agent_kernel::{config::Config, decisions::manager::Lease as RuntimeLease, server::Limits};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, Semaphore};
use tokio_util::sync::CancellationToken;

/// A generation reserved by [`RuntimeService`].
///
/// The lease is intentionally opaque.  Callers may pass it to the provider
/// adapter, but cannot construct or alter the identity used by the manager.
pub struct RuntimeHandle {
    service: Arc<RuntimeService>,
    lease: RuntimeLease,
    profile: String,
    released: AtomicBool,
    ready: AtomicBool,
}

impl Drop for RuntimeHandle {
    fn drop(&mut self) {
        // A cancelled admission or a dropped request can discard a handle
        // before the async owner reaches its normal release path.  Release
        // synchronously so RuntimeService::close cannot wait on a leaked slot.
        let _ = self.service.release_runtime_sync(self);
    }
}

impl RuntimeHandle {
    pub fn lease(&self) -> &RuntimeLease {
        &self.lease
    }

    pub fn is_released(&self) -> bool {
        self.released.load(Ordering::Acquire)
    }

    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    pub fn profile(&self) -> &str {
        &self.profile
    }
}

/// A Rust-owned Worker process and its multiplexed channels.
///
/// Credentials, executable paths and environment are supplied by the trusted
/// host adapter at registration time.  No runtime request can replace them.
pub struct RuntimeWorker {
    connection: WorkerConnection,
}

impl RuntimeWorker {
    pub fn spawn(binary: &Path, config: &Path, env: &[(String, String)]) -> Result<Arc<Self>> {
        Self::from_connection(WorkerConnection::spawn(binary, config, env))
    }

    pub fn spawn_server(
        binary: &Path,
        config: &Path,
        env: &[(String, String)],
        limits: Limits,
    ) -> Result<Arc<Self>> {
        Self::from_connection(WorkerConnection::spawn_server(binary, config, env, limits))
    }

    fn from_connection(connection: Result<WorkerConnection>) -> Result<Arc<Self>> {
        Ok(Arc::new(Self {
            connection: connection?,
        }))
    }

    pub fn embedded(config: Config, limits: Limits) -> Arc<Self> {
        Arc::new(Self {
            connection: WorkerConnection::embedded(config, limits),
        })
    }

    pub async fn open(&self) -> Result<Lane> {
        self.connection.open().await
    }

    pub async fn stats(&self) -> Result<Option<Value>> {
        self.connection.stats().await
    }

    pub(crate) async fn drain(&self, limit: Duration) -> Result<()> {
        self.connection.shutdown(limit).await
    }
}

/// Rust-owned admission and slot lifecycle for a multi-profile host.
///
/// `NativeKernel` remains the single policy and durable-store owner.  This
/// service adds the async capacity boundary that a process or SDK adapter can
/// await without reimplementing queue and close semantics in JavaScript.
pub struct RuntimeService {
    kernel: Arc<NativeKernel>,
    slots: Arc<Semaphore>,
    capacity: usize,
    pending: AtomicUsize,
    active: AtomicUsize,
    closing: AtomicBool,
    drained: Notify,
    guards: std::sync::Mutex<HashMap<String, RuntimeGuards>>,
    owner_slots: tokio::sync::Mutex<HashMap<String, Arc<Semaphore>>>,
    max_per_owner: AtomicUsize,
    workers: tokio::sync::Mutex<HashMap<String, Arc<RuntimeWorker>>>,
    worker_last_used: tokio::sync::Mutex<HashMap<String, Instant>>,
    profile_active: std::sync::Mutex<HashMap<String, usize>>,
    idle_after: Duration,
    idle_reaped: AtomicUsize,
    queue_waited: AtomicUsize,
    queue_total_wait_ms: AtomicU64,
    queue_max_wait_ms: AtomicU64,
    queue_timeouts: AtomicUsize,
    queue_overflows: AtomicUsize,
    self_ref: OnceLock<Weak<RuntimeService>>,
}

struct RuntimeGuards {
    global: tokio::sync::OwnedSemaphorePermit,
    owner: tokio::sync::OwnedSemaphorePermit,
}

impl RuntimeService {
    /// Create a service with a fresh native kernel and bounded active slots.
    pub async fn open(
        store: crate::store::SqliteStore,
        max_sessions: usize,
        max_active: usize,
    ) -> Result<Arc<Self>> {
        Self::open_with_idle(store, max_sessions, max_active, Duration::from_secs(300)).await
    }

    /// Create a service with a lazy idle-worker reaper. Reaping runs before
    /// the next admission, so it never interrupts an active channel.
    pub async fn open_with_idle(
        store: crate::store::SqliteStore,
        max_sessions: usize,
        max_active: usize,
        idle_after: Duration,
    ) -> Result<Arc<Self>> {
        let kernel = NativeKernel::open(store, max_sessions).await?;
        Self::from_kernel_with_idle(kernel, max_active, idle_after)
    }

    /// Wrap an existing native kernel.  This is used by products that already
    /// own the durable store and definition lifecycle.
    pub fn from_kernel(kernel: Arc<NativeKernel>, max_active: usize) -> Result<Arc<Self>> {
        Self::from_kernel_with_idle(kernel, max_active, Duration::from_secs(300))
    }

    pub fn from_kernel_with_idle(
        kernel: Arc<NativeKernel>,
        max_active: usize,
        idle_after: Duration,
    ) -> Result<Arc<Self>> {
        ensure!(
            (1..=65_536).contains(&max_active),
            "invalid active runtime limit"
        );
        let service = Arc::new(Self {
            kernel,
            slots: Arc::new(Semaphore::new(max_active)),
            capacity: max_active,
            pending: AtomicUsize::new(0),
            active: AtomicUsize::new(0),
            closing: AtomicBool::new(false),
            drained: Notify::new(),
            guards: std::sync::Mutex::new(HashMap::new()),
            owner_slots: tokio::sync::Mutex::new(HashMap::new()),
            max_per_owner: AtomicUsize::new(max_active),
            workers: tokio::sync::Mutex::new(HashMap::new()),
            worker_last_used: tokio::sync::Mutex::new(HashMap::new()),
            profile_active: std::sync::Mutex::new(HashMap::new()),
            idle_after,
            idle_reaped: AtomicUsize::new(0),
            queue_waited: AtomicUsize::new(0),
            queue_total_wait_ms: AtomicU64::new(0),
            queue_max_wait_ms: AtomicU64::new(0),
            queue_timeouts: AtomicUsize::new(0),
            queue_overflows: AtomicUsize::new(0),
            self_ref: OnceLock::new(),
        });
        // Keep the public API usable through either `Arc<RuntimeService>` or
        // `&RuntimeService`, while handles still retain a safe drop guard.
        let _ = service.self_ref.set(Arc::downgrade(&service));
        Ok(service)
    }

    pub fn kernel(&self) -> &Arc<NativeKernel> {
        &self.kernel
    }

    /// Update the per-owner concurrency cap before the first admission. The
    /// supervisor registers trusted pool limits before it exposes a handle.
    pub fn set_max_per_owner(&self, limit: usize) -> Result<()> {
        ensure!(
            (1..=self.capacity).contains(&limit),
            "invalid owner runtime limit"
        );
        self.max_per_owner.store(limit, Ordering::Release);
        Ok(())
    }

    /// Register one immutable Worker process for a profile.  Replacing a
    /// profile is explicit and returns the previous worker for the caller to
    /// drain after existing lanes finish.
    pub async fn register_worker(
        &self,
        profile: impl Into<String>,
        worker: Arc<RuntimeWorker>,
    ) -> Option<Arc<RuntimeWorker>> {
        let profile = profile.into();
        let previous = self.workers.lock().await.insert(profile.clone(), worker);
        self.worker_last_used
            .lock()
            .await
            .insert(profile.clone(), Instant::now());
        previous
    }

    /// Spawn and register a Worker without exposing the process handle to the
    /// caller.  The returned object is only a diagnostic reference.
    pub async fn spawn_worker(
        &self,
        profile: impl Into<String>,
        binary: &Path,
        config: &Path,
        env: &[(String, String)],
    ) -> Result<Arc<RuntimeWorker>> {
        self.spawn_worker_with(profile, || RuntimeWorker::spawn(binary, config, env))
            .await
    }

    pub async fn spawn_server_worker(
        &self,
        profile: impl Into<String>,
        binary: &Path,
        config: &Path,
        env: &[(String, String)],
        limits: Limits,
    ) -> Result<Arc<RuntimeWorker>> {
        self.spawn_worker_with(profile, || {
            RuntimeWorker::spawn_server(binary, config, env, limits)
        })
        .await
    }

    async fn spawn_worker_with<F>(
        &self,
        profile: impl Into<String>,
        spawn: F,
    ) -> Result<Arc<RuntimeWorker>>
    where
        F: FnOnce() -> Result<Arc<RuntimeWorker>>,
    {
        let profile = profile.into();
        if let Some(existing) = self.workers.lock().await.get(&profile).cloned() {
            self.worker_last_used
                .lock()
                .await
                .insert(profile, Instant::now());
            return Ok(existing);
        }
        let worker = spawn()?;
        self.register_worker(profile, worker.clone()).await;
        Ok(worker)
    }

    /// Open a channel on the immutable Worker selected by a runtime profile.
    /// The process and stdio multiplexer remain owned by Rust.
    pub async fn open_channel(&self, handle: &RuntimeHandle) -> Result<Lane> {
        if handle.is_released() {
            anyhow::bail!("RUNTIME_UNKNOWN_LEASE");
        }
        if !handle.is_ready() {
            anyhow::bail!("RUNTIME_NOT_READY");
        }
        let worker = self
            .workers
            .lock()
            .await
            .get(handle.profile())
            .cloned()
            .context("RUNTIME_WORKER_UNAVAILABLE")?;
        match worker.open().await {
            Ok(lane) => {
                self.worker_last_used
                    .lock()
                    .await
                    .insert(handle.profile().to_owned(), Instant::now());
                Ok(lane)
            }
            Err(error) => {
                // A Worker can exit after admission but before a channel is
                // opened. Retire only the exact process we attempted to use
                // so a concurrent profile replacement is left untouched.
                let mut workers = self.workers.lock().await;
                if workers
                    .get(handle.profile())
                    .is_some_and(|current| Arc::ptr_eq(current, &worker))
                {
                    workers.remove(handle.profile());
                }
                Err(error.context("RUNTIME_WORKER_UNAVAILABLE"))
            }
        }
    }

    /// Remove a profile and drain its process after the caller has retired
    /// active channels.  The returned worker can be retained for diagnostics.
    pub async fn remove_worker(&self, profile: &str, limit: Duration) -> Result<()> {
        let worker = self.workers.lock().await.remove(profile);
        self.worker_last_used.lock().await.remove(profile);
        if let Some(worker) = worker {
            worker.drain(limit).await?;
        }
        Ok(())
    }

    /// Refresh a registered worker while a caller is between partition and
    /// admission. This prevents a very short idle timeout from retiring a
    /// freshly registered worker before `open` reaches the service.
    pub async fn touch_worker(&self, profile: &str) {
        if self.workers.lock().await.contains_key(profile) {
            self.worker_last_used
                .lock()
                .await
                .insert(profile.to_owned(), Instant::now());
        }
    }

    /// Reserve a generation before constructing a provider process or SDK.
    pub async fn open_runtime(
        &self,
        scope: &str,
        actor: &str,
        profile: &str,
    ) -> Result<RuntimeHandle> {
        self.open_runtime_for_owner("default", scope, actor, profile)
            .await
    }

    /// Reserve a runtime for an opaque owner identity. Global capacity and
    /// owner capacity are both acquired in Rust, so a noisy tenant cannot
    /// consume every slot while other owners wait behind it.
    pub async fn open_runtime_for_owner(
        &self,
        owner: &str,
        scope: &str,
        actor: &str,
        profile: &str,
    ) -> Result<RuntimeHandle> {
        self.open_runtime_for_owner_cancelled(
            owner,
            scope,
            actor,
            profile,
            CancellationToken::new(),
        )
        .await
    }

    /// Abortable form used by the Host RPC. Cancellation drops both pending
    /// semaphore waits and therefore cannot leave a phantom queue entry.
    pub async fn open_runtime_for_owner_cancelled(
        &self,
        owner: &str,
        scope: &str,
        actor: &str,
        profile: &str,
        cancel: CancellationToken,
    ) -> Result<RuntimeHandle> {
        ensure!(
            !owner.is_empty() && owner.len() <= 512,
            "invalid runtime owner"
        );
        self.reap_idle_workers().await?;
        let service = self
            .self_ref
            .get()
            .and_then(Weak::upgrade)
            .context("RUNTIME_SERVICE_UNAVAILABLE")?;
        if self.closing.load(Ordering::Acquire) {
            anyhow::bail!("RUNTIME_MANAGER_CLOSED");
        }
        let pending = PendingSlot::new(&self.pending);
        let owner_slot = {
            let mut slots = self.owner_slots.lock().await;
            slots
                .entry(owner.to_owned())
                .or_insert_with(|| {
                    Arc::new(Semaphore::new(self.max_per_owner.load(Ordering::Acquire)))
                })
                .clone()
        };
        let owner_permit = tokio::select! {
            _ = cancel.cancelled() => anyhow::bail!("RUNTIME_CANCELLED"),
            permit = owner_slot.acquire_owned() => permit.context("RUNTIME_MANAGER_CLOSED")?,
        };
        let permit = tokio::select! {
            _ = cancel.cancelled() => {
                drop(owner_permit);
                anyhow::bail!("RUNTIME_CANCELLED");
            }
            permit = self.slots.clone().acquire_owned() => permit.context("RUNTIME_MANAGER_CLOSED")?,
        };
        pending.complete();
        if self.closing.load(Ordering::Acquire) {
            drop(owner_permit);
            drop(permit);
            anyhow::bail!("RUNTIME_MANAGER_CLOSED");
        }
        let lease = match self.kernel.open_runtime(scope, actor, profile) {
            Ok(lease) => lease,
            Err(error) => {
                drop(owner_permit);
                drop(permit);
                return Err(error);
            }
        };
        // Keep the capacity permit in the service until release.  The permit
        // is represented by the active count and a private guard entry below.
        let key = lease_key(&lease);
        // Do not hold the synchronous guard mutex over an async lock.  The
        // Host dispatches admissions on Send futures, so every std::sync
        // MutexGuard must be dropped before the next await.
        self.worker_last_used
            .lock()
            .await
            .insert(profile.to_owned(), Instant::now());
        let mut guards = match self.guards.lock() {
            Ok(guards) => guards,
            Err(_) => {
                self.kernel.release_runtime(&lease);
                drop(owner_permit);
                drop(permit);
                return Err(anyhow::anyhow!("RUNTIME_GUARDS_POISONED"));
            }
        };
        self.active.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut active) = self.profile_active.lock() {
            *active.entry(profile.to_owned()).or_default() += 1;
        }
        guards.insert(
            key,
            RuntimeGuards {
                global: permit,
                owner: owner_permit,
            },
        );
        Ok(RuntimeHandle {
            service,
            lease,
            profile: profile.into(),
            released: AtomicBool::new(false),
            ready: AtomicBool::new(false),
        })
    }

    /// Mark a reserved generation ready after the process or SDK handshake.
    pub async fn ready_runtime(&self, handle: &RuntimeHandle) -> Result<()> {
        if handle.is_released() {
            anyhow::bail!("RUNTIME_UNKNOWN_LEASE");
        }
        self.kernel.ready_runtime(&handle.lease)?;
        handle.ready.store(true, Ordering::Release);
        Ok(())
    }

    /// Release a generation and its capacity slot.  Repeated calls are safe.
    pub async fn release_runtime(&self, handle: &RuntimeHandle) -> Result<()> {
        self.release_runtime_sync(handle)
    }

    fn release_runtime_sync(&self, handle: &RuntimeHandle) -> Result<()> {
        if handle
            .released
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Ok(());
        }
        handle.ready.store(false, Ordering::Release);
        self.kernel.release_runtime(&handle.lease);
        let guard_error = match self.guards.lock() {
            Ok(mut guards) => {
                if let Some(RuntimeGuards { global, owner }) =
                    guards.remove(&lease_key(&handle.lease))
                {
                    drop(global);
                    drop(owner);
                }
                None
            }
            Err(_) => Some(anyhow::anyhow!("RUNTIME_GUARDS_POISONED")),
        };
        self.active.fetch_sub(1, Ordering::AcqRel);
        if let Ok(mut active) = self.profile_active.lock()
            && let Some(count) = active.get_mut(handle.profile())
        {
            *count = count.saturating_sub(1);
            if *count == 0 {
                active.remove(handle.profile());
                if let Ok(mut last_used) = self.worker_last_used.try_lock() {
                    last_used.insert(handle.profile().to_owned(), Instant::now());
                }
            }
        }
        if self.active.load(Ordering::Acquire) == 0 {
            self.drained.notify_waiters();
        }
        if let Some(error) = guard_error {
            Err(error)
        } else {
            Ok(())
        }
    }

    async fn reap_idle_workers(&self) -> Result<()> {
        let now = Instant::now();
        let active = self
            .profile_active
            .lock()
            .map_err(|_| anyhow::anyhow!("RUNTIME_PROFILE_COUNTS_POISONED"))?
            .clone();
        let mut workers = self.workers.lock().await;
        let mut last_used = self.worker_last_used.lock().await;
        let profiles = workers
            .keys()
            .filter(|profile| {
                active.get(*profile).copied().unwrap_or(0) == 0
                    && now
                        .saturating_duration_since(last_used.get(*profile).copied().unwrap_or(now))
                        >= self.idle_after
            })
            .cloned()
            .collect::<Vec<_>>();
        let retired = profiles
            .into_iter()
            .filter_map(|profile| {
                last_used.remove(&profile);
                workers.remove(&profile).map(|worker| (profile, worker))
            })
            .collect::<Vec<_>>();
        drop(workers);
        drop(last_used);
        for (_, worker) in retired {
            worker.drain(Duration::from_secs(20)).await?;
            self.idle_reaped.fetch_add(1, Ordering::AcqRel);
        }
        Ok(())
    }

    /// Close admission and wait for all holders to release their slots.
    pub async fn close(&self) -> Result<()> {
        if !self.closing.swap(true, Ordering::AcqRel) {
            self.slots.close();
            self.kernel.close_runtimes();
        }
        while self.active.load(Ordering::Acquire) != 0 {
            self.drained.notified().await;
        }
        self.guards
            .lock()
            .map_err(|_| anyhow::anyhow!("RUNTIME_GUARDS_POISONED"))?
            .clear();
        let workers = self
            .workers
            .lock()
            .await
            .drain()
            .map(|(_, worker)| worker)
            .collect::<Vec<_>>();
        for worker in workers {
            worker.drain(Duration::from_secs(20)).await?;
        }
        Ok(())
    }

    pub fn stats(&self) -> Value {
        let mut value = self.kernel.runtime_stats();
        if let Some(object) = value.as_object_mut() {
            object.insert("capacity".into(), json!(self.capacity));
            object.insert(
                "activeSlots".into(),
                json!(self.active.load(Ordering::Acquire)),
            );
            object.insert(
                "pendingSlots".into(),
                json!(self.pending.load(Ordering::Acquire)),
            );
            object.insert("closed".into(), json!(self.closing.load(Ordering::Acquire)));
            object.insert(
                "workers".into(),
                json!(self.workers.try_lock().map(|w| w.len()).unwrap_or(0)),
            );
            object.insert(
                "idleReaped".into(),
                json!(self.idle_reaped.load(Ordering::Acquire)),
            );
            object.insert(
                "queue".into(),
                json!({
                    "waited": self.queue_waited.load(Ordering::Acquire),
                    "totalWaitMs": self.queue_total_wait_ms.load(Ordering::Acquire),
                    "maxWaitMs": self.queue_max_wait_ms.load(Ordering::Acquire),
                    "timeouts": self.queue_timeouts.load(Ordering::Acquire),
                    "overflows": self.queue_overflows.load(Ordering::Acquire),
                }),
            );
        }
        value
    }

    /// Record the terminal admission evidence emitted by a Worker.  Queue
    /// metrics belong to the Host because this is the only process that sees
    /// every multiplexed lane, including lanes that are denied before a
    /// provider process starts.  The method is idempotent at the transport
    /// layer because each lane emits at most one `run.closed` frame.
    pub fn record_queue_event(&self, frame: &Value) {
        let Some(event) = frame
            .get("params")
            .filter(|_| frame.get("method").and_then(Value::as_str) == Some("runtime.event"))
        else {
            return;
        };
        if event.get("type").and_then(Value::as_str) != Some("run.closed") {
            return;
        }
        let Some(admission) = event
            .get("data")
            .and_then(|data| data.get("admission"))
            .and_then(Value::as_object)
        else {
            return;
        };
        let wait_ms = admission.get("waitMs").and_then(Value::as_u64).unwrap_or(0);
        if wait_ms > 0 {
            self.queue_waited.fetch_add(1, Ordering::AcqRel);
            self.queue_total_wait_ms
                .fetch_add(wait_ms, Ordering::AcqRel);
            let mut current = self.queue_max_wait_ms.load(Ordering::Acquire);
            while wait_ms > current {
                match self.queue_max_wait_ms.compare_exchange_weak(
                    current,
                    wait_ms,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => break,
                    Err(next) => current = next,
                }
            }
        }
        match admission.get("reason").and_then(Value::as_str) {
            Some("timeout") => {
                self.queue_timeouts.fetch_add(1, Ordering::AcqRel);
            }
            Some("overflow") => {
                self.queue_overflows.fetch_add(1, Ordering::AcqRel);
            }
            _ => {}
        }
    }

    pub async fn worker_stats(&self) -> Result<Option<Value>> {
        let worker = self.workers.lock().await.values().next().cloned();
        let Some(worker) = worker else {
            return Ok(None);
        };
        worker.stats().await
    }

    pub async fn drain_workers(&self) -> Result<()> {
        let workers = self
            .workers
            .lock()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for worker in workers {
            worker.connection.request_drain()?;
        }
        Ok(())
    }

    /// Return the number of admission slots that can be acquired immediately.
    ///
    /// This is a diagnostic used by delegation planning.  Actual admission
    /// must still go through [`open_runtime`], which owns the wait and close
    /// semantics.
    pub fn available_slots(&self) -> usize {
        self.slots.available_permits()
    }
}

/// Keeps the pending counter correct when an admission future is cancelled
/// while waiting for capacity.  Queue metrics must describe live waiters even
/// when a caller disconnects or a shutdown select drops the future.
struct PendingSlot<'a> {
    counter: &'a AtomicUsize,
    active: bool,
}

impl<'a> PendingSlot<'a> {
    fn new(counter: &'a AtomicUsize) -> Self {
        counter.fetch_add(1, Ordering::AcqRel);
        Self {
            counter,
            active: true,
        }
    }

    fn complete(mut self) {
        self.active = false;
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Drop for PendingSlot<'_> {
    fn drop(&mut self) {
        if self.active {
            self.counter.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

fn lease_key(lease: &RuntimeLease) -> String {
    serde_json::to_string(lease).expect("runtime lease is serializable")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::SqliteStore;

    #[tokio::test]
    async fn reserves_readies_and_releases_a_rust_slot() -> Result<()> {
        let service = RuntimeService::open(SqliteStore::open(":memory:").await?, 4, 1).await?;
        let handle = service.open_runtime("scope", "actor", "profile").await?;
        assert_eq!(service.stats()["activeSlots"], 1);
        assert!(!handle.is_ready());
        service.ready_runtime(&handle).await?;
        assert!(handle.is_ready());
        assert_eq!(service.stats()["active"], 1);
        service.release_runtime(&handle).await?;
        service.release_runtime(&handle).await?;
        assert!(!handle.is_ready());
        assert_eq!(service.stats()["activeSlots"], 0);
        assert_eq!(service.stats()["sessions"], 0);
        Ok(())
    }

    #[tokio::test]
    async fn capacity_waiter_is_woken_when_a_slot_is_released() -> Result<()> {
        let service = RuntimeService::open(SqliteStore::open(":memory:").await?, 4, 1).await?;
        let first = service.open_runtime("a", "actor", "profile").await?;
        let next = {
            let service = service.clone();
            tokio::spawn(async move { service.open_runtime("b", "actor", "profile").await })
        };
        tokio::task::yield_now().await;
        assert_eq!(service.stats()["pendingSlots"], 1);
        service.release_runtime(&first).await?;
        let second = next.await??;
        assert_eq!(service.stats()["activeSlots"], 1);
        service.release_runtime(&second).await?;
        Ok(())
    }

    #[tokio::test]
    async fn close_rejects_new_admission_and_waits_for_active_handles() -> Result<()> {
        let service = RuntimeService::open(SqliteStore::open(":memory:").await?, 4, 1).await?;
        let handle = service.open_runtime("scope", "actor", "profile").await?;
        let closing = {
            let service = service.clone();
            tokio::spawn(async move { service.close().await })
        };
        tokio::task::yield_now().await;
        assert_eq!(service.stats()["closed"], true);
        assert!(
            service
                .open_runtime("new", "actor", "profile")
                .await
                .is_err()
        );
        service.release_runtime(&handle).await?;
        closing.await??;
        assert_eq!(service.stats()["activeSlots"], 0);
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_waiter_is_removed_from_queue_metrics() -> Result<()> {
        let service = RuntimeService::open(SqliteStore::open(":memory:").await?, 4, 1).await?;
        let first = service.open_runtime("scope-1", "actor", "profile").await?;
        let waiter = {
            let service = service.clone();
            tokio::spawn(async move { service.open_runtime("scope-2", "actor", "profile").await })
        };
        tokio::task::yield_now().await;
        assert_eq!(service.stats()["pendingSlots"], 1);
        waiter.abort();
        let _ = waiter.await;
        tokio::task::yield_now().await;
        assert_eq!(service.stats()["pendingSlots"], 0);
        service.release_runtime(&first).await?;
        Ok(())
    }

    #[tokio::test]
    async fn a_run_scope_cannot_be_reused_until_its_handle_is_released() -> Result<()> {
        let service = RuntimeService::open(SqliteStore::open(":memory:").await?, 4, 2).await?;
        let first = service.open_runtime("run-1", "session", "profile").await?;
        assert!(
            service
                .open_runtime("run-1", "session", "profile")
                .await
                .is_err()
        );
        service.release_runtime(&first).await?;
        let next = service.open_runtime("run-1", "session", "profile").await?;
        service.release_runtime(&next).await?;
        Ok(())
    }

    #[tokio::test]
    async fn owner_limit_queues_one_owner_without_blocking_another() -> Result<()> {
        let service = RuntimeService::open(SqliteStore::open(":memory:").await?, 8, 3).await?;
        service.set_max_per_owner(1)?;
        let first = service
            .open_runtime_for_owner("owner-a", "scope-a", "actor", "profile")
            .await?;
        let waiting = {
            let service = service.clone();
            tokio::spawn(async move {
                service
                    .open_runtime_for_owner("owner-a", "scope-b", "actor", "profile")
                    .await
            })
        };
        tokio::task::yield_now().await;
        assert_eq!(service.stats()["activeSlots"], 1);
        assert_eq!(service.stats()["pendingSlots"], 1);
        let other = service
            .open_runtime_for_owner("owner-b", "scope-c", "actor", "profile")
            .await?;
        assert_eq!(service.stats()["activeSlots"], 2);
        service.release_runtime(&first).await?;
        let next = waiting.await??;
        service.release_runtime(&next).await?;
        service.release_runtime(&other).await?;
        assert_eq!(service.stats()["activeSlots"], 0);
        Ok(())
    }

    #[tokio::test]
    async fn queue_metrics_are_reduced_from_terminal_worker_evidence() -> Result<()> {
        let service = RuntimeService::open(SqliteStore::open(":memory:").await?, 4, 1).await?;
        service.record_queue_event(&json!({
            "method": "runtime.event",
            "params": {
                "type": "run.closed",
                "data": {"admission": {"reason": "timeout", "waitMs": 42}}
            }
        }));
        service.record_queue_event(&json!({
            "method": "runtime.event",
            "params": {
                "type": "run.closed",
                "data": {"admission": {"reason": "overflow", "waitMs": 0}}
            }
        }));
        // Non-terminal and malformed frames must not affect queue metrics.
        service.record_queue_event(
            &json!({"method": "runtime.event", "params": {"type": "run.input_accepted"}}),
        );
        let stats = service.stats();
        assert_eq!(stats["queue"]["waited"], 1);
        assert_eq!(stats["queue"]["totalWaitMs"], 42);
        assert_eq!(stats["queue"]["maxWaitMs"], 42);
        assert_eq!(stats["queue"]["timeouts"], 1);
        assert_eq!(stats["queue"]["overflows"], 1);
        Ok(())
    }
}
