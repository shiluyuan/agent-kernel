use super::Session;
use crate::wire;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::VecDeque, sync::atomic::Ordering};
use tokio::time::{Duration, Instant, sleep_until, timeout};

pub(crate) const ACK_TIMEOUT_REASON: &str = "host acknowledgement window timed out";
const ACK_WINDOW_WAIT: Duration = Duration::from_secs(15);
const MAX_EVENTS: usize = 2048;
const MAX_BYTES: usize = 8 * 1024 * 1024;
#[derive(Default)]
pub(super) struct Journal {
    last: u64,
    ack: u64,
    bytes: usize,
    frames: VecDeque<(u64, Value, usize)>,
}
impl Journal {
    fn make_room(&mut self, size: usize) -> bool {
        while self.frames.len() >= MAX_EVENTS || self.bytes + size > MAX_BYTES {
            if self.frames.front().is_none_or(|frame| frame.0 > self.ack) {
                return false;
            }
            let old = self.frames.pop_front().expect("confirmed frame exists");
            self.bytes -= old.2;
        }
        true
    }
}

impl Session {
    pub fn ack_timeout_reason(&self) -> Option<String> {
        self.0.ack_timed_out.borrow().clone()
    }
    fn record_ack_timeout(&self, reason: String) {
        self.0.ack_timed_out.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(reason);
            true
        });
    }
    pub async fn wait_for_ack_timeout(&self) -> String {
        let mut rx = self.0.ack_timed_out.subscribe();
        rx.wait_for(Option::is_some)
            .await
            .expect("session owns the sender")
            .clone()
            .expect("timeout reason is present")
    }
    pub async fn emit(&self, typ: &str, data: Value) -> Result<u64> {
        // Host control handlers share their input loop with events.ack. A reply
        // to one of the bounded pending requests must not wait on its own loop.
        let control = matches!(
            typ,
            "input.receipt"
                | "run.native_ended"
                | "run.closed"
                | "approval.expired"
                | "interaction.expired"
                | "approval.resolved"
                | "interaction.answered"
        );
        let deadline = Instant::now() + ACK_WINDOW_WAIT;
        let mut ack = self.0.ack.subscribe();
        loop {
            let mut j = self.0.journal.lock().await;
            ensure!(!self.closed(), "event after closure");
            let s = &self.launch().spec;
            let seq = j.last + 1;
            let event = json!({"eventVersion":1,"executionId":s.execution_id,"epoch":s.epoch,"sessionId":s.session_id,"runId":s.run_id,"scope":"run","runtimeSequence":seq.to_string(),"type":typ,"data":data});
            ensure!(wire::runtime(&event), "invalid normalized event: {typ}");
            let frame = json!({"jsonrpc":"2.0","method":"runtime.event","params":event});
            let size = serde_json::to_vec(&frame)?.len();
            ensure!(size <= wire::FRAME_LIMIT, "oversized event");
            if !j.make_room(size) && !control {
                drop(j);
                tokio::select! {
                    biased;
                    _ = self.cancelled() => bail!("cancelled"),
                    _ = sleep_until(deadline) => {
                        self.record_ack_timeout(ACK_TIMEOUT_REASON.into());
                        bail!(ACK_TIMEOUT_REASON);
                    }
                    changed = ack.changed() => { changed.context("ack channel closed")?; }
                }
                continue;
            }
            self.send(frame.clone()).await?;
            j.frames.push_back((seq, frame, size));
            j.bytes += size;
            j.last = seq;
            if typ == "run.closed" {
                self.0.closed.store(true, Ordering::Release);
            }
            return Ok(seq);
        }
    }
    pub async fn ack(&self, n: u64) -> Result<u64> {
        let mut j = self.0.journal.lock().await;
        ensure!(n <= j.last, "ack beyond sent prefix");
        if n > j.ack {
            j.ack = n;
            self.0.ack.send_replace(n);
        }
        Ok(j.ack)
    }
    pub async fn replay(&self, after: u64) -> Result<u64> {
        let j = self.0.journal.lock().await;
        ensure!(
            after <= j.last
                && j.frames
                    .front()
                    .is_none_or(|x| x.0 <= after.saturating_add(1)),
            "replay_unavailable"
        );
        for (_, v, _) in j.frames.iter().filter(|x| x.0 > after) {
            self.send(v.clone()).await?;
        }
        Ok(j.last)
    }
    pub async fn barrier(&self, typ: &str, data: Value) -> Result<()> {
        let n = self.emit(typ, data).await?;
        let mut ack = self.0.ack.subscribe();
        tokio::select! {
            biased;
            _ = self.cancelled() => bail!("cancelled"),
            result = timeout(ACK_WINDOW_WAIT, ack.wait_for(|v| *v >= n)) => match result {
                Ok(received) => { received.context("ack channel closed")?; Ok(()) }
                Err(_) => {
                    let reason = format!("host acknowledgement timed out: {typ}");
                    self.record_ack_timeout(reason.clone());
                    bail!(reason)
                }
            }
        }
    }
}
