//! Durable, opt-in host log. Do not put this on the worker's ACK path unless
//! this is the authoritative store for the execution. Never re-run tools on replay.
mod file;
pub use file::FileStore;

use crate::{policy::contracts, protocol::Phase, wire};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

/// Implementations hold an exclusive writer lease for one execution, expose a
/// contiguous immutable prefix, and durably compare-and-append before returning.
/// If an append may have committed, poison the writer until it is reopened.
pub trait EventStore {
    fn through(&self) -> u64;
    fn read(&mut self, sequence: u64) -> Result<Value>;
    fn append(&mut self, sequence: u64, event: &Value) -> Result<()>;
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub session_id: String,
    pub run_id: String,
    pub execution_id: String,
    pub epoch: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub through: u64,
    pub phase: Phase,
    pub native_outcome: Option<String>,
    pub pending_approvals: BTreeSet<String>,
    /// Only observed tool events. A host.tool.invoke RPC can exist without
    /// tool.started. Maintain a separate operation ledger for actual writes.
    /// Unfinished calls and unknown results require host reconciliation.
    /// A closed execution is not proof that an external write was rolled back.
    pub unresolved_calls: BTreeSet<String>,
}

pub struct RunLog<S> {
    source: Binding,
    store: S,
    state: Checkpoint,
}

enum Change<'a> {
    Request(&'a str),
    Resolve(&'a str),
    Unresolved(&'a str),
    Settled(&'a str),
    None,
}

impl<S: EventStore> RunLog<S> {
    pub fn recover(source: Binding, store: S) -> Result<Self> {
        let mut log = Self {
            source,
            store,
            state: Checkpoint::default(),
        };
        for seq in 1..=log.store.through() {
            let event = log.store.read(seq)?;
            log.apply(&event, true)?;
        }
        Ok(log)
    }
    pub fn checkpoint(&self) -> &Checkpoint {
        &self.state
    }

    /// Returns true for new commits and false for verified duplicates, including
    /// retries after loss of an ACK. Never ACK an error.
    pub fn commit(&mut self, event: &Value) -> Result<bool> {
        self.apply(event, false)
    }

    /// Replay already-authorized data only. Consumers must not dispatch effects.
    pub fn replay(
        &mut self,
        after: u64,
        mut visit: impl FnMut(&Value) -> Result<()>,
    ) -> Result<()> {
        ensure!(
            after <= self.state.through,
            "cursor beyond committed prefix"
        );
        for seq in after..self.state.through {
            visit(&self.store.read(seq + 1)?)?;
        }
        Ok(())
    }

    fn apply(&mut self, event: &Value, recovering: bool) -> Result<bool> {
        ensure!(wire::runtime(event), "invalid runtime event");
        let id = &self.source;
        ensure!(
            event["sessionId"] == id.session_id
                && event["epoch"] == id.epoch
                && event["executionId"] == id.execution_id
                && (event["scope"] == "session" || event["runId"] == id.run_id),
            "runtime_binding_mismatch"
        );
        let seq = event["runtimeSequence"]
            .as_str()
            .context("sequence")?
            .parse::<u64>()?;
        match contracts::event_sequence(seq, self.state.through, recovering) {
            1 => {
                ensure!(self.store.read(seq)? == *event, "runtime_event_conflict");
                return Ok(false);
            }
            2 => {}
            _ => anyhow::bail!("runtime_event_gap"),
        }
        let kind = event["type"].as_str().context("type")?;
        let data = &event["data"];
        let phase = self.state.phase.advance(kind, data)?;
        if kind == "run.closed"
            && let Some(native) = &self.state.native_outcome
        {
            ensure!(
                crate::protocol::can_close(native, &data["outcome"]),
                "runtime_outcome_conflict"
            );
        }
        let request = || data["requestId"].as_str().context("requestId");
        let call = || data["callId"].as_str().context("callId");
        let change = match kind {
            "approval.requested" => {
                let id = request()?;
                ensure!(
                    contracts::approval_valid(true, self.state.pending_approvals.contains(id)),
                    "approval_request_duplicate"
                );
                Change::Request(id)
            }
            "approval.resolved" | "approval.expired" => {
                let id = request()?;
                ensure!(
                    contracts::approval_valid(false, self.state.pending_approvals.contains(id)),
                    "approval_request_missing"
                );
                Change::Resolve(id)
            }
            "tool.started" => Change::Unresolved(call()?),
            "tool.completed" if data["status"] == "unknown" => Change::Unresolved(call()?),
            "tool.completed" => Change::Settled(call()?),
            _ => Change::None,
        };
        if !recovering {
            self.store.append(seq, event)?;
        }
        match change {
            Change::Request(id) => {
                self.state.pending_approvals.insert(id.into());
            }
            Change::Resolve(id) => {
                self.state.pending_approvals.remove(id);
            }
            Change::Unresolved(id) => {
                self.state.unresolved_calls.insert(id.into());
            }
            Change::Settled(id) => {
                self.state.unresolved_calls.remove(id);
            }
            Change::None => {}
        }
        if kind == "run.native_ended" {
            self.state.native_outcome = data["outcome"].as_str().map(str::to_owned);
        }
        if phase == Phase::Closed {
            self.state.pending_approvals.clear();
        }
        self.state.through = seq;
        self.state.phase = phase;
        Ok(true)
    }
}

#[cfg(test)]
mod tests;
