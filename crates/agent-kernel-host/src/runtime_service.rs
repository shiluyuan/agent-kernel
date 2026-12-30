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
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, Semaphore};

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
        Ok(Arc::new(Self {
            connection: WorkerConnection::spawn(binary, config, env)?,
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
    guards: std::sync::Mutex<HashMap<String, tokio::sync::OwnedSemaphorePermit>>,
    workers: tokio::sync::Mutex<HashMap<String, Arc<RuntimeWorker>>>,
    self_ref: OnceLock<Weak<RuntimeService>>,
}

impl RuntimeService {
    /// Create a service with a fresh native kernel and bounded active slots.
    pub async fn open(
        store: crate::store::SqliteStore,
        max_sessions: usize,
        max_active: usize,
    ) -> Result<Arc<Self>> {
        let kernel = NativeKernel::open(store, max_sessions).await?;
        Self::from_kernel(kernel, max_active)
    }

    /// Wrap an existing native kernel.  This is used by products that already
    /// own the durable store and definition lifecycle.
    pub fn from_kernel(kernel: Arc<NativeKernel>, max_active: usize) -> Result<Arc<Self>> {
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
            workers: tokio::sync::Mutex::new(HashMap::new()),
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

    /// Register one immutable Worker process for a profile.  Replacing a
    /// profile is explicit and returns the previous worker for the caller to
    /// drain after existing lanes finish.
    pub async fn register_worker(
        &self,
        profile: impl Into<String>,
        worker: Arc<RuntimeWorker>,
    ) -> Option<Arc<RuntimeWorker>> {
        self.workers.lock().await.insert(profile.into(), worker)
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
        let worker = RuntimeWorker::spawn(binary, config, env)?;
        if let Some(previous) = self.register_worker(profile, worker.clone()).await {
            // Profile replacement is transactional from the caller's point of
            // view. The new Worker is registered first, then the old process
            // drains its existing lanes before it is dropped.
            previous.drain(Duration::from_secs(20)).await?;
        }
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
        worker.open().await
    }

    /// Remove a profile and drain its process after the caller has retired
    /// active channels.  The returned worker can be retained for diagnostics.
    pub async fn remove_worker(&self, profile: &str, limit: Duration) -> Result<()> {
        let worker = self.workers.lock().await.remove(profile);
        if let Some(worker) = worker {
            worker.drain(limit).await?;
        }
        Ok(())
    }

    /// Reserve a generation before constructing a provider process or SDK.
    pub async fn open_runtime(
        &self,
        scope: &str,
        actor: &str,
        profile: &str,
    ) -> Result<RuntimeHandle> {
        let service = self
            .self_ref
            .get()
            .and_then(Weak::upgrade)
            .context("RUNTIME_SERVICE_UNAVAILABLE")?;
        if self.closing.load(Ordering::Acquire) {
            anyhow::bail!("RUNTIME_MANAGER_CLOSED");
        }
        let pending = PendingSlot::new(&self.pending);
        let permit = self.slots.clone().acquire_owned().await;
        pending.complete();
        let permit = permit.context("RUNTIME_MANAGER_CLOSED")?;
        if self.closing.load(Ordering::Acquire) {
            drop(permit);
            anyhow::bail!("RUNTIME_MANAGER_CLOSED");
        }
        let lease = match self.kernel.open_runtime(scope, actor, profile) {
            Ok(lease) => lease,
            Err(error) => {
                drop(permit);
                return Err(error);
            }
        };
        // Keep the capacity permit in the service until release.  The permit
        // is represented by the active count and a private guard entry below.
        let key = lease_key(&lease);
        let mut guards = match self.guards.lock() {
            Ok(guards) => guards,
            Err(_) => {
                self.kernel.release_runtime(&lease);
                drop(permit);
                return Err(anyhow::anyhow!("RUNTIME_GUARDS_POISONED"));
            }
        };
        self.active.fetch_add(1, Ordering::AcqRel);
        guards.insert(key, permit);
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
                guards.remove(&lease_key(&handle.lease));
                None
            }
            Err(_) => Some(anyhow::anyhow!("RUNTIME_GUARDS_POISONED")),
        };
        self.active.fetch_sub(1, Ordering::AcqRel);
        if self.active.load(Ordering::Acquire) == 0 {
            self.drained.notify_waiters();
        }
        if let Some(error) = guard_error {
            Err(error)
        } else {
            Ok(())
        }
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
        }
        value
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
}
