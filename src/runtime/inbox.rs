//! Absorb short bursts without ever awaiting a slow lane on the shared reader.
//! On the first overflow switch permanently to a per-lane FIFO. All later
//! frames take the same path, even when the consumer briefly catches up.

use anyhow::Result;
use serde_json::Value;
use std::sync::Arc;
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    task::JoinHandle,
};

const MAX_FRAMES: usize = 4096;
const MAX_BYTES: usize = 8 * 1024 * 1024;
type Sink = mpsc::Sender<Result<Value>>;
type Queued = (Value, OwnedSemaphorePermit);

pub(super) struct Inbox {
    sink: Sink,
    spill: Option<Spill>,
}

impl Inbox {
    pub(super) fn new(sink: Sink) -> Self {
        Self { sink, spill: None }
    }

    // Returning false permanently fails this lane. Its caller must drop the
    // inbox and fence the native turn rather than skip a frame and continue.
    pub(super) fn push(&mut self, frame: Value) -> bool {
        if self.sink.is_closed() {
            return false;
        }
        let frame = if self.spill.is_none() {
            match self.sink.try_send(Ok(frame)) {
                Ok(()) => return true,
                Err(mpsc::error::TrySendError::Full(Ok(frame))) => frame,
                Err(_) => return false,
            }
        } else {
            frame
        };
        let spill = self
            .spill
            .get_or_insert_with(|| Spill::new(self.sink.clone()));
        spill.push(frame)
    }
}

struct Spill {
    tx: mpsc::Sender<Queued>,
    budget: Arc<Semaphore>,
    task: JoinHandle<()>,
}

impl Spill {
    fn new(sink: Sink) -> Self {
        let (tx, mut rx) = mpsc::channel::<Queued>(MAX_FRAMES);
        let task = tokio::spawn(async move {
            while let Some((frame, permit)) = rx.recv().await {
                // Retain the byte permit even while the consumer is blocked.
                if sink.send(Ok(frame)).await.is_err() {
                    break;
                }
                drop(permit);
            }
        });
        Self {
            tx,
            budget: Arc::new(Semaphore::new(MAX_BYTES)),
            task,
        }
    }

    fn push(&self, frame: Value) -> bool {
        // Native frames are already subject to the 2 MiB wire limit. Charge
        // their serialized bytes here only on the slower, buffered path.
        let Ok(encoded) = serde_json::to_vec(&frame) else {
            return false;
        };
        let Ok(size) = u32::try_from(encoded.len()) else {
            return false;
        };
        let Ok(permit) = self.budget.clone().try_acquire_many_owned(size) else {
            return false;
        };
        self.tx.try_send((frame, permit)).is_ok()
    }
}

impl Drop for Spill {
    fn drop(&mut self) {
        // Release or cancellation must also wake a forwarder waiting on a
        // full sink. A later execution gets a completely separate queue.
        self.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::time::{Duration, timeout};

    #[tokio::test]
    async fn burst_then_refill_preserves_every_sequence_number() {
        let (sink, mut rx) = mpsc::channel(2);
        let mut inbox = Inbox::new(sink);
        for i in 0..1024 {
            assert!(inbox.push(json!(i)));
        }
        for i in 0..700 {
            assert_eq!(rx.recv().await.unwrap().unwrap(), i);
        }
        // New input must not bypass older queued frames.
        for i in 1024..2048 {
            assert!(inbox.push(json!(i)));
        }
        for i in 700..2048 {
            assert_eq!(rx.recv().await.unwrap().unwrap(), i);
        }
        drop(rx);
        assert!(!inbox.push(Value::Null));
    }

    #[tokio::test]
    async fn bounded_frame_count_and_drop_abort_blocked_sender() {
        let (sink, mut rx) = mpsc::channel(1);
        let mut inbox = Inbox::new(sink);
        assert!(inbox.push(json!("first")));
        for _ in 0..MAX_FRAMES {
            assert!(inbox.push(Value::Null));
        }
        assert!(!inbox.push(Value::Null));
        tokio::task::yield_now().await;
        let budget = inbox.spill.as_ref().unwrap().budget.clone();
        assert!(budget.available_permits() < MAX_BYTES);
        drop(inbox);
        // A detached task stuck in send() could never return the permits
        // while the sink remains full.
        let all = timeout(
            Duration::from_secs(1),
            budget.acquire_many(MAX_BYTES as u32),
        )
        .await
        .unwrap()
        .unwrap();
        drop(all);
        assert_eq!(rx.recv().await.unwrap().unwrap(), "first");
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn oversized_burst_reaches_byte_budget_before_frame_cap() {
        let (sink, _rx) = mpsc::channel(1);
        let mut inbox = Inbox::new(sink);
        assert!(inbox.push(Value::Null));
        let chunk = Value::String("x".repeat(1024));
        assert!(inbox.push(chunk.clone()));
        // Reserve all but a small remainder without allocating a huge payload.
        let budget = inbox.spill.as_ref().unwrap().budget.clone();
        let _held = budget.try_acquire_many((MAX_BYTES - 2048) as u32).unwrap();
        assert!(!inbox.push(chunk));
    }
}
