use super::Session;
use crate::wire;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::time::{Duration, Instant, sleep_until, timeout};

const ACK_TIMEOUT_REASON: &str = "host acknowledgement window timed out";
const ACK_WINDOW_WAIT: Duration = Duration::from_secs(15);
const MAX_EVENTS: usize = 2048;
const MAX_BYTES: usize = 8 * 1024 * 1024;

// Maintain the existing ordinary window. A host resolve must never wait for an ACK
// on its own input loop. Keep further room for expiry, steering and final cleanup.
const REPLY_EVENTS: usize = MAX_EVENTS + 64;
const REPLY_BYTES: usize = MAX_BYTES + wire::FRAME_LIMIT;
const DRAIN_EVENTS: usize = REPLY_EVENTS + 64 + 256 + 1;
// Six IDs of up to 512 characters (at most six JSON bytes per character).
const METADATA_BYTES: usize = 20 * 1024;
const DRAIN_BYTES: usize = REPLY_BYTES + (DRAIN_EVENTS - REPLY_EVENTS) * METADATA_BYTES;

fn limits(typ: &str) -> (usize, usize) {
    match typ {
        "approval.resolved" | "interaction.answered" => (REPLY_EVENTS, REPLY_BYTES),
        "approval.expired"
        | "interaction.expired"
        | "input.receipt"
        | "prompt.injection"
        | "run.native_ended" => (DRAIN_EVENTS, DRAIN_BYTES),
        "run.closed" => (DRAIN_EVENTS + 1, DRAIN_BYTES + METADATA_BYTES),
        _ => (MAX_EVENTS, MAX_BYTES),
    }
}

#[derive(Default)]
pub(super) struct Journal {
    last: u64,
    ack: u64,
    bytes: usize,
    phase: crate::protocol::Phase,
    frames: VecDeque<(u64, wire::Frame)>,
}
impl Journal {
    fn make_room(&mut self, size: usize, (count, bytes): (usize, usize)) -> bool {
        while self.frames.len() >= count || self.bytes + size > bytes {
            if self.frames.front().is_none_or(|frame| frame.0 > self.ack) {
                return false;
            }
            let old = self.frames.pop_front().expect("confirmed frame exists");
            self.bytes -= old.1.payload_len();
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
        self.publish(typ, data, None).await
    }
    pub(super) async fn publish(
        &self,
        typ: &str,
        data: Value,
        claim: Option<&AtomicBool>,
    ) -> Result<u64> {
        let budget = limits(typ);
        let deadline = Instant::now() + ACK_WINDOW_WAIT;
        let mut ack = self.0.ack.subscribe();
        let s = &self.launch().spec;
        let (scope, run_id) = if typ == "session.state_observed" {
            ("session", None)
        } else {
            ("run", Some(&s.run_id))
        };
        let mut event = json!({
            "jsonrpc":"2.0","method":"runtime.event",
            "params":{
                "eventVersion":1,"executionId":s.execution_id,"epoch":s.epoch,
                "sessionId":s.session_id,"runId":run_id,"scope":scope,"type":typ
            }
        });
        // Move the payload into its envelope. json!(... data ...) would copy it.
        event["params"]["data"] = data;
        let mut waiting = None;
        loop {
            // Reserve before locking. Channel admission, sequence assignment and
            // replay visibility then commit in one synchronous critical section.
            let permit = self.reserve_output().await?;
            let mut j = self.0.journal.lock().await;
            ensure!(!self.closed(), "event after closure");
            let seq = j.last + 1;
            // Only another emitter can invalidate a candidate while waiting
            // for ACKs. An ACK on its own does not require re-encoding.
            let frame = match waiting.take() {
                Some((n, frame)) if n == seq => frame,
                _ => {
                    event["params"]["runtimeSequence"] = Value::String(seq.to_string());
                    ensure!(wire::runtime(&event["params"]), "invalid normalized event");
                    self.0.out.encode(&event).context("oversized event")?
                }
            };
            let size = frame.payload_len();
            if !j.make_room(size, budget) {
                drop(j);
                drop(permit);
                ensure!(budget.0 == MAX_EVENTS, "backpressure");
                waiting = Some((seq, frame));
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
            let next = j.phase.advance(typ, &event["params"]["data"])?;
            // Expiry may withdraw a pending prompt while admission awaits
            // space. Claim publication once, without an await before send.
            if let Some(claim) = claim {
                ensure!(!claim.swap(true, Ordering::AcqRel), "request_expired");
            }
            j.phase = next;
            permit.send(frame.clone());
            j.frames.push_back((seq, frame));
            j.bytes += size;
            j.last = seq;
            if typ == "run.closed" {
                self.0.closed.store(true, Ordering::Release);
            }
            return Ok(seq);
        }
    }
    pub(crate) async fn input_accepted(&self) -> bool {
        self.0.journal.lock().await.phase == crate::protocol::Phase::Running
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
    pub(crate) async fn replay_snapshot(&self, after: u64) -> Result<(u64, Vec<wire::Frame>)> {
        let j = self.0.journal.lock().await;
        // Only a prefix may be evicted. Index the retained suffix directly
        // so a replay at the head does not scan the full window under lock.
        let count = j
            .last
            .checked_sub(after)
            .filter(|&n| n <= j.frames.len() as u64)
            .context("replay_unavailable")? as usize;
        let frames = j
            .frames
            .range(j.frames.len() - count..)
            .map(|x| x.1.clone())
            .collect();
        Ok((j.last, frames))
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

#[cfg(test)]
mod tests;
