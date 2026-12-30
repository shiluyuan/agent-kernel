//! Control and queue policy for one locked transaction. The caller supplies
//! only facts and enum values. Identifiers, clocks and durable text stay local.
use crate::policy::{
    queue::{Action, Injection, queue_move},
    session::{Receipt, session_receipt},
};
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    Inspect,
    Close,
    Apply,
    Claim,
    Defer,
    Reply,
    Commit,
}

#[derive(Deserialize)]
pub struct Handoff {
    pub phase: Injection,
    pub event: Event,
    pub uncertain: bool,
    pub live: bool,
    pub matches: Option<bool>,
    pub state: Option<Injection>,
}

impl Handoff {
    /// Decide both the persisted phase and the public receipt. An uncertain
    /// deferred row is readable for reconciliation but must never be claimed.
    pub fn plan(self) -> Value {
        use Injection::*;
        let phase = match (self.phase, self.uncertain) {
            (Submitted, true) => Deferred, // v1 unbound legacy handoff
            _ => self.phase,
        };
        let current = self.matches == Some(true);
        let action = match self.event {
            Event::Apply if !current => return json!({"error":"STALE_LEASE"}),
            Event::Apply => Action::Apply,
            Event::Inspect => Action::Inspect,
            Event::Close => Action::Close,
            Event::Claim if current && phase == Submitted => Action::Claim,
            Event::Defer if current && phase == Dispatching => Action::Defer,
            Event::Reply if current && phase == Dispatching => match self.state {
                Some(Accepted) => Action::Pending,
                Some(Applied) => Action::Delivered,
                Some(Rejected) => Action::Rejected,
                Some(Expired) => Action::Expired,
                Some(Unconfirmed) => Action::Unconfirmed,
                _ => return json!({"error":"CONFLICT"}),
            },
            Event::Commit => match self.state {
                Some(Accepted | Applied) => Action::Delivered,
                Some(Rejected) => Action::Rejected,
                Some(Unconfirmed) => Action::Unconfirmed,
                _ => return json!({}),
            },
            _ => return json!({}),
        };
        let next = phase.transition(
            action,
            self.live || self.event == Event::Commit,
            self.uncertain,
        );
        if self.event == Event::Apply && next != Applied {
            return json!({"error":"CONFLICT"});
        }
        if next == phase {
            return json!({});
        }
        let state = match next {
            Deferred if self.state == Some(Submitted) => Submitted,
            Deferred => Unconfirmed,
            _ => next,
        };
        json!({
            "phase":next, "state":state, "write":self.event != Event::Inspect,
            "delivery":match next {
                Deferred => Some("deferred"),
                Applied => Some("applied"),
                _ => None,
            },
            "claimed":self.event == Event::Claim && next == Dispatching,
        })
    }
}

#[derive(Deserialize)]
pub struct ControlReceipt {
    pub phase: String,
    pub cancel: bool,
    pub status: Option<String>,
    pub expired: bool,
}
impl ControlReceipt {
    pub fn observed(&self) -> Option<&'static str> {
        let in_flight = match self.phase.as_str() {
            "submitted" | "queued" => false,
            "dispatching" => true,
            "unconfirmed" if self.cancel => true,
            _ => return None,
        };
        let status = self.status.as_deref();
        match session_receipt(
            in_flight,
            self.cancel,
            status == Some("running"),
            status == Some("cancelled"),
            status == Some("interrupted"),
            self.expired,
        ) {
            Receipt::Unchanged => None,
            Receipt::Expired => Some("expired"),
            Receipt::Unconfirmed => Some("unconfirmed"),
            Receipt::Accepted => Some("accepted"),
        }
    }
}

#[derive(Deserialize)]
pub struct Dispatch {
    pub kind: String,
    pub started: bool,
    pub failed: bool,
    pub stale: bool,
    pub unsupported: bool,
    pub state: Option<Injection>,
}

impl Dispatch {
    /// A cancellation reply only acknowledges submission. The run journal
    /// later supplies the proof. Failed writes can only be reconciled.
    pub fn outcome(&self) -> Value {
        use Injection::*;
        if self.failed {
            if self.kind == "injection" && (self.started || self.unsupported) {
                return json!({"defer":true,"state": if self.unsupported {Submitted} else {Unconfirmed}});
            }
            if self.started {
                return json!({"state":Unconfirmed,"reason":"VERIFY_RECEIPT"});
            }
            return json!({"state": if self.stale {Expired} else {Rejected}});
        }
        let state = match self.kind.as_str() {
            "cancel" => return Value::Null,
            "injection" => match self.state {
                Some(Accepted | Applied) => Applied,
                Some(Rejected) => Rejected,
                Some(Unconfirmed) => Unconfirmed,
                _ => Accepted,
            },
            "steer" => match self.state {
                Some(Accepted) => Accepted,
                Some(Rejected) => Rejected,
                _ => Unconfirmed,
            },
            "approve" | "answer" => Accepted,
            _ => Rejected,
        };
        json!({"state":state})
    }
}

