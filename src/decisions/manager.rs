//! Single-writer, in-process reservations for a multi-profile host. Session
//! scope is an opaque (owner, session) key. Actor and profile are independent
//! equality keys. Callbacks, native handles and credentials never enter here.
use super::routing::{Admission, Continuation};
use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

mod pool;
mod resources;
#[cfg(test)]
mod tests;
pub mod worker;

const CLOSED: &str = "RUNTIME_MANAGER_CLOSED";
const CANCELLED: &str = "RUNTIME_CANCELLED";
const UNKNOWN: &str = "RUNTIME_UNKNOWN_LEASE";
type Decision<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize, Clone)]
pub struct Route {
    pub scope: String,
    pub actor: String,
    pub profile: String,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
pub struct Lease {
    scope: String,
    generation: u64,
}

enum Phase {
    Opening,
    Active,
    Preview { candidate: u64, profile: String },
    // Reserve the new generation without allowing a new process to launch.
    Draining(u64),
    Closing,
}

struct Slot {
    generation: u64,
    actor: String,
    profile: String,
    phase: Phase,
}

#[derive(Default)]
pub struct Manager {
    pool: Option<pool::Pool>,
    resources: resources::Resources,
    limit: usize,
    sequence: u64,
    closed: bool,
    slots: HashMap<String, Slot>,
}

impl Manager {
    pub fn new(limit: usize) -> Result<Self> {
        ensure!((1..=65536).contains(&limit), "invalid session limit");
        Ok(Self {
            limit,
            ..Default::default()
        })
    }

    pub fn open(&mut self, route: Route, cancelled: bool) -> Decision<Lease> {
        if self.closed {
            return Err(CLOSED);
        }
        let slot = self.slots.get(&route.scope);
        let admission = Admission {
            replacing: false,
            current: false,
            occupied: slot.is_some(),
            identical: slot.is_some_and(|s| s.profile == route.profile && s.actor == route.actor),
            full: self.slots.len() >= self.limit,
            cancelled,
        };
        if let Some(reason) = admission.rejection() {
            return Err(reason);
        }
        let lease = self.issue(route.scope)?;
        self.slots.insert(
            lease.scope.clone(),
            Slot {
                generation: lease.generation,
                actor: route.actor,
                profile: route.profile,
                phase: Phase::Opening,
            },
        );
        Ok(lease)
    }

    fn issue(&mut self, scope: String) -> Decision<Lease> {
        // JS projects the token as a safe integer.
        if self.sequence >= 9_007_199_254_740_991 {
            return Err("RUNTIME_TICKET_EXHAUSTED");
        }
        self.sequence += 1;
        Ok(Lease {
            scope,
            generation: self.sequence,
        })
    }

    pub fn preview(
        &mut self,
        old: &Lease,
        target: Route,
        history: bool,
        transcript: bool,
    ) -> Decision<(Lease, &'static str)> {
        if self.closed {
            return Err(CLOSED);
        }
        let slot = self
            .slots
            .get(&old.scope)
            .filter(|s| s.generation == old.generation)
            .ok_or(UNKNOWN)?;
        match slot.phase {
            Phase::Active => (),
            Phase::Preview { .. } => return Err("RUNTIME_SESSION_BUSY"),
            _ => return Err(UNKNOWN),
        }
        let source = Continuation {
            same_owner: old.scope == target.scope,
            same_session: old.scope == target.scope,
            same_actor: slot.actor == target.actor,
            history,
            transcript,
        }
        .source();
        match source {
            "scope" => return Err("RUNTIME_CONTINUATION_SCOPE"),
            "conflict" => return Err("RUNTIME_HISTORY_CONFLICT"),
            _ => (),
        }
        let lease = self.issue(target.scope)?;
        self.slots.get_mut(&old.scope).ok_or(UNKNOWN)?.phase = Phase::Preview {
            candidate: lease.generation,
            profile: target.profile,
        };
        Ok((lease, source))
    }

    pub fn rollback(&mut self, next: &Lease) {
        if let Some(slot) = self.slots.get_mut(&next.scope)
            && matches!(slot.phase, Phase::Preview { candidate, .. } if candidate == next.generation)
        {
            slot.phase = Phase::Active;
        }
    }

