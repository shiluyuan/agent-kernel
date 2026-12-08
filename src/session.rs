mod journal;
mod requests;

use crate::config::Launch;
use anyhow::{Context, Result};
pub(crate) use journal::ACK_TIMEOUT_REASON;
use journal::Journal;
use requests::Pending;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::sync::{Mutex, mpsc, watch};
use tokio::time::{Duration, timeout};

#[derive(Clone)]
pub struct Session(Arc<Inner>);
struct Inner {
    launch: Launch,
    out: mpsc::Sender<Value>,
    journal: Mutex<Journal>,
    ack: watch::Sender<u64>,
    pub cancel: watch::Sender<bool>,
    pub closed: AtomicBool,
    ack_timed_out: watch::Sender<Option<String>>,
    pending: Mutex<HashMap<String, Pending>>,
    operations: Mutex<HashMap<String, Value>>,
    steering: Mutex<crate::steering::Steering>,
    next: AtomicU64,
}
impl Session {
    pub fn new(launch: Launch, out: mpsc::Sender<Value>) -> Self {
        Self(Arc::new(Inner {
            launch,
            out,
            journal: Mutex::default(),
            ack: watch::channel(0).0,
            cancel: watch::channel(false).0,
            closed: AtomicBool::new(false),
            ack_timed_out: watch::channel(None).0,
            pending: Mutex::new(HashMap::new()),
            operations: Mutex::new(HashMap::new()),
            steering: Mutex::default(),
            next: AtomicU64::new(0),
        }))
    }
    pub fn launch(&self) -> &Launch {
        &self.0.launch
    }
    pub fn steering(&self) -> &Mutex<crate::steering::Steering> {
        &self.0.steering
    }
    pub fn closed(&self) -> bool {
        self.0.closed.load(Ordering::Acquire)
    }
    pub fn cancel(&self) {
        self.0.cancel.send_replace(true);
    }
    pub fn cancelling(&self) -> bool {
        *self.0.cancel.borrow()
    }
    pub async fn cancelled(&self) {
        let mut rx = self.0.cancel.subscribe();
        let _ = rx.wait_for(|v| *v).await;
    }
    pub fn matches(&self, p: &Value) -> bool {
        p["executionId"] == self.launch().spec.execution_id
            && p["epoch"] == self.launch().spec.epoch
    }
    pub fn enabled(&self, f: &str) -> bool {
        self.launch().features.iter().any(|v| v == f)
    }
    pub async fn send(&self, frame: Value) -> Result<()> {
        timeout(Duration::from_secs(5), self.0.out.send(frame))
            .await
            .context("host output stalled")?
            .map_err(|_| anyhow::anyhow!("host output closed"))
    }
}