/// A move is a rotation of a contiguous slice of the caller's slots. Its
/// size is independent of the number of waiting turns. No actor IDs, stamps
/// or request contents cross the boundary.
pub fn reorder(current: bool, len: i32, from: i32, anchor: i32, after: bool) -> Value {
    let to = queue_move(current, len, from, anchor, after);
    match to {
        -2 => json!({"error":"CONFLICT"}),
        -1 => json!({"error":"NOT_FOUND"}),
        _ if to == from => Value::Null,
        _ => json!({
            "start":from.min(to), "end":from.max(to)+1,
            "pivot":if from < to {from + 1} else {from},
        }),
    }
}

/// Queue transitions are deliberately expressed as compact facts.  The
/// adapter owns the database lock and rows, while Rust owns the transition
/// contract shared by native and compatibility Hosts.  No request text,
/// identity or SQL value crosses this boundary.
pub fn queue(op: &str, arg: &Value) -> Result<Value> {
    Ok(match op {
        "reserve" => {
            if arg["existing"] == true {
                json!({"existing":true})
            } else {
                json!({"advance":true,"first":arg["next"] == true})
            }
        }
        "settle" => json!({"advance":arg["updated"] == true}),
        "cancel" => {
            let allowed = arg["queued"] == true && arg["expired"] != true;
            json!({"allowed":allowed,"advance":allowed})
        }
        "snapshot" => json!({
            "refresh":arg["expired"] == true ||
                (arg["stamp"].is_null() && arg["rows"] != 0)
        }),
        _ => bail!("unknown inbox queue operation"),
    })
}

/// Local prompts use the adapter inbox when native injection wasn't
/// negotiated. Older clients without negotiation retain their old fallback.
pub fn can_inject(negotiated: Option<bool>, claude: bool, supported: bool, callable: bool) -> bool {
    callable && negotiated.unwrap_or(claude || supported)
}

#[derive(Deserialize)]
pub struct Controls {
    pub running: bool,
    pub draining: bool,
    pub readable: bool,
    pub history: bool,
    pub resume: bool,
    pub prepare: bool,
    pub steer: bool,
}