    pub fn commit(&mut self, next: &Lease, cancelled: bool) -> Decision<()> {
        if self.closed {
            return Err(CLOSED);
        }
        if cancelled {
            return Err(CANCELLED);
        }
        let slot = self.slots.get_mut(&next.scope).ok_or(UNKNOWN)?;
        let Phase::Preview { candidate, profile } = &mut slot.phase else {
            return Err(UNKNOWN);
        };
        if *candidate != next.generation {
            return Err(UNKNOWN);
        }
        slot.profile = std::mem::take(profile);
        slot.phase = Phase::Draining(slot.generation);
        slot.generation = next.generation;
        Ok(())
    }

    /// Check once after the previous close and again after async construction.
    pub fn opening(&mut self, lease: &Lease, cancelled: bool, ready: bool) -> Decision<()> {
        if self.closed {
            return Err(CLOSED);
        }
        if cancelled {
            return Err(CANCELLED);
        }
        let slot = self.slots.get_mut(&lease.scope).ok_or(UNKNOWN)?;
        if slot.generation != lease.generation
            || !matches!(slot.phase, Phase::Opening | Phase::Draining(_))
        {
            return Err(UNKNOWN);
        }
        if ready {
            slot.phase = Phase::Active
        }
        Ok(())
    }

    pub fn retire(&mut self, lease: &Lease) {
        if let Some(slot) = self.slots.get_mut(&lease.scope)
            && slot.generation == lease.generation
            && !matches!(slot.phase, Phase::Draining(_))
        {
            slot.phase = Phase::Closing;
        }
    }

    pub fn release(&mut self, lease: &Lease) {
        let Some(slot) = self.slots.get_mut(&lease.scope) else {
            return;
        };
        if matches!(slot.phase, Phase::Draining(id) if id == lease.generation) {
            slot.phase = Phase::Opening;
        } else if slot.generation == lease.generation && !matches!(slot.phase, Phase::Draining(_)) {
            self.slots.remove(&lease.scope);
        }
    }

    pub fn close(&mut self) {
        self.closed = true
    }

    pub fn stats(&self) -> Value {
        let sessions = self.slots.len();
        let opening = self
            .slots
            .values()
            .filter(|s| matches!(s.phase, Phase::Opening | Phase::Draining(_)))
            .count();
        json!({"sessions":sessions,"opening":opening,"active":sessions-opening,"closed":self.closed})
    }

    pub fn call(&mut self, op: &str, arg: Value) -> Result<Value> {
        if let Some(action) = op.strip_prefix("pool.") {
            return pool::Pool::dispatch(&mut self.pool, action, arg);
        }
        if let Some(action) = op.strip_prefix("resources.") {
            return self.resources.call(action, arg);
        }
        let result: Decision<Value> = match op {
            "worker" => return worker::call(arg),
            "init" if self.limit == 0 && !self.closed => {
                let Some(limit) = arg.as_u64().filter(|n| (1..=65536).contains(n)) else {
                    return Ok(
                        json!({"range":"maxSessions must be an integer between 1 and 65536"}),
                    );
                };
                *self = Self::new(limit as usize)?;
                Ok(Value::Null)
            }
            "open" => {
                let (route, cancelled) = serde_json::from_value(arg)?;
                self.open(route, cancelled).map(|lease| json!(lease))
            }
            "preview" => {
                let (old, target, history, transcript) = serde_json::from_value(arg)?;
                self.preview(&old, target, history, transcript)
                    .map(|(lease, source)| json!({"lease":lease,"source":source}))
            }
            "commit" | "ready" | "check" => {
                let (lease, cancelled) = serde_json::from_value(arg)?;
                if op == "commit" {
                    self.commit(&lease, cancelled)
                } else {
                    self.opening(&lease, cancelled, op == "ready")
                }
                .map(|()| Value::Null)
            }
            "retire" | "release" | "rollback" => {
                let lease = serde_json::from_value(arg)?;
                match op {
                    "retire" => self.retire(&lease),
                    "release" => self.release(&lease),
                    _ => self.rollback(&lease),
                }
                Ok(Value::Null)
            }
            "close" => {
                self.close();
                Ok(Value::Null)
            }
            "stats" => Ok(self.stats()),
            _ => bail!("invalid manager operation"),
        };
        Ok(result.unwrap_or_else(|error| match error {
            "RUNTIME_HISTORY_CONFLICT"=>json!({"type":"pass either continuation history or transcript, not both"}),
            "RUNTIME_CONTINUATION_SCOPE"=>json!({"error":error,"message":"continuation must keep the same owner, actor and logical session"}),
            _=>json!({"error":error})
        }))
    }
}
