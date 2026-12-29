//! One transition function for the native store, replay and the client log.
//! Append only after validating the entire transition. The SDK ledger keeps
//! only fingerprints, public approval handles and the terminal checkpoint.
pub mod observer;
use crate::policy::contracts::{EARLY, Phase, approval_valid, event_sequence};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const OUTCOMES: &[&str] = &["succeeded", "failed", "cancelled", "interrupted"];

const PUBLISHED: &[&str] = &["approval.requested", "interaction.requested"];
const WITHDRAWN: &[&str] = &[
    "approval.resolved",
    "approval.expired",
    "interaction.answered",
    "interaction.expired",
];

/// Some compatibility stores also accept terminal labels that are never
/// valid Worker outcomes. They must never authorize a confirmed resume.
const LEGACY: &[&str] = &["canceled", "timed_out", "unknown"];

pub fn offer(kind: &str) -> Option<bool> {
    if PUBLISHED.contains(&kind) {
        Some(true)
    } else if WITHDRAWN.contains(&kind) {
        Some(false)
    } else {
        None
    }
}

fn close(arg: &Value) -> Value {
    let status = arg["status"].as_str().unwrap_or_default();
    let known = OUTCOMES.contains(&status);
    if !known && !LEGACY.contains(&status) {
        return json!({"error":"INVALID_INPUT"});
    }
    let outcome = &arg["outcome"];
    // Unversioned direct stores allow absent metadata. Never promote an
    // explicit failure or unverified cleanup into a resumable success.
    if status == "succeeded"
        && (((arg["hasOutcome"] == true || arg["versioned"] == true) && outcome != status)
            || ((arg["hasCleanup"] == true || arg["versioned"] == true)
                && arg["confirmed"] != true))
    {
        return json!({"error":"CONFLICT"});
    }
    let confirmed = known
        && arg["confirmed"] == true
        && (outcome == status || (outcome == "succeeded" && status == "interrupted"));
    json!({"confirmed":confirmed,"resume":status=="succeeded"})
}

pub fn can_close(native: &str, outcome: &Value) -> bool {
    outcome == native || outcome == "interrupted"
}

/// v1 client logs may omit outcomes. Strict native frames have already
/// passed wire validation before this shared state transition.
pub fn transition(phase: Phase, native: Option<&str>, kind: &str, data: &Value) -> Result<Phase> {
    let outcome = &data["outcome"];
    let early = outcome.as_str().is_some_and(|s| EARLY.contains(&s));
    let next = phase.transition(kind, early).map_err(anyhow::Error::msg)?;
    if matches!(kind, "run.native_ended" | "run.closed") {
        ensure!(
            data.get("outcome").is_none()
                || outcome.as_str().is_some_and(|s| OUTCOMES.contains(&s)),
            "runtime_outcome_conflict"
        );
    }
    if next == Phase::Closed {
        ensure!(
            native.is_none_or(|n| can_close(n, outcome)),
            "runtime_outcome_conflict"
        );
        if let Some(cleanup) = data.get("cleanup") {
            ensure!(
                cleanup == "confirmed" || (cleanup == "unconfirmed" && outcome == "interrupted"),
                "runtime_outcome_conflict"
            );
        }
    }
    Ok(next)
}

pub fn approval(kind: &str, id: &str, pending: &BTreeSet<String>) -> Result<bool> {
    let request = offer(kind).context("invalid approval event")?;
    if !approval_valid(request, pending.contains(id)) {
        if request {
            bail!("approval_request_duplicate")
        }
        bail!("approval_request_missing")
    }
    Ok(request)
}

const INCOMPLETE: &[&str] = &[
    "answer.incomplete.length",
    "answer.incomplete.context",
    "answer.incomplete.budget",
    "answer.incomplete.turns",
];

pub fn incomplete(code: &str) -> bool {
    INCOMPLETE.contains(&code)
}

pub fn terminal(outcome: &Value, confirmed: bool, incomplete: bool) -> &str {
    if !confirmed || (incomplete && outcome == "succeeded") {
        return "interrupted";
    }
    outcome
        .as_str()
        .filter(|s| OUTCOMES.contains(s))
        .unwrap_or("failed")
}

#[derive(Default)]
pub struct Ledger {
    phase: Phase,
    native: Option<String>,
    pending: BTreeSet<String>,
    cancel: Option<String>,
    committed: Vec<[u8; 32]>,
}