impl Controls {
    /// Produce the checks to request from the host in their original order.
    /// A missing check list disables an action. A proposed action grants no
    /// authority by itself. Every dispatch needs live authorization again.
    pub fn checks(&self) -> Value {
        let accepting = !self.draining;
        let edits = self.readable && self.history && accepting;
        let idle = !self.running && accepting;
        json!({
            "resume":(self.resume && idle).then_some(["resume"]),
            "versions":self.readable.then_some(["listAnswerVersions"]),
            "branch":edits.then_some(["branch"]),
            "regenerate":(edits && idle).then_some(["regenerate"]),
            "versionedReferences":self.prepare.then_some(Vec::<String>::new()),
            "pinnedConfig":self.prepare.then_some(Vec::<String>::new()),
            "steer":(self.running && self.steer).then_some(["submitControl","steer"]),
            "insert":(accepting && self.running).then_some(["submitTurn","promptInjection"]),
            "promptInjection":self.running.then_some(["promptInjection"]),
            "share":["createAnswerShare"],
            "queue":accepting.then_some(["submitTurn"]),
            "send":accepting.then_some(["submitTurn"]),
            "reorderQueue":accepting.then_some(["reorderQueuedTurn"]),
            "cancelQueued":accepting.then_some(["cancelQueuedTurn"]),
            "cancel":self.running.then_some(["submitControl","cancel"]),
        })
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "supports" => {
            let (negotiated, claude, supported, callable) = serde_json::from_value(arg)?;
            can_inject(negotiated, claude, supported, callable).into()
        }
        "controls" => serde_json::from_value::<Controls>(arg)?.checks(),
        "handoff" => serde_json::from_value::<Handoff>(arg)?.plan(),
        "receipt" => serde_json::from_value::<ControlReceipt>(arg)?
            .observed()
            .into(),
        "dispatch" => serde_json::from_value::<Dispatch>(arg)?.outcome(),
        "queue" => queue(
            arg["op"].as_str().context("queue operation")?,
            &arg["facts"],
        )?,
        "reorder" => {
            let (current, len, from, anchor, after): (_, _, _, Option<i32>, _) =
                serde_json::from_value(arg)?;
            reorder(current, len, from, anchor.unwrap_or(len), after)
        }
        _ => bail!("unknown inbox operation"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_transitions_are_shared_by_native_and_compatibility_hosts() -> Result<()> {
        assert_eq!(
            queue("reserve", &json!({"existing":true}))?,
            json!({"existing":true})
        );
        assert_eq!(
            queue("reserve", &json!({"existing":false,"next":true}))?,
            json!({"advance":true,"first":true})
        );
        assert_eq!(
            queue("settle", &json!({"updated":false}))?,
            json!({"advance":false})
        );
        assert_eq!(
            queue("cancel", &json!({"queued":true,"expired":false}))?,
            json!({"allowed":true,"advance":true})
        );
        assert_eq!(
            queue("cancel", &json!({"queued":true,"expired":true}))?,
            json!({"allowed":false,"advance":false})
        );
        assert_eq!(
            queue("snapshot", &json!({"stamp":null,"rows":1,"expired":false}))?,
            json!({"refresh":true})
        );
        Ok(())
    }
    use Injection::*;

    #[test]
    fn moving_only_rotates_the_affected_slots() {
        assert_eq!(reorder(false, 2, 1, 0, false)["error"], "CONFLICT");
        assert_eq!(reorder(true, 2, 1, -1, false)["error"], "NOT_FOUND");
        for len in 1..=12 {
            for from in 0..len {
                for anchor in 0..=len {
                    for after in [true, false] {
                        let mut actual: Vec<_> = (0..len).collect();
                        let mut expected = actual.clone();
                        let to = queue_move(true, len, from, anchor, after);
                        expected.remove(from as usize);
                        expected.insert(to as usize, from);
                        let plan = reorder(true, len, from, anchor, after);
                        assert_eq!(plan.is_null(), to == from);
                        if !plan.is_null() {
                            let index = |key: &str| plan[key].as_u64().unwrap() as usize;
                            let start = index("start");
                            actual[start..index("end")].rotate_left(index("pivot") - start);
                        }
                        assert_eq!(actual, expected);
                    }
                }
            }
        }
    }

    fn handoff(phase: Injection, event: Event, state: Option<Injection>) -> Handoff {
        Handoff {
            phase,
            event,
            state,
            matches: Some(true),
            uncertain: false,
            live: true,
        }
    }

    #[test]
    fn late_replies_never_undo_committed_delivery_or_reopen_the_inbox() {
        let pending = handoff(Dispatching, Event::Reply, Some(Accepted)).plan();
        assert_eq!(pending["state"], "accepted");
        assert!(pending["delivery"].is_null());
        for phase in [Dispatching, Accepted, Unconfirmed] {
            let final_ack = handoff(phase, Event::Commit, Some(Accepted)).plan();
            assert_eq!(final_ack["state"], "applied");
            assert_eq!(final_ack["delivery"], "applied");
        }
        for phase in [Applied, Rejected, Expired] {
            for event in [Event::Reply, Event::Defer, Event::Commit] {
                assert_eq!(handoff(phase, event, Some(Accepted)).plan(), json!({}));
            }
        }
    }

    #[test]
    fn uncertain_delivery_is_not_retried_and_only_explicit_live_receipts_apply() {
        for phase in [Submitted, Deferred] {
            let mut claim = handoff(phase, Event::Claim, None);
            claim.uncertain = true;
            assert_eq!(claim.plan(), json!({}));
            let mut lost = handoff(phase, Event::Close, None);
            lost.uncertain = true;
            assert_eq!(lost.plan()["state"], "unconfirmed");
            let mut apply = handoff(phase, Event::Apply, None);
            apply.live = false;
            assert_eq!(apply.plan()["error"], "CONFLICT");
            let mut stale = handoff(phase, Event::Apply, None);
            stale.matches = Some(false);
            assert_eq!(stale.plan()["error"], "STALE_LEASE");
            assert_eq!(
                handoff(phase, Event::Apply, None).plan()["delivery"],
                "applied"
            );
        }
    }

    #[test]
    fn transport_outcomes_and_negotiation_are_conservative() {
        assert!(!can_inject(Some(false), true, true, true));
        assert!(!can_inject(Some(true), true, true, false));
        assert!(can_inject(None, true, false, true));
        let mut reply = Dispatch {
            kind: "cancel".into(),
            started: true,
            failed: false,
            stale: false,
            unsupported: false,
            state: None,
        };
        assert!(reply.outcome().is_null());
        reply.kind = "steer".into();
        assert_eq!(reply.outcome()["state"], "unconfirmed");
        reply.kind = "injection".into();
        assert_eq!(reply.outcome()["state"], "accepted");
        reply.failed = true;
        assert_eq!(
            reply.outcome(),
            json!({"defer":true, "state":"unconfirmed"})
        );
        reply.unsupported = true;
        assert_eq!(reply.outcome(), json!({"defer":true, "state":"submitted"}));
    }
}
