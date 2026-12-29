//! One connection on a dedicated thread. Heartbeats and control have reserved
//! capacity. Only short local transactions run here, never application callbacks.
use agent_kernel::decisions::storage;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};
use std::{path::Path, thread, time::Duration};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

type Work = Box<dyn FnOnce(&mut Connection, &str) + Send>;
#[derive(Clone)]
pub struct SqliteStore {
    normal: mpsc::Sender<Work>,
    control: mpsc::Sender<Work>,
    readonly: bool,
}

fn connect(path: &Path, readonly: bool) -> Result<Connection> {
    let mut db = if readonly {
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?
    } else {
        Connection::open(path)?
    };
    db.busy_timeout(Duration::from_secs(5))?;
    if readonly {
        db.execute_batch("PRAGMA query_only=ON")?;
        return Ok(db);
    }
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS ak_rust_migrations (version INTEGER PRIMARY KEY)",
    )?;
    let version: u32 = tx.query_row(
        "SELECT COALESCE(MAX(version),0) FROM ak_rust_migrations",
        [],
        |r| r.get(0),
    )?;
    ensure!(version <= 1, "UNSUPPORTED_STORE_VERSION");
    if version == 0 {
        let old: bool = tx.query_row(
            "SELECT COUNT(*) > 0 AND SUM(name='lease_ms')=0
            FROM pragma_table_info('ak_host_v1_sessions')",
            [],
            |row| row.get(0),
        )?;
        if old {
            tx.execute_batch(storage::ADD_LEASE_DURATION)?;
        }
        tx.execute_batch(storage::CORE_SCHEMA)?;
        tx.execute_batch(include_str!("migrations/001_sqlite.sql"))?;
        tx.execute("INSERT INTO ak_rust_migrations(version) VALUES(1)", [])?;
    }
    // Public reconnects are keyed by owner and run, without a session
    // supplied by the caller. Legacy stores only index (owner,session,request).
    tx.execute(
        "CREATE INDEX IF NOT EXISTS ak_rust_v1_owner_run ON ak_host_v1_runs(owner_id,run_id)",
        [],
    )?;
    tx.commit()?;
    Ok(db)
}

impl SqliteStore {
    pub async fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::start(path.as_ref(), false).await
    }

    /// Inspect an isolated legacy database without schema changes or recovery.
    pub async fn open_read_only(path: impl AsRef<Path>) -> Result<Self> {
        Self::start(path.as_ref(), true).await
    }

    async fn start(path: &Path, readonly: bool) -> Result<Self> {
        let path = path.to_path_buf();
        let (normal, mut jobs) = mpsc::channel::<Work>(32);
        let (control, mut urgent) = mpsc::channel::<Work>(16);
        let (send, ready) = oneshot::channel();
        let runtime = tokio::runtime::Builder::new_current_thread().build()?;
        thread::Builder::new().name("ak-host-sqlite".into()).spawn(move || {
            let mut db = match connect(&path, readonly) {
                Ok(db) => db,
                Err(err) => { let _ = send.send(Err(err)); return; }
            };
            if send.send(Ok(())).is_err() { return; }
            let writer = Uuid::new_v4().to_string();
            runtime.block_on(async {
                let mut count = 0;
                loop {
                    // Allow at least one ordinary operation per eight controls.
                    if count >= 8 && let Ok(job) = jobs.try_recv() {
                        job(&mut db, &writer);
                        count = 0;
                    }
                    tokio::select! {
                        biased;
                        Some(job) = urgent.recv() => { count = (count + 1).min(8); job(&mut db, &writer); },
                        Some(job) = jobs.recv() => { count = 0; job(&mut db, &writer); },
                        else => break,
                    }
                }
            });
        })?;
        ready.await.context("STORE_CLOSED")??;
        Ok(Self {
            normal,
            control,
            readonly,
        })
    }

    pub(crate) async fn write<T: Send + 'static>(
        &self,
        urgent: bool,
        f: impl FnOnce(&Transaction<'_>, &str) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        ensure!(!self.readonly, "READ_ONLY");
        self.submit(urgent, TransactionBehavior::Immediate, f).await
    }

    pub(crate) async fn read<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Transaction<'_>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.submit(false, TransactionBehavior::Deferred, move |tx, _| f(tx))
            .await
    }

    async fn submit<T: Send + 'static>(
        &self,
        urgent: bool,
        behavior: TransactionBehavior,
        f: impl FnOnce(&Transaction<'_>, &str) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (send, done) = oneshot::channel();
        let lane = if urgent { &self.control } else { &self.normal };
        // Backpressure should slow a lane, not lose an accepted run when
        // a batch of independent sessions happens to finish at once.
        let permit = tokio::time::timeout(Duration::from_secs(5), lane.reserve())
            .await
            .context("BACKPRESSURE")?
            .context("STORE_CLOSED")?;
        permit.send(Box::new(move |db, writer| {
            if send.is_closed() {
                return;
            }
            let result = (|| {
                let tx = db.transaction_with_behavior(behavior)?;
                let value = f(&tx, writer)?;
                tx.commit()?;
                Ok(value)
            })();
            let _ = send.send(result);
        }));
        done.await.context("STORE_CLOSED")?
    }
}