impl Ledger {
    fn record(&mut self, event: &Value) -> Result<bool> {
        let seq = event["sequence"]
            .as_str()
            .context("sequence")?
            .parse::<u64>()?;
        let digest = event["digest"].as_str().context("digest")?;
        ensure!(digest.len() == 64 && digest.is_ascii(), "digest");
        let mut fingerprint = [0; 32];
        for (i, b) in fingerprint.iter_mut().enumerate() {
            *b = u8::from_str_radix(&digest[i * 2..i * 2 + 2], 16)?;
        }
        match event_sequence(seq, self.committed.len() as u64, false) {
            1 => {
                ensure!(
                    self.committed[seq as usize - 1] == fingerprint,
                    "runtime_event_conflict"
                );
                return Ok(false);
            }
            2 => (),
            _ => bail!("runtime_event_gap"),
        }
        let kind = event["type"].as_str().context("event type")?;
        let phase = transition(self.phase, self.native.as_deref(), kind, event)?;
        match kind {
            k if k.starts_with("approval.") && offer(k).is_some() => {
                let id = event["requestId"]
                    .as_str()
                    .context("Invalid approval requestId")?;
                if approval(kind, id, &self.pending)? {
                    self.pending.insert(id.to_owned());
                } else {
                    self.pending.remove(id);
                }
            }
            "run.native_ended" => self.native = event["outcome"].as_str().map(String::from),
            "run.closed" => self.pending.clear(),
            _ => (),
        }
        self.phase = phase;
        self.committed.push(fingerprint);
        Ok(true)
    }

    pub fn call(&mut self, op: &str, arg: Value) -> Result<Value> {
        let through = || self.committed.len().to_string();
        let closed = self.phase == Phase::Closed;
        Ok(match op {
            "record" => match self.record(&arg) {
                Ok(accepted) => {
                    json!({"accepted":accepted,"duplicate":!accepted,"through":self.committed.len().to_string()})
                }
                Err(e) => json!({"error":e.to_string()}),
            },
            "cancel" if !matches!(arg.as_str(), Some("turn" | "session")) => {
                json!({"error":"Invalid cancellation scope"})
            }
            "cancel" if closed => json!({"error":"runtime_event_after_close"}),
            "cancel" => {
                self.cancel = arg.as_str().map(String::from);
                json!({"through":through(),"scope":arg})
            }
            "snapshot" => {
                let phase = match self.phase {
                    Phase::Idle => "idle",
                    Phase::Running => "running",
                    Phase::Ended => "ended",
                    Phase::Closed => "closed",
                };
                json!({"through":through(),"state":phase,"closed":closed,"cancelRequested":self.cancel,"pendingApprovals":self.pending,"eventCount":self.committed.len()})
            }
            "observer" => observer::contract(),
            "observe" => observer::observe(&arg),
            "supervisor" => observer::supervisor(),
            "offers" => json!({"publish":PUBLISHED,"withdraw":WITHDRAWN}),
            "close" => close(&arg),
            "terminal" => terminal(
                &arg["outcome"],
                arg["confirmed"] == true,
                arg["incomplete"] == true,
            )
            .into(),
            "incomplete" => incomplete(arg.as_str().unwrap_or_default()).into(),
            _ => bail!("unknown ledger operation"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejection_never_advances_or_revokes_unrelated_offers() {
        let mut log = Ledger::default();
        let event = |seq: u64, kind: &str| json!({"sequence":seq.to_string(),"digest":"1a".repeat(32),"type":kind,"requestId":"q"});
        assert!(log.record(&event(1, "run.input_accepted")).unwrap());
        let e = event(2, "approval.requested");
        assert!(log.record(&e).unwrap());
        assert!(!log.record(&e).unwrap());
        assert!(log.record(&event(3, "approval.requested")).is_err());
        assert!(log.record(&event(4, "approval.expired")).is_err());
        let mut end = event(3, "run.native_ended");
        end["outcome"] = "failed".into();
        assert!(log.record(&end).unwrap());
        let mut close = event(4, "run.closed");
        close["outcome"] = "succeeded".into();
        assert!(log.record(&close).is_err());
        assert!(log.pending.contains("q"));
        close["outcome"] = "interrupted".into();
        assert!(log.record(&close).unwrap());
        assert!(log.pending.is_empty());
        assert!(log.record(&event(5, "diagnostic")).is_err());
    }
}
